// test/secret-hashed.test.ts
//
// `@secret @hashed` — the credential a SERVER verifies (FJS-1249, FJS-D478).
// A device token is looked up by the value the device presents and never read
// back, so it wants the digest of `@hashed` and the lock and the audit trail of
// `@secret`. The refusal between the two protected a reversibility the author
// was choosing to give up.

import { describe, test, expect } from 'bun:test'
import { mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Database } from 'bun:sqlite'
import { parse, createClient } from '../src/index.js'
import { generateDDL } from '../src/core/ddl.js'
import { splitStatements } from '../src/core/migrate.js'

const KEY = 'a'.repeat(64)

const SCHEMA = `
  database main  { path env("MAIN_DB", "./main.db") }
  database audit { path "./audit/" driver trail }

  model Device {
    id    Int    @id @default(autoincrement())
    name  String
    token String @secret @hashed
    @@db(main)
  }
`

const flush = () => new Promise<void>(res => setTimeout(res, 20))

async function open(onLog?: (e: any) => void) {
  const r = parse(SCHEMA)
  if (!r.valid) throw new Error(r.errors.join('\n'))
  const dir = join(tmpdir(), `ls-secret-hashed-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(join(dir, 'audit'), { recursive: true })
  const mainPath = join(dir, 'main.db')
  const raw = new Database(mainPath)
  for (const s of splitStatements(generateDDL(r.schema)))
    if (!s.startsWith('PRAGMA')) raw.run(s)
  raw.close()
  return createClient({
    parsed: r,
    databases: { main: { path: mainPath }, audit: { path: join(dir, 'audit') } },
    encryptionKey: KEY,
    onLog,
  })
}

describe('@secret @hashed', () => {
  test('is a valid declaration, and is one-way: no @encrypted half', () => {
    const r = parse(SCHEMA)
    expect(r.errors).toEqual([])
    const kinds = r.schema.models[0].fields.find((f: any) => f.name === 'token').attributes.map((a: any) => a.kind)
    expect(kinds).toContain('hashed')
    expect(kinds).toContain('guarded')
    expect(kinds).not.toContain('encrypted')
  })

  test('a typed @guarded beside the pair is still refused', () => {
    const r = parse(`model D { id Int @id\n  t String @secret @hashed @guarded }`)
    expect(r.valid).toBe(false)
    expect(r.errors.join(' ')).toMatch(/@secret already implies @guarded/)
  })

  test('@encrypted or @allow beside the pair is still refused', () => {
    for (const [decl, re] of [
      ['t String @secret @hashed @encrypted', /conflicts with @encrypted/],
      [`t String @secret @hashed @allow(read, true)`, /conflicts with @allow/],
      ['t String @secret(deterministic: true) @hashed', /deterministic/],
    ] as [string, RegExp][]) {
      const r = parse(`model D { id Int @id\n  ${decl} }`)
      expect(r.valid).toBe(false)
      expect(r.errors.join(' ')).toMatch(re)
    }
  })

  test('matchable in a where, never readable, and the lock is on', async () => {
    const db = await open()
    const sys = db.asSystem()
    await sys.device.create({ data: { name: 'wall', token: 'tok-1' } })
    await sys.device.create({ data: { name: 'door', token: 'tok-2' } })

    const hit = await sys.device.findFirst({ where: { token: 'tok-1' } })
    expect(hit.name).toBe('wall')
    expect(await sys.device.findFirst({ where: { token: 'nope' } })).toBeNull()
    expect('token' in hit).toBe(false)
    await expect(sys.device.findMany({ select: { token: true } })).rejects.toThrow()

    // @guarded: a caller who is not the system cannot issue one
    await expect(db.device.create({ data: { name: 'x', token: 'tok-3' } })).rejects.toThrow()
    db.$close()
  })

  test('the audit trail records that it was written, never the value', async () => {
    const calls: any[] = []
    const db = await open(e => { calls.push(e) })
    const row = await db.asSystem().device.create({ data: { name: 'wall', token: 'PLAINTEXT-TOKEN' } })
    await flush()
    expect(JSON.stringify(calls)).not.toContain('PLAINTEXT-TOKEN')
    const entry = calls.find(e => e.field === 'token')
    expect(entry).toBeDefined()
    expect(entry.recordId).toBe(String(row.id))
    db.$close()
  })

  test('$rotateKey refuses it unless orphaned by name — a digest cannot be re-keyed', async () => {
    const db = await open()
    await db.asSystem().device.create({ data: { name: 'wall', token: 'tok-1' } })
    await expect(db.asSystem().$rotateKey('b'.repeat(64))).rejects.toThrow(/Device\.token/)
    db.$close()
  })
})

// FJS-3067 — a column nobody can read still has a "who may replace it", and
// that is the field @allow(write) question. The read half stays refused.
describe('@hashed beside @allow(write)', () => {
  const SCHEMA = `
    claim isGrantee

    model Vault {
      id                 Int     @id
      name               String
      masterPasswordHash String? @hashed @allow(write, auth().isGrantee)
      @@allow(read, true)
      @@allow(update, auth().id > 0)
    }
  `
  const open = async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA, encryptionKey: KEY })
    await db.asSystem().vault.create({ data: { id: 1, name: 'v', masterPasswordHash: 'old' } })
    return db
  }
  const matches = async (db: any, hash: string) =>
    (await db.asSystem().vault.findMany({ where: { masterPasswordHash: hash } })).length

  test('a write predicate composes, and the read half is still refused', () => {
    expect(parse(SCHEMA).valid).toBe(true)
    const r = parse(`model D { id Int @id\n  t String @hashed @allow(read, true) }`)
    expect(r.valid).toBe(false)
    expect(r.errors.join(' ')).toMatch(/conflicts with @allow\(read/)
    const both = parse(`model D { id Int @id\n  t String @hashed @allow(all, true) }`)
    expect(both.valid).toBe(false)
  })

  test('the grantee replaces the digest and a bystander with the model update right does not', async () => {
    const db = await open()
    await db.$setAuth({ id: 2, isGrantee: false }).vault.update({ where: { id: 1 }, data: { name: 'w', masterPasswordHash: 'x' } })
    expect(await matches(db, 'x')).toBe(0)
    expect(await matches(db, 'old')).toBe(1)

    await db.$setAuth({ id: 3, isGrantee: true }).vault.update({ where: { id: 1 }, data: { masterPasswordHash: 'new' } })
    expect(await matches(db, 'new')).toBe(1)
    expect(await matches(db, 'old')).toBe(0)
    // The grantee's write is a write to ONE column.
    expect((await db.asSystem().vault.findUnique({ where: { id: 1 } })).name).toBe('w')
    db.$close()
  })
})

// ─── the client schema says which strings are secret ─────────────────────────
//
// An @encrypted string reached a form as a plain text box, offering the value
// to whoever stands behind the person typing it (FJS-2259). OpenAPI's
// `format: 'password'` is the mark (FJS-D1334); a format already set wins,
// because `email` is graded at the boundary and `password` would drop it.
describe("format: 'password'", () => {
  test('marks @encrypted, @secret and @hashed strings, and @hashed keeps writeOnly', async () => {
    const { generateJsonSchema } = await import('../src/jsonschema.js') as any
    const { schema } = parse(`
model Vault {
  id      Int     @id
  apiKey  String  @encrypted
  pin     String? @hashed
  token   String  @secret
  contact String  @email @encrypted
  label   String
}`)
    const client = generateJsonSchema(schema).$defs.Vault.properties
    expect(client.apiKey.format).toBe('password')
    expect(client.pin.anyOf[0]).toMatchObject({ type: 'string', format: 'password' })
    expect(client.pin.writeOnly).toBe(true)
    expect(client.contact.format).toBe('email')
    expect(client.label.format).toBeUndefined()
    expect(client.token).toBeUndefined()
    const system = generateJsonSchema(schema, { audience: 'system' }).$defs.Vault.properties
    expect(system.token.format).toBe('password')
  })
})

// FJS-4007 — "is it set" on a column nobody can read is a @derived Boolean:
// the expression runs in SQL, so the digest never reaches the row.
describe('@hashed beside a @derived is-set Boolean', () => {
  const SCHEMA = `
    model Share {
      id           Int      @id
      token        String?  @secret @hashed
      passwordHash String?  @hashed
      hasPassword  Boolean  @derived(passwordHash != null)
      hasToken     Boolean  @derived(token != null)
      @@allow(read, true)
    }
  `
  test('a reader who is not the system sees the bit, filters on it, and never the digest', async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA, encryptionKey: KEY })
    await db.asSystem().share.create({ data: { id: 1, passwordHash: 'pw', token: 't' } })
    await db.asSystem().share.create({ data: { id: 2 } })
    const rows = await db.share.findMany({ orderBy: { id: 'asc' } })
    expect(rows).toEqual([
      { id: 1, hasPassword: true, hasToken: true },
      { id: 2, hasPassword: false, hasToken: false },
    ])
    expect((await db.share.findMany({ where: { hasPassword: true } })).map((r: any) => r.id)).toEqual([1])
    expect((await db.share.findMany({ where: { hasPassword: false } })).map((r: any) => r.id)).toEqual([2])
    db.$close()
  })
})

// FJS-4767 — a digest is an HMAC, so it needs the key as much as a ciphertext
// does. Opened without one, the write kept the value in plaintext and the read
// still left the column out, so nothing showed it.
describe('a schema whose only protected field is @hashed', () => {
  const SCHEMA = `model Door { id Int @id  pin String @hashed }`

  test('does not open without an encryption key, and names the field', async () => {
    await expect(createClient({ db: ':memory:', schema: SCHEMA })).rejects.toThrow(/@hashed.*no encryption key[\s\S]*Door\.pin/)
  })

  test('withoutKey opens it and refuses the write', async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA, withoutKey: true })
    await expect(db.asSystem().door.create({ data: { id: 1, pin: 'SENTINEL-1234' } })).rejects.toThrow(/withoutKey/)
    db.$close()
  })
})
