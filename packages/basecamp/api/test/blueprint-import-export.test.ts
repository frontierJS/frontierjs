// api/test/blueprint-import-export.test.ts
// An App written as a blueprint file and a file read into the shared catalog
// are one format (`IDEAS/blueprint-catalog.md` 1.7, 1.9, 1.10): the deferred
// `BLUEPRINT_HOST`/`BLUEPRINT_URL`, `apps.export`, and `blueprints.import`.

import { test, expect, describe, beforeAll } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { GatePlugin } from '@frontierjs/litestone'
import { basecampGateLevel } from '../src/core/gate.ts'
import { buildBasecampApp } from '../src/app.ts'
import { grantsFor } from '../src/core/capabilities.ts'
import { convertEntry } from '../src/domain/blueprint/convert/index.ts'
import { readBlueprint } from '../src/domain/blueprint/blueprint-reader.ts'
import { writeBlueprint } from '../src/domain/blueprint/blueprint-writer.ts'
import { readBundled, syncCatalog } from '../src/domain/blueprint/bundled-catalog.ts'
import { snapshotVariables } from '../src/domain/release/variables.ts'
import { siblingNetworkOf } from '../src/domain/release/sibling-network.ts'

const SCHEMA     = join(import.meta.dir, '..', '..', 'db', 'schema.lite')
const MIGRATIONS = join(import.meta.dir, '..', '..', 'db', 'migrations')

let env: any, ws: any, owner: any, developer: any, sysadmin: any, environment: any
const tag = () => Math.random().toString(36).slice(2, 8)

beforeAll(async () => {
  env = await createTestEnv({
    schema: SCHEMA, migrations: MIGRATIONS, encryptionKey: '0'.repeat(64),
    plugins: [new GatePlugin({ getLevel: basecampGateLevel })],
    api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
  })
  const sys = env.system as any
  const acct = await sys.account.create({ data: { slug: `acme-${tag()}`, displayName: 'Acme' } })
  const mk = (email: string) => sys.user.create({ data: { email, accountId: acct.id } })
  const [o, d, a] = [await mk(`o-${tag()}@x.co`), await mk(`d-${tag()}@x.co`), await mk(`s-${tag()}@x.co`)]
  ws = await sys.workspace.create({ data: { accountId: acct.id, name: 'Fleet', slug: `fleet-${tag()}` } })
  for (const [u, role] of [[o, 'owner'], [d, 'developer']] as const)
    await sys.workspaceMember.create({ data: { workspaceId: ws.id, userId: u.id, role,
      capabilities: grantsFor(role), acceptedAt: new Date().toISOString() } })
  owner = sessionContext({ id: o.id, workspaceId: ws.id })
  developer = sessionContext({ id: d.id, workspaceId: ws.id })
  await sys.user.update({ where: { id: a.id }, data: { isSystemAdmin: true } })
  sysadmin = sessionContext({ id: a.id, isSystemAdmin: true })

  await syncCatalog(sys, readBundled())
  const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'BP', slug: `bp-${tag()}` } })
  environment = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'Prod', slug: `prod-${tag()}` } })
}, 120_000)

const bundled = (slug: string) => (env.system as any).blueprint.findFirst({ where: { slug } })
const make = (who: any, payload: Record<string, unknown>) => env.as(who).service('apps').call('fromBlueprint', null, payload) as Promise<any>
const keysOf = async (appId: string) =>
  ((await (env.system as any).variable.findMany({ where: { appId } })) as any[]).map(v => v.key).sort()

async function composed(image: string, environment: Record<string, string>, params: any[] = []) {
  const sys = env.system as any
  const row = await sys.blueprint.create({ data: { slug: `t-${tag()}`, name: 'T', category: 'Test', description: 'x', version: '1', image, environment } })
  for (const [position, p] of params.entries()) await sys.blueprintParam.create({ data: { blueprintId: row.id, position, ...p } })
  return row
}

describe('BLUEPRINT_HOST and BLUEPRINT_URL are filled at release', () => {
  test('the reader takes them in an environment value and refuses them in the image', () => {
    const file = (image: string, value: string) => `services:
  a:
    image: ${image}
    environment:
      X: ${value}
x-blueprint:
  slug: a
  name: A
  category: T
  description: d
  version: '1'
`
    expect(readBlueprint(file('nginx', '"https://${BLUEPRINT_HOST}"')).environment.X).toBe('https://${BLUEPRINT_HOST}')
    expect(() => readBlueprint(file('"nginx:${BLUEPRINT_HOST}"', 'y'))).toThrow(/BLUEPRINT_HOST/)
  })

  test('the Variable keeps the template; a release fills it from the primary Domain, else the ingress name', async () => {
    const row = await composed('nginx:1', { SITE_URL: '${BLUEPRINT_URL}', SITE_HOST: '${BLUEPRINT_HOST:-none}' })
    const app = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Host ${tag()}` })
    const sys = env.system as any
    const stored = await sys.variable.findMany({ where: { appId: app.id } })
    expect(Object.fromEntries(stored.map((v: any) => [v.key, v.value]))).toEqual({
      SITE_URL: '${BLUEPRINT_URL}', SITE_HOST: '${BLUEPRINT_HOST:-none}' })

    // Nothing answers: the fallback stands in, and a name with none is refused.
    expect((await snapshotVariables(env.system, app).catch((e: Error) => e)) as any).toBeInstanceOf(Error)

    await sys.domain.create({ data: { workspaceId: ws.id, appId: app.id, hostname: 'blog.example.test', isPrimary: true } })
    expect((await snapshotVariables(env.system, app)).env).toEqual({
      SITE_URL: 'https://blog.example.test', SITE_HOST: 'blog.example.test' })

    await sys.domain.create({ data: { workspaceId: ws.id, appId: app.id, hostname: 'alt.example.test', isPrimary: false, port: 4443 } })
    const [primary] = await sys.domain.findMany({ where: { appId: app.id, isPrimary: true } })
    await sys.domain.update({ where: { id: primary.id }, data: { port: 4443, version: primary.version } })
    expect((await snapshotVariables(env.system, app)).env.SITE_URL).toBe('https://blog.example.test:4443')
  })

  test('a secret value beside a built-in is refused where the App is made', async () => {
    const row = await composed('nginx:1', { DSN: 'postgres://u:${PW}@${BLUEPRINT_HOST}/db' }, [{ key: 'PW', label: 'Pw', isSecret: true, defaultValue: 'x' }])
    await expect(make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Sec ${tag()}` }))
      .rejects.toThrow(/BLUEPRINT_HOST/)
  })
})

describe('apps.export and blueprints.import are one format', () => {
  const exportOf = async (appId: string) => (await env.as(owner).service('apps').call('export', appId)) as { filename: string, text: string }

  async function postgresApp() {
    const bp = await bundled('postgres')
    return make(developer, { blueprintId: bp.id, environmentId: environment.id, name: `Pg ${tag()}`, values: { POSTGRES_PASSWORD: 'typed-pw-123' } })
  }

  test('an export fills the values, blanks the secrets and writes a minted one as its rule', async () => {
    const app = await postgresApp()
    const { filename, text } = await exportOf(app.id)
    expect(filename).toBe(`${app.slug}.blueprint.yml`)
    expect(text).not.toContain('typed-pw-123')
    const bp = readBlueprint(text)
    expect(bp.image).toBe('postgres:16-alpine')
    expect(bp.volumePath).toBe('/var/lib/postgresql/data')
    expect(bp.environment).toEqual({ POSTGRES_DB: 'app_db', POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: '${POSTGRES_PASSWORD}' })
    expect(bp.params).toEqual([expect.objectContaining({ key: 'POSTGRES_PASSWORD', isSecret: true, defaultValue: null, generate: 'randomHex', generateLength: 32 })])
    expect(writeBlueprint(bp)).toBe(text)
  })

  test('the file imports under a new slug, and an App made from it matches the original', async () => {
    const app = await postgresApp()
    const { text } = await exportOf(app.id)
    const slug = `pg-copy-${tag()}`
    const again = writeBlueprint({ ...readBlueprint(text), slug })

    await expect(env.as(developer).service('blueprints').call('import', null, { text: again })).rejects.toThrow()
    const row = await env.as(sysadmin).service('blueprints').call('import', null, { text: again }) as any
    expect(row.slug).toBe(slug)
    expect(row.params.map((p: any) => p.key)).toEqual(['POSTGRES_PASSWORD'])

    const copy = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Copy ${tag()}` })
    expect(copy.source).toEqual(app.source)
    expect(copy.volumePath).toBe(app.volumePath)
    expect([copy.port, copy.kind, copy.cpuLimit, copy.memLimitMb]).toEqual([app.port, app.kind, app.cpuLimit, app.memLimitMb])
    expect(await keysOf(copy.id)).toEqual(await keysOf(app.id))
  })

  test('a two-volume blueprint makes an App with both, which exports them back and refuses a bad entry', async () => {
    const slug = `two-vol-${tag()}`
    const text = writeBlueprint({
      slug, name: 'Two', category: 'Test', description: 'Two volumes.', version: '1', image: 'nginx:1.27',
      icon: null, brandColor: null, appKind: 'container', port: 80, volumePath: '/var/lib/app',
      extraVolumes: [{ name: 'cache', path: '/var/cache/app' }, { name: 'logs', path: '/var/log/app' }],
      healthCheck: null, cpuLimit: null, memLimitMb: null, command: [], notes: null, links: [], environment: {}, params: [],
    })
    const row = await env.as(sysadmin).service('blueprints').call('import', null, { text }) as any
    expect(row.extraVolumes).toEqual([{ name: 'cache', path: '/var/cache/app' }, { name: 'logs', path: '/var/log/app' }])

    const app = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Two ${tag()}` })
    expect(app.volumePath).toBe('/var/lib/app')
    expect(app.extraVolumes).toEqual(row.extraVolumes)

    const back = readBlueprint((await exportOf(app.id)).text)
    expect([back.volumePath, back.extraVolumes]).toEqual([app.volumePath, app.extraVolumes])

    const patch = (extraVolumes: unknown) => env.as(owner).service('apps').call('patch', app.id, { extraVolumes })
    await expect(patch([{ name: 'data', path: '/srv' }])).rejects.toThrow(/'data' is the volume at volumePath/)
    await expect(patch([{ name: 'cache', path: '/var/lib/app/cache' }])).rejects.toThrow(/'cache' at \/var\/lib\/app\/cache is inside 'data'/)
    const kept = await patch([{ name: 'cache', path: '/srv/cache' }]) as any
    expect(kept.extraVolumes).toEqual([{ name: 'cache', path: '/srv/cache' }])
  })

  test('a bundled slug, a held slug, and a key the reader refuses are each refused by name', async () => {
    const app = await postgresApp()
    const { text } = await exportOf(app.id)
    const call = (who: any, t: string) => env.as(who).service('blueprints').call('import', null, { text: t })

    await expect(call(sysadmin, writeBlueprint({ ...readBlueprint(text), slug: 'postgres' }))).rejects.toThrow(/db\/blueprints/)
    const held = `held-${tag()}`
    const file = writeBlueprint({ ...readBlueprint(text), slug: held })
    await call(sysadmin, file)
    await expect(call(sysadmin, file)).rejects.toThrow(new RegExp(`'${held}'`))
    await expect(call(sysadmin, text.replace('image:', 'privileged: true\n    image:'))).rejects.toThrow(/privileged/)
  })

  test('an App that is not an image App is refused by name', async () => {
    const sys = env.system as any
    const app = await sys.app.create({ data: { environmentId: environment.id, workspaceId: ws.id, name: 'Static', slug: `st-${tag()}`, kind: 'static' } })
    await expect(exportOf(app.id)).rejects.toThrow(/not an image App|static/)
  })
})

describe('a multi-service blueprint makes a group of Apps (FJS-D2533)', () => {
  const PLAUSIBLE = join(import.meta.dir, 'fixtures', 'blueprint-convert', 'caprover', 'plausible.yml')
  const VALUES = { MAILER_EMAIL: 'a@x.co', RELAY_USERNAME: 'u', RELAY_PASSWORD: 'relay-pw', TOTP_VAULT_KEY: 'A'.repeat(44) }
  const importAs = (text: string) => env.as(sysadmin).service('blueprints').call('import', null, { text }) as Promise<any>
  const groupOf = (groupId: string) => (env.system as any).app.findMany({ where: { groupId }, orderBy: [{ slug: 'asc' }] }) as Promise<any[]>
  const varsOf = async (appId: string) =>
    Object.fromEntries(((await (env.system as any).variable.findMany({ where: { appId } })) as any[]).map(v => [v.key, v.isSecret ? '(secret)' : v.value]))

  async function deployPlausible() {
    const converted = convertEntry('caprover', PLAUSIBLE).converted!.text
    const row = await importAs(writeBlueprint({ ...readBlueprint(converted), slug: `plausible-${tag()}` }))
    const main = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Stats ${tag()}`, values: VALUES })
    return { row, main, group: await groupOf(main.id) }
  }

  test('CapRover plausible becomes three Apps sharing one groupId, the web app main, each with its own Variables', async () => {
    const { row, main, group } = await deployPlausible()
    expect(row.composeService).toBe('plausible')
    expect(row.siblings.map((s: any) => s.composeService)).toEqual(['plausible-postgres', 'plausible-clickhouse'])
    expect(group.length).toBe(3)
    expect(main.groupId).toBe(main.id)
    const byService = Object.fromEntries(group.map(a => [a.composeService, a]))
    expect(byService.plausible.id).toBe(main.id)
    expect(byService.plausible.dependsOn).toEqual(['plausible-postgres', 'plausible-clickhouse'])
    expect(byService.plausible.port).toBe(Number(/containerHttpPort: '(\d+)'/.exec(readFileSync(PLAUSIBLE, 'utf8'))![1]))
    expect(byService['plausible-postgres'].slug).toBe(`${main.slug}-postgres`)
    expect(byService['plausible-clickhouse'].slug).toBe(`${main.slug}-clickhouse`)
    expect([byService['plausible-postgres'].port, byService['plausible-postgres'].volumePath]).toEqual([null, '/var/lib/postgresql/data'])

    const mainVars = await varsOf(main.id)
    expect(mainVars.CLICKHOUSE_DATABASE_URL).toBe('http://plausible-clickhouse:8123/plausible')
    expect(mainVars.DATABASE_URL).toBe('(secret)')
    expect(await varsOf(byService['plausible-postgres'].id)).toEqual({ POSTGRES_USER: 'plausible', POSTGRES_PASSWORD: '(secret)' })
    expect(await varsOf(byService['plausible-clickhouse'].id)).toEqual({})
  })

  test('<SERVICE>_HOST is filled with the sibling\'s service name', async () => {
    const text = `services:
  web:
    image: nginx:1.27
    environment:
      DB: "\${DB_HOST}:5432"
    depends_on: [db]
  db:
    image: postgres:16
x-blueprint:
  slug: hosts-${tag()}
  name: Hosts
  category: Test
  description: Two services.
  version: "1"
  main: web
  port: 80
`
    const row = await importAs(text)
    const main = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Hosts ${tag()}` })
    expect(await varsOf(main.id)).toEqual({ DB: 'db:5432' })
  })

  test('an export of any member writes the whole group, which imports and deploys again', async () => {
    const { group } = await deployPlausible()
    const sibling = group.find(a => a.composeService === 'plausible-postgres')
    const { filename, text } = (await env.as(owner).service('apps').call('export', sibling.id)) as { filename: string, text: string }
    expect(text).not.toContain('relay-pw')
    const bp = readBlueprint(text)
    const main = group.find(a => a.id === a.groupId)
    expect(filename).toBe(`${main.slug}.blueprint.yml`)
    expect([bp.composeService, bp.dependsOn]).toEqual(['plausible', ['plausible-postgres', 'plausible-clickhouse']])
    expect(bp.siblings.map(s => s.composeService).sort()).toEqual(['plausible-clickhouse', 'plausible-postgres'])

    const again = await importAs(writeBlueprint({ ...bp, slug: `again-${tag()}` }))
    // An export fills in the plain values, so only the blanked secret is asked again.
    expect(again.params.map((p: any) => p.key).sort()).toEqual(['POSTGRES_PASSWORD', 'RELAY_PASSWORD', 'SECRET_KEY_BASE'])
    const copy = await make(developer, { blueprintId: again.id, environmentId: environment.id, name: `Again ${tag()}`, values: { RELAY_PASSWORD: 'relay-pw' } })
    expect((await groupOf(copy.id)).length).toBe(3)
  })

  test('each member joins the group network under its service name; an App in no group joins none (FJS-D2530)', async () => {
    const { group } = await deployPlausible()
    const nets = group.map(a => siblingNetworkOf(a))
    expect(new Set(nets.map(n => n!.name)).size).toBe(1)
    expect(nets[0]!.name).toMatch(/^fjs-g-[a-z0-9]{12}$/)
    expect(nets.map(n => n!.alias).sort()).toEqual(['plausible', 'plausible-clickhouse', 'plausible-postgres'])
    expect(siblingNetworkOf({ groupId: null, composeService: null })).toBeNull()
  })

  test('a sibling\'s BLUEPRINT_HOST is its group main\'s address', async () => {
    const { group } = await deployPlausible()
    const main = group.find(a => a.id === a.groupId)
    const sibling = group.find(a => a.id !== a.groupId)
    const sys = env.system as any
    await sys.variable.create({ data: { workspaceId: ws.id, environmentId: environment.id, appId: sibling.id, key: 'BASE', value: '${BLUEPRINT_URL}' } })
    await sys.domain.create({ data: { workspaceId: ws.id, appId: main.id, hostname: `stats-${tag()}.example.test`, isPrimary: true } })
    expect((await snapshotVariables(env.system, sibling)).env.BASE).toMatch(/^https:\/\/stats-\w+\.example\.test$/)
  })

  test('a sibling placed off its group\'s machine is refused by name (FJS-D2531)', async () => {
    const { group } = await deployPlausible()
    const sys = env.system as any
    const t = tag()
    const [a, b] = [await sys.server.create({ data: { workspaceId: ws.id, name: `box-${t}-a`, slug: `box-${t}-a` } }),
                    await sys.server.create({ data: { workspaceId: ws.id, name: `box-${t}-b`, slug: `box-${t}-b` } })]
    const [main, db] = [group.find(x => x.id === x.groupId), group.find(x => x.composeService === 'plausible-postgres')]
    await env.as(owner).service('apps').call('place', db.id, { serverId: a.id })
    const err = await env.as(owner).service('apps').call('place', main.id, { serverId: b.id }).catch((e: Error) => e) as Error
    expect(err.message).toContain(`is in a group with ${db.slug}, which is placed on 'box-${t}-a'`)
    await env.as(owner).service('apps').call('place', main.id, { serverId: a.id })
  })

  test('deleting an App a sibling depends on asks for its slug back (FJS-D2533)', async () => {
    const { group } = await deployPlausible()
    const [main, db] = [group.find(x => x.id === x.groupId), group.find(x => x.composeService === 'plausible-postgres')]
    const err = await env.as(owner).service('apps').remove(db.id).catch((e: Error) => e) as Error
    expect(err.message).toContain(`${main.slug} depends on ${db.slug} (service 'plausible-postgres')`)
    // Nothing names the main, so it goes without asking, and then no live
    // sibling names the database.
    await env.as(owner).service('apps').remove(main.id)
    await env.as(owner).service('apps').remove(db.id)
  })
})
