// test/seed-login.test.ts
//
// `seedLogin` over real schemas an app has edited, and the command itself for
// the one fact only a process can show: which files a refused run leaves.

import { describe, test, expect } from 'bun:test'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { autoMigrate, createClient } from '@frontierjs/litestone'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { authSchemaFragments } from '../schema.ts'
import { productionRefusal, seedLogin } from '../seed-login.ts'
import { auditDatabase } from './audit-trail-model.ts'
import { TEST_KEY } from './harness.ts'

const LOGIN = { email: 'ada@x.com', password: 'pw-seed-1', name: 'Ada', role: 'admin' }

async function clientOf(edit: (schema: string) => string, now?: () => Date) {
  const dir    = tempDir('fjs-auth-')
  const schema = `database main { path "${join(dir, 'app.db')}" }\n${auditDatabase(dir)}` + edit(authSchemaFragments('main'))
  const db: any = await createClient({ schema, encryptionKey: TEST_KEY, ...(now ? { now } : {}) } as any)
  autoMigrate(db)
  return db
}

const inUser = (from: RegExp, to: string) => (s: string) => {
  const out = s.replace(from, to)
  if (out === s) throw new Error(`the shipped schema has no ${from}`)
  return out
}

describe('seedLogin over a schema an app edited', () => {
  test('a role that is an enum is set, and one the enum does not list is left alone', async () => {
    const db = await clientOf(s => 'enum Role { user admin }\n' + inUser(/^(\s+role\s+)String(\?)?[^\n]*/m, '$1Role @default(user)')(s))
    const out = await seedLogin(db, LOGIN)
    expect((await db.asSystem().user.findUnique({ where: { id: out.id } })).role).toBe('admin')
    const other = await seedLogin(db, { ...LOGIN, email: 'b@x.com', role: 'nobody' })
    expect((await db.asSystem().user.findUnique({ where: { id: other.id } })).role).toBe('user')
    db.$close()
  })

  test('a required name is written with the row', async () => {
    const db  = await clientOf(inUser(/^(\s+name\s+)String\?/m, '$1String'))
    const out = await seedLogin(db, LOGIN)
    expect((await db.asSystem().user.findUnique({ where: { id: out.id } })).name).toBe('Ada')
    db.$close()
  })

  test('a person model of another name is found by @@auth', async () => {
    const db  = await clientOf(s => s.replace(/^model User \{/m, 'model Account {'))
    const out = await seedLogin(db, LOGIN)
    expect((await db.asSystem().account.findUnique({ where: { id: out.id } })).email).toBe('ada@x.com')
    db.$close()
  })

  test('a second run writes nothing', async () => {
    let at = Date.parse('2030-01-01T00:00:00Z')
    const db  = await clientOf(s => s, () => new Date(at))
    const out = await seedLogin(db, LOGIN)
    const row = () => db.asSystem().user.findUnique({ where: { id: out.id } })
    const before = await row()
    at += 60_000
    expect((await seedLogin(db, LOGIN)).done).toEqual([])
    expect(await row()).toEqual(before)
    db.$close()
  })
})

describe('the production refusal', () => {
  test('reads the default address in any case', () => {
    const env = { NODE_ENV: 'production' }
    expect(productionRefusal({ email: 'Dev@Knight.works', password: 'long-enough-1' }, env)).toContain('Refused')
    expect(productionRefusal({ email: 'ada@x.com', password: 'long-enough-1' }, env)).toBeNull()
  })

  test('on a production database path creates no file', async () => {
    const dir = tempDir('fjs-auth-')
    mkdirSync(join(dir, 'db'))
    writeFileSync(join(dir, 'db/schema.lite'), 'database main { path "./production.db" }\n' + authSchemaFragments('main'))
    const run = Bun.spawn(['bun', join(import.meta.dir, '../seed-login.ts')], {
      cwd: dir, stdin: new Blob([JSON.stringify({ email: 'dev@knight.works', password: 'test1234' })]), stdout: 'pipe', stderr: 'pipe',
      env: { ...process.env, NODE_ENV: 'development', DATABASE_URL: '', ENCRYPTION_KEY: TEST_KEY },
    })
    expect(await run.exited).toBe(1)
    expect(await new Response(run.stderr).text()).toContain('production.db')
    expect(readdirSync(join(dir, 'db'))).toEqual(['schema.lite'])
    expect(readdirSync(dir)).toEqual(['db'])
  })
})
