// ─── deploy-putback.test.js — what a refused or failed release leaves behind ──
// `docker.deploy`, `reconcile` and `repoint` over the swap cases' fake daemon,
// and `/deploy` through a real `createIngress` over a fake Caddy: the
// containers, the stayed-down mark and the routes after a release that did not
// go live.

import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { signRequest, generateSigningKeys } from '@frontierjs/toolbelt/signature'
import { createDocker } from '../src/docker.js'
import { createIngress } from '../src/ingress.js'
import { createOutpostServer } from '../src/server.js'
import { createSwap } from '../src/swap.js'
import { fakeDaemon, runArgv } from './fixtures/swap-cases.js'

const NAME = 'fjs--acme-prod-web-app-1'
const FAST = { attempts: 1, intervalMs: 0, settleMs: 0 }

const made = []
const dir = () => { const d = mkdtempSync(join(tmpdir(), 'outpost-putback-')); made.push(d); return d }
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }) })

function box(initial = {}, { missing = [], refuses = [] } = {}) {
  const d = fakeDaemon(initial, { refuses })
  const state = { refuse: null }
  const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
  const run = async (argv) => {
    if (argv[1] === 'ps') {
      const names = [...d.box.keys()]
      if (argv.some(a => a.includes('\t'))) return ok(names.map(n => `${n}\tapp-1`).join('\n'))
      if (argv.some(a => a.startsWith('label=fjs.copy'))) return ok('')
      if (argv.includes('label=fjs.app')) return ok(names.map(() => 'app-1').join('\n'))
      return ok(names.join('\n'))
    }
    if (argv.includes('{{json .Config.User}}')) return ok('""\n')
    if (argv[1] === 'image' && argv[2] === 'inspect') {
      if (missing.includes(argv[argv.length - 1])) return { exitCode: 1, stdout: '', stderr: 'No such image' }
      return ok('sha256:' + 'ab'.repeat(32) + '\n')
    }
    if (state.refuse?.(argv)) return { exitCode: 1, stdout: '', stderr: 'refused' }
    return d.argv(argv)
  }
  // A health path answers by the image of the one running container.
  const fetch = async () => {
    const on = [...d.box.values()].find(c => c.running)
    return new Response('', { status: on && on.image !== 'img:sick' ? 200 : 500 })
  }
  return { d, state, docker: createDocker({ appsDir: dir(), run, fetch, health: FAST }) }
}

const release = (image, extra = {}) => ({
  appId: 'app-1', project: 'acme', environment: 'prod', appSlug: 'web', image,
  port: 7300, config: { healthCheck: '/health' }, ...extra,
})

describe('an app a non-additive release left stopped (FJS-D2044)', () => {
  async function stayedDown(opts) {
    const b = box({ [NAME]: { image: 'img:old', running: true } }, opts)
    const err = await b.docker.deploy(release('img:sick', { pivot: 'contract' })).catch(e => e)
    expect(err.stayedDown).toBe(true)
    expect([...b.d.box.keys()]).toEqual([`${NAME}_replaced`])
    return b
  }
  const oldRunning = (b) => [...b.d.box.values()].some(c => c.image === 'img:old' && c.running)

  test('stays stopped across a restart', async () => {
    const b = await stayedDown()
    expect(await b.docker.reconcile({ log: {} })).toEqual({ restored: [] })
    expect(oldRunning(b)).toBe(false)
  })

  for (const [label, next, said] of [
    ['a rollback to an image not held', release('img:gone', { rollback: true }), /not on this machine/],
    ['a bad env name', release('img:new', { config: { env: { 'bad name': '1' } } }), /not a variable name/],
  ]) {
    test(`stays stopped across a restart after a deploy refused for ${label}`, async () => {
      const b = await stayedDown({ missing: ['img:gone'] })
      await expect(b.docker.deploy(next)).rejects.toThrow(said)
      expect(await b.docker.reconcile({ log: {} })).toEqual({ restored: [] })
      expect(b.d.box.get(`${NAME}_replaced`)?.running).toBe(false)
    })
  }

  // No verdict: with nothing live, `docker.pivot` has no schema to compare with.
  for (const [label, image, extra] of [
    ['is unhealthy',          'img:sick',   { pivot: null }],
    ['does not start',        'img:broken', { pivot: null }],
    ['is a failed rollback',  'img:sick',   { rollback: true }],
  ]) {
    test(`stays stopped, however often, when a later release ${label}`, async () => {
      const b = await stayedDown()
      for (let i = 0; i < 2; i++) {
        const err = await b.docker.deploy(release(image, extra)).catch(e => e)
        expect(err.stayedDown).toBe(true)
        expect(err.message).toContain(`left ${NAME}_replaced stopped, so it stays stopped`)
        expect(oldRunning(b)).toBe(false)
        expect([...b.d.box.keys()]).toEqual([`${NAME}_replaced`])
      }
      expect(await b.docker.reconcile({ log: {} })).toEqual({ restored: [] })
    })
  }

  test('a later release that cannot stop it leaves it under its set-aside name', async () => {
    const b = await stayedDown()
    b.state.refuse = (argv) => argv[1] === 'stop'
    await expect(b.docker.deploy(release('img:sick'))).rejects.toThrow('docker stop failed')
    expect([...b.d.box.keys()]).toEqual([`${NAME}_replaced`])
  })

  test('is replaced by a release that serves, and the next failure puts that one back', async () => {
    const b = await stayedDown()
    await b.docker.deploy(release('img:new'))
    expect([...b.d.box.keys()]).toEqual([NAME])
    const err = await b.docker.deploy(release('img:sick')).catch(e => e)
    expect(err.restored).toBe(true)
    expect(b.d.box.get(NAME)).toMatchObject({ image: 'img:new', running: true })
  })

  test('docker.pivot reaches no verdict with no live container', async () => {
    const b = box({ [`${NAME}_replaced`]: { image: 'img:old', running: false } })
    expect((await b.docker.pivot({ appId: 'app-1', image: 'img:new' })).verdict).toBeNull()
  })
})

describe('a start-first killed after its route moved, then a machine restart', () => {
  async function after(initial) {
    const b = box(initial)
    let dial = 49153
    const ingress = { repoint: async ({ port }) => {
      if (port === dial) return { moved: [] }
      const moved = [{ id: 'fjs-app-1', from: dial, to: port }]
      dial = port
      return { moved }
    } }
    const { restored } = await b.docker.reconcile({ log: {} })
    await b.docker.repoint({ ingress, log: {} })
    return { b, dial, restored }
  }

  test('the new release is named into place, the old one stops, and the route follows', async () => {
    const { b, dial, restored } = await after({
      [`${NAME}_replaced`]: { image: 'img:old', running: true },
      [`${NAME}_next`]:     { image: 'img:new', running: true, port: 49999 },
    })
    expect(dial).toBe(49999)
    expect(restored).toEqual([])
    expect(b.d.box.get(NAME)).toMatchObject({ image: 'img:new', running: true })
    expect(b.d.box.get(`${NAME}_replaced`)).toMatchObject({ image: 'img:old', running: false })
  })

  test('a release already under its own name is followed', async () => {
    expect((await after({ [NAME]: { image: 'img:new', running: true, port: 49999 } })).dial).toBe(49999)
  })
})

describe('the re-point pass', () => {
  async function movedWhile(holdA) {
    const ok = (stdout) => ({ exitCode: 0, stdout, stderr: '' })
    const run = async (argv) => {
      if (argv[1] !== 'ps') return ok(JSON.stringify({ '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '50000' }] }))
      if (argv.includes('label=fjs.app')) return ok('a\nb\n')
      const one = argv.find(x => x.startsWith('label=fjs.app='))
      return ok(one ? `c-${one.slice('label=fjs.app='.length)}\n` : '')
    }
    const docker = createDocker({ run, appsDir: dir() })
    let open
    const held  = holdA ? docker.exclusive('a', () => new Promise(r => { open = r })) : null
    const moved = []
    const pass  = docker.repoint({ log: {}, ingress: { repoint: async ({ appId }) => { moved.push(appId); return { moved: [] } } } })
    await Promise.race([pass, Bun.sleep(1000)])
    const seen = [...moved]
    open?.()
    await Promise.all([held, pass])
    return seen
  }

  test('skips an app whose operation is running and reaches the ones after it', async () => {
    expect(await movedWhile(true)).toEqual(['b'])
  })

  test('reaches every app with nothing running', async () => {
    expect(await movedWhile(false)).toEqual(['a', 'b'])
  })
})

describe('the health probe', () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    if (new URL(req.url).pathname === '/health') return new Response(null, { status: 302, headers: { location: '/login' } })
    return new Response('login', { status: 200 })
  } })
  afterAll(() => server.stop(true))
  const docker = createDocker({ run: async () => ({ exitCode: 0, stdout: 'true\n', stderr: '' }) })

  test('a health path that redirects to a 200 page is unhealthy', async () => {
    const out = await docker.healthCheck({ name: 'x', port: server.port, path: '/health' })
    expect(out.healthy).toBe(false)
    expect(out.reason).toContain('answered 302')
  })

  test('a health path answering 200 is healthy', async () => {
    expect((await docker.healthCheck({ name: 'x', port: server.port, path: '/login' })).healthy).toBe(true)
  })
})

describe("a failed /deploy leaves the app's routes as they were", async () => {
  const HUB     = await generateSigningKeys()
  const MACHINE = await generateSigningKeys()

  // Caddy's admin API over one object: `/config/<path>` and `/id/<id>`.
  function fakeCaddy() {
    const state = { config: { apps: { http: { servers: { ingress: { listen: [':443'], routes: [] } } } } }, writes: 0, refuse: null }
    const answer = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status })
    const fetch = async (url, { method = 'GET', body } = {}) => {
      const path = new URL(url).pathname
      const data = body ? JSON.parse(body) : undefined
      const server = state.config.apps.http.servers.ingress
      if (method !== 'GET') {
        if (state.refuse?.(method, path, data)) return answer(500, { error: 'refused' })
        state.writes++
      }
      if (path.startsWith('/id/')) {
        const at = server.routes.findIndex(r => r['@id'] === path.slice('/id/'.length))
        if (at < 0) return answer(404, { error: 'unknown object ID' })
        if (method === 'PATCH') server.routes[at] = data
        if (method === 'DELETE') server.routes.splice(at, 1)
        return answer(200)
      }
      if (path === '/config/') {
        if (method === 'POST') state.config = data
        return answer(200, state.config)
      }
      if (path === '/config/apps/http/servers/') return answer(200, state.config.apps.http.servers)
      if (path === '/config/apps/http/servers/ingress/routes') {
        if (method === 'POST') server.routes.push(data)
        if (method === 'PATCH') server.routes = data
        return answer(200, server.routes)
      }
      return answer(400, { error: `unexpected ${method} ${path}` })
    }
    return { fetch, state }
  }

  let n = 0
  function fleet(initial, opts) {
    const b = box(initial, opts)
    const caddy   = fakeCaddy()
    const ingress = createIngress({ fetch: caddy.fetch })
    const config  = { serverId: 'srv-1', signingKey: MACHINE.privateKey, hubKey: HUB.publicKey, basecampUrl: 'http://basecamp.test',
      port: 7180, version: '0.1.0', publicUrl: 'https://outpost.test:7180', heartbeatMs: 30000, reportMs: 300000, postureMs: 1e7,
      workDir: dir(), caddyAdmin: 'http://127.0.0.1:1', deployKeyDir: dir(), appsDir: dir(), releasesDir: dir() }
    const server = createOutpostServer(config, { docker: b.docker, ingress, log: { warn() {}, error() {} } })
    const deploy = async (more) => {
      const body = JSON.stringify({ app_id: 'app-1', deployment_id: 'd', project: 'acme', environment: 'prod', app_slug: 'web',
        config: { port: 7300, healthCheck: '/health' }, ...more })
      const headers = await signRequest({ privateKey: HUB.privateKey, audience: config.serverId, method: 'POST', path: '/deploy', body, timestamp: Math.floor(Date.now() / 1000), nonce: `n${++n}` })
      const res = await server.handle(new Request('http://outpost.test/deploy', { method: 'POST', headers, body }))
      return { status: res.status, body: await res.text() }
    }
    const routes = () => structuredClone(caddy.state.config.apps.http.servers.ingress.routes)
    return { ...b, caddy, ingress, deploy, routes }
  }
  const LIVE = { image: 'img:old', hosts: ['a.example.com'], paths: [{ host: 'shared.example.com', prefix: '/a' }],
    redirects: [{ host: 'www.example.com', to: 'https://a.example.com' }] }
  const REMOVING = ['a.example.com', 'www.example.com', 'shared.example.com/a']

  async function live(opts) {
    const f = fleet({}, opts)
    expect((await f.deploy(LIVE)).status).toBe(200)
    return { ...f, before: f.routes(), logs: structuredClone(f.caddy.state.config.apps.http.servers.ingress.logs) }
  }

  for (const [label, second] of [
    ['no hosts',                       { image: 'img:sick',   hosts: [] }],
    ['another host',                   { image: 'img:sick',   hosts: ['b.example.com'] }],
    ['another host and never starts',  { image: 'img:broken', hosts: ['b.example.com'] }],
    ['a refused env name',             { image: 'img:new',    hosts: ['b.example.com'], config: { port: 7300, env: { 'bad name': '1' } } }],
  ]) {
    test(`with ${label}`, async () => {
      const f = await live()
      expect((await f.deploy({ removing: REMOVING, ...second })).status).not.toBe(200)
      expect(f.d.box.get(NAME)).toMatchObject({ image: 'img:old', running: true })
      expect(f.routes().sort((x, y) => x['@id'].localeCompare(y['@id']))).toEqual(f.before.sort((x, y) => x['@id'].localeCompare(y['@id'])))
      expect(f.caddy.state.config.apps.http.servers.ingress.logs).toEqual(f.logs)
    })
  }

  test('and with the same hosts the put-back writes nothing', async () => {
    const f = await live()
    // The second release settles the access log the first one started.
    expect((await f.deploy(LIVE)).status).toBe(200)
    const writes = f.caddy.state.writes
    expect((await f.deploy({ ...LIVE, image: 'img:sick' })).status).not.toBe(200)
    expect(f.routes()).toEqual(f.before)
    // The release's own route call sends every route again; the put-back adds none.
    const sent = f.caddy.state.writes - writes
    expect((await f.deploy({ ...LIVE, image: 'img:new' })).status).toBe(200)
    expect(f.caddy.state.writes - writes - sent).toBe(sent)
  })

  test('dialing the port the old container came back on', async () => {
    const f = await live()
    Object.assign(f.d.box.get(NAME), { port: 49153, picked: true })
    await f.ingress.repoint({ appId: 'app-1', port: 49153 })
    expect((await f.deploy({ image: 'img:sick', hosts: [], removing: REMOVING })).status).not.toBe(200)
    expect(f.d.box.get(NAME).port).toBe(49154)
    expect(f.routes().map(r => r['@id'])).toContain('fjs-app-1')
    expect(await f.ingress.dialed({ appId: 'app-1' })).toEqual([49154])
  })

  test('but a route pushed while the release was failing is kept', async () => {
    const f = await live()
    const health = f.docker.deploy
    f.docker.deploy = async (args) => {
      await f.ingress.route({ appId: 'app-1', hosts: ['b.example.com', 'c.example.com'], port: 7300 })
      return health(args)
    }
    expect((await f.deploy({ image: 'img:sick', hosts: ['b.example.com'], removing: REMOVING })).status).not.toBe(200)
    expect(f.routes()[0].match).toEqual([{ host: ['b.example.com', 'c.example.com'] }])
  })

  test('but a release left serving keeps the routes it was given', async () => {
    const f = await live()
    f.docker.deploy = async () => { throw Object.assign(new Error('it keeps serving'), { serving: true }) }
    expect((await f.deploy({ image: 'img:new', hosts: ['b.example.com'], removing: REMOVING })).status).not.toBe(200)
    expect(f.routes().map(r => r.match[0].host[0])).toEqual(['b.example.com'])
  })

  test('when Caddy fails part way through the release\'s first route write', async () => {
    const f = await live()
    f.caddy.state.refuse = (method, path) => method === 'DELETE' && path.endsWith('-redirects')
    const failed = await f.deploy({ image: 'img:new', hosts: ['b.example.com'], removing: REMOVING })
    expect(failed.body).toContain('removing fjs-app-1-redirects')
    expect(f.routes().find(r => r['@id'] === 'fjs-app-1').match).toEqual([{ host: ['a.example.com'] }])
    expect(f.routes().map(r => r['@id']).sort()).toEqual(f.before.map(r => r['@id']).sort())
    expect(f.d.box.get(NAME)).toMatchObject({ image: 'img:old', running: true })
  })

  test('and a put-back Caddy refuses is said beside the release\'s own error', async () => {
    const f = await live()
    f.caddy.state.refuse = (method, path, data) => data?.match?.[0]?.host?.[0] === 'a.example.com'
    const failed = await f.deploy({ image: 'img:sick', hosts: ['b.example.com'], removing: REMOVING })
    expect(failed.body).toContain('is not healthy')
    expect(failed.body).toContain("routes were not put back as they were")
  })
})

// The search and restore scripts run for real, each volume a temp directory.
describe('a failed contract puts every database back (FJS-D2044)', () => {
  const COPY = '2026-11-08T12-00-05.000Z'

  async function failContract(volumes, { breaks = null } = {}) {
    const roots = volumes.map(() => dir())
    const paths = volumes.flatMap((dbs, i) => dbs.map(db => join(roots[i], db)))
    for (const path of paths) {
      mkdirSync(join(dirname(path), 'pre-migrate'), { recursive: true })
      writeFileSync(path, 'migrated')
      writeFileSync(join(dirname(path), 'pre-migrate', `${path.split('/').pop()}--${COPY}.db`), 'before')
    }
    const d = fakeDaemon({ app: { image: 'img:old', running: true } })
    const run = async (argv) => {
      const at = argv.indexOf('-c')
      if (argv[1] !== 'run' || at < 0) return d.argv(argv)
      const mounts = argv.flatMap(a => /^type=bind,src=(.*),dst=(.*)$/.exec(a)?.slice(1).reverse() ?? [])
      const table  = []
      for (let i = 0; i < mounts.length; i += 2) table.push([mounts[i], mounts[i + 1]])
      table.sort((a, b) => b[0].length - a[0].length)
      const local = a => table.reduce((out, [dst, src]) => out.replaceAll(dst, src), a)
      if (breaks && argv.at(-1).endsWith(breaks)) return { exitCode: 1, stdout: '', stderr: 'cp: disk full' }
      const sh = Bun.spawnSync(['sh', '-c', ...argv.slice(at + 1).map(local)])
      // The daemon answers container paths, so the host ones go back.
      const stdout = table.reduce((out, [dst, src]) => out.replaceAll(`${src}/`, `${dst}/`), String(sh.stdout))
      return { exitCode: sh.exitCode, stdout, stderr: String(sh.stderr) }
    }
    const swap = createSwap({ run, find: async () => d.find(), health: async ({ name }) => d.healthOf(name) })
    const copies = { volume: roots[0], volumes: roots.slice(1), image: 'img:sick' }
    const err = await swap.stopFirst({ name: 'app', argv: runArgv('app', 'img:sick'), port: 7300, pivot: 'contract', copies }).catch(e => e)
    return { err, d, roots, left: paths.filter(path => readFileSync(path, 'utf8') !== 'before') }
  }

  for (const [label, volumes] of [
    ['at the root of the data volume', [['main.db', 'second.db']]],
    ['in a subfolder', [['main.db', 'sub/second.db']]],
    ['in another volume the app mounts', [['main.db'], ['other.db', 'deep/er/third.db']]],
  ]) {
    test(`restores databases ${label}`, async () => {
      const { err, left } = await failContract(volumes)
      expect(err.restored).toBe(true)
      expect(left).toEqual([])
    })
  }

  test('one database that cannot be restored leaves the app down and is named', async () => {
    const { err, d, roots } = await failContract([['main.db'], ['other.db']], { breaks: '/other.db' })
    expect(err.stayedDown).toBe(true)
    expect(err.message).toContain(`restoring the copy of ${roots[1]}/other.db failed`)
    expect(d.box.get('app_replaced').running).toBe(false)
  })

  test('a search that fails leaves the app down', async () => {
    const d = fakeDaemon({ app: { image: 'img:old', running: true } })
    const run = async (argv) => argv.at(-1).startsWith('find ') ? { exitCode: 1, stdout: '', stderr: 'find: I/O error' } : d.argv(argv)
    const swap = createSwap({ run, find: async () => d.find(), health: async ({ name }) => d.healthOf(name) })
    const err = await swap.stopFirst({ name: 'app', argv: runArgv('app', 'img:sick'), port: 7300, pivot: 'contract', copies: { volume: '/data', image: 'img:sick' } }).catch(e => e)
    expect(err.stayedDown).toBe(true)
    expect(err.message).toContain('searching the volumes for copies failed')
  })
})
