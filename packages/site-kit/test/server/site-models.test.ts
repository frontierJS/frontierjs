// test/server/site-models.test.ts — the two models `db/site.lite` ships, and
// `siteModels()` over them on a real database.
//
// The app here is the plan's ELA: one database under row tenancy, with the
// tenant column on `Site` alone and the gates as they ship. Mojo's database per
// client and its lowered gates are proven in Mojo's `api/test/`.

import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLitestoneAuth, authSchemaFragments } from '@frontierjs/auth'
import { $, createApp, createService } from '@frontierjs/junction'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { auditDatabase } from '../../../auth/test/audit-trail-model.ts'
import { parse } from '../../../litestone/src/core/parser.js'
import { GatePlugin, LEVELS } from '../../../litestone/src/index.js'
import { siteModels, type Caller, type SiteDb } from '../../server/index.ts'

const root     = join(import.meta.dir, '../..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const FRAGMENT = readFileSync(join(root, 'db/site.lite'), 'utf8')
const refusal  = (p: Promise<unknown>) => p.then(() => null, (e) => e as Error & { status?: number })

describe('the shipped schema', () => {
  const parsed = parse(`database main { path "./x.db" }\n${FRAGMENT}`) as { valid: boolean, errors: string[], schema: { models: { name: string }[] } }

  test('is exported by the name `fli check` reads, packed, and parses on its own', () => {
    expect(manifest.exports['./schema.lite']).toBe('./db/site.lite')
    expect(manifest.files).toContain('db')
    expect(existsSync(join(root, manifest.exports['./schema.lite']))).toBe(true)
    expect([parsed.valid, parsed.errors]).toEqual([true, []])
  })

  test('the install command names exactly the models it declares', () => {
    const command = readFileSync(join(root, '../cli/commands/site-kit/install.md'), 'utf8')
    const listed  = [...command.match(/^const MODELS = \[([^\]]*)\]/m)![1].matchAll(/'(\w+)'/g)].map((m) => m[1])
    expect(listed.sort()).toEqual(parsed.schema.models.map((m) => m.name).sort())
  })
})

// ─── An app with two accounts in one database ────────────────────────────

const tmp = mkdtempSync(join(tmpdir(), 'site-models-'))
const KEY = randomBytes(32).toString('hex')
const getLevel = (u: unknown) => {
  const user = u as { id?: string, isAdmin?: boolean } | null
  return !user?.id ? LEVELS.STRANGER : user.isAdmin ? LEVELS.ADMINISTRATOR : LEVELS.USER
}
const people: Record<string, { id: string, isAdmin: boolean, accountId: string }> = {}

const env = await createTestEnv({
  schema: `database main { path "./main.db" }
tenancy { strategy row  column accountId  claim accountId }
${auditDatabase(tmp).replace('@@gate(8)', '@@gate(8) @@tenant(none)')}
${authSchemaFragments('main')}
${FRAGMENT.replace(/^model Site \{$/m, 'model Site {\n  accountId String')}`,
  plugins: [new GatePlugin({ getLevel })],
  encryptionKey: KEY,
  api: ({ db }: { db: any }) => {
    const app = createApp({ db, auth: createLitestoneAuth(db, { encryptionKey: KEY }) } as never)
    // `queue` reads the caller off the call it is in.
    app.services.register(createService({
      name: 'releases', methods: [{ method: 'queue', gate: LEVELS.USER }],
      async queue() {
        const { site, draft } = $.data as { site: string, draft: string | null }
        return sites.releases(site).queue({ draft, by: String(($.me as { id: string }).id) })
      },
    } as never) as never)
    return app
  },
} as never) as any
afterAll(async () => { await env.close(); rmSync(tmp, { recursive: true, force: true }) })

const db: SiteDb & { $setAuth(p: unknown): SiteDb } = env.db
const sites = siteModels({
  db: () => db,
  caller: (me: Caller) => {
    const person = people[me.id]
    return { db: db.$setAuth(person), roleOf: () => person.isAdmin ? 'publish' : null }
  },
  githubToken: 'org-token',
})

const person = async (name: string, accountId: string, isAdmin: boolean) => {
  const { id } = await env.app.auth.createUser({ email: `${name}@example.test`, password: 'a long enough password', name })
  return people[id] = { id, isAdmin, accountId }
}
const elite  = await person('elite', 'elite', true)
const office = await person('office', 'elite', false)
const rival  = await person('rival', 'rival', true)

const sys  = db.asSystem()
const make = async (accountId: string, domain: string, more = {}) =>
  await sys.site.create({ data: { accountId, domain, repository: `kobamisites/${domain}`, ...more } }) as { id: string }
const lawn  = await make('elite', 'lawn.example', { cloudflareAccountId: 'acct', cloudflareToken: 'cf-secret', workerName: 'lawn', sitePath: 'fjs' })
const other = await make('rival', 'rival.example')
const queue = (who: typeof elite, site: string, draft: string | null = null) =>
  env.as(sessionContext(who as never)).service('releases').call('queue', undefined, { site, draft }) as Promise<any>

describe('whose site it is', () => {
  test('an administrator opens and lists their own account\'s sites, from an id alone', async () => {
    expect(await sites.open(lawn.id, { id: elite.id })).toEqual({ site: { id: lawn.id, name: 'lawn.example' }, role: 'publish' })
    expect(await sites.list({ id: elite.id })).toEqual([{ id: lawn.id, name: 'lawn.example', role: 'publish' }])
  })

  test('another account\'s site is null to an administrator the app would call its publisher', async () => {
    expect(await sites.open(other.id, { id: elite.id })).toBeNull()
    expect(await sites.open(lawn.id, { id: rival.id })).toBeNull()
  })

  test('a person with no role gets null and an empty list, not a refusal naming the model', async () => {
    expect(await sites.open(lawn.id, { id: office.id })).toBeNull()
    expect(await sites.list({ id: office.id })).toEqual([])
  })

  test('the gates as they ship refuse anyone below an administrator, whatever a role says', async () => {
    expect((await refusal(db.$setAuth(office).site.findMany()))?.message).toMatch(/level 5/)
    expect((await refusal(db.$setAuth(office).deployment.findMany()))?.message).toMatch(/level 5/)
  })

  test('a token is on no read of an administrator\'s, and no write they do not name it in', async () => {
    const row = await db.$setAuth(elite).site.findFirst({ where: { id: lawn.id } }) as Record<string, unknown>
    expect(row.domain).toBe('lawn.example')
    expect(JSON.stringify(row)).not.toContain('cf-secret')
    await refusal(db.$setAuth(elite).site.update({ where: { id: lawn.id }, data: { isDomainAttached: true } }))
    expect((await sites.system(lawn.id))?.isDomainAttached).toBe(false)
  })
})

describe('the site with its credentials', () => {
  test('carries its folder, the organization\'s login and its own Cloudflare account', async () => {
    const site = await sites.system(lawn.id)
    expect(site).toMatchObject({
      id: lawn.id, name: 'lawn.example',
      source: { repo: 'https://github.com/kobamisites/lawn.example.git', branch: 'main', path: 'fjs' },
    })
    expect(await site?.cloudflare()).toEqual({ accountId: 'acct', workerName: 'lawn', token: 'cf-secret' })
    expect(site?.credential?.FRONTIER_GIT_TOKEN).toBe('org-token')
    expect(await sites.system('nobody')).toBeNull()
  })

  test('says what a build is missing, and a site with no repository is refused by name unless the app holds it', async () => {
    expect(await (await sites.system(other.id))?.cloudflare()).toEqual({ refused: expect.stringMatching(/rival\.example has no Cloudflare account connected/) })
    const held = await make('rival', 'held.example', { repository: null })
    expect(await refusal(sites.system(held.id))).toMatchObject({ status: 409, message: expect.stringMatching(/held\.example names no repository/) })
    const holding = siteModels({ db: () => db, caller: () => { throw new Error('not asked') }, githubToken: 'org-token', heldAt: (id) => `/repos/${id}.git` })
    expect(await holding.system(held.id)).toMatchObject({ source: { repo: `/repos/${held.id}.git` }, credential: null })
  })
})

describe('a release', () => {
  test('is queued as the caller, so nobody queues one on a site they cannot read', async () => {
    expect(await refusal(queue(rival, lawn.id))).not.toBeNull()
    expect(await refusal(queue(office, lawn.id))).not.toBeNull()
    expect(await sites.releases(lawn.id).list({ limit: 5 })).toEqual([])
  })

  test('starts once, and a run that ended is what the next publish measures from', async () => {
    const releases = sites.releases(lawn.id)
    const { id } = await queue(elite, lawn.id, 'hours')
    expect(await releases.get(id)).toMatchObject({ outcome: 'queued', draft: 'hours', by: elite.id })
    expect((await releases.start(id))?.outcome).toBe('running')
    expect(await releases.start(id)).toBeNull()
    await releases.step(id, 'Merge')
    expect((await releases.get(id))?.step).toBe('Merge')
    await releases.finish(id, { outcome: 'succeeded', step: 'Advance branch', output: `${'x'.repeat(9000)}end`, commit: 'abc', url: 'https://lawn.example', filesUploaded: 4 })
    const [row] = await releases.list({ limit: 1, outcome: 'succeeded' })
    expect(row).toMatchObject({ id, commit: 'abc', url: 'https://lawn.example', outcome: 'succeeded' })
    expect([row.output?.length, row.output?.endsWith('end')]).toEqual([8000, true])
    // Another site's release is not found by its id.
    expect(await sites.releases(other.id).get(id)).toBeNull()
  })

  test('is not a preview: a draft\'s build is a row no release list shows', async () => {
    await sites.recordPreview({
      site: { id: lawn.id, name: 'lawn.example' }, draft: 'menu', branch: 'draft/menu', commit: 'def', by: elite.id, startedAt: new Date().toISOString(),
      result: { outcome: 'succeeded', url: 'https://menu-lawn.workers.dev', seconds: 2.4, log: 'built' },
    })
    expect((await sites.releases(lawn.id).list({ limit: 9 })).map((r) => r.draft)).toEqual(['hours'])
    const seen = await db.$setAuth(elite).deployment.findMany({ where: { target: 'preview' } }) as object[]
    expect(seen).toMatchObject([{ url: 'https://menu-lawn.workers.dev', durationSeconds: 2, outcome: 'succeeded' }])
    expect(await db.$setAuth(rival).deployment.findMany()).toEqual([])
  })

  test('that was scheduled is queued in no call, as whoever scheduled it, on their own client', async () => {
    const releases = sites.releases(other.id)
    expect(await releases.queue({ draft: 'menu', by: rival.id, as: { id: rival.id } })).toMatchObject({ outcome: 'queued', by: rival.id })
    expect(await refusal(releases.queue({ draft: 'menu', by: elite.id, as: { id: elite.id } }))).not.toBeNull()
    expect(await releases.list({ limit: 5 })).toHaveLength(1)
  })
})
