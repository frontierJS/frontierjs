// What a route write and the doors beside it do when Caddy fails, when the two
// deploy doors meet on a hostname, and when two requests for one app overlap.
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { signRequest, generateSigningKeys } from '@frontierjs/toolbelt/signature'
import { createOutpostServer } from '../src/server.js'
import { createIngress } from '../src/ingress.js'
import { createDocker } from '../src/docker.js'

function fakeCaddy(initial = null) {
  let config = structuredClone(initial)
  let rev    = 0
  let racer  = null
  const asked = []
  const loads = []
  const routes = () => config?.apps?.http?.servers?.ingress?.routes
  const answer = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status })
  const fetch = async (url, init = {}) => {
    const { method = 'GET', headers = {} } = init
    const path = new URL(url).pathname
    if (method !== 'GET' && headers['if-match'] !== undefined && racer?.times > 0) { racer.times--; racer.fn(config); rev++ }
    if (headers['if-match'] !== undefined && !headers['if-match'].endsWith(` ${rev}"`)) {
      asked.push(`${method} ${path} 412`)
      return answer(412, { error: 'If-Match header did not match' })
    }
    const reply = await handle(url, init)
    if (method !== 'GET') { if (reply.status < 300) rev++; return reply }
    return new Response(await reply.text(), { status: reply.status, headers: { etag: `"${path} ${rev}"` } })
  }
  const handle = async (url, { method = 'GET', body, headers = {} } = {}) => {
    const path = new URL(url).pathname
    asked.push(`${method} ${path}`)
    const data = body ? JSON.parse(body) : undefined
    const id   = path.startsWith('/id/') ? path.slice(4) : null
    const at   = id ? routes()?.findIndex(r => r['@id'] === id) ?? -1 : -1
    if (method === 'GET' && path === '/config/') return answer(200, config)
    if (path === '/config/apps/http/servers/ingress/routes' && method === 'GET') return routes() ? answer(200, routes()) : answer(400, { error: 'invalid traversal path' })
    if (path === '/config/apps/http/servers/ingress/routes' && method === 'PATCH') { config.apps.http.servers.ingress.routes = data; return answer(200) }
    if (method === 'PUT' && path === '/config/apps/http/servers/ingress') {
      config ??= {}; config.apps ??= {}; config.apps.http ??= {}; config.apps.http.servers ??= {}
      config.apps.http.servers.ingress = data
      return answer(200)
    }
    if (method === 'POST' && path === '/config/apps/http/servers/ingress/routes') {
      if (!routes()) return answer(400, { error: 'invalid traversal path at: config/apps/http/servers/ingress' })
      routes().push(data)
      return answer(200)
    }
    if (method === 'POST' && path === '/config/') { if (headers['cache-control'] === 'must-revalidate') loads.push({ body: data, revalidate: true }); config = data; return answer(200) }
    if (method === 'POST' && path === '/config/logging') { config.logging = data; return answer(200) }
    if (method === 'POST' && path === '/config/apps/http/servers/ingress/logs') {
      if (!config?.apps?.http?.servers?.ingress) return answer(400, { error: 'invalid traversal path' })
      config.apps.http.servers.ingress.logs = data
      return answer(200)
    }
    if (id && at < 0) return answer(404, { error: `unknown object ID '${id}'` })
    if (method === 'PATCH') { routes()[at] = data; return answer(200) }
    if (method === 'DELETE') { routes().splice(at, 1); return answer(200) }
    return answer(400, { error: `unexpected ${method} ${path}` })
  }
  return { fetch, asked, loads, interleave: (fn, times = 1) => { racer = { fn, times } }, get config() { return config } }
}

const tmp = () => mkdtempSync(join(tmpdir(), 'outpost-routes-'))
const HUB = await generateSigningKeys()
const MACHINE = await generateSigningKeys()
const DIGEST = 'sha256:' + 'ab'.repeat(32)
const config = (extra = {}) => ({
  serverId: 'srv-1', signingKey: MACHINE.privateKey, hubKey: HUB.publicKey, version: '0', staticPort: 7200,
  workDir: tmp(), appsDir: tmp(), releasesDir: tmp(), deployKeyDir: tmp(), caddyAdmin: 'http://127.0.0.1:1', ...extra,
})
const quiet = { warn() {}, error() {}, log() {}, info() {} }

let n = 0
async function request(method, path, body, { timestamp = Math.floor(Date.now() / 1000) } = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body)
  const headers = await signRequest({ privateKey: HUB.privateKey, audience: 'srv-1', method, path, query: '', body: raw, timestamp, nonce: `rc-${Date.now()}-${++n}` })
  return () => new Request(`http://box.test${path}`, { method, headers, body: raw || undefined })
}
async function send(server, method, path, body, opts) {
  const res = await server.handle((await request(method, path, body, opts))())
  return { status: res.status, body: await res.json() }
}

const caddyWith = (routes) => fakeCaddy({ apps: { http: { servers: { ingress: { listen: [':443'], routes } } } } })
const wholeRoute = (id, host, port = 7000) => ({ '@id': id, match: [{ host: [host] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${port}` }] }], terminal: true })
const pathRoute = (id, host, prefix, port = 7000) => ({ ...wholeRoute(id, host, port), match: [{ host: [host], path: [prefix, `${prefix}/*`] }] })

/** A daemon with nothing on it unless an answer says so. */
const runner = () => {
  const calls = []
  const run = async (argv) => {
    calls.push(argv)
    if (argv.some(a => String(a).includes('{{.State.StartedAt}}')))
      return { exitCode: 0, stderr: '', stdout: argv.slice(argv.indexOf('--format') + 2).map(x => `/${x} true 2026-11-02T00:00:00Z 0 false 0\n`).join('') }
    if (argv.includes('{{.State.Running}}')) return { exitCode: 0, stdout: 'true\n', stderr: '' }
    if (argv.includes('{{json .Config.User}}')) return { exitCode: 0, stdout: '""\n', stderr: '' }
    if (argv[1] === 'image') return { exitCode: 0, stdout: DIGEST + '\n', stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  return { run, calls }
}
const FAST = { attempts: 3, intervalMs: 1, settleMs: 0 }

describe('a Caddy that does not answer', () => {
  const box = () => caddyWith([pathRoute('fjs-a-path-0', 's.test', '/api'), wholeRoute('fjs-a', 'a.test')])

  test('a Caddy that times out on unroute fails the call rather than answering removed:false', async () => {
    const caddy = box()
    const ingress = createIngress({ fetch: async () => { throw new DOMException('The operation timed out.', 'TimeoutError') } })
    const said = await ingress.unroute({ appId: 'a' }).then(v => v, () => 'threw')
    expect(said).toBe('threw')
    expect(caddy.config.apps.http.servers.ingress.routes.length).toBe(2)
  })

  test('a timeout on the second DELETE is not answered removed:false', async () => {
    const caddy = box()
    let deletes = 0
    const ingress = createIngress({ fetch: async (url, init) => {
      if (init.method === 'DELETE' && ++deletes === 2) throw new DOMException('The operation timed out.', 'TimeoutError')
      return caddy.fetch(url, init)
    } })
    const said = await ingress.unroute({ appId: 'a' }).then(v => v, () => 'threw')
    expect(caddy.config.apps.http.servers.ingress.routes.length).toBeLessThan(2)
    expect(said).not.toEqual({ removed: false })
  })

  test('control a refused connection is no Caddy, removed:false', async () => {
    const ingress = createIngress({ fetch: async () => { throw Object.assign(new Error('refused'), { code: 'ConnectionRefused' }) } })
    expect(await ingress.unroute({ appId: 'a' })).toEqual({ removed: false })
  })
})

describe('a Caddy that answers 500', () => {
  const box = () => caddyWith([pathRoute('fjs-a-path-0', 's.test', '/api'), wholeRoute('fjs-a', 'a.test')])
  const broken = (caddy) => createIngress({ fetch: async (url, init) =>
    (init.method === 'GET' && url.endsWith('/servers/ingress/routes'))
      ? new Response('{"error":"boom"}', { status: 500 }) : caddy.fetch(url, init) })

  test('unroute throws when Caddy answers 500 to the listing', async () => {
    const caddy = box()
    const said = await broken(caddy).unroute({ appId: 'a' }).then(v => v, () => 'threw')
    expect(said).toBe('threw')
  })

  test('dialed throws when Caddy answers 500 rather than saying nothing is dialed', async () => {
    expect(await broken(box()).dialed({ appId: 'a' }).then(v => v, () => 'threw')).toBe('threw')
  })

  test('control a healthy Caddy removes both routes', async () => {
    const caddy = box()
    expect(await createIngress({ fetch: caddy.fetch }).unroute({ appId: 'a' })).toEqual({ removed: true })
    expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
  })
})

describe('a hostname fli deploy serves', () => {
  const boot = () => {
    const caddy = caddyWith([wholeRoute('fli-shop-api', 'shop.test')])
    const server = createOutpostServer(config(), { log: quiet, ingress: createIngress({ fetch: caddy.fetch }),
      docker: { published: async () => ({ port: 7302, loopback: true }) } })
    return { caddy, server }
  }
  const ids = (c) => c.config.apps.http.servers.ingress.routes.map(r => r['@id'])

  test('/route refuses a path route over a hostname fli deploy serves', async () => {
    const { caddy, server } = boot()
    const res = await send(server, 'POST', '/route', { app_id: 'api', paths: [{ host: 'shop.test', prefix: '/api' }] })
    expect(res.status).not.toBe(200)
    expect(ids(caddy)).toEqual(['fli-shop-api'])
  })

  test('control /route refuses the whole host fli holds', async () => {
    const { server } = boot()
    const res = await send(server, 'POST', '/route', { app_id: 'api', hosts: ['shop.test'] })
    expect(res.status).toBe(500)
    expect(res.body.error).toContain('fli-shop-api')
  })
})

describe('a host both served and redirected', () => {
  test('a host in both hosts and redirects is refused', async () => {
    const caddy = fakeCaddy({})
    const said = await createIngress({ fetch: caddy.fetch }).route({ appId: 'a', hosts: ['a.test'], redirects: [{ host: 'a.test', to: 'https://b.test' }], port: 7000 }).then(v => v, () => 'threw')
    expect(said).toBe('threw')
  })

  test('control distinct names are accepted', async () => {
    const caddy = fakeCaddy({})
    await createIngress({ fetch: caddy.fetch }).route({ appId: 'a', hosts: ['a.test'], redirects: [{ host: 'www.a.test', to: 'https://a.test' }], port: 7000 })
    expect(caddy.config.apps.http.servers.ingress.routes.length).toBe(2)
  })
})

describe('noindex on a path route', () => {
  const route = async (args) => {
    const caddy = fakeCaddy({})
    await createIngress({ fetch: caddy.fetch }).route({ appId: 'a', noindex: ['x.test'], port: 7000, ...args })
    return JSON.stringify(caddy.config.apps.http.servers.ingress.routes)
  }

  test('a path route on a noindex host answers X-Robots-Tag', async () => {
    expect(await route({ paths: [{ host: 'x.test', prefix: '/api' }] })).toContain('X-Robots-Tag')
  })

  test('control a whole-host route on it does', async () => {
    expect(await route({ hosts: ['x.test'] })).toContain('X-Robots-Tag')
  })
})

describe('secret refs', () => {
  const deploy = async (ref) => {
    const cfg = config()
    const fake = runner()
    const server = createOutpostServer(cfg, { log: quiet, docker: createDocker({ appsDir: cfg.appsDir, namesDir: cfg.workDir, workDir: cfg.workDir, health: FAST, run: fake.run }) })
    const res = await send(server, 'POST', '/deploy', { project: 'p', environment: 'prod', app_slug: 'web', app_id: 'a', deployment_id: 'd', release_id: 'r1', image: 'img',
      config: { env: { DB_PASSWORD: 'hunter2' } }, secret_refs: { DB_PASSWORD: ref } })
    const disk = readdirSync(cfg.releasesDir).map(f => readFileSync(join(cfg.releasesDir, f), 'utf8')).join('')
    return { res, disk }
  }

  test('a value sent as a secret ref is refused and not written to the release cache', async () => {
    const { res, disk } = await deploy('hunter2')
    expect(disk).not.toContain('hunter2')
    expect(res.status).not.toBe(200)
  })

  test('control a real ref is accepted and the value is not on disk', async () => {
    const { res, disk } = await deploy('DB_PASSWORD@3')
    expect(res.status).toBe(200)
    expect(disk).toContain('DB_PASSWORD@3')
    expect(disk).not.toContain('hunter2')
  })
})

describe('/stop beside a /deploy', () => {
  // syncExposed stands for the docker ps + nft a box runs: slowMs is how long it takes.
  const run = async (concurrent, slowMs) => {
    const cfg = config()
    const fake = runner()
    const caddy = fakeCaddy({})
    const docker = createDocker({ appsDir: cfg.appsDir, namesDir: cfg.workDir, workDir: cfg.workDir, health: FAST, run: fake.run })
    let first = true
    docker.syncExposed = async () => { if (first) { first = false; await Bun.sleep(slowMs) } }
    const server = createOutpostServer(cfg, { log: quiet, docker, ingress: createIngress({ fetch: caddy.fetch }) })
    const body = { project: 'p', environment: 'prod', app_slug: 'web', app_id: 'a', deployment_id: 'd', image: 'img', digest: 'sha256:' + 'ab'.repeat(32), hosts: ['a.test'], config: { port: 3000 } }
    const stop = send(server, 'POST', '/stop', { app_id: 'a' })
    if (!concurrent) await stop
    else await Bun.sleep(5)
    const dep = await send(server, 'POST', '/deploy', body)
    await stop
    return { dep, routes: (caddy.config?.apps?.http?.servers?.ingress?.routes ?? []).map(r => r['@id']) }
  }

  test('a deploy queued behind a stop keeps its route', async () => {
    const { dep, routes } = await run(true, 300)
    expect(dep.status).toBe(200)
    expect(routes).toContain('fjs-a')
  })

  test('control a deploy after the stop answered keeps its route', async () => {
    const { dep, routes } = await run(false, 300)
    expect(dep.status).toBe(200)
    expect(routes).toContain('fjs-a')
  })
})

describe('/route during a swap', () => {
  // The chain is held as a stop-first swap holds it: old container stopped, new one not up.
  const run = async ({ during }) => {
    const caddy = fakeCaddy({})
    const docker = createDocker({ workDir: config().workDir, run: runner().run })
    let live = { port: null, loopback: true }
    docker.published = async () => live
    const server = createOutpostServer(config(), { log: quiet, docker, ingress: createIngress({ fetch: caddy.fetch }) })
    let finish
    const swap = docker.exclusive('a', () => new Promise(r => { finish = () => { live = { port: 7002, loopback: true }; r() } }))
    await Bun.sleep(5)
    if (!during) { finish(); await swap }
    const asked = send(server, 'POST', '/route', { app_id: 'a', hosts: ['a.test'] })
    if (during) { await Bun.sleep(30); finish() }
    return asked
  }

  test('/route during a swap waits for it and routes the new port', async () => {
    const res = await run({ during: true })
    expect(res.status).toBe(200)
    expect(res.body.port).toBe(7002)
  })

  test('control /route after the swap', async () => {
    const res = await run({ during: false })
    expect(res.status).toBe(200)
  })
})
