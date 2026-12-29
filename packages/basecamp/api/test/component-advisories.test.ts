/**
 * component-advisories.test.ts — a machine running a version with a published
 * advisory fails `patch.component-advisories`, and a source that did not answer
 * never reads as clean (IDEAS/server-posture.md Phase 7).
 *
 * The answers are recorded (`fixtures/component-advisories.json`) and served by
 * a stand-in on a port, so the whole path runs — conduit, the hold, the match,
 * the grade, a signed report — with nothing live. `verify:advisories` is the
 * half that asks the real sources.
 */

import { test, expect, describe, beforeAll, afterAll, setSystemTime } from 'bun:test'
import { join }        from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir }      from 'node:os'
import { ensureCert }  from '@frontierjs/outpost/cert'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { generateSigningKeys, signRequest } from '@frontierjs/toolbelt/signature'
import { GatePlugin }  from '@frontierjs/litestone'
import { basecampGateLevel } from '../src/core/gate.ts'
import { buildBasecampApp }  from '../src/app.ts'
import { grantsFor }         from '../src/core/capabilities.ts'
import { ANSWER_MAX_AGE_MS, checkComponents } from '../src/core/dependencies.ts'
import { declaredFor, gradePosture } from '../src/domain/host/posture.ts'
import type { VersionsReading } from '../src/domain/host/components.ts'
import RECORDED from './fixtures/component-advisories.json'

const github  = RECORDED.github  as Record<string, any[]>
const osv     = RECORDED.osv     as Record<string, string[]>
const records = RECORDED.records as Record<string, any>

// What an Outpost released before Phase 7 sends, and still does.
const OLD   = { docker: '29.10.2', caddy: '2.11.9', bun: '1.4.5' }
const FULL  = { ...OLD, runc: '1.5.3', containerd: '2.4.2', litestream: '0.5.2', sqlite: '3.54.1', bun_containers: [] }

let mode: 'up' | 'down' | 'stalled' = 'up'
let asked: string[] = []
const kept: Record<string, string | undefined> = {}
let upstream: any

beforeAll(() => {
  upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url)
      asked.push(pathname)
      if (mode === 'down')    return new Response('down', { status: 403 })
      if (mode === 'stalled') await Bun.sleep(1_000)
      const repo = /^\/repos\/(.+)\/security-advisories$/.exec(pathname)?.[1]
      if (repo) return Response.json(github[repo])
      if (pathname.startsWith('/v1/vulns/')) return Response.json(records[pathname.slice(10)])
      const { queries } = await req.json() as any
      return Response.json({ results: queries.map((q: any) => {
        const ids = osv[`${q.package.name}@${q.version}`] ?? []
        return ids.length ? { vulns: ids.map(id => ({ id })) } : {}
      }) })
    },
  })
  for (const key of ['OSV_API_URL', 'GITHUB_ADVISORIES_URL']) {
    kept[key] = process.env[key]
    process.env[key] = `http://localhost:${upstream.port}`
  }
})

afterAll(() => {
  upstream?.stop(true)
  for (const [key, was] of Object.entries(kept)) {
    if (was === undefined) delete process.env[key]
    else process.env[key] = was
  }
})

/** An app with nothing but the send the lookup takes, and so a hold of its own. */
const standIn = () => ({ conduit: { send: async ({ method, path, body }: any) => {
  const r = await fetch(`http://localhost:${upstream.port}${path}`, { method, body: body ? JSON.stringify(body) : undefined })
  return r.ok ? { data: await r.json() } : { error: { kind: 'forbidden', message: String(r.status) }, meta: { status: r.status } }
} } }) as any

async function grade(versions: VersionsReading | null | undefined, app = standIn(), opts = {}) {
  const now = Date.now()
  const components = await checkComponents(app, versions, opts)
  return gradePosture({ versions }, declaredFor({ sshPort: 22, apps: [] }), { at: now, now, components })
    .find(c => c.id === 'patch.component-advisories')!
}

describe('patch.component-advisories', () => {
  test('a vulnerable component fails, with its advisory, that advisory\'s severity and the release that fixes it', async () => {
    const c = await grade({ ...FULL, docker: '29.9.3', bun: '1.4.4' })
    expect(c.ok).toBe(false)
    expect(c.message).toContain('Docker Engine 29.9.3 has GHSA-vfmq-r373-x89f (medium, fixed in 29.10.1)')
    expect(c.message).toContain('Bun 1.4.4 has GHSA-p268-p2w7-qr8x (high, fixed in 1.4.5)')
    expect(c.severity).toBe('high')
    expect((await grade({ ...FULL, docker: '29.9.3' })).severity).toBe('medium')
    // The high one is read first.
    expect(c.message.indexOf('Bun')).toBeLessThan(c.message.indexOf('Docker'))
    expect(c.fix).toContain('docker-ce')
    expect(c.fix).toContain('Re-enroll')
    expect(c.components!.find(x => x.id === 'docker')!.advisories.map(a => a.id)).toEqual(['GHSA-vfmq-r373-x89f'])
  })

  test('OSV\'s two records of one flaw are one advisory, GitHub\'s', async () => {
    const c = await grade({ ...FULL, runc: '1.1.0' })
    expect(c.components!.find(x => x.id === 'runc')!.advisories).toMatchObject([{ id: 'GHSA-9493-h29p-rfm2', severity: 'high', fixedIn: '1.2.8' }])
  })

  test('clean passes, and shows SQLite without grading it', async () => {
    const c = await grade(FULL)
    expect(c.ok).toBe(true)
    expect(c.message).toContain('Docker Engine 29.10.2')
    expect(c.message).not.toContain('SQLite')
    expect(c.message).not.toContain('not reported')
    expect(c.components!.find(x => x.id === 'sqlite')).toMatchObject({ version: '3.54.1', graded: false })
  })

  test('an old Outpost\'s three versions are graded, and the rest named as not checked', async () => {
    const clean = await grade(OLD)
    expect(clean.ok).toBe(true)
    expect(clean.message).toBe('No published advisory names Bun 1.4.5, Docker Engine 29.10.2, Caddy 2.11.9; '
      + 'not reported, so not checked: runc, containerd, Litestream, Bun in containers')
    const bad = await grade({ ...OLD, docker: '29.9.3' })
    expect(bad.ok).toBe(false)
    expect(bad.message).toContain('GHSA-vfmq-r373-x89f')
  })

  test('a Bun inside a container counts, and is named by its container', async () => {
    const c = await grade({ ...FULL, bun_containers: [
      { name: 'fjs--shop', bun: '1.4.4', sqlite: '3.54.1' }, { name: 'fjs--blog', bun: '1.4.5', sqlite: '3.54.1' }, { name: 'fjs--odd', bun: null, sqlite: null },
    ] })
    expect(c.ok).toBe(false)
    expect(c.message).toContain('Bun 1.4.4 (fjs--shop) has GHSA-p268-p2w7-qr8x')
    expect(c.message).toContain('could not be read on the machine: Bun in fjs--odd')
    expect(c.components!.find(x => x.id === 'bun' && x.version === '1.4.5')!.where).toEqual(['this machine', 'fjs--blog'])
  })

  test('no reading at all is unknown', async () => {
    for (const none of [null, undefined, {}, { docker: null, caddy: null, bun: null }])
      expect((await grade(none)).ok).toBe('unknown')
    const now = Date.now()
    const unasked = gradePosture({ versions: OLD }, declaredFor({ sshPort: 22, apps: [] }), { at: now, now })
    expect(unasked.find(c => c.id === 'patch.component-advisories')!.ok).toBe('unknown')
  })

  test('a version the machine could not read is unknown, so it never closes a finding; no Litestream is not one', async () => {
    const c = await grade({ ...OLD, bun: null })
    expect(c.ok).toBe('unknown')
    expect(c.message).toContain('could not be read on the machine: Bun')
    expect((await grade({ ...FULL, bun_containers: null })).ok).toBe('unknown')
    expect((await grade({ ...FULL, litestream: null })).ok).toBe(true)
  })

  test('a version that is not one is unknown, never clean', async () => {
    const c = await grade({ ...OLD, docker: 'library-import' })
    expect(c.ok).toBe('unknown')
    expect(c.message).toContain('Docker Engine library-import: its version could not be read')
  })
})

describe('a source that does not answer', () => {
  test('is unknown when it fails, and a known advisory still fails beside it', async () => {
    mode = 'down'
    const app = standIn()
    try {
      const c = await grade(FULL, app)
      expect(c.ok).toBe('unknown')
      expect(c.message).toContain('GitHub did not answer for moby/moby')
      expect(c.message).toContain('OSV did not answer')
    } finally { mode = 'up' }

    const half = { conduit: { send: async (req: any) => req.path.startsWith('/v1/')
      ? { error: { kind: 'timeout', message: 'osv' } } : standIn().conduit.send(req) } } as any
    const c = await grade({ ...OLD, docker: '29.9.3' }, half)
    expect(c.ok).toBe(false)
    expect(c.message).toContain('GHSA-vfmq-r373-x89f')
    expect(c.message).toContain('Caddy 2.11.9: OSV did not answer')
  })

  test('an answer that is not one result per query is no answer', async () => {
    const app = { conduit: { send: async () => ({ data: {} }) } } as any
    expect((await grade(OLD, app)).ok).toBe('unknown')
  })

  test('is unknown at the deadline when it is slow, and the next report reads what it said', async () => {
    mode = 'stalled'
    const app = standIn()
    try {
      const t = performance.now()
      const c = await grade(OLD, app, { timeoutMs: 50 })
      expect(performance.now() - t).toBeLessThan(800)
      expect(c.ok).toBe('unknown')
      expect(c.message).toContain('no answer within 0.05 s')
    } finally { mode = 'up' }
    expect((await grade(OLD, app)).ok).toBe(true)
  })

  test('fifty machines ask once; an hour later it is asked again, and a failed refresh is not the old clean answer', async () => {
    const app = standIn()
    asked = []
    await Promise.all(Array.from({ length: 50 }, () => grade(OLD, app)))
    expect(asked.sort()).toEqual(['/repos/moby/moby/security-advisories', '/repos/oven-sh/bun/security-advisories', '/v1/querybatch'])

    setSystemTime(new Date(Date.now() + ANSWER_MAX_AGE_MS + 1_000))
    mode = 'down'
    try { expect((await grade(OLD, app)).ok).toBe('unknown') } finally { mode = 'up'; setSystemTime() }
    expect(asked).toHaveLength(6)
  })
})

// ─── a signed report ──────────────────────────────────────────────────────

describe('a signed report', () => {
  let env: any, machine: any, owner: any, admin: any, KEY: string

  beforeAll(async () => {
    env = await createTestEnv({
      schema: join(import.meta.dir, '..', '..', 'db', 'schema.lite'), migrations: join(import.meta.dir, '..', '..', 'db', 'migrations'),
      encryptionKey: '0'.repeat(64), plugins: [new GatePlugin({ getLevel: basecampGateLevel })],
      api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
    })
    const sys  = env.system
    const uniq = Math.random().toString(36).slice(2, 8)
    const acct = await sys.account.create({ data: { slug: `adv-${uniq}`, displayName: 'Adv' } })
    const user = await sys.user.create({ data: { email: `adv-${uniq}@x.co`, accountId: acct.id } })
    const ws   = await sys.workspace.create({ data: { accountId: acct.id, name: 'Adv', slug: `adv-${uniq}` } })
    await sys.workspaceMember.create({ data: {
      workspaceId: ws.id, userId: user.id, role: 'owner', capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString(),
    } })
    owner = sessionContext({ id: user.id, workspaceId: ws.id })
    const root = await sys.user.create({ data: { email: `root-${uniq}@x.co`, accountId: acct.id, isSystemAdmin: true } })
    admin = sessionContext({ id: root.id, isSystemAdmin: true } as any)
    machine = await sys.server.create({ data: { workspaceId: ws.id, name: 'box-01', slug: `b-${uniq}`, status: 'pending' } })

    const { mintEnrollToken, hashEnrollToken } = await import('../src/providers/compute/enrollment.ts')
    const token = mintEnrollToken().token
    await sys.server.update({ where: { id: machine.id },
      data: { enrollTokenHash: hashEnrollToken(token), enrollExpiresAt: new Date(Date.now() + 60_000) } })
    const keys = await generateSigningKeys()
    const cert = ensureCert(mkdtempSync(join(tmpdir(), 'basecamp-advisory-cert-'))).cert
    await env.http.post(`/servers/${machine.id}/enroll`).send({ token, cert, publicKey: keys.publicKey })
    KEY = keys.privateKey
  }, 120_000)

  afterAll(async () => { await env?.close?.() })

  async function report(versions: VersionsReading) {
    const body = { server_id: machine.id, at: new Date().toISOString(), readings: { versions } }
    const req  = env.http.post('/serverPostures').set('x-service-method', 'report')
    const head = await signRequest({
      privateKey: KEY, method: 'POST', path: '/serverPostures', serviceMethod: 'report', body: JSON.stringify(body),
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    })
    for (const [k, v] of Object.entries(head)) req.set(k, v)
    return req.send(body)
  }
  const control = (view: any) => view.controls.find((c: any) => c.id === 'patch.component-advisories')

  test('is stored when every source is down, with the control unknown', async () => {
    mode = 'down'
    try { expect((await report(OLD)).status).toBeLessThan(300) } finally { mode = 'up' }
    const [row] = await env.system.serverPosture.findMany({ where: { serverId: machine.id } })
    expect(control(row).ok).toBe('unknown')
    expect(await env.system.serverEvent.findMany({ where: { serverId: machine.id, kind: 'postureFailed' } })).toEqual([])
  })

  test('naming a vulnerable version fails on the server, the fleet and Basecamp\'s own box, and says so once', async () => {
    // Past the hold on the failure above, which is the app's and not this file's to clear.
    setSystemTime(new Date(Date.now() + 6 * 60_000))
    try {
      expect((await report({ ...OLD, docker: '29.9.3' })).status).toBeLessThan(300)
      expect((await report({ ...OLD, docker: '29.9.3' })).status).toBeLessThan(300)

      const events = await env.system.serverEvent.findMany({ where: { serverId: machine.id, kind: 'postureFailed' } })
      expect(events).toHaveLength(1)
      expect(events[0].message).toContain('GHSA-vfmq-r373-x89f')

      const latest = await env.as(owner).service('serverPostures').call('latest', machine.id, {})
      expect(control(latest)).toMatchObject({ ok: false, components: expect.any(Array) })
      const fleet = await env.as(owner).service('serverPostures').call('fleet', undefined, {})
      expect(control(fleet.servers[0]).message).toContain('GHSA-vfmq-r373-x89f')

      const { placeHub } = await import('../src/domain/host/host-machine.ts')
      await env.system.hubConfig.create({ data: { id: 'hub' } })
      await placeHub(env.system, machine)
      const host = await env.as(admin).service('hub').call('hostPosture', undefined, {})
      expect(control(host).message).toContain('GHSA-vfmq-r373-x89f')
    } finally { setSystemTime() }
  })
})
