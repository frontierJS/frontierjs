import { test, expect, describe } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { signRequest, generateSigningKeys } from '@frontierjs/toolbelt/signature'
import { createOutpostServer } from '../src/server.js'
import { createDocker, createInspector, spawnRun } from '../src/docker.js'
import { createReplicator } from '../src/replicate.js'

const temp = () => mkdtempSync(join(tmpdir(), 'outpost-copies-'))
const FAST = { attempts: 3, intervalMs: 1, settleMs: 0 }
const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
const fail = (stderr) => ({ exitCode: 1, stdout: '', stderr })
const readOnlyFetch = async () => new Response('', { headers: { 'x-frontier-read-only': 'x' } })
const serveArgs = (appId, extra = {}) => ({ appId, dir: temp(), image: 'app:1', asOf: '2026-12-30T00:00:00Z', config: { volumePath: '/db', containerPort: 3000 }, ...extra })
// answers what a copy serve asks of a healthy daemon
function copyAnswers(argv) {
  const format = argv[argv.indexOf('--format') + 1] ?? ''
  if (argv[1] === 'network' && argv[2] === 'inspect') return ok(format.includes('Subnet') ? '172.30.0.0/24\n' : 'true\n')
  if (argv[1] === 'inspect' && format.includes('IPAddress')) return ok('172.30.0.2\n')
  if (argv[1] === 'inspect' && format.includes('ExitCode')) return ok('true 0\n')
  return ok()
}

describe("an app's variables and the docker client", () => {
  async function publish(env) {
    const workDir = temp()
    const seen = []
    const run = async (argv, opts = {}) => {
      seen.push({ argv, env: opts.env })
      if (argv[0] === 'ssh-keygen') { const at = argv[argv.indexOf('-f') + 1]; writeFileSync(at, 'k'); writeFileSync(`${at}.pub`, 'ssh-ed25519 AAAA x\n') }
      if (argv[0] === 'git' && argv[1] === 'init') { mkdirSync(`${argv.at(-1)}/site/config`, { recursive: true }); writeFileSync(`${argv.at(-1)}/site/config/vite.config.js`, '') }
      if (argv.includes('rev-parse')) return ok('c'.repeat(40) + '\n')
      if (argv[1] === 'ps') return ok('live\n')
      if (argv[1] === 'cp') { mkdirSync(argv.at(-1), { recursive: true }); writeFileSync(`${argv.at(-1)}/main.db`, '') }
      return ok()
    }
    const docker = createDocker({ run, workDir, deployKeyDir: temp(), appsDir: temp() })
    await docker.sitePublish({ appId: 'a', source: { kind: 'git', repo: 'r' }, branch: 'main', commit: 'c'.repeat(40), token: 't', accountId: 'i', app: { volumePath: '/db', env } })
    return seen.find(c => c.argv[0] === 'docker' && c.argv.includes('vite'))
  }

  async function drill(env) {
    let call
    const run = async (argv, opts = {}) => { if (argv[1] === 'run') call = { argv, env: opts.env }; return ok('{"ok":true}') }
    await createDocker({ run, appsDir: temp() }).verifyCopy({ appId: 'a', dir: temp(), image: 'app:1', env })
    return call
  }

  const HOSTILE = { DOCKER_HOST: 'tcp://elsewhere:2375', PATH: '/app/bin' }

  test('site publish keeps client-read names out of the docker client env', async () => {
    const call = await publish(HOSTILE)
    expect(Object.keys(call.env)).toEqual([])
  })
  test('drill keeps client-read names out of the docker client env', async () => {
    const call = await drill(HOSTILE)
    expect(Object.keys(call.env)).toEqual([])
  })
  test('control: an ordinary name travels by client env', async () => {
    expect((await publish({ FOO: '1' })).env).toEqual({ FOO: '1' })
    expect((await drill({ FOO: '1' })).env).toEqual({ FOO: '1' })
  })
  test('control: spawnRun lays env over process.env', async () => {
    expect((await spawnRun(['printenv', 'HOME'], { env: { HOME: '/app' } })).stdout).toBe('/app\n')
  })
})

describe('following logs', () => {
  async function asked(tail) {
    let argv
    const stream = (a) => { argv = a; return { stdout: new Response('').body, stderr: new Response('').body, exited: Promise.resolve(0), kill() {} } }
    const docker = createDocker({ run: async () => ok('live\n'), stream, appsDir: temp() })
    for await (const _ of docker.follow({ appId: 'a', tail })) { /* drain */ }
    return argv[argv.indexOf('--tail') + 1]
  }

  test('follow with tail 0 asks for no backlog', async () => { expect(await asked(0)).toBe('0') })
  test('control: tail 5', async () => { expect(await asked(5)).toBe('5') })
})

describe('the exposed set', () => {
  function box() {
    const containers = ['a 8001']
    let nft = '', asked = 0
    const run = async (argv) => {
      if (argv[0] === 'docker') {
        const snapshot = containers.join('\n')
        // the first listing's answer comes back late
        if (asked++ === 0) await Bun.sleep(30)
        return ok(snapshot)
      }
      nft = argv[1]
      return ok()
    }
    return { docker: createDocker({ run, appsDir: temp() }), containers, last: () => nft }
  }

  test('overlapping syncs end with the newest listing', async () => {
    const b = box()
    const first = b.docker.syncExposed()
    b.containers.push('b 8002')
    await Promise.all([first, b.docker.syncExposed()])
    expect(b.last()).toContain('8002')
  })
  test('control: sequential syncs', async () => {
    const b = box()
    await b.docker.syncExposed()
    b.containers.push('b 8002')
    await b.docker.syncExposed()
    expect(b.last()).toContain('8002')
  })
})

describe('opening Studio', () => {
  function box() {
    const live = new Set()
    let n = 0
    const run = async (argv) => {
      await Bun.sleep(1)
      if (argv[1] === 'ps') return ok([...live].join('\n'))
      if (argv[1] === 'rm') { for (const id of argv.slice(3)) live.delete(id); return ok() }
      if (argv[1] === 'run') {
        const src = argv.find(a => a.startsWith('type=bind')).match(/src=([^,]+)/)[1]
        writeFileSync(`${src}/studio.sock`, '')
        const id = `studio${++n}`
        live.add(id)
        return ok(id + '\n')
      }
      return ok()
    }
    const docker = createDocker({ run, appsDir: temp(), uid: () => 1000, gid: () => 1000 })
    return { live, open: () => docker.openStudio({ appId: 'a', dir: temp(), ref: 'app:1' }) }
  }

  test('two opens at once leave one container', async () => {
    const b = box()
    await Promise.all([b.open(), b.open()])
    expect(b.live.size).toBe(1)
  })
  test('control: two opens in turn', async () => {
    const b = box()
    await b.open()
    await b.open()
    expect(b.live.size).toBe(1)
  })
})

describe('removing Studio containers', () => {
  const docker = (rm) => createDocker({ appsDir: temp(), run: async (argv) => {
    if (argv[1] === 'ps') return ok(argv.includes('--format') ? 'abc\t/tmp/x\n' : 'abc\n')
    if (argv[1] === 'rm') return rm
    return ok()
  } })
  const refused = fail('cannot remove')
  // throwing, or naming nothing, are both honest
  const removed = (p) => p.then(r => r.removed, () => [])

  test('closeStudio does not name a container rm refused', async () => {
    expect(await removed(docker(refused).closeStudio({ appId: 'a' }))).toEqual([])
  })
  test('sweepStudios does not name a container rm refused', async () => {
    expect(await removed(docker(refused).sweepStudios())).toEqual([])
  })
  test('control: a successful rm is named', async () => {
    expect(await removed(docker(ok()).closeStudio({ appId: 'a' }))).toEqual(['abc'])
  })
})

describe('replacing a copy', () => {
  async function replaced(rm) {
    const run = async (argv) => {
      if (argv[1] === 'ps' && argv.some(a => a === 'label=fjs.copy=a')) return ok('fjs-copy--a-old\t/staged/old\n')
      if (argv[1] === 'rm') return rm
      return copyAnswers(argv)
    }
    const docker = createDocker({ run, fetch: readOnlyFetch, health: FAST, appsDir: temp() })
    return docker.serveCopy(serveArgs('a')).then(r => r.replaced, () => [])
  }

  test('an old copy rm refused is not answered as replaced', async () => {
    expect(await replaced(fail('cannot remove'))).toEqual([])
  })
  test('control: a removed copy is answered', async () => {
    expect((await replaced(ok())).map(c => c.container)).toEqual(['fjs-copy--a-old'])
  })
})

describe('exec bounds', () => {
  // the real client bound, over a stand-in command that takes 0.3 s
  const docker = createDocker({ appsDir: temp(), run: (_argv, opts) => spawnRun(['sleep', '0.3'], opts) })

  test('a very large timeout still waits for the command', async () => {
    expect((await docker.exec({ command: 'x', timeoutSeconds: 3_000_000 })).exit_code).toBe(0)
  })
  test('control: an ordinary timeout', async () => {
    expect((await docker.exec({ command: 'x', timeoutSeconds: 300 })).exit_code).toBe(0)
  })
})

describe('the copy image cache', () => {
  const A = 'a'.repeat(64), B = 'b'.repeat(64)
  function box({ overlap }) {
    const images = new Set([`fjs-copy-image:${A}`, `fjs-copy-image:${B}`])
    let bDone
    const served = new Promise(r => { bDone = r })
    const run = async (argv) => {
      if (argv[1] === 'image' && argv[2] === 'inspect') return images.has(argv.at(-1)) ? ok('x') : fail('no such image')
      if (argv[1] === 'image' && argv[2] === 'ls') return ok([...images].join('\n'))
      if (argv[1] === 'image' && argv[2] === 'rm') { images.delete(argv[3]); return ok() }
      if (argv[1] === 'run') {
        // A's client is still starting while B's whole serve completes
        if (overlap && argv.includes('fjs.copy=a')) await served
        const ref = argv.find(x => x.startsWith('fjs-copy-image:'))
        return images.has(ref) ? ok('c1') : fail(`Unable to find image '${ref}' locally`)
      }
      return copyAnswers(argv)
    }
    return { docker: createDocker({ run, fetch: readOnlyFetch, health: FAST, appsDir: temp() }), bDone }
  }

  test('a second app\'s serve leaves the first app\'s not-yet-run image', async () => {
    const { docker, bDone } = box({ overlap: true })
    const a = docker.serveCopy(serveArgs('a', { imageSha256: A })).then(() => 'served', e => e.message)
    await new Promise(r => setTimeout(r, 20))
    await docker.serveCopy(serveArgs('b', { imageSha256: B }))
    bDone()
    expect(await a).toBe('served')
  })

  test('control: one after the other both serve', async () => {
    const { docker } = box({ overlap: false })
    await docker.serveCopy(serveArgs('a', { imageSha256: A }))
    expect((await docker.serveCopy(serveArgs('a', { imageSha256: A }))).container).toBeTruthy()
  })
})

describe('the copy network', () => {
  function box() {
    let made = false
    const run = async (argv) => {
      await Bun.sleep(1)
      if (argv[1] === 'network' && argv[2] === 'inspect' && !made) return fail('no such network')
      if (argv[1] === 'network' && argv[2] === 'create') {
        if (made) return fail('network with name fjs-copy already exists')
        made = true
        return ok('net')
      }
      return copyAnswers(argv)
    }
    return createDocker({ run, fetch: readOnlyFetch, health: FAST, appsDir: temp() })
  }

  test('two first serves at once both succeed', async () => {
    const docker = box()
    const got = await Promise.allSettled([docker.serveCopy(serveArgs('a')), docker.serveCopy(serveArgs('b'))])
    expect(got.map(g => g.reason?.message ?? 'served')).toEqual(['served', 'served'])
  })

  test('control: one after the other', async () => {
    const docker = box()
    await docker.serveCopy(serveArgs('a'))
    expect((await docker.serveCopy(serveArgs('b'))).container).toBeTruthy()
  })
})

// A real server over a fake runner, whose `docker run` serves the socket.
const APPS = mkdtempSync(join(tmpdir(), 'outpost-copies-'))
const HUB = await generateSigningKeys()
const MACHINE = await generateSigningKeys()
const STUDIO_HEALTH = { attempts: 10, intervalMs: 3_000, settleMs: 0 }
const CONFIG = {
  serverId: 'srv-1', signingKey: MACHINE.privateKey, hubKey: HUB.publicKey, basecampUrl: 'http://basecamp.test',
  port: 7180, version: '0.1.0', publicUrl: 'https://outpost.test:7180',
  heartbeatMs: 30_000, reportMs: 300_000, postureMs: 21_600_000, workDir: '/tmp/outpost-test',
  // Nothing listens on port 1: a machine with no Caddy, refused at once.
  caddyAdmin: 'http://127.0.0.1:1',
  deployKeyDir: mkdtempSync(join(tmpdir(), 'outpost-copies-')),
  appsDir: APPS,
  releasesDir: mkdtempSync(join(tmpdir(), 'outpost-copies-')),
}
let nonces = 0
const sign = (opts) => signRequest({ timestamp: Math.floor(Date.now() / 1000), nonce: `test-${++nonces}`, audience: CONFIG.serverId, ...opts })
async function send(server, method, path, body, { key = HUB.privateKey, signPath } = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const headers = new Headers({ 'content-type': 'application/json' })
  if (key) {
    for (const [k, v] of Object.entries(await sign({
      privateKey: key, method, path: signPath ?? path, body: payload,
    }))) headers.set(k, v)
  }
  return server.handle(new Request(`http://outpost.test${path}`, {
    method, headers, body: method === 'GET' ? undefined : payload,
  }))
}
    const replica = {
      bucket: 'frontier', path: 'apps/ela', endpoint: 'https://s3.us-west-000.backblazeb2.com',
      region: 'us-west-000', access_key_id: 'K-ela', secret_access_key: 'S-ela',
    }
    const HELP = '  litestone studio [--no-open]\n    --socket <path>\n    --redact\n    --copy=<dir>\n'
    // What a `--redact` Studio answers on its socket: its allowlist refuses
    // every other /api/ path with 403, as `litestone/src/tools/studio.js` does.
    const fakeStudio = (req) => {
      const path = new URL(req.url).pathname
      if (path === '/api/info') return Response.json({ models: ['Vault'], query: new URL(req.url).search })
      if (path === '/api/table') return req.json().then(b => Response.json({ items: [{ id: 1, encF: '[redacted]' }], asked: b }))
      if (path === '/api/table-dump') return new Response(new ReadableStream({
        start(c) { for (let i = 0; i < 3; i++) c.enqueue(new TextEncoder().encode(`{"id":${i}}\n`)); c.close() },
      }), { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="Vault.json"' } })
      if (path.startsWith('/api/')) return Response.json({ error: `${path} is not served by a --redact Studio` }, { status: 403 })
      return new Response('<html>studio</html>', { headers: { 'content-type': 'text/html' } })
    }
    const listening = []
    const opening = ({ help = HELP, running = [], uid, socket = 'serve', limits, waitMs, ps = '' } = {}) => {
      const stageDir = mkdtempSync(join(tmpdir(), 'outpost-copies-'))
      const calls = []
      let n = 0
      const run = async (argv, opts = {}) => {
        calls.push({ argv, env: opts.env })
        if (argv[0] === '/usr/local/bin/litestream') {
          if (argv[1] === 'ltx') return { exitCode: 0, stdout: JSON.stringify([{ timestamp: '2026-10-25T12:00:00Z' }]), stderr: '' }
          writeFileSync(argv[argv.indexOf('-o') + 1], 'SQLite format 3\0')
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (argv.includes('--help')) return { exitCode: 0, stdout: help, stderr: '' }
        if (argv[1] === 'ps' && argv.includes('--format')) return { exitCode: 0, stdout: ps, stderr: '' }
        if (argv[1] === 'ps') return { exitCode: 0, stdout: running.join('\n'), stderr: '' }
        if (argv[1] === 'run' && argv[2] === '-d') {
          const src = argv.find(a => a.startsWith('type=bind')).match(/src=([^,]+)/)[1]
          if (socket === 'second-fails' && n) return { exitCode: 1, stdout: '', stderr: 'no space left on device' }
          if (socket !== 'none') listening.push(Bun.serve({ unix: join(src, 'studio.sock'), fetch: fakeStudio }))
          return { exitCode: 0, stdout: `studio${++n}\n`, stderr: '' }
        }
        if (argv[1] === 'logs') return { exitCode: 0, stdout: '', stderr: 'error: no schema\n' }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      const ids = uid == null ? {} : { uid: () => uid, gid: () => uid, uidFile: join(stageDir, 'uids.json') }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: STUDIO_HEALTH, run, ...ids, ...(waitMs ? { studioWaitMs: waitMs } : {}) }),
        inspector: createInspector({ run }),
        replicator: createReplicator({ run, configPath: join(stageDir, 'litestream.yml'), stageDir }),
        log: { warn() {}, error() {} },
        ...(limits ? { studioLimits: limits } : {}),
      })
      return { server, calls, stageDir }
    }
    const open = async (server, over = {}) => {
      const res = await send(server, 'POST', '/studio/open', { app_id: 'ela', replica, databases: ['app.db'], image: 'ghcr.io/x/ela:1', env: { ENCRYPTION_KEY: 'k-secret' }, ...over })
      return { status: res.status, body: await res.json() }
    }
    const relay = async (server, body) => {
      const res = await send(server, 'POST', '/studio/relay', body)
      return { status: res.status, body: await res.json() }
    }
    const staged = (stageDir) => readdirSync(stageDir).filter(f => f.startsWith('ela-'))
    const started = (calls) => calls.find(c => c.argv[1] === 'run' && c.argv[2] === '-d')
    const stopAll = () => { while (listening.length) listening.pop().stop(true) }

async function twice(socket) {
  const made = opening({ socket })
  const first = await open(made.server)
  const second = await open(made.server)
  const old = await relay(made.server, { studio_id: first.body.studio_id, method: 'GET', path: '/api/info' })
  stopAll()
  return { second, old, left: staged(made.stageDir).length }
}

describe('a Studio reopen that fails', () => {
  test('a failed reopen ends the old session and drops its copy', async () => {
    const { second, old, left } = await twice('second-fails')
    expect(second.status).not.toBe(200)
    expect({ relayOk: old.status === 200, left }).toEqual({ relayOk: false, left: 0 })
  })
  test('control: a successful reopen ends the old session', async () => {
    const { second, old, left } = await twice('serve')
    expect(second.status).toBe(200)
    expect({ relayOk: old.status === 200, left }).toEqual({ relayOk: false, left: 1 })
  })

  test('two opens at once through the route leave one session and one copy', async () => {
    const made = opening()
    const got = await Promise.all([open(made.server), open(made.server)])
    const relays = await Promise.all(got.map(g => relay(made.server, { studio_id: g.body.studio_id, method: 'GET', path: '/api/info' })))
    stopAll()
    expect(relays.filter(r => r.status === 200).length).toBe(1)
    expect(staged(made.stageDir).length).toBe(1)
  })
})
