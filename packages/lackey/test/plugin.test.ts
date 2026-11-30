// The plugin against a real Litestone client and a real Junction app.
//
// Nothing Lackey does runs without its five tables, so a missing one has to
// refuse the boot by name: found at the first message, it is a person's turn
// that fails, long after the process that could have said so.

import { describe, expect, spyOn, test } from 'bun:test'
import { createClient, createTenantRegistry, parse, generateDDLForDatabase } from '@frontierjs/litestone'
import { splitStatements } from '@frontierjs/litestone/migrate'
import { createTestApp } from '@frontierjs/junction'
import { mcp } from '@frontierjs/mcp'
import { Database } from 'bun:sqlite'
// Relative, not '@frontierjs/litestone/testing': bun resolves workspace:* to a
// COPY under node_modules/.bun, so the package spec tests a stale reaper.
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { lackey, MODELS, stateOf } from '../src/index.ts'

const FRAGMENT = readFileSync(join(import.meta.dir, '../db/lackey.lite'), 'utf8')

const HOST_USER = `
model User {
  id    String @id @default(uuid())
  email String @unique
  @@auth
  @@gate(4)
}
`

// LackeyUsage relates to nothing, so cutting it out leaves a schema that parses.
const withoutUsage = () => FRAGMENT.replace(/^\/\/ ─── LackeyUsage[\s\S]*?\n}\n/m, '')

async function clientFor(models: string) {
  const dir    = tempDir('fjs-lackey-')
  const dbPath = join(dir, 'l.db')
  const parsed = parse(`database main { path "${dbPath}" }\n${HOST_USER}${models}`)
  if (!parsed.valid) throw new Error(`schema failed to parse: ${parsed.errors.join(', ')}`)
  const raw = new Database(dbPath)
  for (const stmt of splitStatements(generateDDLForDatabase(parsed.schema, 'main'))) {
    if (!stmt.startsWith('PRAGMA')) raw.run(stmt)
  }
  raw.close()
  return createClient({ parsed })
}

async function start(db: unknown, { withMcp = true } = {}) {
  const app: any = await createTestApp()
  if (withMcp) app.configure(mcp({ name: 'lackey-test' }))
  app.configure(lackey({ db }))
  await app._startForTest()
  return app
}

describe('lackey()', () => {
  test('boots with all five models installed', async () => {
    const db  = await clientFor(FRAGMENT)
    const app = await start(db)
    expect(stateOf(app).db).toBe(db)
  })

  test('refuses the boot naming the one model that is missing, and the command', async () => {
    const db = await clientFor(withoutUsage())
    const err = await start(db).then(() => null, (e: Error) => e)
    expect(err?.message).toContain('LackeyUsage')
    expect(err?.message).toContain('fli lackey:install')
    for (const present of MODELS.filter(m => m !== 'LackeyUsage'))
      expect(err!.message).not.toContain(present)
  })

  test('refuses the boot naming all five on an app that never installed them', async () => {
    const db = await clientFor('')
    const err = await start(db).then(() => null, (e: Error) => e)
    for (const model of MODELS) expect(err?.message).toContain(model)
  })

  // A turn's tool calls name no tenant, so one tenant's thread could read
  // another's file (FJS-D2446). The client is a real tenant's, as the app holds it.
  test('refuses the boot of an app under strategy database, by name, before the model check', async () => {
    const dir = tempDir('fjs-lackey-tenants-')
    const SCHEMA = `tenancy {\n  strategy database\n  dir "${join(dir, 'tenants')}"\n}\nmodel Note { id Int @id  body String }`
    const registry: any = await createTenantRegistry({ schema: SCHEMA, dir: join(dir, 'tenants'), registry: join(dir, 'r.db') })
    await registry.create('acme')
    const err = await start(await registry.get('acme')).then(() => null, (e: Error) => e)
    expect(err?.message).toContain('strategy database')
    expect(err?.message).not.toContain('fli lackey:install')
  })

  test('is refused without mcp, which the agent takes its tools from', async () => {
    const db = await clientFor(FRAGMENT)
    const err = await start(db, { withMcp: false }).then(() => null, (e: Error) => e)
    expect(err?.message).toContain('mcp')
  })

  test('an app with no channels boots with one warning that says why a person sees no progress', async () => {
    const db  = await clientFor(FRAGMENT)
    const app: any = await createTestApp()
    app.configure(mcp({ name: 'lackey-test' }))
    app.configure(lackey({ db }))
    const warn = spyOn(app.logger, 'warn').mockImplementation(() => undefined)
    await app._startForTest()
    const ours = warn.mock.calls.map(c => String(c[0])).filter(m => m.startsWith('lackey:'))
    expect(ours).toHaveLength(1)
    expect(ours[0]).toContain('channels')
  })
})
