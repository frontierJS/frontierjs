import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSigningKeys, signRequest } from '@frontierjs/toolbelt/signature'
import { readConfig } from '../src/config.js'
import { createDocker, createInspector, EXPOSED_LABEL } from '../src/docker.js'
import { settleBoot, shutdown } from '../src/lifecycle.js'
import { scrubbed } from '../src/release-cache.js'
import { createReplicator } from '../src/replicate.js'
import { createReporter } from '../src/report.js'
import { answerLines, runRevert } from '../src/revert.js'
import { createOutpostServer } from '../src/server.js'
import { trafficOf } from '../src/status.js'
import { createVitals } from '../src/vitals.js'

// ─── config ───

describe('config', () => {
  const base = {
    OUTPOST_SERVER_ID: 's', OUTPOST_SIGNING_KEY: 'k', OUTPOST_HUB_KEY: 'h', BASECAMP_URL: 'http://b',
    OUTPOST_TLS_CERT: '/c', OUTPOST_TLS_KEY: '/k',
  }
  // Correct: a named refusal, or a usable number.
  const read = (extra) => { try { return readConfig({ ...base, ...extra }) } catch { return null } }

  for (const [name, key, value] of [
    ['unit suffix', 'heartbeatMs', '30s'], ['empty heartbeat', 'heartbeatMs', ''], ['empty port', 'port', ''],
  ]) test(`${name} is refused or defaulted`, () => {
    const env = key === 'port' ? { OUTPOST_PORT: value } : { OUTPOST_HEARTBEAT_MS: value }
    const config = read(env)
    if (config) expect(config[key]).toBeGreaterThan(0)
  })

  test('unset values take the defaults', () => {
    expect(read({})).toMatchObject({ port: 8180, heartbeatMs: 30000 })
  })

  test('a value that is not a number is refused by name', () => {
    expect(() => readConfig({ ...base, OUTPOST_HEARTBEAT_MS: '30s' })).toThrow('OUTPOST_HEARTBEAT_MS')
  })
  test('a static port of 0 stays off', () => {
    expect(readConfig({ ...base, OUTPOST_STATIC_PORT: '0' }).staticPort).toBe(0)
  })
})

// ─── boot ───

describe('boot', () => {
  // The boot order, against a box holding one container.
  const boot = async (name) => {
    let container = name
    const nft = []
    const run = async (argv) => {
      const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
      await new Promise(r => setTimeout(r, 1))
      if (argv[0] === 'nft') { nft.push(argv[1]); return ok() }
      if (argv[1] === 'rename') { container = argv[3]; return ok() }
      if (argv[1] !== 'ps') return ok()
      if (argv.includes(`label=${EXPOSED_LABEL}`)) return ok(`${container} 5555\n`)
      const format = argv.join(' ')
      if (format.includes('{{.Names}}\t')) return ok(`${container}\tapp-1\n`)
      return ok(format.includes('{{.Names}}') ? `${container}\n` : 'app-1\n')
    }
    const docker = createDocker({ run, appsDir: mkdtempSync(join(tmpdir(), 'outpost-hunt-')) })
    const repoint = () => docker.repoint({ ingress: { repoint: async () => ({ moved: [] }) }, log: {} })
    await settleBoot({ docker: { ...docker, reconcile: () => docker.reconcile({ log: {} }) }, repoint, log: { error: () => {} } })
    return { container, last: nft.at(-1) }
  }

  test('a container reconcile puts back has its declared port in the exposed set', async () => {
    const { container, last } = await boot('acme-prod-web_replaced')
    expect(container).toBe('acme-prod-web')
    expect(last).toContain('5555')
  })
  test('a container never set aside is in the set', async () => {
    expect((await boot('acme-prod-web')).last).toContain('5555')
  })
})

// ─── shutdown ───

// The shutdown over the real server and drain, in a child that exits as the
// process would.
const child = (route) => `
import { generateSigningKeys, signRequest } from '@frontierjs/toolbelt/signature'
import { createOutpostServer } from './src/server.js'
import { createDocker, createInspector } from './src/docker.js'
import { shutdown } from './src/lifecycle.js'
const hub = await generateSigningKeys()
const slow = () => new Promise(r => setTimeout(r, 400))
const run = async (argv) => { if (argv[1] === 'stop' || argv[1] === 'rm') await slow(); return { exitCode: 0, stdout: argv.includes('ps') ? 'web\\n' : '', stderr: '' } }
const docker = createDocker({ run, appsDir: '/nonexistent' })
const outpost = createOutpostServer({ serverId: 's', hubKey: hub.publicKey, signingKey: hub.privateKey, caddyAdmin: 'http://127.0.0.1:1', version: '1' }, {
  docker, inspector: createInspector({ run }), log: { warn() {}, error() {} },
  replicator: { apply: async () => { await slow(); return { replicating: [] } } } })
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: 0, fetch: req => outpost.handle(req) })
const path = '${route}', body = JSON.stringify(path === '/stop' ? { app_id: 'app-1' } : { replicas: [] })
const headers = await signRequest({ privateKey: hub.privateKey, audience: 's', method: 'POST', path, body, timestamp: Math.floor(Date.now() / 1000), nonce: 'n1' })
process.on('SIGTERM', async () => {
  await shutdown({ servers: [server, null], docker })
  process.exit(0)
})
console.log(JSON.stringify({ url: 'http://127.0.0.1:' + server.port + path, body, headers }))
`

const ask = async (route) => {
  const p = Bun.spawn(['bun', '-e', child(route)], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' })
  const reader = p.stdout.getReader()
  const { url, body, headers } = JSON.parse(new TextDecoder().decode((await reader.read()).value))
  const reply = fetch(url, { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } })
    .then(async r => 'status ' + r.status, e => 'lost ' + e.code)
  await new Promise(r => setTimeout(r, 100))
  p.kill('SIGTERM')
  const out = await reply
  await p.exited
  return out
}

test('a /replicate in flight at SIGTERM is answered', async () => {
  expect(await ask('/replicate')).toBe('status 200')
})
test('a /stop inside the app chain at SIGTERM is answered', async () => {
  expect(await ask('/stop')).toBe('status 200')
})
test('a request that never answers does not hold the exit past the bound', async () => {
  const hung = { stop: () => new Promise(() => {}) }
  const docker = { drain: async () => ({ drained: true, pending: [] }) }
  expect(await shutdown({ servers: [hung], docker, timeoutMs: 20 })).toEqual({ answered: false, drained: true, pending: [] })
})

// ─── who a command is for ───

describe('who a command is for', () => {
  // Every machine of a fleet pins the same hub key.
  const fleet = async () => {
    const hub  = await generateSigningKeys()
    const ran  = []
    const said = []
    const machine = async (serverId) => {
      const own = await generateSigningKeys()
      return createOutpostServer({ serverId, hubKey: hub.publicKey, signingKey: own.privateKey, version: '1' }, {
        docker: { exec: async () => { ran.push(serverId); return { exit_code: 0 } } },
        inspector: {}, statics: {}, replicator: {}, releases: {},
        log: { warn: (line) => said.push(line), error() {} },
      })
    }
    const signed = async (path, audience) => {
      const body    = JSON.stringify({ command: 'echo hi' })
      const headers = await signRequest({
        privateKey: hub.privateKey, audience, method: 'POST', path, body,
        timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
      })
      return () => new Request(`http://outpost.test${path}`, { method: 'POST', headers, body })
    }
    return { a: await machine('srv-A'), b: await machine('srv-B'), ran, said, signed }
  }

  test('a command for one machine runs there and is refused by another', async () => {
    const { a, b, ran, said, signed } = await fleet()
    const make = await signed('/exec', 'srv-A')
    expect((await b.handle(make())).status).toBe(401)
    expect(said.join()).toContain('addressed to another receiver')
    expect((await a.handle(make())).status).toBe(200)
    expect(ran).toEqual(['srv-A'])
  })

  test('a hub-signed command that names no machine is refused', async () => {
    const { a, ran, signed } = await fleet()
    expect((await a.handle((await signed('/exec'))())).status).toBe(401)
    expect(ran).toEqual([])
  })

  test('the route the box may sign still refuses a hub request for another machine', async () => {
    const { b, said, signed } = await fleet()
    expect((await b.handle((await signed('/revert', 'srv-A'))())).status).toBe(401)
    expect(said.join()).toContain('addressed to another receiver')
  })
})

// ─── release cache ───

describe('release cache', () => {
  test('a plain env key named like a prototype member is kept', () => {
    expect(scrubbed({ env: { constructor: 'x', toString: 'y' } }, {}).env).toEqual({ constructor: 'x', toString: 'y' })
  })
  test('an ordinary key is kept and a secret one dropped', () => {
    expect(scrubbed({ env: { A: '1', B: '2' } }, { B: 'B@1' }).env).toEqual({ A: '1' })
  })
})

// ─── replicate apply ───

describe('replicate apply', () => {
  const replicaBox = () => {
    const dir = mkdtempSync(join(tmpdir(), 'outpost-hunt-'))
    for (const app of ['a', 'b']) mkdirSync(join(dir, 'apps', app, 'data'), { recursive: true })
    const configPath = join(dir, 'ls.yml')
    const rep = createReplicator({ configPath, appsDir: join(dir, 'apps'), metaDir: join(dir, 'meta'), run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) })
    return { rep, configPath }
  }
  const entry = (app_id) => ({ app_id, bucket: 'bk', path: app_id, endpoint: 'https://s3.example', region: 'r', access_key_id: 'i', secret_access_key: 's' })

  test('two overlapping applies both succeed and the later list stands', async () => {
    const { rep, configPath } = replicaBox()
    const said = await Promise.allSettled([rep.apply({ replicas: [entry('a')] }), rep.apply({ replicas: [entry('a'), entry('b')] })])
    expect(said.map(s => s.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(readFileSync(configPath, 'utf8')).toContain('/b/data')
  })
  test('the same two applies in turn both succeed', async () => {
    const { rep, configPath } = replicaBox()
    await rep.apply({ replicas: [entry('a')] })
    await rep.apply({ replicas: [entry('a'), entry('b')] })
    expect(readFileSync(configPath, 'utf8')).toContain('/b/data')
  })
})

// ─── replica stage ───

describe('replica stage', () => {
  const stage = async (times) => {
    const stageDir = mkdtempSync(join(tmpdir(), 'outpost-hunt-'))
    const run = async (argv) => {
      if (argv.includes('restore')) {
        writeFileSync(argv[argv.indexOf('-o') + 1], 'x')
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      const name = Object.keys(times).find(n => argv.some(a => String(a).includes(`/${n}?`)))
      // The shape `litestream ltx -json` prints.
      return { exitCode: 0, stdout: JSON.stringify([{ timestamp: times[name] }]), stderr: '' }
    }
    const rep = createReplicator({ run, stageDir })
    return rep.stage({ appId: 'a', databases: Object.keys(times), replica: { bucket: 'b', path: 'p', endpoint: 'https://s3.example', region: 'r', access_key_id: 'i', secret_access_key: 's' } })
  }

  test('as_of is the newest instant', async () => {
    const out = await stage({ 'one.db': '2026-12-30T18:00:00Z', 'two.db': '2026-12-30T18:00:00.500Z' })
    expect(Date.parse(out.as_of)).toBe(Date.parse('2026-12-30T18:00:00.500Z'))
  })
  test('as_of of two fractional instants is the later', async () => {
    const out = await stage({ 'one.db': '2026-12-30T18:00:00.200Z', 'two.db': '2026-12-30T18:00:00.500Z' })
    expect(Date.parse(out.as_of)).toBe(Date.parse('2026-12-30T18:00:00.500Z'))
  })
})

// ─── heartbeat bounds ───

describe('heartbeat bounds', () => {
  // A runner whose `docker ps` hangs, ending only at its own timeout, at 1/1000 scale.
  const beat = async (hung) => {
    const { privateKey: beatKey } = await generateSigningKeys()
    const opts = []
    let sent = false
    const run = async (argv, o) => {
      if (hung && argv[1] === 'ps') {
        opts.push(o?.timeoutMs)
        await new Promise(r => setTimeout(r, (o?.timeoutMs ?? 600_000) / 1000))
        return { exitCode: 1, stdout: '', stderr: 'timed out' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const reporter = createReporter({ serverId: 's', signingKey: beatKey, basecampUrl: 'http://x', version: '1', publicUrl: 'https://x', deployKeyDir: '/nonexistent' }, {
      inspector: createInspector({ run }), vitals: { read: async () => ({}), bootId: async () => 'b' }, log: { warn() {} },
      fetch: async () => { sent = true; return new Response('{}') },
    })
    const p = reporter.heartbeat()
    await new Promise(r => setTimeout(r, 200))
    const early = sent
    await p
    return early
  }

  test('a hung docker ps does not hold the heartbeat past a short bound', async () => {
    expect(await beat(true)).toBe(true)
  })
  test('an answering docker lets the beat out', async () => {
    expect(await beat(false)).toBe(true)
  })

  test('every process the heartbeat waits on is bounded to a few seconds', async () => {
    const bounds = []
    const inspector = createInspector({ run: async (argv, opts) => {
      bounds.push(opts?.timeoutMs)
      return { exitCode: 0, stdout: argv[1] === 'ps' ? '{"Names":"web"}' : '', stderr: '' }
    } })
    await inspector.runtime()
    await inspector.units()
    await inspector.appContainers()
    expect(bounds).toHaveLength(4)
    for (const ms of bounds) expect(ms).toBeLessThanOrEqual(5_000)
  })
})

// ─── revert answer ───

describe('revert answer', () => {
  const routesLine = (routes) => answerLines(200, { app_id: 'a', release_id: 'r', routes, secrets: 'none' }).lines.find(l => l.includes('routes'))

  test('restored routes are not printed as none', () => {
    expect(routesLine('restored')).not.toMatch(/routes\s+none/)
  })
  test('kept routes are printed as kept', () => {
    expect(routesLine('kept')).toMatch(/kept/)
  })
})

// ─── revert request ───

describe('revert request', () => {
  test('a revert is waited for with no client-side timeout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'outpost-hunt-'))
    writeFileSync(join(dir, 'cert'), 'x')
    const { privateKey } = await generateSigningKeys()
    let sent = null
    const code = await runRevert(['a'], {
      config: { signingKey: privateKey, port: 1, tlsCert: join(dir, 'cert') },
      fetch: async (url, opts) => {
        sent = opts
        return Response.json({ app_id: 'a', release_id: 'r', secrets: 'none', routes: 'kept' })
      },
      print: () => {},
    })
    expect(code).toBe(0)
    expect(sent.timeout).toBe(false)
  })
})

// ─── status traffic ───

describe('status traffic', () => {
  const unread = async (routes) => trafficOf(routes, { report: async () => null }, Date.now())

  test('traffic is unknown when the routes threw', async () => {
    expect(await unread({ error: 'caddy answered 500' })).toEqual({ error: 'caddy answered 500' })
  })
  test('traffic is unknown when Caddy is down', async () => {
    expect(await unread({ caddy: false, said: 'refused', routes: [] })).toEqual({ error: 'refused' })
  })
  test('a Caddy with no routes reads no traffic', async () => {
    expect(await unread({ caddy: true, routes: [] })).toEqual([])
  })
})

// ─── cpu percent ───

describe('cpu percent', () => {
  // fields: user nice system idle iowait irq softirq steal guest guest_nice
  const percent = async (second) => {
    const reads = ['cpu 0 0 0 0 0 0 0 0 0 0', second]
    const vitals = createVitals({
      readText: async (p) => p === '/proc/stat' ? reads.shift() : '',
      statfs: async () => ({ blocks: 0, bfree: 0, bavail: 0 }), readDir: async () => [], breakdown: false, sampleMs: 1,
    })
    const out = await vitals.read()
    return out.cpu ?? out.cpu_percent ?? out
  }

  // The kernel counts guest time inside user already: 50 busy of 100 ticks, all guest.
  test('guest time is counted once', async () => {
    expect(await percent('cpu 50 0 0 50 0 0 0 0 50 0')).toBe(50)
  })
  test('the same window with no guest reads 50', async () => {
    expect(await percent('cpu 50 0 0 50 0 0 0 0 0 0')).toBe(50)
  })
})
