// api/test/blueprint-import-export.test.ts
// An App written as a blueprint file and a file read into the shared catalog
// are one format (`IDEAS/blueprint-catalog.md` 1.7, 1.9, 1.10): the deferred
// `BLUEPRINT_HOST`/`BLUEPRINT_URL`, `apps.export`, and `blueprints.import`.

import { test, expect, describe, beforeAll } from 'bun:test'
import { join } from 'node:path'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { GatePlugin } from '@frontierjs/litestone'
import { basecampGateLevel } from '../src/core/gate.ts'
import { buildBasecampApp } from '../src/app.ts'
import { grantsFor } from '../src/core/capabilities.ts'
import { readBlueprint } from '../src/domain/blueprint/blueprint-reader.ts'
import { writeBlueprint } from '../src/domain/blueprint/blueprint-writer.ts'
import { readBundled, syncCatalog } from '../src/domain/blueprint/bundled-catalog.ts'
import { snapshotVariables } from '../src/domain/release/variables.ts'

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

    await sys.domain.create({ data: { workspaceId: ws.id, appId: app.id, hostname: 'alt.example.test', isPrimary: false, port: 8443 } })
    const [primary] = await sys.domain.findMany({ where: { appId: app.id, isPrimary: true } })
    await sys.domain.update({ where: { id: primary.id }, data: { port: 8443, version: primary.version } })
    expect((await snapshotVariables(env.system, app)).env.SITE_URL).toBe('https://blog.example.test:8443')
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
