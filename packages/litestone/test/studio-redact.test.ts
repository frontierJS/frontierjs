// A --redact Studio (FJS-D1831) over a sealed schema with no key (FJS-D1832),
// served on a unix socket (FJS-D1830): what Basecamp's relay will reach. One
// sentinel per protected kind is seeded with the key, Studio starts without
// it, and every route Studio's router names is asked for — read off studio.js
// rather than listed here, so a route added later is walked without anybody
// remembering to add it.
//
// Spawns the real CLI, since the endpoints live inside cmdStudio's closure.
//
// Run with:  bun test test/studio-redact.test.ts

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync } from 'fs'
import { Database } from 'bun:sqlite'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { createClient } from '../src/core/client.js'
import { REDACT_ROUTES } from '../src/tools/studio.js'
import { trailMarksOf } from '../src/core/trail-entries.js'
import { buildFieldPolicyMap } from '../src/core/schema-maps.js'

const CLI = resolve(import.meta.dir, '..', 'src', 'tools', 'cli.js')
const STUDIO_SRC = readFileSync(resolve(import.meta.dir, '..', 'src', 'tools', 'studio.js'), 'utf8')
const KEY = 'a'.repeat(64)

const SCHEMA = `
model Owner {
  id     Int     @id
  name   String
  note   String? @guarded
  vaults Vault[]
}

model Vault {
  id       Int     @id
  name     String
  secretF  String? @secret
  encF     String? @encrypted
  guardedF String? @guarded
  hashedF  String? @hashed
  emailF   String? @personal(contact)
  sealedF  String? @opaque
  redactF  String? @redacted
  ownerId  Int?
  owner    Owner?  @relation(fields: [ownerId], references: [id])
}
`

const SENTINELS = {
  secretF:  'SENTINEL-secret-7f3a',
  encF:     'SENTINEL-encrypted-7f3a',
  guardedF: 'SENTINEL-guarded-7f3a',
  hashedF:  'SENTINEL-hashed-7f3a',
  emailF:   'SENTINEL-personal-7f3a',
  sealedF:  'SENTINEL-opaque-7f3a',
  redactF:  'SENTINEL-redacted-7f3a',
}
// The masker's own list of protected kinds, probed key by key, and the masker's
// columns on Vault, both captured with the key in hand in beforeAll.
let MARKING_KINDS: string[]
let SEEDED_KINDS: Set<string>
let MASKED: string[]
let FIELD_ATTRS: Record<string, string[]>
const PARENT_SENTINEL = 'SENTINEL-parent-guarded-7f3a'
const ALL = [...Object.values(SENTINELS), PARENT_SENTINEL]

// Every path the router compares against, as written in studio.js.
const ROUTES = [...new Set([...STUDIO_SRC.matchAll(/path(?: === |\.startsWith\()'(\/api\/[^']*)'/g)].map(m => m[1]))]

let dir: string
let sock: string
let proc: ReturnType<typeof Bun.spawn>
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'ENCRYPTION_KEY'))

async function cli(args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', CLI, ...args], { cwd: dir, stdout: 'pipe', stderr: 'pipe', env: { ...env, ...extra } })
  const code = await p.exited
  return { code, out: await new Response(p.stdout).text() + await new Response(p.stderr).text() }
}

const ask = (method: string, path: string, body?: unknown) =>
  fetch(`http://localhost${path}`, {
    unix: sock, method,
    ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) } : {}),
  } as any)

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'studio-redact-'))
  writeFileSync(join(dir, 'schema.lite'), SCHEMA)
  writeFileSync(join(dir, 'litestone.config.js'),
    `export default { schema: './schema.lite', migrations: './migrations', db: './test.db' }\n`)
  mkdirSync(join(dir, 'migrations'))
  await cli(['migrate', 'create', 'init'], { ENCRYPTION_KEY: KEY })
  await cli(['migrate', 'apply'], { ENCRYPTION_KEY: KEY })

  const db = await createClient({ path: join(dir, 'schema.lite'), db: join(dir, 'test.db'), encryptionKey: KEY })
  const sys = db.asSystem()
  await sys.owner.create({ data: { id: 1, name: 'o', note: PARENT_SENTINEL } })
  await sys.vault.create({ data: { id: 1, name: 'v', ownerId: 1, ...SENTINELS } })
  const policy = buildFieldPolicyMap(db.$schema).Vault
  const policyKeys = new Set(Object.values(policy).flatMap(p => Object.keys(p as object)))
  MARKING_KINDS = [...policyKeys].filter(k => trailMarksOf({ f: { [k]: true } }).size)
  SEEDED_KINDS = new Set(Object.keys(SENTINELS).flatMap(f =>
    Object.keys(policy[f] ?? {}).filter(k => policy[f][k] && trailMarksOf({ f: { [k]: true } }).size)))
  MASKED = Object.keys(db.$trailMarks('vault'))
  FIELD_ATTRS = Object.fromEntries(db.$schema.models.find((m: any) => m.name === 'Vault').fields
    .map((f: any) => [f.name, f.attributes.map((a: any) => a.kind)]))
  db.$close()

  sock = join(dir, 'studio.sock')
  proc = Bun.spawn(['bun', CLI, 'studio', '--socket', sock, '--redact', '--no-open'], { cwd: dir, stdout: 'pipe', stderr: 'pipe', env })
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline && !existsSync(sock)) await Bun.sleep(50)
}, 30_000)

afterAll(async () => {
  try { proc.kill('SIGTERM') } catch {}
  try { await proc.exited } catch {}
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
})

describe('createClient withoutKey (FJS-D1832)', () => {
  test('a sealed schema opens keyless, sealed columns read [redacted], and a write to one is refused', async () => {
    const db = await createClient({ path: join(dir, 'schema.lite'), db: join(dir, 'test.db'), withoutKey: true })
    const row = await db.asSystem().vault.findFirst({ where: { id: 1 } })
    expect(row.secretF).toBe('[redacted]')
    expect(row.encF).toBe('[redacted]')
    await expect(db.asSystem().vault.update({ where: { id: 1 }, data: { encF: 'x' } })).rejects.toThrow(/withoutKey/)
    await expect(db.asSystem().vault.update({ where: { id: 1 }, data: { hashedF: 'x' } })).rejects.toThrow(/withoutKey/)
    db.$close()
  })

  test('withoutKey beside a key is refused', async () => {
    await expect(createClient({ path: join(dir, 'schema.lite'), db: join(dir, 'test.db'), withoutKey: true, encryptionKey: KEY }))
      .rejects.toThrow(/withoutKey/)
  })
})

describe('studio --socket --redact (FJS-D1830, FJS-D1831)', () => {
  test('the route table read off studio.js is not empty, and names every allowlisted route', () => {
    expect(ROUTES.length).toBeGreaterThan(30)
    for (const r of REDACT_ROUTES) expect(ROUTES).toContain(r)
  })

  test('no route answers a sentinel in the clear, and every route outside the allowlist is refused by name', async () => {
    const body = { table: 'Vault', id: 1, format: 'json', sql: 'SELECT * FROM vaults', code: 'db' }
    for (const route of ROUTES) {
      for (const method of ['GET', 'POST']) {
        const res  = await ask(method, route, body)
        const text = await res.text()
        for (const s of ALL) expect({ route, method, leaked: text.includes(s) ? s : null }).toEqual({ route, method, leaked: null })
        if (!REDACT_ROUTES.includes(route)) {
          expect({ route, method, status: res.status }).toEqual({ route, method, status: 403 })
          expect(text).toContain(route)
        }
      }
    }
  }, 60_000)

  test('browse, row detail and both dumps answer the audit trail\'s masks', async () => {
    const table = await (await ask('POST', '/api/table', { table: 'Vault' })).json()
    const row = table.items[0]
    expect(row.secretF).toBe('[redacted]')
    expect(row.encF).toBe('[redacted]')
    expect(row.guardedF).toBe('[redacted]')
    expect(row.emailF).toBe('[personal]')
    expect(row.sealedF).toMatch(/^\[opaque:[A-Za-z0-9_-]+\]$/)
    expect(row.hashedF).toBeUndefined()

    const detail = await (await ask('POST', '/api/row/detail', { table: 'Vault', id: 1 })).json()
    expect(detail.row.emailF).toBe('[personal]')
    expect(detail.parents[0].row.note).toBe('[redacted]')

    const csv = await (await ask('POST', '/api/table-dump', { table: 'Vault', format: 'csv' })).text()
    expect(csv).toContain('[personal]')
    for (const s of ALL) expect(csv).not.toContain(s)
  })

  test('/api/query is refused', async () => {
    const res = await ask('POST', '/api/query', { sql: 'SELECT * FROM vaults' })
    expect(res.status).toBe(403)
  })

  test('the page and its stylesheet are served, with relative paths', async () => {
    const page = await (await ask('GET', '/')).text()
    expect(page).toContain(`const API = 'api'`)
    expect(page).toContain('href="studio.css"')
    expect((await ask('GET', '/studio.css')).status).toBe(200)
  })

  test('--socket beside --port is refused', async () => {
    const { code, out } = await cli(['studio', '--socket', join(dir, 'other.sock'), '--port=0', '--no-open'])
    expect(code).toBe(1)
    expect(out).toContain('--socket')
  })
})

describe('studio --redact search and sort (owner ruling 2026-12-09)', () => {
  test('every kind the masker marks has a seeded sentinel, and the masker names every sentinel column', () => {
    for (const k of MARKING_KINDS) expect({ kind: k, seeded: SEEDED_KINDS.has(k) }).toEqual({ kind: k, seeded: true })
    expect([...MASKED].sort()).toEqual(Object.keys(SENTINELS).sort())
  })

  test('a search for a protected value selects no row, on browse and on the dump', async () => {
    for (const col of MASKED) {
      const needle = (SENTINELS as Record<string, string>)[col].slice(0, -5)
      const res = await (await ask('POST', '/api/table', { table: 'Vault', search: needle })).json()
      expect({ col, items: res.items.length, total: res.total }).toEqual({ col, items: 0, total: 0 })
      const dump = await (await ask('POST', '/api/table-dump', { table: 'Vault', format: 'json', search: needle })).text()
      expect({ col, dump: JSON.parse(dump).length }).toEqual({ col, dump: 0 })
    }
  })

  test('a sort on a protected column is refused by name, with its attribute', async () => {
    for (const col of MASKED) {
      const res  = await ask('POST', '/api/table', { table: 'Vault', orderBy: { col, dir: 'asc' } })
      const text = await res.text()
      expect({ col, status: res.status }).toEqual({ col, status: 403 })
      const attr = text.match(new RegExp(`${col} is @(\\w+)`))?.[1]
      expect({ col, attr: FIELD_ATTRS[col].includes(attr!) ? attr : text }).toEqual({ col, attr })
      for (const s of ALL) expect(text).not.toContain(s)
    }
  })

  test('a search and a sort over an ordinary column still work', async () => {
    const found = await (await ask('POST', '/api/table', { table: 'Vault', search: 'v' })).json()
    expect(found.items.map((r: any) => r.id)).toEqual([1])
    const miss = await (await ask('POST', '/api/table', { table: 'Vault', search: 'nothing-here' })).json()
    expect(miss.items).toEqual([])
    const sorted = await ask('POST', '/api/table', { table: 'Vault', orderBy: { col: 'name', dir: 'desc' } })
    expect(sorted.status).toBe(200)
    expect((await sorted.json()).items.map((r: any) => r.id)).toEqual([1])
    const dump = JSON.parse(await (await ask('POST', '/api/table-dump', { table: 'Vault', format: 'json', search: 'v' })).text())
    expect(dump.map((r: any) => r.id)).toEqual([1])
  })
})

// A copy staged by something else, the way Basecamp's Outpost stages a replica
// (FJS-D2513): each declared database is <dir>/<its file name>, and nothing the
// live app keeps is opened.
describe('studio --copy (FJS-D2513)', () => {
  const run = async (cwd: string, args: string[]) => {
    const p = Bun.spawn(['bun', CLI, ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env })
    const code = await p.exited
    return { code, out: await new Response(p.stdout).text() + await new Response(p.stderr).text() }
  }
  const serve = async (cwd: string, socket: string, args: string[]) => {
    const p = Bun.spawn(['bun', CLI, 'studio', '--socket', socket, '--no-open', ...args], { cwd, stdout: 'pipe', stderr: 'pipe', env })
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline && !existsSync(socket) && p.exitCode === null) await Bun.sleep(50)
    return p
  }
  const askAt = (socket: string, path: string, body: unknown) =>
    fetch(`http://localhost${path}`, { unix: socket, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } as any)

  test('--copy --socket --redact with no key serves the copy, sentinels masked, and never the live file', async () => {
    const copy = join(dir, 'copy')
    mkdirSync(copy, { recursive: true })
    copyFileSync(join(dir, 'test.db'), join(copy, 'test.db'))
    const staged = new Database(join(copy, 'test.db'))
    staged.run(`INSERT INTO vault (id, name) VALUES (2, 'only-in-the-copy')`)
    staged.close()

    const socket = join(dir, 'copy.sock')
    const p = await serve(dir, socket, [`--copy=${copy}`, '--redact'])
    try {
      const table = await (await askAt(socket, '/api/table', { table: 'Vault' })).json()
      expect(table.items.map((r: any) => r.id).sort()).toEqual([1, 2])
      const row = table.items.find((r: any) => r.id === 1)
      expect(row.encF).toBe('[redacted]')
      expect(row.emailF).toBe('[personal]')
      const text = JSON.stringify(table)
      for (const s of ALL) expect(text).not.toContain(s)
    } finally { p.kill('SIGTERM'); await p.exited }

    const live = new Database(join(dir, 'test.db'), { readonly: true })
    expect(live.query('SELECT count(*) AS n FROM vault').get()).toEqual({ n: 1 })
    live.close()
  }, 30_000)

  // Outpost blanks the variable on the container's argv so an image's ENV
  // cannot hand Studio a key; a blank read as a key would open the sealed columns.
  test('an empty ENCRYPTION_KEY opens keyless and masks exactly as an absent one', async () => {
    const copy = join(dir, 'copy-blank')
    mkdirSync(copy, { recursive: true })
    copyFileSync(join(dir, 'test.db'), join(copy, 'test.db'))
    const read = async (extra: Record<string, string>, name: string) => {
      const socket = join(dir, name)
      const p = Bun.spawn(['bun', CLI, 'studio', '--socket', socket, '--no-open', `--copy=${copy}`, '--redact'],
        { cwd: dir, stdout: 'pipe', stderr: 'pipe', env: { ...env, ...extra } })
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && !existsSync(socket) && p.exitCode === null) await Bun.sleep(50)
      try {
        expect(existsSync(socket)).toBe(true)
        return await (await askAt(socket, '/api/table', { table: 'Vault' })).json()
      } finally { p.kill('SIGTERM'); await p.exited }
    }
    const absent = await read({}, 'absent.sock')
    const blank  = await read({ ENCRYPTION_KEY: '' }, 'blank.sock')
    expect(blank).toEqual(absent)
    const row = blank.items.find((r: any) => r.id === 1)
    expect(row.encF).toBe('[redacted]')
    expect(row.secretF).toBe('[redacted]')
    for (const s of ALL) expect(JSON.stringify(blank)).not.toContain(s)
  }, 40_000)

  describe('a schema that declares two databases', () => {
    let app: string
    let stage: string
    beforeAll(async () => {
      app = mkdtempSync(join(tmpdir(), 'studio-copy-'))
      writeFileSync(join(app, 'schema.lite'), `database main { path "./main.db" }
database extra { path "./extra.db" }
model Widget { id Int @id  name String }
model Note   { id Int @id  body String  @@db(extra) }
`)
      writeFileSync(join(app, 'litestone.config.js'), `export default { schema: './schema.lite', migrations: './migrations' }\n`)
      expect((await run(app, ['db', 'push'])).code).toBe(0)
      stage = join(app, 'stage')
      mkdirSync(stage)
      copyFileSync(join(app, 'main.db'), join(stage, 'main.db'))
      copyFileSync(join(app, 'extra.db'), join(stage, 'extra.db'))
      const m = new Database(join(stage, 'main.db')); m.run(`INSERT INTO widget VALUES (1, 'staged-widget')`); m.close()
      const e = new Database(join(stage, 'extra.db')); e.run(`INSERT INTO note VALUES (1, 'staged-note')`); e.close()
    }, 30_000)
    afterAll(() => { try { rmSync(app, { recursive: true, force: true }) } catch {} })

    test('both databases open from the staged directory and serve', async () => {
      const socket = join(app, 's.sock')
      const p = await serve(app, socket, [`--copy=${stage}`])
      try {
        const widgets = await (await askAt(socket, '/api/table', { table: 'Widget' })).json()
        const notes   = await (await askAt(socket, '/api/table', { table: 'Note' })).json()
        expect(widgets.items.map((r: any) => r.name)).toEqual(['staged-widget'])
        expect(notes.items.map((r: any) => r.body)).toEqual(['staged-note'])
      } finally { p.kill('SIGTERM'); await p.exited }
    }, 30_000)

    test('a database missing from the copy is refused by name', async () => {
      const partial = join(app, 'partial')
      mkdirSync(partial)
      copyFileSync(join(stage, 'main.db'), join(partial, 'main.db'))
      const { code, out } = await run(app, ['studio', `--copy=${partial}`, '--socket', join(app, 'p.sock'), '--no-open'])
      expect(code).toBe(1)
      expect(out).toContain('Not restored')
      expect(out).toContain('extra.db')
      expect(out).not.toContain('main.db')
      expect(existsSync(join(partial, 'extra.db'))).toBe(false)
    }, 30_000)

    test('--copy beside --db is refused', async () => {
      const { code, out } = await run(app, ['studio', `--copy=${stage}`, '--db=extra', '--socket', join(app, 'd.sock'), '--no-open'])
      expect(code).toBe(1)
      expect(out).toContain('--db')
      expect(out).toContain('--copy')
    }, 30_000)
  })
})
