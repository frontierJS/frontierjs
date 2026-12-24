// Regression tests for the migration executor fix chain:
//   1. rebuildSQL copies only columns the old table has (added columns are
//      filled by DEFAULT/NULL, never selected from the old table — SQLite
//      resolves unknown double-quoted identifiers as string literals).
//   2. splitStatements treats a bare BEGIN as a transaction statement; only
//      CREATE TRIGGER opens a BEGIN...END body.
//   3. apply()/autoMigrate() own the transaction: ROLLBACK on failure, no
//      partial state, bookkeeping committed atomically, FK pragma restored.
import { describe, it, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync, statSync, utimesSync } from 'fs'
import { tempDir } from '../src/tmp-dirs.js'
import { tmpdir } from 'os'
import { join } from 'path'
import { parse } from '../src/core/parser.js'
import { splitStatements, parseChecks } from '../src/core/migrate.js'
import { createClient } from '../src/index.js'
import { openWalDatabase } from '../src/core/engine.js'
import { create, apply, migrationStatus, verify, autoMigrate, appliedMigrations,
         listMigrationFiles, nextMigrationName, unresolvedBlocks } from '../src/core/migrations.js'

const V1 = `
model Post {
  id     Int    @id
  title  String
  views  Int    @default(0)
}
`

const freshLab = () => {
  const dir = tempDir('litestone-mig-')
  const db  = new Database(join(dir, 'lab.db'))
  return { dir: join(dir, 'migrations'), db }
}

// A file whose loss is the point of the test, accepted the way a reviewer
// would — in the file (FJS-1784).
const acceptLoss = (path: string) =>
  writeFileSync(path, readFileSync(path, 'utf8').replace('Accept data loss: no', 'Accept data loss: yes'))

const seedV1 = async (db: Database, dir: string) => {
  const pr1 = parse(V1)
  expect(pr1.valid).toBe(true)
  create(db, pr1, 'initial', dir)
  await apply(db, dir)
  db.run(`INSERT INTO post (title, views) VALUES ('Hello', 42), ('World', 7)`)
}

describe('splitStatements — transaction BEGIN vs trigger body', () => {
  it('splits a transaction-wrapped migration into individual statements', () => {
    const stmts = splitStatements(
      `PRAGMA foreign_keys = OFF;\nBEGIN;\nCREATE TABLE a (id INTEGER);\nINSERT INTO a VALUES (1);\nCOMMIT;\nPRAGMA foreign_keys = ON;`
    )
    expect(stmts).toHaveLength(6)
    expect(stmts[1]).toBe('BEGIN')
    expect(stmts[4]).toBe('COMMIT')
  })

  it('keeps a CREATE TRIGGER body (including CASE...END) as one statement', () => {
    const stmts = splitStatements(
      `CREATE TRIGGER trg AFTER INSERT ON a FOR EACH ROW BEGIN ` +
      `UPDATE a SET n = CASE WHEN new.n > 0 THEN 1 ELSE 0 END; ` +
      `DELETE FROM b; END;\nSELECT 1;`
    )
    expect(stmts).toHaveLength(2)
    expect(stmts[0]).toContain('CREATE TRIGGER')
    expect(stmts[0]).toContain('DELETE FROM b')
    expect(stmts[1]).toBe('SELECT 1')
  })
})

describe('rebuild migrations — data survives', () => {
  it('rebuild with an added nullable column preserves rows and NULLs the new column', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const pr2 = parse(`
model Post {
  id     Int     @id
  title  String
  bio    String?
}
`)
    expect(pr2.valid).toBe(true)
    const made = create(db, pr2, 'evolve', dir)
    expect(made.created).toBe(true)
    // The copy step must not name the added column
    expect(made.sql).not.toMatch(/SELECT[^;]*"bio"/)
    acceptLoss(made.filePath!)

    const res = await apply(db, dir)
    expect(res.failed).toBeUndefined()

    const rows = db.query(`SELECT * FROM post ORDER BY id`).all() as Record<string, unknown>[]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ id: 1, title: 'Hello', bio: null })
    expect(rows[1]).toEqual({ id: 2, title: 'World', bio: null })
  })

  it('rebuild with an added @default column fills the default for existing rows', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const pr2 = parse(`
model Post {
  id     Int    @id
  title  String
  stars  Int    @default(5)
}
`)
    acceptLoss(create(db, pr2, 'stars', dir).filePath!)
    const res = await apply(db, dir)
    expect(res.failed).toBeUndefined()

    const rows = db.query(`SELECT id, stars FROM post ORDER BY id`).all() as Record<string, unknown>[]
    expect(rows).toEqual([{ id: 1, stars: 5 }, { id: 2, stars: 5 }])
  })

  it('rebuild adding a NOT NULL column with no default is BLOCKED — data and old shape intact', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const pr2 = parse(`
model Post {
  id     Int    @id
  title  String
  rating Int
}
`)
    const made = create(db, pr2, 'blocked', dir)
    expect(made.created).toBe(true)
    expect(made.sql).toContain('BLOCKED')
    acceptLoss(made.filePath!)

    const res = await apply(db, dir)
    expect(res.refused).toBe(true)

    const cols = db.query(`PRAGMA table_info(post)`).all().map((c: { name: string }) => c.name)
    expect(cols).toContain('views')      // old shape untouched
    expect(cols).not.toContain('rating')
    expect((db.query(`SELECT COUNT(*) c FROM post`).get() as { c: number }).c).toBe(2)
  })

  // The commented copy is the advice ("uncomment if the table is empty"), and
  // a rebuild drops the table's indexes with it (FJS-2165).
  it('a BLOCKED rebuild restates the indexes, so uncommenting it as told keeps them', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const pr2 = parse(`
model Post {
  id     Int    @id
  title  String
  rating Int
  @@index([title])
}
`)
    const made = create(db, pr2, 'blocked-idx', dir)
    const sql = made.sql as string
    expect(sql).toContain('BLOCKED')
    const lines = sql.split('\n')
    const rename = lines.findIndex(l => /ALTER TABLE .* RENAME TO "post"/.test(l))
    expect(rename).toBeGreaterThan(-1)
    expect(lines.slice(rename).join('\n')).toMatch(/-- CREATE INDEX .*idx_post_title/)
  })

  // The copy's own prose lines shared its '-- ' prefix, so removing that prefix
  // as told left them bare and apply failed on them (FJS-4356).
  for (const [label, schema] of [
    ['rebuild', `model Post {\n  id     Int    @id\n  title  String\n  rating Int\n  @@index([title])\n}`],
    ['column add', `model Post {\n  id     Int    @id\n  title  String\n  views  Int    @default(0)\n  rating Int\n  @@index([title])\n}`],
  ] as const) {
    it(`a BLOCKED ${label} on an empty table applies once its copy is uncommented as told`, async () => {
      const { dir, db } = freshLab()
      create(db, parse(V1), 'initial', dir)
      await apply(db, dir)

      const made = create(db, parse(schema), 'blocked', dir)
      const lines = readFileSync(made.filePath!, 'utf8').split('\n')
      const start = lines.findIndex(l => l.startsWith('-- Then delete the BLOCKED line above')) + 1
      expect(start).toBeGreaterThan(0)
      let end = start
      while (end < lines.length && lines[end] !== '') end++
      const out = [
        ...lines.slice(0, start).filter(l => !/rebuild BLOCKED/.test(l)),
        ...lines.slice(start, end).map(l => l.replace(/^-- ?/, '')),
        ...lines.slice(end),
      ]
      writeFileSync(made.filePath!, out.join('\n'))
      acceptLoss(made.filePath!)

      const res = await apply(db, dir)
      expect(res.error).toBeUndefined()
      const cols = db.query(`PRAGMA table_info(post)`).all().map((c: { name: string }) => c.name)
      expect(cols).toContain('rating')
      expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'idx_post_title'`).all()).toHaveLength(1)
    })
  }

  // Applying the rest of the file and recording it left the database between
  // two schemas, and the backfill the comment asks for could no longer go into
  // a file already marked applied (FJS-1785).
  it('a file holding a BLOCKED section runs nothing and records nothing', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const made = create(db, parse(`
model Post {
  id     Int    @id
  title  String
  views  Int    @default(0)
  rating Int
  tag    Tag    @relation(fields: [tagId], references: [id])
  tagId  Int
}
model Tag {
  id    Int    @id
  name  String
}
`), 'blocked', dir)
    expect(made.sql).toContain('rebuild BLOCKED')
    const before = appliedMigrations(db).length

    const res = await apply(db, dir)
    expect(res.refused).toBe(true)
    expect(res.failed).toBe(made.name)
    expect(res.message).toContain('BLOCKED')
    expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'tag'`).all()).toEqual([])
    expect(appliedMigrations(db).length).toBe(before)

    // The BLOCKED lines are the hold: once the reviewer has resolved the
    // section and deleted them, the file applies.
    const path = made.filePath!
    writeFileSync(path, readFileSync(path, 'utf8').split('\n').filter(l => !/BLOCKED/.test(l)).join('\n'))
    const again = await apply(db, dir)
    expect(again.refused).toBeUndefined()
    expect(again.failed).toBeUndefined()
    expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'tag'`).all()).toEqual([{ name: 'tag' }])
  })

  // The file cache must not trust a timestamp: a rewrite inside one mtime
  // tick, or with the mtime restored, still has to read back as the new text
  // (FJS-2267).
  it('a rewritten file reads back as its new text even when its mtime did not move', () => {
    const { dir } = freshLab()
    mkdirSync(dir, { recursive: true })
    const path = join(dir, '20200101000000_held.sql')
    writeFileSync(path, '-- "post": rebuild BLOCKED\nSELECT 1;\n')
    expect(unresolvedBlocks(dir, ['20200101000000_held.sql'])).toEqual(['20200101000000_held.sql'])

    const { atimeMs, mtimeMs } = statSync(path)
    writeFileSync(path, '-- resolved by hand\nSELECT 1;\n')
    utimesSync(path, atimeMs / 1000, mtimeMs / 1000)
    expect(unresolvedBlocks(dir, ['20200101000000_held.sql'])).toEqual([])
  })
})

// ─── The copy is checked before the original is dropped (FJS-D09) ─────────────
//
// A rebuild is INSERT…SELECT then DROP TABLE. A copy that read fewer rows than
// the original holds is not an error to SQLite or to the runner, and one
// statement later the rows it missed are gone.

describe('rebuild — the row count is asserted before the drop', () => {
  const V2_DROPS_A_COLUMN = `
model Post {
  id     Int    @id
  title  String
}
`

  it('the generated rebuild carries the guard, named for the table', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const made = create(db, parse(V2_DROPS_A_COLUMN), 'drop_views', dir)
    expect(made.sql).toContain('_litestone_rowcount')
    expect(made.sql).toContain('rebuild of post lost rows')
    // Before the DROP, or it is describing rows that no longer exist.
    expect(made.sql!.indexOf('_litestone_rowcount')).toBeLessThan(made.sql!.indexOf('DROP TABLE "post"'))
  })

  it('a copy that loses rows fails the migration and leaves the table whole', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const made = create(db, parse(V2_DROPS_A_COLUMN), 'drop_views', dir)
    // A migration file is meant to be reviewed and edited — this is the edit
    // that used to destroy a row and report success.
    const tampered = readFileSync(made.filePath!, 'utf8')
      .replace('Accept data loss: no', 'Accept data loss: yes')
      .replace(/ SELECT (.*) FROM "post";/, ' SELECT $1 FROM "post" WHERE "id" > 1;')
    expect(tampered).toContain('WHERE "id" > 1')
    writeFileSync(made.filePath!, tampered, 'utf8')

    const res = await apply(db, dir)
    expect(res.failed).toBe(made.name)
    expect(res.error).toContain('rebuild of post lost rows')

    const rows = db.query(`SELECT id, title, views FROM post ORDER BY id`).all()
    expect(rows).toEqual([
      { id: 1, title: 'Hello', views: 42 },
      { id: 2, title: 'World', views: 7 },
    ])
    expect(appliedMigrations(db).map(m => m.name)).not.toContain(made.name)
  })
})

// ─── Filename order is apply order (FJS-D09) ──────────────────────────────────
//
// The clock is second-granular and nothing else records when a file was
// written, so two migrations made inside one second either overwrite each other
// (same label) or apply in alphabetical order (different labels).

describe('migration filenames', () => {
  it('sort in creation order even when three are made in the same second', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)                                        // "initial"

    const evolve = create(db, parse(`
model Post {
  id     Int     @id
  title  String
  bio    String?
}
`), 'evolve', dir)
    await apply(db, dir)

    const again = create(db, parse(`
model Post {
  id     Int     @id
  title  String
  bio    String?
  stars  Int     @default(1)
}
`), 'again', dir)

    // Alphabetically this is again, evolve, initial — the reverse of the order
    // they have to run in.
    const files = listMigrationFiles(dir)
    expect(files).toHaveLength(3)
    expect(files[1]).toBe(evolve.name)
    expect(files[2]).toBe(again.name)
  })

  it('name after the last file in the directory, not after the clock', () => {
    const { dir } = freshLab()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '29990101000000_future.sql'), '')

    expect(nextMigrationName(dir, 'next')).toBe('29990101000001_next.sql')
  })

  it('never hand back a name that is already taken', () => {
    const { dir } = freshLab()
    mkdirSync(dir, { recursive: true })

    const first = nextMigrationName(dir, 'same')
    writeFileSync(join(dir, first), '')
    const second = nextMigrationName(dir, 'same')

    expect(second).not.toBe(first)
    expect(second > first).toBe(true)
  })

  // The stamp IS the apply order, so a local reading makes that order a fact
  // about where each author sits: at one instant this answered 20260919103333
  // in Los Angeles and 20260920053333 in Auckland — nineteen hours and a date
  // boundary apart (`FJS-1151`).
  //
  // Two zones either side of Greenwich and never the host's, so the assertion
  // does not quietly depend on where it runs — and each answer is bracketed by
  // `toISOString()`, which is UTC by definition and derived from nothing here.
  // Under a local reading Auckland's stamp lands hours ahead of that bracket
  // and Los Angeles's hours behind it.
  it('stamps in UTC, whatever the host clock reads', () => {
    const held = process.env.TZ
    try {
      for (const tz of ['Pacific/Auckland', 'America/Los_Angeles']) {
        process.env.TZ = tz
        const { dir } = freshLab()
        mkdirSync(dir, { recursive: true })

        const before = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
        const stamp  = nextMigrationName(dir, 'utc').slice(0, 14)
        const after  = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

        expect(`${tz} ${stamp >= before && stamp <= after}`).toBe(`${tz} true`)
      }
    } finally {
      if (held === undefined) delete process.env.TZ
      else process.env.TZ = held
    }
  })

  // The bump only fires when the held stamp is AHEAD of the clock, which is
  // what `29…` buys — and it has to step as a CALENDAR rather than as a number.
  // `Date.UTC` moving with `formatStamp` is what keeps it one: reading UTC while
  // constructing local shifts by the offset, and east of Greenwich that runs
  // backwards, at which point the caller falls through to the numeric branch
  // meant for a stamp that is not a clock reading. Numerically, the first case
  // below answers 29990615236000, which is not a time.
  it('bumps across midnight, a month end and a leap day', () => {
    const cases: Array<[string, string]> = [
      ['29990615235959', '29990616000000'],   // midnight
      ['29990228235959', '29990301000000'],   // 2999 is not a leap year
      ['20400228235959', '20400229000000'],   // 2040 is
      ['29991231235959', '30000101000000'],   // a year end
    ]
    for (const [held, want] of cases) {
      const { dir } = freshLab()
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${held}_held.sql`), '')
      expect(nextMigrationName(dir, 'next')).toBe(`${want}_next.sql`)
    }
  })
})

describe('apply — failure atomicity', () => {
  it('rolls back everything, records nothing, restores FK pragma, leaves connection clean', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    writeFileSync(join(dir, '20990101000001_bad.sql'), [
      `CREATE TABLE ok1 (id INTEGER);`,
      `INSERT INTO ok1 VALUES (1);`,
      `INSERT INTO ok1 VALUES ('x', 'y', 'z');`,   // fails: 1 column, 3 values
      `CREATE TABLE ok2 (id INTEGER);`,
    ].join('\n'))

    const res = await apply(db, dir)
    expect(res.failed).toBe('20990101000001_bad.sql')
    expect(res.error).toBeTruthy()

    const tables = db.query(`SELECT name FROM sqlite_master WHERE type='table'`).all()
      .map((r: { name: string }) => r.name)
    expect(tables).not.toContain('ok1')            // rolled back, not partially applied
    expect(tables).not.toContain('ok2')
    expect(appliedMigrations(db).map(m => m.name)).not.toContain('20990101000001_bad.sql')

    expect((db.query(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys).toBe(1)
    db.run('BEGIN'); db.run('ROLLBACK')            // no open transaction left behind

    // Retry still sees it as pending and fails the same way — no half state
    const again = await apply(db, dir)
    expect(again.failed).toBe('20990101000001_bad.sql')
  })
})

describe('apply — an applied file edited in place is refused (FJS-3578)', () => {
  it('refuses by name with nothing pending, and runs nothing after it', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const [initial] = listMigrationFiles(dir)
    const path = join(dir, initial)
    writeFileSync(path, readFileSync(path, 'utf8') + '\nCREATE TABLE late (id INTEGER);\n')

    const res = await apply(db, dir)
    expect(res.refused).toBe(true)
    expect(res.modified).toEqual([initial])
    expect(res.error).toContain(initial)
    expect(migrationStatus(db, dir).find(r => r.file === initial)?.state).toBe('modified')

    writeFileSync(join(dir, '20990101000002_next.sql'), `CREATE TABLE next (id INTEGER);`)
    const later = await apply(db, dir)
    expect(later.failed).toBe(initial)
    const tables = db.query(`SELECT name FROM sqlite_master WHERE type='table'`).all()
      .map((r: { name: string }) => r.name)
    expect(tables).not.toContain('late')
    expect(tables).not.toContain('next')
  })

  it('an unchanged history still answers already applied', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const res = await apply(db, dir)
    expect(res.refused).toBeUndefined()
    expect(res.message).toContain('already applied')
  })
})

describe('autoMigrate — same guarantees', () => {
  it('rebuild via autoMigrate preserves data', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const pr2 = parse(`
model Post {
  id     Int     @id
  title  String
  bio    String?
}
`)
    // `views` goes and `bio` arrives, so this is a destructive change and is
    // refused by default since `FJS-641`. The flag is what this test is NOT
    // about: its subject is that a rebuild carries the SURVIVING values across,
    // so it says the loss is intended and then asserts `title` came through.
    expect(autoMigrate({ $db: db }, pr2).main.state).toBe('blocked')

    const res = autoMigrate({ $db: db }, pr2, { acceptDataLoss: true })
    expect(res.main.state).toBe('migrated')

    const rows = db.query(`SELECT * FROM post ORDER BY id`).all() as Record<string, unknown>[]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toEqual({ id: 1, title: 'Hello', bio: null })
  })

  it('blocked rebuild reports state: blocked, touches nothing, and stays blocked (no hash write)', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)

    const pr2 = parse(`
model Post {
  id     Int    @id
  title  String
  rating Int
}
`)
    const first = autoMigrate({ $db: db }, pr2)
    expect(first.main.state).toBe('blocked')
    expect(first.main.reason).toContain('rating')

    const cols = db.query(`PRAGMA table_info(post)`).all().map((c: { name: string }) => c.name)
    expect(cols).toContain('views')
    expect(cols).not.toContain('rating')
    expect((db.query(`SELECT COUNT(*) c FROM post`).get() as { c: number }).c).toBe(2)

    const second = autoMigrate({ $db: db }, pr2)
    expect(second.main.state).toBe('blocked')     // hash was not written — still surfaces
  })
})

// ─── A file the name pattern rejects (FJS-193) ────────────────────────────────
//
// The ordering guarantee comes from the 14-digit timestamp, so the pattern
// cannot be loosened. What it must not do is read "none of these matched" as
// "there are none" — that is a deploy migrating nothing and reporting success.

describe('unmatched migration files are named, never silently skipped', () => {
  it('apply() refuses a directory whose files all fail the name pattern', async () => {
    const { dir, db } = freshLab()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '001_initial_schema.sql'), 'CREATE TABLE t (id INTEGER);')

    const res = await apply(db, dir)

    expect(res.unmatched).toBe(true)
    expect(res.skipped).toEqual(['001_initial_schema.sql'])
    expect(res.message).toContain('001_initial_schema.sql')
    expect(res.message).not.toBe('no migration files found')
    // The table it names is the proof nothing ran.
    expect(db.query(`SELECT name FROM sqlite_master WHERE name = 't'`).get()).toBeNull()
  })

  it('an empty directory is still an empty directory', async () => {
    const { dir, db } = freshLab()
    mkdirSync(dir, { recursive: true })

    const res = await apply(db, dir)

    expect(res.unmatched).toBeUndefined()
    expect(res.skipped).toEqual([])
    expect(res.message).toBe('no migration files found')
  })

  it('a valid migration still applies, and the misnamed sibling is reported', async () => {
    const { dir, db } = freshLab()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '20240101000000_init.sql'), 'CREATE TABLE t (id INTEGER);')
    writeFileSync(join(dir, 'backfill.sql'),            'CREATE TABLE u (id INTEGER);')

    const res = await apply(db, dir)

    expect(res.applied.map((r: { file: string }) => r.file)).toEqual(['20240101000000_init.sql'])
    expect(res.skipped).toEqual(['backfill.sql'])
    expect(res.unmatched).toBeUndefined()
    expect(db.query(`SELECT name FROM sqlite_master WHERE name = 'u'`).get()).toBeNull()
  })

  it('status() reports the same file apply() skipped', async () => {
    const { dir, db } = freshLab()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '001_initial_schema.sql'), 'CREATE TABLE t (id INTEGER);')

    const rows = migrationStatus(db, dir)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ file: '001_initial_schema.sql', state: 'skipped' })
  })

  it('a non-migration file in the directory is not a candidate', async () => {
    const { dir, db } = freshLab()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'README.md'), '# how migrations work here')

    const res = await apply(db, dir)

    expect(res.skipped).toEqual([])
    expect(res.message).toBe('no migration files found')
  })
})

// ─── FJS-466 ────────────────────────────────────────────────────────────────
//
// A CHECK constraint was never compared. The diff read columns, indexes,
// foreign keys and STRICT; this file's own header has listed *change CHECK* as
// a full-rebuild trigger since it was written, and nothing implemented it.
//
// The case is an enum gaining a member, which is the commonest schema change
// there is: SQLite has no ENUM type, so litestone enforces one with
// `CHECK (col IN (...))`, and that text is frozen at CREATE TABLE. The new
// member reached the DDL, the snapshot, and every generated form — and every
// write of it was refused at runtime with SQLite's words about a constraint.
//
// The narrowing direction is deliberately asserted too. It is NOT the
// fail-open twin it looks like: litestone's own validator refuses a value the
// enum no longer declares before any SQL is built, so a removed member stops
// being writable whether the constraint migrated or not.

describe('a CHECK constraint migrates (FJS-466)', () => {

  const MOOD_V1 = `
    enum Mood { happy sad }
    model Note { id Int @id  mood Mood @default(happy)  body String }
  `
  const MOOD_V2 = `
    enum Mood { happy sad furious }
    model Note { id Int @id  mood Mood @default(happy)  body String }
  `

  /** Open at v1, write a row, migrate to v2, hand back the live client. */
  const grown = async (from: string, to: string) => {
    const dir = tempDir('litestone-check-')
    const path = join(dir, 'check.db')
    const a = await createClient({ db: path, schema: from })
    autoMigrate(a)
    await a.note.create({ data: { mood: 'sad', body: 'before' } })
    await a.$close()

    const b = await createClient({ db: path, schema: to })
    autoMigrate(b)
    return b
  }

  it('a new enum member is writable after the migration', async () => {
    const db = await grown(MOOD_V1, MOOD_V2)
    const row = await db.note.create({ data: { mood: 'furious', body: 'after' } })
    expect(row.mood).toBe('furious')
    await db.$close()
  })

  it('the rebuild keeps the rows that were already there', async () => {
    const db = await grown(MOOD_V1, MOOD_V2)
    const rows = await db.note.findMany({}) as Array<{ mood: string; body: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ mood: 'sad', body: 'before' })
    await db.$close()
  })

  it('a removed enum member stops being writable — the validator, not the CHECK', async () => {
    const db = await grown(MOOD_V2, MOOD_V1)
    await expect(db.note.create({ data: { mood: 'furious', body: 'x' } })).rejects.toThrow(/furious/)
    await db.$close()
  })

  it('an unchanged enum migrates nothing — no rebuild on every boot', async () => {
    const dir  = tempDir('litestone-check-')
    const path = join(dir, 'stable.db')
    const a = await createClient({ db: path, schema: MOOD_V2 })
    autoMigrate(a)
    await a.$close()

    // The second open must find the schema in sync. A CHECK compared by text
    // is exactly the shape that rebuilds forever if the two sides spell it
    // differently, and a rebuild nobody asked for is worse than a diff that
    // says nothing.
    const b = await createClient({ db: path, schema: MOOD_V2 })
    const result = autoMigrate(b)
    expect(result?.applied ?? 0).toBe(0)
    await b.$close()
  })

  it('parseChecks reads a column-level and a table-level constraint alike', () => {
    const sql = `CREATE TABLE "n" (
      "id" INTEGER PRIMARY KEY,
      "mood" TEXT NOT NULL CHECK ("mood" IN ('happy', 'sad')),
      "tags" TEXT,
      CHECK (json_valid("tags") AND json_type("tags") = 'array')
    )`
    expect(parseChecks(sql)).toEqual([
      `"mood" IN ('happy', 'sad')`,
      `json_valid("tags") AND json_type("tags") = 'array'`,
    ].sort())
  })
})

/**
 * A blocked column add reports `blocked`, on the ALTER path as well as the
 * rebuild one (`FJS-604`).
 *
 * The hole was narrow and the consequence was not: adding one NOT NULL column
 * with no default to a populated table does not need a rebuild, so the diff
 * collected it as `blockedAdds` and `autoMigrate` looked only at the rebuild
 * list. The SQL generator wrote the ALTER out as a comment — correctly — and
 * the run reported `migrated` with `applied: 0`. An application then ran
 * against a table missing a column its own seed declares, and every write of
 * that column was stripped by mass-assignment protection.
 */
describe('a blocked column add is reported, not reported as success', () => {
  test('the ALTER path answers `blocked` and applies nothing', async () => {
    const dir  = mkdtempSync(join(tmpdir(), 'litestone-blocked-'))
    const path = join(dir, 'b.db')
    const v1 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String }`
    const v2 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String  dueAt DateTime }`

    const a = await createClient({ schema: v1, resolveFrom: dir })
    autoMigrate(a)
    await a.doc.create({ data: { n: 'one' } })

    const b = await createClient({ schema: v2, resolveFrom: dir })
    const out = autoMigrate(b) as Record<string, { state: string, reason?: string }>

    expect(out.main.state).toBe('blocked')
    expect(out.main.reason).toMatch(/doc\.dueAt/)
    // The negative control: `migrated` with `applied: 0` was the old answer, and
    // it is indistinguishable from a schema that had nothing to do.
    expect(out.main).not.toHaveProperty('applied')
    rmSync(dir, { recursive: true, force: true })
  })

  // FJS-D428: the diff never consults a row count. Migrating an empty table and
  // refusing a populated one passes on every developer's machine and blocks at
  // the deploy.
  test('an EMPTY table is blocked too — on the ALTER path and on the rebuild path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'litestone-blocked-empty-'))
    const head = (p: string) => `database main { path "${p}" }\n`
    const answer = async (file: string, v1: string, v2: string) => {
      const path = join(dir, file)
      autoMigrate(await createClient({ schema: head(path) + v1, resolveFrom: dir }))
      return autoMigrate(await createClient({ schema: head(path) + v2, resolveFrom: dir })) as
        Record<string, { state: string, reason?: string }>
    }

    const alter = await answer('alter.db',
      'model Doc { id Int @id @default(autoincrement())  n String }',
      'model Doc { id Int @id @default(autoincrement())  n String  dueAt DateTime }')
    expect(alter.main.state).toBe('blocked')
    expect(alter.main.reason).toMatch(/doc\.dueAt/)

    // A type change forces the table rebuild; the new column rides along.
    const rebuild = await answer('rebuild.db',
      'model Doc { id Int @id @default(autoincrement())  n String }',
      'model Doc { id Int @id @default(autoincrement())  n Int  dueAt DateTime }')
    expect(rebuild.main.state).toBe('blocked')
    expect(rebuild.main.reason).toMatch(/doc\.dueAt/)
    rmSync(dir, { recursive: true, force: true })
  })

  test('an OPTIONAL column on the same table still migrates', async () => {
    // The rule has to be about the column, not about the path — otherwise the
    // fix above turns every ordinary column add into a refusal.
    const dir  = mkdtempSync(join(tmpdir(), 'litestone-blocked-ok-'))
    const path = join(dir, 'b.db')
    const v1 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String }`
    const v2 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String  dueAt DateTime? }`

    const a = await createClient({ schema: v1, resolveFrom: dir })
    autoMigrate(a)
    await a.doc.create({ data: { n: 'one' } })

    const b = await createClient({ schema: v2, resolveFrom: dir })
    const out = autoMigrate(b) as Record<string, { state: string }>
    expect(out.main.state).toBe('migrated')
    expect(await b.doc.findFirst({})).toHaveProperty('dueAt', null)
    rmSync(dir, { recursive: true, force: true })
  })
})

/**
 * An EXPRESSION default routes through the rebuild, because `ALTER TABLE ADD
 * COLUMN` cannot take one (`FJS-605`).
 *
 * SQLite allows an expression default in `CREATE TABLE` and refuses it in an
 * ALTER, where it wants a constant. `@default(now())` emits
 * `DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`, so the generated ALTER
 * threw `near "(": syntax error` out of `autoMigrate` — naming no column, no
 * table and no schema line, at application boot.
 *
 * The rebuild path already did the right thing: it omits added columns from the
 * copy, so the new table's own DEFAULT fills them for every existing row. What
 * was missing was the classification.
 */
describe('an expression default cannot be ALTERed in', () => {
  test('it rebuilds instead of throwing, and existing rows get the value', async () => {
    const dir  = mkdtempSync(join(tmpdir(), 'litestone-exprdefault-'))
    const path = join(dir, 'e.db')
    const v1 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String }`
    const v2 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String  dueAt DateTime @default(now()) }`

    const a = await createClient({ schema: v1, resolveFrom: dir })
    autoMigrate(a)
    await a.doc.create({ data: { n: 'one' } })

    const b = await createClient({ schema: v2, resolveFrom: dir })
    const out = autoMigrate(b) as Record<string, { state: string }>
    expect(out.main.state).toBe('migrated')

    const row = await b.doc.findFirst({}) as { dueAt: string }
    // The row that existed BEFORE the column did has a value, which is the
    // whole reason a rebuild is the right path rather than a refusal.
    expect(typeof row.dueAt).toBe('string')
    expect(Number.isNaN(Date.parse(row.dueAt))).toBe(false)
    rmSync(dir, { recursive: true, force: true })
  })

  test('a CONSTANT default still takes the cheap ALTER', async () => {
    // The negative control. Treating every default as an expression would
    // rebuild every table that gains an ordinary column, which is slow and
    // takes the app's own indexes and triggers with it (`FJS-183`).
    const dir  = mkdtempSync(join(tmpdir(), 'litestone-constdefault-'))
    const path = join(dir, 'c.db')
    const v1 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String }`
    const v2 = `database main { path "${path}" }\nmodel Doc { id Int @id @default(autoincrement())  n String  hits Int @default(0) }`

    const a = await createClient({ schema: v1, resolveFrom: dir })
    autoMigrate(a)
    await a.doc.create({ data: { n: 'one' } })

    const b = await createClient({ schema: v2, resolveFrom: dir })
    const out = autoMigrate(b) as Record<string, { state: string, sql?: string }>
    expect(out.main.state).toBe('migrated')
    expect(out.main.sql).toMatch(/ALTER TABLE "doc" ADD COLUMN "hits"/)
    expect(out.main.sql).not.toMatch(/rebuild "doc"/)
    rmSync(dir, { recursive: true, force: true })
  })
})

// ─── destructive changes ──────────────────────────────────────────────────────
//
// `diffColumns` is a name-set diff with no rename detection, so a rename is a
// drop plus an add and the rebuild copies only what the two tables share
// (`FJS-641`). Three shapes had three behaviors and two of them were silent:
// a rename destroyed values reporting `migrated`, a plain drop did the same,
// and a type change SQLite could not satisfy threw a raw `SQLiteError` out of
// `autoMigrate` and killed the app at boot (`FJS-645`).
//
// The negative control is the point of every case here: `keep` is asserted to
// survive alongside, because a migration that refused everything would look
// identical from the refused side.

describe('autoMigrate — a change that destroys data', () => {
  const D1 = `model Doc { id Int @id @default(autoincrement())  body String?  keep String? }`
  const lab = async (schema = D1) => {
    const dir = tempDir('litestone-loss-')
    const db  = await createClient({ schema, db: join(dir, 'a.db'), resolveFrom: dir })
    autoMigrate(db, parse(schema))
    await db.doc.create({ data: { body: 'the payload', keep: 'kept' } })
    return db
  }
  const rows = (db: any) => db.asSystem().sql`SELECT * FROM doc`

  it('blocks a rename, and says what it thinks you meant', async () => {
    const db = await lab()
    const r  = autoMigrate(db, parse(`model Doc { id Int @id @default(autoincrement())  content String?  keep String? }`))
    expect(r.main.state).toBe('blocked')
    expect(r.main.dataLoss).toEqual([{ table: 'doc', columns: ['body'], renameTo: 'content' }])
    expect((await rows(db))[0].body).toBe('the payload')
    db.$close()
  })

  it('blocks a plain drop too — it is the same mechanism and equally silent', async () => {
    const db = await lab()
    const r  = autoMigrate(db, parse(`model Doc { id Int @id @default(autoincrement())  keep String? }`))
    expect(r.main.state).toBe('blocked')
    expect(r.main.dataLoss[0].renameTo).toBe(null)   // nothing was added, so no guess
    expect((await rows(db))[0].body).toBe('the payload')
    db.$close()
  })

  it('re-announces on the next boot rather than going quiet', async () => {
    // The hash is withheld, which is what the two older blocked rules do and
    // what stops a blocked schema from looking in-sync a moment later.
    const db = await lab()
    const V2 = parse(`model Doc { id Int @id @default(autoincrement())  keep String? }`)
    expect(autoMigrate(db, V2).main.state).toBe('blocked')
    expect(autoMigrate(db, V2).main.state).toBe('blocked')
    db.$close()
  })

  it('applies it when the caller says the loss is intended', async () => {
    const db = await lab()
    const r  = autoMigrate(db, parse(`model Doc { id Int @id @default(autoincrement())  keep String? }`),
                           { acceptDataLoss: true })
    expect(r.main.state).toBe('migrated')
    const after = await rows(db)
    expect('body' in after[0]).toBe(false)
    expect(after[0].keep).toBe('kept')      // the control: only the named column went
    db.$close()
  })

  it('does not block a change that takes nothing away', async () => {
    const db = await lab()
    const r  = autoMigrate(db, parse(`model Doc { id Int @id @default(autoincrement())  body String?  keep String?  extra String? }`))
    expect(r.main.state).toBe('migrated')
    expect((await rows(db))[0].body).toBe('the payload')
    db.$close()
  })

  it('grades a rebuild SQLite refuses instead of throwing out of the migrator', async () => {
    // A STRICT table takes no TEXT into an INTEGER column, so the copy fails.
    // The transaction rolls back either way — what was missing is that the
    // caller heard about it in the same vocabulary as the other refusals.
    const db = await lab()
    const r  = autoMigrate(db, parse(`model Doc { id Int @id @default(autoincrement())  body Int?  keep String? }`))
    expect(r.main.state).toBe('failed')
    expect(r.main.reason).toContain('SQLite refused the rebuild')
    expect((await rows(db))[0].body).toBe('the payload')
    db.$close()
  })
})

describe('create — a destructive migration is banner-marked in the file', () => {
  it('names the columns whose values the file will delete', async () => {
    // The file IS the review step here, which is why this warns rather than
    // refusing: the header already listed `- col body` at the same weight as
    // every other line of the diff.
    const { dir, db } = freshLab()
    create(db, parse(V1), 'initial', dir)
    await apply(db, dir)
    db.run(`INSERT INTO post (title, views) VALUES ('Hello', 42)`)

    create(db, parse(`model Post { id Int @id  heading String  views Int @default(0) }`), 'rename', dir)
    const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
    const sql   = readFileSync(join(dir, files[files.length - 1]), 'utf8')
    expect(sql).toContain('DESTRUCTIVE')
    expect(sql).toContain('post.title')
    expect(sql).toContain('RENAME COLUMN "title" TO "heading"')
  })

  it('leaves an additive migration unmarked', async () => {
    const { dir, db } = freshLab()
    create(db, parse(V1), 'initial', dir)
    await apply(db, dir)
    create(db, parse(`model Post { id Int @id  title String  views Int @default(0)  extra String? }`), 'add', dir)
    const files = readdirSync(dir).filter(f => f.endsWith('.sql')).sort()
    expect(readFileSync(join(dir, files[files.length - 1]), 'utf8')).not.toContain('DESTRUCTIVE')
  })
})

describe('apply — a destructive file waits for its loss to be accepted in it', () => {
  // `migrate dev` created the file and applied it in one call, so the banner was
  // a review nobody had to hold: a rename deleted 3 of 3 values, exit 0 (FJS-1784).
  const RENAMED = `model Post { id Int @id  heading String @default("")  views Int @default(0) }`
  const latest  = (dir: string) => join(dir, listMigrationFiles(dir).at(-1)!)
  const titles  = (db: Database) => db.query('SELECT * FROM post ORDER BY id').all()

  it('create returns the loss it wrote, and apply runs nothing while the box says no', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    // A pending additive file before it: refused for the whole run, so the
    // database is never left between two schemas.
    create(db, parse(`model Post { id Int @id  title String  views Int @default(0)  extra String? }`), 'add', dir)
    const r = create(db, parse(RENAMED), 'rename', dir)
    expect(r.loss).toEqual([{ table: 'post', columns: ['title', 'extra'], renameTo: null }])
    expect(readFileSync(r.filePath!, 'utf8')).toContain('Accept data loss: no')

    const before = titles(db)
    const a = await apply(db, dir)
    expect(a.refused).toBe(true)
    expect(a.applied).toEqual([])
    expect(a.failed).toBe(r.name)
    expect(a.error).toContain('Accept data loss: no')
    expect(titles(db)).toEqual(before)
    expect(appliedMigrations(db).map(m => m.name)).toHaveLength(1)
  })

  it('applies once the box says yes — the line a deploy replays', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const r = create(db, parse(RENAMED), 'rename', dir)
    writeFileSync(r.filePath!, readFileSync(r.filePath!, 'utf8').replace('Accept data loss: no', 'Accept data loss: yes'))
    const a = await apply(db, dir)
    expect(a.error).toBeUndefined()
    expect(titles(db)).toEqual([{ id: 1, heading: '', views: 42 }, { id: 2, heading: '', views: 7 }])
  })

  it('applies the rename the box suggests once the box is gone, and keeps the values', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const r = create(db, parse(RENAMED), 'rename', dir)
    writeFileSync(r.filePath!, [
      `-- Litestone migration`,
      `ALTER TABLE "post" RENAME COLUMN "title" TO "heading";`,
    ].join('\n'))
    const a = await apply(db, dir)
    expect(a.error).toBeUndefined()
    expect(titles(db)).toEqual([{ id: 1, heading: 'Hello', views: 42 }, { id: 2, heading: 'World', views: 7 }])
  })

  it('an additive file carries no box and returns no loss', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const r = create(db, parse(`model Post { id Int @id  title String  views Int @default(0)  extra String? }`), 'add', dir)
    expect(r.loss).toEqual([])
    expect((await apply(db, dir)).error).toBeUndefined()
    expect(readFileSync(latest(dir), 'utf8')).not.toContain('Accept data loss')
  })
})

describe('apply — a migration that moves a key without a rebuild', () => {
  // A natural key is corrected by UPDATE, and with foreign_keys OFF nothing
  // raises on the children it strands, so a check scoped to rebuild statements
  // committed them and the NEXT migration was refused for them (FJS-1473).
  const V_REL = `
model Author {
  id    Int    @id
  name  String
  posts Post[]
}
model Post {
  id       Int    @id
  authorId Int
  author   Author @relation(fields: [authorId], references: [id])
}
`
  const seeded = async () => {
    const { dir, db } = freshLab()
    create(db, parse(V_REL), 'initial', dir)
    await apply(db, dir)
    db.run(`INSERT INTO author (id, name) VALUES (1, 'Ada')`)
    db.run(`INSERT INTO post (id, authorId) VALUES (10, 1)`)
    return { dir, db }
  }

  for (const [label, stmt] of [
    ['an UPDATE of the parent key', `UPDATE "author" SET "id" = 9 WHERE "id" = 1;`],
    ['an UPDATE of the child key to a value nothing holds', `UPDATE "post" SET "authorId" = 7 WHERE "id" = 10;`],
    ['a REPLACE INTO that repoints the child', `REPLACE INTO "post" (id, authorId) VALUES (10, 7);`],
    ['an INSERT OR REPLACE that repoints the child', `INSERT OR REPLACE INTO "post" (id, authorId) VALUES (10, 7);`],
    ['a CTE-led UPDATE', `WITH k AS (SELECT 1 AS id) UPDATE "author" SET "id" = 9 WHERE "id" IN (SELECT id FROM k);`],
  ] as const) {
    it(`${label} is refused and rolled back`, async () => {
      const { dir, db } = await seeded()
      writeFileSync(join(dir, '20990101000001_move.sql'), stmt)
      const res = await apply(db, dir)
      expect(res.failed).toBe('20990101000001_move.sql')
      expect(String(res.error)).toContain('foreign key violation')
      expect(String(res.error)).not.toContain('A rebuild copies')
      expect(String(res.error)).toMatch(/This migration ran (UPDATE|REPLACE|INSERT|WITH)/)
      expect(db.query('PRAGMA foreign_key_check').all()).toEqual([])
    })
  }

  it('an INSERT naming a parent the database does not hold is not blamed on a rebuild', async () => {
    const { dir, db } = await seeded()
    writeFileSync(join(dir, '20990101000001_load.sql'), `INSERT INTO "post" (id, authorId) VALUES (11, 99);`)
    const res = await apply(db, dir)
    expect(res.failed).toBe('20990101000001_load.sql')
    expect(String(res.error)).not.toContain('A rebuild copies')
  })

  it('an additive migration still skips the whole-database walk', async () => {
    // The walk is the cost the kind-scoping exists to avoid, so a stranded row
    // left by some earlier raw write does not refuse an ADD COLUMN.
    const { dir, db } = await seeded()
    db.run('PRAGMA foreign_keys = OFF')
    db.run(`INSERT INTO post (id, authorId) VALUES (12, 404)`)
    writeFileSync(join(dir, '20990101000001_add.sql'), `ALTER TABLE "post" ADD COLUMN "note" TEXT;`)
    expect((await apply(db, dir)).failed).toBeUndefined()
  })
})

// FJS-2124 — verify() compared every database against main's models.
describe('verify on a secondary database', () => {
  const schemaText = `
    database main { path ":memory:" }
    database sync { path ":memory:" }
    model Doc  { id Int @id  n String  @@db(main) }
    model Pull { id Int @id  at String @@db(sync) }
  `

  test('a fully migrated secondary database is in sync, and drift in it is still drift', async () => {
    const { parse } = await import('../src/core/parser.js')
    const { createForDatabase, apply, verify } = await import('../src/core/migrations.js')
    const result = parse(schemaText)
    const dir    = tempDir('verify-secondary')
    const db     = new Database(':memory:')

    createForDatabase(db, result, 'sync', 'init', dir)
    await apply(db, dir)

    expect(verify(db, result, dir, { dbName: 'sync' }).state).toBe('in-sync')

    db.run('ALTER TABLE pull ADD COLUMN extra TEXT')
    const v = verify(db, result, dir, { dbName: 'sync' })
    expect(v.state).toBe('drift')
    expect(v.diff).not.toContain('doc')
    db.close()
  })
})

// A NOT NULL @sequence column on a table with rows has no value to copy, and
// the number is not a default: the rows need numbering per scope AND the counter
// needs seeding, or the next create restarts at 1 beside rows numbered higher
// with no error (FJS-2155).
describe('a @sequence column added to a table with rows', () => {
  const POST = `
model Post {
  id     Int    @id
  title  String
  views  Int    @default(0)
  seq    Int    @sequence(scope: views)
`
  const recipe = (sql: string) => {
    expect(sql).toContain('BLOCKED')
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY "views" ORDER BY "id")')
    expect(sql).toContain('"_litestone_sequences"')
    expect(sql).toContain(`'Post', 'seq'`)
    expect(sql).toContain('MAX(lastNum, excluded.lastNum)')
  }

  it('an ALTER-path block names the numbering and the counter seed', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    recipe(create(db, parse(`${POST}}\n`), 'seq', dir).sql)
  })

  it('a compound scope partitions by every column and seeds the same key the client writes', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const sql = create(db, parse(`${POST.replace('scope: views', 'scope: [views, title]')}}\n`), 'seq', dir).sql
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY "views", "title" ORDER BY "id")')
    expect(sql).toContain(`json_array(CAST("views" AS TEXT), CAST("title" AS TEXT))`)
    expect(sql).toContain('"views" IS NOT NULL AND "title" IS NOT NULL GROUP BY "views", "title"')
  })

  it('a rebuild-path block names them too', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const made = create(db, parse(`${POST}  tag    Tag    @relation(fields: [tagId], references: [id])
  tagId  Int
}
model Tag {
  id    Int    @id
  name  String
}
`), 'seq', dir)
    expect(made.sql).toContain('rebuild BLOCKED')
    recipe(made.sql)
  })

  it('a blocked column that is not a sequence gets no recipe', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const made = create(db, parse(`
model Post {
  id     Int    @id
  title  String
  views  Int    @default(0)
  rating Int
}
`), 'plain', dir)
    expect(made.sql).toContain('BLOCKED')
    expect(made.sql).not.toContain('_litestone_sequences')
  })
})

// An ALTER-path block used to advise ADD COLUMN with a DEFAULT and a backfill,
// which leaves a DEFAULT the schema never declared; apply then refused the
// history and a second rebuild-only-drops-it migration was needed (FJS-2569).
describe('a NOT NULL column added with no default to a table with rows', () => {
  const blockedSchema = `
model Post {
  id     Int    @id
  title  String
  views  Int    @default(0)
  rating Int
  @@index([title])
}
`

  it('the ALTER-path block carries the commented rebuild with a value slot per blocked column', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const made = create(db, parse(blockedSchema), 'rating', dir)
    const sql = made.sql as string
    expect(sql).toContain('rebuild BLOCKED')
    expect(sql).toMatch(/-- INSERT INTO "post__new" \([^)]*"rating"[^)]*\)/)
    expect(sql).toMatch(/-- .*NULL \/\* .*"rating"/)
    expect(sql).toMatch(/-- CREATE INDEX .*idx_post_title/)
    expect(sql).not.toMatch(/ADD COLUMN "rating"/)
  })

  it('filling the slot and deleting the BLOCKED line applies, with no DEFAULT left on the column', async () => {
    const { dir, db } = freshLab()
    await seedV1(db, dir)
    const made = create(db, parse(blockedSchema), 'rating', dir)
    const path = made.filePath!
    const all = readFileSync(path, 'utf8').split('\n')
    const start = all.findIndex(l => l.startsWith('-- -- rebuild "post"'))
    const end = all.findIndex(l => l.includes('"post": add indexes'))
    const filled = all
      .map((l, i) => {
        if (i < start && /^--\s+"post": rebuild BLOCKED/.test(l)) return '--'
        if (i < start || i >= end) return l
        return l.replace(/^-- ?/, '').replace(/NULL \/\*[^*]*\*\//, '3')
      })
      .join('\n')
    writeFileSync(path, filled)

    const res = await apply(db, dir)
    expect(res.failed).toBeUndefined()
    expect(res.refused).toBeUndefined()
    const rating = (db.query(`PRAGMA table_info(post)`).all() as { name: string; dflt_value: unknown; notnull: number }[])
      .find(c => c.name === 'rating')!
    expect(rating.notnull).toBe(1)
    expect(rating.dflt_value).toBeNull()
    expect((db.query(`SELECT COUNT(*) c FROM post WHERE rating = 3`).get() as { c: number }).c).toBe(2)
  })
})

// FJS-2426: apply, status and verify take the SQLite handle while autoMigrate
// beside them takes the client; a client handed to one used to die in
// ensureTrackingTable with `"run" is not a table in this schema`.
describe('apply, status and verify refuse a client by name (FJS-2426)', () => {
  const setup = async () => {
    const { dir, db } = freshLab()
    const client = await createClient({ db: ':memory:', schema: V1 })
    return { dir, db, client }
  }

  it('status', async () => {
    const { dir, client } = await setup()
    expect(() => migrationStatus(client as any, dir)).toThrow(/\$rawDbs\.main/)
  })

  it('apply', async () => {
    const { dir, client } = await setup()
    await expect(apply(client as any, dir)).rejects.toThrow(/\$rawDbs\.main/)
  })

  it('verify', async () => {
    const { dir, client } = await setup()
    expect(() => verify(client as any, parse(V1), dir)).toThrow(/\$rawDbs\.main/)
  })

  it('a raw handle still works', async () => {
    const { dir, db } = await setup()
    expect(migrationStatus(db, dir)).toEqual([])
  })
})

// FJS-2758: removing a model wrote its DROP TABLE commented out, outside the
// approval a column delete gets, and the orphan then made every later diff dirty.
describe('a removed model is a loss the file and autoMigrate both ask about', () => {
  const WITH_NOTE = `model Post { id Int @id  title String  views Int @default(0) }
model Note { id Int @id  body String }`
  const WITHOUT   = `model Post { id Int @id  title String  views Int @default(0) }`
  const tables    = (db: Database) =>
    (db.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'`).all() as any[]).map(r => r.name).sort()

  const seed = async (db: Database, dir: string) => {
    create(db, parse(WITH_NOTE), 'initial', dir)
    await apply(db, dir)
    db.run(`INSERT INTO note (body) VALUES ('keep me')`)
  }

  it('create writes a real DROP TABLE behind the DESTRUCTIVE box, and apply waits for the yes', async () => {
    const { dir, db } = freshLab()
    await seed(db, dir)
    const r = create(db, parse(WITHOUT), 'drop-note', dir)
    expect(r.loss).toEqual([{ table: 'note', columns: [], renameTo: null, wholeTable: true }])
    const text = readFileSync(r.filePath!, 'utf8')
    expect(text).toMatch(/^DROP TABLE IF EXISTS "note";$/m)
    expect(text).toContain('Accept data loss: no')

    const a = await apply(db, dir)
    expect(a.refused).toBe(true)
    expect(tables(db)).toContain('note')

    acceptLoss(r.filePath!)
    const b = await apply(db, dir)
    expect(b.error).toBeUndefined()
    expect(tables(db)).not.toContain('note')
  })

  it('a table dropped through the file leaves nothing for the next create to report', async () => {
    const { dir, db } = freshLab()
    await seed(db, dir)
    const r = create(db, parse(WITHOUT), 'drop-note', dir)
    acceptLoss(r.filePath!)
    await apply(db, dir)
    expect(create(db, parse(WITHOUT), 'again', dir).created).toBe(false)
  })

  it('autoMigrate refuses the drop without acceptDataLoss and makes it with it', () => {
    const db = new Database(':memory:')
    autoMigrate({ $db: db }, parse(WITH_NOTE))
    db.run(`INSERT INTO note (body) VALUES ('keep me')`)

    const refused = autoMigrate({ $db: db }, parse(WITHOUT)).main
    expect(refused.state).toBe('blocked')
    expect(refused.dataLoss).toEqual([{ table: 'note', columns: [], renameTo: null, wholeTable: true }])
    expect(tables(db)).toContain('note')

    expect(autoMigrate({ $db: db }, parse(WITHOUT), { acceptDataLoss: true }).main.state).toBe('migrated')
    expect(tables(db)).not.toContain('note')
  })
})

// ─── Two processes applying one history (FJS-4762) ───────────────────────────
// The loser read the journal before the winner committed, waited on BEGIN
// IMMEDIATE, then ran a file the winner had already applied: workbench's four
// snapshot generators booting one fresh chat.db died on UNIQUE
// _litestone_migrations.name in every CI run on a clean checkout.
describe('apply run by two processes at once (FJS-4762)', () => {
  it('skips a file a peer applied while this process waited for the lock', async () => {
    const root = tempDir('litestone-race-')
    const dir  = join(root, 'migrations')
    const file = join(root, 'race.db')
    mkdirSync(dir, { recursive: true })
    // Slow enough that the peer still holds the write lock when this process reads.
    writeFileSync(join(dir, '20260101000000_slow.sql'),
      `CREATE TABLE "t" ("n" INTEGER);\nINSERT INTO "t" WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 2000000) SELECT x FROM c;\n`)
    writeFileSync(join(dir, '20260101000001_more.sql'), `CREATE TABLE "u" ("id" INTEGER);\n`)

    const engine = new URL('../src/core/engine.js', import.meta.url).pathname
    const migs   = new URL('../src/core/migrations.js', import.meta.url).pathname
    const peer   = join(root, 'peer.mjs')
    writeFileSync(peer, `
      import { openWalDatabase } from ${JSON.stringify(engine)}
      import { apply } from ${JSON.stringify(migs)}
      const db = openWalDatabase(${JSON.stringify(file)}, { create: true })
      const r = await apply(db, ${JSON.stringify(dir)})
      db.close()
      process.exit(r.error ? 1 : 0)
    `)
    // The journal and WAL must exist before the peer locks, or this process's
    // first read would itself wait on the lock and see the committed state.
    const seed = openWalDatabase(file, { create: true }); appliedMigrations(seed); seed.close()

    const child = Bun.spawn(['bun', peer], { stderr: 'pipe' })
    const probe = new Database(file)
    const peerHoldsLock = () => {
      try { probe.run('BEGIN IMMEDIATE'); probe.run('ROLLBACK'); return false } catch { return true }
    }
    const until = Date.now() + 10_000
    while (!peerHoldsLock()) {
      if (Date.now() > until) throw new Error('the peer never took the write lock')
      await Bun.sleep(5)
    }
    probe.close()

    const db = openWalDatabase(file, { busyTimeout: 30_000 })
    const r  = await apply(db, dir)
    expect(await child.exited).toBe(0)
    expect(r.error).toBeUndefined()
    expect(db.query('SELECT count(*) AS n FROM "t"').get()).toEqual({ n: 2_000_000 })
    expect(appliedMigrations(db).map(m => m.name)).toEqual(['20260101000000_slow.sql', '20260101000001_more.sql'])
    db.close()
  }, 60_000)
})

// The copy names COLUMNS, as the DDL beside it does. Naming fields failed every
// rebuild of a model carrying a field-level @map (FJS-4876).
describe('a rebuild over @map\'d fields', () => {
  const fee = (note: string, more = '') => `
model Fee {
  id     Int     @id @map("fee_id")
  units  Int     @map("u_n")
  note   ${note}
  twice  Int?    @generated("{units} * 2", stored) @map("dbl")
${more}}
`
  const seedFee = async (db: Database, dir: string, src = fee('String')) => {
    create(db, parse(src), 'initial', dir)
    await apply(db, dir)
    db.run(`INSERT INTO fee (fee_id, u_n, note) VALUES (4, 500, 'a'), (9, 7, 'b')`)
  }

  it('copies the rows, by file and by autoMigrate', async () => {
    for (const run of [
      async (db: Database, dir: string, pr: any) => { create(db, pr, 'optional', dir); await apply(db, dir) },
      async (db: Database, _dir: string, pr: any) => { autoMigrate({ $db: db }, pr) },
    ]) {
      const { dir, db } = freshLab()
      await seedFee(db, dir)
      const pr = parse(fee('String?'))
      expect(pr.errors).toEqual([])
      await run(db, dir, pr)
      expect(db.query('SELECT fee_id, u_n, note, dbl FROM fee ORDER BY fee_id').all()).toEqual([
        { fee_id: 4, u_n: 500, note: 'a', dbl: 1000 }, { fee_id: 9, u_n: 7, note: 'b', dbl: 14 },
      ])
      expect(db.query('PRAGMA table_info(fee)').all().find((c: any) => c.name === 'note')).toMatchObject({ notnull: 0 })
      db.close()
    }
  })

  it('leaves an added mapped column to its DEFAULT', async () => {
    const { dir, db } = freshLab()
    await seedFee(db, dir)
    create(db, parse(fee('String?', `  kind   String  @default("flat") @map("k_d")\n`)), 'kind', dir)
    await apply(db, dir)
    expect(db.query('SELECT fee_id, u_n, k_d FROM fee ORDER BY fee_id').all()).toEqual([
      { fee_id: 4, u_n: 500, k_d: 'flat' }, { fee_id: 9, u_n: 7, k_d: 'flat' },
    ])
    db.close()
  })

  it('a @sequence recipe names columns, and keys the counter by the field', async () => {
    const { dir, db } = freshLab()
    await seedFee(db, dir)
    const sql = create(db, parse(fee('String?', `  seq    Int     @sequence(scope: units) @map("s_q")\n`)), 'seq', dir).sql
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY "u_n" ORDER BY "fee_id") AS "s_q"')
    expect(sql).toContain(`SELECT 'Fee', 'seq', CAST("u_n" AS TEXT), MAX("s_q")`)
    db.close()
  })
})
