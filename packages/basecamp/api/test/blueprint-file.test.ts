// api/test/blueprint-file.test.ts
// The blueprint file's reader and writer, the bundled catalog as files, and
// `db:catalog-sync`'s upsert (`IDEAS/blueprint-catalog.md` 1.4–1.6).

import { test, expect, describe, beforeAll } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createTestEnv } from '@frontierjs/testing'
import { GatePlugin } from '@frontierjs/litestone'
import { basecampGateLevel } from '../src/core/gate.ts'
import { buildBasecampApp } from '../src/app.ts'
import { readBlueprint, PARAM_GENERATORS } from '../src/domain/blueprint/blueprint-reader.ts'
import { writeBlueprint } from '../src/domain/blueprint/blueprint-writer.ts'
import { interpolate, serviceHosts } from '../src/domain/blueprint/interpolate.ts'
import { CATALOG_DIR, readBundled, syncCatalog } from '../src/domain/blueprint/bundled-catalog.ts'

const SCHEMA     = join(import.meta.dir, '..', '..', 'db', 'schema.lite')
const MIGRATIONS = join(import.meta.dir, '..', '..', 'db', 'migrations')

const BASE = `services:
  app:
    image: nginx:\${VERSION:-1.27}
    environment:
      MODE: \${MODE}
    volumes:
      - data:/var/lib/app
volumes:
  data: {}
x-blueprint:
  slug: app
  name: App
  category: Test
  description: A test blueprint.
  version: '1'
  port: 80
  params:
    - key: VERSION
      label: Version
    - key: MODE
      label: Mode
      default: fast
`

/** BASE with one edit, as YAML text. */
function edit(from: string, to: string) {
  expect(BASE).toContain(from)
  return BASE.replace(from, to)
}

function refusal(text: string): string {
  try { readBlueprint(text) } catch (e) { return (e as Error).message }
  throw new Error('the reader accepted a file it should refuse')
}

describe('readBlueprint accepts the subset', () => {
  test('a plain file becomes its rows', () => {
    const bp = readBlueprint(BASE)
    expect(bp.slug).toBe('app')
    expect(bp.image).toBe('nginx:${VERSION:-1.27}')
    expect(bp.volumePath).toBe('/var/lib/app')
    expect(bp.environment).toEqual({ MODE: '${MODE}' })
    expect(bp.params.map(p => p.key)).toEqual(['VERSION', 'MODE'])
    expect(bp.params[1].defaultValue).toBe('fast')
    expect(bp.appKind).toBe('container')
  })

  test('a string command is split as compose splits it, and a list env is a map', () => {
    const text = BASE
      .replace('      MODE: ${MODE}\n', '      - MODE=${MODE}\n')
      .replace('    volumes:\n', `    command: serve --name "a b" 'c d'\n    volumes:\n`)
    const bp = readBlueprint(text)
    expect(bp.command).toEqual(['serve', '--name', 'a b', 'c d'])
    expect(bp.environment).toEqual({ MODE: '${MODE}' })
  })

  test('limits read in megabytes and gigabytes', () => {
    const bp = readBlueprint(edit('    volumes:\n', '    deploy:\n      resources:\n        limits:\n          cpus: "0.5"\n          memory: 1G\n    volumes:\n'))
    expect(bp.cpuLimit).toBe(0.5)
    expect(bp.memLimitMb).toBe(1024)
  })
})

describe('readBlueprint refuses by name', () => {
  test.each([
    ['docker.sock',          '      - data:/var/lib/app\n', '      - /var/run/docker.sock:/var/run/docker.sock\n', 'docker.sock'],
    ['a host path',          '      - data:/var/lib/app\n', '      - /srv/x:/var/lib/app\n',                       'host path'],
    ['privileged',           '    volumes:\n',              '    privileged: true\n    volumes:\n',               "'privileged'"],
    ['cap_add',              '    volumes:\n',              '    cap_add: [NET_ADMIN]\n    volumes:\n',           "'cap_add'"],
    ['network_mode',         '    volumes:\n',              '    network_mode: host\n    volumes:\n',            "'network_mode'"],
    ['pid',                  '    volumes:\n',              '    pid: host\n    volumes:\n',                    "'pid'"],
    ['build',                '    volumes:\n',              '    build: .\n    volumes:\n',                    "'build'"],
    ['depends_on naming no service', '    volumes:\n',      '    depends_on: [db]\n    volumes:\n',            "names 'db', which is not a service"],
    ['an unknown service key', '    volumes:\n',            '    frobnicate: 1\n    volumes:\n',              "'frobnicate'"],
    ['an unknown top-level key', 'volumes:\n  data: {}\n',  'volumes:\n  data: {}\nfrobnicate: 1\n',          "'frobnicate'"],
    ['a second copy of the slug', 'services:\n',            'name: app\nservices:\n',                         "'name'"],
    ['networks',             'volumes:\n  data: {}\n',      'volumes:\n  data: {}\nnetworks: {}\n',           "'networks'"],
    ['another x- key',       'volumes:\n  data: {}\n',      'volumes:\n  data: {}\nx-other: 1\n',             "'x-other'"],
    ['an unknown x-blueprint key', '  port: 80\n',          '  port: 80\n  frobnicate: 1\n',                  "'frobnicate'"],
    ['main',                 '  port: 80\n',               '  port: 80\n  main: app\n',                      "'main'"],
    ['a volume driver',      'volumes:\n  data: {}\n',      'volumes:\n  data:\n    driver: nfs\n',           "'driver'"],
    ['a BLUEPRINT_ param',   '    - key: MODE\n',           '    - key: BLUEPRINT_MODE\n',                    'BLUEPRINT_ prefix'],
    ['an unknown param key', '      label: Mode\n',        '      label: Mode\n      frobnicate: 1\n',        "'frobnicate'"],
    ['an unquoted default',  '      default: fast\n',      '      default: true\n',                            'quote it'],
    ['an env value naming no param', '      MODE: ${MODE}\n', '      MODE: ${NOPE}\n',                          "'${NOPE}'"],
    ['an unknown built-in',  '      MODE: ${MODE}\n',      '      MODE: ${BLUEPRINT_NOPE}\n',                 'BLUEPRINT_NOPE'],
    ['a length with no generate', '      label: Mode\n',    '      label: Mode\n      length: 8\n',            'no generate'],
    ['uuid with a length',   '      label: Mode\n',        '      label: Mode\n      generate: uuid\n      length: 8\n', 'takes no length'],
    ['randomHex with no length', '      label: Mode\n',    '      label: Mode\n      generate: randomHex\n',  'needs a length'],
  ])('%s', (_name, from, to, named) => {
    expect(refusal(edit(from, to))).toContain(named)
  })

  test('two services with no main', () => {
    const two = BASE.replace('volumes:\n  data: {}\n', '  other:\n    image: redis\nvolumes:\n  data: {}\n')
    expect(refusal(two)).toContain('x-blueprint.main')
  })

  test('one volume mounted twice', () => {
    expect(refusal(edit('      - data:/var/lib/app\n', '      - data:/var/lib/app\n      - data:/other\n'))).toContain("mounts 'data' twice")
  })

  test('a mounted file and mount options', () => {
    expect(refusal(edit('      - data:/var/lib/app\n', '      - ../files/x.conf:/etc/x.conf\n'))).toContain('the template carries')
    expect(refusal(edit('      - data:/var/lib/app\n', '      - data:/var/lib/app:ro\n'))).toContain('mount options')
  })

  test('bare $NAME is refused by the interpolator the deploy uses', () => {
    expect(refusal(edit('      MODE: ${MODE}\n', '      MODE: $MODE\n'))).toContain('$MODE')
  })

  test('a file that is not YAML, or has no x-blueprint', () => {
    expect(refusal('services: [')).toContain('not YAML')
    expect(refusal('services:\n  a:\n    image: x\n')).toContain('x-blueprint')
  })
})

describe('the writer', () => {
  test('is the reader\'s inverse', () => {
    const once = writeBlueprint(readBlueprint(BASE))
    expect(writeBlueprint(readBlueprint(once))).toBe(once)
    expect(readBlueprint(once)).toEqual(readBlueprint(BASE))
  })

  test('writes a secret blank and a minted value as its rule', () => {
    const text = writeBlueprint({
      ...readBlueprint(BASE),
      params: [{ key: 'TOKEN', label: 'Token', hint: null, defaultValue: null, isRequired: true, isSecret: true,
                 generate: 'randomHex', generateLength: 24, validRegex: null }],
      environment: { TOKEN: '${TOKEN}' },
    })
    expect(text).toContain('secret: true')
    expect(text).toContain('generate: randomHex')
    expect(text).toContain('length: 24')
    expect(text).not.toMatch(/default:/)
  })
})

describe('the bundled catalog', () => {
  const files = readdirSync(CATALOG_DIR).sort()

  test('is ten files named for their slugs', () => {
    expect(files.length).toBe(10)
    expect(readBundled().map(b => `${b.slug}.blueprint.yml`)).toEqual(files)
  })

  // A bundled file may carry whole-line comments, which explain values a
  // maintainer would otherwise "fix"; the writer cannot keep them, so the
  // round trip is compared with them stripped. A trailing comment is not
  // stripped and fails here, because YAML's quoting makes it ambiguous.
  test.each(files)('%s goes file → rows → file unchanged but for its comments', name => {
    const text = readFileSync(join(CATALOG_DIR, name), 'utf8')
    const bare = text.split('\n').filter(l => !/^\s*#/.test(l)).join('\n')
    expect(writeBlueprint(readBlueprint(text))).toBe(bare)
  })

  test('the generator list is the schema\'s enum', () => {
    const schema = readFileSync(SCHEMA, 'utf8')
    const enumBody = /enum ParamGenerator \{([^}]*)\}/.exec(schema)![1].trim().split(/\s+/)
    expect(PARAM_GENERATORS).toEqual(enumBody)
  })

  test('docker compose accepts each file', async () => {
    if (!Bun.which('docker')) return
    for (const name of files) {
      const proc = Bun.spawn(['docker', 'compose', '-f', '-', 'config', '-q'], {
        stdin: new Blob([readFileSync(join(CATALOG_DIR, name))]), stdout: 'pipe', stderr: 'pipe' })
      const err = await new Response(proc.stderr).text()
      expect([name, await proc.exited, /error|invalid/i.test(err) ? err : '']).toEqual([name, 0, ''])
    }
  }, 60_000)
})

describe('db:catalog-sync', () => {
  let sys: any
  beforeAll(async () => {
    const env: any = await createTestEnv({
      schema: SCHEMA, migrations: MIGRATIONS, encryptionKey: '0'.repeat(64),
      plugins: [new GatePlugin({ getLevel: basecampGateLevel })],
      api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
    })
    sys = env.system
  })

  const statuses = (rs: { status: string }[]) => [...new Set(rs.map(r => r.status))]
  const stamps = () => sys.blueprint.findMany({ select: { slug: true, revision: true, updatedAt: true }, orderBy: { slug: 'asc' } })

  test('creates the catalog, and a second run changes nothing', async () => {
    expect(statuses(await syncCatalog(sys, readBundled()))).toEqual(['added'])
    const before = await stamps()
    expect(before.length).toBe(10)
    expect(statuses(await syncCatalog(sys, readBundled()))).toEqual(['unchanged'])
    expect(await stamps()).toEqual(before)
  })

  test('restores a row whose params were cleared and whose environment is empty', async () => {
    const row = await sys.blueprint.findFirst({ where: { slug: 'ntfy' } })
    await sys.blueprintParam.deleteMany({ where: { blueprintId: row.id } })
    await sys.blueprint.update({ where: { id: row.id }, data: { environment: {}, revision: row.revision } })
    const results = await syncCatalog(sys, readBundled())
    expect(results.find(r => r.slug === 'ntfy')!.status).toBe('updated')
    const fixed = await sys.blueprint.findFirst({ where: { slug: 'ntfy' }, include: { params: true } })
    expect(fixed.id).toBe(row.id)
    expect(fixed.params.length).toBe(6)
    expect(Object.keys(fixed.environment)).toContain('NTFY_AUTH_TOKENS')
  })

  test('overwrites a hand edit and leaves a withdrawn row withdrawn', async () => {
    const row = await sys.blueprint.findFirst({ where: { slug: 'ghost' } })
    const when = new Date(Date.now() - 86_400_000).toISOString()
    await sys.blueprint.update({ where: { id: row.id }, data: { description: 'Edited by hand', deprecatedAt: when, revision: row.revision } })
    await syncCatalog(sys, readBundled())
    const after = await sys.blueprint.findFirst({ where: { slug: 'ghost' } })
    expect(after.description).toBe(readBundled().find(b => b.slug === 'ghost')!.description)
    expect(after.deprecatedAt).toBeTruthy()
    expect(after.id).toBe(row.id)
  })
})

// Several volumes (`IDEAS/blueprint-catalog.md` 2.2, `FJS-D2529`): `data` is
// `volumePath`, every other an `extraVolumes` entry under its compose name.
describe('several volumes', () => {
  const two = (mounts: string, declared = '  data: {}\n  cache: {}\n') =>
    BASE.replace('      - data:/var/lib/app\n', mounts).replace('volumes:\n  data: {}\n', `volumes:\n${declared}`)

  test('a two-volume file reads into volumePath and the list, and round-trips', () => {
    const text = two('      - data:/var/lib/app\n      - cache:/var/cache/app\n')
    const bp = readBlueprint(text)
    expect(bp.volumePath).toBe('/var/lib/app')
    expect(bp.extraVolumes).toEqual([{ name: 'cache', path: '/var/cache/app' }])
    const once = writeBlueprint(bp)
    expect(once).toContain('      - data:/var/lib/app\n      - cache:/var/cache/app\n')
    expect(once).toContain('volumes:\n  data: {}\n  cache: {}\n')
    expect(writeBlueprint(readBlueprint(once))).toBe(once)
  })

  test('data is the one at volumePath wherever the service lists it', () => {
    const bp = readBlueprint(two('      - cache:/var/cache/app\n      - data:/var/lib/app\n'))
    expect(bp.volumePath).toBe('/var/lib/app')
    expect(bp.extraVolumes).toEqual([{ name: 'cache', path: '/var/cache/app' }])
  })

  test('one volume is volumePath whatever its name', () => {
    const bp = readBlueprint(two('      - cache:/var/cache/app\n', '  cache: {}\n'))
    expect([bp.volumePath, bp.extraVolumes]).toEqual(['/var/cache/app', []])
  })

  test('two volumes with none named data are refused, naming the name it wants', () => {
    expect(refusal(two('      - logs:/var/log/app\n      - cache:/var/cache/app\n', '  logs: {}\n  cache: {}\n')))
      .toMatch(/none is named 'data'.*'logs', 'cache'|'logs', 'cache'.*none is named 'data'/)
  })

  test('a duplicate path, a nested path and a volume declared but not mounted are refused', () => {
    expect(refusal(two('      - data:/var/lib/app\n      - cache:/var/lib/app\n'))).toContain("where 'data' already does")
    expect(refusal(two('      - data:/var/lib/app\n      - cache:/var/lib/app/cache\n'))).toContain("is inside 'data'")
    expect(refusal(two('      - data:/var/lib/app/sub\n      - cache:/var/lib/app\n'))).toContain("holds 'data'")
    expect(refusal(two('      - data:/var/lib/app\n'))).toContain("'cache' is declared and no service mounts it")
  })

  test("the list never holds a 'data', and a name must be a host directory's", async () => {
    const { volumesProblem } = await import('../src/domain/release/runtime.ts')
    expect(volumesProblem('/a', [{ name: 'data', path: '/b' }])).toContain("'data' is the volume at volumePath")
    expect(volumesProblem('/a', [{ name: 'Cache.d', path: '/b' }])).toContain("'Cache.d' must be lowercase")
    expect(volumesProblem('/a', [{ name: 'c', path: '/b' }, { name: 'c', path: '/d' }])).toContain("'c' is named twice")
    expect(volumesProblem('/a', [{ name: 'c', path: '/b/../a' }])).toContain("'..'")
    expect(volumesProblem(null, [{ name: 'c', path: '/b' }])).toContain('needs a volumePath')
    expect(volumesProblem('/a', [{ name: 'c', path: '/ab' }])).toBeNull()
  })
})

describe('several services', () => {
  const THREE = `services:
  web:
    image: "ghcr.io/acme/web:1"
    environment:
      DATABASE_URL: "postgres://app:\${DB_PASSWORD}@\${DB_HOST}:5432/app"
      CACHE: "redis://\${CACHE_HOST}:6379"
      BASE_URL: "https://\${BLUEPRINT_HOST}"
    volumes:
      - data:/srv/data
    depends_on:
      - db
      - cache
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: "\${DB_PASSWORD}"
    volumes:
      - db-data:/var/lib/postgresql/data
      - wal:/wal
    deploy:
      resources:
        limits:
          memory: 512M
  cache:
    image: redis:7
    depends_on:
      db:
        condition: service_started
volumes:
  data: {}
  db-data: {}
  wal: {}
x-blueprint:
  slug: acme
  name: Acme
  category: Test
  description: Three services.
  version: "1"
  main: web
  port: 8080
  params:
    - key: DB_PASSWORD
      label: Database password
      secret: true
      generate: randomHex
      length: 32
`
  const swap = (from: string, to: string) => { expect(THREE).toContain(from); return THREE.replace(from, to) }
  const refused = (text: string) => { try { readBlueprint(text); return '' } catch (e) { return (e as Error).message } }

  test('a three-service file reads as main plus siblings in file order, and round-trips', () => {
    const bp = readBlueprint(THREE)
    expect([bp.composeService, bp.dependsOn, bp.volumePath]).toEqual(['web', ['db', 'cache'], '/srv/data'])
    expect(bp.siblings.map(s => [s.composeService, s.dependsOn])).toEqual([['db', []], ['cache', ['db']]])
    expect(bp.siblings[0]).toMatchObject({ volumePath: '/var/lib/postgresql/data', extraVolumes: [{ name: 'wal', path: '/wal' }], memLimitMb: 512 })
    const text = writeBlueprint(bp)
    expect(readBlueprint(text)).toEqual(bp)
    expect(writeBlueprint(readBlueprint(text))).toBe(text)
  })

  test('main is required with several, must name a service, and its name is kept when it is the slug', () => {
    expect(refused(swap('  main: web\n', ''))).toContain('x-blueprint.main')
    expect(refused(swap('  main: web\n', '  main: nope\n'))).toContain("x-blueprint.main 'nope'")
    const bp = readBlueprint(swap('  main: web\n', '  main: web\n').replace('slug: acme', 'slug: web'))
    expect(bp.composeService).toBe('web')
    expect(readBlueprint(BASE).composeService).toBeNull()
  })

  test('depends_on: a missing service, a cycle and a health wait are refused by name', () => {
    expect(refused(swap('      - cache\n', '      - queue\n'))).toContain("names 'queue', which is not a service")
    expect(refused(swap('  cache:\n    image: redis:7\n', '  cache:\n    image: redis:7\n    depends_on: [web]\n').replace(/    depends_on:\n      db:\n        condition: service_started\n/, ''))).toContain('loop')
    expect(refused(swap('condition: service_started', 'condition: service_healthy'))).toContain('service_healthy')
    expect(refused(swap('condition: service_started', 'condition: service_completed_successfully'))).toContain('service_completed_successfully')
  })

  test('<SERVICE>_HOST interpolates to the service name, and a param may not take its name', () => {
    const scope = { declared: new Set<string>(), values: new Map(), builtins: serviceHosts(['web', 'plausible-postgres']) }
    expect(interpolate('postgres://\${PLAUSIBLE_POSTGRES_HOST}:5432', 'x', scope).value).toBe('postgres://plausible-postgres:5432')
    expect(serviceHosts(['n8n'])).toEqual({})
    expect(refused(swap('    - key: DB_PASSWORD\n', '    - key: DB_HOST\n      label: Host\n    - key: DB_PASSWORD\n'))).toContain("'DB_HOST' is the built-in naming service 'db'")
  })

  test('a sibling may name BLUEPRINT_HOST, its group main\'s address, and may not share a volume or reach another by networks', () => {
    expect(refused(swap('      POSTGRES_PASSWORD: "\${DB_PASSWORD}"\n', '      POSTGRES_PASSWORD: "\${DB_PASSWORD}"\n      URL: "\${BLUEPRINT_HOST}"\n'))).toBe('')
    expect(refused(swap('  cache:\n    image: redis:7\n', '  cache:\n    image: redis:7\n    volumes:\n      - wal:/wal\n'))).toContain("'wal' is mounted by services 'db' and 'cache'")
    expect(refused(swap('  cache:\n    image: redis:7\n', '  cache:\n    image: redis:7\n    links: [db]\n'))).toContain("'links'")
  })
})
