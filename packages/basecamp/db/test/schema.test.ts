// db/test/schema.test.ts
// The Data realm's contract, pinned.
//
// Everything here was verified by hand while the schema was being built; this
// file is what keeps it true. It deliberately tests BEHAVIOR against a real
// database rather than asserting on the schema AST — a `.lite` file that parses
// is not the same as one that works.
//
// Litestone is imported by RELATIVE PATH, not by package specifier: an edit to
// the workspace source must be what these tests run against.

import { singularize } from '@frontierjs/toolbelt/inflect'
import { test, expect, describe, afterAll } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { parseFile, createClient, GatePlugin, LEVELS, listMigrationFiles } from '../../../litestone/src/index.js'
import { createTestEnv } from '../../../litestone/src/testing.js'
import { introspect }     from '../../../litestone/src/core/migrate.js'
import * as migrations    from '../../../litestone/src/core/migrations.js'
// The app's own resolver, not a stand-in. A gate test against a hand-written
// getLevel proves the levels in this file, not the ones the API runs — and the
// two disagreeing is exactly the failure @@gate exists to prevent.
import { basecampGateLevel, WORKSPACE_ROLE_LEVEL } from '../../api/src/core/gate.ts'
import { RUNTIME_COLUMNS } from '../../api/src/domain/release/runtime.ts'
// The API realm's half of the tile vocabulary. Imported rather than restated:
// the whole point of the first Dashboard test is that these two lists are one
// list, and a copy here would be a third.
import { TILE_KINDS } from '../../api/src/services/dashboards/kinds.ts'
// The reclaim vocabulary, for the same reason: the schema cannot hold it (an
// enum array does not parse), so the test that keeps it a single home has to
// read the one home rather than restate it.
import { RECLAIM_TARGET_NAMES } from '../../api/src/services/maintenance-runs/targets.ts'
// The hub's copy of the two status vocabularies. It exists so a bad value is
// refused by name at the API rather than by a CHECK constraint message; this
// import is what keeps it a copy of the schema rather than a second opinion.
import { NOTIFICATION_KINDS, NOTIFICATION_KIND_NAMES } from '../../api/src/domain/notification/kinds.ts'
import { grantsFor } from '../../api/src/core/capabilities.ts'

// Internal to litestone: migrations.d.ts types only the public verbs.
const { historyGap } = migrations as unknown as {
  historyGap: (parse: unknown, dir: string, opts: { dbName: string }) => { ok?: boolean }
}

const SCHEMA     = join(import.meta.dir, '..', 'schema.lite')
const MIGRATIONS = join(import.meta.dir, '..', 'migrations')
// Asked rather than spelled, and asked at the path `migrate apply` reads: this
// schema declares `database main`, so litestone looks in migrations/main/, and
// `listMigrationFiles` is the only definition of which files there it will run.
// A file this finds is a file a deploy applies — which is the whole claim the
// rest of this file rests on, and was false in two ways at once (FJS-193).
const MAIN_MIGRATIONS = join(MIGRATIONS, 'main')
const MIGRATION       = join(MAIN_MIGRATIONS, listMigrationFiles(MAIN_MIGRATIONS)[0] ?? '')
// The DDL the schema emits NOW. A migration is history and keeps the spelling an
// enum value had when it was written, so a test of today's CHECK reads this.
const CURRENT_DDL     = join(import.meta.dir, '..', 'ddl.snapshot.sql')
const ENC_KEY    = '0'.repeat(64)

// Every environment this file opens, so nothing is left holding a connection.
const envs:    any[] = []
const rawDirs: string[] = []

/**
 * A client on a throwaway database built from the COMMITTED MIGRATION.
 *
 * `migrations:` rather than the schema's generated DDL, and that is the whole
 * point of this file: the assertions below are about the database a deploy
 * produces, not about one derived from the same `.lite` the assertions read.
 *
 * `createTestEnv` owns three things this used to do by hand. It redirects the
 * declared `database main { path env("DATABASE_URL", …) }` into a throwaway
 * directory — a declaration WINS over `createClient({ db })` silently, and when
 * this file passed `db: dbPath` every test quietly opened the DEVELOPMENT
 * database and wrote to it. It builds the tables once per process and copies
 * them per call. And it hands back `system` already scoped.
 */
// `any`: a Litestone client is a Proxy whose accessors are the schema's models,
// which no static type here knows. Every test in this file would otherwise open
// with the same cast.
async function makeEnv(opts: Record<string, unknown> = {}): Promise<any> {
  // The same GatePlugin core/db.ts installs. Leaving it out does NOT give an
  // ungated client — a schema declaring any @@gate installs Litestone's default
  // resolver instead, which grades a plain principal USER(4) and would have
  // these tests asserting against levels no request in this app ever gets.
  const env = await createTestEnv({
    schema:        SCHEMA,
    migrations:    MIGRATIONS,
    encryptionKey: ENC_KEY,
    plugins:       [new GatePlugin({ getLevel: basecampGateLevel })],
    ...opts,
  })
  envs.push(env)
  return env
}

/** The client alone, which is all but one test needs. */
async function client(opts: Record<string, unknown> = {}): Promise<any> {
  return (await makeEnv(opts)).db
}

/**
 * A raw database with the migration replayed, for the two tests that inspect
 * what the migration BUILT rather than what a client does with it.
 */
// Memoized: replaying the migration is 45 CREATE TABLEs and both callers only
// READ metadata off the result, so a second replay buys nothing and cost the
// suite a flake — bun's default per-test budget is 5s, and on a loaded machine
// one replay is most of it. Restore the per-call build if a caller ever writes.
let freshDbPath: string | null = null
function freshDb(): string {
  if (freshDbPath) return freshDbPath
  const path = join(scratchDir('ddl'), 'bc.db')
  const raw  = new Database(path)
  // Every file, not the first: the folder is append-only (FJS-D1605), so the
  // first file is the schema as it stood on the freeze date.
  for (const f of listMigrationFiles(MAIN_MIGRATIONS)) raw.run(readFileSync(join(MAIN_MIGRATIONS, f), 'utf8'))
  raw.close()
  return (freshDbPath = path)
}

/** One table's CREATE as the replayed history left it -- after a rebuild, the rebuilt one. */
function tableSql(name: string): string {
  const raw = new Database(freshDb(), { readonly: true })
  try { return (raw.query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name) as { sql: string }).sql }
  finally { raw.close() }
}

/**
 * A throwaway directory this file owns. The env owns its own (`env.dir`); this
 * is for the two things that need one BEFORE a client exists — the raw
 * migration replay, and the `audit` trail database, whose path has to be
 * passed in as a client option.
 */
function scratchDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `basecamp-${label}-`))
  rawDirs.push(dir)
  return dir
}

/**
 * The rows a @@trail(audit) write produces. An entry lands one tick after its
 * write, so this POLLS for the rows the assertions are about rather than
 * sleeping a fixed time, and gives up after ten seconds so a genuine failure is
 * still a failure. Every caller states a timeout above that.
 */
async function auditEntries(db: any, model: string, ops: string[]): Promise<any[]> {
  const read = async () =>
    (await db.asSystem().auditTrail.findMany({ where: { model } })) as any[]
  const deadline = Date.now() + 10_000
  let entries = await read()
  while (Date.now() < deadline && !ops.every(op => entries.some((e: any) => e.operation === op))) {
    await new Promise(r => setTimeout(r, 50))
    entries = await read()
  }
  return entries
}

/** A principal with standing in a workspace, as applyStanding() builds one. */
function as(memberRole: string, extra: Record<string, unknown> = {}) {
  // The grants that role really holds, from the app's own table — the same
  // reason `moveTo` below reads the version through `sys`. `Server` and
  // `Environment` declare `@@capabilities`, which is ANDed with the gate, so a
  // caller built without them is refused by the GRID and every test here that
  // names a tenancy rule or a gate would be grading the wrong refusal
  // (`FJS-351`). It is also the honest shape: a real caller at this role holds
  // exactly this set, because `membershipClaim` reads it off their row.
  return { id: 'u1', userId: 'u1', memberRole, capabilities: grantsFor(memberRole), ...extra }
}

/**
 * A cross-workspace move, well-formed.
 *
 * A model declaring `@version` refuses an update that carries none, and
 * that refusal lands BEFORE the policy — so a payload of `{ workspaceId }`
 * alone grades the version check rather than the tenancy rule these tests are
 * about. Reading the version through `sys` is also the honest shape: a real
 * caller has it because it read the row.
 */
async function moveTo(caller: any, sys: any, accessor: string, id: string, workspaceId: string) {
  const row = await sys[accessor].findUnique({ where: { id } })
  return caller[accessor].update({
    where: { id },
    data:  { workspaceId, ...(row?.version == null ? {} : { version: row.version }) },
  })
}

afterAll(() => {
  for (const env of envs) env.close()
  for (const dir of rawDirs) rmSync(dir, { recursive: true, force: true })
})

// ─── The schema itself ───────────────────────────────────────────────────────

describe('schema.lite', () => {
  test('parses with no errors and no warnings', () => {
    const r = parseFile(SCHEMA)
    expect(r.errors ?? []).toEqual([])
    // Two standing warnings, each about something deliberate, and matched by
    // SHAPE
    // rather than counted — the point of the assertion is that a warning nobody
    // expected still fails, and a count alone would either admit any second one
    // or have to be edited every time a third arrives.
    //
    //   tenancy    fourteen models carry no `workspaceId` and are scoped
    //              through a parent (`FJS-282`). Reported rather than declared,
    //              and `@@tenant(via: rel)` is the wrong answer for seven of
    //              them: a model with two scoped parents gets ONE DENY PER
    //              PARENT and they are AND'd, so naming one relation drops the
    //              other — measured, nine rules across seven models.
    //
    //   uniques    two of orion's constraints are scoped per tenant by the
    //              desugar (`FJS-1159`) — `FlowCredential.name` and
    //              `KvEntry([scope, key])`. The fragment declares them and
    //              cannot name this app's tenant column, so the block does it;
    //              said out loud because `name String @unique` builds an index
    //              over two columns and the line cannot show it. `db/ddl.snapshot.sql`
    //              is where the result is readable.
    //
    // `WorkspaceMember: has @@deny and no @@allow` used to be the second, and
    // was retired by declaring the policy — see the block at the foot of this
    // file.
    const warnings = (r.warnings ?? []) as string[]
    const known = [
      /^tenancy: \d+ model\(s\) carry no 'workspaceId'/,
      /^tenancy: \d+ unique constraint\(s\) are scoped per tenant/,
    ]
    for (const re of known)
      expect({ re: String(re), matched: warnings.filter(w => re.test(w)).length })
        .toEqual({ re: String(re), matched: 1 })
    expect(warnings.filter(w => !known.some(re => re.test(w)))).toEqual([])
    expect(warnings[0]).toMatch(/scoped through a parent/)
  })

  test('every model name is PascalCase singular — Invariant 2', () => {
    const r = parseFile(SCHEMA)
    const bad = r.schema.models
      // An @@external table is named by whoever creates it (conduit's store).
      .filter((m: any) => !m.attributes?.some((a: any) => a.kind === 'external'))
      .map((m: any) => m.name)
      // `singularize` and not `endsWith('s')`. The regex was a sixth hand copy
      // of a fact `@frontierjs/toolbelt/inflect` owns, and it reads `Series` as
      // plural — `MetricSeries` is correctly named and this test failed it —
      // while letting `People` through, which is the miss that matters.
      .filter((n: string) => !/^[A-Z][A-Za-z0-9]*$/.test(n) || singularize(n) !== n)
    expect(bad).toEqual([])
  })

  test('no model is named Service — the API realm owns that noun', () => {
    const r = parseFile(SCHEMA)
    const names = r.schema.models.map((m: any) => m.name)
    expect(names).not.toContain('Service')
    expect(names).toContain('App')
  })

  test('auth owns the four identity model names — renaming one breaks auth.ts', () => {
    const r = parseFile(SCHEMA)
    const names = r.schema.models.map((m: any) => m.name)
    for (const required of ['User', 'Credential', 'Session', 'Verification'])
      expect(names).toContain(required)
  })

  test('every model declares @@gate — Invariant 6 has no exceptions', () => {
    // The inverse of the test that used to stand here, which pinned the gap.
    // A model added without a level is the failure this catches: it would be
    // ungated in a schema where every neighbor is gated, and nothing else
    // would say so — the app would simply let anyone read it.
    const r = parseFile(SCHEMA)
    const ungated = r.schema.models
      .filter((m: any) => !m.attributes.some((a: any) => a.kind === 'gate'))
      .map((m: any) => m.name)
    expect(ungated).toEqual([])
  })

  test('every WorkspaceRole has a level — a role added to the enum fails closed', () => {
    // The enum is the vocabulary; core/gate.ts is the mapping. A value in one
    // and not the other grades VISITOR(1) at runtime, which reads as "the
    // screen is empty for that person" rather than as a missing line.
    const r     = parseFile(SCHEMA)
    const roles = r.schema.enums
      .find((e: any) => e.name === 'WorkspaceRole')!.values
      .map((v: any) => v.name)
    expect(roles.filter((v: string) => WORKSPACE_ROLE_LEVEL[v] === undefined)).toEqual([])
    // …and nothing in the mapping that the enum does not declare.
    expect(Object.keys(WORKSPACE_ROLE_LEVEL).filter(k => !roles.includes(k))).toEqual([])
  })

  test('soft-deleting parents cascade — archiving a workspace cannot orphan live rows', () => {
    const r = parseFile(SCHEMA)
    const byName = Object.fromEntries(r.schema.models.map((m: any) => [m.name, m]))
    for (const parent of ['Account', 'Workspace', 'Project', 'Environment', 'App']) {
      const sd = byName[parent].attributes.find((a: any) => a.kind === 'softDelete')
      expect(sd?.cascade).toBe(true)
    }
  })
})

// ─── The generated migration ─────────────────────────────────────────────────

describe('generated migration', () => {
  test('is where `litestone migrate apply` looks, under a name it matches', () => {
    // The claim every other test here rests on. It was false in two ways at
    // once and nothing said so: the file was named 001_… (which the name
    // pattern rejects) and sat directly under migrations/ (while a schema
    // declaring `database main` is read from migrations/main/). createTestEnv
    // reads the directory loosely, so the suite was green against a database a
    // deploy could not build — `migrate apply` reported "no migration files
    // found" and exited 0. FJS-193.
    const found = listMigrationFiles(MAIN_MIGRATIONS)
    expect(found.length).toBeGreaterThan(0)
    expect(existsSync(MIGRATION)).toBe(true)
  })

  test('the audit database has its own migration', () => {
    // `migrate apply` reads each declared database from its own directory, so
    // a trail table generated into the main file never reaches audit.db.
    const r     = parseFile(SCHEMA)
    const dir   = join(MIGRATIONS, 'audit')
    const files = listMigrationFiles(dir)
    expect(files.length).toBeGreaterThan(0)
    // The history, not the first file: the folder is append-only (FJS-D1605).
    expect(historyGap(r, dir, { dbName: 'audit' }).ok).toBe(true)
  })

  test('applies to a fresh database — 76 tables, FK-clean, all STRICT', () => {
    const path = freshDb()
    const raw  = new Database(path)
    const tables = raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all().map((r: any) => r.name)
    // 25 when `Domain` landed 2026-08-06 — `App.domain`, one nullable string,
    // became a model so an app can answer on more than one hostname and carry
    // a certificate per hostname. 27 since `NotificationChannel` and the
    // `AlertRuleChannel` join replaced `AlertRule.channels`, a Json array of
    // ids pointing at rows that did not exist. 29 since `Flag` and
    // `FlagOverride` — the mock keyed per-environment state by TIER NAME, and
    // an override now points at a real Environment row. 30 since `ApiKey`, the
    // token Basecamp issues rather than presents. 31 since `Volume` — the first
    // model here that is OBSERVED rather than declared. 33 since `Dashboard`
    // and `DashboardTile` — a tile names a kind from a declared vocabulary,
    // so a saved view is an arrangement rather than a stored query. 37 since
    // `Recipe`, `RecipeRun`, `DiskUsage` and `MaintenanceRun` — the two ways this
    // app acts on a machine, one arbitrary and one declared. 38 since
    // `Invitation` — the only door into this app for a human who is not the
    // first one, because `addMember` needs a userId and nothing made users. 39
    // since `OauthFlow`, which is an authorization in flight and deliberately
    // NOT a Verification — see the note above the model. 45 since the six the
    // mock's last unbuilt screens need: `Blueprint` + `BlueprintParam` (a
    // hub-curated catalog, so `@@tenant(none)` and no workspace column),
    // `RegistryImage` (observed, which commits to MIRRORING a registry rather
    // than querying it live), `Backup` and `HubConfig` (the installation, which
    // no workspace owns) and `NotificationPreference` (one row per person and
    // kind, a column per transport). 46 since `OutpostNonce`, which is neither
    // a person's nor a workspace's: a machine's spent credential, kept only as
    // long as the signature carrying it could be replayed (`FJS-376`).
    // 49 since the metric store arrived from junction — MetricSeries,
    // MetricPoint and MetricHour, imported rather than written here and all
    // three `@@tenant(none)`, because a reading is about the process
    // (`FJS-956`). 50 with `Notification`, which is a COPY of the fragment
    // `@frontierjs/notifications` ships to be copied rather than imported
    // (`FJS-967`). 51 with `LoginChallenge`, a login that has passed a password
    // and owes a second factor — auth's, imported, `@@tenant(none)` because it
    // belongs to a person the way `Session` does (`FJS-D261`).
    // 59 with orion's eight — Flow, FlowVersion, FlowLayout, FlowCredential,
    // Run, RunStep, Wait and KvEntry — imported from `@frontierjs/orion`, three
    // of them extended here with `workspaceId` because a fragment cannot name
    // the host's tenant column (`FJS-D310`). 60 with `Variable`, which took
    // an environment's and an app's variables out of two Json columns. 62 with
    // `Dependency` and `DependencyUse`, the dependency mirror. 63 with
    // `ServerPosture`. 67 with the four monitor tables (`FJS-1557`). 68 with
    // `AppBackup`. 69 with `AppEditor` (`FJS-D1230`). 70 with `DomainRoute` (`FJS-D1040`).
    // 71 with `BackupDestination` (`FJS-D1488`). 72 with `AppDrill` (`FJS-D1525`).
    // 71 again with `Backup` merged into `AppBackup` (`FJS-D1606`). 72 with
    // `AppPlatform` (`FJS-D1630`). The three Claude tables went to
    // `packages/workbench`. 73 with `MonitorUptimeDay` (`FJS-D1800`). 74 with
    // `AppCopy` (`FJS-D2001`). 75 with `VariableVersion` (`FJS-D2216`). 76 with `AppChannel` (`FJS-D2273`). 77 with `Reminder` (`FJS-D2499`).
    expect(tables.length).toBe(77)
    expect(raw.query('PRAGMA foreign_key_check').all()).toEqual([])

    const nonStrict = tables.filter((t: string) => {
      const sql = (raw.query('SELECT sql FROM sqlite_master WHERE name=?').get(t) as any)?.sql ?? ''
      return !/STRICT/.test(sql)
    })
    expect(nonStrict).toEqual([])
    raw.close()
  // Replaying 46 CREATE TABLEs is most of bun's 5s default on a loaded machine,
  // and the memoized `freshDb()` only spares the SECOND caller. An explicit
  // budget rather than a faster test: what this asserts is the shape of the
  // migration, and timing it out says nothing about that.
  }, 30_000)

  test('the database the migrations build is the one schema.lite declares', async () => {
    // A text comparison against generateDDLForDatabase stops meaning anything
    // the moment a second migration file exists -- a concatenation of two files
    // does not contain the whole current DDL. This asks the durable question: build a database each way and
    // compare what SQLite ended up with. Every other test in this file runs
    // against the migration, so this is what keeps that honest.
    const fromMigrations = await makeEnv()
    const fromSchema     = await makeEnv({ migrations: undefined })

    const a = introspect(fromMigrations.db.$rawDbs.main)
    const b = introspect(fromSchema.db.$rawDbs.main)
    // `introspect` keeps its non-table dimensions (`__views`, `__search`, …) in
    // the same object as the tables, and `__search` is null when no model
    // declares search -- a key walk that does not skip them reads it as a table.
    const tablesOf  = (s: any) => Object.keys(s).filter(k => !k.startsWith('__')).sort()
    const columnsOf = (s: any, t: string) => s[t].columns.map((c: any) => c.name).sort()

    expect(tablesOf(a)).toEqual(tablesOf(b))
    for (const t of tablesOf(a)) expect([t, columnsOf(a, t)]).toEqual([t, columnsOf(b, t)])
  })

  test('columns are verbatim camelCase, not snake_case', () => {
    const raw  = new Database(freshDb())
    const cols = raw.query('SELECT name FROM pragma_table_info(?)').all('workspace_member').map((r: any) => r.name)
    expect(cols).toContain('workspaceId')
    expect(cols).not.toContain('workspace_id')
    raw.close()
  })
})

// ─── Field protection ────────────────────────────────────────────────────────
// vision.md constraint 7: secrets are held, never shown.

describe('Secret.data protection', () => {
  test('is encrypted at rest — the key is not in the database file', async () => {
    const env = await makeEnv()
    const sys = env.system
    const ws  = await seedWorkspace(sys)
    const KEY = JSON.stringify({ priv: 'SSH-PRIVATE-KEY-DO-NOT-LEAK' })

    await sys.secret.create({ data: { workspaceId: ws.id, name: 'deploy-key', kind: 'sshKey', data: KEY } })
    env.close()

    expect(readFileSync(env.path, 'latin1')).not.toContain('SSH-PRIVATE-KEY-DO-NOT-LEAK')
  })

  test('round-trips intact for a system reader', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    const KEY = JSON.stringify({ priv: 'ROUND-TRIP' })

    const s = await sys.secret.create({ data: { workspaceId: ws.id, name: 'k', kind: 'sshKey', data: KEY } })
    expect(s.data).toBe(KEY)
    db.$close()
  })

  test('the data column is absent entirely for a non-system reader', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    await sys.secret.create({ data: { workspaceId: ws.id, name: 'k', kind: 'sshKey', data: '{"priv":"x"}' } })

    // An ADMINISTRATOR(5), which is the level Secret.read wants — so this is
    // the field policy refusing a caller the GATE let through. Two independent
    // boundaries: @guarded keys on asSystem(), not on a level, and no place on
    // the ladder reaches this column.
    const [row] = await db.$setAuth(as('admin', { workspaceId: ws.id })).secret.findMany({ limit: 1 })
    expect(row.name).toBe('k')          // metadata is readable
    expect('data' in row).toBe(false)   // the value is not merely null — the key is gone
    db.$close()
  })

  test('is String, not Json — @encrypted on a Json field destroys the value', () => {
    // Litestone stringifies with String(obj) before encrypting, so a Json
    // column round-trips as "[object Object]". Remove this guard only when
    // that is fixed upstream.
    const r     = parseFile(SCHEMA)
    const model = r.schema.models.find((m: any) => m.name === 'Secret')!
    const field = model.fields.find((f: any) => f.name === 'data')!
    expect(field.type.name).toBe('String')
    expect(field.attributes.some((a: any) => a.kind === 'encrypted')).toBe(true)
  })
})

// ─── Audit trail ─────────────────────────────────────────────────────────────

describe('audit trail', () => {
  test('records that a secret was written without recording the secret', async () => {
    const auditDir = scratchDir('audit')

    const db  = await client({ databases: { audit: { path: join(auditDir, 'audit.db') } } })
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)

    const s = await sys.secret.create({
      data: { workspaceId: ws.id, name: 'deploy-key', kind: 'sshKey', data: '{"priv":"AUDIT-LEAK-CANARY"}' },
    })
    await sys.secret.update({ where: { id: s.id }, data: { data: '{"priv":"ROTATED-CANARY"}' } })

    const entries = await auditEntries(db, 'Secret', ['create', 'update'])
    const log = JSON.stringify(await db.asSystem().auditTrail.findMany())
    db.$close()

    // The access is recorded …
    expect(entries.map(e => e.operation)).toContain('create')
    expect(entries.map(e => e.operation)).toContain('update')

    // … the value is not.
    expect(log).not.toContain('AUDIT-LEAK-CANARY')
    expect(log).not.toContain('ROTATED-CANARY')
    expect(log).toContain('[redacted]')
    // Stated, because the poll above has to fit inside it — bun's default is
    // 5s and the writer's own buffer is ~1s of that.
  }, 20_000)
})

// ─── Access control — the gate ladder ────────────────────────────────────────
// The levels are declared in schema.lite and the mapping onto them is
// api/src/core/gate.ts. These run the pair against a real database, because the
// only thing that proves a level is a refusal: a schema that parses says
// nothing about what a viewer can do.
//
// `memberRole` on the principal is what applyStanding() puts there per request,
// off the WorkspaceMember row for the workspace being addressed. A test that
// invented some other field would be testing a resolver nothing calls.

describe('the gate ladder', () => {

  test('a viewer reads the fleet and creates nothing', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    await sys.app.create({ data: {
      workspaceId: ws.id, environmentId: await seedEnvironmentId(sys, ws), name: 'web', slug: 'web',
    } })

    // The workspace goes on the PRINCIPAL, which is what applyStanding() does
    // per request — App and Project now declare @@allow, and a principal with
    // no workspace matches no rows and may create none.
    const viewer = db.$setAuth(as('viewer', { workspaceId: ws.id }))
    expect((await viewer.app.findMany({ limit: 1 })).length).toBe(1)
    // Refused by the LEVEL, before the policy is consulted — which is the
    // distinction this test is about: a gate refuses, a policy filters.
    await expect(viewer.project.create({ data: { workspaceId: ws.id, name: 'p', slug: 'p' } }))
      .rejects.toThrow(/requires level 4/)
    db.$close()
  })

  test('a developer writes apps and cannot read a secret', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    await sys.secret.create({ data: { workspaceId: ws.id, name: 'k', kind: 'sshKey', data: '{}' } })

    const dev = db.$setAuth(as('developer', { workspaceId: ws.id }))
    const created = await dev.project.create({ data: { workspaceId: ws.id, name: 'p', slug: 'p' } })
    expect(created.id).toBeTruthy()
    // Secret is the admin tier — and this is the one level that is NOT the same
    // question as @guarded: the column would be hidden anyway, the ROW is what
    // a developer may not list.
    await expect(dev.secret.findMany({ limit: 1 })).rejects.toThrow(/requires level 5/)
    db.$close()
  })

  test('an admin reads secrets; only an owner deletes the workspace', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    await sys.secret.create({ data: { workspaceId: ws.id, name: 'k', kind: 'sshKey', data: '{}' } })

    const admin = db.$setAuth(as('admin', { workspaceId: ws.id }))
    expect((await admin.secret.findMany({ limit: 1 })).length).toBe(1)
    // remove() on a @@softDelete model is an UPDATE, so this is the update
    // position of the gate (5) rather than the delete one (6) — which is why
    // Workspace is written "1.1.5.6" and not "1.1.5.5": the hard delete is the
    // owner's, and an admin archiving a workspace is a different act.
    await expect(admin.workspace.delete({ where: { id: ws.id } })).rejects.toThrow(/requires level 6/)

    const owner = db.$setAuth(as('owner'))
    expect(await owner.workspace.delete({ where: { id: ws.id } })).toBeTruthy()
    db.$close()
  })

  test('isSystemAdmin outranks membership', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    await sys.secret.create({ data: { workspaceId: ws.id, name: 'k', kind: 'sshKey', data: '{}' } })

    // No membership anywhere, so the workspace ladder gives nothing — the level
    // is standing alone. The workspace still has to be ON the principal:
    // `Secret` declares row-level tenancy and applyStanding() stamps the
    // workspace being addressed for a system administrator like anyone else.
    // Standing decides the LEVEL; the policy decides which rows.
    const sa = db.$setAuth({ id: 'u9', userId: 'u9', isSystemAdmin: true, workspaceId: ws.id })
    expect((await sa.secret.findMany({ limit: 1 })).length).toBe(1)

    // And standing does not cross a workspace: a system administrator reading
    // another tenant's vault is the hub's job, through asSystem().
    const elsewhere = db.$setAuth({ id: 'u9', userId: 'u9', isSystemAdmin: true, workspaceId: 'other' })
    expect((await elsewhere.secret.findMany({ limit: 1 })).length).toBe(0)
    // The three models holding credential material stay SYSTEM — a level no
    // request reaches — while `User` reads at 4, because an app's own screens
    // list its people. The hub still reads through asSystem(), which is what
    // makes it a hub rather than a screen every developer can open.
    await expect(sa.credential.findMany({ limit: 1 })).rejects.toThrow(/SYSTEM access/)
    await expect(sa.session.findMany({ limit: 1 })).rejects.toThrow(/SYSTEM access/)
    db.$close()
  })

  // `User` gates read AND update at VISITOR(1), so that a person at any
  // standing can edit their own profile. A gate is per MODEL, so on its own
  // that is every signed-in caller writing every other person's row, including
  // the column their own level is graded from. The policies are what make the
  // level safe to hold, and none of them is a level: a row policy for whose
  // row, and a field write policy for which columns.
  test('a member reads and writes only their own row', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const other = await sys.user.create({ data: { email: 'other@example.com', name: 'Other' } })
    await sys.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'Me' } })

    const dev = db.$setAuth(as('developer'))
    expect((await dev.user.findMany({ limit: 10 })).map((u: any) => u.id)).toEqual(['u1'])
    expect(await dev.user.findUnique({ where: { id: other.id } })).toBeNull()
    expect((await dev.user.update({ where: { id: 'u1' }, data: { nickname: 'mine' } })).nickname)
      .toBe('mine')

    // A policy FILTERS where a gate refuses, so the cross-row write matches no
    // row and answers null rather than throwing. Reading the row back is what
    // proves it, not the return value.
    await dev.user.update({ where: { id: other.id }, data: { name: 'rewritten' } })
    expect((await sys.user.findUnique({ where: { id: other.id } })).name).toBe('Other')
    db.$close()
  })

  // The profile form's whole reach. A viewer is READER(2) and a caller naming
  // no workspace is VISITOR(1), both under the 4 that lists people, and both
  // are somebody who owns a profile.
  test('a viewer, or nobody\'s member, reads and edits their own row and no other', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const other = await sys.user.create({ data: { email: 'other@example.com', name: 'Other' } })
    await sys.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'Me' } })

    for (const [label, who] of [['viewer', as('viewer')], ['visitor', { id: 'u1', userId: 'u1' }]] as const) {
      const me = db.$setAuth(who)
      expect((await me.user.findMany({ limit: 10 })).map((u: any) => u.id)).toEqual(['u1'])
      expect(await me.user.findUnique({ where: { id: other.id } })).toBeNull()
      expect((await me.user.update({ where: { id: 'u1' }, data: { nickname: `as ${label}` } })).nickname)
        .toBe(`as ${label}`)
    }
    db.$close()
  })

  // An address is proven before it is kept, and that flow is auth's: an
  // address changed here is an account taken over by whoever holds the
  // session, still marked verified. A field write policy DROPS, so the write
  // lands with the rest and the row read back is the assertion.
  test('a person cannot change their own address or organization', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const acct = await sys.account.create({ data: { kind: 'organization', status: 'active', slug: 'x', displayName: 'X' } })
    await sys.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'Me' } })

    await db.$setAuth(as('owner')).user.update({ where: { id: 'u1' }, data: {
      email: 'taken@example.com', accountId: acct.id, username: 'me',
    } })
    const row = await sys.user.findUnique({ where: { id: 'u1' } })
    expect(row.email).toBe('u1@example.com')
    expect(row.accountId).toBeNull()
    expect(row.username).toBe('me')
    db.$close()
  })

  test('nobody promotes themselves onto the hub tier', async () => {
    const db  = await client()
    const sys = db.asSystem()
    await sys.user.create({ data: { id: 'u1', email: 'u1@example.com', name: 'Me' } })

    // Every column basecampGateLevel() reads is a column the caller must not
    // write: isSystemAdmin IS the hub tier, and `suspended` is the status that
    // grades STRANGER — a caller who can lift their own suspension is not
    // suspended. `kind` decides who may own an API key, and is @system, so a
    // caller naming it is refused rather than dropped.
    const dev = db.$setAuth(as('developer'))
    await expect(dev.user.update({ where: { id: 'u1' }, data: { kind: 'bot' } }))
      .rejects.toThrow(/"kind" is @system/)
    await dev.user.update({ where: { id: 'u1' }, data: {
      isSystemAdmin: true, status: 'active', nickname: 'ok',
    } })
    const row = await sys.user.findUnique({ where: { id: 'u1' } })
    expect(row.isSystemAdmin).toBe(false)
    expect(row.status).toBe('pendingVerification')
    expect(row.kind).toBe('user')
    // A field write policy DROPS the field; the rest of the write lands, which
    // is why the assertion above is the one that matters.
    expect(row.nickname).toBe('ok')

    // The hub's own path — asSystem() — is above all of it. That is how the
    // first system administrator is made in /setup and every later one granted
    // from /hub/users/.
    expect((await sys.user.update({ where: { id: 'u1' }, data: { isSystemAdmin: true } })).isSystemAdmin)
      .toBe(true)
    db.$close()
  })

  test('a suspended principal is STRANGER at the Data boundary, membership or not', async () => {
    // The app refuses a suspended caller at two doors already (login, and an
    // app-level before hook). This is the third, and it is the only one an
    // job calling a service in-process passes through.
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    await sys.app.create({ data: {
      workspaceId: ws.id, environmentId: await seedEnvironmentId(sys, ws), name: 'web', slug: 'web',
    } })

    const suspended = db.$setAuth(as('owner', { status: 'suspended' }))
    await expect(suspended.app.findMany({ limit: 1 })).rejects.toThrow(/requires level 2, user has level 0/)
    db.$close()
  })

  test('an authenticated caller with no workspace reads Workspace and nothing else', async () => {
    // VISITOR(1) is the level a fresh login holds before it names a workspace,
    // and Workspace is the one model it must be able to read — otherwise the
    // screen that lists the workspaces you could act in cannot load.
    const db  = await client()
    const sys = db.asSystem()
    await seedWorkspace(sys)

    const fresh = db.$setAuth({ id: 'u1', userId: 'u1' })
    expect((await fresh.workspace.findMany({ limit: 1 })).length).toBe(1)
    await expect(fresh.server.findMany({ limit: 1 })).rejects.toThrow(/requires level 2/)
    db.$close()
  })

  test('the audit trail cannot be rewritten from inside the application', async () => {
    // AuditEvent is "5.8.9.9". 9 is LOCKED, which asSystem() does not pass
    // either — the one gate here that is aimed at the app rather than at its
    // callers. It is also why db/seed.js --force cannot clear the table and
    // lets the workspace FK cascade do it.
    const db  = await client()
    const sys = db.asSystem()
    const ws  = await seedWorkspace(sys)
    const ev  = await sys.auditEvent.create({ data: {
      workspaceId: ws.id, actorId: 'u1', action: 'servers.drain',
      subjectType: 'servers', subjectId: 's1',
    } })

    await expect(sys.auditEvent.update({ where: { id: ev.id }, data: { action: 'nothing.happened' } }))
      .rejects.toThrow(/LOCKED/)
    await expect(sys.auditEvent.deleteMany({})).rejects.toThrow(/LOCKED/)
    // An admin still reads it — that is the audit screen. The claim is stated
    // because the trail is SCOPED now (`FJS-D141`): an admin reads their own
    // workspace's trail, and a principal carrying no workspaceId is not a
    // narrower caller, it is one the desugar denies outright.
    expect((await db.$setAuth(as('admin', { workspaceId: ws.id })).auditEvent.findMany({ limit: 1 })).length).toBe(1)
    db.$close()
  })

  test('the levels are the ones the ladder documents', () => {
    // Cheap, and it is what keeps core/gate.ts's header block honest.
    expect(basecampGateLevel(null)).toBe(LEVELS.STRANGER)
    expect(basecampGateLevel({ userId: 'u' })).toBe(LEVELS.VISITOR)
    expect(basecampGateLevel(as('viewer'))).toBe(LEVELS.READER)
    expect(basecampGateLevel(as('billing'))).toBe(LEVELS.READER)
    expect(basecampGateLevel(as('developer'))).toBe(LEVELS.USER)
    expect(basecampGateLevel(as('admin'))).toBe(LEVELS.ADMINISTRATOR)
    expect(basecampGateLevel(as('owner'))).toBe(LEVELS.OWNER)
    expect(basecampGateLevel(as('viewer', { isSystemAdmin: true }))).toBe(LEVELS.SYSADMIN)
    // A role the mapping does not know fails closed rather than upward.
    expect(basecampGateLevel(as('auditor'))).toBe(LEVELS.VISITOR)
  })

  test('re-adding a single gate would re-arm the auto-install — the trap, pinned', async () => {
    // Not a test of Basecamp but of the thing that bit us: one @@gate in an
    // inline schema is enough for enforcement to appear with no plugin asked for.
    const gatedSchema = `
      model Thing {
        id   String @id @default(uuid())
        name String
        @@gate(5.5.5.5)
      }
    `
    // Not the app's schema, so not the client the generated file registers.
    const db = await createClient<any>({ schema: gatedSchema, db: ':memory:' })
    await expect(db.$setAuth({ userId: 'u1', role: 'admin' }).thing.findMany({ limit: 1 }))
      .rejects.toThrow(/ACCESS_DENIED|requires level/)
    db.$close()
  })
})

// ─── Access control — the row policy ─────────────────────────────────────────
// `@@gate` answers *may this caller touch Server at all*; `@@allow` answers
// *which servers*. Server is the first model to declare one, and these run it
// with no service and no hook in the picture — a where-clause in a service
// would pass every one of these whether the policy existed or not.
//
// `workspaceId` reaches auth() the same way `memberRole` does: applyStanding()
// puts both on the principal, once per request, for the workspace being
// addressed.

// ─── FJS-410 — a level cannot be graded from a column its holder writes ──────
//
// `@@gate(1.5)` on WorkspaceMember says *an admin may update a membership*.
// It is per MODEL, so it has no way to say *not their own* — and the standing
// every gate in this app grades on is read off exactly this column. The service
// hook is one door; a job, a hub screen and a `fli db:repl` session at level 5
// are others, and none of them runs it.
//
// Driven rather than described, and the first version of this was GREEN against
// a policy that did nothing. `role @allow(write, userId != auth().id)` reads
// like the rule and is not one: a field write policy is evaluated against the
// PAYLOAD, so `userId` is undefined in a patch of `{ role }`, the comparison is
// true and the column is permitted (`FJS-433`). The rule that works is a
// model-level @@deny on update, which compiles into the WHERE against columns
// the row actually holds.
//
// So what is asserted is the value AFTER the write, never a throw: both the
// broken form and the working one are silent, and a test watching for an
// exception passes against either.

describe('WorkspaceMember.role — nobody grades themselves', () => {

  /** A workspace with a second member, whose row this caller is admin over. */
  async function twoMembers(sys: any) {
    const ws = await seedWorkspace(sys)
    // `as()` builds a principal with id 'u1', and userId is a real foreign key —
    // so the row the caller IS has to exist before the membership pointing at it.
    await sys.user.create({
      data: { id: 'u1', email: `me${Math.random().toString(36).slice(2, 8)}@x.co`, accountId: ws.accountId } })
    const other = await sys.user.create({
      data: { email: `o${Math.random().toString(36).slice(2, 8)}@x.co`, accountId: ws.accountId } })
    const mine  = await sys.workspaceMember.create({
      data: { workspaceId: ws.id, userId: 'u1', role: 'admin' } })
    const theirs = await sys.workspaceMember.create({
      data: { workspaceId: ws.id, userId: other.id, role: 'developer' } })
    return { ws, mine, theirs }
  }

  test('an admin cannot promote themselves — the write lands, the role does not', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { ws, mine } = await twoMembers(sys)

    const caller = db.$setAuth(as('admin', { workspaceId: ws.id }))
    // No throw. A policy FILTERS: the deny compiles into the WHERE, so the
    // update matches no row. The finding is that this call used to succeed and
    // move the role.
    await caller.workspaceMember.update({ where: { id: mine.id }, data: { role: 'owner' } })

    const after = await sys.workspaceMember.findUnique({ where: { id: mine.id } })
    expect(after.role).toBe('admin')
    db.$close()
  })

  test('…and can still set somebody else\'s', async () => {
    // The other direction, and the reason the rule is `userId != auth().id`
    // rather than a role check: an admin managing the team is what the gate is
    // for, and a policy that broke it would be caught here rather than in a
    // screen.
    const db  = await client()
    const sys = db.asSystem()
    const { ws, theirs } = await twoMembers(sys)

    const caller = db.$setAuth(as('admin', { workspaceId: ws.id }))
    await caller.workspaceMember.update({ where: { id: theirs.id }, data: { role: 'admin' } })

    const after = await sys.workspaceMember.findUnique({ where: { id: theirs.id } })
    expect(after.role).toBe('admin')
    db.$close()
  })

  test('asSystem() still moves it — every legitimate write here is one', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { mine } = await twoMembers(sys)

    await sys.workspaceMember.update({ where: { id: mine.id }, data: { role: 'owner' } })
    expect((await sys.workspaceMember.findUnique({ where: { id: mine.id } })).role).toBe('owner')
    db.$close()
  })

  // ── the read half, which the deny never covered ──────────────────────────
  //
  // A model with no @@allow for an operation is OPEN. With the deny alone,
  // update was the only operation decided, so a scoped client read every
  // workspace's membership — measured before the policy: a caller holding no
  // membership anywhere read another workspace's row, id, user and role.
  //
  // The policy was deferred rather than dismissed: FJS-410 called it right and
  // unverifiable from there, because a policy FILTERS and a wrong one is an
  // empty screen with a 200. These two cases are that verification — the hole
  // shut, and the one read the app actually needs still answering. The switcher
  // is the reason `@@tenant(none)` is on this model, so it is the case that
  // matters.

  test('a caller with no membership reads no membership', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { ws } = await twoMembers(sys)
    await sys.user.create({ data: { id: 'u9', email: `out${Math.random().toString(36).slice(2, 8)}@x.co`, accountId: ws.accountId } })

    const stranger = db.$setAuth({ id: 'u9', userId: 'u9' })
    expect(await stranger.workspaceMember.findMany({})).toEqual([])
    db.$close()
  })

  test('…and a member still reads their OWN rows across workspaces — the switcher', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { ws } = await twoMembers(sys)
    // A second workspace the same person belongs to. Scoping the read to the
    // current claim would answer only the one they are already in, which is
    // the failure `@@tenant(none)` exists to avoid.
    const other = await seedWorkspace(sys)
    await sys.workspaceMember.create({ data: { workspaceId: other.id, userId: 'u1', role: 'developer' } })

    // No workspaceId on the principal: the switcher is asked before one is chosen.
    const rows = await db.$setAuth({ id: 'u1', userId: 'u1' }).workspaceMember.findMany({})
    expect(rows.map((r: any) => r.workspaceId).sort()).toEqual([ws.id, other.id].sort())
    db.$close()
  })
})

// ─── AppEditor — a grant held by somebody who is no member (FJS-D1230) ──────
//
// The row carries no workspaceId; its policy reads the App's through the
// relation. A policy FILTERS, so each refusal is asserted as an empty read or
// a write that did not land, paired with the call that does.

describe('AppEditor — an editor reads their own grants, an admin writes them', () => {

  /** Two workspaces with an app each, an editor 'e1' who is a member of
   *  neither, and a grant on workspace A's app. */
  async function twoSites(sys: any) {
    const a = await seedWorkspace(sys)
    const b = await sys.workspace.create({ data: {
      accountId: a.accountId,
      name: 'Other', slug: `other-${Math.random().toString(36).slice(2, 8)}`,
    } })
    const site = async (ws: any, tag: string) => {
      const project     = await sys.project.create({ data: { workspaceId: ws.id, name: tag, slug: tag } })
      const environment = await sys.environment.create({ data: {
        workspaceId: ws.id, projectId: project.id, name: 'prod', slug: 'prod' } })
      return sys.app.create({ data: { workspaceId: ws.id, environmentId: environment.id, name: 'site', slug: 'site',
        kind: 'static', source: { kind: 'git', repo: `git@example.com:${tag}.git` } } })
    }
    const appA = await site(a, 'a')
    const appB = await site(b, 'b')
    for (const id of ['u1', 'u2', 'e1'])
      await sys.user.create({ data: { id, email: `${id}-${Math.random().toString(36).slice(2, 8)}@x.co`, accountId: a.accountId } })
    const grant = await sys.appEditor.create({ data: { appId: appA.id, userId: 'e1' } })
    return { a, b, appA, appB, grant }
  }

  test('the editor reads their grant with no workspace on the principal; nobody else does', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { grant } = await twoSites(sys)

    const editor   = await db.$setAuth({ id: 'e1', userId: 'e1' }).appEditor.findMany({})
    const stranger = await db.$setAuth({ id: 'u1', userId: 'u1' }).appEditor.findMany({})
    expect(editor.map((r: any) => r.id)).toEqual([grant.id])
    expect(stranger).toEqual([])
    db.$close()
  })

  test('a member reads the grants on their workspace\'s apps and not another\'s', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, grant } = await twoSites(sys)

    expect((await db.$setAuth(as('viewer', { workspaceId: a.id })).appEditor.findMany({})).map((r: any) => r.id))
      .toEqual([grant.id])
    expect(await db.$setAuth(as('viewer', { workspaceId: b.id })).appEditor.findMany({})).toEqual([])
    db.$close()
  })

  test('an admin adds an editor to their own workspace\'s app and not to another\'s', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, appA } = await twoSites(sys)

    const mine = await db.$setAuth(as('admin', { workspaceId: a.id })).appEditor.create({
      data: { appId: appA.id, userId: 'u1', role: 'publish' } })
    expect(mine.role).toBe('publish')

    // Refused twice over: App's tenancy hides appA from workspace B, so the
    // reference names no App, and the create policy denies it besides.
    const crossing = db.$setAuth(as('admin', { workspaceId: b.id }))
      .appEditor.create({ data: { appId: appA.id, userId: 'u2' } })
    await expect(crossing).rejects.toThrow()
    expect(await sys.appEditor.count({ where: { appId: appA.id } })).toBe(2)
    db.$close()
  })

  test('below admin a grant is not written, and an editor cannot raise their own', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, appA, grant } = await twoSites(sys)

    await expect(db.$setAuth(as('developer', { workspaceId: a.id }))
      .appEditor.create({ data: { appId: appA.id, userId: 'u1' } })).rejects.toThrow()
    await db.$setAuth({ id: 'e1', userId: 'e1' }).appEditor
      .update({ where: { id: grant.id }, data: { role: 'publish' } }).catch(() => {})
    expect((await sys.appEditor.findUnique({ where: { id: grant.id } })).role).toBe('edit')
    db.$close()
  })
})

describe('Server — @@allow, the tenancy the gate cannot express', () => {

  /** Two workspaces, one server in each. Returns both ids. */
  async function twoTenants(sys: any) {
    const a = await seedWorkspace(sys)
    const b = await sys.workspace.create({ data: {
      accountId: a.accountId,
      name: 'Other', slug: `other-${Math.random().toString(36).slice(2, 8)}`,
    } })
    await sys.server.create({ data: { workspaceId: a.id, name: 'a1', slug: 'a1' } })
    await sys.server.create({ data: { workspaceId: b.id, name: 'b1', slug: 'b1' } })
    return { a, b }
  }

  test('a caller reads the servers of the workspace on their principal, and no others', async () => {
    const db      = await client()
    const sys     = db.asSystem()
    const { a }   = await twoTenants(sys)

    // No `where`. Anything that comes back beyond a1 came back because nothing
    // filtered it — which is what the whole declaration is for.
    const rows = await db.$setAuth(as('admin', { workspaceId: a.id })).server.findMany({})
    expect(rows.map((r: any) => r.name)).toEqual(['a1'])
    expect(await db.$setAuth(as('admin', { workspaceId: a.id })).server.count()).toBe(1)
    db.$close()
  })

  test('naming another workspace does not reach its rows', async () => {
    const db          = await client()
    const sys         = db.asSystem()
    const { a, b }    = await twoTenants(sys)
    const other       = await sys.server.findFirst({ where: { workspaceId: b.id } })

    const caller = db.$setAuth(as('owner', { workspaceId: a.id }))
    expect(await caller.server.findUnique({ where: { id: other.id } })).toBeNull()
    // A filter that asks for the other tenant by name is answered, not obeyed.
    expect(await caller.server.findFirst({ where: { workspaceId: b.id } })).toBeNull()
    db.$close()
  })

  test('a server cannot be created into, or moved into, another workspace', async () => {
    const db       = await client()
    const sys      = db.asSystem()
    const { a, b } = await twoTenants(sys)
    const mine     = await sys.server.findFirst({ where: { workspaceId: a.id } })

    const caller = db.$setAuth(as('admin', { workspaceId: a.id }))
    await expect(caller.server.create({ data: { workspaceId: b.id, name: 'x', slug: 'x' } }))
      .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
    // The post-update half: the row was the caller's when the UPDATE matched it
    // and would not be afterwards, so it rolls back.
    await expect(caller.server.update({ where: { id: mine.id }, data: { workspaceId: b.id } }))
      .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
    expect((await sys.server.findUnique({ where: { id: mine.id } })).workspaceId).toBe(a.id)
    db.$close()
  })

  test('a workspace carries only its own servers through an include', async () => {
    // The include path builds its own SQL, and until litestone FJS-150 it applied
    // no policy at all — so this is the leak the declaration would otherwise
    // still have: one join away from a model that filters correctly.
    const db       = await client()
    const sys      = await db.asSystem()
    const { a, b } = await twoTenants(sys)

    const rows = await db.$setAuth(as('admin', { workspaceId: a.id }))
      .workspace.findMany({ include: { servers: true } })
    const mine   = rows.find((w: any) => w.id === a.id)
    const theirs = rows.find((w: any) => w.id === b.id)
    expect(mine.servers.map((s: any) => s.name)).toEqual(['a1'])
    expect(theirs?.servers ?? []).toEqual([])
    db.$close()
  })

  test('a principal with no workspace matches nothing — quietly, which is the failure shape', async () => {
    // A policy filters; it does not refuse. So a path that forgot to resolve a
    // workspace and is not asSystem() produces an empty screen rather than an
    // error, and that is what to look for when one goes blank.
    const db  = await client()
    const sys = db.asSystem()
    await twoTenants(sys)

    expect(await db.$setAuth(as('owner')).server.findMany({})).toEqual([])
    // asSystem() is the deliberate way across — the jobs, the hub and the
    // outpost's heartbeat all take it.
    expect((await sys.server.findMany({})).length).toBe(2)
    db.$close()
  })
})

// The same declaration, on the hierarchy every screen walks. Project, Environment
// and App were the second batch to move their tenancy out of the service
// where-clauses and into the schema, and the audit that precedes a declaration
// came out clean for all three: every scoped read already filtered on
// `workspaceId`, and the only paths that legitimately cross a workspace — the
// the jobs and the hub — are `asSystem()`.
//
// One test per property rather than per model, with the three driven through the
// same body: what would differ between them is the columns a create needs, and
// stating that once is what makes a fourth model a one-line addition.

describe('Project · Environment · App — the tenancy declared', () => {

  /** Two workspaces, each with the full hierarchy. */
  async function twoHierarchies(sys: any) {
    const a = await seedWorkspace(sys)
    const b = await sys.workspace.create({ data: {
      accountId: a.accountId,
      name: 'Other', slug: `other-${Math.random().toString(36).slice(2, 8)}`,
    } })
    const build = async (ws: any, tag: string) => {
      const project     = await sys.project.create({ data: { workspaceId: ws.id, name: tag, slug: tag } })
      const environment = await sys.environment.create({ data: {
        workspaceId: ws.id, projectId: project.id, name: 'prod', slug: 'prod', tier: 'production' } })
      const app = await sys.app.create({ data: {
        workspaceId: ws.id, environmentId: environment.id, name: 'web', slug: 'web' } })
      return { project, environment, app }
    }
    return { a, b, mine: await build(a, 'mine'), theirs: await build(b, 'theirs') }
  }

  /** What a create needs beyond a name — the only thing that differs. */
  const extras = (accessor: string, h: any) =>
    accessor === 'environment' ? { projectId: h.project.id, tier: 'staging' }
  : accessor === 'app'         ? { environmentId: h.environment.id }
  : {}

  const ACCESSORS = ['project', 'environment', 'app'] as const

  test('a caller reads only the rows of the workspace on their principal', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, mine } = await twoHierarchies(sys)
    const caller = db.$setAuth(as('developer', { workspaceId: a.id }))

    for (const accessor of ACCESSORS) {
      // No `where` at all: anything beyond the caller's own row came back
      // because nothing filtered it.
      const rows = await caller[accessor].findMany({})
      expect({ accessor, ids: rows.map((r: any) => r.id) }).toEqual({ accessor, ids: [mine[accessor].id] })
    }
    db.$close()
  })

  test('naming another workspace does not reach its rows', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, theirs } = await twoHierarchies(sys)
    const caller = db.$setAuth(as('developer', { workspaceId: a.id }))

    for (const accessor of ACCESSORS) {
      expect({ accessor, byId: await caller[accessor].findUnique({ where: { id: theirs[accessor].id } }) })
        .toEqual({ accessor, byId: null })
      // A filter that asks for the other tenant by name is answered, not obeyed.
      expect({ accessor, byWs: await caller[accessor].findFirst({ where: { workspaceId: b.id } }) })
        .toEqual({ accessor, byWs: null })
    }
    db.$close()
  })

  test('nothing can be created into, or moved into, another workspace', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, mine, theirs } = await twoHierarchies(sys)
    const caller = db.$setAuth(as('developer', { workspaceId: a.id }))

    for (const accessor of ACCESSORS) {
      // An App's project is read from its environment as the caller, so the
      // other workspace's environment is refused as one that does not exist.
      await expect(caller[accessor].create({ data: {
        workspaceId: b.id, name: 'x', slug: `x-${accessor}`, ...extras(accessor, theirs),
      } })).rejects.toThrow(/Outside your workspaceId|denied by @@allow|names no Environment/)

      // The post-update half: the row was the caller's when the UPDATE matched
      // it and would not be afterwards, so it rolls back.
      await expect(moveTo(caller, sys, accessor, mine[accessor].id, b.id))
        .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
      expect((await sys[accessor].findUnique({ where: { id: mine[accessor].id } })).workspaceId).toBe(a.id)
    }
    db.$close()
  })

  test('the jobs still write across workspaces — they are asSystem()', async () => {
    // The deploy job sets App.status for whichever workspace the
    // deployment belongs to, and the job runner reads a Job the same way. If
    // this fails, the declaration has broken the paths a policy is meant not to
    // touch, and the symptom in the app would be a deploy that never lands.
    const db  = await client()
    const sys = db.asSystem()
    const { theirs } = await twoHierarchies(sys)

    expect((await sys.app.update({ where: { id: theirs.app.id }, data: { status: 'running' } })).status)
      .toBe('running')
    expect((await sys.project.findMany({})).length).toBe(2)
    db.$close()
  })
})

// ─── Tenancy, second batch ───────────────────────────────────────────────────
// Deployment, Job and Domain — the three models a person acts on that hang off
// an App rather than off the workspace directly. Their service reads filter on
// `appId` alone in several places (an app's recent deployments, a hostname's
// siblings), which is correct only because the app was already fetched inside
// the workspace. The declaration is what makes it correct without that
// argument, and these tests are what say so with no service in the picture.

describe('Deployment · Job · Domain — the tenancy declared', () => {

  /** Two workspaces, each with an app and one row of each kind under it. */
  async function twoFleets(sys: any) {
    const a = await seedWorkspace(sys)
    const b = await sys.workspace.create({ data: {
      accountId: a.accountId,
      name: 'Other', slug: `other-${Math.random().toString(36).slice(2, 8)}`,
    } })
    const build = async (ws: any, tag: string) => {
      const project = await sys.project.create({ data: { workspaceId: ws.id, name: tag, slug: tag } })
      const environment = await sys.environment.create({ data: {
        workspaceId: ws.id, projectId: project.id, name: 'prod', slug: 'prod', tier: 'production' } })
      const app = await sys.app.create({ data: {
        workspaceId: ws.id, environmentId: environment.id, name: 'web', slug: 'web' } })
      const deployment = await sys.deployment.create({ data: {
        workspaceId: ws.id, appId: app.id, environmentId: environment.id } })
      const job = await sys.job.create({ data: { workspaceId: ws.id, appId: app.id, name: `${tag}-nightly` } })
      const domain = await sys.domain.create({ data: {
        workspaceId: ws.id, appId: app.id, hostname: `${tag}.example.com` } })
      return { app, deployment, job, domain }
    }
    return { a, b, mine: await build(a, 'mine'), theirs: await build(b, 'theirs') }
  }

  /** What a create needs beyond the workspace, and who may make it. The gates
   *  differ — a Domain decides where traffic lands, so it is an admin act. */
  const SHAPES = [
    { accessor: 'deployment', role: 'developer', data: (h: any) => ({ appId: h.app.id }) },
    { accessor: 'job',        role: 'developer', data: (h: any) => ({ appId: h.app.id, name: 'nightly' }) },
    { accessor: 'domain',     role: 'admin',     data: (h: any) => ({ appId: h.app.id, hostname: 'x.example.com' }) },
  ] as const

  test('a caller reads only the rows of the workspace on their principal', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, mine } = await twoFleets(sys)

    for (const { accessor, role } of SHAPES) {
      const caller = db.$setAuth(as(role, { workspaceId: a.id }))
      // No `where` at all: anything past the caller's own row came back because
      // nothing filtered it.
      const rows = await caller[accessor].findMany({})
      expect({ accessor, ids: rows.map((r: any) => r.id) })
        .toEqual({ accessor, ids: [(mine as any)[accessor].id] })
    }
    db.$close()
  })

  test('an appId-only read cannot reach another workspace app', async () => {
    // The shape the services actually use — `where: { appId }` with no
    // workspace clause, safe today only because the app was fetched scoped.
    // Handed the other tenant's appId directly, it must answer nothing.
    const db  = await client()
    const sys = db.asSystem()
    const { a, theirs } = await twoFleets(sys)

    for (const { accessor, role } of SHAPES) {
      const caller = db.$setAuth(as(role, { workspaceId: a.id }))
      expect({ accessor, rows: await caller[accessor].findMany({ where: { appId: theirs.app.id } }) })
        .toEqual({ accessor, rows: [] })
      expect({ accessor, one: await caller[accessor].findUnique({ where: { id: (theirs as any)[accessor].id } }) })
        .toEqual({ accessor, one: null })
    }
    db.$close()
  })

  test('nothing can be created into, or moved into, another workspace', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, mine, theirs } = await twoFleets(sys)

    for (const { accessor, role, data } of SHAPES) {
      const caller = db.$setAuth(as(role, { workspaceId: a.id }))

      await expect(caller[accessor].create({ data: { workspaceId: b.id, ...data(theirs) } }))
        .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)

      // The post-update half: the row was the caller's when the UPDATE matched
      // it and would not be afterwards, so it rolls back.
      await expect(moveTo(caller, sys, accessor, (mine as any)[accessor].id, b.id))
        .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
      expect((await sys[accessor].findUnique({ where: { id: (mine as any)[accessor].id } })).workspaceId)
        .toBe(a.id)
    }
    db.$close()
  })

  test('the jobs still advance another workspace release — they are asSystem()', async () => {
    // The deploy job writes status and steps for whichever workspace the
    // release belongs to, and the job runner reads and stamps a Job the same
    // way. If this fails, the declaration has caught the paths a policy is meant
    // not to touch, and the symptom in the app is a deploy that never lands.
    const db  = await client()
    const sys = db.asSystem()
    const { theirs } = await twoFleets(sys)

    // The system holds the machine like anyone, so the release is walked there.
    await sys.deployment.update({ where: { id: theirs.deployment.id }, data: { status: 'building' } })
    expect((await sys.deployment.update({
      where: { id: theirs.deployment.id }, data: { status: 'success' } })).status).toBe('success')
    expect((await sys.job.update({
      where: { id: theirs.job.id }, data: { status: 'running' } })).status).toBe('running')
    expect((await sys.deployment.findMany({})).length).toBe(2)
    db.$close()
  })
})

// ─── Tenancy, third batch ────────────────────────────────────────────────────
// The six that hang off the workspace directly and are not credential material:
// a network, a recipe, a flag, a channel, an alert rule, a dashboard. Nothing
// reads any of them across a workspace outside the hub and the fleet jobs,
// both asSystem(), so the declaration is the same fact their services already
// filter on. The gates differ (a Recipe is "4.5", a Network and a channel are
// "2.5"), so each row states who acts.

describe('the workspace-owned six — the tenancy declared', () => {

  const SHAPES = [
    { accessor: 'network',             role: 'admin',     data: (t: string) => ({ name: `edge-${t}`, slug: `edge-${t}`, cidr: '10.0.0.0/16' }) },
    { accessor: 'recipe',              role: 'admin',     data: (t: string) => ({ name: `harden-${t}`, slug: `harden-${t}`, script: 'echo hi' }) },
    { accessor: 'flag',                role: 'developer', data: (t: string) => ({ key: `flag-${t}`, name: 'Flag' }) },
    { accessor: 'notificationChannel', role: 'admin',     data: (t: string) => ({ name: `#ops-${t}`, kind: 'slack', config: { channel: '#ops' } }) },
    { accessor: 'alertRule',           role: 'admin',     data: (t: string) => ({ name: `CPU high ${t}`, metricName: 'process.memoryMb', severity: 'critical', threshold: 90 }) },
    { accessor: 'dashboard',           role: 'developer', data: (t: string) => ({ name: `Overview ${t}`, slug: `overview-${t}` }) },
  ] as const

  /** Two workspaces, one row of every kind in each. */
  async function twoWorkspaces(sys: any) {
    const a = await seedWorkspace(sys)
    const b = await sys.workspace.create({ data: {
      accountId: a.accountId,
      name: 'Other', slug: `other-${Math.random().toString(36).slice(2, 8)}`,
    } })
    const rows: Record<string, { mine: any; theirs: any }> = {}
    for (const { accessor, data } of SHAPES)
      rows[accessor] = {
        mine:   await sys[accessor].create({ data: { workspaceId: a.id, ...data('mine') } }),
        theirs: await sys[accessor].create({ data: { workspaceId: b.id, ...data('theirs') } }),
      }
    return { a, b, rows }
  }

  test('a caller reads only the rows of the workspace on their principal', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, rows } = await twoWorkspaces(sys)

    for (const { accessor, role } of SHAPES) {
      const caller = db.$setAuth(as(role, { workspaceId: a.id }))
      const got    = await caller[accessor].findMany({})
      expect({ accessor, ids: got.map((r: any) => r.id) })
        .toEqual({ accessor, ids: [rows[accessor].mine.id] })
    }
    db.$close()
  })

  test('naming another workspace does not reach its rows', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, rows } = await twoWorkspaces(sys)

    for (const { accessor, role } of SHAPES) {
      const caller = db.$setAuth(as(role, { workspaceId: a.id }))
      expect({ accessor, byId: await caller[accessor].findUnique({ where: { id: rows[accessor].theirs.id } }) })
        .toEqual({ accessor, byId: null })
      // A filter that asks for the other tenant by name is answered, not obeyed.
      expect({ accessor, byWs: await caller[accessor].findFirst({ where: { workspaceId: b.id } }) })
        .toEqual({ accessor, byWs: null })
    }
    db.$close()
  })

  test('nothing can be created into, or moved into, another workspace', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, rows } = await twoWorkspaces(sys)

    for (const { accessor, role, data } of SHAPES) {
      const caller = db.$setAuth(as(role, { workspaceId: a.id }))

      await expect(caller[accessor].create({ data: { workspaceId: b.id, ...data('smuggled') } }))
        .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)

      await expect(moveTo(caller, sys, accessor, rows[accessor].mine.id, b.id))
        .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
      expect((await sys[accessor].findUnique({ where: { id: rows[accessor].mine.id } })).workspaceId)
        .toBe(a.id)
    }
    db.$close()
  })

  test('the hub and the fleet jobs still cross — they are asSystem()', async () => {
    // The hub lists every workspace's flags and toggles one; the fleet job
    // stamps a Recipe for whichever workspace owns the run. Both are the paths
    // a policy is meant not to touch, and both would go quiet rather than throw.
    const db  = await client()
    const sys = db.asSystem()
    const { rows } = await twoWorkspaces(sys)

    expect((await sys.flag.findMany({})).length).toBe(2)
    expect((await sys.flag.update({
      where: { id: rows.flag.theirs.id }, data: { isEnabled: true } })).isEnabled).toBe(true)
    expect((await sys.recipe.update({
      where: { id: rows.recipe.theirs.id }, data: { lastRunAt: new Date().toISOString() } })).lastRunAt)
      .toBeTruthy()
    db.$close()
  })
})

// ─── Tenancy, the credential pair ────────────────────────────────────────────
// `Secret` and `ApiKey` were held back from the batches because they are the two
// with real system readers: the conduit resolver reading `secret:<id>`, the
// channels service writing a channel's credential, and the API-key guard asking
// whether a key may act at all. All three are `asSystem()` — which is what makes
// the declaration safe, and is the thing these tests check has not moved.

describe('Secret · ApiKey — the tenancy declared over credential material', () => {

  async function twoVaults(sys: any) {
    const a = await seedWorkspace(sys)
    const b = await sys.workspace.create({ data: {
      accountId: a.accountId,
      name: 'Other', slug: `other-${Math.random().toString(36).slice(2, 8)}`,
    } })
    const build = async (ws: any, tag: string) => ({
      secret: await sys.secret.create({ data: {
        workspaceId: ws.id, name: `deploy-key-${tag}`, kind: 'sshKey', data: 'PRIVATE', createdBy: 'u1' } }),
      apiKey: await sys.apiKey.create({ data: {
        workspaceId: ws.id, userId: a.userId, name: `ci-${tag}`, tokenHint: `bc_${tag}` } }),
    })
    return { a, b, mine: await build(a, 'mine'), theirs: await build(b, 'theirs') }
  }

  const ACCESSORS = ['secret', 'apiKey'] as const

  test('an admin reads only their own workspace vault', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, mine } = await twoVaults(sys)
    const caller = db.$setAuth(as('admin', { workspaceId: a.id }))

    for (const accessor of ACCESSORS) {
      const rows = await caller[accessor].findMany({})
      expect({ accessor, ids: rows.map((r: any) => r.id) })
        .toEqual({ accessor, ids: [(mine as any)[accessor].id] })
    }
    db.$close()
  })

  test('another workspace\'s credential is unreachable by id', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, theirs } = await twoVaults(sys)
    const caller = db.$setAuth(as('admin', { workspaceId: a.id }))

    for (const accessor of ACCESSORS)
      expect({ accessor, row: await caller[accessor].findUnique({ where: { id: (theirs as any)[accessor].id } }) })
        .toEqual({ accessor, row: null })
    db.$close()
  })

  test('nothing can be created into, or moved into, another workspace', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { a, b, mine } = await twoVaults(sys)
    const caller = db.$setAuth(as('admin', { workspaceId: a.id }))

    await expect(caller.secret.create({ data: {
      workspaceId: b.id, name: 'smuggled', kind: 'generic', data: 'X', createdBy: 'u1' } }))
      .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
    await expect(caller.apiKey.create({ data: {
      workspaceId: b.id, userId: a.userId, name: 'smuggled', tokenHint: 'bc_x' }, system: ['tokenHint'] }))
      .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)

    for (const accessor of ACCESSORS) {
      await expect(moveTo(caller, sys, accessor, (mine as any)[accessor].id, b.id))
        .rejects.toThrow(/Outside your workspaceId|denied by @@allow/)
      expect((await sys[accessor].findUnique({ where: { id: (mine as any)[accessor].id } })).workspaceId)
        .toBe(a.id)
    }
    db.$close()
  })

  test('the three system readers still reach across — they are asSystem()', async () => {
    // The conduit resolver looks a Secret up BY ID with no workspace in the
    // query (core/credentials.ts), and the API-key guard looks a key up by its
    // credential id (domain/api-key/scopes.ts). Both are the caller's
    // workspace only by coincidence of who is asking; a policy applied to them
    // would fail every send and refuse every key, silently.
    const db  = await client()
    const sys = db.asSystem()
    const { theirs } = await twoVaults(sys)

    expect((await sys.secret.findFirst({ where: { id: theirs.secret.id } }))?.data).toBe('PRIVATE')
    expect((await sys.apiKey.findUnique({ where: { id: theirs.apiKey.id } }))?.name).toBe('ci-theirs')
    expect((await sys.apiKey.update({
      where: { id: theirs.apiKey.id }, data: { totalUses: 1 } })).totalUses).toBe(1)
    db.$close()
  })

  test('@encrypted is still what hides the material, not the policy', async () => {
    // The policy answers WHICH rows; `data` being absent from a scoped read is
    // `@encrypted`, and it is absent from the caller's OWN secret too. Losing
    // one of the two would look identical on a cross-workspace read.
    const db  = await client()
    const sys = db.asSystem()
    const { a, mine } = await twoVaults(sys)
    const caller = db.$setAuth(as('admin', { workspaceId: a.id }))

    const own = await caller.secret.findUnique({ where: { id: mine.secret.id } })
    expect(own?.id).toBe(mine.secret.id)
    expect('data' in (own ?? {})).toBe(false)
    db.$close()
  })
})

// ─── Alert delivery ──────────────────────────────────────────────────────────
// `AlertRule.channels` used to be `Json @default("[]")` — an array of ids
// pointing at rows no model declared. These three tests are what a Json array
// could not answer: is the id real, does the pair stay unique, and does the
// link go when the channel does.

describe('AlertRuleChannel — the join that replaced a Json array of ids', () => {
  async function seedRuleAndChannel(sys: any): Promise<{ ws: any; rule: any; chan: any }> {
    const ws   = await seedWorkspace(sys)
    const rule = await sys.alertRule.create({
      // `threshold` is stated because it is REQUIRED and has no default. A
      // rule's number is the rule, and defaulting it to 0 would make `gt 0` the
      // answer to *nobody said* — a rule that fires on the first reading.
      data: { workspaceId: ws.id, name: 'CPU high', metricName: 'process.memoryMb',
              severity: 'critical', threshold: 90 },
    })
    const chan = await sys.notificationChannel.create({
      data: { workspaceId: ws.id, name: '#ops-alerts', kind: 'slack', config: { channel: '#ops' } },
    })
    return { ws, rule, chan }
  }

  test('a link to a channel that does not exist is refused', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { rule } = await seedRuleAndChannel(sys)

    // The whole point of the migration away from Json: this used to be a
    // successful write of a dangling id.
    await expect(
      sys.alertRuleChannel.create({ data: { ruleId: rule.id, channelId: 'no-such-channel' } }),
    ).rejects.toThrow()
    db.$close()
  })

  test('the same channel cannot be attached to a rule twice', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { rule, chan } = await seedRuleAndChannel(sys)

    await sys.alertRuleChannel.create({ data: { ruleId: rule.id, channelId: chan.id } })
    await expect(
      sys.alertRuleChannel.create({ data: { ruleId: rule.id, channelId: chan.id } }),
    ).rejects.toThrow()
    db.$close()
  })

  test('deleting a channel takes its links with it — no rule is left pointing at nothing', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { rule, chan } = await seedRuleAndChannel(sys)
    await sys.alertRuleChannel.create({ data: { ruleId: rule.id, channelId: chan.id } })

    // NotificationChannel is @@softDelete, so `.remove()` stamps deletedAt and
    // leaves the row — and its links — in place on purpose. The FK cascade only
    // shows on a real DELETE, which is raw SQL, which needs asSystem().
    await sys.sql`DELETE FROM "notification_channel" WHERE "id" = ${chan.id}`

    expect(await sys.alertRuleChannel.count({ where: { ruleId: rule.id } })).toBe(0)
    db.$close()
  })
})

// ─── API keys ────────────────────────────────────────────────────────────────
// The model owns the operational half of a token @frontierjs/auth minted. What
// these check is the half that is a schema decision rather than a service one:
// the token is not here, the workspace boundary is a foreign key, and a revoked
// key is still a row.

describe('ApiKey — the token Basecamp issues', () => {
  async function seedKey(sys: any, over: Record<string, unknown> = {}) {
    const ws   = await seedWorkspace(sys)
    const user = await sys.user.create({ data: { email: `k${Math.random().toString(36).slice(2, 8)}@x.co` } })
    const key  = await sys.apiKey.create({
      data: {
        workspaceId: ws.id, userId: user.id, name: 'ci-bot',
        tokenHint: 'fjs_AbCd…wXyZ', credentialId: 'cred-1',
        scopes: ['servers:read'], ...over,
      },
    })
    return { ws, user, key }
  }

  test('there is no column that could hold a token', () => {
    // The whole security property, asserted against the built table rather than taken
    // on trust from the model: a column added later called `token` would make
    // the service's "shown exactly once" promise quietly false, and nothing
    // else in this repo would notice.
    const table = tableSql('api_key')

    expect(table).toContain('"tokenHint"')
    expect(table).not.toMatch(/"token"\s+TEXT/)
    expect(table).not.toContain('"secret"')
    expect(table).not.toContain('"value"')
  })

  test('scopes round-trip as an array, not as the string "[]"', async () => {
    // FJS-120: a JSON Schema default of "[]" on an array field used to reach
    // the boundary as the two characters rather than an empty list.
    const db  = await client()
    const sys = db.asSystem() as any
    const { key } = await seedKey(sys, { scopes: ['servers:read', 'projects:write'] })

    expect(key.scopes).toEqual(['servers:read', 'projects:write'])

    const bare = await sys.apiKey.create({
      data: { workspaceId: key.workspaceId, userId: key.userId, name: 'no-scopes', tokenHint: 'fjs_x…y' },
    })
    expect(bare.scopes).toEqual([])
    db.$close()
  })

  test('a key cannot be created in a workspace that does not exist', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { user } = await seedKey(sys)

    await expect(sys.apiKey.create({
      data: { workspaceId: 'no-such-workspace', userId: user.id, name: 'x', tokenHint: 'fjs_x…y' },
    })).rejects.toThrow()
    db.$close()
  })

  test('two keys in one workspace cannot share a name', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { ws, user } = await seedKey(sys)

    await expect(sys.apiKey.create({
      data: { workspaceId: ws.id, userId: user.id, name: 'ci-bot', tokenHint: 'fjs_p…q' },
    })).rejects.toThrow()
    db.$close()
  })

  test('a revoked key is still a row — revocation is a state, not a deletion', async () => {
    // ApiKey declares no @@softDelete on purpose: revoked is visible and
    // deleted is gone, two states rather than four. So a revoke has to leave
    // something an ordinary read can still see.
    const db  = await client()
    const sys = db.asSystem() as any
    const { key } = await seedKey(sys)

    const revoked = await sys.apiKey.update({
      where: { id: key.id },
      data:  { revokedAt: new Date().toISOString(), credentialId: null },
    })
    expect(revoked.revokedAt).toBeTruthy()
    expect(revoked.credentialId).toBe(null)
    expect(await sys.apiKey.count({ where: { id: key.id } })).toBe(1)
    db.$close()
  })

  test('deleting the workspace takes its keys with it', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { ws, key } = await seedKey(sys)

    // Workspace is @@softDelete(cascade), so the FK cascade only shows on a
    // real DELETE — raw SQL, which needs asSystem().
    await sys.sql`DELETE FROM "workspace" WHERE "id" = ${ws.id}`
    expect(await sys.apiKey.count({ where: { id: key.id } })).toBe(0)
    db.$close()
  })

  test('issuing and revoking a key are both in the row-level audit trail', async () => {
    // @@trail(audit) on ApiKey. Handing out and taking away access is the class
    // of thing the trail exists for, so it is asserted rather than assumed —
    // and the hint is not a secret, so unlike Secret.data it may appear.
    const auditDir = scratchDir('audit-apikey')

    const db  = await client({ databases: { audit: { path: join(auditDir, 'audit.db') } } })
    const sys = db.asSystem() as any
    const { key } = await seedKey(sys)
    await sys.apiKey.update({
      where: { id: key.id },
      data:  { revokedAt: new Date().toISOString(), credentialId: null },
    })

    const entries = await auditEntries(db, 'ApiKey', ['create', 'update'])

    db.$close()
    expect(entries.map(e => e.operation)).toContain('create')
    expect(entries.map(e => e.operation)).toContain('update')
    // Stated, because the poll above has to fit inside it — bun's default is
    // 5s and the writer's own buffer is ~1s of that.
  }, 20_000)
})

// ─── Compatibility with @frontierjs/auth ─────────────────────────────────────

describe('auth compatibility', () => {
  test('createUser({email, name, role}) succeeds — Basecamp adds no required column', async () => {
    // auth.ts writes exactly these three fields. Any Basecamp addition to User
    // that is NOT nullable or defaulted makes user creation throw.
    const db   = await client()
    const user = await db.asSystem().user.create({
      data: { email: 'sam@example.com', name: 'Sam', role: 'user' },
    })
    expect(user.id).toBeTruthy()
    expect(user.kind).toBe('user')          // defaulted
    expect(user.accountId).toBe(null)        // nullable
    db.$close()
  })

  test('accountId is String — an Int column could not hold Account.id', async () => {
    const db   = await client()
    const sys  = db.asSystem()
    const acct = await sys.account.create({ data: { slug: 'acme', displayName: 'Acme' } })
    const user = await sys.user.create({ data: { email: 'a@b.co', accountId: acct.id } })
    expect(user.accountId).toBe(acct.id)
    expect(acct.id).toMatch(/^[0-9a-f-]{36}$/)
    db.$close()
  })
})

// ─── Volumes ─────────────────────────────────────────────────────────────────
// The first OBSERVED model here — Docker made the disk, an outpost found it, and
// the table is a picture rather than a record. What these pin is the part of
// that which is a schema decision: where its tenancy comes from, that the same
// disk cannot be recorded twice, and that its size is stored in the unit the
// outpost reports.

describe('Volume — observed, not declared', () => {
  async function seedServer(sys: any) {
    const ws = await seedWorkspace(sys)
    const s  = await sys.server.create({
      data: { workspaceId: ws.id, name: 'gw-01', slug: `gw-${Math.random().toString(36).slice(2, 8)}` },
    })
    return { ws, server: s }
  }

  test('carries no workspaceId — its tenancy is the join through its server', () => {
    // Asserted against the DDL, because a denormalized copy added later would
    // make two owners of one answer and every query would still work. The
    // service's scope (`serversOf`) is written on the assumption there is no
    // other route to a volume's workspace.
    const table = tableSql('volume')

    expect(table).toContain('"serverId"')
    expect(table).not.toContain('"workspaceId"')
    // Bytes, and only bytes. A `sizeGb` column would be the same number twice,
    // rounded in the copy nothing can un-round.
    expect(table).toMatch(/"sizeBytes"\s+INTEGER/)
    expect(table).not.toContain('"sizeGb"')
  })

  test('the same disk cannot be recorded twice on one server', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { server } = await seedServer(sys)

    await sys.volume.create({ data: { serverId: server.id, name: 'pg-data' } })
    // @@unique([serverId, name]) is what makes a report an UPSERT rather than
    // an append — without it every check-in would add a second row for the
    // same disk and the fleet's total would climb on a timer.
    await expect(sys.volume.create({ data: { serverId: server.id, name: 'pg-data' } })).rejects.toThrow()
    db.$close()
  })

  test('a volume goes when its server does — nothing observes a machine that is gone', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { server } = await seedServer(sys)

    await sys.volume.create({ data: { serverId: server.id, name: 'uploads' } })
    // Hard delete: Server is @@softDelete, so `remove` would leave the volume
    // pointing at a row that still exists. Cascade is about the real deletion.
    await sys.server.delete({ where: { id: server.id } })

    expect(await sys.volume.count({ where: { serverId: server.id } })).toBe(0)
    db.$close()
  })

  test('containers round-trip as an array of names', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const { server } = await seedServer(sys)

    const v = await sys.volume.create({
      data: { serverId: server.id, name: 'redis-data', isInUse: true, containers: ['redis', 'api'] },
    })
    expect(v.containers).toEqual(['redis', 'api'])

    // FJS-120's shape: an array field defaulting to "[]" used to arrive as the
    // two characters rather than an empty list.
    const bare = await sys.volume.create({ data: { serverId: server.id, name: 'orphan' } })
    expect(bare.containers).toEqual([])
    expect(bare.isInUse).toBe(false)
    db.$close()
  })
})

// ─── Dashboards ──────────────────────────────────────────────────────────────
// A tile names a KIND from a declared vocabulary; it never carries a query.
// What that decision costs is a second place the vocabulary lives — the enum in
// the schema and the spec table the service validates against — so the first
// test here holds them together in BOTH directions. The rest pin the part of a
// tile's subject that is a schema decision rather than a service rule.

describe('Dashboard — a declared vocabulary, not a stored query', () => {
  test('every tile kind is declared once, in both places', () => {
    const schema = parseFile(SCHEMA).schema
    // A parsed enum value is a record, not a string — it carries the comments
    // written above it.
    const declared = (schema.enums.find((e: any) => e.name === 'TileKind')?.values ?? [])
      .map((v: any) => v.name ?? v)
    const specced  = TILE_KINDS.map(k => k.kind)

    // Both directions. A kind in the schema with no spec is placeable and
    // unconfigurable; a spec with no enum member is offered by the picker and
    // refused by the column, which is a button that cannot work.
    expect([...declared].sort()).toEqual([...specced].sort())
  })

  test('a tile carries no query — the columns are a kind, a subject and knobs', () => {
    // Against the DDL, because the point is what CANNOT be stored. A `query`
    // or `accessor` column added later would still make every read work, and
    // the policy it walks around would fail silently.
    const ddl   = readFileSync(CURRENT_DDL, 'utf8')
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS "dashboard_tile"')
    const table = ddl.slice(start, start + ddl.slice(start).indexOf(') STRICT;'))

    expect(table).toContain('"kind"')
    expect(table).toContain('"serverId"')
    expect(table).toContain('"appId"')
    expect(table).not.toContain('"query"')
    expect(table).not.toContain('"accessor"')
    expect(table).not.toContain('"sql"')

    // The enum reaches SQLite as a CHECK, which is what makes the vocabulary
    // enforceable below the API as well as at it.
    expect(table).toContain(`CHECK ("kind" IN (`)
    for (const spec of TILE_KINDS) expect(table).toContain(`'${spec.kind}'`)
  })

  test('a kind outside the vocabulary is refused by the column', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const board = await sys.dashboard.create({
      data: { workspaceId: ws.id, name: 'Ops', slug: `ops-${Math.random().toString(36).slice(2, 8)}` },
    })

    await expect(sys.dashboardTile.create({
      data: { dashboardId: board.id, kind: 'sql_query' },
    })).rejects.toThrow()
    db.$close()
  })

  test('a tile whose server is really deleted keeps its place and loses its subject', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const server = await sys.server.create({
      data: { workspaceId: ws.id, name: 'gw-01', slug: `gw-${Math.random().toString(36).slice(2, 8)}` },
    })
    const board = await sys.dashboard.create({
      data: { workspaceId: ws.id, name: 'Ops', slug: `ops-${Math.random().toString(36).slice(2, 8)}` },
    })
    const tile = await sys.dashboardTile.create({
      data: { dashboardId: board.id, kind: 'serverHealth', serverId: server.id },
    })

    // SetNull, not Cascade. A card that vanishes with the machine takes the
    // only evidence of what was being watched with it; a card that says the
    // server is gone is the thing an operator needs to see.
    await sys.server.delete({ where: { id: server.id } })

    const after = await sys.dashboardTile.findUnique({ where: { id: tile.id } })
    expect(after).not.toBeNull()
    expect(after.serverId).toBeNull()
    db.$close()
  })

  test('tiles go when their dashboard does', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const board = await sys.dashboard.create({
      data: { workspaceId: ws.id, name: 'Ops', slug: `ops-${Math.random().toString(36).slice(2, 8)}` },
    })
    await sys.dashboardTile.create({ data: { dashboardId: board.id, kind: 'serverFleet' } })

    // Hard delete: Dashboard is @@softDelete, so `remove` leaves the tiles
    // pointing at a row that still exists — which is right, since restoring a
    // board with no cards would be restoring a different board.
    await sys.dashboard.delete({ where: { id: board.id } })
    expect(await sys.dashboardTile.count({ where: { dashboardId: board.id } })).toBe(0)
    db.$close()
  })

  test('two dashboards in one workspace cannot share a name', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)

    await sys.dashboard.create({ data: { workspaceId: ws.id, name: 'Ops overview', slug: 'ops-overview' } })
    // @@unique([workspaceId, slug]) — the slug is derived from the name, so
    // this is what stops two boards reading identically in the list.
    await expect(sys.dashboard.create({
      data: { workspaceId: ws.id, name: 'Ops overview', slug: 'ops-overview' },
    })).rejects.toThrow()
    db.$close()
  })
})

// ─── Recipes and reclaim ─────────────────────────────────────────────────────
// Two ways to act on a machine. A recipe is arbitrary code and no vocabulary
// can bound it, so what these pin is the RECORD: the script a run actually ran,
// and where the reclaim vocabulary lives now that it cannot be an enum.

describe('Recipe and MaintenanceRun — the arbitrary act and the declared one', () => {
  async function seedServer(sys: any, ws: any, name = 'runner-01') {
    return sys.server.create({
      data: { workspaceId: ws.id, name, slug: `${name}-${Math.random().toString(36).slice(2, 8)}` },
    })
  }

  test('one run vocabulary, not three — JobRun, RecipeRun and MaintenanceRun share RunStatus', () => {
    const schema = parseFile(SCHEMA).schema
    const byName = Object.fromEntries(schema.models.map((m: any) => [m.name, m]))

    for (const model of ['JobRun', 'RecipeRun', 'MaintenanceRun']) {
      const status = byName[model].fields.find((f: any) => f.name === 'status')
      // Three copies of the same five words drift apart one value at a time,
      // and the screens then disagree about what "finished" looks like.
      expect(status.type.name).toBe('RunStatus')
    }
    expect(schema.enums.some((e: any) => e.name === 'JobRunStatus')).toBe(false)
  })

  test('a run keeps the script it ran — editing the recipe does not rewrite history', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const server = await seedServer(sys, ws)

    const recipe = await sys.recipe.create({
      data: { workspaceId: ws.id, name: 'Restart nginx', slug: 'restart-nginx', script: 'nginx -s reload' },
    })
    const run = await sys.recipeRun.create({
      data: { recipeId: recipe.id, serverId: server.id, script: recipe.script },
    })

    // The recipe is editable — that is the point of saving one. What must not
    // move is the output's own copy of what produced it: a run read against a
    // script that has since changed is not evidence of anything.
    await sys.recipe.update({ where: { id: recipe.id }, data: { script: 'rm -rf /' } })

    const after = await sys.recipeRun.findUnique({ where: { id: run.id } })
    expect(after.script).toBe('nginx -s reload')
    db.$close()
  })

  test('runs go when their recipe or their server does', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const [a, b] = [await seedServer(sys, ws, 'a-01'), await seedServer(sys, ws, 'b-01')]

    const recipe = await sys.recipe.create({
      data: { workspaceId: ws.id, name: 'Check disk', slug: 'check-disk', script: 'df -h' },
    })
    await sys.recipeRun.create({ data: { recipeId: recipe.id, serverId: a.id, script: 'df -h' } })
    await sys.recipeRun.create({ data: { recipeId: recipe.id, serverId: b.id, script: 'df -h' } })

    // Hard delete both ways: Server and Recipe are @@softDelete, so `remove`
    // leaves the runs pointing at rows that still exist — which is right, since
    // a deleted recipe's history is still what happened to those machines.
    await sys.server.delete({ where: { id: a.id } })
    expect(await sys.recipeRun.count({ where: { recipeId: recipe.id } })).toBe(1)

    await sys.recipe.delete({ where: { id: recipe.id } })
    expect(await sys.recipeRun.count({ where: { recipeId: recipe.id } })).toBe(0)
    db.$close()
  })

  test('the reclaim vocabulary has exactly one home, and it is not the schema', () => {
    // `targets ReclaimTarget[]` does not parse — *array [] is only supported for
    // Text, Integer, File, or a model name for many-to-many* — so the column is
    // `String[]` and the list lives in the service. What this holds is that
    // nobody later adds the enum "for completeness": a declared enum with no
    // CHECK joining it to the column is two homes, which is exactly the shape
    // that let AlertRule.severity default to a value its own API refused.
    const schema = parseFile(SCHEMA).schema
    const declaredElsewhere = schema.enums.filter((e: any) =>
      (e.values ?? []).some((v: any) => RECLAIM_TARGET_NAMES.includes(v.name ?? v)))
    expect(declaredElsewhere.map((e: any) => e.name)).toEqual([])

    const ddl   = readFileSync(MIGRATION, 'utf8')
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS "maintenance_run"')
    const table = ddl.slice(start, start + ddl.slice(start).indexOf(') STRICT;'))

    // A sweep names targets and never carries a command. A `command` or
    // `script` column here would make this screen a recipe screen with none of
    // the safeguards the recipes service applies.
    expect(table).toContain('"targets"')
    expect(table).not.toContain('"command"')
    expect(table).not.toContain('"script"')
  })

  test('a disk picture is one row per server, and it counts no volumes', () => {
    const ddl   = readFileSync(MIGRATION, 'utf8')
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS "disk_usage"')
    const table = ddl.slice(start, start + ddl.slice(start).indexOf(') STRICT;'))

    // UNIQUE(serverId) is what makes an outpost report an upsert rather than an
    // append — without it a machine checking in every minute grows a row a
    // minute and the screen shows the first one it finds.
    expect(table).toContain('UNIQUE ("serverId")')

    // `Volume` owns per-disk sizes. A count here would be a second answer to a
    // question already answered, and the two would part company the first time
    // a report was missed.
    expect(table).not.toContain('"volumes')
    expect(table).not.toContain('"unusedVolume')
    // Nor a last-cleanup stamp: MaintenanceRun records when a sweep ran and what it
    // freed, and a stamp here would go stale the first time one failed.
    expect(table).not.toContain('"lastCleanup')
  })

  test('the same server cannot hold two disk pictures', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const server = await seedServer(sys, ws)

    await sys.diskUsage.create({ data: { serverId: server.id, imagesTotal: 3 } })
    await expect(sys.diskUsage.create({ data: { serverId: server.id, imagesTotal: 4 } })).rejects.toThrow()
    db.$close()
  })
})

// ─── The hub tier ────────────────────────────────────────────────────────────
// Phase 10 added the two words this app enforces on — `suspended` on a user and
// on a workspace — and one column that decides who may say them. All three had
// been free strings or absent, which is the shape that let AlertRule default to
// a severity its own API refused: a vocabulary in a service and nothing in the
// schema holding it.

describe('the hub tier — suspension, and who may grant it', () => {
  test('the notification kinds are declared once, in both places', () => {
    const schema = parseFile(SCHEMA).schema
    const values = (name: string) =>
      (schema.enums.find((e: any) => e.name === name)?.values ?? []).map((v: any) => v.name ?? v)

    // The copy with a default behind every value:
    // `kinds.ts` says what happens for a person who has never chosen, so a kind
    // added to the enum and forgotten there resolves to nothing rather than to
    // a default. Both directions, so neither list can grow alone.
    expect([...values('NotificationKind')].sort()).toEqual([...NOTIFICATION_KIND_NAMES].sort())

    // The third column. `push` is not a preference a row can override, so the
    // table is its only word; a kind added without one would read `undefined`
    // as "no ping" and the first outage of that kind would ring nobody.
    for (const k of NOTIFICATION_KINDS) expect(typeof k.push, k.kind).toBe('boolean')
    // Q2 (`FJS-D1587`): the failures only -- a once-a-day state or a recovery
    // is a morning email, not a 3am ring.
    expect(NOTIFICATION_KINDS.filter(k => k.push).map(k => k.kind).sort()).toEqual(
      ['AlertFiring', 'AppCrashed', 'DeployFailed', 'JobFailed', 'MonitorDown', 'PostureFailed', 'ServerUnreachable'])
  })

  test('a status outside the vocabulary is refused by the column', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)

    await expect(sys.workspace.update({ where: { id: ws.id }, data: { status: 'paused' } }))
      .rejects.toThrow()
    await expect(sys.user.create({
      data: { email: `x${Math.random().toString(36).slice(2, 8)}@x.co`, status: 'banned' },
    })).rejects.toThrow()
    db.$close()
  })

  test('suspension is not deletion — the rows and their children stay', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    await sys.project.create({
      data: { workspaceId: ws.id, name: 'Website', slug: `web-${Math.random().toString(36).slice(2, 8)}` },
    })

    await sys.workspace.update({ where: { id: ws.id }, data: { status: 'suspended' } })

    // @@softDelete(cascade) stamps every child; a status change must not.
    // Confusing the two would make "suspend" an unrecoverable action wearing a
    // reversible label.
    const after = await sys.workspace.findUnique({ where: { id: ws.id } })
    expect(after.status).toBe('suspended')
    expect(after.deletedAt).toBeNull()
    expect(await sys.project.count({ where: { workspaceId: ws.id } })).toBe(1)
    db.$close()
  })

  test('the privileged bit is its own column, and it is off by default', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const user = await sys.user.create({ data: { email: `y${Math.random().toString(36).slice(2, 8)}@x.co` } })

    // The name is load-bearing beyond this app: `isSystemAdmin` is what
    // sessionGateLevel() grades SYSADMIN(7) on, so this is the column @@gate
    // will read when FJS-007 lands.
    expect(user.isSystemAdmin).toBe(false)
    expect('role' in user).toBe(false)
    expect(user.status).toBe('pendingVerification')
    db.$close()
  })
})

// ─── helpers ─────────────────────────────────────────────────────────────────

async function seedEnvironmentId(sys: any, ws: any) {
  const proj = await sys.project.create({
    data: { workspaceId: ws.id, name: 'Dash', slug: `dash-${Math.random().toString(36).slice(2, 8)}` },
  })
  const env = await sys.environment.create({
    data: { projectId: proj.id, workspaceId: ws.id, name: 'Production', slug: 'prod', tier: 'production' },
  })
  return env.id
}

async function seedWorkspace(sys: any) {
  const acct = await sys.account.create({ data: { slug: `acme-${Math.random().toString(36).slice(2, 8)}`, displayName: 'Acme' } })
  const user = await sys.user.create({ data: { email: `u${Math.random().toString(36).slice(2, 8)}@x.co`, accountId: acct.id } })
  const ws   = await sys.workspace.create({
    data: { accountId: acct.id, name: 'Fleet', slug: `fleet-${Math.random().toString(36).slice(2, 8)}` },
  })
  return { ...ws, userId: user.id }
}

// ─── The two state machines, executed ────────────────────────────────────────
// `@@transitions` is the one statement of what a release and a job may do next.
// It replaced three copies of that fact — a TERMINAL list in the deployments
// service, a CANCELLABLE list beside it, and a third copy in the screen — so
// what has to hold is that the boundary refuses the moves those lists used to,
// and that it refuses them for a caller who never goes through the service.

describe('Deployment and Job declare their own state machines', () => {
  // The level comes off `memberRole`, not off `isAdmin` — basecampGateLevel
  // grades a workspace membership and a principal without one is VISITOR(1),
  // which cannot update anything. developer is USER(4), admin ADMINISTRATOR(5).
  function as(db: any, ws: any, memberRole: string) {
    return db.$setAuth({ id: `u-${memberRole}`, workspaceId: ws.id, memberRole })
  }

  async function aDeployment(sys: any, ws: any, status: 'pending' | 'building' | 'success' = 'pending') {
    const uniq = () => Math.random().toString(36).slice(2, 8)
    const proj = await sys.project.create({
      data: { workspaceId: ws.id, name: 'P', slug: `p-${uniq()}` },
    })
    const env = await sys.environment.create({
      data: { projectId: proj.id, workspaceId: ws.id, name: 'Prod', slug: 'prod', tier: 'production' },
    })
    const app = await sys.app.create({
      data: { environmentId: env.id, workspaceId: ws.id, name: 'web', slug: `web-${uniq()}`, kind: 'container' },
    })
    // A Deployment is born `pending`, even for the system, so any other state is walked to.
    let d = await sys.deployment.create({ data: { appId: app.id, workspaceId: ws.id } })
    const moves = { pending: [], building: ['build'], success: ['build', 'succeed'] }[status]
    for (const move of moves) d = await sys.deployment.transition(d.id, move)
    return d
  }

  test('a release walks its pipeline and cannot walk back', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const d   = await aDeployment(sys, ws)

    // asSystem() lifts a move's `@system` and its gate, so who may make a move
    // has to be asked of a SCOPED client — which is what every request holds.
    const dev = as(db, ws, 'developer')

    // `build` is the ENGINE's move. `deployments.patch` allows `status` and a
    // developer reaches it, so without this a release could be walked to
    // `success` by hand — a fabricated history on the surface that answers
    // *what shipped* (`FJS-517`).
    await expect(dev.deployment.update({ where: { id: d.id }, data: { status: 'building' } }))
      .rejects.toThrow(/is @system/)

    // The pair, or *the engine's moves are marked* cannot be told from *this
    // caller can move nothing*: `cancel` is a person's and the same developer
    // makes it.
    expect((await dev.deployment.update({ where: { id: d.id }, data: { status: 'cancelled' } })).status)
      .toBe('cancelled')

    // building -> pending is not declared, and the refusal NAMES what is legal
    // from here, which the old `TERMINAL.includes(...)` guard never did. A
    // second release, because `cancelled` has no move out even for the system.
    const building = await aDeployment(sys, ws, 'building')
    await expect(dev.deployment.update({ where: { id: building.id }, data: { status: 'pending' } }))
      .rejects.toThrow(/from 'building' to 'pending'/)

    db.$close()
  })

  test('a terminal release cannot be cancelled, which is what the service used to check', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const d   = await aDeployment(sys, ws, 'success')

    await expect(as(db, ws, 'admin').deployment.update({ where: { id: d.id }, data: { status: 'cancelled' } }))
      .rejects.toThrow(/from 'success' to 'cancelled'/)

    db.$close()
  })

  test('transitions(row) answers the buttons the screen renders', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const d   = await aDeployment(sys, ws, 'building')

    // The same list `resource.transitions(row)` hands the browser.
    expect((await sys.deployment.transitions(d)).map((m: any) => m.name).sort())
      .toEqual(['cancel', 'fail', 'succeed'])

    const done = await sys.deployment.transitions({ ...d, status: 'success' })
    expect(done.map((m: any) => m.name)).toEqual(['rollback'])
    expect(done[0].gate).toBe(5)
    // A release that failed can be withdrawn too, to put back the last that worked.
    for (const status of ['failed', 'cancelled'])
      expect((await sys.deployment.transitions({ ...d, status })).map((m: any) => m.name)).toEqual(['rollback'])

    db.$close()
  })

  test('a rollback is gated above the level that may deploy', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const d   = await aDeployment(sys, ws, 'success')

    // Deployment's update gate is USER(4) and a developer passes it — this
    // refusal is the MOVE's own floor, which is the whole reason @gate exists
    // on a transition rather than only on the model.
    await expect(as(db, ws, 'developer').deployment.update({ where: { id: d.id }, data: { status: 'rolledBack' } }))
      .rejects.toThrow()

    // …and an administrator makes the same move.
    expect((await as(db, ws, 'admin').deployment.update({ where: { id: d.id }, data: { status: 'rolledBack' } })).status)
      .toBe('rolledBack')

    db.$close()
  })

  test("a job's status is its state, so a successful run returns it to pending", async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const job = await sys.job.create({ data: { workspaceId: ws.id, name: 'Nightly', kind: 'scheduled' } })
    // Job's update gate is ADMINISTRATOR(5), not USER(4) — `@@gate(2.4.4.5)`.
    const admin = as(db, ws, 'admin')

    // The run's moves are the engine's. A person with every level the gate
    // asks for still cannot say a job is running when nothing runs it.
    await expect(admin.job.update({ where: { id: job.id }, data: { status: 'running' } }))
      .rejects.toThrow(/system/i)

    await sys.job.update({ where: { id: job.id }, data: { status: 'running' } })
    expect((await sys.job.update({ where: { id: job.id }, data: { status: 'pending' } })).status).toBe('pending')

    // pending -> failed is not a move: a job that never ran did not fail.
    await expect(sys.job.update({ where: { id: job.id }, data: { status: 'failed' } }))
      .rejects.toThrow(/from 'pending' to 'failed'/)

    // `cancel` is the person's move and stays theirs.
    expect((await admin.job.update({ where: { id: job.id }, data: { status: 'cancelled' } })).status).toBe('cancelled')

    db.$close()
  })

  test('a failed job can be re-run and can be cancelled', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    // A Job is born `pending`, even for the system, so it fails the way a run does.
    const created = await sys.job.create({ data: { workspaceId: ws.id, name: 'Flaky' } })
    await sys.job.transition(created.id, 'start')
    const job = await sys.job.transition(created.id, 'fail')

    // `cancel` reaches `failed` because remove() cancels whatever it soft-
    // deletes — a job left pending behind a deletedAt is invisible to every
    // read and still on the clock.
    expect((await sys.job.transitions(job)).map((m: any) => m.name).sort()).toEqual(['cancel', 'start'])

    const cancelled = await as(db, ws, 'admin').job.update({ where: { id: job.id }, data: { status: 'cancelled' } })
    expect(cancelled.status).toBe('cancelled')

    // …and cancelled is the end of the line, which is why remove() now asks
    // before it writes rather than cancelling unconditionally.
    expect(await sys.job.transitions(cancelled)).toEqual([])

    db.$close()
  })
})

// ─── Declared constraints, executed ──────────────────────────────────────────
// The other half of the access snapshot's argument. `db/access.snapshot.md`
// DESCRIBES what the schema declares and CI fails a stale one; this asks whether
// the declarations are enforced by a real write. A rule that reaches the browser
// through `x-messages` and is ignored by the server is the failure it exists for.

describe('the access and constraints this schema declares are enforced', () => {
  test('every rule on every model, against a real write', async () => {
    const env = await makeEnv()
    // Each row is already a sentence naming the model, the field and the rule.
    expect((await env.verifyConstraints()).map((m: any) => m.message)).toEqual([])
  }, 60_000)

  test('every protected field is absent below SYSTEM, and present at it', async () => {
    // The column boundary, not the row one. Secret.data is @guarded under a gate
    // that admits ADMINISTRATOR(5), so the field policy is the only thing
    // between an admin and a private key — and a column absent for EVERYONE
    // would pass a check that only looked at the first half.
    const env = await makeEnv()
    expect((await env.verifyFieldProtection()).map((m: any) => m.message)).toEqual([])
  }, 60_000)

  test('every row policy, on rows both sides of its predicate', async () => {
    // A gate refuses and a policy FILTERS, so a wrong one is an empty screen
    // with a 200 and nothing raises anywhere. This grades the compiled WHERE
    // against litestone's own JS evaluator — two independent implementations of
    // one rule. `Server`'s workspace tenancy is the live case.
    // `got: 'skipped'` is the checker REPORTING rather than guessing — a
    // delegated `check()` policy or one gated at SYSTEM, which no synthetic
    // principal can hold. Since `tenancy { strategy row }` generates a
    // `check(parent)` rule for each of the fourteen models scoped through a
    // parent, skipped rows are now the normal state and a violation is what
    // must be empty.
    const env       = await makeEnv()
    const graded    = (await env.verifyRowPolicies()) as any[]
    const violations = graded.filter(m => m.got !== 'skipped')

    expect(violations.map(m => m.message)).toEqual([])
    // The report is asserted too: it should be relation-crossing policies and
    // SYSTEM gates and nothing else, so a NEW ungradable shape is loud rather
    // than absorbed. In particular the checker's *every seeded row falls on the
    // same side* reason is deliberately not accepted here — that one is a hole
    // in this schema's fixtures, not a shape it cannot grade.
    for (const m of graded)
      expect(m.message).toMatch(/the policy crosses a relation|which no principal can hold/)
  }, 60_000)

  test('no tenant reaches another tenant, on every scoped model', async () => {
    // The half the test above REPORTS rather than answers. `verifyRowPolicies`
    // grades a compiled WHERE against litestone's own JS evaluator, and declines
    // a rule holding a `check()` by name — which on this schema is the fourteen
    // models scoped through a parent, exactly the class `FJS-382` came from.
    //
    // This one executes the crossing instead and needs no second implementation
    // to compare against: seed a row for tenant A, then have tenant B and a
    // caller holding no claim try to reach it, on read, create, update, delete
    // and post-update. A row B can see is a finding whether the rule naming it
    // is one comparison or six delegations deep.
    const env  = await makeEnv()
    const rows = (await env.verifyTenantIsolation()) as any[]

    // `leaked` is the failure — an orphan of a delegated model included
    // (`FJS-D141`). `unscoped` is a model nothing scopes at all, and
    // `unreachable` means tenant A could not reach its OWN row — which would
    // make every refusal above it indistinguishable from a model nothing can
    // touch. All three are findings; `exempt`, `graded` and `uncheckable` are the
    // report.
    const findings = rows.filter(m => ['leaked', 'unscoped', 'unreachable', 'error'].includes(m.got))
    expect(findings.map(m => m.message)).toEqual([])

    // Coverage is the other half of the result, and the reason this check names
    // every model it crossed: a model that isolates correctly is silent, and so
    // is a model nothing ran against. Asserted as a SET rather than a count, so
    // the suite survives the schema growing and still fails a model that quietly
    // drops out of the check.
    const covered = new Set(rows.filter(m => ['graded', 'exempt'].includes(m.got)).map(m => m.model))
    const expected = env.schema.models
      .filter((m: any) => !m.attributes?.some((a: any) => a.kind === 'external'))
      .filter((m: any) => {
        const dbName = m.attributes?.find((a: any) => a.kind === 'db')?.name ?? 'main'
        const driver = env.schema.databases.find((d: any) => d.name === dbName)?.driver ?? 'sqlite'
        return driver === 'sqlite'
      })
      .map((m: any) => m.name)

    expect([...covered].sort()).toEqual([...expected].sort())
  }, 180_000)

  test('every gated model, every level, all four operations', async () => {
    // 37 models x 4 ops x 9 levels. `skipped` rows are Server.create, whose
    // @@allow refuses a synthetic principal before the gate is reached — a
    // policy filters, so it can only ever turn an allow into a deny.
    const env = await makeEnv()
    const rows = await env.verifyGateLadder()

    // Nothing is held out of this list, including a row the harness could not
    // build a fixture for: *the gate was never asked* and *the gate answered
    // correctly* are the same clean list from here, which is what left the
    // three tuple-keyed metric models graded by nothing (`FJS-961`).
    const graded = rows.filter((m: any) => m.got !== 'skipped')
    expect(graded.map((m: any) => m.message)).toEqual([])
  }, 120_000)
})

// FJS-2771: "public" has two meanings that are already declared elsewhere — a
// hostname is what Caddy serves, `hasExposedPort` is the raw port (FJS-D930). A
// third boolean with no reader reads as a third idea.
describe('App reachability', () => {
  test('hasExposedPort is the one declared exposure; there is no isPublic beside it', () => {
    const app = parseFile(SCHEMA).schema.models.find((m: any) => m.name === 'App')!
    const names = app.fields.map((f: any) => f.name)
    expect(names).toContain('hasExposedPort')
    expect(names).not.toContain('isPublic')
  })
})

// A vendor narrowed out of ProviderKind is one a providerKey Secret cannot
// name, so an AppPlatform naming it could never find its account (FJS-D1607).
describe('vendor subsets', () => {
  test('every PlatformProvider and ComputeProvider is a ProviderKind', () => {
    const enums  = parseFile(SCHEMA).schema.enums
    const values = (name: string) => enums.find((e: any) => e.name === name)!.values.map((v: any) => v.name)
    const kinds  = values('ProviderKind')
    expect(values('PlatformProvider').filter((v: string) => !kinds.includes(v))).toEqual([])
    expect(values('ComputeProvider').filter((v: string) => !kinds.includes(v))).toEqual([])
  })
})

// FJS-2354: a protected environment is the production guard, and a hook on two
// services is not a guard on the model — a writer that skips the hook (a job in
// process, a service nobody wired it onto) reshaped production unrefused. The
// rule is the schema's, so it holds on the caller's own client with no service.
describe('a protected environment — a developer deploys to it and does not reshape it', () => {
  async function protectedTree(sys: any) {
    const ws      = await seedWorkspace(sys)
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'P', slug: 'p' } })
    const mk = (slug: string, isProtected: boolean) => sys.environment.create({ data: {
      workspaceId: ws.id, projectId: project.id, name: slug, slug, isProtected } })
    const prod = await mk('prod', true)
    const dev  = await mk('dev', false)
    const app  = await sys.app.create({ data: { workspaceId: ws.id, environmentId: prod.id, name: 'web', slug: 'web' } })
    const putVar = (e: any, extra: Record<string, unknown> = {}) => sys.variable.create({ data: {
      workspaceId: ws.id, environmentId: e.id, key: `K${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      value: 'v', ...extra } })
    return { ws, prod, dev, app, putVar }
  }

  test('a developer cannot update a protected environment or write its variables; an admin can', async () => {
    const db  = await client()
    const sys = db.asSystem()
    const { ws, prod, dev, app, putVar } = await protectedTree(sys)
    const developer = db.$setAuth(as('developer', { workspaceId: ws.id }))
    const admin     = db.$setAuth(as('admin',     { workspaceId: ws.id }))
    const held      = await putVar(prod)
    const open      = await putVar(dev)
    const appOwn    = await putVar(prod, { appId: app.id })
    const nameOf    = async (id: string) => (await sys.environment.findUnique({ where: { id } })).name
    const valueAt   = async (id: string) => (await sys.variable.findUnique({ where: { id } }))?.value

    // An update and a delete FILTER (the deny compiles into the WHERE, so the
    // statement matches no row); a create is the one policy that throws.
    await developer.environment.update({ where: { id: prod.id }, data: { name: 'renamed', version: prod.version } })
    expect(await nameOf(prod.id)).toBe('prod')
    await expect(developer.variable.create({ data: {
      workspaceId: ws.id, environmentId: prod.id, key: 'DATABASE_URL', value: 'x' } }))
      .rejects.toThrow(/Protected environments/)
    expect(await sys.variable.findFirst({ where: { environmentId: prod.id, key: 'DATABASE_URL' } })).toBeNull()
    await developer.variable.update({ where: { id: held.id }, data: { value: 'y', version: held.version } })
    expect(await valueAt(held.id)).toBe('v')
    await developer.variable.delete({ where: { id: held.id } })
    expect(await valueAt(held.id)).toBe('v')

    // Not protected, and an app's own variable: the developer's, as before.
    await developer.environment.update({ where: { id: dev.id }, data: { name: 'renamed', version: dev.version } })
    expect(await nameOf(dev.id)).toBe('renamed')
    await developer.variable.update({ where: { id: open.id }, data: { value: 'y', version: open.version } })
    await developer.variable.update({ where: { id: appOwn.id }, data: { value: 'y', version: appOwn.version } })
    expect([await valueAt(open.id), await valueAt(appOwn.id)]).toEqual(['y', 'y'])

    await admin.environment.update({ where: { id: prod.id }, data: { name: 'renamed', version: prod.version } })
    expect(await nameOf(prod.id)).toBe('renamed')
    await admin.variable.update({ where: { id: held.id }, data: { value: 'y', version: held.version } })
    expect(await valueAt(held.id)).toBe('y')
    db.$close()
  })
})

// FJS-D1438 / FJS-3428: the columns that start a container are listed once, in
// `runtimeOf`'s reader, and the schema cannot say them without a new attribute
// for one reader. This is the pin that stands in for it: a name there that is no
// column is a flag nothing sets, and an App column neither listed nor named
// exempt is one a release would silently not apply (the FJS-1605 failure).
describe('App runtime columns', () => {
  // Every other scalar App column, each one a thing a release does not hand to `docker run`.
  const NOT_RUNTIME = [
    'id', 'workspaceId', 'environmentId', 'projectId', 'name', 'slug', 'kind', 'status', 'source', 'hasExposedPort', 'swap',
    'isDeployedOnPush', 'pushSecret', 'pushTokenHash', 'pushActorId', 'deployPublicKey', 'blueprintId',
    // A group's identity and order (FJS-D2533, FJS-D2532): the release reads them to place and sequence, never as a docker run flag.
    'groupId', 'composeService', 'dependsOn',
    'backupCron', 'backupDestinationId', 'replicaDestinationId', 'drillCron', 'replicaFoundAt',
    'replicaSyncedAt', 'isIngressNamePublished', 'isCrashAlerted', 'createdAt', 'updatedAt', 'deletedAt',
  ]
  const models = parseFile(SCHEMA).schema.models
  const columns = (name: string) => models.find((m: any) => m.name === name)!.fields
    .filter((f: any) => f.type.kind !== 'relation').map((f: any) => f.name)

  test('every runtime column is an App column, and a Blueprint one but containerPort', () => {
    const app = columns('App'), blueprint = columns('Blueprint')
    expect(RUNTIME_COLUMNS.filter(c => !app.includes(c))).toEqual([])
    // `containerPort`, `stopGraceSeconds` and `healthTimeoutSeconds` are App-only: a blueprint's `port` is both until a person splits them.
    expect(RUNTIME_COLUMNS.filter(c => !blueprint.includes(c))).toEqual(['containerPort', 'stopGraceSeconds', 'healthTimeoutSeconds'])
  })

  test('a new App column is either a runtime column or named exempt', () => {
    const unplaced = columns('App').filter(c => !(RUNTIME_COLUMNS as readonly string[]).includes(c) && !NOT_RUNTIME.includes(c))
    expect(unplaced).toEqual([])
  })
})

// FJS-3497: the seed holds one App per environment under one name, so a picker
// labelled by `name` alone shows rows a person cannot tell apart.
describe('App display label', () => {
  test('names the environment as well as the app', () => {
    const app   = parseFile(SCHEMA).schema.models.find((m: any) => m.name === 'App')!
    const label = app.attributes.find((a: any) => a.kind === 'labelField')
    expect(label?.parts).toEqual([{ via: null, field: 'name' }, { via: 'project', field: 'name' }, { via: 'environment', field: 'name' }])
  })

  // FJS-3639: two projects each holding a Production gave two 'worker · Production'
  // rows; a label hop reaches one relation, so the project rides on App (FJS-D1662).
  test('tells apart two projects that each hold an environment of one name', async () => {
    const db    = await client()
    const sys   = db.asSystem() as any
    const ws    = await seedWorkspace(sys)
    const parts = parseFile(SCHEMA).schema.models.find((m: any) => m.name === 'App')!
      .attributes.find((a: any) => a.kind === 'labelField')!.parts as { via: string | null, field: string }[]
    const ids: string[] = []
    for (const name of ['Alpha', 'Beta']) {
      const project = await sys.project.create({ data: { workspaceId: ws.id, name, slug: name.toLowerCase() } })
      const env     = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'Production', slug: 'production' } })
      const app     = await sys.app.create({ data: { workspaceId: ws.id, environmentId: env.id, name: 'worker', slug: `worker-${name.toLowerCase()}` } })
      expect(app.projectId).toBe(project.id)
      ids.push(app.id)
    }
    const include = Object.fromEntries(parts.filter(p => p.via).map(p => [p.via, true]))
    const rows    = await sys.app.findMany({ where: { id: { in: ids } }, include })
    const labels  = rows.map((r: any) => parts.map(p => p.via ? r[p.via]?.[p.field] : r[p.field]).filter((v: any) => v != null).join(' · '))
    expect(new Set(labels).size).toBe(2)
    db.$close()
  })
})

// ─── developer manages Apps and Domains ──────────────────────────────────────
// A developer creates and updates an App, so a delete gated one rung higher left
// them an App they could make and not remove, and a Domain they could not point
// at it at all (FJS-4024, FJS-D1971).

describe('developer manages Apps and Domains in its own workspace', () => {
  function as(db: any, ws: any, memberRole: string) {
    return db.$setAuth({ id: `u-${memberRole}`, workspaceId: ws.id, memberRole })
  }

  async function anApp(sys: any, ws: any) {
    const uniq = () => Math.random().toString(36).slice(2, 8)
    const proj = await sys.project.create({ data: { workspaceId: ws.id, name: 'P', slug: `p-${uniq()}` } })
    const env  = await sys.environment.create({
      data: { projectId: proj.id, workspaceId: ws.id, name: 'Prod', slug: 'prod', tier: 'production' },
    })
    return sys.app.create({
      data: { environmentId: env.id, workspaceId: ws.id, name: 'web', slug: `web-${uniq()}`, kind: 'container' },
    })
  }

  test('a developer deletes an App', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const app = await anApp(sys, ws)

    await as(db, ws, 'developer').app.delete({ where: { id: app.id } })
    expect(await sys.app.findFirst({ where: { id: app.id } })).toBeNull()

    db.$close()
  })

  test('a developer creates, updates and deletes a Domain; a billing member does not', async () => {
    const db  = await client()
    const sys = db.asSystem() as any
    const ws  = await seedWorkspace(sys)
    const app = await anApp(sys, ws)
    const dev = as(db, ws, 'developer')

    const d = await dev.domain.create({ data: { workspaceId: ws.id, appId: app.id, hostname: 'dev.example.test' } })
    expect((await dev.domain.update({ where: { id: d.id }, data: { isProxied: true, version: d.version } })).isProxied).toBe(true)
    await dev.domain.delete({ where: { id: d.id } })
    expect(await sys.domain.findFirst({ where: { id: d.id } })).toBeNull()

    await expect(as(db, ws, 'billing').domain.create({
      data: { workspaceId: ws.id, appId: app.id, hostname: 'billing.example.test' },
    })).rejects.toThrow()

    db.$close()
  })
})
