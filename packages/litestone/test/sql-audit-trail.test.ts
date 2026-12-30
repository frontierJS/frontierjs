// sql-audit-trail.test.ts — an audit trail that is an ordinary table.
//
// `@@trail(x)` could only ever name a `driver trail` database: a directory of
// append-only jsonl, reachable by no join, no policy, no screen and no
// litestream replica. So an app that wanted a trail its own UI could show had
// to write a SECOND one by hand beside it — which is what basecamp does, and
// that duplication is the argument for this feature rather than a story about
// it (`IDEAS/shipped/logbook.md`).
//
// The rule that makes it safe: on a SQLite database `model` is REQUIRED. There
// is nothing to synthesize into — a table the app never declared cannot carry a
// gate, a policy, an index or a migration, and those are the entire reason to
// put the trail here instead.

import { describe, test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient, autoMigrate } from '../src/index.js'
import { parse } from '../src/core/parser.js'

const tick = () => new Promise((r) => setImmediate(r))

const TRAIL = `
  id            Int      @id @default(autoincrement())
  operation     String
  model         String
  field         String?
  recordId      String?
  before        Json?
  after         Json?
  actorId       String?
  actorType     String?
  correlationId String?
  source        String?
  origin        String?
  ip            String?
  userAgent     String?
  tenant        String?
  meta          Json?
  createdAt     DateTime @default(now())
`

async function client(schema: string) {
  const db: any = await createClient({ schema, db: ':memory:' })
  await autoMigrate(db)
  return db
}

describe('a trail in SQLite', () => {

  test('writes a real row, and the JSON columns come back parsed', async () => {
    // The jsonl trail answers `before`/`after` as STRINGS, so
    // nothing in it joins to anything — a record rather than a dimension. A
    // column typed `Json` round-trips as the value.
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} }
      model Thing { id Int @id  name String  @@trail(main) }
    `)
    await db.asSystem().thing.create({ data: { id: 1, name: 'one' } })
    await tick()

    const rows = await db.asSystem().auditRow.findMany({})
    expect(rows).toHaveLength(1)
    expect(rows[0].operation).toBe('create')
    expect(rows[0].recordId).toBe('1')
    expect(rows[0].after).toEqual({ id: 1, name: 'one' })
    db.$close()
  })

  test('it JOINS — which is the whole reason to put it here', async () => {
    // The one thing a directory of jsonl can never do. An audit screen shows
    // *who*, and a trail that holds an id and cannot reach the row it names
    // makes every reader do the lookup by hand.
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model User { id String @id  email String  entries AuditRow[] }
      model AuditRow {
        ${TRAIL}
        actor User? @relation(fields: [actorId], references: [id])
      }
      model Thing { id Int @id  name String  @@trail(main) }
    `)
    await db.asSystem().user.create({ data: { id: 'u1', email: 'ada@example.test' } })
    await db.$setAuth({ id: 'u1' }).thing.create({ data: { id: 1, name: 'one' } })
    await tick()

    const [row] = await db.asSystem().auditRow.findMany({ include: { actor: true } })
    expect(row.actorId).toBe('u1')
    expect(row.actor?.email).toBe('ada@example.test')
    db.$close()
  })

  test('the trail can be append-only at the Data boundary', async () => {
    // `@@gate(5.8.9.9)` is `example`'s JournalEntry spelling: read at 5, the
    // application writes at 8, and 9 is LOCKED so nothing amends or removes.
    // The engine's own write must still land — it goes through a system
    // context, which grades 8 — and that is the pair worth pinning, because
    // writing 9 for create instead produces a trail that migrates, snapshots,
    // passes every check and refuses the first row the engine writes.
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL}  @@gate(5.8.9.9) }
      model Thing { id Int @id  name String  @@trail(main) }
    `)
    await db.asSystem().thing.create({ data: { id: 1, name: 'one' } })
    await tick()

    expect(await db.asSystem().auditRow.findMany({})).toHaveLength(1)

    // 9 is above asSystem()'s 8, so even the bypass cannot restate it.
    await expect(
      db.asSystem().auditRow.updateMany({ where: {}, data: { operation: 'nope' } })
    ).rejects.toThrow()
    db.$close()
  })

  test('a `driver trail` trail is untouched', async () => {
    // The negative control. This feature adds a second kind of target; it must
    // not quietly change the one every existing app is using.
    const db: any = await createClient({
      schema: `
        database main  { path ":memory:" }
        database audit { path "./audit/" driver trail }
        model Thing { id Int @id  name String  @@trail(audit) }
      `,
      databases: ':memory:',
    })
    await autoMigrate(db)
    await db.asSystem().thing.create({ data: { id: 1, name: 'one' } })
    await tick()
    const rows = await db.asSystem().auditTrail.findMany({})
    expect(rows).toHaveLength(1)
    expect(rows[0].recordId).toBe('1')
    db.$close()
  })
})

describe('the parser says which mistake was made', () => {

  const refuse = (src: string) => {
    const r = parse(src)
    expect(r.valid).toBe(false)
    return r.errors.join('\n')
  }

  test('a SQLite target with no `model` key names the two ways out', () => {
    const msg = refuse(`
      database main { path ":memory:" }
      model Thing { id Int @id  @@trail(main) }
    `)
    expect(msg).toMatch(/is not an audit trail/)
    expect(msg).toMatch(/model <Name>/)
    expect(msg).toMatch(/driver trail/)
  })

  test('`model` on a plain jsonl database is refused — that is storage, not a trail', () => {
    const msg = refuse(`
      database main  { path ":memory:" }
      database bulk  { path "./bulk/" driver jsonl model Row }
      model Row { id Int @id  operation String  model String  createdAt DateTime @default(now()) @@db(bulk) }
    `)
    expect(msg).toMatch(/model key is not valid for jsonl databases/)
  })

  test('a `model` naming a model in a DIFFERENT database is refused', () => {
    const msg = refuse(`
      database main  { path ":memory:" model AuditRow }
      database other { path ":memory:" }
      model AuditRow { id Int @id  operation String  model String  createdAt DateTime @default(now()) @@db(other) }
      model Thing { id Int @id  @@trail(main) }
    `)
    expect(msg).toMatch(/must be assigned to this database/)
  })

  test('a trail model missing the required columns is refused by name', () => {
    const msg = refuse(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { id Int @id  operation String }
      model Thing { id Int @id  @@trail(main) }
    `)
    expect(msg).toMatch(/missing required field 'model'/)
    expect(msg).toMatch(/missing required field 'createdAt'/)
  })

  // Each trail write is a write to a model that trails into the same table, so
  // it files another entry: ~75 rows a second with the server idle (FJS-3729).
  test('`@@trail` on the trail model itself is refused, naming the ways to audit its reader', () => {
    const msg = refuse(`
      database main  { path ":memory:" }
      database audit { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} @@db(audit) @@trail(audit, reads: true) }
    `)
    expect(msg).toMatch(/Model 'AuditRow': @@trail\(audit\)/)
    expect(msg).toMatch(/service/)
    expect(msg).toMatch(/second trail database/)
  })

  test('two trail models trailing into each other are refused too', () => {
    const msg = refuse(`
      database main   { path ":memory:" }
      database audit  { path ":memory:" model AuditRow }
      database audit2 { path ":memory:" model AuditRow2 }
      model AuditRow  { ${TRAIL} @@db(audit)  @@trail(audit2) }
      model AuditRow2 { ${TRAIL} @@db(audit2) @@trail(audit) }
    `)
    expect(msg).toMatch(/Model 'AuditRow': @@trail\(audit2\)/)
  })

  test('a trail model audited into a second trail database parses', () => {
    const r = parse(`
      database main   { path ":memory:" }
      database audit  { path ":memory:" model AuditRow }
      database audit2 { path ":memory:" model AuditRow2 }
      model AuditRow  { ${TRAIL} @@db(audit)  @@trail(audit2, reads: true) }
      model AuditRow2 { ${TRAIL} @@db(audit2) }
    `)
    expect(r.errors).toEqual([])
  })
})

// ─── every write path files an entry ──────────────────────────────────────────
//
// The completeness claim lived in `docs/trail.md` and in nothing else
// (`FJS-1042`). `emitLogs` has eighteen hand-placed call sites against
// `fireEvent`'s three, so *does this verb log* is restated per verb the way
// `verbs-rules.test.ts`'s rules are — and announce got the enumeration this
// funnel never did, which is the wrong way round: an announcement that stops
// firing is a screen that does not move, and an entry that stops being filed is
// discovered by asking the trail a question it cannot answer.
//
// One case per named path, run against a real trail. Each asserts the OPERATION
// and the rows it names, because an entry filed under the wrong verb satisfies
// any test that only counts.

describe('every write path files an entry (FJS-1042)', () => {

  const SCHEMA = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Thing {
      id      Int     @id
      name    String
      state   String  @default("draft")
      deletedAt DateTime?
      @@softDelete
      @@trail(main)
    }
    model Quiet { id Int @id  name String }
  `

  // The trail as the assertions read it: operation, the ids it named, and
  // whether it carried snapshots. Field-level entries would double every row,
  // so the model-level ones are what an enumeration over VERBS is about.
  async function trail(db: any) {
    await tick()
    const rows = await db.asSystem().auditRow.findMany({ orderBy: { id: 'asc' } })
    return rows.filter((r: any) => r.field === null)
      .map((r: any) => ({ op: r.operation, recordId: r.recordId, before: r.before, after: r.after }))
  }

  async function fresh() {
    const db = await client(SCHEMA)
    return db
  }

  test('create · createMany', async () => {
    const db = await fresh()
    await db.asSystem().thing.create({ data: { id: 1, name: 'one' } })
    expect(await trail(db)).toEqual([{ op: 'create', recordId: '1', before: null, after: { id: 1, name: 'one', state: 'draft', deletedAt: null } }])

    const db2 = await fresh()
    await db2.asSystem().thing.createMany({ data: [{ id: 1, name: 'one' }, { id: 2, name: 'two' }] })
    const t2 = await trail(db2)
    expect(t2).toHaveLength(2)
    expect(t2.map((e: any) => e.op)).toEqual(['create', 'create'])
    expect(t2.map((e: any) => e.recordId)).toEqual(['1', '2'])
    // Documented: a bulk write names its rows and never their contents.
    for (const e of t2) { expect(e.before).toBeNull(); expect(e.after).toBeNull() }
    db.$close(); db2.$close()
  })

  test('update · updateMany', async () => {
    const db = await fresh()
    await db.asSystem().thing.createMany({ data: [{ id: 1, name: 'one' }, { id: 2, name: 'two' }] })
    await db.asSystem().thing.update({ where: { id: 1 }, data: { state: 'live' } })
    const one = (await trail(db)).at(-1)
    expect(one.op).toBe('update')
    expect(one.recordId).toBe('1')
    // The single-row half is the one that carries snapshots, and the pair with
    // the bulk row above is what makes the asymmetry an assertion rather than
    // an accident.
    expect(one.before.state).toBe('draft')
    expect(one.after.state).toBe('live')

    await db.asSystem().thing.updateMany({ where: {}, data: { state: 'archived' } })
    const many = (await trail(db)).slice(-2)
    expect(many.map((e: any) => e.op)).toEqual(['update', 'update'])
    expect(many.map((e: any) => e.recordId)).toEqual(['1', '2'])
    expect(many.every((e: any) => e.before === null)).toBe(true)
    db.$close()
  })

  test('upsert files under what it DID — create, then update', async () => {
    // Single `upsert` reaches the trail transitively: it delegates to create
    // and to update. That is the one path in the eleven with no `emitLogs` of
    // its own, so it is the one an enumeration is most likely to lose.
    const db = await fresh()
    await db.asSystem().thing.upsert({ where: { id: 1 }, create: { id: 1, name: 'one' }, update: { name: 'one' } })
    expect((await trail(db)).at(-1).op).toBe('create')
    await db.asSystem().thing.upsert({ where: { id: 1 }, create: { id: 1, name: 'one' }, update: { name: 'moved' } })
    expect((await trail(db)).at(-1).op).toBe('update')
    db.$close()
  })

  test('upsertMany splits its batch, because it did both', async () => {
    const db = await fresh()
    await db.asSystem().thing.create({ data: { id: 1, name: 'one' } })
    await db.asSystem().thing.upsertMany({
      data: [{ id: 1, name: 'moved' }, { id: 2, name: 'two' }],
      conflictTarget: ['id'],
      update: ['name'],
    })
    const ops = (await trail(db)).map((r: any) => r.op)
    expect(ops.filter((o: string) => o === 'create')).toHaveLength(2)
    expect(ops.filter((o: string) => o === 'update')).toHaveLength(1)
    db.$close()
  })

  test('remove · removeMany · restore — a soft delete files, and coming back files as update', async () => {
    const db = await fresh()
    await db.asSystem().thing.createMany({ data: [{ id: 1, name: 'one' }, { id: 2, name: 'two' }] })

    await db.asSystem().thing.remove({ where: { id: 1 } })
    const rm = (await trail(db)).at(-1)
    expect(rm.op).toBe('delete')
    expect(rm.recordId).toBe('1')

    // Documented: a restored row CHANGED STATE, it was not created. Filing it
    // as `create` would make the trail claim the row did not exist before.
    await db.asSystem().thing.restore({ where: { id: 1 } })
    expect((await trail(db)).at(-1).op).toBe('update')

    await db.asSystem().thing.removeMany({ where: {} })
    const rmm = (await trail(db)).slice(-2)
    expect(rmm.map((e: any) => e.op)).toEqual(['delete', 'delete'])
    expect(rmm.map((e: any) => e.recordId)).toEqual(['1', '2'])
    db.$close()
  })

  test('a trash, a restore and a purge are three different entries (FJS-3131)', async () => {
    const db = await fresh()
    await db.asSystem().thing.create({ data: { id: 1, name: 'one' } })

    await db.asSystem().thing.remove({ where: { id: 1 } })
    const trashed = (await trail(db)).at(-1)
    expect(trashed.before.deletedAt).toBeNull()
    expect(trashed.after.deletedAt).not.toBeNull()

    await db.asSystem().thing.restore({ where: { id: 1 } })
    const restored = (await trail(db)).at(-1)
    expect(restored.op).toBe('update')
    expect(restored.before.deletedAt).toBe(trashed.after.deletedAt)
    expect(restored.after.deletedAt).toBeNull()

    await db.asSystem().thing.delete({ where: { id: 1 } })
    const purged = (await trail(db)).at(-1)
    expect(purged.op).toBe('delete')
    expect(purged.before.name).toBe('one')
    expect(purged.after).toBeNull()
    db.$close()
  })

  test('delete · deleteMany — the hard path files too', async () => {
    // A hard delete is the write with the most to answer for and the least
    // left to read: after it there is no row, so an entry that was never filed
    // cannot be reconstructed from anything.
    const db = await fresh()
    await db.asSystem().thing.createMany({ data: [{ id: 1, name: 'one' }, { id: 2, name: 'two' }] })

    await db.asSystem().thing.delete({ where: { id: 1 } })
    const d = (await trail(db)).at(-1)
    expect(d.op).toBe('delete')
    expect(d.recordId).toBe('1')
    expect(d.before.name).toBe('one')

    await db.asSystem().thing.deleteMany({ where: {} })
    const dm = (await trail(db)).at(-1)
    expect(dm.op).toBe('delete')
    expect(dm.recordId).toBe('2')
    db.$close()
  })

  test('a model that declares no trail files nothing', async () => {
    // The control. Every row above passes against an engine that logged every
    // write of every model, which is a different defect wearing this test's
    // green.
    const db = await fresh()
    await db.asSystem().quiet.create({ data: { id: 1, name: 'one' } })
    await db.asSystem().quiet.update({ where: { id: 1 }, data: { name: 'two' } })
    await db.asSystem().quiet.delete({ where: { id: 1 } })
    expect(await trail(db)).toEqual([])
    db.$close()
  })
})

describe('a logged read names its rows whatever it selects (FJS-1422)', () => {
  const schema = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Rule { id Int @id  domain String  @@trail(main, reads: true) }
  `
  const seed = async (db: any) => {
    for (const id of [1, 2, 3]) await db.asSystem().rule.create({ data: { id, domain: `d${id}.com` } })
    await tick()
  }
  const lastReads = async (db: any, n: number) =>
    (await db.asSystem().auditRow.findMany({ where: { operation: 'read' }, orderBy: { id: 'desc' }, limit: n })).reverse()
  const lastRead = async (db: any) =>
    (await db.asSystem().auditRow.findMany({ where: { operation: 'read' }, orderBy: { id: 'desc' }, limit: 1 }))[0]

  test('findMany, findManyAndCount, findFirst and findUnique record the id and hand back only the select', async () => {
    const db = await client(schema)
    await seed(db)

    const rows = await db.asSystem().rule.findMany({ select: { domain: true }, orderBy: { id: 'asc' } })
    expect(rows).toEqual([{ domain: 'd1.com' }, { domain: 'd2.com' }, { domain: 'd3.com' }])
    await tick()
    expect((await lastReads(db, 3)).map((r: any) => r.recordId)).toEqual(['1', '2', '3'])

    const page = await db.asSystem().rule.findManyAndCount({ select: { domain: true }, where: { id: { gt: 1 } }, orderBy: { id: 'asc' } })
    expect(page.rows).toEqual([{ domain: 'd2.com' }, { domain: 'd3.com' }])
    await tick()
    expect((await lastReads(db, 2)).map((r: any) => r.recordId)).toEqual(['2', '3'])

    expect(await db.asSystem().rule.findFirst({ select: { domain: true }, where: { id: 2 } })).toEqual({ domain: 'd2.com' })
    await tick()
    expect((await lastRead(db)).recordId).toBe('2')

    expect(await db.asSystem().rule.findUnique({ select: { domain: true }, where: { id: 3 } })).toEqual({ domain: 'd3.com' })
    await tick()
    expect((await lastRead(db)).recordId).toBe('3')
    db.$close()
  })
})

// FJS-2753 — `driver jsonl` and `driver trail` are parked (FJS-D936): the parse
// says so, which is the artifact that keeps a new schema from picking one up.
describe('a parked driver', () => {
  const names = (src: string) => parse(src).warnings.filter((w: string) => w.includes('FJS-D936'))

  test('driver jsonl and driver trail each warn, naming FJS-D936', () => {
    expect(names('database main { path ":memory:" }\ndatabase logs { path "./l/" driver jsonl }\nmodel A { id Int @id }')).toHaveLength(1)
    expect(names('database main { path ":memory:" }\ndatabase audit { path "./a/" driver trail }\nmodel A { id Int @id }')).toHaveLength(1)
  })

  test('a SQLite trail database does not', () => {
    expect(names(`database main { path ":memory:" model AuditRow }\nmodel AuditRow { ${TRAIL} }\nmodel A { id Int @id @@trail(main) }`)).toHaveLength(0)
  })
})

// FJS-2913 — moving a schema off `driver trail` must leave `$audit` and the
// feature probes working: auth and mcp record sign-ins and tool calls through
// them, and both went quiet on a SQLite trail with nothing failing.
describe('an event recorded on a SQLite trail', () => {
  const SCHEMA = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Thing { id Int @id  name String  @@trail(main) }
  `

  test('$audit writes into the declared model', async () => {
    const db = await client(SCHEMA)
    await db.asSystem().$audit({ operation: 'login.succeeded', model: 'Thing', actorId: 'u1', meta: { via: 'password' } })
    const [row] = await db.asSystem().auditRow.findMany({})
    expect(row.operation).toBe('login.succeeded')
    expect(row.actorId).toBe('u1')
    db.$close()
  })

  test('$databases names the trail model, so a consumer can tell a trail from a plain database', async () => {
    const db = await client(SCHEMA)
    expect(db.$databases.main.trailModel).toBe('AuditRow')
    db.$close()
  })

  test('$close lands the trail writes still queued instead of dropping them (FJS-2914)', async () => {
    // The jsonl append is synchronous once the tick runs; a SQL insert is not,
    // so a client closed in the same tick as its last write armed the closed
    // throw under the insert. The model name is unique because a lost-write
    // warning is once per model for the life of the process.
    const dir = mkdtempSync(join(tmpdir(), 'fjs-2914-'))
    const schema = `
      database main { path "${dir}/main.db" model AuditRow }
      model AuditRow { ${TRAIL} }
      model CloseRace { id Int @id  name String  @@trail(main) }
    `
    const warns: string[] = []
    const warn = console.warn
    console.warn = (...a: unknown[]) => { warns.push(a.join(' ')) }
    try {
      const db: any = await createClient({ schema })
      await autoMigrate(db)
      await db.asSystem().closeRace.create({ data: { id: 1, name: 'one' } })
      await db.$close()
      expect(warns).toEqual([])
      const again: any = await createClient({ schema })
      const rows = await again.asSystem().auditRow.findMany({})
      expect(rows.map((r: any) => r.model)).toEqual(['CloseRace'])
      again.$close()
    } finally {
      console.warn = warn
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// A read the engine makes to fill or grade a write is not one anybody asked for
// (FJS-3714): the read trail named the parent chart under the caller.
describe('the engine\'s own reads file no read entry (FJS-3714)', () => {
  test('a path default, a connect and a value-set check read a logged parent and leave only the write', async () => {
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} }
      model Encounter { id Int @id  clinic Int  notes Note[]  @@trail(main, reads: true)  @@allow(all, true) }
      model Note {
        id Int @id  encounterId Int  encounter Encounter @relation(fields: [encounterId], references: [id])
        clinic Int @default(encounter.clinic)
        @@trail(main)
        @@allow(all, true)
      }
    `)
    const sys = db.asSystem()
    await sys.encounter.create({ data: { id: 1, clinic: 7 } })
    await tick()
    await sys.auditRow.deleteMany({})

    const note = await db.$setAuth({ id: 5 }).note.create({ data: { id: 1, encounterId: 1 }, system: ['id'] })
    expect(note.clinic).toBe(7)
    await tick()
    const entries = (await sys.auditRow.findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.operation} ${r.model}`)
    expect(entries).toEqual(['create Note'])

    // The caller's own read still files its entry.
    await db.$setAuth({ id: 5 }).encounter.findFirst({ where: { id: 1 } })
    await tick()
    expect((await sys.auditRow.findMany({ where: { operation: 'read' } })).map((r: any) => r.model)).toEqual(['Encounter'])
  })
})

// A read through a relation is a read of the related model (FJS-3709): the
// include door was a way round the read log of every model with reads: true.
describe('a read through a relation files the related model\'s read entry (FJS-3709)', () => {
  const lite = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Patient { id Int @id  name String  notes Note[]  memos Memo[]  @@trail(main, reads: true)  @@allow(all, true) }
    model Note {
      id Int @id  patientId Int  body String
      patient Patient @relation(fields: [patientId], references: [id])
      @@trail(main, reads: true)
      @@allow(all, true)
    }
    model Memo { id Int @id  patientId Int  patient Patient @relation(fields: [patientId], references: [id])  @@allow(all, true) }
  `
  const reads = async (sys: any) =>
    (await sys.auditRow.findMany({ where: { operation: 'read' }, orderBy: { id: 'asc' } }))
      .map((r: any) => `${r.model} ${r.recordId}`).sort()

  test('include and a nested select each file the note, by id', async () => {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.patient.create({ data: { id: 1, name: 'A' } })
    await sys.note.create({ data: { id: 10, patientId: 1, body: 'x' } })
    await sys.note.create({ data: { id: 11, patientId: 1, body: 'y' } })
    await tick()
    await sys.auditRow.deleteMany({})

    const who = db.$setAuth({ id: 5 })
    const p = await who.patient.findFirst({ where: { id: 1 }, include: { notes: true } })
    expect(p.notes.length).toBe(2)
    await tick()
    expect(await reads(sys)).toEqual(['Note 10', 'Note 11', 'Patient 1'])

    await sys.auditRow.deleteMany({})
    const q = await who.patient.findFirst({ where: { id: 1 }, include: { notes: { select: { body: true } } } })
    expect(q.notes).toEqual([{ body: 'x' }, { body: 'y' }])
    await tick()
    expect(await reads(sys)).toEqual(['Note 10', 'Note 11', 'Patient 1'])

    // The other direction: a belongsTo include reads the patient.
    await sys.auditRow.deleteMany({})
    await who.note.findFirst({ where: { id: 10 }, include: { patient: true } })
    await tick()
    expect(await reads(sys)).toEqual(['Note 10', 'Patient 1'])
  })

  test('an include of a model with no read log files nothing extra', async () => {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.patient.create({ data: { id: 1, name: 'A' } })
    await sys.memo.create({ data: { id: 1, patientId: 1 } })
    await tick()
    await sys.auditRow.deleteMany({})
    await db.$setAuth({ id: 5 }).patient.findFirst({ where: { id: 1 }, include: { memos: true } })
    await tick()
    expect(await reads(sys)).toEqual(['Patient 1'])
  })
})

// A refused access is the event a privacy officer most needs, and the policy
// folded into the WHERE made it an empty answer that filed nothing (FJS-3708).
// FJS-D1707: a `denied` entry, carrying the id only where the caller named it.
describe('a refused access files a denied entry (FJS-3708)', () => {
  const lite = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Patient { id Int @id  name String  careId Int  @@trail(main, reads: true)  @@allow(all, careId == auth().id) }
    model Memo { id String @id  careId Int  @@trail(main)  @@allow(all, careId == auth().id) }
  `
  const denied = async (sys: any) =>
    (await sys.auditRow.findMany({ where: { operation: 'denied' }, orderBy: { id: 'asc' } }))
      .map((r: any) => `${r.meta?.attempted} ${r.model} ${r.recordId} ${r.actorId}`)

  async function seeded() {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.patient.create({ data: { id: 1, name: 'Kestrel', careId: 5 } })
    await sys.memo.create({ data: { id: 'm1', careId: 5 } })
    await tick()
    await sys.auditRow.deleteMany({})
    return { db, sys }
  }

  test('a read the policy empties names the id the caller named, and a list names none', async () => {
    const { db, sys } = await seeded()
    const out = db.$setAuth({ id: 9 })
    expect(await out.patient.findUnique({ where: { id: 1 } })).toBeNull()
    expect(await out.patient.findFirst({ where: { id: 1 } })).toBeNull()
    expect(await out.patient.findMany({ where: { name: 'Kestrel' } })).toEqual([])
    await tick()
    expect(await denied(sys)).toEqual(['read Patient 1 9', 'read Patient 1 9', 'read Patient null 9'])
  })

  test('a page past the last row is not a refusal, and a refused page is, by cursor too', async () => {
    const { db, sys } = await seeded()
    const mine = db.$setAuth({ id: 5 })
    await sys.patient.create({ data: { id: 2, name: 'Heron', careId: 5 } })
    expect(await mine.patient.findMany({ limit: 5, offset: 5 })).toEqual([])
    expect(await mine.patient.findMany({ limit: 0 })).toEqual([])
    const first = await mine.patient.findManyCursor({ limit: 1 })
    await sys.patient.delete({ where: { id: 2 } })
    expect((await mine.patient.findManyCursor({ limit: 1, cursor: first.nextCursor })).items).toEqual([])
    await tick()
    expect(await denied(sys)).toEqual([])

    const out = db.$setAuth({ id: 9 })
    expect(await out.patient.findMany({ limit: 5, offset: 5 })).toEqual([])
    expect((await out.patient.findManyCursor({ where: { id: 1 } })).items).toEqual([])
    await tick()
    expect(await denied(sys)).toEqual(['read Patient null 9', 'read Patient 1 9'])
  })

  test('a miss is not a refusal, the caller allowed files a read, and the system files nothing', async () => {
    const { db, sys } = await seeded()
    expect(await db.$setAuth({ id: 9 }).patient.findUnique({ where: { id: 2 } })).toBeNull()
    expect(await db.$setAuth({ id: 9 }).patient.findMany({ where: { name: 'Nobody' } })).toEqual([])
    expect((await db.$setAuth({ id: 5 }).patient.findUnique({ where: { id: 1 } })).name).toBe('Kestrel')
    await sys.patient.findMany({ where: { name: 'Nobody' } })
    await tick()
    expect(await denied(sys)).toEqual([])
    expect((await sys.auditRow.findMany({})).map((r: any) => r.operation)).toEqual(['read'])
  })

  test('a refused write files the verb it tried; a model without reads files no refused read', async () => {
    const { db, sys } = await seeded()
    const out = db.$setAuth({ id: 9 })
    expect(await out.patient.update({ where: { id: 1 }, data: { name: 'x' } })).toBeNull()
    expect(await out.patient.delete({ where: { id: 1 } })).toBeNull()
    expect(await out.memo.updateMany({ where: {}, data: { careId: 9 } })).toEqual({ count: 0 })
    expect(await out.memo.findUnique({ where: { id: 'm1' } })).toBeNull()
    await expect(out.memo.create({ data: { id: 'm2', careId: 5 } })).rejects.toThrow()
    await tick()
    expect(await denied(sys)).toEqual(['update Patient 1 9', 'delete Patient 1 9', 'update Memo null 9', 'create Memo null 9'])
    expect((await sys.patient.findUnique({ where: { id: 1 } })).name).toBe('Kestrel')
  })

  test('a named id is logged only as the id field\'s type, and a refusal inside a rolled-back transaction stays filed', async () => {
    const { db, sys } = await seeded()
    const out = db.$setAuth({ id: 9 })
    await out.memo.update({ where: { id: 'x'.repeat(500) }, data: { careId: 9 } })
    await sys.memo.create({ data: { id: 'x'.repeat(500), careId: 5 } })
    await out.memo.update({ where: { id: 'x'.repeat(500) }, data: { careId: 9 } })
    await expect(out.$transaction(async (tx: any) => {
      await tx.patient.update({ where: { id: 1 }, data: { name: 'x' } })
      throw new Error('roll back')
    })).rejects.toThrow('roll back')
    await tick()
    expect(await denied(sys)).toEqual(['update Memo null 9', 'update Patient 1 9'])
  })
})

// The verbs that build a statement of their own were left out of the refusal
// check, so a caller could count and search a hidden chart unseen (FJS-4999).
describe('a refused search, $search, count, exists, aggregate or groupBy files denied (FJS-4999)', () => {
  const lite = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Patient {
      id Int @id  name String  careId Int  seenAt DateTime?  vec Bytes? @vector(2)
      visits Visit[]
      @@fts([name])  @@label(name)  @@trail(main, reads: true)  @@allow(all, careId == auth().id)
    }
    model Vault { id Int @id  name String  @@fts([name])  @@label(name)  @@trail(main, reads: true)  @@gate(8) }
    model Memo  { id Int @id  name String  @@fts([name])  @@label(name)  @@trail(main)  @@allow(all, true) }
    model Visit { id Int @id  patientId Int  patient Patient @relation(fields: [patientId], references: [id])  @@allow(all, true) }
  `
  const near = new Uint8Array(new Float32Array([1, 0]).buffer)
  const seeded = async () => {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.patient.create({ data: { id: 1, name: 'Kestrel ab', careId: 5, seenAt: '2026-01-02T00:00:00.000Z', vec: near } })
    await sys.vault.create({ data: { id: 1, name: 'Osprey' } })
    await sys.memo.create({ data: { id: 1, name: 'Shared Heron' } })
    await sys.patient.create({ data: { id: 2, name: 'Heron', careId: 5 } })
    await tick()
    /** The denied entries `fn` filed. */
    const filed = async (fn: () => Promise<unknown>) => {
      await sys.auditRow.deleteMany({})
      try { await fn() } catch (e: any) { if (e.name !== 'AccessDeniedError') throw e }
      await tick()
      const rows = await sys.auditRow.findMany({ where: { operation: 'denied' }, orderBy: { id: 'asc' } })
      return rows.map((r: any) => `${r.meta?.attempted} ${r.model} ${r.recordId}`)
    }
    return { sys, out: db.$setAuth({ id: 9 }), mine: db.$setAuth({ id: 5 }), filed }
  }
  const day = { by: ['seenAt'], interval: { seenAt: 'day' }, _count: true, where: { seenAt: { gte: '2026-01-01', lte: '2026-01-03' } } }

  test('each verb files one entry, and the id only where the caller named it', async () => {
    const { out, filed } = await seeded()
    for (const [fn, id] of [
      [() => out.patient.count({ where: { id: 1 } }), 1],
      [() => out.patient.exists({ where: { id: 1 } }), 1],
      [() => out.patient.count(), null],
      [() => out.patient.aggregate({ _count: true, _max: { careId: true } }), null],
      [() => out.patient.groupBy({ by: ['careId'], _count: true }), null],
      [() => out.patient.groupBy(day), null],
      [() => out.patient.search('kestrel'), null],
      [() => out.patient.search('kestrel', { where: { id: 1 } }), 1],
      [() => out.patient.search('kestrel', { orderBy: { name: 'asc' } }), null],
      [() => out.$search('kestrel'), null],
      [() => out.$search('ab'), null],
      [() => out.patient.findFirst({ orderBy: { vec: { near: [1, 0] } } }), null],
      [() => out.patient.findManyAndCount({ orderBy: { vec: { near: [1, 0] } } }), null],
    ] as const) expect([fn.toString(), await filed(fn)]).toEqual([fn.toString(), [`read Patient ${id}`]])
  })

  test('a word nothing holds, an answer the caller may read, and the system file none', async () => {
    const { out, mine, sys, filed } = await seeded()
    for (const fn of [
      () => out.patient.search('nobody'),
      () => out.$search('nobody'),
      () => out.patient.count({ where: { id: 99 } }),
      () => mine.patient.search('kestrel', { offset: 5 }),
      () => mine.patient.search('kestrel', { limit: 0 }),
      () => mine.$search('kestrel', { offset: 5 }),
      () => mine.patient.aggregate({ _sum: { careId: true }, where: { id: 99 } }),
      () => mine.patient.aggregate({ _max: { seenAt: true }, where: { id: 2 } }),
      () => mine.patient.groupBy({ by: ['careId'], _count: true, having: { _count: { gt: 50 } } }),
      () => mine.patient.groupBy({ ...day, where: { seenAt: { gte: '2025-01-01', lte: '2025-01-03' } } }),
      () => sys.patient.search('nobody'),
      () => sys.patient.count({ where: { id: 99 } }),
    ]) expect([fn.toString(), await filed(fn)]).toEqual([fn.toString(), []])
  })

  test('$search over several models is a refusal only when it answers nothing', async () => {
    const { out, filed } = await seeded()
    expect((await out.$search('heron')).map((h: any) => h.model)).toEqual(['memo'])
    expect(await filed(() => out.$search('heron'))).toEqual([])
    expect(await filed(() => out.$search('heron', { models: ['patient'] }))).toEqual(['read Patient null'])
    // Refused by its gate: beside a model the caller may read, and alone.
    expect(await filed(() => out.$search('osprey'))).toEqual(['read Vault null'])
    expect(await filed(() => out.$search('osprey', { models: ['vault'] }))).toEqual(['read Vault null'])
    expect(await filed(() => out.vault.search('osprey'))).toEqual(['read Vault null'])
  })

  test('the engine asking whether a parent is readable files no read of it', async () => {
    const { out, filed } = await seeded()
    let refused: any
    expect(await filed(async () => { refused = await out.visit.create({ data: { id: 1, patientId: 1 }, system: ['id'] }).catch((e: any) => e) })).toEqual([])
    expect(refused).toBeInstanceOf(Error)
  })
})

// Four reads built their own statement and never told the trail, so a model with
// reads: true was searched and paged by cursor with nothing filed (FJS-4990).
describe('search, a cursor page and $search file a read per row (FJS-4990)', () => {
  const lite = (trail: string) => `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Doc { id Int @id  name String  body String  @@fts([name, body])  @@label(name)  ${trail}  @@allow(all, true) }
  `
  const seeded = async (trail: string) => {
    const db = await client(lite(trail))
    const sys = db.asSystem()
    for (const [id, name] of [[1, 'alpha one'], [2, 'alpha two'], [3, 'beta']] as const)
      await sys.doc.create({ data: { id, name, body: 'x' } })
    await tick()
    await sys.auditRow.deleteMany({})
    const filed = async () => {
      await tick()
      const rows = await sys.auditRow.findMany({ where: { operation: 'read' }, orderBy: { id: 'asc' } })
      await sys.auditRow.deleteMany({})
      return rows.map((r: any) => r.recordId).sort()
    }
    return { who: db.$setAuth({ id: 5 }), filed }
  }

  test('each names its rows, a select without the id included, and the caller\'s row keeps its shape', async () => {
    const { who, filed } = await seeded('@@trail(main, reads: true)')
    expect((await who.doc.search('alpha')).length).toBe(2)
    expect(await filed()).toEqual(['1', '2'])
    expect(await who.doc.search('beta', { select: { name: true }, withRank: false })).toEqual([{ name: 'beta' }])
    expect(await filed()).toEqual(['3'])
    expect(await who.doc.search('beta', { select: { name: true }, withRank: false, orderBy: { name: 'asc' } })).toEqual([{ name: 'beta' }])
    expect(await filed()).toEqual(['3'])

    // The row fetched only to answer hasMore was handed to nobody.
    const page = await who.doc.findManyCursor({ limit: 2 })
    expect(page.hasMore).toBe(true)
    expect(await filed()).toEqual(['1', '2'])
    const next = await who.doc.findManyCursor({ limit: 2, cursor: page.nextCursor, select: { name: true } })
    expect(next.items).toEqual([{ name: 'beta' }])
    expect(await filed()).toEqual(['3'])

    expect((await who.$search('alpha')).length).toBe(2)
    expect(await filed()).toEqual(['1', '2'])
  })

  test('a model that logs writes alone files none of them', async () => {
    const { who, filed } = await seeded('@@trail(main)')
    await who.doc.search('alpha')
    await who.doc.findManyCursor({ limit: 2 })
    await who.$search('alpha')
    expect(await filed()).toEqual([])
  })
})

// FJS-D834: inside a support episode every @@trail model hears reads, or an
// operator opens a customer's record and nothing says so (FJS-4990). The client
// is one and the provider answers per call, so each case runs both ways.
describe('inside a support episode every trailed model logs reads (FJS-4990)', () => {
  const lite = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL}  subjectId String?  episodeId String? }
    model Patient { id Int @id  name String  careId Int  notes Note[]  memos Memo[]  @@trail(main)  @@allow(all, careId == auth().id) }
    model Note {
      id Int @id  patientId Int  body String
      patient Patient @relation(fields: [patientId], references: [id])
      @@trail(main, reads: false)
      @@allow(all, true)
    }
    model Memo { id Int @id  patientId Int  patient Patient @relation(fields: [patientId], references: [id])  @@allow(all, true) }
    model Badge { id Int @id  code String @trail(main, reads: false)  @@allow(all, true) }
  `
  const EPISODE = { operatorId: 'op-9', episodeId: 'ep-1' }

  async function seeded() {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.patient.create({ data: { id: 1, name: 'Kestrel', careId: 5 } })
    await sys.patient.create({ data: { id: 2, name: 'Heron', careId: 6 } })
    await sys.note.create({ data: { id: 10, patientId: 1, body: 'x' } })
    await sys.memo.create({ data: { id: 20, patientId: 1 } })
    await sys.badge.create({ data: { id: 30, code: 'c' } })
    await tick()
    await sys.auditRow.deleteMany({})
    let from: any = null
    db.$logContext(() => from)
    /** What `fn` filed inside an episode, after checking it files nothing outside one. */
    const filed = async (fn: () => Promise<unknown>, outside: any = null) => {
      const run = async (ctx: any) => {
        from = ctx
        try { await fn() } finally { from = null }
        await tick()
        const rows = await sys.auditRow.findMany({ orderBy: { id: 'asc' } })
        await sys.auditRow.deleteMany({})
        return rows
      }
      expect(await run(outside)).toEqual([])
      return await run(EPISODE)
    }
    return { db, sys, me: db.$setAuth({ id: 5 }), filed }
  }
  const names = (rows: any[]) => rows.map(r => `${r.operation} ${r.model} ${r.recordId}`).sort()

  test('every read verb files, under the operator, about the person', async () => {
    const { me, filed } = await seeded()
    const [one] = await filed(() => me.patient.findUnique({ where: { id: 1 } }))
    expect(one).toMatchObject({ operation: 'read', model: 'Patient', recordId: '1', actorId: 'op-9', actorType: 'support', subjectId: '5', episodeId: 'ep-1' })
    for (const fn of [
      () => me.patient.findFirst({ where: { id: 1 } }),
      () => me.patient.findMany({ select: { name: true } }),
      () => me.patient.findManyAndCount({}),
      () => me.patient.findManyCursor({ limit: 5 }),
    ]) expect(names(await filed(fn))).toEqual(['read Patient 1'])
  })

  test('a read through include files the related model, and one with no trail files nothing', async () => {
    const { me, filed } = await seeded()
    const rows = await filed(() => me.patient.findFirst({ where: { id: 1 }, include: { notes: { select: { body: true } }, memos: true } }))
    expect(names(rows)).toEqual(['read Note 10', 'read Patient 1'])
  })

  test('a refused read files denied, and a miss does not', async () => {
    const { me, filed } = await seeded()
    const [row, ...rest] = await filed(() => me.patient.findUnique({ where: { id: 2 } }))
    expect(rest).toEqual([])
    expect(row).toMatchObject({ operation: 'denied', model: 'Patient', recordId: '2', actorId: 'op-9', meta: { attempted: 'read' } })
    expect(await filed(() => me.patient.findUnique({ where: { id: 99 } }))).toEqual([])
  })

  test('a read as the system files too, naming the caller it was taken from', async () => {
    const { me, sys, filed } = await seeded()
    const read = (c: any) => filed(() => c.patient.findUnique({ where: { id: 2 } }))
    expect((await read(sys))[0]).toMatchObject({ operation: 'read', recordId: '2', actorId: 'op-9', subjectId: null })
    expect((await read(me.asSystem()))[0]).toMatchObject({ operation: 'read', recordId: '2', actorId: 'op-9', subjectId: '5' })
  })

  test('an operator with no episode, a throwing provider and a field-level @trail change nothing', async () => {
    const { db, me, filed } = await seeded()
    // `filed` asserts its outside run is empty: a delegate or a console names
    // an operator and is no support episode.
    await filed(() => me.patient.findFirst({ where: { id: 1 } }), { operatorId: 'bot-1', episodeId: null })
    expect(await filed(() => me.badge.findFirst({ where: { id: 30 } }))).toEqual([])
    db.$logContext(() => { throw new Error('no store') })
    expect((await me.patient.findFirst({ where: { id: 1 } })).name).toBe('Kestrel')
  })

  test('grading a broadcast\'s recipients is not a read by the operator', async () => {
    const { db, sys, filed } = await seeded()
    const row = await sys.patient.findUnique({ where: { id: 1 } })
    expect(await filed(() => db.$readAs('patient', row, { id: 5 }))).toEqual([])
  })
})

// An entry whose call carries no tenant — a system write, a seed — was filed
// under no tenant, so a tenant's reader policy (`tenant == auth().clinicId`)
// never saw it (FJS-3783). FJS-D1745: it takes the tenant of the row it
// describes; the caller's tenant still wins where there is one.
describe('an entry with no tenant on the call takes the described row\'s tenant (FJS-3783)', () => {
  const lite = `
    tenancy { strategy row  column clinicId }
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} @@tenant(none) }
    model Chart { id Int @id  clinicId Int  name String  @@trail(main, reads: true)  @@allow(all, true) }
    model Visit { id Int @id  orgId Int  note String  @@tenant(column: "orgId")  @@trail(main)  @@allow(all, true) }
    model Region { id Int @id  name String  @@tenant(none)  @@trail(main)  @@allow(all, true) }
    model Flag { id Int @id  clinicId Int @guarded  @@trail(main)  @@allow(all, true) }
  `
  const tenants = async (sys: any) =>
    (await sys.auditRow.findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.operation} ${r.model} ${r.tenant}`)

  test('a system write and a system read file under the row\'s tenant; a per-model column is read too', async () => {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.chart.create({ data: { id: 1, clinicId: 7, name: 'A' } })
    await sys.chart.update({ where: { id: 1 }, data: { name: 'B' } })
    await sys.chart.findFirst({ where: { id: 1 } })
    await sys.visit.create({ data: { id: 1, orgId: 3, note: 'x' } })
    await sys.chart.delete({ where: { id: 1 } })
    await tick()
    expect(await tenants(sys)).toEqual(['create Chart 7', 'update Chart 7', 'read Chart 7', 'create Visit 3', 'delete Chart 7'])
  })

  test('the caller\'s tenant wins, and each row of two tenants names its own', async () => {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.chart.create({ data: { id: 1, clinicId: 7, name: 'A' } })
    await sys.chart.create({ data: { id: 2, clinicId: 8, name: 'B' } })
    await tick()
    await sys.auditRow.deleteMany({})

    await sys.chart.findMany({})
    db.$logContext(() => ({ tenant: '9' }))
    await sys.chart.update({ where: { id: 1 }, data: { name: 'C' } })
    await tick()
    expect(await tenants(sys)).toEqual(['read Chart 7', 'read Chart 8', 'update Chart 9'])
  })

  // The entry read the tenant off the returned rows, so a job that asked for
  // `{ name }` alone read a clinic's charts and that clinic never saw it (FJS-4994).
  test('a system read whose select leaves the tenant column out files under it, and hands back only what was asked', async () => {
    const db = await client(`
      tenancy { strategy row  column clinicId }
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} @@tenant(none) }
      model Chart { id Int @id  clinicId Int  name String  look Bytes? @vector(2)  notes Note[]
        @@fts([name])  @@label(name)  @@trail(main, reads: true)  @@allow(all, true) }
      model Note { id Int @id  clinicId Int  body String  chartId Int  chart Chart @relation(fields: [chartId], references: [id])
        @@trail(main, reads: true)  @@allow(all, true) }
    `)
    const sys = db.asSystem()
    await sys.chart.create({ data: { id: 1, clinicId: 7, name: 'Ada', look: new Float32Array([1, 0]) } })
    await sys.chart.create({ data: { id: 2, clinicId: 8, name: 'Bo', look: new Float32Array([0, 1]) } })
    await sys.note.create({ data: { id: 5, clinicId: 7, body: 'x', chartId: 1 } })
    await tick()

    const read = async (fn: () => Promise<any>) => {
      await sys.auditRow.deleteMany({})
      const answer = await fn()
      await tick()
      const rows = await sys.auditRow.findMany({ orderBy: { id: 'asc' } })
      return { answer, filed: rows.map((r: any) => `${r.model} ${r.recordId} ${r.tenant}`) }
    }
    const select = { name: true }, orderBy = { id: 'asc' }, one = { where: { id: 1 }, select }
    const both = [{ name: 'Ada' }, { name: 'Bo' }], bothFiled = ['Chart 1 7', 'Chart 2 8']

    expect(await read(() => sys.chart.findMany({ select, orderBy }))).toEqual({ answer: both, filed: bothFiled })
    expect(await read(() => sys.chart.findMany({ select: { id: true }, orderBy }))).toEqual({ answer: [{ id: 1 }, { id: 2 }], filed: bothFiled })
    expect(await read(() => sys.chart.findManyAndCount({ select, orderBy }))).toEqual({ answer: { rows: both, total: 2 }, filed: bothFiled })
    expect(await read(() => sys.chart.findFirst(one))).toEqual({ answer: { name: 'Ada' }, filed: ['Chart 1 7'] })
    expect(await read(() => sys.chart.findUnique(one))).toEqual({ answer: { name: 'Ada' }, filed: ['Chart 1 7'] })

    const page = await read(() => sys.chart.findManyCursor({ select, orderBy, limit: 5 }))
    expect([page.answer.items, page.filed]).toEqual([both, bothFiled])
    const hit = await read(() => sys.chart.search('Ada', { select }))
    expect([Object.keys(hit.answer[0]).filter(k => !k.startsWith('_')), hit.filed]).toEqual([['name'], ['Chart 1 7']])
    // Ranked in JavaScript here, over a scan that builds its own column list.
    const near = await read(() => sys.chart.findMany({ select, orderBy: { look: { near: new Float32Array([0, 1]) } } }))
    expect([near.answer.map((r: any) => r.name), Object.keys(near.answer[0]).includes('clinicId'), near.filed])
      .toEqual([['Bo', 'Ada'], false, ['Chart 2 8', 'Chart 1 7']])

    expect(await read(() => sys.chart.findFirst({ where: { id: 1 }, select: { name: true, notes: { select: { body: true } } } })))
      .toEqual({ answer: { name: 'Ada', notes: [{ body: 'x' }] }, filed: ['Note 5 7', 'Chart 1 7'] })
    expect(await read(() => sys.note.findFirst({ select: { chart: { select: { name: true } } } })))
      .toEqual({ answer: { chart: { name: 'Ada' } }, filed: ['Chart 1 7', 'Note 5 7'] })
  })

  test('a model with @@tenant(none) and a protected tenant column file no tenant', async () => {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.region.create({ data: { id: 1, name: 'north' } })
    await sys.flag.create({ data: { id: 1, clinicId: 7 } })
    await tick()
    expect(await tenants(sys)).toEqual(['create Region null', 'create Flag null'])
  })
})

// A `@@require` holds under `asSystem()`, and a system write it refused came
// back null or { count: 0 }: a job that tried to delete a signed note was told
// nothing and left nothing (FJS-4321). FJS-D2218: it throws and files `denied`.
describe('a system write @@require refuses throws and files a denied entry (FJS-4321)', () => {
  const lite = `
    database main { path ":memory:" model AuditRow }
    model AuditRow { ${TRAIL} }
    model Note { id Int @id  body String  signedAt DateTime?  @@trail(main)  @@allow(all, true)
      @@require(update, signedAt == null, 'A signed note is frozen.')
      @@require(delete, signedAt == null) }
  `
  const denied = async (sys: any) =>
    (await sys.auditRow.findMany({ where: { operation: 'denied' }, orderBy: { id: 'asc' } }))
      .map((r: any) => `${r.meta?.attempted} ${r.model} ${r.recordId} ${r.actorId}`)

  async function seeded() {
    const db = await client(lite)
    const sys = db.asSystem()
    await sys.note.create({ data: { id: 1, body: 'signed', signedAt: new Date().toISOString() } })
    await sys.note.create({ data: { id: 2, body: 'draft' } })
    await tick()
    await sys.auditRow.deleteMany({})
    return { db, sys }
  }

  test('a single-row write throws the rule\'s message and names the id it tried', async () => {
    const { sys } = await seeded()
    await expect(sys.note.update({ where: { id: 1 }, data: { body: 'x' } })).rejects.toThrow('A signed note is frozen.')
    await expect(sys.note.delete({ where: { id: 1 } })).rejects.toThrow(/refused by @@require/)
    await tick()
    expect(await denied(sys)).toEqual(['update Note 1 null', 'delete Note 1 null'])
    expect((await sys.note.findUnique({ where: { id: 1 } })).body).toBe('signed')
  })

  test('a bulk write that reaches no row throws; one that narrows, and a miss, do not', async () => {
    const { sys } = await seeded()
    await expect(sys.note.deleteMany({ where: { id: 1 } })).rejects.toThrow(/refused by @@require/)
    await expect(sys.note.updateMany({ where: { id: 1 }, data: { body: 'x' } })).rejects.toThrow('A signed note is frozen.')
    expect(await sys.note.updateMany({ where: {}, data: { body: 'y' } })).toEqual({ count: 1 })
    expect(await sys.note.delete({ where: { id: 9 } })).toBeNull()
    await tick()
    expect(await denied(sys)).toEqual(['delete Note 1 null', 'update Note 1 null'])
    expect(await sys.note.count()).toBe(2)
  })

  // FJS-4993: upsertMany and a move were the two writes that told a system caller or its trail nothing.
  test('upsertMany that reaches no row throws and files; one that narrows, inserts, or skips a taken key does not', async () => {
    const { db, sys } = await seeded()
    await expect(sys.note.upsertMany({ data: [{ id: 1, body: 'x' }] })).rejects.toThrow('A signed note is frozen.')
    expect(await sys.note.upsertMany({ data: [{ id: 1, body: 'x' }, { id: 2, body: 'y' }] })).toEqual({ count: 1 })
    expect(await sys.note.upsertMany({ data: [{ id: 1, body: 'x' }, { id: 3, body: 'z' }] })).toEqual({ count: 1 })
    expect(await sys.note.upsertMany({ data: [{ id: 1, body: 'x' }], update: [] })).toEqual({ count: 0 })
    // A scoped caller is told a miss, and the trail is not.
    expect(await db.$setAuth({ id: 7 }).note.upsertMany({ data: [{ id: 1, body: 'x' }] })).toEqual({ count: 0 })
    await tick()
    expect(await denied(sys)).toEqual(['update Note 1 null', 'update Note 1 7'])
    expect((await sys.note.findUnique({ where: { id: 1 } })).body).toBe('signed')
  })

  test('a move files the refusal it throws, by transition() and by update(), and a stale version does not', async () => {
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} }
      enum Stage { open closed  transitions { close: open -> closed } }
      model Case { id Int @id  stage Stage @default(open)  locked Boolean @default(false)  rev Int @version
        @@trail(main)  @@allow(all, true)  @@require(update, locked == false, 'A locked case is frozen.') }
    `)
    const sys = db.asSystem()
    await sys.case.createMany({ data: [{ id: 1, locked: true }, { id: 2 }] })
    await expect(sys.case.transition(1, 'close')).rejects.toThrow('A locked case is frozen.')
    await expect(sys.case.update({ where: { id: 1 }, data: { stage: 'closed', rev: 1 } })).rejects.toThrow('A locked case is frozen.')
    const stale = await sys.case.update({ where: { id: 2 }, data: { stage: 'closed', rev: 9 } }).catch((e: any) => e)
    expect(stale.name).toBe('VersionConflictError')
    const scoped = await db.$setAuth({ id: 7 }).case.update({ where: { id: 2 }, data: { stage: 'closed', rev: 9 } }).catch((e: any) => e)
    expect(scoped.name).toBe('VersionConflictError')
    await sys.case.transition(2, 'close')
    await tick()
    expect(await denied(sys)).toEqual(['update Case 1 null', 'update Case 1 null'])
  })

  test('a scoped upsertMany the policy refuses names the half it refused', async () => {
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} }
      model Memo { id Int @id  careId Int  @@trail(main)  @@allow(all, careId == auth().id)  @@deny(postUpdate, careId == 13) }
    `)
    const sys = db.asSystem()
    await sys.memo.createMany({ data: [{ id: 1, careId: 5 }, { id: 2, careId: 9 }, { id: 3, careId: 5 }] })
    const out = db.$setAuth({ id: 9 })
    expect(await out.memo.upsertMany({ data: [{ id: 1, careId: 9 }, { id: 3, careId: 9 }] })).toEqual({ count: 0 })
    await expect(out.memo.upsertMany({ data: [{ id: 4, careId: 5 }], system: ['id'] })).rejects.toThrow()
    await expect(out.memo.upsertMany({ data: [{ id: 2, careId: 13 }] })).rejects.toThrow()
    await tick()
    expect(await denied(sys)).toEqual(['update Memo null 9', 'create Memo null 9', 'update Memo null 9'])
  })
})

describe('an entry names one row, so a reader filters by one indexed column (FJS-D1744)', () => {
  // A privacy officer's question is per chart: *who looked at this one*. An
  // entry naming a page of ids in a Json array answers it to no policy and no
  // index, so a list read that included the chart was invisible (FJS-3784).
  test('a bulk write and a read of three rows each file one entry per row', async () => {
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} @@index([model, recordId]) }
      model Chart { id Int @id  name String  @@trail(main, reads: true) }
    `)
    await db.asSystem().chart.createMany({ data: [1, 2, 3].map((id) => ({ id, name: `c${id}` })) })
    await db.asSystem().chart.findMany({ orderBy: { id: 'asc' } })
    await tick()
    const of = async (operation: string) =>
      (await db.asSystem().auditRow.findMany({ where: { operation }, orderBy: { id: 'asc' } })).map((r: any) => r.recordId)
    expect(await of('create')).toEqual(['1', '2', '3'])
    expect(await of('read')).toEqual(['1', '2', '3'])

    const chart2 = await db.asSystem().auditRow.findMany({ where: { model: 'Chart', recordId: '2' }, orderBy: { id: 'asc' } })
    expect(chart2.map((r: any) => r.operation)).toEqual(['create', 'read'])
    // Documented: a bulk write names its rows and never their contents.
    expect(chart2[0].after).toBeNull()
    db.$close()
  })

  test('a call that names no row still files one entry, with no recordId', async () => {
    const db = await client(`
      database main { path ":memory:" model AuditRow }
      model AuditRow { ${TRAIL} }
      model Chart { id Int @id  name String  @@trail(main) }
    `)
    await db.$audit({ operation: 'login.failed', model: 'User' })
    const rows = await db.asSystem().auditRow.findMany({})
    expect(rows.map((r: any) => [r.operation, r.recordId])).toEqual([['login.failed', null]])
    db.$close()
  })
})

// FJS-4992 — SQLite holds one transaction per connection, so an entry written on
// a connection the transaction holds went with its rollback. Something is awaited
// after each entry: without that the entry was still queued and landed after.
for (const [where, blocks, target] of [
  ['in main', (d: string) => `database main { path "${d}/main.db" model AuditRow }`, 'main'],
  ['in a database of its own', (d: string) => `database main { path "${d}/main.db" }\n      database audit { path "${d}/audit.db" model AuditRow }`, 'audit'],
] as const) describe(`what a rollback leaves on a SQLite trail ${where} (FJS-4992)`, () => {
  async function open() {
    const dir = mkdtempSync(join(tmpdir(), 'fjs-4992-'))
    const db: any = await createClient({ schema: `
      ${blocks(dir)}
      model AuditRow { ${TRAIL} ${target === 'audit' ? '@@db(audit)' : ''} }
      model Patient { id Int @id  name String  careId Int  @@trail(${target}, reads: true)  @@allow(all, careId == auth().id) }
      model Ballot { id String @id @default(uuid())  choice String  @@anonymous }
    ` })
    await autoMigrate(db)
    const sys = db.asSystem()
    await sys.patient.create({ data: { id: 1, name: 'Kestrel', careId: 5 } })
    await tick()
    await sys.auditRow.deleteMany({})
    const trail = async () => {
      await tick(); await tick()
      return (await sys.auditRow.findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.operation} ${r.recordId}`)
    }
    return { db, sys, trail, close: async () => { await db.$close(); rmSync(dir, { recursive: true, force: true }) } }
  }
  const undo = () => { throw new Error('undo') }
  const settle = () => new Promise((r) => setTimeout(r, 5))

  test('a $audit event stays, once, and is there when the transaction rejects', async () => {
    const { sys, trail, close } = await open()
    await expect(sys.$transaction(async (tx: any) => {
      const row = await tx.$audit({ operation: 'login.failed', model: 'Patient', recordId: '1' })
      expect(row.operation).toBe('login.failed')
      expect(await tx.auditRow.count()).toBe(1)
      await tx.patient.create({ data: { id: 2, name: 'gone', careId: 5 } })
      undo()
    })).rejects.toThrow('undo')
    expect(await sys.auditRow.count()).toBe(1)
    expect(await trail()).toEqual(['login.failed 1'])
    await close()
  })

  test('a commit files the event once, and a rolled-back savepoint does not take it', async () => {
    const { sys, trail, close } = await open()
    await sys.$transaction(async (tx: any) => {
      await tx.$audit({ operation: 'outer', model: 'Patient' })
      await tx.$transaction(async (inner: any) => {
        await inner.$audit({ operation: 'inner', model: 'Patient' })
        undo()
      }).catch(() => {})
    })
    expect((await trail()).sort()).toEqual(['inner null', 'outer null'])
    await close()
  })

  test('a refusal and a read stay, and the rolled-back write files nothing', async () => {
    const { db, trail, close } = await open()
    await expect(db.$setAuth({ id: 9 }).$transaction(async (tx: any) => {
      await tx.patient.update({ where: { id: 1 }, data: { name: 'x' } })
      await settle()
      undo()
    })).rejects.toThrow('undo')
    expect(await trail()).toEqual(['denied 1'])
    await expect(db.$setAuth({ id: 5 }).$transaction(async (tx: any) => {
      await tx.patient.findMany({})
      await tx.patient.update({ where: { id: 1 }, data: { name: 'x' } })
      await settle()
      undo()
    })).rejects.toThrow('undo')
    expect(await trail()).toEqual(['denied 1', 'read 1'])
    await close()
  })

  test('an entry kept from one transaction does not join the next one waiting', async () => {
    const { sys, trail, close } = await open()
    const first = sys.$transaction(async (tx: any) => {
      await tx.$audit({ operation: 'first', model: 'Patient' })
      await settle()
      undo()
    }).catch(() => {})
    const second = sys.$transaction(async () => { await settle(); await settle(); undo() }).catch(() => {})
    await Promise.all([first, second])
    expect(await trail()).toEqual(['first null'])
    await close()
  })

  test('an event a savepoint rolled back still refuses an @@anonymous write beside it (FJS-D349)', async () => {
    const { sys, close } = await open()
    await expect(sys.$transaction(async (tx: any) => {
      await tx.$transaction(async (inner: any) => { await inner.$audit({ operation: 'vote', model: 'Patient' }); undo() }).catch(() => {})
      await tx.ballot.create({ data: { choice: 'a' } })
    })).rejects.toThrow('@@anonymous')
    await close()
  })
})

describe('history(id) is one row\'s trail, for whoever may read the row (FJS-4991)', () => {
  const open = async (body: string, opts: any = {}) => {
    const db: any = await createClient({
      schema: `
        database main { path ":memory:" model AuditRow }
        model AuditRow { ${TRAIL} @@gate(8) }
        ${body}
      `,
      db: ':memory:', claims: ['role'], ...opts,
    })
    await autoMigrate(db)
    return { db, sys: db.asSystem(), as: (id: string, role = 'member') => db.$setAuth({ id, role }) }
  }
  const settle = async () => { await tick(); await tick() }
  const ops = (entries: any[]) => entries.map(e => e.operation)

  const NOTE = `
    model Note {
      id      Int     @id
      ownerId String
      title   String
      salary  Int?    @allow(read, auth().role == 'finance') @trail(main)
      apiKey  String? @guarded
      @@allow(all, ownerId == auth().id)
      @@trail(main, reads: false)
    }`

  test('the reader gets who, what and when, cut to the columns they may read', async () => {
    const { db, sys, as } = await open(NOTE, { logContext: () => ({ ip: '10.0.0.9' }), onLog: () => ({ meta: { plan: 'pro' } }) })
    await sys.note.create({ data: { id: 1, ownerId: 'ana', title: 'a', salary: 10, apiKey: 'k' } })
    await as('ana').note.update({ where: { id: 1 }, data: { title: 'b' } })
    await settle()

    const seen = await as('ana').note.history(1)
    expect(ops(seen)).toEqual(['create', 'update'])
    expect(seen[0].after).toEqual({ id: 1, ownerId: 'ana', title: 'a' })
    expect(seen[1]).toMatchObject({ actorId: 'ana', recordId: '1', before: { title: 'a' }, after: { title: 'b' } })
    expect(JSON.stringify(seen)).not.toMatch(/10\.0\.0\.9|salary|apiKey|"plan"/)

    const finance = await as('ana', 'finance').note.history(1)
    expect(finance.find((e: any) => e.field === 'salary')?.after).toBe(10)
    expect(finance.find((e: any) => e.field == null).after.salary).toBe(10)

    const whole = await sys.note.history(1)
    expect(whole[0]).toMatchObject({ ip: '10.0.0.9', meta: { plan: 'pro' } })
    db.$close()
  })

  test('a row the policy hides answers as a missing one, and a gate throws', async () => {
    const { db, sys, as } = await open(NOTE + `
      model Vault { id Int @id  name String  @@gate(5)  @@trail(main) }`)
    await sys.note.create({ data: { id: 1, ownerId: 'ana', title: 'a' } })
    await sys.vault.create({ data: { id: 1, name: 'v' } })
    await settle()
    expect(await as('bo').note.history(1)).toEqual([])
    expect(await as('bo').note.history(99)).toEqual([])
    await expect(as('bo').vault.history(1)).rejects.toThrow()
    db.$close()
  })

  test('a reused id does not show the earlier row, its field entries included', async () => {
    const { db, sys, as } = await open(NOTE)
    await sys.note.create({ data: { id: 1, ownerId: 'bo', title: 'private', salary: 77 } })
    await sys.note.delete({ where: { id: 1 } })
    await sys.note.create({ data: { id: 1, ownerId: 'ana', title: 'new', salary: 5 } })
    await settle()
    const seen = await as('ana', 'finance').note.history(1)
    expect(JSON.stringify(seen)).not.toMatch(/private|\b77\b/)
    expect(seen.map((e: any) => [e.operation, e.field])).toEqual([['create', 'salary'], ['create', null]])
    db.$close()
  })

  test('a row that just took a purged id does not show the earlier one before its own create is filed', async () => {
    const { db, sys, as } = await open(NOTE)
    await sys.note.create({ data: { id: 1, ownerId: 'bo', title: 'private' } })
    await sys.note.delete({ where: { id: 1 } })
    await settle()
    await as('ana').note.create({ data: { id: 1, ownerId: 'ana', title: 'new' }, system: ['id'] })
    const seen = await as('ana').note.history(1)
    expect(seen.map((e: any) => e.after?.title)).toEqual(['new'])
    await expect(sys.$transaction((t: any) => t.note.history(1))).rejects.toThrow('inside a $transaction')
    db.$close()
  })

  test('a row inserted with no create entry does not show the one purged before it', async () => {
    const { db, sys, as } = await open(`
      database other { path ":memory:" model OtherTrail }
      model OtherTrail { ${TRAIL} @@db(other) @@gate(8) }
      model Memo {
        id Int @id
        ownerId String
        title String
        salary Int? @trail(other)
        deletedAt DateTime?
        @@allow(all, ownerId == auth().id)
        @@softDelete
        @@trail(main)
      }` + NOTE)
    for (const [table, extra] of [['note', {}], ['memo', { salary: 77 }]] as const) {
      await sys[table].create({ data: { id: 1, ownerId: 'bo', title: 'private', ...extra } })
      await sys[table].delete({ where: { id: 1 } })
    }
    await sys.sql`INSERT INTO "note" ("id","ownerId","title") VALUES (1,'ana','raw')`
    await sys.sql`INSERT INTO "memo" ("id","ownerId","title") VALUES (1,'ana','raw')`
    expect(await as('ana').note.history(1)).toEqual([])
    expect(await as('ana').memo.history(1)).toEqual([])
    await as('ana').memo.update({ where: { id: 1 }, data: { title: 'mine' } })
    const after = (await as('ana').memo.history(1)).filter((e: any) => e.operation !== 'read')
    expect(after.map((e: any) => [e.operation, e.before.title])).toEqual([['update', 'raw']])
    db.$close()
  })

  test('a row trashed and restored keeps its history, a trailed field\'s included', async () => {
    const { db, sys, as } = await open(`
      model Memo {
        id Int @id
        title String
        pay Int? @trail(main)
        deletedAt DateTime?
        @@gate(0)
        @@softDelete
        @@trail(main)
      }`)
    await sys.memo.create({ data: { id: 1, title: 'a', pay: 5 } })
    await sys.memo.remove({ where: { id: 1 } })
    await sys.memo.restore({ where: { id: 1 } })
    const seen = (await as('ana').memo.history(1)).filter((e: any) => e.field == null)
    expect(ops(seen)).toEqual(['create', 'delete', 'update'])
    db.$close()
  })

  test('a purged row is the system\'s, or the gate\'s where nothing else narrows the model', async () => {
    const { db, sys, as } = await open(NOTE + `
      model Part { @@gate(0)  id Int @id  name String  cost Int? @allow(read, auth().role == 'finance')  @@trail(main) }`)
    await sys.note.create({ data: { id: 1, ownerId: 'ana', title: 'a' } })
    await sys.part.create({ data: { id: 1, name: 'bolt', cost: 3 } })
    await sys.note.delete({ where: { id: 1 } })
    await sys.part.delete({ where: { id: 1 } })
    await settle()
    expect(await as('ana').note.history(1)).toEqual([])
    expect(ops(await sys.note.history(1)).filter(o => o === 'delete').length).toBeGreaterThan(0)
    const part = await as('bo', 'finance').part.history(1)
    expect(ops(part)).toEqual(['create', 'delete'])
    expect(part[0].after).toEqual({ id: 1, name: 'bolt' })
    db.$close()
  })

  test('a filter the app configured hides a row that is there from history too', async () => {
    const { db, sys, as } = await open(`
      model Doc { @@gate(0)  id Int @id  status String  @@trail(main) }`, { filters: { doc: { status: 'live' } } })
    await sys.doc.create({ data: { id: 1, status: 'gone' } })
    await settle()
    expect(await as('ana').doc.history(1)).toEqual([])
    db.$close()
  })

  test('the trash, a template and an expired row still answer', async () => {
    const { db, sys, as } = await open(`
      model Page { @@gate(0)  id Int @id  title String  deletedAt DateTime?  @@softDelete  @@hasTemplates  @@trail(main) }
      model Pass { @@gate(0)  id Int @id  title String  endsAt DateTime?  @@expires(endsAt)  @@trail(main) }`)
    await sys.page.create({ data: { id: 1, title: 'p' } })
    await sys.page.remove({ where: { id: 1 } })
    await sys.page.create({ data: { id: 2, title: 't', isTemplate: true } })
    await sys.pass.create({ data: { id: 1, title: 'x', endsAt: '2020-01-01T00:00:00.000Z' } })
    await settle()
    expect(ops(await as('ana').page.history(1))).toEqual(['create', 'delete'])
    expect(ops(await as('ana').page.history(2))).toEqual(['create'])
    expect(ops(await as('ana').pass.history(1))).toEqual(['create'])
    db.$close()
  })

  test('somebody else\'s refused access is the system\'s to see, and a logged read is the reader\'s', async () => {
    const { db, sys, as } = await open(NOTE.replace('reads: false', 'reads: true'))
    await sys.note.create({ data: { id: 1, ownerId: 'ana', title: 'a' } })
    await as('bo').note.findUnique({ where: { id: 1 } })
    await as('ana').note.findUnique({ where: { id: 1 } })
    await settle()
    expect(ops(await as('ana').note.history(1))).toEqual(['create', 'read'])
    expect(await as('bo').note.history(1)).toEqual([])
    await settle()
    expect(ops(await sys.auditRow.findMany({ where: { operation: 'denied', actorId: 'bo' } }))).toEqual(['denied', 'denied'])
    // The call itself was a logged read of the row, seen by the next one.
    expect(ops(await as('ana').note.history(1))).toEqual(['create', 'read', 'read'])
    expect(ops(await sys.note.history(1))).toContain('denied')
    db.$close()
  })

  test('a model with no write trail and an id that is no value are refused by name', async () => {
    const { db, as } = await open(`
      model Plain { id Int @id  name String }
      model Half  { id Int @id  name String @trail(main) }` + NOTE)
    await expect(as('ana').plain.history(1)).rejects.toThrow('@@trail')
    await expect(as('ana').half.history(1)).rejects.toThrow('@@trail')
    await expect(as('ana').note.history({ not: 3 })).rejects.toThrow('one id')
    db.$close()
  })
})
