// ─── release-preflight.test.js — the App's settings against the app's declarations
//
// The App below is the one measured on 2026-10-27 (ela's first Basecamp
// release): no Variables, no volume, no port, no health check, no Domain. Each
// rule is asserted on it and then on the settings that answer it, so a rule
// that cannot go quiet fails here and not on the next app.

import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { releaseFindings, mergeVariables, imageRuntime, readEnvSpec, requiredEnvKeys, releasePlan, gatherReleaseInputs, migrationHistoryVerdict } from '../core/release-preflight.js'

const SPEC = { spec: {
  ENCRYPTION_KEY:   { type: 'string', required: true },
  DATABASE_URL:     { type: 'string', required: false, default: './db/app.db' },
  JOBS_PATH:        { type: 'string', required: false, default: './db/jobs.db' },
  PORT:             { type: 'port',   required: false, default: 8100 },
  FRONTIER_APP_URL: { type: 'url',    required: false, default: 'http://localhost:8000' },
  NODE_ENV:         { type: 'string', required: false, default: 'development' },
  SA_URL:           { type: 'url',    required: false, default: 'https://my.serviceautopilot.com' },
  TELNYX_URL:       { type: 'url',    required: false },
} }
const DATABASES = [
  { name: 'main',  driver: 'sqlite', path: './db/app.db',  envVar: 'DATABASE_URL' },
  { name: 'sync',  driver: 'sqlite', path: './db/sync.db', envVar: 'SYNC_PATH' },
]
const BARE = {
  id: 'a1', name: 'app', environmentId: 'e1', port: null, containerPort: null, volumePath: null,
  healthCheck: null, hasExposedPort: false, domains: [],
  environment: { name: 'Preview', tier: 'preview', project: { name: 'NELA' } },
  placement: [{ server: { name: 'host', ipAddress: '10.0.0.1' } }],
}
const IMAGE = { workdir: '/app', env: {} }
const HEALTH = { path: '/api/health', declared: true }

const v = (key, value, extra = {}) => ({ key, value, appId: 'a1', isSecret: false, ...extra })
const ANSWERED = [
  v('ENCRYPTION_KEY', null, { isSecret: true }),
  v('DATABASE_URL', '/db/app.db'), v('SYNC_PATH', '/db/sync.db'), v('JOBS_PATH', '/db/jobs.db'),
  v('PORT', '3000'), v('FRONTIER_APP_URL', 'https://ela.example.com'),
  v('NODE_ENV', 'production'), v('SA_URL', 'http://127.0.0.1:9'),
]
const SETTLED = { ...BARE, port: 3000, volumePath: '/db', healthCheck: '/api/health', domains: [{ hostname: 'ela.example.com' }] }

const run = (over = {}) => releaseFindings({
  app: BARE, variables: [], siblings: [], envSpec: SPEC, databases: DATABASES, health: HEALTH, image: IMAGE, ...over,
})
const rules = (found) => found.filter(f => f.level !== 'info').map(f => `${f.level}:${f.rule}`).sort()

describe('the measured App', () => {
  test('every rule fires on it', () => {
    expect(rules(run())).toEqual([
      'error:env-required', 'error:no-port', 'error:state-off-volume',
      'warn:external-default', 'warn:health-unchecked', 'warn:local-default', 'warn:node-env', 'warn:unrouted',
    ])
  })

  test('and all of them go quiet once it is answered', () => {
    expect(rules(run({ app: SETTLED, variables: ANSWERED }))).toEqual([])
  })
})

describe('env-required', () => {
  test('a secret row counts as set, with no value to read', () => {
    expect(run({ variables: [v('ENCRYPTION_KEY', null, { isSecret: true })] }).some(f => f.rule === 'env-required')).toBe(false)
  })

  test('an environment-wide row reaches the App, and an empty value does not count', () => {
    const wide = { ...v('ENCRYPTION_KEY', 'k'), appId: null }
    expect(run({ variables: [wide] }).some(f => f.rule === 'env-required')).toBe(false)
    expect(run({ variables: [v('ENCRYPTION_KEY', '')] }).some(f => f.rule === 'env-required')).toBe(true)
  })

  test('an image ENV line answers it', () => {
    expect(run({ image: { workdir: '/app', env: { ENCRYPTION_KEY: 'x' } } }).some(f => f.rule === 'env-required')).toBe(false)
  })
})

describe('state-off-volume', () => {
  const off = (over) => run(over).find(f => f.rule === 'state-off-volume')

  test('names the schema\'s databases and the spec\'s *_PATH, resolved against WORKDIR', () => {
    const f = off()
    expect(f.detail).toContain('DATABASE_URL → /app/db/app.db')
    expect(f.detail).toContain('SYNC_PATH → /app/db/sync.db')
    expect(f.detail).toContain('JOBS_PATH → /app/db/jobs.db')
  })

  test('a volume with the paths left on their defaults is still off it', () => {
    expect(off({ app: { ...BARE, volumePath: '/db' } }).title).toContain('outside the volume at /db')
  })

  test('a path set under the volume passes, and a secret path is not guessed at', () => {
    const app = { ...BARE, volumePath: '/db' }
    const variables = [v('DATABASE_URL', null, { isSecret: true }), v('SYNC_PATH', '/db/sync.db'), v('JOBS_PATH', '/db/jobs.db')]
    expect(off({ app, variables })).toBeUndefined()
  })

  test('a literal schema path says only the schema can move it', () => {
    const databases = [{ name: 'audit', driver: 'jsonl', path: './db/audit/', envVar: null }]
    expect(off({ databases, envSpec: { spec: {} } }).detail).toContain('literal path in db/schema.lite')
  })
})

describe('ports', () => {
  test('the App sending to a port the app does not listen on', () => {
    const f = run({ app: { ...BARE, port: 3000 } }).find(f => f.rule === 'port-mismatch')
    expect(f.title).toBe('the App sends traffic to 3000, and the app listens on 8100')
  })

  test('containerPort is what the image listens on when the App sets it', () => {
    expect(run({ app: { ...BARE, port: 443, containerPort: 8100 } }).some(f => f.rule === 'port-mismatch')).toBe(false)
  })

  test('a never-ported App takes the first host port its machine leaves free, and keeps the listen port inside', () => {
    const f = run({ app: { ...BARE, portsTaken: [8100, 8101] } }).find(f => f.rule === 'no-port')
    expect(f.fix).toEqual({ app: { port: 8102, containerPort: 8100 } })
  })

  test('a host port another App on the machine publishes is an error whose fix keeps the container port', () => {
    const f = run({ app: { ...BARE, port: 8100, containerPort: 8100, portsTaken: [8100, 8120] } }).find(f => f.rule === 'port-taken')
    expect(f.level).toBe('error')
    expect(f.fix).toEqual({ app: { port: 8101, containerPort: 8100 } })
    expect(run({ app: { ...BARE, port: 8101, containerPort: 8100, portsTaken: [8100] } }).some(f => f.rule === 'port-taken')).toBe(false)
  })
})

test('health: a check on a path the app does not serve', () => {
  const f = run({ app: { ...BARE, healthCheck: '/health' } }).find(f => f.rule === 'health-unchecked')
  expect(f.title).toContain('/api/health')
})

test('a URL with no default is not a finding — unbound is off', () => {
  expect(run().some(f => f.title.includes('TELNYX_URL'))).toBe(false)
})

test('unreadable Variables skip the variable rules and say why', () => {
  const found = run({ variables: null, unread: { variables: 'Basecamp refused GET /variables (403): scope' } })
  expect(found.find(f => f.rule === 'unreadable').hint).toContain('variables:read')
  expect(found.some(f => ['env-required', 'state-off-volume', 'external-default'].includes(f.rule))).toBe(false)
})

test('web/ is answered by a static App in the environment', () => {
  const found = (siblings) => run({ surfaces: ['web'], siblings }).some(f => f.rule === 'surface-unreleased')
  expect(found([])).toBe(true)
  expect(found([{ id: 'w1', source: { kind: 'inline' } }])).toBe(false)
})

describe('widgets/ is a surface of its own (widgets-deploy 1.2)', () => {
  const WEB     = { id: 'w1', name: 'app', source: { kind: 'inline' }, domains: [{ id: 'd1', hostname: 'ela.example.com' }] }
  const WIDGETS = { id: 'x1', name: 'widgets', source: { kind: 'inline', surface: 'widgets' }, domains: [] }
  const rules   = (siblings, over = {}) => run({ surfaces: ['web', 'widgets'], siblings, ...over })

  test('a static App answers only its own surface, and a row without one is web/', () => {
    const open = (siblings) => rules(siblings).filter(f => f.rule === 'surface-unreleased').map(f => f.title.split('/')[0])
    expect(open([])).toEqual(['web', 'widgets'])
    expect(open([WEB])).toEqual(['widgets'])
    expect(open([WEB, WIDGETS])).toEqual([])
    expect(open([WIDGETS])).toEqual(['web'])
  })

  test('the unreleased widgets finding carries a fix', () => {
    expect(rules([WEB]).find(f => f.rule === 'surface-unreleased').fix).toEqual({ widgets: true })
  })

  test('a widgets App with no Domain is a finding whose fix names it', () => {
    const f = rules([WEB, WIDGETS]).find(f => f.rule === 'widgets-unrouted')
    expect(f.fix).toEqual({ widgetsApp: 'x1' })
    expect(rules([WEB, { ...WIDGETS, domains: [{ id: 'd2', hostname: 'widgets.ela.example.com' }] }]).some(f => f.rule === 'widgets-unrouted')).toBe(false)
  })

  test('the widgets App is not the API\'s front door: its Domain needs no route back and does not make the API routed', () => {
    const wd = { ...WIDGETS, domains: [{ id: 'd2', hostname: 'widgets.ela.example.com' }] }
    const app = { ...SETTLED, domains: [], fronts: [{ id: 'x1', name: 'widgets', domains: [{ id: 'd2', hostname: 'widgets.ela.example.com' }] }] }
    const found = run({ app, variables: ANSWERED, surfaces: ['web', 'widgets'], siblings: [wd], routes: [] })
    expect(found.some(f => f.rule === 'route-missing')).toBe(false)
    expect(found.find(f => f.rule === 'unrouted').fix).toEqual({ domain: true })
  })

  test('a lone widgets App is not taken for web/\'s when the API has no Domain', () => {
    const f = run({ app: { ...SETTLED, domains: [] }, variables: ANSWERED, siblings: [WIDGETS] }).find(f => f.rule === 'unrouted')
    expect(f.fix).toEqual({ domain: true })
  })

  test('the plan makes the widgets App with a Domain that routes nothing back, only once a hostname is stated', () => {
    const found = rules([])
    const plan = releasePlan(found, { hostname: 'ela.example.com', widgetsHostname: 'https://widgets.ela.example.com/' })
    expect(plan.web).toBe(true)
    expect(plan.widgets).toBe(true)
    expect(plan.widgetsDomain).toEqual({ hostname: 'widgets.ela.example.com' })
    expect(plan.domain.routes).toEqual(['/api', '/ws'])
    expect(plan.askedWidgets).toBe(false)

    const unstated = releasePlan(found, { hostname: 'ela.example.com' })
    expect(unstated.widgets).toBe(false)
    expect(unstated.widgetsDomain).toBeNull()
    expect(unstated.askedWidgets).toBe(true)
  })

  test('an existing widgets App without a Domain takes the Domain and is not made twice', () => {
    const plan = releasePlan(rules([WEB, WIDGETS], { app: SETTLED, variables: ANSWERED }), { widgetsHostname: 'widgets.ela.example.com' })
    expect(plan.widgets).toBe(false)
    expect(plan.widgetsDomain).toEqual({ hostname: 'widgets.ela.example.com', widgetsId: 'x1' })
    expect(plan.empty).toBe(false)
  })
})

test('mergeVariables: the App\'s own row wins over the environment\'s', () => {
  const merged = mergeVariables([v('A', 'app'), { ...v('A', 'env'), appId: null }, v('B', 'other', { appId: 'a2' })], 'a1')
  expect(merged.get('A').value).toBe('app')
  expect(merged.has('B')).toBe(false)
})

test('imageRuntime reads the FINAL stage — an earlier stage\'s ENV does not survive FROM', () => {
  const df = 'FROM oven/bun:1 AS base\nWORKDIR /app\nENV NODE_ENV=production\nFROM oven/bun:1-slim\nWORKDIR /app\nENV PORT=3000\n'
  expect(imageRuntime(df)).toEqual({ workdir: '/app', env: { PORT: '3000' } })
})

describe('readEnvSpec', () => {
  test('reads defineEnv\'s spec without the app booting, from a clean environment', () => {
    const root = mkdtempSync(join(tmpdir(), 'env-spec-'))
    try {
      mkdirSync(join(root, 'api/src/core'), { recursive: true })
      writeFileSync(join(root, 'api/src/core/env.ts'),
        "import { defineEnv } from '@frontierjs/junction'\n" +
        "export const env = defineEnv({ KEY: { required: true }, PORT: { type: 'port', default: Number(process.env.FRONTIER_PORT_BE ?? 8100) } })\n")
      process.env.FRONTIER_PORT_BE = '9999'
      expect(readEnvSpec(root)).toEqual({ spec: {
        KEY:  { type: 'string', required: true },
        PORT: { type: 'port', required: false, default: 8100 },
      } })
    } finally {
      delete process.env.FRONTIER_PORT_BE
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('an app with no env module says so', () => {
    expect(readEnvSpec(tmpdir()).error).toContain('no env module')
  })
})

// The SSH door's env check and Basecamp's env-required refuse on one set, so a
// move from Basecamp is not refused on a key Basecamp never held (FJS-D1977).
describe('requiredEnvKeys', () => {
  const app = (files) => {
    const root = mkdtempSync(join(tmpdir(), 'env-keys-'))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    return root
  }

  test('the defineEnv spec decides, and .env.example\'s optional keys are not required', () => {
    const root = app({
      'api/src/core/env.ts': "import { defineEnv } from '@frontierjs/junction'\n" +
        "export const env = defineEnv({ ENCRYPTION_KEY: { required: true }, TENOR_API_KEY: {} })\n",
      '.env.example': 'ENCRYPTION_KEY=\nTENOR_API_KEY=\n',
    })
    try { expect(requiredEnvKeys(root)).toEqual({ keys: ['ENCRYPTION_KEY'], from: 'defineEnv' }) }
    finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('an app with no env module falls back to every .env.example key, quietly', () => {
    const root = app({ '.env.example': '# comment\nENCRYPTION_KEY=x\n\nTENOR_API_KEY=\n' })
    try { expect(requiredEnvKeys(root)).toEqual({ keys: ['ENCRYPTION_KEY', 'TENOR_API_KEY'], from: '.env.example' }) }
    finally { rmSync(root, { recursive: true, force: true }) }
  })

  test('an env module that does not load falls back and says why', () => {
    const root = app({
      'api/src/core/env.ts': "throw new Error('boom')\n",
      '.env.keys': 'ENCRYPTION_KEY\n',
    })
    try {
      const got = requiredEnvKeys(root)
      expect(got.keys).toEqual(['ENCRYPTION_KEY'])
      expect(got.from).toBe('.env.keys')
      expect(got.warning).toContain('boom')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('the plan a never-released App yields (FJS-3525)', () => {
  const found = run({ surfaces: ['web'] })

  test('every setting finding carries its fix, and the ones that need a person do not', () => {
    const fixes = Object.fromEntries(found.map(f => [f.rule, f.fix]))
    expect(fixes['no-port']).toEqual({ app: { port: 8100, containerPort: 8100 } })
    expect(fixes['state-off-volume']).toEqual({ app: { volumePath: '/db' }, variables: [
      { key: 'DATABASE_URL', value: '/db/app.db' }, { key: 'SYNC_PATH', value: '/db/sync.db' }, { key: 'JOBS_PATH', value: '/db/jobs.db' },
    ] })
    expect(fixes['env-required']).toEqual({ variables: [{ key: 'ENCRYPTION_KEY', isSecret: true, generate: 'hex32' }] })
    expect(fixes['health-unchecked']).toEqual({ app: { healthCheck: '/api/health' } })
    expect(fixes['external-default']).toEqual({ variables: [{ key: 'SA_URL', value: 'https://my.serviceautopilot.com' }] })
    expect(fixes['local-default']).toEqual({ variables: [{ key: 'FRONTIER_APP_URL', derive: 'origin' }] })
    expect(fixes['node-env']).toEqual({ variables: [{ key: 'NODE_ENV', value: 'production' }] })
    expect(fixes['unrouted']).toEqual({ domain: true })
    expect(fixes['surface-unreleased']).toEqual({ web: true })
    // A required credential is somebody's: no fix.
    const cred = run({ envSpec: { spec: { ...SPEC.spec, TELNYX_KEY: { type: 'string', required: true } } } })
    expect(cred.find(f => f.rule === 'env-required' && f.title.startsWith('TELNYX_KEY')).fix).toBeNull()
  })

  test('with a hostname: one App patch, the rows, a static App, the Domain on it and the routes back (FJS-D1547)', () => {
    const plan = releasePlan(found, { hostname: 'https://ela.example.com/', prefixes: ['/api', '/ws'] })
    expect(plan.app).toEqual({ port: 8100, containerPort: 8100, volumePath: '/db', healthCheck: '/api/health' })
    expect(plan.variables.map(r => r.key).sort()).toEqual(
      ['DATABASE_URL', 'ENCRYPTION_KEY', 'FRONTIER_APP_URL', 'JOBS_PATH', 'NODE_ENV', 'SA_URL', 'SYNC_PATH'])
    expect(plan.variables.find(r => r.key === 'FRONTIER_APP_URL')).toEqual({ key: 'FRONTIER_APP_URL', value: 'https://ela.example.com' })
    expect(plan.web).toBe(true)
    expect(plan.domain).toEqual({ hostname: 'ela.example.com', on: 'web', routes: ['/api', '/ws'] })
    expect(plan.asked).toEqual([])
    expect(plan.empty).toBe(false)
  })

  test('without web/, the Domain is this App\'s and nothing is routed', () => {
    const plan = releasePlan(run(), { hostname: 'ela.example.com' })
    expect(plan.web).toBe(false)
    expect(plan.domain).toEqual({ hostname: 'ela.example.com', on: 'api', routes: [] })
  })

  test('without a hostname the mechanical writes stand and the rest is named as waiting', () => {
    const plan = releasePlan(found, {})
    expect(plan.domain).toBeNull()
    expect(plan.variables.some(r => r.key === 'FRONTIER_APP_URL')).toBe(false)
    expect(plan.asked).toEqual(['Domain', 'FRONTIER_APP_URL'])
    expect(plan.app.port).toBe(8100)
  })

  test('a settled App plans nothing', () => {
    const plan = releasePlan(run({ app: SETTLED, variables: ANSWERED }), { hostname: 'ela.example.com' })
    expect(plan.empty).toBe(true)
  })
})

describe('site/ fronts the hostname in an app with no web/ (halofall)', () => {
  // db/ + api/ + site/: the prerendered site is the front door, as web/ is.
  const SITE = { id: 's1', name: 'app', source: { kind: 'inline', surface: 'site' }, domains: [{ id: 'd1', hostname: 'orlune.example.com' }] }

  test('the plan makes a static App for site/, puts the Domain on it and routes /api and /ws back', () => {
    const found = run({ surfaces: ['site'] })
    expect(found.find(f => f.rule === 'surface-unreleased').fix).toEqual({ web: true, front: 'site' })
    const plan = releasePlan(found, { hostname: 'orlune.example.com', prefixes: ['/api', '/ws'] })
    expect(plan.web).toBe(true)
    expect(plan.front).toBe('site')
    expect(plan.domain).toEqual({ hostname: 'orlune.example.com', on: 'web', routes: ['/api', '/ws'] })
  })

  test("site/'s static App answers site/, and a web/ App does not", () => {
    const open = (siblings) => run({ surfaces: ['site'], siblings }).some(f => f.rule === 'surface-unreleased')
    expect(open([SITE])).toBe(false)
    expect(open([{ ...SITE, source: { kind: 'inline' } }])).toBe(true)
  })

  test("site/'s Domain with no route back is a route-missing finding, and a site/ App with no Domain takes it", () => {
    const half = (over) => run({ app: { ...SETTLED, domains: [], fronts: [SITE] }, variables: ANSWERED, surfaces: ['site'], siblings: [SITE], routes: [], prefixes: ['/api', '/ws'], ...over })
    expect(half().find(f => f.rule === 'route-missing').fix).toEqual({ routes: [{ domainId: 'd1', hostname: 'orlune.example.com', prefixes: ['/api', '/ws'] }] })
    const plan = releasePlan(half({ app: { ...SETTLED, domains: [], fronts: [] }, siblings: [{ ...SITE, domains: [] }] }), { hostname: 'orlune.example.com' })
    expect(plan.web).toBe(false)
    expect(plan.domain).toEqual({ hostname: 'orlune.example.com', on: 'web', webId: 's1', routes: ['/api', '/ws'] })
  })

  test('with web/ beside it, web/ is the front door and site/ is released on its own, as before', () => {
    const found = run({ surfaces: ['web', 'site'] })
    const open  = found.filter(f => f.rule === 'surface-unreleased')
    expect(open.find(f => f.title.startsWith('web/')).fix).toEqual({ web: true })
    expect(open.find(f => f.title.startsWith('site/')).fix).toBeNull()
    expect(releasePlan(found, { hostname: 'ela.example.com' }).front).toBe('web')
  })
})

describe('a setup that stopped part way is finished by the next run (FJS-3529, FJS-D1599)', () => {
  // NELA after its first run failed at the first route: the App patched, its
  // Variables written, the static App and its Domain made, no route back.
  const WEB  = { id: 'w1', name: 'app', source: { kind: 'inline' }, domains: [{ id: 'd1', hostname: 'nela.awe.dev' }] }
  const HALF = { ...SETTLED, domains: [] }
  // `fronts` is Basecamp's answer on the App's detail (`FJS-D1981`), whose rule is tested there.
  const half = ({ fronts = [WEB], ...over } = {}) => run({ app: { ...HALF, fronts }, variables: ANSWERED, siblings: [WEB], routes: [], prefixes: ['/api', '/ws'], ...over })

  test('a Domain on the static App with no route to the API is a finding whose fix is the routes', () => {
    const f = half().find(f => f.rule === 'route-missing')
    expect(f.title).toContain('nela.awe.dev')
    expect(f.fix).toEqual({ routes: [{ domainId: 'd1', hostname: 'nela.awe.dev', prefixes: ['/api', '/ws'] }] })
    expect(half().some(f => f.rule === 'unrouted')).toBe(false)
  })

  test('the plan writes only the route that is missing, and nothing else', () => {
    const plan = releasePlan(half({ routes: [{ domainId: 'd1', appId: 'a1', pathPrefix: '/api' }] }), {})
    expect(plan.routes).toEqual([{ domainId: 'd1', hostname: 'nela.awe.dev', prefixes: ['/ws'] }])
    expect(plan.app).toEqual({})
    expect(plan.variables).toEqual([])
    expect(plan.empty).toBe(false)
  })

  test('a Domain routed to another App is that App\'s front door, and a routed one is quiet', () => {
    expect(half({ fronts: [], routes: [{ domainId: 'd1', appId: 'other', pathPrefix: '/api' }] }).some(f => f.rule === 'route-missing')).toBe(false)
    const routed = [{ domainId: 'd1', appId: 'a1', pathPrefix: '/api' }, { domainId: 'd1', appId: 'a1', pathPrefix: '/ws/' }]
    expect(releasePlan(half({ routes: routed }), {}).empty).toBe(true)
  })

  test('a static App made with no Domain yet takes the Domain, routed back here', () => {
    const plan = releasePlan(half({ fronts: [], siblings: [{ ...WEB, domains: [] }] }), { hostname: 'nela.awe.dev' })
    expect(plan.web).toBe(false)
    expect(plan.domain).toEqual({ hostname: 'nela.awe.dev', on: 'web', webId: 'w1', routes: ['/api', '/ws'] })
  })

  test('a Variable the App already holds is never written again, even when its value is the finding', () => {
    const f = run({ variables: [v('NODE_ENV', 'development')] }).find(f => f.rule === 'node-env')
    expect(f.fix.variables).toEqual([])
  })
})

// FJS-4465: capture's API imported mesa/render with happy-dom undeclared; the
// linked workspace resolved it and the container exited at start on chartered.
describe('peer-undeclared: an optional peer the API loads is asked before the build', () => {
  const app = (pkg, files) => {
    const root = mkdtempSync(join(tmpdir(), 'release-peer-'))
    for (const [path, text] of Object.entries({ 'package.json': JSON.stringify(pkg), ...files })) {
      mkdirSync(join(root, dirname(path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..', '..', 'mesa'), join(root, 'node_modules', '@frontierjs', 'mesa'))
    return root
  }
  const graded = (root) => {
    try { return run({ peers: gatherReleaseInputs(root).peers }).filter(f => f.rule === 'peer-undeclared') }
    finally { rmSync(root, { recursive: true, force: true }) }
  }
  const RENDER = "import { renderFile, wrapPage } from '@frontierjs/mesa/render'\n"

  test('the real mesa/render with happy-dom undeclared is an error naming the file', () => {
    const found = graded(app({}, { 'api/src/share/routes.ts': RENDER }))
    expect(found.map(f => f.level)).toEqual(['error'])
    expect(found[0].detail).toMatch(/^api\/src\/share\/routes\.ts:1 .*happy-dom/)
  })

  test('declared under dependencies, it is quiet', () => {
    expect(graded(app({ dependencies: { 'happy-dom': '*' } }, { 'api/src/share/routes.ts': RENDER }))).toEqual([])
  })

  test("a test's import is fli check's, not the release's", () => {
    expect(graded(app({}, { 'api/test/share.test.ts': RENDER }))).toEqual([])
  })

  test('the SSH door asks it before the lock', () => {
    const step = readFileSync(new URL('../commands/deploy/_steps-docker/01-preflight.md', import.meta.url), 'utf8')
    expect(step.indexOf('undeclaredPeers(')).toBeGreaterThan(-1)
    expect(step.indexOf('undeclaredPeers(')).toBeLessThan(step.indexOf('acquireLock('))
  })
})

// FJS-4071: the image's db:migrate refused a history that no longer built the
// schema, on the box, after the build and the upload had been paid for.
describe('migration-history: the history is asked before the build', () => {
  const THING = 'model Thing {\n  id Int @id\n  name String\n}\n'
  const BUILT = 'CREATE TABLE IF NOT EXISTS "thing" (\n  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,\n  "name" TEXT NOT NULL\n) STRICT;\n'
  const app = (files, { litestone = true } = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'release-history-'))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, dirname(path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    if (litestone) {
      mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
      symlinkSync(join(import.meta.dir, '..', '..', 'litestone'), join(root, 'node_modules', '@frontierjs', 'litestone'))
    }
    return root
  }
  const graded = (root) => {
    try { return run({ migrations: gatherReleaseInputs(root).migrations }) }
    finally { rmSync(root, { recursive: true, force: true }) }
  }

  test('a schema the migrations do not build is an error naming the gap', () => {
    const found = graded(app({
      'db/schema.lite': THING + 'model Extra {\n  id Int @id\n}\n',
      'db/migrations/20260101000000_init.sql': BUILT,
    }))
    const f = found.find(f => f.rule === 'migration-history')
    expect(f.level).toBe('error')
    expect(f.detail).toContain('Extra')
  })

  test('a history that builds the schema is no finding', () => {
    const found = graded(app({ 'db/schema.lite': THING, 'db/migrations/20260101000000_init.sql': BUILT }))
    expect(found.filter(f => f.rule === 'migration-history')).toEqual([])
    expect(found.filter(f => f.title.includes('migration history'))).toEqual([])
  })

  test('an app with no schema has no history to ask about', () => {
    const found = graded(app({ 'api/package.json': '{}' }, { litestone: false }))
    expect(found.filter(f => f.title.includes('migration history'))).toEqual([])
  })

  test('a history nothing could replay says so rather than passing', () => {
    const found = graded(app({ 'db/schema.lite': THING }, { litestone: false }))
    const f = found.find(f => f.rule === 'unreadable' && f.title.includes('migration history'))
    expect(f.level).toBe('warn')
    expect(f.detail).toContain('litestone')
  })
})

// FJS-4102: fli deploy's SSH door shipped the same history basecamp:deploy
// refused. The step asks the verdict of the one rule, before the lock.
describe('migration-history: the SSH door asks the same rule', () => {
  const THING = 'model Thing {\n  id Int @id\n  name String\n}\n'
  const BUILT = 'CREATE TABLE IF NOT EXISTS "thing" (\n  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,\n  "name" TEXT NOT NULL\n) STRICT;\n'
  const app = (files, { litestone = true } = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'deploy-history-'))
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, dirname(path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    if (litestone) {
      mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
      symlinkSync(join(import.meta.dir, '..', '..', 'litestone'), join(root, 'node_modules', '@frontierjs', 'litestone'))
    }
    return root
  }
  const asked = (root) => {
    try { return migrationHistoryVerdict(root) }
    finally { rmSync(root, { recursive: true, force: true }) }
  }

  test('a schema the migrations do not build refuses, naming the gap', () => {
    const v = asked(app({ 'db/schema.lite': THING + 'model Extra {\n  id Int @id\n}\n', 'db/migrations/20260101000000_init.sql': BUILT }))
    expect(v.errors.join('\n')).toContain('Extra')
    expect(v.warnings).toEqual([])
  })

  test('a history that builds the schema is quiet', () => {
    expect(asked(app({ 'db/schema.lite': THING, 'db/migrations/20260101000000_init.sql': BUILT }))).toEqual({ errors: [], warnings: [] })
  })

  test('an app with no schema has nothing to ask', () => {
    expect(asked(app({ 'api/package.json': '{}' }, { litestone: false }))).toEqual({ errors: [], warnings: [] })
  })

  test('a rule that could not ask warns rather than passing silently', () => {
    const v = asked(app({ 'db/schema.lite': THING }, { litestone: false }))
    expect(v.errors).toEqual([])
    expect(v.warnings.join('\n')).toContain('litestone')
  })

  test('the pipeline asks it before the lock', () => {
    const step = readFileSync(new URL('../commands/deploy/_steps-docker/01-preflight.md', import.meta.url), 'utf8')
    expect(step).toContain('migrationHistoryVerdict(')
    expect(step.indexOf('migrationHistoryVerdict(')).toBeLessThan(step.indexOf('acquireLock('))
  })
})
