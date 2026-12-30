/*
 * outpost.test.js
 *
 * The Outpost with no Docker and no network: `createDocker({ appsDir: APPS, health: FAST, run })` takes the
 * runner and `createReporter({ fetch })` takes the client, so what is asserted
 * here is the two things that cannot be tested against a real machine without
 * being wrong first — that every route refuses an unsigned request, and that
 * what leaves this process is the shape basecamp's services already parse.
 *
 * The signature specs live in `@frontierjs/toolbelt`; these are about the
 * Outpost's use of them.
 */

import { test, expect, describe } from 'bun:test'
import { signRequest, generateSigningKeys } from '@frontierjs/toolbelt/signature'
import { createOutpostServer, MAX_BODY_BYTES } from '../src/server.js'
import { createDocker, createInspector, containerName, isDigest, BACKUP_SCRIPT, RESTORE_SCRIPT, swapFor, checkVolumes, checkNetwork, volumeNames } from '../src/docker.js'
import { STREAM_CLOSE_DELAY, HEALTH_CHECK_TIMEOUT_S } from '../src/swap.js'
import { createReporter }         from '../src/report.js'
import { createIngress, targetsOf } from '../src/ingress.js'
import { heldBy, doorOf }         from '../src/doors.js'
import { createVitals }           from '../src/vitals.js'
import { createStatic }           from '../src/static.js'
import { createStaticServer }     from '../src/serve.js'
import { readConfig }             from '../src/config.js'
import { ensureCert }             from '../src/cert.js'
import { ensureDeployKey, listDeployKeys } from '../src/deploy-key.js'
import { createReplicator }       from '../src/replicate.js'
import { createReleaseCache, revertPlan, MAX_RECORDS } from '../src/release-cache.js'
import { createAnalytics, MAX_LINES, TOP } from '../src/analytics.js'
import pkg                        from '../package.json' with { type: 'json' }
import { existsSync, mkdtempSync, statSync, writeFileSync, mkdirSync, symlinkSync, realpathSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir }                 from 'node:os'
import { createHash }             from 'node:crypto'
import { spawnSync }              from 'node:child_process'
import { join }                   from 'node:path'
import { gzipSync, gunzipSync }   from 'node:zlib'

// Each app's data directory, `<APPS>/<app_id>/data`, which a deploy makes.
const APPS = mkdtempSync(join(tmpdir(), 'outpost-apps-'))

// Basecamp signs every command and this machine every report, each with its
// own pair (FJS-D1604).
const HUB     = await generateSigningKeys()
const MACHINE = await generateSigningKeys()

const CONFIG = {
  serverId: 'srv-1', signingKey: MACHINE.privateKey, hubKey: HUB.publicKey, basecampUrl: 'http://basecamp.test',
  port: 7180, version: '0.1.0', publicUrl: 'https://outpost.test:7180',
  heartbeatMs: 30_000, reportMs: 300_000, postureMs: 21_600_000, workDir: '/tmp/outpost-test',
  // Nothing listens on port 1: a machine with no Caddy, refused at once.
  caddyAdmin: 'http://127.0.0.1:1',
  deployKeyDir: mkdtempSync(join(tmpdir(), 'outpost-keys-')),
  appsDir: APPS,
  releasesDir: mkdtempSync(join(tmpdir(), 'outpost-releases-')),
}

const DIGEST = 'sha256:' + 'ab'.repeat(32)

// A bun.lock as bun 1.4 writes it, trailing commas included, naming one
// file: tarball at `path` with the integrity of `bytes`.
const lockFor = (path, bytes) => `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "kos" } },
  "packages": {
    "@frontierjs/mesa": ["@frontierjs/mesa@${path}", {}, "sha512-${createHash('sha512').update(bytes).digest('base64')}"],
  },
}
`

// The default wait with no settle window, or every deploy here sleeps it.
const FAST = { attempts: 10, intervalMs: 3_000, settleMs: 0 }

/** The slugs a `/deploy` carries, and the container name they spell for an app. */
const SLUGS = { project: 'acme', environment: 'prod', app_slug: 'web' }
const nameFor = (appId) => containerName({ appId, project: 'acme', environment: 'prod', appSlug: 'web' })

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

/** A docker that records argv and answers canned output, so a test can assert
 *  what the MACHINE was asked to do rather than what the route returned. */
function fakeRunner(answers = {}) {
  const calls = []
  // The containers each app has, by name, which `rename`, `rm` and `run --name`
  // move the way the daemon would.
  const named = new Map()
  const namesOf = (id) => {
    if (!named.has(id)) named.set(id, [...answers.containers ?? [nameFor(id)]])
    return named.get(id)
  }
  const run = async (argv, opts) => {
    calls.push(argv)
    calls.opts = [...(calls.opts ?? []), opts]
    // ssh-keygen writes the pair it is asked for; the private half says
    // PRIVATE, as a real one does, so a body carrying it is caught.
    if (argv[0] === 'ssh-keygen' && argv.includes('-t')) {
      const at = argv[argv.indexOf('-f') + 1]
      writeFileSync(at, '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n', { mode: 0o600 })
      writeFileSync(`${at}.pub`, `ssh-ed25519 AAAAC3fake ${argv[argv.indexOf('-C') + 1]}\n`)
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    // The running query has its own key, `running`: a deploy waits on it, and
    // a test canning `docker inspect` for port bindings would otherwise read as
    // a container that never came up.
    // The settle read (FJS-3853): the same start and restart count on both
    // looks unless a case states `settled`, which may answer per call.
    // One line per name asked, as `docker inspect` prints them; `states` names
    // a container's fields, and `settled` the settle read's, per call.
    if (argv.some(a => String(a).includes('{{.State.StartedAt}}'))) {
      const said = (typeof answers.settled === 'function' ? answers.settled() : answers.settled) ?? {}
      const { stdout, exitCode, stderr, ...fields } = said
      const lines = argv.slice(argv.indexOf('--format') + 2).map(name => {
        const f = { running: true, startedAt: '2026-11-02T00:00:00Z', restarts: 0, oom: false, exit: 0, ...fields, ...answers.states?.[name] }
        return `/${name} ${f.running} ${f.startedAt} ${f.restarts} ${f.oom} ${f.exit}\n`
      })
      return { exitCode: exitCode ?? 0, stdout: stdout ?? lines.join(''), stderr: stderr ?? '' }
    }
    if (argv.includes('{{.State.Running}}')) return { exitCode: 0, stdout: 'true\n', stderr: '', ...answers.running }
    // An image that declares no USER runs as root and keeps it, so a case
    // about anything else is not handed a uid table to write.
    if (argv.includes('{{json .Config.User}}')) return { exitCode: 0, stdout: '""\n', stderr: '', ...answers.user }
    // An app's containers are found by label. Unless a case states `containers`
    // (names, `[]` for a first deploy), the app already has one live.
    const labelled = argv.find(a => a.startsWith('label=fjs.app='))
    if (labelled) {
      const names = namesOf(labelled.slice('label=fjs.app='.length))
      return { exitCode: 0, stdout: names.map(n => `${n}\n`).join(''), stderr: '' }
    }
    if (argv[1] === 'rename') for (const names of named.values()) names.splice(0, names.length, ...names.map(n => n === argv[2] ? argv[3] : n))
    if (argv[1] === 'rm') for (const names of named.values()) names.splice(0, names.length, ...names.filter(n => !argv.slice(3).includes(n)))
    if (argv[1] === 'run' && argv.includes('--name') && !argv.includes('--rm')) {
      const at = argv.find(a => a.startsWith('fjs.app='))
      if (at) namesOf(at.slice('fjs.app='.length)).push(argv[argv.indexOf('--name') + 1])
    }
    const key = argv.slice(0, 3).join(' ')
    const canned = Object.entries(answers).find(([prefix]) => key.startsWith(prefix))?.[1]
    return { exitCode: 0, stdout: '', stderr: '', ...(canned ?? {}) }
  }
  return { run, calls }
}

let nonces = 0
/** The clock and the nonce are the caller's — the kit is pure and takes
 *  neither, so a test states both and every case here is deterministic. */
const sign = (opts) => signRequest({
  timestamp: Math.floor(Date.now() / 1000), nonce: `test-${++nonces}`,
  // The hub names the machine it commands, and the box's own key names nobody.
  audience: opts.privateKey === HUB.privateKey ? CONFIG.serverId : undefined, ...opts,
})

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

describe('every route but /health takes a signature', () => {
  const server = createOutpostServer(CONFIG, {
    docker: createDocker({ appsDir: APPS, health: FAST, run: fakeRunner().run }), inspector: createInspector({ run: fakeRunner().run }),
    log: { warn() {}, error() {} },
  })

  test('a body declared over the limit is refused before it is read (FJS-3866)', async () => {
    const payload = JSON.stringify({ app_id: 'app-1' })
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const [k, v] of Object.entries(await sign({ privateKey: HUB.privateKey, method: 'POST', path: '/stop', body: payload })))
      headers.set(k, v)
    headers.set('content-length', String(MAX_BODY_BYTES + 1))
    const res = await server.handle(new Request('http://outpost.test/stop', { method: 'POST', headers, body: payload }))
    expect(res.status).toBe(413)
  })

  test('/health answers unsigned — and says nothing about the machine', async () => {
    const res  = await send(server, 'GET', '/health', undefined, { key: null })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true, version: '0.1.0', server_id: 'srv-1' })
  })

  test('an unsigned command is refused', async () => {
    // /exec runs a shell command as this process's user. An unsigned request
    // reaching it is remote code execution with extra steps, which is why the
    // default is refuse and a route opts out rather than in.
    for (const path of ['/exec', '/deploy', '/pull', '/stop', '/health-check', '/system/prune', '/system/upgrade', '/system/reboot']) {
      const res = await send(server, 'POST', path, { command: 'id' }, { key: null })
      expect(res.status).toBe(401)
    }
  })

  test('a signature from another key pair is refused', async () => {
    const res = await send(server, 'POST', '/exec', { command: 'id' }, { key: (await generateSigningKeys()).privateKey })
    expect(res.status).toBe(401)
  })

  test('a signature for another path does not move onto /exec', async () => {
    const res = await send(server, 'POST', '/exec', { command: 'id' }, { signPath: '/health-check' })
    expect(res.status).toBe(401)
  })

  test('a replayed signature is refused the second time', async () => {
    const body    = { command: 'id' }
    const payload = JSON.stringify(body)
    const headers = await sign({ privateKey: HUB.privateKey, method: 'POST', path: '/exec', body: payload })
    const hit = () => server.handle(new Request('http://outpost.test/exec', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload,
    }))
    expect((await hit()).status).toBe(200)
    expect((await hit()).status).toBe(401)
  })

  // FJS-D1799: the nonce store dies with the process, so a signature stamped
  // before this one started is refused rather than trusted to be unspent.
  test('a request signed before this process started is refused, and says to send it again', async () => {
    const payload = JSON.stringify({ command: 'id' })
    const headers = await sign({ privateKey: HUB.privateKey, method: 'POST', path: '/exec', body: payload, timestamp: Math.floor(Date.now() / 1000) - 60 })
    const res = await server.handle(new Request('http://outpost.test/exec', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload,
    }))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('predates the restart')
    // Unsigned callers learn nothing of when this process started.
    expect((await send(server, 'POST', '/exec', { command: 'id' }, { key: null })).status).toBe(401)
  })

  test('an unknown path is a 404, and only once it is signed', async () => {
    expect((await send(server, 'POST', '/rm-rf', {}, { key: null })).status).toBe(401)
    expect((await send(server, 'POST', '/rm-rf', {})).status).toBe(404)
  })
})

describe('what the machine is asked to do', () => {
  // The clone is faked, so the file a build reads has to be planted: a context
  // with no Dockerfile is refused by name before docker build (FJS-D1570).
  for (const context of ['', 'services/web']) {
    mkdirSync(`${CONFIG.workDir}/app-1/${context}`, { recursive: true })
    writeFileSync(`${CONFIG.workDir}/app-1/${context}/Dockerfile`.replace('//', '/'), 'FROM oven/bun\n')
  }

  test('a build answers the hash of the release surface it was built beside', async () => {
    mkdirSync(`${CONFIG.workDir}/app-1/db`, { recursive: true })
    writeFileSync(`${CONFIG.workDir}/app-1/db/release.snapshot.md`, '# surface\n')
    const fake = fakeRunner({
      'docker image inspect': { stdout: DIGEST + '\n' },
      'git -C':               { stdout: 'c0ffee\n' },
      'test -d':              { exitCode: 1 },
    })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir: CONFIG.workDir, deployKeyDir: CONFIG.deployKeyDir }),
      inspector: createInspector({ run: fake.run }),
    })
    const source = { kind: 'git', repo: 'https://git.test/acme/web.git', branch: 'main' }
    const built  = await (await send(server, 'POST', '/build', { ...SLUGS, app_id: 'app-1', source, image: 'acme-web' })).json()
    expect(built.schema_hash).toBe(createHash('sha256').update('# surface\n').digest('hex'))

    rmSync(`${CONFIG.workDir}/app-1/db`, { recursive: true })
    const bare = await (await send(server, 'POST', '/build', { ...SLUGS, app_id: 'app-1', source, image: 'acme-web' })).json()
    expect(bare.schema_hash).toBeNull()
  })

  test('a git deploy builds here, then runs what it built', async () => {
    // V1: the Outpost is co-resident with Basecamp, so building on the target
    // is the honest answer rather than a compromise (IDEAS/deploy-plane.md).
    const fake  = fakeRunner({
      'docker image inspect': { stdout: DIGEST + '\n' },
      'git -C':               { stdout: 'c0ffee\n' },
      'docker run':           { stdout: 'container-1\n' },
      'test -d':              { exitCode: 1 },
    })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir: CONFIG.workDir, deployKeyDir: CONFIG.deployKeyDir }),
      inspector: createInspector({ run: fake.run }),
    })

    const res  = await send(server, 'POST', '/deploy', { ...SLUGS,
      deployment_id: 'dep-1', app_id: 'app-1', image: 'acme-web',
      source: { kind: 'git', repo: 'https://git.test/acme/web.git', branch: 'main' },
      config: { env: { NODE_ENV: 'production' }, port: 3000 },
    })
    const body = await res.json()

    expect(res.status).toBe(200)
    // The digest is read off the built image and answered back. Basecamp
    // records it on `Deployment.builtImage` and addresses every later step by
    // it — a tag is a name and two builds share it.
    expect(body.digest).toBe(DIGEST)
    expect(isDigest(body.digest)).toBe(true)
    expect(body.commit_sha).toBe('c0ffee')

    const argv = fake.calls.map(c => c.join(' '))
    expect(argv.some(c => c.startsWith('git clone --depth 1 --branch main -- https://git.test/acme/web.git'))).toBe(true)
    expect(argv.some(c => c.startsWith('docker build -t acme-web'))).toBe(true)
    // Started by the BYTES, and for an image built here that is the id on its
    // own. `acme-web@<id>` is what this used to send, and it is a reference no
    // daemon resolves: an image built on this machine has no REPO digest, so
    // docker read the name@sha256 form as a pull and every git deploy failed
    // with *pull access denied* having just built successfully (`FJS-919`).
    expect(argv.find(c => c.startsWith('docker run -d'))).toContain(DIGEST)
    expect(argv.find(c => c.startsWith('docker run -d'))).not.toContain(`acme-web@${DIGEST}`)
    // The old container is set aside under `_replaced` and stopped before the
    // new one takes its name, and removed only once the new one is healthy.
    const at = (c) => argv.indexOf(c)
    expect(at('docker rename fjs--acme-prod-web-app-1 fjs--acme-prod-web-app-1_replaced')).toBeGreaterThan(-1)
    expect(at('docker stop fjs--acme-prod-web-app-1_replaced')).toBeGreaterThan(at('docker rename fjs--acme-prod-web-app-1 fjs--acme-prod-web-app-1_replaced'))
    expect(argv.findIndex(c => c.startsWith('docker run -d'))).toBeGreaterThan(at('docker stop fjs--acme-prod-web-app-1_replaced'))
    expect(argv.lastIndexOf('docker rm -f fjs--acme-prod-web-app-1_replaced')).toBeGreaterThan(argv.findIndex(c => c.startsWith('docker run -d')))
    expect(argv).not.toContain('docker rm -f fjs--acme-prod-web-app-1')
  })

  // FJS-D1484: each app on a box is a host uid of its own, so one that
  // escapes its container is a stranger to every other app's volume.
  describe('an image with a USER runs as the app\'s own uid', () => {
    const release = async (docker, app_id, config = { port: 3000, volumePath: '/db' }) => {
      const server = createOutpostServer(CONFIG, { docker, inspector: createInspector({ run: async () => ({ exitCode: 0, stdout: '', stderr: '' }) }) })
      return send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: `dep-${app_id}`, app_id, image: DIGEST, config })
    }
    const machine = (user = '"bun"\n') => {
      const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'docker run': { stdout: 'c-1\n' }, user: { stdout: user } })
      const uidFile = join(mkdtempSync(join(tmpdir(), 'outpost-uids-')), 'uids.json')
      return { fake, uidFile, docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir: CONFIG.workDir, uidFile }) }
    }
    const runs = (fake) => fake.calls.map(c => c.join(' ')).filter(c => c.startsWith('docker run') && !c.includes('litestone release'))

    test('the data directory is handed to the uid after the old container stops', async () => {
      const m = machine()
      expect((await release(m.docker, 'app-1')).status).toBe(200)
      const argv = m.fake.calls.map(c => c.join(' '))
      const [chown, app] = runs(m.fake)
      expect(chown).toBe(`docker run --rm --user 0:0 --entrypoint chown --mount type=bind,src=${APPS}/app-1/data,dst=/db ${DIGEST} -R 400000:400000 /db`)
      expect(argv.indexOf(chown)).toBeGreaterThan(argv.indexOf('docker stop fjs--acme-prod-web-app-1_replaced'))
      expect(app).toContain('--user 400000:400000')
      expect(app).toContain(`--mount type=bind,src=${APPS}/app-1/data,dst=/db`)
    })

    test('every volume is handed to the uid in the one chown', async () => {
      const m = machine()
      expect((await release(m.docker, 'app-1', { port: 3000, volumePath: '/db', volumes: [{ name: 'uploads', path: '/srv/uploads' }] })).status).toBe(200)
      const [chown, app] = runs(m.fake)
      expect(chown).toBe(`docker run --rm --user 0:0 --entrypoint chown --mount type=bind,src=${APPS}/app-1/data,dst=/db --mount type=bind,src=${APPS}/app-1/volumes/uploads,dst=/srv/uploads ${DIGEST} -R 400000:400000 /db /srv/uploads`)
      expect(app).toContain(`--mount type=bind,src=${APPS}/app-1/volumes/uploads,dst=/srv/uploads`)
    })

    test('an App in a group joins its network under its service name, and one in none stays on the default bridge (FJS-D2530)', async () => {
      const m = machine()
      expect((await release(m.docker, 'app-1', { port: 3000, network: { name: 'fjs-g-0a1b2c3d4e5f', alias: 'db' } })).status).toBe(200)
      expect(runs(m.fake).at(-1)).toContain('--network fjs-g-0a1b2c3d4e5f --network-alias db')
      const loose = machine()
      expect((await release(loose.docker, 'app-2', { port: 3000 })).status).toBe(200)
      expect(runs(loose.fake).at(-1)).not.toContain('--network')
      expect(loose.fake.calls.some(c => c[1] === 'network')).toBe(false)
    })

    test('a group network is made on its first sibling\'s release, not internal', async () => {
      const fake = fakeRunner({ 'docker network inspect': { exitCode: 1, stderr: 'no such network' }, 'docker image inspect': { stdout: DIGEST + '\n' }, 'docker run': { stdout: 'c-1\n' }, user: { stdout: '""\n' } })
      const docker = createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir: CONFIG.workDir })
      await release(docker, 'app-1', { port: 3000, network: { name: 'fjs-g-0a1b2c3d4e5f', alias: 'web' } })
      expect(fake.calls.find(c => c[2] === 'create')).toEqual(['docker', 'network', 'create', '--label', 'fjs.group=fjs-g-0a1b2c3d4e5f', 'fjs-g-0a1b2c3d4e5f'])
    })

    test('a network name or alias that is not one, or a key this Outpost cannot honor, is refused before anything runs', () => {
      expect(checkNetwork(undefined)).toBeNull()
      expect(checkNetwork({ name: 'fjs-g-abc', alias: 'clickhouse.db' })).toEqual({ name: 'fjs-g-abc', alias: 'clickhouse.db' })
      expect(() => checkNetwork({ name: 'host', alias: 'db' })).toThrow(/not a group network/)
      expect(() => checkNetwork({ name: 'fjs-g-abc', alias: '-x' })).toThrow(/not a service name/)
      expect(() => checkNetwork({ name: 'fjs-g-abc', alias: 'db', hosts: [] })).toThrow(/network\.hosts is not something this Outpost can do/)
    })

    test('a uid is recorded once per app and never shared', async () => {
      const m = machine()
      await release(m.docker, 'app-1')
      await release(m.docker, 'app-2')
      await release(m.docker, 'app-1')
      expect(JSON.parse(readFileSync(m.uidFile, 'utf8'))).toEqual({ 'app-1': 400000, 'app-2': 400001 })
      expect(runs(m.fake).filter(c => !c.includes('chown')).map(c => /--user (\S+)/.exec(c)[1])).toEqual(['400000:400000', '400001:400001', '400000:400000'])
    })

    test('an image that runs as root is left as root, and no uid is handed out', async () => {
      for (const user of ['""\n', '"root"\n', '"0:0"\n']) {
        const m = machine(user)
        await release(m.docker, 'app-1')
        expect(runs(m.fake).some(c => c.includes('--user') || c.includes('chown'))).toBe(false)
        expect(existsSync(m.uidFile)).toBe(false)
      }
    })
  })

  // A draft's review build (FJS-D1251): the repository's code runs in
  // throwaway containers, and the token reaches only the upload's.
  describe('a site preview', () => {
    const SITE = { kind: 'git', repo: 'https://git.test/acme/site.git', path: 'site' }
    const BODY = { app_id: 'app-1', source: SITE, branch: 'draft/spring', alias: 'spring',
      cloudflare: { token: 'cf-secret-token', account_id: 'acct-1' } }
    const UPLOAD = 'Worker Version ID: v1\nVersion Preview URL: https://0a1b2c3d-harbor.kobami.workers.dev\n'
      + 'Version Preview Alias URL: https://spring-harbor.kobami.workers.dev\n'
    const serverFor = (answers = {}) => {
      const fake = fakeRunner({ 'git -C': { stdout: 'c0ffee\n' }, 'docker run --rm': { stdout: UPLOAD }, ...answers })
      const envs = []
      const run = async (argv, opts) => {
        if (opts?.env && argv[0] !== 'git') envs.push({ argv: argv.join(' '), env: opts.env })
        return fake.run(argv)
      }
      const workDir = mkdtempSync(join(tmpdir(), 'outpost-preview-'))
      // What the clone would have laid down: a site commits its lockfile.
      mkdirSync(`${workDir}/app-1.preview`)
      writeFileSync(`${workDir}/app-1.preview/bun.lock`, '{}')
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run, workDir, deployKeyDir: CONFIG.deployKeyDir }), inspector: createInspector({ run }), log: { warn() {}, error() {} },
      })
      return { server, workDir, envs, argv: () => fake.calls.map(c => c.join(' ')) }
    }

    test('installs, builds and uploads in three containers, and answers the aliased URL and the commit', async () => {
      const { server, workDir, argv } = serverFor()
      const res = await send(server, 'POST', '/site/preview', BODY)
      const body = await res.json()

      expect(res.status).toBe(200)
      expect(body).toEqual({ commit_sha: 'c0ffee', url: 'https://spring-harbor.kobami.workers.dev',
        version_url: 'https://0a1b2c3d-harbor.kobami.workers.dev' })
      const runs = argv().filter(c => c.startsWith('docker run --rm'))
      expect(runs.map(c => c.split(` oven/bun:${Bun.version} `)[1])).toEqual([
        'bun install --frozen-lockfile', 'bun x site-kit build . --preview', 'bun x site-kit deploy . --preview spring',
      ])
      expect(runs[0]).toContain('-w /src/site ')
      expect(runs[1]).toContain('-w /src/site ')
      expect(runs.every(c => c.includes(`--mount type=bind,source=${workDir}/app-1.preview,target=/src`))).toBe(true)
      expect(argv().some(c => c.includes(`fetch --quiet --depth 1 -- ${SITE.repo} +refs/heads/draft/spring:refs/heads/build`))).toBe(true)
      expect(argv().at(-1)).toBe(`rm -rf ${workDir}/app-1.preview`)
      expect(existsSync(`${workDir}/app-1.preview-cache`)).toBe(true)
    })

    test('the token reaches the upload alone, through the environment and in no argv', async () => {
      const { server, envs, argv } = serverFor()
      await send(server, 'POST', '/site/preview', BODY)

      expect(envs).toHaveLength(1)
      expect(envs[0].argv).toContain('-e CLOUDFLARE_API_TOKEN -e CLOUDFLARE_ACCOUNT_ID')
      expect(envs[0].argv).toContain('site-kit deploy')
      expect(envs[0].env).toEqual({ CLOUDFLARE_API_TOKEN: 'cf-secret-token', CLOUDFLARE_ACCOUNT_ID: 'acct-1' })
      expect(argv().some(c => c.includes('cf-secret-token'))).toBe(false)
    })

    test('the editor\'s basecamp page reaches the build alone, as SITE_EDITOR', async () => {
      const { server, argv } = serverFor()
      const editor = 'https://basecamp.test/sites/app-1/?draft=spring'
      await send(server, 'POST', '/site/preview', { ...BODY, editor })
      const runs = argv().filter(c => c.startsWith('docker run --rm'))
      expect(runs.map(c => c.includes(`-e SITE_EDITOR=${editor}`))).toEqual([false, true, false])
    })

    test('a failed build is the machine\'s words, uploads nothing, and removes the checkout', async () => {
      const { server, workDir, envs, argv } = serverFor({ 'docker run --rm': { exitCode: 1, stderr: 'site-kit build: no content/routes\n' } })
      const res = await send(server, 'POST', '/site/preview', BODY)

      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('no content/routes')
      expect(envs).toEqual([])
      expect(argv().at(-1)).toBe(`rm -rf ${workDir}/app-1.preview`)
    })

    // FJS-4267: bun keys a file: tarball's cache entry by the lockfile's
    // integrity, so the per-App cache served the old copy of a repacked one.
    test('a file: tarball that is not the one bun.lock recorded is refused by name before the install', async () => {
      const { server, workDir, argv } = serverFor()
      const dir = `${workDir}/app-1.preview`
      mkdirSync(`${dir}/vendor`, { recursive: true })
      writeFileSync(`${dir}/vendor/frontierjs-mesa-0.1.13.tgz`, 'repacked')
      writeFileSync(`${dir}/bun.lock`, lockFor('./vendor/frontierjs-mesa-0.1.13.tgz', 'packed'))
      const res = await send(server, 'POST', '/site/preview', BODY)
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('vendor/frontierjs-mesa-0.1.13.tgz is not the tarball bun.lock recorded')
      expect(argv().some(c => c.startsWith('docker run'))).toBe(false)
    })

    test('a refused upload is wrangler\'s reason, not its footer', async () => {
      const said = '\u001b[31m✘ [ERROR] A request to the Cloudflare API (/accounts/acct-1/workers/services/harbor) failed.\n\n'
        + '  Authentication failed (status: 400) [code: 9106]\n\nIf you think this is a bug, please open an issue\n🪵  Logs were written\n'
      const fake = fakeRunner({ 'git -C': { stdout: 'c0ffee\n' } })
      const run = async (argv) => argv.includes('deploy') ? { exitCode: 1, stdout: '', stderr: said } : fake.run(argv)
      const docker = createDocker({ appsDir: APPS, health: FAST, run, workDir: mkdtempSync(join(tmpdir(), 'outpost-preview-')), deployKeyDir: CONFIG.deployKeyDir })
      const server = createOutpostServer(CONFIG, { docker, inspector: createInspector({ run }), log: { warn() {}, error() {} } })

      const res = await send(server, 'POST', '/site/preview', BODY)
      expect(res.status).toBe(500)
      expect((await res.json()).error).toBe('the upload failed: A request to the Cloudflare API '
        + '(/accounts/acct-1/workers/services/harbor) failed. Authentication failed (status: 400) [code: 9106]')
    })

    test('an upload that names no aliased URL is refused', async () => {
      const { server } = serverFor({ 'docker run --rm': { stdout: 'Uploaded harbor\n' } })
      const res = await send(server, 'POST', '/site/preview', BODY)
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('named no preview URL aliased spring')
    })

    test.each([
      ['a branch shaped like an option', { branch: '--upload-pack=x' }],
      ['a branch with ..', { branch: 'draft/../main' }],
      ['an alias that is not a label', { alias: 'Spring Sale' }],
      ['a source path outside the checkout', { source: { ...SITE, path: '../etc' } }],
      ['no token', { cloudflare: { account_id: 'acct-1' } }],
      ['an editor that is not an http(s) address', { editor: 'javascript:alert(1)' }],
    ])('%s is refused before anything runs', async (_, over) => {
      const { server, argv } = serverFor()
      const res = await send(server, 'POST', '/site/preview', { ...BODY, ...over })
      expect(res.status).toBe(500)
      expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker '))).toBe(false)
    })
  })

  // A publish (owner-editing 1.4): the preview's containers, without
  // --preview, from the one commit basecamp decided to ship.
  describe('a site publish', () => {
    const SITE   = { kind: 'git', repo: 'https://git.test/acme/site.git', path: 'site' }
    const COMMIT = 'c0ffee'.padEnd(40, '0')
    const BODY   = { app_id: 'app-1', source: SITE, branch: 'draft/spring', commit: COMMIT,
      cloudflare: { token: 'cf-secret-token', account_id: 'acct-1' } }
    const DEPLOY = 'Uploaded harbor\nDeployed harbor triggers\n  https://harbor.kobami.workers.dev\n  harbor.example.com (custom domain)\n'
    const serverFor = (answers = {}) => {
      const fake = fakeRunner({ 'git -C': { stdout: COMMIT + '\n' }, 'docker run --rm': { stdout: DEPLOY }, ...answers })
      const envs = []
      const run = async (argv, opts) => {
        if (opts?.env && argv[0] !== 'git') envs.push({ argv: argv.join(' '), env: opts.env })
        return fake.run(argv)
      }
      const workDir = mkdtempSync(join(tmpdir(), 'outpost-publish-'))
      // What the clone would have laid down: a site commits its lockfile.
      mkdirSync(`${workDir}/app-1.release`)
      writeFileSync(`${workDir}/app-1.release/bun.lock`, '{}')
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run, workDir, deployKeyDir: CONFIG.deployKeyDir }), inspector: createInspector({ run }), log: { warn() {}, error() {} },
      })
      return { server, workDir, envs, argv: () => fake.calls.map(c => c.join(' ')) }
    }

    test('builds and deploys without --preview, and answers the commit and the Worker\'s URL', async () => {
      const { server, workDir, envs, argv } = serverFor()
      const res = await send(server, 'POST', '/site/publish', BODY)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ commit_sha: COMMIT, url: 'https://harbor.kobami.workers.dev' })
      const runs = argv().filter(c => c.startsWith('docker run --rm'))
      expect(runs.map(c => c.split(` oven/bun:${Bun.version} `)[1])).toEqual([
        'bun install --frozen-lockfile', 'bun x site-kit build .', 'bun x site-kit deploy .',
      ])
      expect(runs.every(c => c.includes(`--mount type=bind,source=${workDir}/app-1.release,target=/src`))).toBe(true)
      expect(envs).toHaveLength(1)
      expect(argv().some(c => c.includes('cf-secret-token'))).toBe(false)
      expect(argv().at(-1)).toBe(`rm -rf ${workDir}/app-1.release`)
    })

    // A private repository's site step failed at the fetch while the image's
    // clone of the same commit had just succeeded with the key.
    test('every git names the App\'s deploy key', async () => {
      const gits = []
      const fake = fakeRunner({ 'git -C': { stdout: COMMIT + '\n' }, 'docker run --rm': { stdout: 'https://harbor.kobami.workers.dev\n' } })
      const run = async (argv, opts) => { if (argv[0] === 'git') gits.push(opts?.env); return fake.run(argv) }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run, workDir: mkdtempSync(join(tmpdir(), 'outpost-publish-')), deployKeyDir: CONFIG.deployKeyDir }),
        inspector: createInspector({ run }), log: { warn() {}, error() {} },
      })
      await send(server, 'POST', '/site/publish', BODY)

      expect(gits.length).toBeGreaterThan(1)
      for (const env of gits) expect(env?.GIT_SSH_COMMAND).toContain(`-i '${join(CONFIG.deployKeyDir, 'app-1')}'`)
    })

    test('a branch no longer at the decided commit is refused before anything runs in a container', async () => {
      const { server, argv } = serverFor({ 'git -C': { stdout: 'beef'.padEnd(40, '0') + '\n' } })
      const res = await send(server, 'POST', '/site/publish', BODY)

      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('moved since the release was decided')
      expect(argv().some(c => c.startsWith('docker run -d'))).toBe(false)
    })

    test('a commit that is not a commit id is refused before anything runs', async () => {
      const { server, argv } = serverFor()
      const res = await send(server, 'POST', '/site/publish', { ...BODY, commit: '--upload-pack=x' })
      expect(res.status).toBe(500)
      expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker '))).toBe(false)
    })
  })

  // An API App's site/ after its release (site-hosting step 9): built against
  // a backup of the serving container's database, uploaded by `sierra site`.
  describe('an app site publish', () => {
    const APP    = { kind: 'git', repo: 'https://git.test/acme/thod.git', branch: 'main' }
    const COMMIT = 'c0ffee'.padEnd(40, '0')
    const BODY   = { app_id: 'app-1', source: APP, branch: 'main', commit: COMMIT,
      cloudflare: { token: 'cf-secret-token', account_id: 'acct-1' },
      app: { volume_path: '/db', env: { ENCRYPTION_KEY: 'enc-secret', DATABASE_URL: '/db/main.db' } } }
    const DEPLOY = 'Deployed thod-com triggers\n  https://thod-com.kobami.workers.dev\n'
    // `site` and `db` lay down what the clone and `docker cp` would have written.
    const serverFor = ({ site = true, db = true, deployed = 0 } = {}) => {
      const workDir = mkdtempSync(join(tmpdir(), 'outpost-app-site-'))
      mkdirSync(`${workDir}/app-1.release`)
      writeFileSync(`${workDir}/app-1.release/bun.lock`, '{}')
      if (site) mkdirSync(`${workDir}/app-1.release/site/config`, { recursive: true }), writeFileSync(`${workDir}/app-1.release/site/config/vite.config.js`, '')
      if (db) mkdirSync(`${workDir}/app-1.release.db`, { recursive: true }), writeFileSync(`${workDir}/app-1.release.db/main.db`, '')
      const fake = fakeRunner({ 'git -C': { stdout: COMMIT + '\n' }, 'docker run --rm': { stdout: DEPLOY } })
      const envs = []
      const run = async (argv, opts) => {
        if (opts?.env && argv[0] !== 'git') envs.push({ argv: argv.join(' '), env: opts.env })
        if (argv.includes('--deployed')) { await fake.run(argv); return { exitCode: deployed, stdout: deployed === 3 ? '✗ thod-com has no deployment\n' : '', stderr: '' } }
        return fake.run(argv)
      }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run, workDir, deployKeyDir: CONFIG.deployKeyDir }), inspector: createInspector({ run }), log: { warn() {}, error() {} },
      })
      return { server, workDir, envs, argv: () => fake.calls.map(c => c.join(' ')) }
    }
    const tail = (c) => c.split(` oven/bun:${Bun.version} `)[1]

    test('probes, copies the database from inside the container, builds against the copy and deploys', async () => {
      const { server, workDir, envs, argv } = serverFor()
      const res = await send(server, 'POST', '/site/publish', BODY)

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ commit_sha: COMMIT, url: 'https://thod-com.kobami.workers.dev' })
      const runs = argv().filter(c => c.startsWith('docker run --rm'))
      expect(runs.map(tail)).toEqual([
        'bun install --frozen-lockfile', 'bun x sierra site --deployed',
        'bun --bun vite build -c config/vite.config.js', 'bun x sierra site --deploy',
      ])
      expect(runs.slice(1).every(c => c.includes('-w /src/site'))).toBe(true)
      const backup = argv().find(c => c.startsWith('docker exec -w /app fjs--acme-prod-web-app-1 bunx litestone backup /db/backups/site-build-'))
      expect(backup).toBeDefined()
      const inner = backup.split(' ')[8]
      expect(argv()).toContain(`docker cp fjs--acme-prod-web-app-1:${inner}/. ${workDir}/app-1.release.db`)
      expect(argv()).toContain(`docker exec fjs--acme-prod-web-app-1 rm -rf ${inner}`)

      // The copy is the build's database; the App's own DATABASE_URL is not passed.
      expect(runs[2]).toContain(`--mount type=bind,source=${workDir}/app-1.release.db,target=/db -e DATABASE_URL=/db/main.db -e ENCRYPTION_KEY`)
      const build = envs.find(e => e.argv.includes('vite build'))
      expect(build.env).toEqual({ ENCRYPTION_KEY: 'enc-secret' })
      // Secrets ride the client's environment, never argv, and the token only the probe and the upload.
      expect(argv().some(c => c.includes('cf-secret-token') || c.includes('enc-secret'))).toBe(false)
      expect(envs.filter(e => e.env.CLOUDFLARE_API_TOKEN).map(e => tail(e.argv))).toEqual(['bun x sierra site --deployed', 'bun x sierra site --deploy'])
      expect(argv().at(-1)).toBe(`rm -rf ${workDir}/app-1.release ${workDir}/app-1.release.db`)
    })

    test('a commit with no site/ is skipped before an install, and needs no token', async () => {
      const { server, argv } = serverFor({ site: false })
      const res = await send(server, 'POST', '/site/publish', { ...BODY, cloudflare: undefined })
      expect(res.status).toBe(200)
      expect((await res.json()).skipped).toBe('c0ffee0 has no site/ surface')
      expect(argv().some(c => c.startsWith('docker '))).toBe(false)
    })

    test('a Worker with no deployment is skipped before the database is touched (FJS-D1688)', async () => {
      const { server, argv } = serverFor({ deployed: 3 })
      const res = await send(server, 'POST', '/site/publish', BODY)
      expect(res.status).toBe(200)
      expect((await res.json()).skipped).toContain('thod-com has no deployment')
      expect(argv().some(c => c.startsWith('docker exec') || c.includes('vite build'))).toBe(false)
    })

    test('a Worker nobody could ask about fails, in sierra\'s words', async () => {
      const { server } = serverFor({ deployed: 1 })
      const res = await send(server, 'POST', '/site/publish', BODY)
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('could not tell whether the site\'s Worker is deployed')
    })

    test('a backup that wrote no main.db is refused before the build, which would prerender an empty database', async () => {
      const { server, argv } = serverFor({ db: false })
      const res = await send(server, 'POST', '/site/publish', BODY)
      expect(res.status).toBe(500)
      expect((await res.json()).error).toBe('litestone backup in fjs--acme-prod-web-app-1 wrote no main.db')
      expect(argv().some(c => c.includes('vite build'))).toBe(false)
    })

    test.each([
      ['a relative volume path', { app: { volume_path: 'db' } }],
      ['a volume path with ..', { app: { volume_path: '/db/../etc' } }],
      ['a variable name carrying a value', { app: { volume_path: '/db', env: { 'A=b': 'x' } } }],
      ['no commit', { commit: undefined }],
    ])('%s is refused before anything runs', async (_, over) => {
      const { server, argv } = serverFor()
      const res = await send(server, 'POST', '/site/publish', { ...BODY, ...over })
      expect(res.status).toBe(500)
      expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker '))).toBe(false)
    })
  })

  // A build of its own, so a failing one is a red "Build image" step and the
  // live container is never touched (FJS-1496).
  describe('a build on its own', () => {
    const GIT = { kind: 'git', repo: 'https://git.test/acme/web.git', branch: 'main' }
    const serverFor = (answers, { workDir = CONFIG.workDir } = {}) => {
      const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'test -d': { exitCode: 1 }, ...answers })
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir, deployKeyDir: CONFIG.deployKeyDir }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      return { fake, server, argv: () => fake.calls.map(c => c.join(' ')) }
    }

    test('/build answers the digest and the commit, and starts nothing', async () => {
      const { server, argv } = serverFor({ 'git -C': { stdout: 'c0ffee\n' } })
      const body = await (await send(server, 'POST', '/build', { app_id: 'app-1', source: GIT, image: 'fjs-app-1:dep-1' })).json()

      expect(body.digest).toBe(DIGEST)
      expect(body.commit_sha).toBe('c0ffee')
      expect(argv().some(c => c.startsWith('docker build -t fjs-app-1:dep-1'))).toBe(true)
      expect(argv().some(c => c.startsWith('docker run') || c.startsWith('docker rename'))).toBe(false)
    })

    test('a clone that fails is the build failing, with git\'s words', async () => {
      // Ignored, the build ran over an empty directory or the last checkout.
      const { server, argv } = serverFor({ 'git clone': { exitCode: 128, stderr: 'fatal: repository not found\n' } })
      const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: GIT, image: 'x' })

      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('repository not found')
      expect(argv().some(c => c.startsWith('docker build'))).toBe(false)
    })

    test('a source path is the build context, inside the checkout', async () => {
      // Ignored, a repo with its Dockerfile in a subdirectory built the root (FJS-2123).
      const { server, argv } = serverFor({ 'git -C': { stdout: 'c0ffee\n' } })
      const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: { ...GIT, path: 'services/web' }, image: 'x' })

      expect(res.status).toBe(200)
      expect(argv().some(c => c === `docker build -t x ${CONFIG.workDir}/app-1/services/web`)).toBe(true)
    })

    test.each(['../etc', '/etc', 'a/../..', 'a\\b', 'a//b', '-f/x', '.'])('a source path of %j is refused before anything runs', async (path) => {
      const { server, argv } = serverFor({})
      const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: { ...GIT, path }, image: 'x' })

      expect(res.status).toBe(500)
      expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker build'))).toBe(false)
    })

    test('a source that is not git is refused', async () => {
      const { server } = serverFor({})
      const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: { kind: 'image', image: 'nginx' } })
      expect(res.status).toBe(500)
    })

    // The clone follows the App (FJS-3560): an App patched from one repository
    // to another released the old one's HEAD twice, green, because the clone
    // kept the origin it was first made with.
    describe('a clone on this machine follows source.repo', () => {
      const dir = `${CONFIG.workDir}/app-1`
      const cloneWith = (origin) => {
        const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'test -d': { exitCode: 0 }, 'git -C': { stdout: 'c0ffee\n' } })
        const run = (argv, opts) => argv[3] === 'remote' && argv[4] === 'get-url'
          ? Promise.resolve(origin === null ? { exitCode: 2, stdout: '', stderr: 'error: No such remote' } : { exitCode: 0, stdout: `${origin}\n`, stderr: '' })
          : fake.run(argv, opts)
        const server = createOutpostServer(CONFIG, {
          docker: createDocker({ appsDir: APPS, health: FAST, run, workDir: CONFIG.workDir, deployKeyDir: CONFIG.deployKeyDir }), inspector: createInspector({ run }),
          log: { warn() {}, error() {} },
        })
        return { server, argv: () => fake.calls.map(c => c.join(' ')) }
      }

      test('the same origin is fetched, reset and cleaned, never recloned', async () => {
        const { server, argv } = cloneWith(GIT.repo)
        const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: GIT, image: 'x' })

        expect(res.status).toBe(200)
        expect(argv()).toContain(`git -C ${dir} fetch --depth 1 -- origin main`)
        expect(argv()).toContain(`git -C ${dir} reset --hard FETCH_HEAD`)
        // A file the last checkout left behind would join the build context.
        expect(argv()).toContain(`git -C ${dir} clean -fdx`)
        expect(argv().some(c => c.startsWith('git clone') || c.startsWith('rm -rf'))).toBe(false)
      })

      test('a branch beginning with a dash is refused before git runs', async () => {
        const { server, argv } = cloneWith(GIT.repo)
        const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: { ...GIT, branch: '--upload-pack=x' }, image: 'x' })

        expect(res.status).toBeGreaterThanOrEqual(400)
        expect(argv().some(c => c.startsWith('git'))).toBe(false)
      })

      test('a different origin is removed and cloned from source.repo', async () => {
        const { server, argv } = cloneWith('/tmp/stand-in/web')
        const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: GIT, image: 'x' })

        expect(res.status).toBe(200)
        const at = (c) => argv().indexOf(c)
        expect(at(`rm -rf -- ${dir}`)).toBeGreaterThan(-1)
        expect(at(`git clone --depth 1 --branch main -- ${GIT.repo} ${dir}`)).toBeGreaterThan(at(`rm -rf -- ${dir}`))
        expect(argv().some(c => c.startsWith('git -C') && c.includes('fetch'))).toBe(false)
        expect(argv().some(c => c.startsWith('docker build -t x'))).toBe(true)
      })

      test('a clone with no origin is remade too', async () => {
        const { server, argv } = cloneWith(null)
        const res = await send(server, 'POST', '/build', { app_id: 'app-1', source: GIT, image: 'x' })

        expect(res.status).toBe(200)
        expect(argv()).toContain(`rm -rf -- ${dir}`)
        expect(argv().some(c => c.startsWith(`git clone --depth 1 --branch main -- ${GIT.repo}`))).toBe(true)
      })
    })

    test('/deploy given the digest of a build starts those bytes and builds nothing', async () => {
      const { server, argv } = serverFor({ 'docker run': { stdout: 'container-1\n' } })
      const res = await send(server, 'POST', '/deploy', { ...SLUGS,
        deployment_id: 'dep-1', app_id: 'app-1', image: 'fjs-app-1:dep-1', digest: DIGEST, source: GIT, config: { port: 3000 },
      })

      expect(res.status).toBe(200)
      expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker build'))).toBe(false)
      expect(argv().find(c => c.startsWith('docker run -d'))).toContain(DIGEST)
    })
  })

  describe('a release that fails puts the old container back (FJS-1765)', () => {
    // Short, or every case here waits thirty seconds for a container the fake
    // has already said is down.
    const HEALTH = { attempts: 2, intervalMs: 0, settleMs: 0 }
    const deployWith = (answers, { fetch, body = {} } = {}) => {
      const fake   = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, ...answers })
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, run: fake.run, fetch, health: HEALTH }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      const sent = send(server, 'POST', '/deploy', { ...SLUGS,
        deployment_id: 'dep-9', app_id: 'app-1', image: 'acme-web', digest: DIGEST, config: { port: 7300 }, ...body,
      })
      return { fake, sent, argv: () => fake.calls.map(c => c.join(' ')) }
    }

    test('docker refusing the run renames the old one back and starts it', async () => {
      // Measured before the fix: `rm -f` then a `run` exiting 125, and nothing
      // on the machine afterwards.
      const { sent, argv } = deployWith({
        'docker run': { exitCode: 125, stderr: 'Bind for 0.0.0.0:7300 failed: port is already allocated\n' },
      })
      const res = await sent
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('port is already allocated')
      expect(error).toContain('the previous container is serving again')

      const run = argv().findIndex(c => c.startsWith('docker run -d'))
      expect(argv().slice(run + 1)).toEqual(expect.arrayContaining([
        'docker rm -f fjs--acme-prod-web-app-1',
        'docker rename fjs--acme-prod-web-app-1_replaced fjs--acme-prod-web-app-1',
        'docker start fjs--acme-prod-web-app-1',
      ]))
      expect(argv().indexOf('docker start fjs--acme-prod-web-app-1')).toBeGreaterThan(argv().indexOf('docker rename fjs--acme-prod-web-app-1_replaced fjs--acme-prod-web-app-1'))
    })

    test('a start that never answers its health path is taken down, and the old one put back', async () => {
      let calls = 0
      // The new container answers 503 on every attempt; the restored one answers.
      const fetch = async () => (++calls <= HEALTH.attempts ? { ok: false, status: 503 } : { ok: true, status: 200 })
      const { sent, argv } = deployWith({
        'docker run':     { stdout: 'container-new\n' },
        'docker inspect': { stdout: '{"80/tcp":[{"HostIp":"","HostPort":"7300"}]}\n' },
      }, { fetch, body: { config: { port: 7300, containerPort: 80, healthCheck: '/healthz' } } })
      const res = await sent
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('started and is not healthy — http://127.0.0.1:7300/healthz answered 503')
      expect(error).toContain('the previous container is serving again')
      expect(argv()).toContain('docker rename fjs--acme-prod-web-app-1_replaced fjs--acme-prod-web-app-1')
      // The handle is spent, not deleted: no `rm -f _replaced` after the run.
      const run = argv().findIndex(c => c.startsWith('docker run -d'))
      expect(argv().slice(run)).not.toContain('docker rm -f fjs--acme-prod-web-app-1_replaced')
    })

    // FJS-4029: the wait is a deadline. Counting polls let a health path that
    // hangs cost HEALTH_CHECK_TIMEOUT_S plus the interval each, 180 s of a 30 s
    // budget. The clock is virtual: a hung ask spends its whole timeout.
    test('a health path that hangs ends the wait at the budget plus one check, not at budget times check', async () => {
      const clock = { t: 0 }
      const asked = []
      const fetch = async () => { asked.push(clock.t); clock.t += HEALTH_CHECK_TIMEOUT_S * 1000; throw new Error('timed out') }
      const fake  = fakeRunner({
        'docker image inspect': { stdout: DIGEST + '\n' }, 'docker run': { stdout: 'container-new\n' },
        'docker inspect': { stdout: '{"80/tcp":[{"HostIp":"","HostPort":"7300"}]}\n' },
      })
      const docker = createDocker({
        appsDir: APPS, run: fake.run, fetch,
        health: { intervalMs: 1_000, settleMs: 0, now: () => clock.t, sleep: async (ms) => { clock.t += ms } },
      })
      const server = createOutpostServer(CONFIG, { docker, inspector: createInspector({ run: fake.run }), log: { warn() {}, error() {} } })
      const res = await send(server, 'POST', '/deploy', { ...SLUGS,
        deployment_id: 'dep-9', app_id: 'app-1', image: 'acme-web', digest: DIGEST,
        config: { port: 7300, containerPort: 80, healthCheck: '/healthz', healthTimeout: 30 },
      })
      expect(res.status).toBe(500)
      // Asks at 0, 6, 12, 18 and 24 s; the next would start at 30 s, the deadline.
      const newRelease = asked.filter(t => t < 30_000)
      expect(newRelease).toEqual([0, 6_000, 12_000, 18_000, 24_000])
      // The put-back is a wait of its own, begun within one check of the budget.
      expect(asked[newRelease.length]).toBeLessThanOrEqual((30 + HEALTH_CHECK_TIMEOUT_S) * 1000)
    })

    test('a container that is not running after the start is the same failure', async () => {
      const { sent, argv } = deployWith({ 'docker run': { stdout: 'c\n' }, running: { stdout: 'false\n' } })
      const res = await sent
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('started and is not healthy — not running')
      expect(error).toContain('the previous container is back and is not healthy either')
      expect(argv()).toContain('docker start fjs--acme-prod-web-app-1')
    })

    test('a first deploy has nothing to put back, and says so', async () => {
      const { sent, argv } = deployWith({
        containers: [],
        'docker run': { exitCode: 125, stderr: 'invalid reference format\n' },
      })
      const res = await sent
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('there was no previous container to put back')
      expect(argv().some(c => c.startsWith('docker rename') || c.startsWith('docker stop'))).toBe(false)
    })

    test('a _replaced with nothing live beside it is the last good one, and is kept', async () => {
      // An Outpost that died between the rename and the run. Clearing the
      // handle there would delete the only container that ever worked.
      const fake = fakeRunner({
        'docker image inspect': { stdout: DIGEST + '\n' },
        'docker run':           { exitCode: 125, stderr: 'boom\n' },
        containers:             ['fjs--acme-prod-web-app-1_replaced'],
      })
      const run = fake.run
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, run, health: HEALTH }), inspector: createInspector({ run }),
        log: { warn() {}, error() {} },
      })
      const res = await send(server, 'POST', '/deploy', { ...SLUGS,
        deployment_id: 'dep-9', app_id: 'app-1', image: 'acme-web', digest: DIGEST, config: {},
      })
      expect((await res.json()).error).toContain('the previous container is serving again')
      const argv = fake.calls.map(c => c.join(' '))
      const run_ = argv.findIndex(c => c.startsWith('docker run -d'))
      expect(argv.slice(0, run_)).not.toContain('docker rm -f fjs--acme-prod-web-app-1_replaced')
      expect(argv).toContain('docker rename fjs--acme-prod-web-app-1_replaced fjs--acme-prod-web-app-1')
    })

    test('a container the slugs no longer name is set aside and put back under its own name', async () => {
      // The name is not the identity: the App was renamed since the last
      // release, and the label still finds the old container.
      const { sent, argv } = deployWith({
        containers: ['fjs--acme-prod-oldweb-app-1'],
        'docker run': { exitCode: 125, stderr: 'boom\n' },
      })
      await sent
      expect(argv()).toContain('docker rename fjs--acme-prod-oldweb-app-1 fjs--acme-prod-oldweb-app-1_replaced')
      expect(argv()).toContain('docker rename fjs--acme-prod-oldweb-app-1_replaced fjs--acme-prod-oldweb-app-1')
      expect(argv()).toContain('docker start fjs--acme-prod-oldweb-app-1')
    })

    // FJS-3853: one Running read passed a container the restart policy had
    // already brought back from a crash.
    test('with no health path, a container that restarts in the settle window is not healthy', async () => {
      let looks = 0
      const { sent, argv } = deployWith({ settled: () => ({ startedAt: `2026-11-02T00:00:0${looks}Z`, restarts: looks++ ? 1 : 0 }) })
      const res = await sent
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('restarted within')
      const run = argv().findIndex(c => c.startsWith('docker run -d'))
      expect(argv().slice(run)).toContain('docker rename fjs--acme-prod-web-app-1_replaced fjs--acme-prod-web-app-1')
      expect(argv().slice(run)).not.toContain('docker rm -f fjs--acme-prod-web-app-1_replaced')
    })

    // FJS-3888: answered `stopped: false`, the route went on to remove the
    // Caddy route of a container still serving.
    test('a stop docker refuses throws, rather than answering stopped: false', async () => {
      const fake   = fakeRunner({ 'docker rm -f': { exitCode: 1, stderr: 'Error response from daemon: cannot remove container\n' } })
      const docker = createDocker({ appsDir: APPS, run: fake.run, health: HEALTH })
      await expect(docker.stop({ appId: 'app-1' })).rejects.toThrow('cannot remove container')
    })

    // FJS-3849: two deploys for one app renamed each other's containers.
    test('two deploys for one app run one after the other, and a draining docker refuses a third', async () => {
      const fake   = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' } })
      const docker = createDocker({ appsDir: APPS, run: fake.run, health: HEALTH })
      const args   = { appId: 'app-1', project: 'acme', environment: 'prod', appSlug: 'web', image: 'acme-web', digest: DIGEST, config: {} }
      await Promise.all([docker.deploy(args), docker.deploy(args)])
      const argv  = fake.calls.map(c => c.join(' '))
      const runs  = argv.map((c, i) => c.startsWith('docker run -d') ? i : -1).filter(i => i >= 0)
      const asides = argv.map((c, i) => c === 'docker rename fjs--acme-prod-web-app-1 fjs--acme-prod-web-app-1_replaced' ? i : -1).filter(i => i >= 0)
      expect(runs).toHaveLength(2)
      expect(asides).toHaveLength(2)
      expect(asides[1]).toBeGreaterThan(argv.lastIndexOf('docker rm -f fjs--acme-prod-web-app-1_replaced', runs[1]))
      expect(asides[1]).toBeGreaterThan(runs[0])
      expect(await docker.drain(1_000)).toEqual({ drained: true, pending: [] })
      await expect(docker.stop({ appId: 'app-1' })).rejects.toThrow('shutting down')
    })

    // FJS-3849: the build and the route of a `/deploy` are inside the chain, so
    // a stop queued behind the call waits for all three, and `held` is what
    // lets the swap run inside its own caller.
    test('exclusive holds the app\'s chain, and a deploy that is held does not queue behind its caller', async () => {
      const fake   = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' } })
      const docker = createDocker({ appsDir: APPS, run: fake.run, health: HEALTH })
      const args   = { appId: 'app-1', project: 'acme', environment: 'prod', appSlug: 'web', image: 'acme-web', digest: DIGEST, config: {} }
      const order  = []
      const held = docker.exclusive('app-1', async () => {
        order.push('start')
        await docker.deploy({ ...args, held: true })
        order.push('end')
      })
      const stopped = docker.stop({ appId: 'app-1' }).then(() => order.push('stop'))
      await Promise.all([held, stopped])
      expect(order).toEqual(['start', 'end', 'stop'])
    })

    // FJS-3865: a process killed mid-swap left the app's last good release stopped.
    test('at start, a _replaced with nothing live beside it is renamed back and started', async () => {
      const fake = fakeRunner({
        containers:    ['fjs--acme-prod-web-app-1_replaced'],
        'docker ps -a': { stdout: 'fjs--acme-prod-web-app-1_replaced\tapp-1\nfjs--acme-prod-api-app-2\tapp-2\n' },
      })
      const docker = createDocker({ appsDir: APPS, run: fake.run, health: HEALTH })
      const said = []
      expect(await docker.reconcile({ log: { warn: m => said.push(m), error: m => said.push(m) } }))
        .toEqual({ restored: ['fjs--acme-prod-web-app-1'] })
      const argv = fake.calls.map(c => c.join(' '))
      expect(argv.indexOf('docker start fjs--acme-prod-web-app-1'))
        .toBeGreaterThan(argv.indexOf('docker rename fjs--acme-prod-web-app-1_replaced fjs--acme-prod-web-app-1'))
      expect(argv.some(c => c.includes('app-2'))).toBe(false)
      expect(said[0]).toContain('renamed back and started')
    })

    // FJS-D2044: a restart must not undo a release's refusal to put the old one back.
    test('a _replaced a failed non-additive release left stopped stays stopped across a restart, until the next release', async () => {
      const apps = mkdtempSync(join(tmpdir(), 'outpost-stayed-'))
      const fake = fakeRunner({
        containers:      ['fjs--acme-prod-web-app-1'],
        'docker run':    { stdout: 'c-1\n' },
        running:         { stdout: 'false\n' },
      })
      const docker = createDocker({ appsDir: apps, run: fake.run, health: { attempts: 1, intervalMs: 0, settleMs: 0 } })
      const err = await docker.deploy({ appId: 'app-1', project: 'acme', environment: 'prod', appSlug: 'web', image: 'acme-web', digest: DIGEST, config: { healthCheck: '/health' }, port: 7300, pivot: 'contract' }).catch(e => e)
      expect(err.stayedDown).toBe(true)

      const after = fakeRunner({ containers: ['fjs--acme-prod-web-app-1_replaced'], 'docker ps -a': { stdout: 'fjs--acme-prod-web-app-1_replaced\tapp-1\n' } })
      const again = createDocker({ appsDir: apps, run: after.run, health: { attempts: 1, intervalMs: 0, settleMs: 0 } })
      expect(await again.reconcile({ log: {} })).toEqual({ restored: [] })
      expect(after.calls.some(c => c[1] === 'start' || c[1] === 'rename')).toBe(false)
    })
  })

  describe('a served container is named for what runs in it, and found by its label', () => {
    const HEALTH = { attempts: 2, intervalMs: 0, settleMs: 0 }
    const deployWith = (answers, { body = {} } = {}) => {
      const fake   = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, ...answers })
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, run: fake.run, health: HEALTH }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      const sent = send(server, 'POST', '/deploy', { ...SLUGS,
        deployment_id: 'dep-9', app_id: 'app-1', image: 'acme-web', digest: DIGEST, config: { port: 7300 }, ...body,
      })
      return { sent, argv: () => fake.calls.map(c => c.join(' ')) }
    }

    test('the name is lowercased, anything outside [a-z0-9-] becomes a dash, and the id is cut to 8', () => {
      expect(containerName({ appId: 'app-1', project: 'Acme Co', environment: 'prod', appSlug: 'web_api' })).toBe('fjs--acme-co-prod-web-api-app-1')
      expect(containerName({ appId: '0123456789abcdef', project: 'a', environment: 'b', appSlug: 'c' })).toBe('fjs--a-b-c-01234567')
    })

    test('the run carries the identity label and the slug labels', async () => {
      const { sent, argv } = deployWith({ 'docker run': { stdout: 'c-1\n' } })
      expect((await sent).status).toBe(200)
      const run = argv().find(c => c.startsWith('docker run -d'))
      expect(run).toContain('--name fjs--acme-prod-web-app-1 ')
      for (const label of ['fjs.app=app-1', 'fjs.app.slug=web', 'fjs.project=acme', 'fjs.env=prod'])
        expect(run).toContain(`--label ${label}`)
    })

    test('the container is asked for by label, never by a name derived from the id', async () => {
      const { sent, argv } = deployWith({ 'docker run': { stdout: 'c-1\n' } })
      await sent
      expect(argv()).toContain('docker ps -a --filter label=fjs.app=app-1 --format {{.Names}}')
      expect(argv().some(c => c.includes('fjs-app-1'))).toBe(false)
    })

    test('a deploy without the slugs is refused before anything is touched', async () => {
      for (const field of ['project', 'environment', 'app_slug']) {
        const { sent, argv } = deployWith({}, { body: { [field]: undefined } })
        const res = await sent
        expect(res.status).toBe(500)
        expect((await res.json()).error).toContain(`needs the ${field}`)
        expect(argv().some(c => c.startsWith('docker rename') || c.startsWith('docker run'))).toBe(false)
      }
    })
  })

  test('and an image this machine does not hold is still addressed name@digest', async () => {
    // The other half, and the reason the local case is asked of the daemon
    // rather than assumed: both forms are `sha256:…` and nothing in the string
    // says which one it is. A registry digest names bytes the daemon can pull;
    // an id names bytes it already has.
    const fake = fakeRunner({
      'docker image inspect': { exitCode: 1, stderr: 'Error: No such image\n' },
      'docker run':           { stdout: 'container-2\n' },
    })
    const server = createOutpostServer(CONFIG, {
      docker:    createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir: CONFIG.workDir }),
      inspector: createInspector({ run: fake.run }),
    })

    const res = await send(server, 'POST', '/deploy', { ...SLUGS,
      deployment_id: 'dep-2', app_id: 'app-2', image: 'acme-web', digest: DIGEST, config: {},
    })
    expect(res.status).toBe(200)

    const argv = fake.calls.map(c => c.join(' '))
    expect(argv.find(c => c.startsWith('docker run -d'))).toContain(`acme-web@${DIGEST}`)
  })

  test('a volumePath is the app\'s host directory, made before the run, and a bad one removes nothing', async () => {
    // Every deploy removes the old container first, so a database started
    // without a volume is empty after its next release. Paired with a refused
    // path, which must be refused BEFORE the running container is taken away.
    const NAMES = mkdtempSync(join(tmpdir(), 'outpost-names-'))
    const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'docker run': { stdout: 'c\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, namesDir: NAMES, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
      log: { warn() {}, error() {} },
    })
    const ok = await send(server, 'POST', '/deploy', { ...SLUGS,
      deployment_id: 'dep-3', app_id: 'pg', image: 'postgres:16', config: { volumePath: '/var/lib/postgresql/data' },
    })
    expect(ok.status).toBe(200)
    expect(fake.calls.map(c => c.join(' ')).find(c => c.startsWith('docker run -d')))
      .toContain(`--mount type=bind,src=${APPS}/pg/data,dst=/var/lib/postgresql/data`)
    // Docker refuses a bind source that is not there and makes nothing.
    expect(statSync(join(APPS, 'pg', 'data')).isDirectory()).toBe(true)
    // The uuid is the key; a name beside `apps/` (never in it, where the
    // inspector would list the app twice) is how a person finds the directory.
    expect(realpathSync(join(NAMES, 'web-pg'))).toBe(realpathSync(join(APPS, 'pg')))

    fake.calls.length = 0
    const bad = await send(server, 'POST', '/deploy', { ...SLUGS,
      deployment_id: 'dep-4', app_id: 'pg', image: 'postgres:16', config: { volumePath: '/etc:/host' },
    })
    expect(bad.status).toBe(500)
    expect(fake.calls.some(c => c.join(' ').startsWith('docker rm'))).toBe(false)
  })

  test('each volume beside data is its own host directory, mounted at its path, and a bad list removes nothing', async () => {
    // FJS-D2529: a second path with no mount writes into the container's own
    // layer, and the next release starts it empty with nothing failing.
    const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'docker run': { stdout: 'c\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, namesDir: mkdtempSync(join(tmpdir(), 'outpost-names-')), health: FAST, run: fake.run }),
      inspector: createInspector({ run: fake.run }), log: { warn() {}, error() {} },
    })
    const ok = await send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: 'dep-v1', app_id: 'gitea', image: 'gitea:1',
      config: { volumePath: '/data', volumes: [{ name: 'repos', path: '/srv/repos' }, { name: 'config', path: '/etc/gitea/' }] },
    })
    expect(ok.status).toBe(200)
    const run = fake.calls.map(c => c.join(' ')).find(c => c.startsWith('docker run -d'))
    expect(run).toContain(`--mount type=bind,src=${APPS}/gitea/data,dst=/data`)
    expect(run).toContain(`--mount type=bind,src=${APPS}/gitea/volumes/repos,dst=/srv/repos`)
    expect(run).toContain(`--mount type=bind,src=${APPS}/gitea/volumes/config,dst=/etc/gitea`)
    expect(statSync(join(APPS, 'gitea', 'volumes', 'repos')).isDirectory()).toBe(true)
    expect(statSync(join(APPS, 'gitea', 'volumes', 'config')).isDirectory()).toBe(true)

    for (const volumes of [
      [{ name: 'data', path: '/x' }], [{ name: '../etc', path: '/x' }], [{ name: 'a', path: '/x' }, { name: 'a', path: '/y' }],
      [{ name: 'a', path: 'x' }], [{ name: 'a', path: '/x:/host' }], [{ name: 'a', path: '/x/../etc' }],
      [{ name: 'a', path: '/data' }], [{ name: 'a', path: '/data/inner' }], [{ name: 'a', path: '/' }],
      [{ name: 'a', path: '/x' }, { name: 'b', path: '/x/y' }], 'repos',
    ]) {
      fake.calls.length = 0
      const bad = await send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: 'dep-v2', app_id: 'gitea', image: 'gitea:1',
        config: { volumePath: '/data', volumes } })
      expect(bad.status).toBe(500)
      expect(fake.calls.some(c => c.join(' ').startsWith('docker rm') || c.join(' ').startsWith('docker stop'))).toBe(false)
    }
    // A list with no `data` volume to stand beside is refused too.
    expect(() => checkVolumes([{ name: 'a', path: '/x' }], null)).toThrow(/no volumePath/)
    expect(checkVolumes([], null)).toEqual([])
    expect(checkVolumes(undefined, '/data')).toEqual([])
  })

  test('limits reach docker run, and a bad one removes nothing', async () => {
    // A blueprint's limits were once copied into the app and applied by
    // nothing, so a container started with none and no one was told.
    const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'docker run': { stdout: 'c\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
      log: { warn() {}, error() {} },
    })
    const ok = await send(server, 'POST', '/deploy', { ...SLUGS,
      deployment_id: 'dep-5', app_id: 'n8n', image: 'n8n:1', config: { cpuLimit: 0.5, memLimitMb: 512, command: ['serve', '--listen-http', ':2586'] },
    })
    expect(ok.status).toBe(200)
    const run = fake.calls.find(c => c.join(' ').startsWith('docker run -d'))
    const argv = run.join(' ')
    expect(argv).toContain('--cpus 0.5')
    expect(argv).toContain('--memory 512m')
    // Each argument its own argv entry, after the image, so docker reads them as the CMD.
    expect(run.slice(-4)).toEqual(['n8n:1', 'serve', '--listen-http', ':2586'])

    for (const config of [{ cpuLimit: '500m' }, { memLimitMb: '512Mi' }, { command: 'serve --listen-http :2586' }]) {
      fake.calls.length = 0
      const bad = await send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: 'dep-6', app_id: 'n8n', image: 'n8n:1', config })
      expect(bad.status).toBe(500)
      expect(fake.calls.some(c => c.join(' ').startsWith('docker rm'))).toBe(false)
    }
  })

  test('a health path is asked of the published port, and running is not enough', async () => {
    const fake  = fakeRunner({ 'docker inspect': { stdout: 'true\n' } })
    const asked = []
    let status  = 503
    const fetch = async (url) => { asked.push(url); return { ok: status < 300, status } }
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, fetch }), inspector: createInspector({ run: fake.run }),
    })
    const down = await (await send(server, 'POST', '/health-check', { app_id: 'app-1', port: 5678, path: '/healthz' })).json()
    expect(down).toMatchObject({ healthy: false })
    expect(down.reason).toContain('503')
    expect(asked).toEqual(['http://127.0.0.1:5678/healthz'])

    // FJS-4019: fli deploy's curl takes 200 alone, so a 204 here would go live
    // on Outpost and be put back by fli deploy.
    status = 204
    const empty = await (await send(server, 'POST', '/health-check', { app_id: 'app-1', port: 5678, path: '/healthz' })).json()
    expect(empty).toMatchObject({ healthy: false })
    expect(empty.reason).toContain('204')

    status = 200
    expect((await (await send(server, 'POST', '/health-check', { app_id: 'app-1', port: 5678, path: '/healthz' })).json()).healthy).toBe(true)
  })

  test('a health path that hangs is given up on at the per-check timeout', async () => {
    const fake    = fakeRunner({ 'docker inspect': { stdout: 'true\n' } })
    const signals = []
    const fetch   = async (url, { signal }) => { signals.push(signal); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))) }
    const docker  = createDocker({ appsDir: APPS, health: FAST, run: fake.run, fetch })
    const timeouts    = []
    const realTimeout = AbortSignal.timeout
    AbortSignal.timeout = (ms) => { timeouts.push(ms); return realTimeout.call(AbortSignal, 1) }
    try {
      const hung = await docker.healthCheck({ appId: 'app-1', name: 'app', port: 5678, path: '/healthz' })
      expect(hung).toMatchObject({ healthy: false })
      expect(hung.reason).toContain('did not answer')
    } finally { AbortSignal.timeout = realTimeout }
    expect(timeouts).toEqual([HEALTH_CHECK_TIMEOUT_S * 1000])
    expect(signals).toHaveLength(1)
  })

  test('a health port is an integer in 1-65535, or no request is made', async () => {
    const fake  = fakeRunner({ 'docker inspect': { stdout: 'true\n' } })
    const asked = []
    const fetch = async (url) => { asked.push(url); return { ok: true, status: 200 } }
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, run: fake.run, fetch }), inspector: createInspector({ run: fake.run }),
    })
    for (const port of ['80@other.test', '0', 65536, 1.5, '8080/x', -1]) {
      const body = await (await send(server, 'POST', '/health-check', { app_id: 'app-1', port, path: '/healthz' })).json()
      expect(body.healthy).toBe(false)
    }
    expect(asked).toEqual([])
    expect((await (await send(server, 'POST', '/health-check', { app_id: 'app-1', port: '8080', path: '/healthz' })).json()).healthy).toBe(true)
    expect(asked).toEqual(['http://127.0.0.1:8080/healthz'])
  })

  test('an app\'s variables reach docker run by name, valued in the client\'s environment', async () => {
    const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, run: fake.run, health: FAST }), inspector: createInspector({ run: fake.run }),
    })
    const res = await send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: 'dep-e', app_id: 'app-1', image: 'acme-web',
      config: { env: { FJS_TEST_SECRET: 'hunter2', DOCKER_HOST: 'tcp://x:1' } } })
    expect(res.status).toBe(200)
    const at = fake.calls.findIndex(c => c[1] === 'run' && c.includes('--name'))
    const argv = fake.calls[at]
    expect(argv.join(' ')).not.toContain('hunter2')
    expect(argv).toContain('FJS_TEST_SECRET')
    expect(fake.calls.opts[at].env).toEqual({ FJS_TEST_SECRET: 'hunter2' })
    // The client reads DOCKER_HOST itself, so an app's value must not reach it.
    expect(argv).toContain('DOCKER_HOST=tcp://x:1')

    const bad = await send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: 'dep-f', app_id: 'app-1', image: 'acme-web',
      config: { env: { 'A=b': 'x' } } })
    expect(bad.status).toBe(500)
  })

  test('a deploy of an image that exists elsewhere pulls it', async () => {
    const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
    })
    const body = await (await send(server, 'POST', '/pull', { image: 'acme-web:1.2.3' })).json()
    expect(body.digest).toBe(DIGEST)
    expect(fake.calls.map(c => c.join(' '))).toContain('docker pull acme-web:1.2.3')
  })

  test('a release naming a digest the machine holds does not pull', async () => {
    // An image built or loaded here has no registry to pull from, and a bare
    // pull of its tag fails with *pull access denied* (`FJS-2645`). The digest
    // is what identifies bytes; a tag is a name and always pulls.
    const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
    })
    const body = await (await send(server, 'POST', '/pull', { image: 'acme-web:local', digest: DIGEST })).json()
    expect(body.digest).toBe(DIGEST)
    expect(fake.calls.map(c => c.join(' ')).some(c => c.startsWith('docker pull'))).toBe(false)
  })

  test('a digest the machine does not hold pulls the image by name and that digest', async () => {
    const fake = fakeRunner({ 'docker image inspect': { exitCode: 1, stderr: 'Error: No such image\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
      log: { warn() {}, error() {} },
    })
    await send(server, 'POST', '/pull', { image: 'acme-web:1.2.3', digest: DIGEST })
    expect(fake.calls.map(c => c.join(' '))).toContain(`docker pull acme-web@${DIGEST}`)
  })

  test('a failing docker command answers the machine\'s own words', async () => {
    // Not a generic 500: a deploy that fails with nothing but a red pill is the
    // shape this whole package exists to replace.
    const fake = fakeRunner({ 'docker pull': { exitCode: 1, stderr: 'manifest unknown\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
      log: { warn() {}, error() {} },
    })
    const res  = await send(server, 'POST', '/pull', { image: 'nope:1' })
    const body = await res.json()
    expect(res.status).toBe(500)
    expect(body.error).toContain('manifest unknown')
  })

  test('health-check asks the daemon, rather than assuming a start worked', async () => {
    const fake = fakeRunner({ 'docker inspect': { stdout: 'true\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
    })
    const body = await (await send(server, 'POST', '/health-check', { app_id: 'app-1' })).json()
    expect(body.healthy).toBe(true)
    expect(fake.calls.map(c => c.join(' '))).toContain('docker inspect --format {{.State.Running}} fjs--acme-prod-web-app-1')
  })

  test('a step with no command is acknowledged rather than failed', async () => {
    // `deployment.engine.ts` forwards Validate / Build image / Push image here
    // as generic steps. A machine with no work for one has not failed the
    // release, and answering non-zero would roll a good deploy back.
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fakeRunner().run }), inspector: createInspector({ run: fakeRunner().run }),
    })
    const body = await (await send(server, 'POST', '/exec', { step: 'Validate', deployment_id: 'dep-1' })).json()
    expect(body.exit_code).toBe(0)
    expect(body.stdout).toContain('Validate')
  })

  // FJS-1761 (FJS-D602): the unit is sandboxed, so `/exec` leaves it. A command
  // run by this process would be confined to the Outpost's own directories.
  test('/exec runs the command in a transient unit outside the sandbox', async () => {
    const fake = fakeRunner()
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
    })
    await send(server, 'POST', '/exec', { command: 'apt-get -y upgrade', timeout_s: 60 })
    const [argv] = fake.calls
    expect(argv.slice(0, 1)).toEqual(['systemd-run'])
    expect(argv).toEqual(expect.arrayContaining(['--pipe', '--wait', '--collect']))
    // Without it a non-root drive raises a polkit password dialog on the desktop.
    expect(argv).toContain('--no-ask-password')
    // The system manager refuses a non-root caller; its own user manager does not.
    expect(argv.includes('--user')).toBe(process.getuid() !== 0)
    // A killed systemd-run client leaves its unit running, so the unit carries the bound.
    expect(argv).toContain('--property=RuntimeMaxSec=60')
    expect(argv.slice(argv.indexOf('--'))).toEqual(['--', 'sh', '-c', 'apt-get -y upgrade'])
  })

  test('a volume prune answers only what it actually removed', async () => {
    // Basecamp forgets exactly these rows. A volume still held by a container
    // fails here and must not appear, or a full disk becomes invisible.
    let _call = 0
    const run = async (argv) => {
      _call++
      return { exitCode: argv.includes('held') ? 1 : 0, stdout: '', stderr: 'volume is in use' }
    }
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run }), inspector: createInspector({ run }),
    })
    const body = await (await send(server, 'POST', '/volumes/prune', { names: ['free', 'held'] })).json()
    expect(body.removed).toEqual(['free'])
  })

  test('a volume a container holds is a 409 with the reason, not a 500', async () => {
    const run = async () => ({ exitCode: 1, stdout: '', stderr: 'volume is in use by container pg-1' })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run }), inspector: createInspector({ run }), log: { warn() {}, error() {} },
    })
    const res  = await send(server, 'DELETE', '/volumes/pg-data', undefined)
    const body = await res.json()
    expect(res.status).toBe(409)
    expect(body.error).toContain('pg-1')
  })

  describe('/volume/restore — an archive on the machine, into a stopped app (FJS-D943)', () => {
    const restoreDir = mkdtempSync(join(tmpdir(), 'outpost-restore-'))
    writeFileSync(join(restoreDir, 'ela.tar.gz'), 'not really a tar')
    mkdirSync(join(restoreDir, 'adopt'))
    const outside = mkdtempSync(join(tmpdir(), 'outpost-elsewhere-'))
    writeFileSync(join(outside, 'secret'), 'root:x:0:0')
    symlinkSync(join(outside, 'secret'), join(restoreDir, 'escape.tar'))
    const restoreBeganDir = join(mkdtempSync(join(tmpdir(), 'outpost-began-')), 'began')

    const restoring = (answers = {}) => {
      const runner = fakeRunner(answers)
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: runner.run, restoreDir, restoreBeganDir }), inspector: createInspector({ run: runner.run }),
        log: { warn() {}, error() {} },
      })
      return { server, calls: runner.calls }
    }
    const restore = async (server, body) => {
      const res = await send(server, 'POST', '/volume/restore', body)
      return { status: res.status, body: await res.json() }
    }

    test('extracts in a throwaway container, the archive bound read-only by --mount', async () => {
      const { server, calls } = restoring({ 'docker run --rm': { stdout: '3 4600000000\n' } })
      const { status, body } = await restore(server, { app_id: 'ela', path: 'ela.tar.gz' })
      expect(status).toBe(200)
      expect(body).toMatchObject({ data_dir: `${APPS}/ela/data`, files: 3, bytes: 4_600_000_000, overwrite: false })
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toEqual(expect.arrayContaining(['--network', 'none', '--mount', `type=bind,src=${APPS}/ela/data,dst=/data`, 'FRONTIER_OVERWRITE=0']))
      // -v given a path the daemon cannot see mounts an empty directory and
      // extracts nothing; --mount refuses the missing source.
      expect(argv).toContain(`type=bind,src=${realpathSync(restoreDir)}/ela.tar.gz,dst=/restore,readonly`)
    })

    test('an app with volumes beside data mounts its directory, so each moves out of data by rename (FJS-D2529)', async () => {
      const { server, calls } = restoring({ 'docker run --rm': { stdout: '3 9\n' } })
      const { status, body } = await restore(server, { app_id: 'ela', path: 'ela.tar.gz', volumes: [{ name: 'uploads', path: '/srv/uploads' }] })
      expect(status).toBe(200)
      expect(body.volumes).toEqual(['uploads'])
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toEqual(expect.arrayContaining([`type=bind,src=${APPS}/ela,dst=/app`, 'FRONTIER_DATA=/app/data', 'FRONTIER_VOLUME_ROOT=/app/volumes', 'FRONTIER_VOLUMES=uploads']))
      expect(argv).not.toContain(`type=bind,src=${APPS}/ela/data,dst=/data`)
    })

    test('a marker the app disagrees with is answered in the script\'s words, and the volume was not touched', async () => {
      const { server } = restoring({ 'docker run --rm': { exitCode: 5, stderr: "the archive holds no volume 'uploads', so that volume would be left as it is -- nothing was restored" } })
      const { status, body } = await restore(server, { app_id: 'ela', path: 'ela.tar.gz', volumes: [{ name: 'uploads' }] })
      expect(status).toBe(500)
      expect(body.error).toContain("no volume 'uploads'")
      expect(body.volume_touched).toBeUndefined()
    })

    test('an absolute path under the root is the same file', async () => {
      const { server } = restoring()
      expect((await restore(server, { app_id: 'ela', path: `${restoreDir}/ela.tar.gz` })).status).toBe(200)
    })

    test('a path off the root is refused before anything runs', async () => {
      for (const path of ['/etc/shadow', '../secret', 'adopt/../../secret', 'adopt', 'missing.tar', 'escape.tar']) {
        const { server, calls } = restoring()
        const { status, body } = await restore(server, { app_id: 'ela', path })
        expect({ path, status }).toEqual({ path, status: 500 })
        expect(body.error).toBeTruthy()
        expect(calls).toEqual([])
      }
    })

    test('a container holding the volume refuses it by name, and nothing is extracted', async () => {
      const { server, calls } = restoring({ 'docker ps -a': { stdout: 'fjs-ela\n' } })
      const { status, body } = await restore(server, { app_id: 'ela', path: 'ela.tar.gz' })
      expect(status).toBe(500)
      expect(body.error).toContain('held by fjs-ela')
      expect(calls.some(a => a[1] === 'run')).toBe(false)
    })

    test('a volume with files in it is refused unless overwrite is stated', async () => {
      const { server } = restoring({ 'docker run --rm': { exitCode: 3, stderr: 'the volume already holds files' } })
      const { status, body } = await restore(server, { app_id: 'ela', path: 'ela.tar.gz' })
      expect(status).toBe(500)
      expect(body.error).toContain('overwrite: true')

      const again = restoring({ 'docker run --rm': { stdout: '1 6\n' } })
      await restore(again.server, { app_id: 'ela', path: 'ela.tar.gz', overwrite: true })
      expect(again.calls.find(a => a[1] === 'run')).toContain('FRONTIER_OVERWRITE=1')
    })

    test('a restore that died after the script began says the volume was touched; one refused before it did not', async () => {
      const died = restoring({ 'docker run --rm': { exitCode: 2, stderr: 'tar: unexpected EOF' } })
      const touched = await restore(died.server, { app_id: 'ela', path: 'ela.tar.gz', overwrite: true })
      expect(touched.status).toBe(500)
      expect(touched.body.volume_touched).toBe(true)

      // The pair: docker refusing to start the container, and the script's own
      // refusal of a directory that holds files, both leave the data as it was.
      for (const exitCode of [125, 3]) {
        const { server } = restoring({ 'docker run --rm': { exitCode, stderr: 'refused' } })
        const untouched = await restore(server, { app_id: 'ela', path: 'ela.tar.gz' })
        expect({ exitCode, status: untouched.status }).toEqual({ exitCode, status: 500 })
        expect('volume_touched' in untouched.body).toBe(false)
      }

      // A container holding the volume is refused before any container runs.
      const held = restoring({ 'docker ps -a': { stdout: 'fjs-ela\n' } })
      expect('volume_touched' in (await restore(held.server, { app_id: 'ela', path: 'ela.tar.gz' })).body).toBe(false)
    })

    // FJS-4116: a hub that died mid-restore never reads the reply, so it asks.
    test('a restore stamped with a run_id leaves a record the run can ask for, and no other run can', async () => {
      const ask = async (server, run_id) => (await (await send(server, 'POST', '/volume/restore/began', { app_id: 'ela', run_id })).json())
      const { server } = restoring({ 'docker run --rm': { exitCode: 2, stderr: 'tar: unexpected EOF' } })
      expect(await ask(server, 'run-1')).toEqual({ began: false })
      await restore(server, { app_id: 'ela', path: 'ela.tar.gz', overwrite: true, run_id: 'run-1' })
      expect(await ask(server, 'run-1')).toEqual({ began: true })
      expect(await ask(server, 'run-2')).toEqual({ began: false })
    })

    test('a restore refused before it reached the volume leaves no record', async () => {
      const { server } = restoring({ 'docker ps -a': { stdout: 'fjs-ela\n' } })
      await restore(server, { app_id: 'ela', path: 'ela.tar.gz', overwrite: true, run_id: 'run-held' })
      const asked = await send(server, 'POST', '/volume/restore/began', { app_id: 'ela', run_id: 'run-held' })
      expect(await asked.json()).toEqual({ began: false })
    })
  })

  describe('/volume/restore with a url — a backup out of its bucket (FJS-D1521)', () => {
    const restoreDir = join(mkdtempSync(join(tmpdir(), 'outpost-fetch-')), 'restore')
    const archive    = 'the archive bytes'
    const digest     = createHash('sha256').update(archive).digest('hex')
    const url        = 'http://127.0.0.1:8333/bucket/apps/ela-2026.tar.gz?X-Amz-Signature=abc'

    const fetching = (answers = {}, fetch = async () => new Response(archive)) => {
      const runner = fakeRunner(answers)
      const seen   = []
      // What the extract was handed, read while it is still on disk.
      const run = async (argv) => {
        const bind = argv.find(a => a.startsWith('type=bind,src=') && a.endsWith(',dst=/restore,readonly'))
        if (bind) seen.push(readFileSync(bind.slice('type=bind,src='.length).split(',')[0], 'utf8'))
        return runner.run(argv)
      }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run, restoreDir, fetch }), inspector: createInspector({ run: runner.run }),
        log: { warn() {}, error() {} },
      })
      return { server, calls: runner.calls, seen }
    }
    const restore = async (server, body) => {
      const res = await send(server, 'POST', '/volume/restore', body)
      return { status: res.status, body: await res.json() }
    }

    test('fetched into the restore directory, checked, extracted, and removed after', async () => {
      const gets = []
      const { server, calls, seen } = fetching({ 'docker run --rm': { stdout: '2 17\n' } }, async (u) => { gets.push(u); return new Response(archive) })
      const { status, body } = await restore(server, { app_id: 'ela', url, sha256: digest })
      expect(status).toBe(200)
      expect(body).toMatchObject({ data_dir: `${APPS}/ela/data`, files: 2, bytes: 17, sha256: digest, overwrite: false })
      expect(gets).toEqual([url])
      expect(seen).toEqual([archive])
      expect(calls.find(a => a[1] === 'run')).toEqual(expect.arrayContaining(['--network', 'none', 'FRONTIER_OVERWRITE=0']))
      expect(readdirSync(restoreDir)).toEqual([])
    })

    test('an object that is not the archive taken is refused before tar runs', async () => {
      const { server, calls } = fetching({}, async () => new Response('another object'))
      const { status, body } = await restore(server, { app_id: 'ela', url, sha256: digest })
      expect(status).toBe(500)
      expect(body.error).toContain('not the one taken')
      expect(calls.some(a => a[1] === 'run')).toBe(false)
      expect(readdirSync(restoreDir)).toEqual([])
    })

    test('a bucket that refuses is answered in its words', async () => {
      const xml = '<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>'
      const { server, calls } = fetching({}, async () => new Response(xml, { status: 403 }))
      const { status, body } = await restore(server, { app_id: 'ela', url, sha256: digest })
      expect(status).toBe(500)
      expect(body.error).toContain('403 AccessDenied: Request has expired')
      expect(calls.some(a => a[1] === 'run')).toBe(false)
    })

    test('a held volume is refused before anything is fetched', async () => {
      const { server } = fetching({ 'docker ps -a': { stdout: 'fjs-ela\n' } }, async () => { throw new Error('must not be fetched') })
      const { status, body } = await restore(server, { app_id: 'ela', url, sha256: digest })
      expect(status).toBe(500)
      expect(body.error).toContain('held by fjs-ela')
    })

    test('a url needs a digest, a URL, http(s), and no path beside it', async () => {
      for (const extra of [{}, { sha256: 'abc' }, { sha256: digest, url: 'ftp://x/y' }, { sha256: digest, url: 'not a url' }, { sha256: digest, path: 'ela.tar.gz' }]) {
        const { server, calls } = fetching({}, async () => { throw new Error('must not be fetched') })
        const { status } = await restore(server, { app_id: 'ela', url, ...extra })
        expect({ extra, status }).toEqual({ extra, status: 500 })
        expect(calls).toEqual([])
      }
    })
  })

  describe('/replica/restore — an app\'s databases out of its replica, into a stopped app', () => {
    const replica = {
      bucket: 'frontier', path: 'apps/ela', endpoint: 'https://s3.us-west-000.backblazeb2.com',
      region: 'us-west-000', access_key_id: 'K-ela', secret_access_key: 'S-ela',
    }
    // `litestream restore -o` writes its file, which `stage` stats; `ltx`
    // answers the replica's last write.
    const restoring = (answers = {}, { lastWrite = '2026-10-25T12:00:00Z', fails = {} } = {}) => {
      const stageDir = mkdtempSync(join(tmpdir(), 'outpost-replica-'))
      const runner   = fakeRunner({ 'docker run --rm': { stdout: '2 8192\n' }, 'systemctl is-active --quiet': {}, ...answers })
      const envs     = []
      const run = async (argv, opts = {}) => {
        if (argv[0] !== '/usr/local/bin/litestream') return runner.run(argv, opts)
        runner.calls.push(argv); envs.push(opts.env)
        if (argv[1] === 'ltx') return { exitCode: 0, stdout: JSON.stringify([{ timestamp: lastWrite }]), stderr: '' }
        const name = argv[argv.indexOf('-o') + 1].split('/').pop()
        if (fails[name]) return { exitCode: 1, stdout: '', stderr: `Error: ${fails[name]}\n` }
        writeFileSync(argv[argv.indexOf('-o') + 1], 'SQLite format 3\0')
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run }), inspector: createInspector({ run }),
        replicator: createReplicator({ run, configPath: join(stageDir, 'litestream.yml'), stageDir }),
        log: { warn() {}, error() {} },
      })
      return { server, calls: runner.calls, envs, stageDir }
    }
    const restore = async (server, body) => {
      const res = await send(server, 'POST', '/replica/restore', body)
      return { status: res.status, body: await res.json() }
    }
    const body = (over = {}) => ({ app_id: 'ela', replica, databases: ['main.db', 'jobs.db'], ...over })

    test('restores each database by its URL, the key in the environment, then copies into the volume and restarts Litestream', async () => {
      const { server, calls, envs, stageDir } = restoring()
      const { status, body: said } = await restore(server, body())
      expect(status).toBe(200)
      expect(said).toMatchObject({ data_dir: `${APPS}/ela/data`, files: 2, bytes: 8192, overwrite: false, replication: 'restarted' })
      expect(said.databases).toEqual([
        { name: 'main.db', at: 'latest', as_of: '2026-10-25T12:00:00Z', bytes: 16 },
        { name: 'jobs.db', at: 'latest', as_of: '2026-10-25T12:00:00Z', bytes: 16 },
      ])

      const restores = calls.filter(a => a[1] === 'restore')
      expect(restores.map(a => a.at(-1))).toEqual([
        's3://frontier/apps/ela/main.db?endpoint=https%3A%2F%2Fs3.us-west-000.backblazeb2.com&region=us-west-000&force-path-style=true',
        's3://frontier/apps/ela/jobs.db?endpoint=https%3A%2F%2Fs3.us-west-000.backblazeb2.com&region=us-west-000&force-path-style=true',
      ])
      expect(restores[0]).toEqual(expect.arrayContaining(['-integrity-check', 'quick']))
      // argv is readable off `ps`.
      expect(calls.flat().join(' ')).not.toContain('S-ela')
      expect(envs[0]).toEqual({ LITESTREAM_ACCESS_KEY_ID: 'K-ela', LITESTREAM_SECRET_ACCESS_KEY: 'S-ela' })

      const copy = calls.find(a => a[1] === 'run')
      expect(copy).toEqual(expect.arrayContaining(['--network', 'none', '--mount', `type=bind,src=${APPS}/ela/data,dst=/data`, 'FRONTIER_OVERWRITE=0']))
      expect(copy.find(a => a.includes(',dst=/restore'))).toMatch(new RegExp(`^type=bind,src=${realpathSync(stageDir)}/ela-[^,]+,dst=/restore,readonly$`))
      expect(calls.at(-1)).toEqual(['systemctl', 'restart', 'basecamp-litestream.service'])
      // The staging directory goes, success or not.
      expect(readdirSync(stageDir).filter(f => f.startsWith('ela-'))).toEqual([])
    })

    test('an instant before the last write is pinned; one after it is the latest', async () => {
      const before = restoring()
      const { body: pinned } = await restore(before.server, body({ databases: ['main.db'], at: '2026-10-25T09:00:00Z' }))
      expect(before.calls.find(a => a[1] === 'restore')).toEqual(expect.arrayContaining(['-timestamp', '2026-10-25T09:00:00Z']))
      expect(pinned.databases[0]).toMatchObject({ at: '2026-10-25T09:00:00Z', as_of: '2026-10-25T09:00:00Z' })

      const after = restoring()
      const { body: latest } = await restore(after.server, body({ databases: ['main.db'], at: '2026-10-25T15:00:00Z' }))
      expect(after.calls.find(a => a[1] === 'restore')).not.toContain('-timestamp')
      expect(latest.databases[0]).toMatchObject({ at: 'latest', as_of: '2026-10-25T12:00:00Z' })
    })

    test('a database the replica cannot restore fails the whole call in its words, and the volume is not touched', async () => {
      const { server, calls, stageDir } = restoring({}, { fails: { 'jobs.db': 'no matching backup files available' } })
      const { status, body: said } = await restore(server, body())
      expect(status).toBe(500)
      expect(said.error).toBe('jobs.db was not restored from frontier/apps/ela: no matching backup files available')
      expect(calls.some(a => a[1] === 'run')).toBe(false)
      expect(readdirSync(stageDir).filter(f => f.startsWith('ela-'))).toEqual([])
    })

    test('a container holding the volume is refused before anything is downloaded', async () => {
      const { server, calls } = restoring({ 'docker ps -a': { stdout: 'fjs-ela\n' } })
      const { status, body: said } = await restore(server, body())
      expect(status).toBe(500)
      expect(said.error).toContain('held by fjs-ela')
      expect(calls.some(a => a[0] === '/usr/local/bin/litestream')).toBe(false)
    })

    test('a database already in the volume is refused unless overwrite is stated', async () => {
      const { server } = restoring({ 'docker run --rm': { exitCode: 3, stderr: '/data/main.db already exists\n' } })
      const { status, body: said } = await restore(server, body())
      expect(status).toBe(500)
      expect(said.error).toBe(`${APPS}/ela/data already holds main.db — send overwrite: true to replace it`)

      const again = restoring()
      await restore(again.server, body({ overwrite: true }))
      expect(again.calls.find(a => a[1] === 'run')).toContain('FRONTIER_OVERWRITE=1')
    })

    test('names, instants and keys a caller could bend are refused before anything runs', async () => {
      for (const over of [
        { databases: ['../etc/passwd.db'] }, { databases: ['sub/main.db'] }, { databases: ['main.sqlite'] },
        { databases: [] }, { databases: ['main.db', 'main.db'] }, { at: 'yesterday' }, { at: '2026-10-25 09:00' },
        { replica: { ...replica, secret_access_key: '' } }, { replica: { ...replica, endpoint: 'file:///etc' } },
        { app_id: '../ela' },
      ]) {
        const { server, calls } = restoring()
        const { status } = await restore(server, body(over))
        expect({ over, status }).toEqual({ over, status: 500 })
        expect(calls.filter(a => a[0] === '/usr/local/bin/litestream' || a[1] === 'run')).toEqual([])
      }
    })

    test('a Litestream that is not running is left stopped, and a failed restart is answered, not thrown', async () => {
      const idle = restoring({ 'systemctl is-active --quiet': { exitCode: 3 } })
      const { body: off } = await restore(idle.server, body())
      expect(off.replication).toBe('not running')
      expect(idle.calls.some(a => a[1] === 'restart')).toBe(false)

      const broken = restoring({ 'systemctl restart basecamp-litestream.service': { exitCode: 1, stderr: 'Job failed.' } })
      const { status, body: said } = await restore(broken.server, body())
      expect(status).toBe(200)
      expect(said).toMatchObject({ files: 2, replication: 'restart failed' })
      expect(said.replication_error).toContain('Job failed.')
    })
  })

  describe('/studio/* — Studio over a staged replica (FJS-D2513, FJS-D2514)', () => {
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
      const stageDir = mkdtempSync(join(tmpdir(), 'op-st-'))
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
          if (socket === 'serve') listening.push(Bun.serve({ unix: join(src, 'studio.sock'), fetch: fakeStudio }))
          return { exitCode: 0, stdout: `studio${++n}\n`, stderr: '' }
        }
        if (argv[1] === 'logs') return { exitCode: 0, stdout: '', stderr: 'error: no schema\n' }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      const ids = uid == null ? {} : { uid: () => uid, gid: () => uid, uidFile: join(stageDir, 'uids.json') }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run, ...ids, ...(waitMs ? { studioWaitMs: waitMs } : {}) }),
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

    test('a non-root Outpost runs the container as its own uid:gid over the copy, with no network and no key', async () => {
      const { server, calls, stageDir } = opening()
      const { status, body } = await open(server)
      stopAll()
      expect(status).toBe(200)
      expect(body.studio_id).toMatch(/^[0-9a-f]{32}$/)
      expect(Date.parse(body.expires_at)).toBeGreaterThan(Date.now())
      const probe = calls.findIndex(c => c.argv.includes('--help'))
      expect(probe).toBeLessThan(calls.findIndex(c => c.argv[0] === '/usr/local/bin/litestream'))
      const { argv, env } = started(calls)
      const user = `${process.getuid()}:${process.getgid()}`
      expect(argv[argv.indexOf('--user') + 1]).toBe(user)
      expect(calls[probe].argv[calls[probe].argv.indexOf('--user') + 1]).toBe(user)
      expect(calls.some(c => c.argv[0] === 'chown')).toBe(false)
      expect(argv).toEqual(expect.arrayContaining(['--network', 'none', '--label', 'fjs.studio=ela', '-e', 'HOME=/tmp',
        'ghcr.io/x/ela:1', '--copy=/fjs-studio', '--socket', '/fjs-studio/studio.sock', '--redact']))
      expect(argv.find((a) => a.startsWith('type=bind'))).toMatch(new RegExp(`src=${stageDir}/ela-[^,]+,dst=/fjs-studio$`))
      // HOME and a BLANK key are all that is handed in: the blank shadows any
      // key an image's own ENV sets, and litestone reads a blank as absent.
      expect(argv.filter((a, i) => argv[i - 1] === '-e')).toEqual(['HOME=/tmp', 'ENCRYPTION_KEY='])
      expect(env).toEqual({})
      for (const c of calls.filter(c => c.argv[0] === 'docker')) {
        expect(c.argv.join(' ')).not.toContain('k-secret')
        expect(c.argv.filter(a => a.includes('ENCRYPTION_KEY') && a !== 'ENCRYPTION_KEY=')).toEqual([])
        expect(JSON.stringify(c.env ?? {})).not.toContain('k-secret')
      }
      expect(argv.join(' ')).not.toContain(`${APPS}/ela`)
      expect(statSync(join(stageDir, staged(stageDir)[0])).mode & 0o777).toBe(0o700)
    })

    test('a root Outpost runs the probe and the container as the App\'s own host uid, and hands it the copy', async () => {
      const { server, calls, stageDir } = opening({ uid: 0 })
      const { status } = await open(server)
      stopAll()
      expect(status).toBe(200)
      const appUid = JSON.parse(readFileSync(join(stageDir, 'uids.json'), 'utf8')).ela
      expect(appUid).toBeGreaterThan(0)
      const { argv } = started(calls)
      const probe = calls.find(c => c.argv.includes('--help')).argv
      for (const a of [argv, probe]) {
        expect(a[a.indexOf('--user') + 1]).toBe(`${appUid}:${appUid}`)
        expect(a).not.toContain('0:0')
      }
      const dir = join(stageDir, staged(stageDir)[0])
      const chown = calls.findIndex(c => c.argv[0] === 'chown')
      expect(calls[chown].argv).toEqual(['chown', '-R', `${appUid}:${appUid}`, '--', realpathSync(dir)])
      expect(chown).toBeLessThan(calls.indexOf(started(calls)))
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(calls.some(c => c.argv.some(a => /chmod/.test(a)))).toBe(false)
    })

    test('an image whose litestone predates --copy is refused before anything is staged', async () => {
      const { server, calls, stageDir } = opening({ help: '  --socket <path>\n  --redact\n' })
      const { status, body } = await open(server)
      expect(status).toBe(500)
      expect(body.error).toContain('redeploy to open it')
      expect(body.error).toContain('--copy')
      expect(calls.some(c => c.argv[0] === '/usr/local/bin/litestream')).toBe(false)
      expect(staged(stageDir)).toEqual([])
    })

    test('a Studio that makes no socket in its wait is removed, with its logs in the error and its copy unstaged', async () => {
      const { server, calls, stageDir } = opening({ socket: 'none', waitMs: 200 })
      const { status, body } = await open(server)
      expect(status).toBe(500)
      expect(body.error).toContain('made no socket')
      expect(body.error).toContain('error: no schema')
      expect(calls.some(c => c.argv.join(' ') === 'docker rm -f studio1')).toBe(true)
      expect(staged(stageDir)).toEqual([])
    })

    test('opening again removes the App\'s last Studio and its staging directory, and the old id is refused as replaced', async () => {
      const first = opening()
      const one = await open(first.server)
      const [dir1] = staged(first.stageDir)
      const again = await open(first.server)
      expect(again.status).toBe(200)
      expect(staged(first.stageDir)).not.toContain(dir1)
      expect(staged(first.stageDir).length).toBe(1)
      const old = await relay(first.server, { studio_id: one.body.studio_id, method: 'GET', path: '/api/info' })
      expect(old.status).toBe(409)
      expect(old.body.error).toContain('opened again')
      stopAll()

      const held = opening({ running: ['studio-old'] })
      await open(held.server)
      stopAll()
      expect(held.calls.some(c => c.argv.join(' ') === 'docker rm -f studio-old')).toBe(true)
    })

    test('a relay is answered by Studio over the socket, a path outside its allowlist is Studio\'s own 403, and an unknown id is refused', async () => {
      const { server } = opening()
      const { body: { studio_id } } = await open(server)
      try {
        const info = await relay(server, { studio_id, method: 'GET', path: '/api/info', query: { t: 'Vault' } })
        expect(info.status).toBe(200)
        expect(info.body.status).toBe(200)
        expect(info.body.content_type).toContain('application/json')
        expect(JSON.parse(info.body.body)).toEqual({ models: ['Vault'], query: '?t=Vault' })

        const table = await relay(server, { studio_id, method: 'POST', path: '/api/table', body: { table: 'Vault' } })
        expect(JSON.parse(table.body.body).asked).toEqual({ table: 'Vault' })

        const sql = await relay(server, { studio_id, method: 'POST', path: '/api/sql', body: { sql: 'select 1' } })
        expect(sql.status).toBe(200)
        expect(sql.body.status).toBe(403)
        expect(JSON.parse(sql.body.body).error).toContain('not served by a --redact Studio')

        for (const path of ['http://elsewhere/api/info', '//elsewhere/api/info', '/api/info?x=1', 'api/info'])
          expect((await relay(server, { studio_id, method: 'GET', path })).status).toBe(500)

        const unknown = await relay(server, { studio_id: 'f'.repeat(32), method: 'GET', path: '/api/info' })
        expect(unknown.status).toBe(409)
        expect(unknown.body.error).toContain(`no Studio session ${'f'.repeat(32)}`)
      } finally { stopAll() }
    })

    test('close removes the container and the copy, and the id is then refused as closed', async () => {
      const { server, calls, stageDir } = opening()
      const { body: { studio_id } } = await open(server)
      stopAll()
      const res = await send(server, 'POST', '/studio/close', { studio_id })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ closed: true })
      expect(calls.some(c => c.argv.join(' ') === 'docker rm -f studio1')).toBe(true)
      expect(staged(stageDir)).toEqual([])
      const after = await relay(server, { studio_id, method: 'GET', path: '/api/info' })
      expect(after.status).toBe(409)
      expect(after.body.error).toContain('has ended (closed)')
    })

    test('a session idle past its limit ends; a relay inside the limit keeps it open', async () => {
      const { server, stageDir } = opening({ limits: { idleMs: 300, capMs: 60_000 } })
      const { body: { studio_id } } = await open(server)
      try {
        for (let i = 0; i < 4; i++) {
          await Bun.sleep(150)
          expect((await relay(server, { studio_id, method: 'GET', path: '/api/info' })).body.status).toBe(200)
        }
        await Bun.sleep(500)
        const idle = await relay(server, { studio_id, method: 'GET', path: '/api/info' })
        expect(idle.status).toBe(409)
        expect(idle.body.error).toContain('idle')
        expect(staged(stageDir)).toEqual([])
      } finally { stopAll() }
    })

    test('a session busy past its hard cap ends anyway', async () => {
      const { server, calls } = opening({ limits: { idleMs: 60_000, capMs: 400 } })
      const { body } = await open(server)
      expect(Date.parse(body.expires_at) - Date.now()).toBeLessThan(1000)
      try {
        for (let i = 0; i < 4; i++) { await Bun.sleep(150); await relay(server, { studio_id: body.studio_id, method: 'GET', path: '/api/info' }) }
        const capped = await relay(server, { studio_id: body.studio_id, method: 'GET', path: '/api/info' })
        expect(capped.status).toBe(409)
        expect(capped.body.error).toContain('cap')
        expect(calls.some(c => c.argv.join(' ') === 'docker rm -f studio1')).toBe(true)
      } finally { stopAll() }
    })

    test('a table dump rides the stream route: the head, then the body in chunks', async () => {
      const { server } = opening()
      const { body: { studio_id } } = await open(server)
      try {
        const res = await send(server, 'POST', '/studio/relay/stream', { studio_id, path: '/api/table-dump', body: { table: 'Vault' } })
        expect(res.status).toBe(200)
        expect(res.headers.get('content-type')).toBe('text/event-stream')
        const events = (await res.text()).split('\n\n').filter(e => e.startsWith('data: ')).map(e => JSON.parse(e.slice(6)))
        expect(events[0]).toEqual({ status: 200, content_type: 'application/json', content_disposition: 'attachment; filename="Vault.json"' })
        expect(events.slice(1).map(e => e.chunk).join('')).toBe('{"id":0}\n{"id":1}\n{"id":2}\n')

        const unknown = await send(server, 'POST', '/studio/relay/stream', { studio_id: 'e'.repeat(32), path: '/api/table-dump' })
        expect(unknown.status).toBe(409)
      } finally { stopAll() }
    })

    test('the startup sweep removes every Studio container and the staging directory each was labelled with', async () => {
      const stageDir = mkdtempSync(join(tmpdir(), 'op-sw-'))
      const left = join(stageDir, 'ela-left'), outside = mkdtempSync(join(tmpdir(), 'op-sw-out-'))
      mkdirSync(left)
      const calls = []
      const ok = { exitCode: 0, stdout: '', stderr: '' }
      const run = async (argv) => {
        calls.push(argv)
        return argv[1] === 'ps' ? { ...ok, stdout: `abc123\t${left}\ndef456\t${outside}\n` } : ok
      }
      const swept = await createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run }), inspector: createInspector({ run }),
        replicator: createReplicator({ run, configPath: join(stageDir, 'litestream.yml'), stageDir }),
        log: { warn() {}, error() {} },
      }).sweepStudios()
      expect(swept.removed).toEqual(['abc123', 'def456'])
      expect(calls.some(a => a.join(' ') === 'docker rm -f abc123 def456')).toBe(true)
      expect(existsSync(left)).toBe(false)
      // A label naming a directory outside the stage is not followed.
      expect(existsSync(outside)).toBe(true)
    })
  })

  describe('/replica/drill — a replica restored beside the app and proven by its own image (FJS-D1524)', () => {
    const replica = {
      bucket: 'frontier', path: 'apps/ela', endpoint: 'https://s3.us-west-000.backblazeb2.com',
      region: 'us-west-000', access_key_id: 'K-ela', secret_access_key: 'S-ela',
    }
    const good = { ok: true, dir: '/fjs-drill', newestLag: null, files: [{ name: 'main', checks: { integrity: null }, rows: 12 }], notChecked: [] }
    const drilling = (verify = { stdout: JSON.stringify(good, null, 2) + '\n' }) => {
      const stageDir = mkdtempSync(join(tmpdir(), 'outpost-drill-'))
      const runner   = fakeRunner({ 'docker run --rm': verify })
      const envs     = []
      const run = async (argv, opts = {}) => {
        if (argv[0] !== '/usr/local/bin/litestream') { if (argv[1] === 'run') envs.push(opts.env); return runner.run(argv, opts) }
        runner.calls.push(argv)
        if (argv[1] === 'ltx') return { exitCode: 0, stdout: JSON.stringify([{ timestamp: '2026-10-25T12:00:00Z' }]), stderr: '' }
        writeFileSync(argv[argv.indexOf('-o') + 1], 'SQLite format 3\0')
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run }), inspector: createInspector({ run }),
        replicator: createReplicator({ run, configPath: join(stageDir, 'litestream.yml'), stageDir }),
        log: { warn() {}, error() {} },
      })
      return { server, calls: runner.calls, envs, stageDir }
    }
    const drill = async (server, body) => {
      const res = await send(server, 'POST', '/replica/drill', body)
      return { status: res.status, body: await res.json() }
    }
    const body = (over = {}) => ({ app_id: 'ela', replica, databases: ['app.db'], image: 'ghcr.io/x/ela:1', env: { ENCRYPTION_KEY: 'k-secret', LOG_LEVEL: 'info' }, ...over })

    test('the copy is mounted into the app\'s image with no network, the key by name, and the report answered', async () => {
      const { server, calls, envs, stageDir } = drilling()
      const { status, body: said } = await drill(server, body())
      expect(status).toBe(200)
      expect(said).toMatchObject({ verified: true, verify: { ok: true, files: [{ name: 'main', rows: 12 }] } })
      expect(said.databases).toEqual([{ name: 'app.db', at: 'latest', as_of: '2026-10-25T12:00:00Z', bytes: 16 }])
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toEqual(expect.arrayContaining(['--network', 'none', '-e', 'ENCRYPTION_KEY', '-e', 'LOG_LEVEL', 'ghcr.io/x/ela:1', '--verify-only=/fjs-drill', '--json']))
      expect(argv).not.toContain('--without-key')
      expect(argv.find(a => a.startsWith('type=bind'))).toMatch(/,dst=\/fjs-drill$/)
      // The app's own data is never mounted.
      expect(argv.join(' ')).not.toContain(`${APPS}/ela`)
      expect(argv.join(' ')).not.toContain('k-secret')
      expect(envs.at(-1)).toEqual({ ENCRYPTION_KEY: 'k-secret', LOG_LEVEL: 'info' })
      expect(calls.some(a => a[0] === 'systemctl')).toBe(false)
      expect(readdirSync(stageDir).filter(f => f.startsWith('ela-'))).toEqual([])
    })

    test('a copy the schema refuses is an answer, not a failure', async () => {
      const bad = { ...good, ok: false, files: [{ name: 'main', checks: { rows: '3 row(s) the schema would refuse' } }] }
      const { server } = drilling({ exitCode: 1, stdout: JSON.stringify(bad) })
      const { status, body: said } = await drill(server, body())
      expect(status).toBe(200)
      expect(said).toMatchObject({ verified: false, verify: { ok: false } })
    })

    test('no key is said so, and a verify that never ran is a failure in the image\'s words', async () => {
      const keyless = drilling()
      await drill(keyless.server, body({ env: {} }))
      expect(keyless.calls.find(a => a[1] === 'run')).toContain('--without-key')

      const { server, stageDir } = drilling({ exitCode: 1, stdout: '', stderr: 'error: could not determine executable to run for package litestone\n' })
      const { status, body: said } = await drill(server, body())
      expect(status).toBe(500)
      expect(said.error).toContain('could not determine executable')
      expect(readdirSync(stageDir).filter(f => f.startsWith('ela-'))).toEqual([])
    })

    test('no image, or an env name that is not plain, is refused before the container runs', async () => {
      for (const over of [{ image: undefined }, { env: { 'A B': 'x' } }, { env: { A: 1 } }]) {
        const { server, calls } = drilling()
        expect((await drill(server, body(over))).status).toBe(500)
        expect(calls.some(a => a[1] === 'run')).toBe(false)
      }
    })
  })

  describe('/replica/serve — the release image over a staged copy, read-only (FJS-D1996)', () => {
    const replica = {
      bucket: 'frontier', path: 'apps/ela', endpoint: 'https://s3.us-west-000.backblazeb2.com',
      region: 'us-west-000', access_key_id: 'K-ela', secret_access_key: 'S-ela',
    }
    const QUICK = { attempts: 3, intervalMs: 1, settleMs: 0 }
    // A daemon that keeps the copies it ran, so a second serve and an unserve
    // see the first one. `answers.fetch` is what the copy's API says, and
    // `answers.ltx` each database's newest LTX time, or null for a failed read.
    const serving = (answers = {}) => {
      const stageDir = mkdtempSync(join(tmpdir(), 'outpost-serve-'))
      const calls = [], envs = [], copies = [], loadOpts = []
      const address = { ip: '172.30.0.2' }
      const caddy = fakeCaddy()
      const run = async (argv, opts = {}) => {
        calls.push(argv)
        const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
        if (argv[0] === '/usr/local/bin/litestream') {
          if (argv[1] === 'ltx') {
            const time = answers.ltx?.[argv.at(-1).split('?')[0].split('/').pop()] ?? (answers.ltx ? null : '2026-10-25T12:00:00Z')
            return time ? ok(JSON.stringify([{ timestamp: time }])) : { exitCode: 1, stdout: '', stderr: 'Error: access denied\n' }
          }
          writeFileSync(argv[argv.indexOf('-o') + 1], 'SQLite format 3\0')
          return ok()
        }
        const line = argv.join(' ')
        // `answers.held` is the images this daemon has; a tag lands there once tagged.
        if (answers.held && line.startsWith('docker image inspect'))
          return answers.held.includes(argv.at(-1)) ? ok(DIGEST + '\n') : { exitCode: 1, stdout: '', stderr: 'Error: No such image\n' }
        if (argv[1] === 'tag') answers.held?.push(argv[3])
        if (argv[1] === 'image' && argv[2] === 'ls') return ok((answers.held ?? []).filter(t => t.startsWith('fjs-copy-image:')).map(t => `${t}\n`).join(''))
        if (argv[1] === 'load') loadOpts.push(opts)
        if (argv[1] === 'load') return answers.load ?? ok(`Loaded image ID: sha256:${'cd'.repeat(32)}\n`)
        if (line.startsWith('docker network inspect') && line.includes('IPAM')) return ok(answers.subnet ?? '172.30.0.0/24 \n')
        // Every copy's fixed address, running or not: a stopped copy's is still its own.
        if (line.startsWith('docker ps -a --filter label=fjs.copy --format')) return ok([...(answers.heldIps ?? []), ...copies.map(c => c.ip)].filter(Boolean).map(ip => `${ip}\n`).join(''))
        if (line.startsWith('docker network inspect')) return answers.network ?? { exitCode: 1, stdout: '', stderr: 'network fjs-copy not found' }
        if (line.startsWith('docker ps -a --filter label=fjs.copy=')) return ok(copies.map(c => `${c.container}\t${c.dir}\n`).join(''))
        // The heartbeat's pass over running copies: the Apps that have one, then one App's name and port.
        if (line.startsWith('docker ps --filter label=fjs.copy ')) return ok(copies.map(() => 'ela\n').join(''))
        if (line.startsWith('docker ps --filter label=fjs.copy=ela ')) return ok(copies.map(c => `${c.container}\t${c.port}\n`).join(''))
        if (line.startsWith('docker run -d')) {
          envs.push(opts.env)
          if (answers.run) return answers.run
          const label = argv.find(a => a.startsWith('fjs.copy.dir='))
          copies.push({ container: argv[argv.indexOf('--name') + 1], dir: label.slice('fjs.copy.dir='.length), port: argv.find(a => a.startsWith('fjs.copy.port=')).slice('fjs.copy.port='.length), ip: argv[argv.indexOf('--ip') + 1] })
          return ok('abc123\n')
        }
        if (line.includes('IPAddress')) return ok(`${address.ip}\n`)
        if (line.includes('{{.State.Running}}')) return ok(answers.state ?? 'true 0\n')
        if (argv[1] === 'logs') return ok('booting\nerror: no such table: User\n')
        if (argv[1] === 'rm') { const at = copies.findIndex(c => c.container === argv.at(-1)); if (at >= 0) copies.splice(at, 1) }
        return ok()
      }
      const fetch = answers.fetch ?? (async () => new Response('', { headers: { 'x-frontier-read-only': '2026-10-25T12:00:00Z' } }))
      const docker = createDocker({ appsDir: APPS, health: QUICK, run, fetch, restoreDir: join(stageDir, 'images') })
      const server = createOutpostServer(CONFIG, {
        docker, inspector: createInspector({ run }),
        replicator: createReplicator({ run, configPath: join(stageDir, 'litestream.yml'), stageDir }),
        ingress: createIngress({ fetch: caddy.fetch }),
        log: { warn() {}, error() {} },
      })
      const staged = () => readdirSync(stageDir).filter(f => f.startsWith('ela-'))
      const images = () => existsSync(join(stageDir, 'images')) ? readdirSync(join(stageDir, 'images')) : []
      return { server, calls, envs, copies, staged, images, loadOpts, caddy, address, docker }
    }
    const post = async (server, path, body) => {
      const res = await send(server, 'POST', path, body)
      return { status: res.status, body: await res.json() }
    }
    const body = (over = {}) => ({
      app_id: 'ela', replica, databases: ['app.db'], at: '2026-10-25T12:00:00Z', image: 'ghcr.io/x/ela:1',
      config: { volumePath: '/db', containerPort: 8080, env: { ENCRYPTION_KEY: 'k-secret' } }, ...over,
    })

    test('the copy runs on an internal network with the variable set, and is answered once its API says read-only', async () => {
      const { server, calls, envs, staged } = serving()
      const { status, body: said } = await post(server, '/replica/serve', body())
      expect(status).toBe(200)
      expect(said).toMatchObject({ as_of: '2026-10-25T12:00:00Z', upstream: '172.30.0.2:8080', databases: [{ name: 'app.db' }] })
      expect(said.container).toMatch(/^fjs-copy--ela-/)
      expect(calls.find(a => a[2] === 'create')).toEqual(['docker', 'network', 'create', '--internal', '-o', 'com.docker.network.bridge.name=fjs-copy0', 'fjs-copy'])
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toEqual(expect.arrayContaining(['--network', 'fjs-copy', '--label', 'fjs.copy=ela', '-e', 'FRONTIER_READ_ONLY_COPY', '-e', 'ENCRYPTION_KEY', 'ghcr.io/x/ela:1']))
      expect(argv.find(a => a.startsWith('type=bind'))).toMatch(/,dst=\/db$/)
      // Never the App's label: every release lookup would take it for the App.
      expect(argv.some(a => a.startsWith('fjs.app='))).toBe(false)
      expect(argv.join(' ')).not.toContain('k-secret')
      expect(envs.at(-1)).toMatchObject({ FRONTIER_READ_ONLY_COPY: '2026-10-25T12:00:00Z', ENCRYPTION_KEY: 'k-secret' })
      // The staged copy is what the container reads, so it stays.
      expect(staged()).toHaveLength(1)
    })

    // A machine that stopped replicating on the 5th stages the 5th's data on the
    // 7th; stamped with the clock it would claim to be current (`FJS-D1999`).
    test('without `at`, the copy is as of the newest point any database reached, not the clock', async () => {
      const { server, envs } = serving({ ltx: { 'main.db': '2026-11-05T09:00:00Z', 'audit.db': '2026-10-01T08:00:00Z' } })
      const { status, body: said } = await post(server, '/replica/serve', body({ at: undefined, databases: ['main.db', 'audit.db'] }))
      expect(status).toBe(200)
      expect(said.as_of).toBe('2026-11-05T09:00:00Z')
      expect(said.databases).toMatchObject([{ name: 'main.db', as_of: '2026-11-05T09:00:00Z' }, { name: 'audit.db', as_of: '2026-10-01T08:00:00Z' }])
      expect(envs.at(-1).FRONTIER_READ_ONLY_COPY).toBe('2026-11-05T09:00:00Z')
    })

    test('an `at` past the newest point is stamped with that point, not the `at` asked for', async () => {
      const { server, envs } = serving({ ltx: { 'app.db': '2026-11-05T09:00:00Z' } })
      const { body: said } = await post(server, '/replica/serve', body({ at: '2026-11-07T00:00:00Z' }))
      expect(said.as_of).toBe('2026-11-05T09:00:00Z')
      expect(envs.at(-1).FRONTIER_READ_ONLY_COPY).toBe('2026-11-05T09:00:00Z')
    })

    test('a replica whose newest point cannot be read is refused before anything runs, and unstaged', async () => {
      const { server, calls, staged } = serving({ ltx: {} })
      const { status, body: said } = await post(server, '/replica/serve', body({ at: undefined }))
      expect(status).toBe(500)
      expect(said.error).toContain('cannot say how old it is')
      expect(calls.some(a => a[1] === 'run')).toBe(false)
      expect(staged()).toEqual([])
    })

    // A restore lists ten levels per database, each a Class C call B2 caps per
    // account; a scheduled refresh of a quiet app restaged the same bytes (FJS-4424).
    test('a replica no database of which moved past `since` keeps the running copy and restores nothing', async () => {
      const { server, calls, copies, staged } = serving()
      const first = (await post(server, '/replica/serve', body({ at: undefined }))).body
      const before = calls.length
      const { status, body: said } = await post(server, '/replica/serve', body({ at: undefined, since: first.as_of }))
      expect(status).toBe(200)
      expect(said).toMatchObject({ unchanged: true, as_of: first.as_of })
      const after = calls.slice(before)
      expect(after.some(a => a[1] === 'restore' || a[1] === 'run')).toBe(false)
      // One level read per database: L0 holds the newest write.
      expect(after.filter(a => a[1] === 'ltx').map(a => a[a.indexOf('-level') + 1])).toEqual(['0'])
      expect(copies.map(c => c.container)).toEqual([first.container])
      expect(staged()).toHaveLength(1)
    })

    test('a database past `since` restages, and with no copy running `since` is ignored', async () => {
      const moved = serving({ ltx: { 'app.db': '2026-10-25T13:00:00Z' } })
      await post(moved.server, '/replica/serve', body({ at: undefined }))
      const again = (await post(moved.server, '/replica/serve', body({ at: undefined, since: '2026-10-25T12:00:00Z' }))).body
      expect(again.unchanged).toBeUndefined()
      expect(again.as_of).toBe('2026-10-25T13:00:00Z')

      const none = serving()
      const said = (await post(none.server, '/replica/serve', body({ at: undefined, since: '2026-10-25T12:00:00Z' }))).body
      expect(said.unchanged).toBeUndefined()
      expect(none.calls.some(a => a[1] === 'restore')).toBe(true)
    })

    test('a caller cannot unset the variable through the release env', async () => {
      const { server, envs } = serving()
      await post(server, '/replica/serve', body({ config: { volumePath: '/db', port: 8080, env: { FRONTIER_READ_ONLY_COPY: '' } } }))
      expect(envs.at(-1).FRONTIER_READ_ONLY_COPY).toBe('2026-10-25T12:00:00Z')
    })

    test('an API that answers without the header is an older framework, refused, removed and unstaged', async () => {
      const { server, calls, copies, staged } = serving({ fetch: async () => new Response('ok') })
      const { status, body: said } = await post(server, '/replica/serve', body())
      expect(status).toBe(500)
      expect(said.error).toContain('predates read-only copies and would serve writable')
      expect(calls.some(a => a[1] === 'rm' && a[2] === '-f')).toBe(true)
      expect(copies).toEqual([])
      expect(staged()).toEqual([])
    })

    test('a copy that exits, or never answers, is refused with its last log lines', async () => {
      const exited = serving({ state: 'false 1\n' })
      const a = await post(exited.server, '/replica/serve', body())
      expect(a.status).toBe(500)
      expect(a.body.error).toContain('exited (code 1)')
      expect(a.body.error).toContain('no such table: User')
      expect(exited.staged()).toEqual([])

      const silent = serving({ fetch: async () => { throw new Error('ECONNREFUSED') } })
      const b = await post(silent.server, '/replica/serve', body())
      expect(b.status).toBe(500)
      expect(b.body.error).toContain('did not answer within')
      expect(b.body.error).toContain('no such table: User')
      expect(silent.copies).toEqual([])
      expect(silent.staged()).toEqual([])
    })

    test('a second serve replaces the first only once it answers; a failed one leaves the first serving', async () => {
      let readOnly = true
      const fetch = async () => readOnly ? new Response('', { headers: { 'x-frontier-read-only': 'x' } }) : new Response('ok')
      const { server, copies, staged } = serving({ fetch })
      const first = (await post(server, '/replica/serve', body())).body
      await Bun.sleep(2)
      readOnly = false
      expect((await post(server, '/replica/serve', body())).status).toBe(500)
      expect(copies.map(c => c.container)).toEqual([first.container])
      expect(staged()).toHaveLength(1)

      readOnly = true
      await Bun.sleep(2)
      const second = (await post(server, '/replica/serve', body())).body
      expect(second.container).not.toBe(first.container)
      expect(copies.map(c => c.container)).toEqual([second.container])
      expect(staged()).toHaveLength(1)
    })

    describe('the copy answers at a hostname (FJS-D1996)', () => {
      const routeIn = (caddy, id) => caddy.config?.apps?.http?.servers?.ingress?.routes?.find(r => r['@id'] === id)
      const appRoute = { '@id': 'fjs-ela', match: [{ host: ['ela.example.com'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '127.0.0.1:7300' }] }], terminal: true }
      const withApp = (caddy) => caddy.fetch('http://x/config/apps/http/servers/ingress', { method: 'PUT', body: JSON.stringify({ listen: [':443'], routes: [appRoute] }) })

      test('a serve with host routes it to the copy, noindex on every answer, and answers the host', async () => {
        const { server, caddy } = serving()
        const { status, body: said } = await post(server, '/replica/serve', body({ host: 'Copy.Example.com' }))
        expect(status).toBe(200)
        expect(said).toMatchObject({ host: 'copy.example.com', upstream: '172.30.0.2:8080' })
        expect(routeIn(caddy, 'fjs-ela-copy')).toEqual({
          '@id': 'fjs-ela-copy', match: [{ host: ['copy.example.com'] }], terminal: true,
          handle: [{ handler: 'headers', response: { set: { 'X-Robots-Tag': ['noindex'] } } }, { handler: 'reverse_proxy', upstreams: [{ dial: '172.30.0.2:8080' }] }],
        })
      })

      test('a serve with the main hostnames routes them too, and only the copy\'s own address answers noindex', async () => {
        const { server, caddy } = serving()
        const { body: said } = await post(server, '/replica/serve', body({ host: 'copy.example.com', hosts: ['ELA.example.com', 'copy.example.com'] }))
        expect(said).toMatchObject({ host: 'copy.example.com', hosts: ['ela.example.com'] })
        expect(routeIn(caddy, 'fjs-ela-copy')).toEqual({
          '@id': 'fjs-ela-copy', match: [{ host: ['copy.example.com', 'ela.example.com'] }], terminal: true,
          handle: [
            { handler: 'subroute', routes: [{ match: [{ host: ['copy.example.com'] }], handle: [{ handler: 'headers', response: { set: { 'X-Robots-Tag': ['noindex'] } } }] }] },
            { handler: 'reverse_proxy', upstreams: [{ dial: '172.30.0.2:8080' }] },
          ],
        })
      })

      test('/replica/route moves the main hostnames onto the running copy and back, with no second container', async () => {
        const { server, caddy, calls } = serving()
        await post(server, '/replica/serve', body({ host: 'copy.example.com' }))
        const runs = calls.filter(a => a[1] === 'run').length

        const on = await post(server, '/replica/route', { app_id: 'ela', host: 'copy.example.com', hosts: ['ela.example.com'] })
        expect(on.status).toBe(200)
        expect(on.body).toEqual({ host: 'copy.example.com', hosts: ['ela.example.com'], dial: '172.30.0.2:8080' })
        expect(routeIn(caddy, 'fjs-ela-copy').match).toEqual([{ host: ['copy.example.com', 'ela.example.com'] }])

        await post(server, '/replica/route', { app_id: 'ela', host: 'copy.example.com', hosts: [] })
        expect(routeIn(caddy, 'fjs-ela-copy')).toMatchObject({
          match:  [{ host: ['copy.example.com'] }],
          handle: [{ handler: 'headers', response: { set: { 'X-Robots-Tag': ['noindex'] } } }, { handler: 'reverse_proxy', upstreams: [{ dial: '172.30.0.2:8080' }] }],
        })
        expect(calls.filter(a => a[1] === 'run').length).toBe(runs)
      })

      test('/replica/route with no copy running is refused, and a main hostname the App\'s own route holds is refused', async () => {
        const { server, caddy } = serving()
        const none = await post(server, '/replica/route', { app_id: 'ela', hosts: ['ela.example.com'] })
        expect(none.status).toBe(500)
        expect(JSON.stringify(none.body)).toContain('no copy of app ela is running')

        await withApp(caddy)
        await post(server, '/replica/serve', body({ host: 'copy.example.com' }))
        const held = await post(server, '/replica/route', { app_id: 'ela', host: 'copy.example.com', hosts: ['ela.example.com'] })
        expect(held.status).toBe(500)
        expect(JSON.stringify(held.body)).toContain('ela.example.com is already routed to fjs-ela')
        expect(routeIn(caddy, 'fjs-ela-copy').match).toEqual([{ host: ['copy.example.com'] }])
      })

      test('a copy routed at the main hostnames alone answers no noindex at all', async () => {
        const caddy = fakeCaddy()
        await createIngress({ fetch: caddy.fetch }).routeCopy({ appId: 'ela', hosts: ['ela.example.com'], dial: '172.30.0.2:8080' })
        expect(caddy.config.apps.http.servers.ingress.routes[0].handle).toEqual([{ handler: 'reverse_proxy', upstreams: [{ dial: '172.30.0.2:8080' }] }])
      })

      test('the copy container records its port, which the route needs again after a restart', async () => {
        const { server, calls } = serving()
        await post(server, '/replica/serve', body())
        expect(calls.find(a => a[1] === 'run').join(' ')).toContain('--label fjs.copy.port=8080')
      })

      test('a serve without host takes out the route an earlier serve left', async () => {
        const { server, caddy } = serving()
        await post(server, '/replica/serve', body({ host: 'copy.example.com' }))
        await Bun.sleep(2)
        const { body: said } = await post(server, '/replica/serve', body())
        expect(said.host).toBeNull()
        expect(routeIn(caddy, 'fjs-ela-copy')).toBeUndefined()
      })

      test('unserve takes the route out with the copy', async () => {
        const { server, caddy, copies } = serving()
        await post(server, '/replica/serve', body({ host: 'copy.example.com' }))
        await post(server, '/replica/unserve', { app_id: 'ela' })
        expect(copies).toEqual([])
        expect(routeIn(caddy, 'fjs-ela-copy')).toBeUndefined()
      })

      test('a host that is not a hostname is refused before anything is staged', async () => {
        const { server, calls, staged } = serving()
        const { status, body: said } = await post(server, '/replica/serve', body({ host: 'not a host' }))
        expect(status).toBe(500)
        expect(said.error ?? JSON.stringify(said)).toContain('not a hostname')
        expect(calls.some(a => a[1] === 'run')).toBe(false)
        expect(staged()).toEqual([])
      })

      test('a host another route holds fails the call, and the message says the copy is up', async () => {
        const { server, caddy, copies } = serving()
        await withApp(caddy)
        const { status, body: said } = await post(server, '/replica/serve', body({ host: 'ela.example.com' }))
        expect(status).toBe(500)
        expect(JSON.stringify(said)).toContain('the copy is up')
        expect(JSON.stringify(said)).toContain('already routed to fjs-ela')
        expect(copies).toHaveLength(1)
        expect(routeIn(caddy, 'fjs-ela-copy')).toBeUndefined()
      })

      test('the App\'s unroute leaves its copy\'s route, and its route is refused the copy\'s host', async () => {
        const caddy = fakeCaddy()
        const ingress = createIngress({ fetch: caddy.fetch })
        await ingress.route({ appId: 'ela', hosts: ['ela.example.com'], port: 7300 })
        await ingress.routeCopy({ appId: 'ela', host: 'copy.example.com', dial: '172.30.0.2:8080' })
        await expect(ingress.route({ appId: 'ela', hosts: ['copy.example.com'], port: 7300 })).rejects.toThrow('copy.example.com is already routed to fjs-ela-copy')
        await expect(ingress.routeCopy({ appId: 'ela', host: 'ela.example.com', dial: '172.30.0.2:8080' })).rejects.toThrow('ela.example.com is already routed to fjs-ela')
        expect(await ingress.unroute({ appId: 'ela' })).toEqual({ removed: true })
        expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-ela-copy'])
        expect(await ingress.unrouteCopy({ appId: 'ela' })).toEqual({ removed: true })
        expect(await ingress.unrouteCopy({ appId: 'ela' })).toEqual({ removed: false })
      })

      test('the copy route is written once, other apps keep theirs, and an app id cannot spell a copy route', async () => {
        const caddy = fakeCaddy()
        const ingress = createIngress({ fetch: caddy.fetch })
        await ingress.routeCopy({ appId: 'ela', host: 'copy.example.com', dial: '172.30.0.2:8080' })
        await ingress.routeCopy({ appId: 'ela', host: 'copy2.example.com', dial: '172.30.0.3:8080' })
        expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-ela-copy'])
        expect(caddy.config.apps.http.servers.ingress.routes[0].match).toEqual([{ host: ['copy2.example.com'] }])
        await expect(ingress.route({ appId: 'ela-copy', hosts: ['x.example.com'], port: 7300 })).rejects.toThrow('would collide')
        for (const dial of ['localhost:80', '172.30.0.2', '172.30.0.256:80', '172.30.0.2:0', '172.30.0.2:80;x'])
          await expect(ingress.routeCopy({ appId: 'ela', host: 'copy.example.com', dial })).rejects.toThrow('<ipv4>:<port>')
      })

      test('the copy route is kept behind a path route on the same host and reads as a proxy', async () => {
        const caddy = fakeCaddy()
        const ingress = createIngress({ fetch: caddy.fetch })
        await ingress.routeCopy({ appId: 'ela', host: 'copy.example.com', dial: '172.30.0.2:8080' })
        await ingress.route({ appId: 'shop', paths: [{ host: 'copy.example.com', prefix: '/api' }], port: 7301 })
        expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-shop-path-0', 'fjs-ela-copy'])
        const copy = caddy.config.apps.http.servers.ingress.routes.find(r => r['@id'] === 'fjs-ela-copy')
        expect(targetsOf(copy.handle)).toEqual([{ kind: 'proxy', dial: '172.30.0.2:8080', host: null }])
      })

      test('the heartbeat moves a copy route whose container has another address, and leaves an unchanged one', async () => {
        const { server, caddy, address, docker } = serving()
        await post(server, '/replica/serve', body({ host: 'copy.example.com' }))
        const said = []
        const log = { warn: m => said.push(m), error: m => said.push(m) }
        const ingress = createIngress({ fetch: caddy.fetch })
        const patches = () => caddy.asked.filter(a => a.startsWith('PATCH /id/fjs-ela-copy')).length

        const before = patches()
        expect(await docker.repoint({ ingress, log })).toEqual({ moves: [] })
        expect(patches()).toBe(before)

        address.ip = '172.30.0.9'
        expect(await docker.repoint({ ingress, log })).toEqual({ moves: [{ appId: 'ela', copy: true, id: 'fjs-ela-copy', from: '172.30.0.2:8080', to: '172.30.0.9:8080' }] })
        expect(routeIn(caddy, 'fjs-ela-copy').handle[1].upstreams).toEqual([{ dial: '172.30.0.9:8080' }])
        expect(said).toHaveLength(1)
        expect(said[0]).toContain('172.30.0.9:8080')
      })

      test('the heartbeat\'s pass waits behind a serve in progress, so it never reads an address the serve is about to remove', async () => {
        let open
        const gate = new Promise(r => { open = r })
        const fetch = async () => { await gate; return new Response('', { headers: { 'x-frontier-read-only': 'x' } }) }
        const { server, calls, caddy, docker } = serving({ fetch })
        const serve = post(server, '/replica/serve', body({ host: 'copy.example.com' }))
        while (!calls.some(a => a[1] === 'run')) await Bun.sleep(1)
        const pass = docker.repoint({ ingress: createIngress({ fetch: caddy.fetch }), log: { warn() {}, error() {} } })
        await Bun.sleep(10)
        expect(calls.some(a => a.join(' ').startsWith('docker ps --filter label=fjs.copy=ela '))).toBe(false)
        open()
        expect((await serve).status).toBe(200)
        await pass
        expect(calls.some(a => a.join(' ').startsWith('docker ps --filter label=fjs.copy=ela '))).toBe(true)
      })

      test('a copy route written behind a path route it would shadow is put back in order', async () => {
        const caddy = fakeCaddy({ apps: { http: { servers: { ingress: { listen: [':443'], routes: [
          { '@id': 'fjs-shop', match: [{ host: ['shop.example.com'] }], handle: [] },
          { '@id': 'fjs-shop-path-0', match: [{ host: ['shop.example.com'], path: ['/api', '/api/*'] }], handle: [] },
        ] } } } } })
        await createIngress({ fetch: caddy.fetch }).routeCopy({ appId: 'ela', host: 'copy.example.com', dial: '172.30.0.2:8080' })
        expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-shop-path-0', 'fjs-shop', 'fjs-ela-copy'])
      })

      test('a copy with no route moves nothing, and a failing re-point is logged', async () => {
        const { server, caddy, address, docker } = serving()
        await post(server, '/replica/serve', body())
        address.ip = '172.30.0.9'
        const said = []
        const log = { warn: m => said.push(m), error: m => said.push(m) }
        expect(await docker.repoint({ ingress: createIngress({ fetch: caddy.fetch }), log })).toEqual({ moves: [] })
        expect(said).toEqual([])
        expect(await docker.repoint({ ingress: { repointCopy: async () => { throw new Error('caddy refused it') } }, log })).toEqual({ moves: [] })
        expect(said).toHaveLength(1)
        expect(said[0]).toContain('caddy refused it')
      })
    })

    // FJS-4089: an address docker picks on restart can be another App's copy's.
    test('a copy holds a fixed address of its own on the network, never one another copy holds', async () => {
      const { server, calls } = serving({ heldIps: ['172.30.0.2', '172.30.0.3'] })
      expect((await post(server, '/replica/serve', body())).status).toBe(200)
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toContain('--ip')
      expect(argv[argv.indexOf('--ip') + 1]).toBe('172.30.0.4')
      expect(argv.indexOf('--ip')).toBeGreaterThan(argv.indexOf('--network'))
      expect(argv.join(' ')).toContain('--label fjs.copy.ip=172.30.0.4')
    })

    test('a network with no room left for a copy refuses before anything runs', async () => {
      const { server, calls } = serving({ subnet: '172.30.0.0/30 \n', heldIps: ['172.30.0.2'] })
      const said = await post(server, '/replica/serve', body())
      expect(said.body.error).toContain('no free address')
      expect(calls.some(a => a[1] === 'run')).toBe(false)
    })

    test('unserve removes the copy and its staged files', async () => {
      const { server, copies, staged } = serving()
      const { body: served } = await post(server, '/replica/serve', body())
      const { status, body: said } = await post(server, '/replica/unserve', { app_id: 'ela' })
      expect(status).toBe(200)
      expect(said).toEqual({ removed: [served.container] })
      expect(copies).toEqual([])
      expect(staged()).toEqual([])
    })

    test('a network of that name that is not internal, no volume path, or no port is refused before anything runs', async () => {
      const open = serving({ network: { exitCode: 0, stdout: 'false\n', stderr: '' } })
      const said = await post(open.server, '/replica/serve', body())
      expect(said.body.error).toContain('is not --internal')
      expect(open.calls.some(a => a[1] === 'run')).toBe(false)
      expect(open.staged()).toEqual([])
      for (const config of [{ containerPort: 8080 }, { volumePath: '/db' }, { volumePath: '../x', port: 1 }]) {
        const s = serving()
        expect((await post(s.server, '/replica/serve', body({ config }))).status).toBe(500)
        expect(s.calls.some(a => a[1] === 'run')).toBe(false)
        expect(s.staged()).toEqual([])
      }
    })

    // ─── the image comes from the bucket when the machine never built it (FJS-D1914) ───
    describe('the release image on a machine that does not hold it', () => {
      const ARCHIVE = gzipSync('docker save bytes')
      const SUM     = createHash('sha256').update(ARCHIVE).digest('hex')
      const URL_    = 'https://s3.example.test/images/ela.tar.gz?X-Amz-Signature=abc'
      const TAG     = `fjs-copy-image:${SUM}`
      const RO      = { 'x-frontier-read-only': '2026-10-25T12:00:00Z' }
      /** The image URL answers the archive; everything else is the copy's API. */
      const bucket = (archive = ARCHIVE, gets = []) => async (u) => {
        if (u === URL_) { gets.push(u); return new Response(archive) }
        return new Response('', { headers: RO })
      }
      const ran = (calls) => calls.find(a => a[1] === 'run' && a[2] === '-d')
      const imageArgs = { image: 'fjs-ela:1', digest: DIGEST, image_url: URL_, image_sha256: SUM }

      test('a daemon holding the release digest downloads nothing and runs the digest', async () => {
        const gets = []
        const { server, calls } = serving({ held: [DIGEST], fetch: bucket(ARCHIVE, gets) })
        expect((await post(server, '/replica/serve', body(imageArgs))).status).toBe(200)
        expect(gets).toEqual([])
        expect(calls.some(a => a[1] === 'load')).toBe(false)
        expect(ran(calls)).toContain(DIGEST)
      })

      test('an archive already loaded under its cache tag is run, not fetched again', async () => {
        const gets = []
        const { server, calls } = serving({ held: [TAG], fetch: bucket(ARCHIVE, gets) })
        expect((await post(server, '/replica/serve', body(imageArgs))).status).toBe(200)
        expect(gets).toEqual([])
        expect(calls.some(a => a[1] === 'load')).toBe(false)
        expect(ran(calls)).toContain(TAG)
      })

      test('an image_url is fetched, loaded, tagged by its sha256 and the tag is what runs', async () => {
        const gets = []
        const { server, calls, images, loadOpts } = serving({ held: [], fetch: bucket(ARCHIVE, gets) })
        const { status } = await post(server, '/replica/serve', body(imageArgs))
        expect(status).toBe(200)
        expect(gets).toEqual([URL_])
        // The file goes in on stdin: a snap docker client cannot open one under a dotdir.
        expect(calls.findIndex(a => a[1] === 'load')).toBeGreaterThan(-1)
        expect(loadOpts.at(-1).stdinFile).toMatch(/\/images\/image-.*\.tar\.gz$/)
        // The loaded id is the daemon's own, never the release's.
        expect(calls.find(a => a[1] === 'tag')).toEqual(['docker', 'tag', `sha256:${'cd'.repeat(32)}`, TAG])
        const argv = ran(calls)
        expect(argv).toContain(TAG)
        expect(argv).not.toContain(DIGEST)
        // The download is removed once loaded.
        expect(images()).toEqual([])
      })

      test('a name:tag load line is tagged as well', async () => {
        const { server, calls } = serving({ held: [], fetch: bucket(), load: { exitCode: 0, stdout: 'Loaded image: fjs-ela:1\n', stderr: '' } })
        expect((await post(server, '/replica/serve', body(imageArgs))).status).toBe(200)
        expect(calls.find(a => a[1] === 'tag')).toEqual(['docker', 'tag', 'fjs-ela:1', TAG])
      })

      test('an object that is not the one saved is refused before docker load runs', async () => {
        const { server, calls, images, staged } = serving({ held: [], fetch: bucket(gzipSync('someone else')) })
        const { status, body: said } = await post(server, '/replica/serve', body(imageArgs))
        expect(status).toBe(500)
        expect(said.error).toContain('nothing was loaded')
        expect(calls.some(a => a[1] === 'load')).toBe(false)
        expect(calls.some(a => a[1] === 'run' && a[2] === '-d')).toBe(false)
        expect(images()).toEqual([])
        expect(staged()).toEqual([])
      })

      test('an image_url with no sha256, a bad sha256 or a non-http scheme is refused before anything is fetched', async () => {
        for (const over of [{ image_sha256: undefined }, { image_sha256: 'xyz' }, { image_url: 'ftp://x/y' }, { image_url: 'nope' }]) {
          const gets = []
          const { server, calls } = serving({ held: [], fetch: bucket(ARCHIVE, gets) })
          const { status, body: said } = await post(server, '/replica/serve', body({ ...imageArgs, ...over }))
          expect(status).toBe(500)
          expect(said.error).toMatch(/sha256|image_url/)
          expect(gets).toEqual([])
          expect(calls.some(a => a[1] === 'load' || a[1] === 'run' && a[2] === '-d')).toBe(false)
        }
      })

      test('without an image_url the registry reference is used as before', async () => {
        const { server, calls } = serving({ held: [] })
        expect((await post(server, '/replica/serve', body({ image: 'ghcr.io/x/ela:1', digest: DIGEST }))).status).toBe(200)
        expect(ran(calls)).toContain(`ghcr.io/x/ela:1@${DIGEST}`)
      })

      test('every other cache tag is dropped once the copy answers', async () => {
        const OLD = `fjs-copy-image:${'9'.repeat(64)}`
        const { server, calls } = serving({ held: [OLD], fetch: bucket() })
        expect((await post(server, '/replica/serve', body(imageArgs))).status).toBe(200)
        const removed = calls.filter(a => a[1] === 'image' && a[2] === 'rm').map(a => a[3])
        expect(removed).toEqual([OLD])
      })
    })

    describe('/image/export — the release image into the bucket', () => {
      const url = 'https://s3.example.test/images/ela.tar.gz?X-Amz-Signature=abc'
      const BYTES = 'x'.repeat(5000) + 'image layers'
      const exporting = ({ held = [DIGEST], fetch, saved = { stdout: BYTES, exitCode: 0, stderr: '' } } = {}) => {
        const calls = [], saves = []
        const backupDir = join(mkdtempSync(join(tmpdir(), 'outpost-img-')), 'backups')
        const run = async (argv) => {
          calls.push(argv)
          if (argv[1] === 'image' && argv[2] === 'inspect') return held.includes(argv.at(-1)) ? { exitCode: 0, stdout: 'id\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'No such image' }
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        const stream = (argv) => {
          saves.push(argv)
          const one = (text) => new ReadableStream({ start(c) { if (text) c.enqueue(new TextEncoder().encode(text)); c.close() } })
          return { stdout: one(saved.stdout), stderr: one(saved.stderr), exited: Promise.resolve(saved.exitCode), kill() {} }
        }
        const server = createOutpostServer(CONFIG, {
          docker: createDocker({ appsDir: APPS, health: FAST, run, stream, fetch, backupDir }), inspector: createInspector({ run }),
          log: { warn() {}, error() {} },
        })
        return { server, calls, saves, left: () => existsSync(backupDir) ? readdirSync(backupDir) : [] }
      }
      const exportIt = async (server, over = {}) => {
        const res = await send(server, 'POST', '/image/export', { app_id: 'ela', image: 'fjs-ela:1', digest: DIGEST, upload_url: url, ...over })
        return { status: res.status, body: await res.json() }
      }

      test('the saved image is gzipped, hashed and PUT to the URL, and nothing is left on disk', async () => {
        const puts = []
        const fetch = async (u, init) => {
          puts.push({ u, init, bytes: new Uint8Array(await init.body.arrayBuffer()) })
          return new Response(null, { status: 200 })
        }
        const { server, saves, left } = exporting({ fetch })
        const { status, body: said } = await exportIt(server)
        expect(status).toBe(200)
        // The digest is saved where the daemon holds it, never the tag.
        expect(saves).toEqual([['docker', 'save', DIGEST]])
        expect(puts).toHaveLength(1)
        expect(puts[0].u).toBe(url)
        expect(puts[0].init.method).toBe('PUT')
        expect(puts[0].init.headers['content-type']).toBe('application/gzip')
        expect(new TextDecoder().decode(gunzipSync(puts[0].bytes))).toBe(BYTES)
        expect(said).toEqual({ bytes: puts[0].bytes.length, sha256: createHash('sha256').update(puts[0].bytes).digest('hex'), uploaded: true })
        expect(left()).toEqual([])
      })

      test('a held tag is saved when the digest is not held, and neither held is refused in plain words', async () => {
        const a = exporting({ held: ['fjs-ela:1'], fetch: async () => new Response(null, { status: 200 }) })
        expect((await exportIt(a.server)).status).toBe(200)
        expect(a.saves).toEqual([['docker', 'save', 'fjs-ela:1']])
        const b = exporting({ held: [], fetch: async () => { throw new Error('must not be called') } })
        const { status, body: said } = await exportIt(b.server)
        expect(status).toBe(500)
        expect(said.error).toContain('no image to export')
        expect(b.saves).toEqual([])
      })

      test('a bucket that refuses is answered in its words, not thrown, and the file is still removed', async () => {
        const xml = '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'
        const { server, left } = exporting({ fetch: async () => new Response(xml, { status: 403 }) })
        const { status, body: said } = await exportIt(server)
        expect(status).toBe(200)
        expect(said).toMatchObject({ uploaded: false, upload_error: '403 AccessDenied: Access Denied' })
        expect(said.sha256).toMatch(/^[0-9a-f]{64}$/)
        expect(left()).toEqual([])
      })

      test('a docker save that fails is thrown with what docker said, and nothing is uploaded', async () => {
        const { server, left } = exporting({ saved: { stdout: '', stderr: 'Error response from daemon: unable to export\n', exitCode: 1 }, fetch: async () => { throw new Error('must not be called') } })
        const { status, body: said } = await exportIt(server)
        expect(status).toBe(500)
        expect(said.error).toContain('unable to export')
        expect(left()).toEqual([])
      })

      test('a URL that is not http(s) or an option-shaped image is refused before docker runs', async () => {
        const { server, saves } = exporting({ fetch: async () => { throw new Error('must not be called') } })
        expect((await exportIt(server, { upload_url: 'ftp://x/y' })).status).toBe(500)
        expect((await exportIt(server, { image: '--all-tags', digest: undefined })).status).toBe(500)
        expect(saves).toEqual([])
      })
    })
  })

  describe('/backup — an app\'s data, tarred onto the machine (FJS-1782)', () => {
    const backupDir = join(mkdtempSync(join(tmpdir(), 'outpost-backups-')), 'backups')
    mkdirSync(join(APPS, 'ela', 'data'), { recursive: true })

    const backing = (answers = {}, fetch) => {
      const runner = fakeRunner(answers)
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: runner.run, backupDir, fetch }), inspector: createInspector({ run: runner.run }),
        log: { warn() {}, error() {} },
      })
      return { server, calls: runner.calls }
    }
    const backup = async (server, body) => {
      const res = await send(server, 'POST', '/backup', body)
      return { status: res.status, body: await res.json() }
    }

    test('tars the data read-only in a throwaway container, into the backup directory', async () => {
      const { server, calls } = backing({ 'docker run --rm': { stdout: `4096 3 ${'f'.repeat(64)}\n` } })
      const { status, body } = await backup(server, { app_id: 'ela' })
      expect(status).toBe(200)
      expect(body).toMatchObject({ data_dir: `${APPS}/ela/data`, bytes: 4096, files: 3 })
      // What a restore by URL checks the fetched copy against.
      expect(body.sha256).toBe('f'.repeat(64))
      expect(body.path.startsWith(`${realpathSync(backupDir)}/ela-`)).toBe(true)
      expect(body.path.endsWith('.tar.gz')).toBe(true)
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toEqual(expect.arrayContaining(['--network', 'none', '--mount', `type=bind,src=${APPS}/ela/data,dst=/data,readonly`]))
      expect(argv).toContain(`type=bind,src=${realpathSync(backupDir)},dst=/out`)
    })

    test('each volume beside data rides read-only at /volumes/<name>, and one not on the machine is refused (FJS-D2529)', async () => {
      mkdirSync(join(APPS, 'ela', 'volumes', 'uploads'), { recursive: true })
      const { server, calls } = backing({ 'docker run --rm': { stdout: `4096 3 ${'f'.repeat(64)}\n` } })
      const { status, body } = await backup(server, { app_id: 'ela', volumes: [{ name: 'uploads', path: '/srv/uploads' }] })
      expect(status).toBe(200)
      expect(body.volumes).toEqual(['uploads'])
      const argv = calls.find(a => a[1] === 'run')
      expect(argv).toEqual(expect.arrayContaining([`type=bind,src=${APPS}/ela/volumes/uploads,dst=/volumes/uploads,readonly`, 'FRONTIER_VOLUMES=uploads', 'FRONTIER_VOLUMES_JSON=["uploads"]']))

      const missing = backing()
      const refused = await backup(missing.server, { app_id: 'ela', volumes: [{ name: 'media' }] })
      expect(refused.status).toBe(500)
      expect(refused.body.error).toContain(`${APPS}/ela/volumes/media does not exist`)
      expect(missing.calls.some(a => a[1] === 'run')).toBe(false)
    })

    test('an app with no data on this machine is refused before anything is written', async () => {
      const { server, calls } = backing()
      const { status, body } = await backup(server, { app_id: 'gone' })
      expect(status).toBe(500)
      expect(body.error).toContain(`${APPS}/gone/data does not exist`)
      expect(calls.some(a => a[1] === 'run')).toBe(false)
    })

    test('an app id that is not a plain name addresses no directory', async () => {
      const { server, calls } = backing()
      expect((await backup(server, { app_id: '../x' })).status).toBe(500)
      expect(calls).toEqual([])
    })

    test('a tar that fails answers the machine\'s words', async () => {
      const { server } = backing({ 'docker run --rm': { exitCode: 1, stderr: 'tar: no space left on device' } })
      const { status, body } = await backup(server, { app_id: 'ela' })
      expect(status).toBe(500)
      expect(body.error).toContain('no space left on device')
    })

    // The upload leaves the box by a pre-signed PUT (FJS-D1485): streamed from
    // this process, after the tar, and a refusal is answered beside the path.
    describe('with an upload_url', () => {
      const tarred = { 'docker run --rm': { stdout: '4096 3\n' } }
      const url    = 'https://s3.example.test/bucket/apps/ela-2026.tar.gz?X-Amz-Signature=abc'

      test('the finished archive is PUT to the URL from this process, and the answer says so', async () => {
        const puts = []
        const fetch = async (u, init) => { puts.push({ u, init }); return new Response(null, { status: 200 }) }
        const { server, calls } = backing(tarred, fetch)
        const { status, body } = await backup(server, { app_id: 'ela', upload_url: url })
        expect(status).toBe(200)
        expect(body).toMatchObject({ data_dir: `${APPS}/ela/data`, bytes: 4096, files: 3, uploaded: true })
        expect(body.upload_error).toBeUndefined()
        expect(puts).toHaveLength(1)
        expect(puts[0].u).toBe(url)
        expect(puts[0].init.method).toBe('PUT')
        expect(puts[0].init.headers['content-type']).toBe('application/gzip')
        // The body is the file the tar wrote, streamed, not read into memory.
        expect(puts[0].init.body.name).toBe(body.path)
        // The capture container still has no network: the upload is this process's.
        expect(calls.find(a => a[1] === 'run')).toEqual(expect.arrayContaining(['--network', 'none']))
      })

      test('a bucket that refuses is answered in its words, with the path, never as a failed backup', async () => {
        const xml = '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'
        const { server } = backing(tarred, async () => new Response(xml, { status: 403 }))
        const { status, body } = await backup(server, { app_id: 'ela', upload_url: url })
        expect(status).toBe(200)
        expect(body).toMatchObject({ uploaded: false, upload_error: '403 AccessDenied: Access Denied', bytes: 4096 })
        expect(body.path.endsWith('.tar.gz')).toBe(true)
      })

      test('a network that drops the PUT is the same shape', async () => {
        const { server } = backing(tarred, async () => { throw new Error('connect ECONNREFUSED') })
        const { status, body } = await backup(server, { app_id: 'ela', upload_url: url })
        expect(status).toBe(200)
        expect(body).toMatchObject({ uploaded: false, upload_error: 'connect ECONNREFUSED' })
      })

      test('a URL that is not http(s) is refused before anything is tarred', async () => {
        const { server, calls } = backing(tarred, async () => { throw new Error('must not be called') })
        expect((await backup(server, { app_id: 'ela', upload_url: 'ftp://x/y' })).status).toBe(500)
        expect((await backup(server, { app_id: 'ela', upload_url: 'not a url' })).status).toBe(500)
        expect(calls.some(a => a[1] === 'run')).toBe(false)
      })
    })

    // A Download of an archive no bucket holds: Basecamp mints a PUT and asks
    // this machine to send one of its own archives there. The path is a
    // caller's string, so what it may name is fixed here.
    describe('/backup/send — an archive sent to a minted URL', () => {
      const url  = 'https://hub.example.test/app-archive-pull/b1?expires=1&sig=abc'
      const send_ = async (server, body) => {
        const res = await send(server, 'POST', '/backup/send', body)
        return { status: res.status, body: await res.json() }
      }
      const kept = (name, text = 'archive-bytes') => {
        mkdirSync(backupDir, { recursive: true })
        const path = join(realpathSync(backupDir), name)
        writeFileSync(path, text)
        return path
      }

      test('PUTs the file to the URL and answers its size and digest', async () => {
        const path = kept('ela-2026-11-03T00-00-00-000Z.tar.gz')
        const puts = []
        const { server } = backing({}, async (u, init) => { puts.push({ u, init }); return new Response(null, { status: 200 }) })
        const { status, body } = await send_(server, { app_id: 'ela', path, upload_url: url })
        expect(status).toBe(200)
        expect(body).toEqual({ bytes: 13, sha256: createHash('sha256').update('archive-bytes').digest('hex') })
        expect(puts).toHaveLength(1)
        expect(puts[0].u).toBe(url)
        expect(puts[0].init.method).toBe('PUT')
        expect(puts[0].init.body.name).toBe(path)
      })

      test('a path outside the backup directory is refused and nothing is sent', async () => {
        const outside = join(mkdtempSync(join(tmpdir(), 'outpost-outside-')), 'ela-x.tar.gz')
        writeFileSync(outside, 'x')
        kept('ela-keep.tar.gz')
        const { server } = backing({}, async () => { throw new Error('must not be called') })
        for (const path of [outside, '/etc/passwd', join(backupDir, '..', 'ela-x.tar.gz'), join(backupDir, '../../../../etc/passwd')]) {
          const { status, body } = await send_(server, { app_id: 'ela', path, upload_url: url })
          expect(status).toBe(500)
          expect(body.error).toContain('is not a backup of ela on this machine')
        }
      })

      test('another app\'s archive, or a file that is not an archive, is refused', async () => {
        const other = kept('rival-2026.tar.gz')
        const plain = kept('ela-notes.txt')
        const { server } = backing({}, async () => { throw new Error('must not be called') })
        for (const path of [other, plain]) {
          const { status, body } = await send_(server, { app_id: 'ela', path, upload_url: url })
          expect(status).toBe(500)
          expect(body.error).toContain('is not a backup of ela')
        }
      })

      test('a symlink out of the directory is followed to where it lands, and refused', async () => {
        const target = join(mkdtempSync(join(tmpdir(), 'outpost-outside-')), 'secret')
        writeFileSync(target, 'secret')
        const link = join(realpathSync(backupDir), 'ela-link.tar.gz')
        symlinkSync(target, link)
        const { server } = backing({}, async () => { throw new Error('must not be called') })
        expect((await send_(server, { app_id: 'ela', path: link, upload_url: url })).status).toBe(500)
      })

      test('a URL that is not http(s) is refused', async () => {
        const path = kept('ela-2026-11-03T00-00-00-000Z.tar.gz')
        const { server } = backing({}, async () => { throw new Error('must not be called') })
        const { status, body } = await send_(server, { app_id: 'ela', path, upload_url: 'ftp://x/y' })
        expect(status).toBe(500)
        expect(body.error).toContain('not http(s)')
      })

      test('a PUT the far side refuses is an error in its words, not a success', async () => {
        const path = kept('ela-2026-11-03T00-00-00-000Z.tar.gz')
        const { server } = backing({}, async () => new Response('link has expired', { status: 403 }))
        const { status, body } = await send_(server, { app_id: 'ela', path, upload_url: url })
        expect(status).toBe(500)
        expect(body.error).toContain('403 link has expired')
      })
    })

    // Neither Basecamp nor the person had a way to delete an archive here, so
    // one whose App went with a reinstalled hub stayed until someone ssh'd in.
    describe('/backup/remove and /backups — an archive deleted, every archive listed', () => {
      const call = async (server, route, body = {}) => {
        const res = await send(server, 'POST', route, body)
        return { status: res.status, body: await res.json() }
      }
      const kept = (name) => {
        mkdirSync(backupDir, { recursive: true })
        const path = join(realpathSync(backupDir), name)
        writeFileSync(path, 'archive-bytes')
        return path
      }

      test('deletes the archive and answers what it removed', async () => {
        const path = kept('ela-2026-11-06T06-27-50-248Z.tar.gz')
        const { server } = backing()
        const { status, body } = await call(server, '/backup/remove', { app_id: 'ela', path })
        expect(status).toBe(200)
        expect(body).toEqual({ path, removed: true, bytes: 13 })
        expect(existsSync(path)).toBe(false)
      })

      test('a bare file name is taken under the backup directory', async () => {
        const path = kept('ela-2026-11-06T08-46-08-560Z.tar.gz')
        const { server } = backing()
        const { body } = await call(server, '/backup/remove', { app_id: 'ela', path: 'ela-2026-11-06T08-46-08-560Z.tar.gz' })
        expect(body).toEqual({ path, removed: true, bytes: 13 })
        expect((await call(server, '/backup/remove', { app_id: 'ela', path: '..' })).status).toBe(500)
      })

      test('an archive already gone answers removed: false, so its row can still go', async () => {
        const path = join(realpathSync(backupDir), 'ela-2026-01-01T00-00-00-000Z.tar.gz')
        const { server } = backing()
        const { status, body } = await call(server, '/backup/remove', { app_id: 'ela', path })
        expect(status).toBe(200)
        expect(body).toEqual({ path, removed: false, bytes: 0 })
      })

      test('a path outside the directory, another app\'s archive, or a non-archive is refused and nothing goes', async () => {
        const outside = join(mkdtempSync(join(tmpdir(), 'outpost-outside-')), 'ela-2026-11-06T06-27-50-248Z.tar.gz')
        writeFileSync(outside, 'x')
        const rival = kept('ela-x-2026-11-06T06-27-50-248Z.tar.gz')
        const plain = kept('ela-notes.tar.gz')
        const { server } = backing()
        for (const path of [outside, rival, plain, '/etc/passwd', join(backupDir, '..', 'ela-2026-11-06T06-27-50-248Z.tar.gz')]) {
          const { status, body } = await call(server, '/backup/remove', { app_id: 'ela', path })
          expect(status).toBe(500)
          expect(body.error).toContain('is not a backup of ela on this machine')
        }
        for (const path of [outside, rival, plain]) expect(existsSync(path)).toBe(true)
      })

      test('a symlink out of the directory is followed and refused; its target stays', async () => {
        const target = join(mkdtempSync(join(tmpdir(), 'outpost-outside-')), 'secret')
        writeFileSync(target, 'secret')
        const link = join(realpathSync(backupDir), 'ela-2026-11-06T08-46-08-560Z.tar.gz')
        symlinkSync(target, link)
        const { server } = backing()
        expect((await call(server, '/backup/remove', { app_id: 'ela', path: link })).status).toBe(500)
        expect(existsSync(target)).toBe(true)
        rmSync(link)
      })

      test('/backups lists every archive whichever app it names, and nothing that is not one', async () => {
        rmSync(backupDir, { recursive: true, force: true })
        const a = kept('23da988f-56f1-4dd8-a417-a7b326efa321-2026-11-06T06-27-50-248Z.tar.gz')
        kept('ela-2026-11-06T08-46-08-560Z.tar.gz.partial')
        kept('image-ela-abc123.tar.gz')
        const { server } = backing()
        const { status, body } = await call(server, '/backups')
        expect(status).toBe(200)
        expect(body.archives).toEqual([{
          app_id: '23da988f-56f1-4dd8-a417-a7b326efa321', name: a.split('/').pop(), path: a, bytes: 13, at: '2026-11-06T06:27:50.248Z',
        }])
      })
    })

    // The script itself, run by the host's sh over temp directories, with a
    // `tar` ahead of the real one on PATH that writes to the database's -wal
    // while it runs -- the write landing mid-tar (FJS-3178).
    describe('the capture script, with a writer landing mid-tar (FJS-3178)', () => {
      const capture = ({ writes }) => {
        const root = mkdtempSync(join(tmpdir(), 'outpost-capture-'))
        const data = join(root, 'data'), out = join(root, 'out'), bin = join(root, 'bin')
        for (const d of [data, out, bin]) mkdirSync(d)
        writeFileSync(join(data, 'app.db'), 'db')
        writeFileSync(join(data, 'app.db-wal'), 'wal-0')
        const realTar = Bun.which('tar')
        writeFileSync(join(bin, 'tar'), `#!/bin/sh
n=$(cat "${root}/count" 2>/dev/null || echo 0)
echo $((n + 1)) > "${root}/count"
if [ "$n" -lt ${writes} ]; then sleep 0.01; echo "wal-$((n + 1))" > "${data}/app.db-wal"; fi
exec "${realTar}" "$@"
`, { mode: 0o755 })
        const script = BACKUP_SCRIPT.replace(/\/(data|out)\b/g, (_, d) => d === 'data' ? data : out)
        const done = Bun.spawnSync(['sh', '-c', script], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FRONTIER_NAME: 'a.tar.gz' },
        })
        return { done, out, data }
      }
      const walIn = (out) => {
        const x = mkdtempSync(join(tmpdir(), 'outpost-unpack-'))
        Bun.spawnSync(['tar', '-xzf', join(out, 'a.tar.gz'), '-C', x])
        return Bun.file(join(x, 'app.db-wal')).text()
      }

      test('a write during the tar is retried until the archive holds the file as it now stands', async () => {
        const { done, out, data } = capture({ writes: 1 })
        expect(done.exitCode).toBe(0)
        expect(await walIn(out)).toBe(await Bun.file(join(data, 'app.db-wal')).text())
        // The last line's third word is the digest of the archive as written.
        const digest = done.stdout.toString().trim().split('\n').at(-1).split(' ')[2]
        expect(digest).toBe(createHash('sha256').update(readFileSync(join(out, 'a.tar.gz'))).digest('hex'))
      })

      test('a volume that never holds still is refused, and no archive is left that reads as finished', () => {
        const { done, out } = capture({ writes: 99 })
        expect(done.exitCode).toBe(4)
        expect(done.stderr.toString()).toContain('kept changing')
        expect(existsSync(join(out, 'a.tar.gz'))).toBe(false)
        expect(existsSync(join(out, 'a.tar.gz.partial'))).toBe(false)
      })
    })
  })
})

describe('an archive of every volume (FJS-D2529)', () => {
  // The two scripts run on this host's sh and tar, each path the container
  // would mount swapped for a directory here.
  const layout = () => {
    const root = mkdtempSync(join(tmpdir(), 'outpost-volumes-'))
    const dirs = { data: join(root, 'data'), volumes: join(root, 'volumes'), out: join(root, 'out') }
    for (const d of Object.values(dirs)) mkdirSync(d)
    return { root, ...dirs }
  }
  const takeBackup = ({ root }, env = {}) => {
    const script = BACKUP_SCRIPT.replace(/\/(data|out|volumes)\b/g, (_, d) => join(root, d))
    return Bun.spawnSync(['sh', '-c', script], { env: { ...process.env, FRONTIER_NAME: 'a.tar.gz', ...env } })
  }
  const twoVolumes = { FRONTIER_VOLUMES: 'uploads', FRONTIER_VOLUMES_JSON: '["uploads"]' }
  const runRestore = (archive, { data, volumes }, env = {}) =>
    Bun.spawnSync(['sh', '-c', RESTORE_SCRIPT.replace(/\/restore\b/g, archive)], {
      env: { ...process.env, FRONTIER_DATA: data, FRONTIER_VOLUME_ROOT: volumes, FRONTIER_OVERWRITE: '0', ...env },
    })
  const listing = (archive) => Bun.spawnSync(['tar', '-tzf', archive]).stdout.toString().trim().split('\n')
  const seed = ({ data, volumes }) => {
    writeFileSync(join(data, 'app.db'), 'db')
    mkdirSync(join(volumes, 'uploads', 'a'), { recursive: true })
    writeFileSync(join(volumes, 'uploads', 'a', 'photo.jpg'), 'jpg')
  }

  test('a two-volume archive is the data root, then volumes/<name>/ behind a volumes.json listed first', () => {
    const at = layout(); seed(at)
    const done = takeBackup(at, twoVolumes)
    expect(done.exitCode).toBe(0)
    const names = listing(join(at.out, 'a.tar.gz'))
    expect(names[0]).toBe('volumes.json')
    expect(names).toEqual(expect.arrayContaining(['volumes/uploads/a/photo.jpg', './app.db']))
    // The file count covers every volume.
    expect(done.stdout.toString().trim().split(' ')[1]).toBe('2')
  })

  test('a one-volume archive is the tar every earlier backup wrote, byte for byte', () => {
    const at = layout(); seed(at)
    expect(takeBackup(at).exitCode).toBe(0)
    const old = join(at.root, 'old.tar.gz')
    Bun.spawnSync(['sh', '-c', `tar -czf "${old}" -C "${at.data}" .`])
    const unzip = (f) => Bun.spawnSync(['gzip', '-dc', f]).stdout
    expect(Buffer.from(unzip(join(at.out, 'a.tar.gz'))).equals(Buffer.from(unzip(old)))).toBe(true)
    expect(listing(join(at.out, 'a.tar.gz')).some(n => n.includes('volumes'))).toBe(false)
  })

  test('a data volume already holding a top-level volumes is refused by name, and no archive is left', () => {
    const at = layout(); seed(at)
    mkdirSync(join(at.data, 'volumes'))
    const done = takeBackup(at, twoVolumes)
    expect(done.exitCode).toBe(5)
    expect(done.stderr.toString()).toContain('top-level volumes')
    expect(existsSync(join(at.out, 'a.tar.gz'))).toBe(false)
  })

  test('a two-volume archive restores each volume to its own directory, and no marker is left in data', () => {
    const at = layout(); seed(at)
    expect(takeBackup(at, twoVolumes).exitCode).toBe(0)
    const to = layout()
    const done = runRestore(join(at.out, 'a.tar.gz'), to, { FRONTIER_VOLUMES: 'uploads' })
    expect(done.exitCode).toBe(0)
    expect(readFileSync(join(to.data, 'app.db'), 'utf8')).toBe('db')
    expect(readFileSync(join(to.volumes, 'uploads', 'a', 'photo.jpg'), 'utf8')).toBe('jpg')
    expect(existsSync(join(to.data, 'volumes'))).toBe(false)
    expect(existsSync(join(to.data, 'volumes.json'))).toBe(false)
    expect(done.stdout.toString().trim().split(' ')[0]).toBe('2')
  })

  test('over a volume with files, overwrite empties it first; without, nothing is touched', () => {
    const at = layout(); seed(at)
    expect(takeBackup(at, twoVolumes).exitCode).toBe(0)
    const to = layout()
    mkdirSync(join(to.volumes, 'uploads'))
    writeFileSync(join(to.volumes, 'uploads', 'stale.jpg'), 'old')
    expect(runRestore(join(at.out, 'a.tar.gz'), to, { FRONTIER_VOLUMES: 'uploads' }).exitCode).toBe(3)
    expect(existsSync(join(to.volumes, 'uploads', 'stale.jpg'))).toBe(true)
    expect(runRestore(join(at.out, 'a.tar.gz'), to, { FRONTIER_VOLUMES: 'uploads', FRONTIER_OVERWRITE: '1' }).exitCode).toBe(0)
    expect(existsSync(join(to.volumes, 'uploads', 'stale.jpg'))).toBe(false)
    expect(existsSync(join(to.volumes, 'uploads', 'a', 'photo.jpg'))).toBe(true)
  })

  test('a marker and an app that disagree are refused by name before anything is emptied', () => {
    const at = layout(); seed(at)
    expect(takeBackup(at, twoVolumes).exitCode).toBe(0)
    const marked = join(at.out, 'a.tar.gz')
    for (const [want, says] of [['', "volume 'uploads', which this app does not have"], ['uploads media', "no volume 'media'"]]) {
      const to = layout()
      writeFileSync(join(to.data, 'keep.db'), 'live')
      const done = runRestore(marked, to, { FRONTIER_VOLUMES: want, FRONTIER_OVERWRITE: '1' })
      expect({ want, exit: done.exitCode }).toEqual({ want, exit: 5 })
      expect(done.stderr.toString()).toContain(says)
      expect(readFileSync(join(to.data, 'keep.db'), 'utf8')).toBe('live')
    }
    // An app with an extra volume refuses an archive that carries none.
    const plain = layout(); seed(plain)
    expect(takeBackup(plain).exitCode).toBe(0)
    const done = runRestore(join(plain.out, 'a.tar.gz'), layout(), { FRONTIER_VOLUMES: 'uploads' })
    expect(done.exitCode).toBe(5)
    expect(done.stderr.toString()).toContain("no volume 'uploads'")
  })

  test('with no marker, a volumes/ directory in the archive is the app\'s own data and stays there', () => {
    const at = layout()
    writeFileSync(join(at.data, 'app.db'), 'db')
    mkdirSync(join(at.data, 'volumes', 'uploads'), { recursive: true })
    writeFileSync(join(at.data, 'volumes', 'uploads', 'x'), 'mine')
    expect(takeBackup(at).exitCode).toBe(0)
    const to = layout()
    expect(runRestore(join(at.out, 'a.tar.gz'), to).exitCode).toBe(0)
    expect(readFileSync(join(to.data, 'volumes', 'uploads', 'x'), 'utf8')).toBe('mine')
    expect(existsSync(join(to.volumes, 'uploads'))).toBe(false)
  })

  test('the wire names are held to volume names, and data is not one', () => {
    expect(volumeNames(undefined)).toEqual([])
    expect(volumeNames([{ name: 'uploads', path: '/srv' }])).toEqual(['uploads'])
    for (const bad of [[{ name: 'data' }], [{ name: '../x' }], [{ name: 'a' }, { name: 'a' }], 'uploads'])
      expect(() => volumeNames(bad)).toThrow()
  })
})

describe('the ingress — Caddy, through its admin API', () => {

  /** Caddy's admin API as a real one answered it (`verify-docker.mjs` drives
   *  the real one): a path that does not exist yet is a 400, an `@id` it has
   *  not seen is a 404, and PUT creates the levels above it. Every GET answers
   *  an `Etag` and every write is refused 412 when its `If-Match` is not the
   *  etag of the config as it stands (a counter here, a hash there; Caddy's is
   *  per path, so this one refuses a superset). `interleave(fn, times)` runs
   *  `fn(config)` as another writer's write just before each of the next
   *  `times` guarded writes is judged. */
  const serverWith = (caddy, fake = fakeRunner({ 'docker run': { stdout: 'container-1\n' } })) => ({
    fake,
    server: createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
      ingress: createIngress({ fetch: caddy.fetch }),
      log: { warn() {}, error() {} },
    }),
  })
  const deploy = (server, extra = {}) => send(server, 'POST', '/deploy', { ...SLUGS,
    deployment_id: 'dep-1', app_id: 'app-1', image: 'acme-web', digest: DIGEST,
    config: { port: 7300, containerPort: 80 }, ...extra,
  })
  const runArgv = (fake) => fake.calls.find(c => c[1] === 'run' && c.includes('-d'))?.join(' ') ?? ''

  test('a deploy with hostnames routes them, and binds its port to loopback', async () => {
    const caddy = fakeCaddy()
    const { server, fake } = serverWith(caddy)
    const res  = await deploy(server, { hosts: ['Shop.Example.com', 'shop.example.com', 'www.example.com'] })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.hosts).toEqual(['shop.example.com', 'www.example.com'])

    // The raw port on every interface is the app over plain HTTP, around the
    // certificate (FJS-D565).
    expect(runArgv(fake)).toContain('-p 127.0.0.1:7300:80')
    const server_ = caddy.config.apps.http.servers.ingress
    expect(server_.listen).toEqual([':443'])
    expect(server_.routes).toEqual([{
      '@id': 'fjs-app-1',
      match: [{ host: ['shop.example.com', 'www.example.com'] }],
      handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '127.0.0.1:7300' }], stream_close_delay: STREAM_CLOSE_DELAY }],
      terminal: true,
    }])
  })

  describe('one door per app on a box (FJS-D1967)', () => {
    const sshRoute = (host) => ({ apps: { http: { servers: { ingress: { listen: [':443'], routes: [
      { '@id': 'fli-shop', match: [{ host: [host] }], handle: [{ handler: 'subroute', routes: [] }] }] } } } } })

    test('a hostname fli deploy routed refuses the release before anything is built or started', async () => {
      const caddy = fakeCaddy(sshRoute('shop.example.com'))
      const { server, fake } = serverWith(caddy)
      const res = await deploy(server, { hosts: ['Shop.Example.com'], source: { kind: 'git', repo: 'git@example.test:shop.git' }, digest: null })
      const said = (await res.json()).error
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect(said).toContain('shop.example.com is served on this box by `fli deploy` over SSH (fli-shop)')
      expect(said).toContain('fli deploy:move --to=basecamp')
      expect(fake.calls).toEqual([])
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fli-shop'])
    })

    test('a path or a redirect on that hostname is refused the same way', async () => {
      const path = await deploy(serverWith(fakeCaddy(sshRoute('shop.example.com'))).server,
        { paths: [{ host: 'shop.example.com', prefix: '/api' }] })
      expect((await path.json()).error).toContain('fli deploy:move --to=basecamp')
      const redirect = await deploy(serverWith(fakeCaddy(sshRoute('shop.example.com'))).server,
        { redirects: [{ host: 'shop.example.com', to: 'https://www.example.com' }] })
      expect((await redirect.json()).error).toContain('fli deploy:move --to=basecamp')
    })

    test('fli deploy holding another hostname is no business of this release', async () => {
      const res = await deploy(serverWith(fakeCaddy(sshRoute('blog.example.com'))).server, { hosts: ['shop.example.com'] })
      expect(res.status).toBe(200)
    })

    test('heldBy reads the door off the route id, and a hand-written route belongs to neither', () => {
      const config = { apps: { http: { servers: { ingress: { routes: [
        { '@id': 'fjs-app-1', match: [{ host: ['a.example.com'] }] },
        { '@id': 'fli-shop-api', match: [{ host: ['API.example.com'], path: ['/api/*'] }] },
        { match: [{ host: ['b.example.com'] }] },
      ] } } } } }
      expect(heldBy(config, 'basecamp', ['a.example.com', 'b.example.com'])).toEqual([{ id: 'fjs-app-1', hosts: ['a.example.com'] }])
      expect(heldBy(config, 'ssh', ['api.example.com'])).toEqual([{ id: 'fli-shop-api', hosts: ['api.example.com'] }])
      expect(heldBy(config, 'ssh', [])).toEqual([])
      expect([doorOf('fjs-x'), doorOf('fli-x'), doorOf(undefined), doorOf('caddy-x')]).toEqual(['basecamp', 'ssh', null, null])
    })
  })

  test('an app behind Caddy is told the one hop, and an app with no hostname is not (FJS-1841)', async () => {
    // Untold, the app keys every caller on Caddy's address, so one caller's
    // failed logins lock out the site; told with no proxy in front, a caller
    // picks their own key with X-Forwarded-For.
    const fronted = serverWith(fakeCaddy())
    await deploy(fronted.server, { hosts: ['shop.example.com'] })
    expect(runArgv(fronted.fake)).toContain('-e FRONTIER_TRUST_PROXY=1')

    const bare = serverWith(fakeCaddy())
    await deploy(bare.server)
    expect(runArgv(bare.fake)).toContain('-p 7300:80')
    expect(runArgv(bare.fake)).not.toContain('FRONTIER_TRUST_PROXY')
  })

  test('the container carries its one stop grace, for docker and for Junction alike (FJS-D1841)', async () => {
    // A grace docker and the app disagree on is a SIGKILL inside a budget the
    // app thought it had, and every `docker stop` waits the container's own.
    const stated = serverWith(fakeCaddy())
    await deploy(stated.server, { config: { port: 7300, containerPort: 80, stopGrace: 25 } })
    expect(runArgv(stated.fake)).toContain('--stop-timeout 25 -e FRONTIER_STOP_GRACE=25')

    const bare = serverWith(fakeCaddy())
    await deploy(bare.server)
    expect(runArgv(bare.fake)).toContain('--stop-timeout 50 -e FRONTIER_STOP_GRACE=50')
  })

  test('a health budget outside 5 to 600 s is refused before anything runs (FJS-4015)', async () => {
    const asked = serverWith(fakeCaddy())
    const res = await deploy(asked.server, { config: { port: 7300, containerPort: 80, healthTimeout: 900 } })
    expect(await res.text()).toMatch(/healthTimeout must be a whole number of seconds, 5 to 600/)
    expect(asked.fake.calls.some(c => c[0] === 'docker' && c[1] === 'run')).toBe(false)
  })

  // FJS-2772: a published port is forwarded, so only the forward chain's
  // exposed set lets one through, and that set is rebuilt from these labels.
  test('a declared raw port is labeled and refilled into the firewall set; an undeclared one is not', async () => {
    const declared = serverWith(fakeCaddy(), fakeRunner({
      'docker run': { stdout: 'container-1\n' },
      'docker ps -a': { stdout: 'fjs-app-1 7300\nfjs-app-1_replaced 7299\nfjs-app-2 9000\n' },
    }))
    await deploy(declared.server, { exposes_port: true })
    expect(runArgv(declared.fake)).toContain('--label fjs.exposed-port=7300')
    expect(declared.fake.calls.find(c => c[0] === 'nft')).toEqual(['nft', 'flush set inet basecamp exposed ; add element inet basecamp exposed { 7300, 9000 }'])

    const bare = serverWith(fakeCaddy())
    await deploy(bare.server)
    expect(runArgv(bare.fake)).not.toContain('fjs.exposed-port')
    expect(bare.fake.calls.find(c => c[0] === 'nft')).toEqual(['nft', 'flush set inet basecamp exposed'])

    // Behind Caddy the port is on loopback and never forwarded from outside.
    const fronted = serverWith(fakeCaddy())
    await deploy(fronted.server, { hosts: ['shop.example.com'], exposes_port: true })
    expect(runArgv(fronted.fake)).not.toContain('fjs.exposed-port')
  })

  test('a machine with no basecamp firewall is reported unsynced, and a stop refills the set', async () => {
    const fake = fakeRunner({ 'nft': { exitCode: 1, stderr: 'Error: No such file or directory\nflush set inet basecamp exposed\n' } })
    expect(await createDocker({ appsDir: APPS, health: FAST, run: fake.run }).syncExposed())
      .toEqual({ synced: false, exposed: [], reason: 'no basecamp firewall on this machine' })

    const refused = fakeRunner({ 'nft': { exitCode: 1, stderr: 'Operation not permitted (you must be root)\n' } })
    await expect(createDocker({ appsDir: APPS, health: FAST, run: refused.run }).syncExposed()).rejects.toThrow('you must be root')

    const { server, fake: stopped } = serverWith(fakeCaddy())
    await send(server, 'POST', '/stop', { app_id: 'app-1' })
    expect(stopped.calls.some(c => c[0] === 'nft')).toBe(true)
  })

  test('a routed app gets its own access log, and a stop takes it away (FJS-1928)', async () => {
    // Without a logger on the route, Caddy writes no access line for it:
    // traffic-analysis reads one file per route (FJS-D763).
    const caddy = fakeCaddy({ logging: { logs: { default: { exclude: ['http.log.access.fli-other'] } } } })
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['Shop.Example.com', 'www.example.com'] })
    const ingress = caddy.config.apps.http.servers.ingress
    expect(ingress.logs.skip_unmapped_hosts).toBe(true)
    expect(ingress.logs.logger_names).toEqual({ 'shop.example.com': ['fjs-app-1'], 'www.example.com': ['fjs-app-1'] })
    const logs = caddy.config.logging.logs
    expect(logs['fjs-app-1']).toEqual({
      writer:  { output: 'file', filename: '/var/log/caddy/fjs-app-1.access.log' },
      encoder: { format: 'json' },
      include: ['http.log.access.fjs-app-1'],
    })
    expect(logs.default.exclude).toEqual(['http.log.access.fli-other', 'http.log.access.fjs-app-1'])

    // A redeploy to other hostnames moves the logger with them, and writes the exclusion once.
    await deploy(server, { hosts: ['store.example.com'], removing: ['shop.example.com', 'www.example.com'] })
    expect(caddy.config.apps.http.servers.ingress.logs.logger_names).toEqual({ 'store.example.com': ['fjs-app-1'] })
    expect(caddy.config.logging.logs.default.exclude).toEqual(['http.log.access.fli-other', 'http.log.access.fjs-app-1'])

    await send(server, 'POST', '/stop', { app_id: 'app-1' })
    expect(caddy.config.apps.http.servers.ingress.logs.logger_names).toEqual({})
    expect(caddy.config.logging.logs['fjs-app-1']).toBeUndefined()
    expect(caddy.config.logging.logs.default.exclude).toEqual(['http.log.access.fli-other'])
  })

  test('a redeploy replaces the route rather than adding a second', async () => {
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    await deploy(server, { hosts: ['store.example.com'], removing: ['shop.example.com'], config: { port: 7301, containerPort: 80 } })
    const routes = caddy.config.apps.http.servers.ingress.routes
    expect(routes).toHaveLength(1)
    expect(routes[0].match[0].host).toEqual(['store.example.com'])
    expect(routes[0].handle[0].upstreams[0].dial).toBe('127.0.0.1:7301')
  })

  test('a redeploy refused for its config leaves the live route dialing the live port', async () => {
    // Refused after the route moved, the old container keeps running on 7300
    // behind a route that dials 7301, where nothing listens (FJS-1682).
    const caddy = fakeCaddy()
    const { server, fake } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    fake.calls.length = 0
    const res = await deploy(server, { hosts: ['shop.example.com'], config: { port: 7301, containerPort: 80, cpuLimit: '500m' } })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('cpuLimit')
    expect(caddy.config.apps.http.servers.ingress.routes[0].handle[0].upstreams[0].dial).toBe('127.0.0.1:7300')
    expect(fake.calls).toEqual([])
  })

  test('a release put back after a failed start leaves the route dialing the restored port (FJS-1765)', async () => {
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })

    // The old container published 7300 on loopback; the new one asks for 7301
    // and docker refuses it.
    const fake = fakeRunner({
      'docker run':     { exitCode: 125, stderr: 'port is already allocated\n' },
      'docker inspect': { stdout: '{"80/tcp":[{"HostIp":"127.0.0.1","HostPort":"7300"}]}\n' },
    })
    const failing = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, run: fake.run, health: { attempts: 1, intervalMs: 0, settleMs: 0 } }), inspector: createInspector({ run: fake.run }),
      ingress: createIngress({ fetch: caddy.fetch }),
      log: { warn() {}, error() {} },
    })
    const res = await deploy(failing, { hosts: ['shop.example.com'], config: { port: 7301, containerPort: 80 } })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('the previous container is serving again')
    expect(caddy.config.apps.http.servers.ingress.routes[0].handle[0].upstreams[0].dial).toBe('127.0.0.1:7300')
  })

  test('the ingress listens where the machine set https_port, not where outpost guesses', async () => {
    const caddy = fakeCaddy({ apps: { http: { https_port: 7185 } } })
    await deploy(serverWith(caddy).server, { hosts: ['shop.example.com'] })
    expect(caddy.config.apps.http.servers.ingress.listen).toEqual([':7185'])
  })

  // The route a stop-first writes first dials the live container, which a
  // read of the daemon finds; nothing is started, stopped or renamed.
  // The classifier's throwaway container and volume change nothing that serves.
  const changed = (fake) => {
    const made = fake.calls.findIndex(c => c[1] === 'create')
    return fake.calls.filter((c, i) => !['ps', 'inspect', 'image', 'create', 'volume'].includes(c[1])
      && !c.join(' ').includes('litestone release') && !(made >= 0 && i === made + 1 && c[1] === 'rm'))
  }

  test('a hostname another app holds is refused, and nothing is started', async () => {
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })

    const { server: other, fake } = serverWith(caddy)
    const res = await deploy(other, { app_id: 'app-2', hosts: ['shop.example.com'] })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('shop.example.com is already routed to fjs-app-1')
    expect(changed(fake)).toEqual([])
  })

  test('a hostname Caddy cannot route is refused before anything runs', async () => {
    for (const hosts of [['*.example.com'], ['shop example.com'], ['localhost'], 'shop.example.com']) {
      const caddy = fakeCaddy()
      const { server, fake } = serverWith(caddy)
      const res = await deploy(server, { hosts })
      expect(res.status).toBe(500)
      expect(fake.calls).toEqual([])
      expect(caddy.asked).toEqual([])
    }
  })

  const fliRoute = { '@id': 'fli-other', match: [{ host: ['other.example.com'] }], handle: [{ handler: 'static_response', status_code: 200 }], terminal: true }
  const addFli   = (config) => { config.apps.http.servers.ingress.routes.push(structuredClone(fliRoute)) }

  test('a write landing between Outpost\'s read and its write is merged, not reverted (FJS-4017)', async () => {
    // Order PATCH and the access-log write each carried the whole of a read:
    // a `fli deploy` route written in between was gone after them.
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'], paths: [{ host: 'shop.example.com', prefix: '/api' }] })
    caddy.interleave(addFli)
    await deploy(server, { hosts: ['shop.example.com'], paths: [{ host: 'shop.example.com', prefix: '/v2' }], removing: ['shop.example.com/api'] })
    const ids = caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])
    expect(ids).toContain('fli-other')
    expect(ids.indexOf('fjs-app-1-path-0')).toBeLessThan(ids.indexOf('fjs-app-1'))
    expect(caddy.asked.filter(a => a.endsWith(' 412'))).toHaveLength(1)
  })

  test('a reload that lost a race reads again and loads what the other writer added (FJS-4017)', async () => {
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    caddy.interleave(addFli)
    expect((await send(server, 'POST', '/ingress/reload', {})).status).toBe(200)
    expect(caddy.loads).toHaveLength(1)
    expect(caddy.loads[0].body.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-app-1', 'fli-other'])
  })

  test('a config that keeps changing is refused after ten reads, never written unguarded (FJS-4017, FJS-4030)', async () => {
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    let n = 0
    caddy.interleave((config) => { config.apps.http.servers.ingress.routes.push({ ...fliRoute, '@id': `fli-${n++}` }) }, 99)
    const res = await send(server, 'POST', '/ingress/reload', {})
    expect(res.status).toBe(500)
    expect(await res.text()).toContain('kept changing')
    expect(caddy.loads).toHaveLength(0)
  })

  test('a reload loads the config Caddy holds, forced, so a certificate in backoff is asked for now', async () => {
    // Caddy logs "config is unchanged" and does nothing for an identical load
    // without the header -- proved on a real box under FJS-D1715.
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    const held = structuredClone(caddy.config)

    const res = await send(server, 'POST', '/ingress/reload', {})
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ reloaded: true })
    expect(caddy.loads).toEqual([{ body: held, revalidate: true }])
  })

  test('hostnames with no published port are refused', async () => {
    const { server } = serverWith(fakeCaddy())
    const res = await deploy(server, { hosts: ['shop.example.com'], config: {} })
    expect((await res.json()).error).toContain('config.port')
  })

  test('with no Caddy on the machine, an app with hostnames fails and one without deploys as before', async () => {
    const fake   = fakeRunner({ 'docker run': { stdout: 'container-1\n' } })
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
      log: { warn() {}, error() {} },
    })
    const refused = await deploy(server, { hosts: ['shop.example.com'] })
    expect(refused.status).toBe(500)
    expect((await refused.json()).error).toContain("caddy's admin API at http://127.0.0.1:1 did not answer")
    expect(changed(fake)).toEqual([])

    const plain = await deploy(server)
    expect(plain.status).toBe(200)
    expect(runArgv(fake)).toContain('-p 7300:80')
  })

  test('dropping the last hostname drops the route and opens the port again', async () => {
    const caddy = fakeCaddy()
    const { server, fake } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    fake.calls.length = 0
    await deploy(server, { hosts: [], removing: ['shop.example.com'] })
    expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
    expect(runArgv(fake)).toContain('-p 7300:80')
  })

  test('a stop takes the route with the container', async () => {
    const caddy = fakeCaddy()
    const { server } = serverWith(caddy)
    await deploy(server, { hosts: ['shop.example.com'] })
    const stopped = await (await send(server, 'POST', '/stop', { app_id: 'app-1' })).json()
    expect(stopped).toMatchObject({ stopped: true, unrouted: true })
    expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
    // A second stop has nothing to remove, and says so rather than failing.
    expect(await (await send(server, 'POST', '/stop', { app_id: 'app-1' })).json()).toMatchObject({ unrouted: false })
  })

  // A hub restored from an older copy cannot name a host added since, so a push
  // may take off only what it names (FJS-D2045).
  describe('a push drops only what it names (FJS-D2045)', () => {
    const base = { appId: 'app-1', port: 7300 }
    const setup = () => { const caddy = fakeCaddy(); return { caddy, ingress: createIngress({ fetch: caddy.fetch }) } }
    const said = (p) => p.then(() => null, e => e.message)
    const live = (caddy) => caddy.config.apps.http.servers.ingress.routes

    test('a list leaving out a live host is refused by name with the way out, and Caddy is unchanged', async () => {
      const { caddy, ingress } = setup()
      await ingress.route({ ...base, hosts: ['old.example.com', 'added.example.com'] })
      const before = structuredClone(caddy.config)
      const message = await said(ingress.route({ ...base, hosts: ['old.example.com'] }))
      expect(message).toContain('app-1')
      expect(message).toContain('added.example.com')
      expect(message).not.toContain('old.example.com')
      expect(message).toContain('a hub restored from an older copy')
      expect(message).toContain('a host as a Domain and a host/prefix as a path route')
      expect(caddy.config).toEqual(before)
    })

    test('the same list naming the host in removing drops it, and an unusable removing counts for nothing', async () => {
      const { caddy, ingress } = setup()
      await ingress.route({ ...base, hosts: ['old.example.com', 'added.example.com'] })
      await ingress.route({ ...base, hosts: ['old.example.com'], removing: ['ADDED.example.com'] })
      expect(live(caddy)[0].match[0].host).toEqual(['old.example.com'])

      const { server } = serverWith(caddy)
      const res = await send(server, 'POST', '/route', { app_id: 'app-1', hosts: [], static: true, removing: 'old.example.com' })
      expect((await res.json()).error).toContain('old.example.com')
      expect(live(caddy)).toHaveLength(1)
    })

    test('a host turning into a redirect is no drop', async () => {
      const { caddy, ingress } = setup()
      await ingress.route({ ...base, hosts: ['www.example.com', 'shop.example.com'] })
      await ingress.route({ ...base, hosts: ['shop.example.com'], redirects: [{ host: 'www.example.com', to: 'https://shop.example.com' }] })
      expect(live(caddy).map(r => r['@id']).sort()).toEqual(['fjs-app-1', 'fjs-app-1-redirects'])
    })

    test('a dropped redirect and a dropped path route are refused, and allowed once named', async () => {
      const { caddy, ingress } = setup()
      const redirects = [{ host: 'go.example.com', to: 'https://shop.example.com' }]
      const paths     = [{ host: 'shop.example.com', prefix: '/api' }]
      await ingress.route({ ...base, hosts: ['own.example.com'], redirects, paths })
      expect(await said(ingress.route({ ...base, hosts: ['own.example.com'], paths }))).toContain('go.example.com')
      expect(await said(ingress.route({ ...base, hosts: ['own.example.com'], redirects }))).toContain('shop.example.com/api')
      await ingress.route({ ...base, hosts: ['own.example.com'], removing: ['go.example.com', 'shop.example.com/api'] })
      expect(live(caddy).map(r => r['@id'])).toEqual(['fjs-app-1'])
    })

    test('a host whose first label is the app id leaves without being named', async () => {
      const { caddy, ingress } = setup()
      await ingress.route({ ...base, hosts: ['app-1.ingress.example.com', 'shop.example.com'] })
      await ingress.route({ ...base, hosts: ['shop.example.com'] })
      expect(live(caddy)[0].match[0].host).toEqual(['shop.example.com'])
    })

    test('another app\'s routes and a fli- route never count', async () => {
      const { caddy, ingress } = setup()
      await ingress.route({ appId: 'app-2', port: 7301, hosts: ['two.example.com'], paths: [{ host: 'shared.example.com', prefix: '/api' }] })
      await ingress.route({ ...base, hosts: ['one.example.com'] })
      live(caddy).push({ '@id': 'fli-shop', match: [{ host: ['fli.example.com'] }], handle: [] })
      await ingress.route({ ...base, hosts: ['one.example.com'] })
      expect(live(caddy).map(r => r['@id'])).toEqual(expect.arrayContaining(['fjs-app-2', 'fjs-app-2-path-0', 'fli-shop']))
    })

    test('withdraw refuses and allows as route does, and /stop needs no list', async () => {
      const { caddy, ingress } = setup()
      await ingress.route({ ...base, hosts: ['shop.example.com'] })
      expect(await said(ingress.withdraw({ appId: 'app-1' }))).toContain('shop.example.com')
      expect(live(caddy)).toHaveLength(1)
      expect(await ingress.withdraw({ appId: 'app-1', removing: ['shop.example.com'] })).toEqual({ removed: true })
      expect(live(caddy)).toEqual([])

      await ingress.route({ ...base, hosts: ['shop.example.com'] })
      const { server } = serverWith(caddy)
      expect(await (await send(server, 'POST', '/stop', { app_id: 'app-1' })).json()).toMatchObject({ unrouted: true })
      expect(live(caddy)).toEqual([])
    })

    test('a release that would drop a name is refused before the build', async () => {
      const caddy = fakeCaddy()
      const { server, fake } = serverWith(caddy)
      await deploy(server, { hosts: ['old.example.com', 'added.example.com'] })
      fake.calls.length = 0
      const res = await deploy(server, { hosts: ['old.example.com'], digest: null, source: { kind: 'git', repo: 'https://example.test/x.git' } })
      expect(res.status).toBeGreaterThanOrEqual(400)
      expect((await res.json()).error).toContain('added.example.com')
      expect(fake.calls.some(c => c[0] === 'git' || (c[0] === 'docker' && c[1] === 'build'))).toBe(false)
      expect(caddy.config.apps.http.servers.ingress.routes[0].match[0].host).toEqual(['old.example.com', 'added.example.com'])
    })
  })

  describe('a start-first swap (FJS-D1837)', () => {
    const LIVE = nameFor('app-1')
    const NEXT = `${LIVE}_next`
    const HEALTH = { attempts: 2, intervalMs: 0, settleMs: 0 }
    // One log for the daemon and Caddy, so a case can ask which came first.
    // The classifier is the one `docker run --rm`; unless a case states its
    // answer, the release is an expand and may overlap.
    const verdict = (v, baseline = { resolved: true, note: null }) => ({ stdout: `bun x litestone\n${JSON.stringify({ baseline, verdict: v })}\n` })
    const overlapWith = (caddy, { answers = {}, ports = { [LIVE]: 7300, [NEXT]: 49153 }, fetch = async () => ({ ok: true, status: 200 }) } = {}) => {
      const fake = fakeRunner({ 'docker run --rm': verdict('expand'), 'docker run': { stdout: 'container-2\n' }, ...answers })
      const run = async (argv, opts) => {
        const at = argv.indexOf('{{json .NetworkSettings.Ports}}')
        if (at < 0) return fake.run(argv, opts)
        fake.calls.push(argv)
        const port = ports[argv[at + 1]]
        return { exitCode: 0, stdout: JSON.stringify(port ? { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] } : {}) + '\n', stderr: '' }
      }
      const logged = async (url, opts = {}) => {
        fake.calls.push(['caddy', opts.method ?? 'GET', new URL(url).pathname])
        return caddy.fetch(url, opts)
      }
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: HEALTH, run, fetch }), inspector: createInspector({ run }),
        ingress: createIngress({ fetch: logged }),
        log: { warn() {}, error() {} },
      })
      return { server, argv: () => fake.calls.map(c => c.join(' ')) }
    }
    const release = (server, extra = {}) => deploy(server, { hosts: ['shop.example.com'], swap: 'start-first', config: { port: 7300, containerPort: 80, healthCheck: '/healthz' }, ...extra })
    const routeWrites = (argv) => argv().filter(c => /^caddy (PATCH|POST|PUT) /.test(c))

    test('the new container answers on a port Docker picks before the route moves, and the old one stops after', async () => {
      const caddy = fakeCaddy()
      const { server, argv } = overlapWith(caddy)
      const res  = await release(server)
      const body = await res.json()
      expect(res.status).toBe(200)
      expect(body).toMatchObject({ swap: 'start-first', port: 49153 })

      const run = argv().findIndex(c => c.startsWith(`docker run -d --name ${NEXT}`))
      expect(argv()[run]).toContain('-p 127.0.0.1::80')
      const firstRoute = argv().findIndex(c => /^caddy (PATCH|POST|PUT) /.test(c))
      expect(firstRoute).toBeGreaterThan(run)
      expect(caddy.config.apps.http.servers.ingress.routes[0].handle[0].upstreams).toEqual([{ dial: '127.0.0.1:49153' }])

      // The old one keeps serving until the route has moved, then drains.
      const order = [`docker rename ${LIVE} ${LIVE}_replaced`, `docker rename ${NEXT} ${LIVE}`,
                     `docker stop ${LIVE}_replaced`, `docker rm -f ${LIVE}_replaced`]
      const at = order.map(c => argv().indexOf(c))
      expect(at.every(i => i > firstRoute)).toBe(true)
      expect(at).toEqual([...at].sort((a, b) => a - b))
    })

    test('a new container that never answers is removed, and the old one is never stopped or re-routed', async () => {
      const caddy = fakeCaddy()
      const fetch = async () => ({ ok: false, status: 503 })
      const { server, argv } = overlapWith(caddy, { fetch })
      const res = await release(server, { config: { port: 7300, containerPort: 80, healthCheck: '/healthz' } })
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('http://127.0.0.1:49153/healthz answered 503')
      expect(error).toContain('the previous container was not touched and is still serving')
      expect(argv()).toContain(`docker rm -f ${NEXT}`)
      expect(argv().some(c => c.startsWith('docker stop') || c.startsWith('docker rename'))).toBe(false)
      expect(routeWrites(argv)).toEqual([])
    })

    test('docker refusing the run removes the half-made _next and leaves the old one alone', async () => {
      const { server, argv } = overlapWith(fakeCaddy(), { answers: { 'docker run': { exitCode: 125, stderr: 'invalid reference format\n' } } })
      const res = await release(server)
      expect((await res.json()).error).toContain('did not start — docker run failed (exit 125): invalid reference format')
      expect(argv()).toContain(`docker rm -f ${NEXT}`)
      expect(argv().some(c => c.startsWith('docker stop') || c.startsWith('docker rename'))).toBe(false)
    })

    test('a route Caddy refuses removes the new container, with the old one still serving', async () => {
      const caddy = fakeCaddy()
      const refusing = { fetch: async (url, opts = {}) => (opts.method ?? 'GET') === 'GET' ? caddy.fetch(url, opts) : new Response('{"error":"admin is read-only"}', { status: 500 }) }
      const { server, argv } = overlapWith(refusing)
      const res = await release(server)
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('moving the route to it failed')
      expect(error).toContain('the previous container was not touched')
      expect(argv()).toContain(`docker rm -f ${NEXT}`)
      expect(argv().some(c => c.startsWith('docker stop') || c.startsWith('docker rename'))).toBe(false)
    })

    test('a leftover _next from an unfinished swap is removed before either swap starts', async () => {
      for (const swap of ['start-first', 'stop-first']) {
        const { server, argv } = overlapWith(fakeCaddy(), { answers: { containers: [LIVE, NEXT] } })
        await release(server, { swap })
        const run = argv().findIndex(c => c.startsWith('docker run -d'))
        expect(argv().slice(0, run)).toContain(`docker rm -f ${NEXT}`)
      }
    })

    // FJS-4020: the route moved to `_next` and the rename into place failed.
    test('a _next the route dials is named into place by the next release, either swap, never removed', async () => {
      const dialing = { '@id': 'fjs-app-1', match: [{ host: ['shop.example.com'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: '127.0.0.1:49153' }] }], terminal: true }
      for (const swap of ['start-first', 'stop-first']) {
        const caddy = fakeCaddy({ apps: { http: { servers: { ingress: { listen: [':443'], routes: [dialing] } } } } })
        // Each write's dial, with how many commands had run when it landed.
        let argv = () => []
        const dials = []
        const watched = { fetch: async (url, opts = {}) => {
          const reply = await caddy.fetch(url, opts)
          const route = caddy.config.apps.http.servers.ingress.routes.find(r => r['@id'] === 'fjs-app-1')
          if ((opts.method ?? 'GET') !== 'GET' && route) dials.push({ at: argv().length, dial: route.handle[0].upstreams[0].dial })
          return reply
        } }
        const made = overlapWith(watched, { answers: { containers: [`${LIVE}_replaced`, NEXT] } })
        argv = made.argv
        const res = await release(made.server, { swap })
        expect(res.status).toBe(200)
        const at = argv().indexOf(`docker rename ${NEXT} ${LIVE}`)
        expect(argv()).not.toContain(`docker rm -f ${NEXT}`)
        expect(at).toBeGreaterThan(-1)
        expect(at).toBeLessThan(argv().findIndex(c => c.startsWith('docker run -d')))
        // Nothing wrote the route off the serving container before it was named.
        expect(dials.filter(d => d.at <= at).every(d => d.dial === '127.0.0.1:49153')).toBe(true)
      }
    })

    test('a stop-first after a start-first keeps the route on the live container until the new one answers (FJS-4018)', async () => {
      const caddy = fakeCaddy()
      await release(overlapWith(caddy).server)
      // Each write's dial, with how many commands had run when it landed.
      let argv = () => []
      const dials = []
      const watched = { fetch: async (url, opts = {}) => {
        const reply = await caddy.fetch(url, opts)
        if ((opts.method ?? 'GET') !== 'GET') dials.push({ at: argv().length, dial: caddy.config.apps.http.servers.ingress.routes[0].handle[0].upstreams[0].dial })
        return reply
      } }
      const second = overlapWith(watched, { ports: { [LIVE]: 49153 } })
      argv = second.argv
      const res = await deploy(second.server, { hosts: ['shop.example.com'], config: { port: 7300, containerPort: 80, healthCheck: '/healthz' } })
      expect((await res.json()).swap).toBe('stop-first')
      const stop = argv().indexOf(`docker stop ${LIVE}_replaced`)
      const run  = argv().findIndex(c => c.startsWith('docker run -d'))
      expect(stop).toBeGreaterThan(-1)
      const dialed = (writes) => [...new Set(writes.map(d => d.dial))]
      expect(dialed(dials.filter(d => d.at <= run))).toEqual(['127.0.0.1:49153'])
      expect(dialed(dials.filter(d => d.at > run))).toEqual(['127.0.0.1:7300'])
    })

    test('an absent swap is stop-first: the route is written before the run, onto the App\'s own port where the live one is', async () => {
      const caddy = fakeCaddy()
      const { server, argv } = overlapWith(caddy)
      const res = await deploy(server, { hosts: ['shop.example.com'] })
      expect((await res.json()).swap).toBe('stop-first')
      const run = argv().findIndex(c => c.startsWith('docker run -d'))
      expect(argv()[run]).toContain(`--name ${LIVE} `)
      expect(argv()[run]).toContain('-p 127.0.0.1:7300:80')
      expect(argv().findIndex(c => /^caddy (PATCH|POST|PUT) /.test(c))).toBeLessThan(run)
      expect(argv().indexOf(`docker stop ${LIVE}_replaced`)).toBeLessThan(run)
    })

    test('start-first is refused, before anything runs, where the port it moves is the address or nothing can say it answers', async () => {
      const cases = [
        [{ exposes_port: true },                   'declares its port open (exposes_port)'],
        [{ hosts: [] },                            'needs a published port and a hostname or path'],
        [{ swap: 'blue-green' },                   "swap is 'stop-first' or 'start-first'"],
        [{ config: { port: 7300, containerPort: 80 } }, 'needs a health path (healthCheck)'],
      ]
      for (const [extra, said] of cases) {
        const { server, argv } = overlapWith(fakeCaddy())
        const res = await release(server, extra)
        expect(res.status).toBeGreaterThanOrEqual(400)
        expect((await res.json()).error).toContain(said)
        expect(argv().filter(c => !c.startsWith('docker ps'))).toEqual([])
      }
    })

    // ─── the pivot picks the swap (FJS-D1838) ───────────────────────────────

    test('the classifier is the new image\'s litestone, against the live image\'s db/, with no network', async () => {
      const { server, argv } = overlapWith(fakeCaddy(), { answers: {
        'docker inspect --format': { stdout: 'sha256:live /app\n' },
        'docker create --network': { stdout: 'held-1\n' },
      } })
      const body = await (await release(server)).json()
      expect(body).toMatchObject({ swap: 'start-first', pivot: 'expand', swap_reason: null })
      // The old image fills a fresh volume at its own db/, and is gone at once.
      const create = argv().find(c => c.startsWith('docker create '))
      const volume = create.match(/src=(fjs-before-app-1-[0-9a-f]{8}),dst=\/app\/db /)?.[1]
      expect(volume).toBeTruthy()
      expect(create).toEndWith('--entrypoint true sha256:live')
      expect(argv()).toContain('docker rm -f held-1')
      const classify = argv().find(c => c.startsWith('docker run --rm'))
      expect(classify).toContain('--network none')
      expect(classify).toContain(`--mount type=volume,src=${volume},dst=/fjs-before,readonly`)
      expect(classify).toEndWith('x litestone release --from=/fjs-before/schema.lite --json')
      // Asked before the new container runs, and the volume does not outlive it.
      expect(argv().indexOf(classify)).toBeLessThan(argv().findIndex(c => c.startsWith(`docker run -d --name ${NEXT}`)))
      expect(argv()).toContain(`docker volume rm -f ${volume}`)
    })

    test('a contract, an unknown, a classifier that fails and a first release each swap stop-first, and say why', async () => {
      const cases = [
        [{ 'docker run --rm': verdict('contract') },                                     'contract',  'this deploy is the pivot'],
        [{ 'docker run --rm': verdict('unknown', { resolved: false, note: 'the schema there does not parse' }) },
                                                                                          'unknown',   'unknown counts as a contract — the schema there does not parse'],
        [{ 'docker run --rm': { exitCode: 127, stderr: 'error: could not determine executable to run for package litestone\n' } },
                                                                                          null,        'the classifier did not run'],
        [{ 'docker create --network': { exitCode: 125, stderr: 'Error: No such image: sha256:gone\n' } },
                                                                                          null,        "the live release's schema could not be read"],
        [{ containers: [] },                                                             null,        'there is no live release to serve beside it'],
      ]
      for (const [answers, pivot, said] of cases) {
        const caddy = fakeCaddy()
        const { server, argv } = overlapWith(caddy, { answers })
        const res  = await release(server)
        const body = await res.json()
        expect(res.status).toBe(200)
        expect(body).toMatchObject({ swap: 'stop-first', pivot })
        expect(body.swap_reason).toContain(said)
        // Today's swap exactly: the App's own port, the old one stopped before the run.
        const run = argv().findIndex(c => c.startsWith('docker run -d'))
        expect(argv()[run]).toContain(`--name ${LIVE} `)
        expect(argv()[run]).toContain('-p 127.0.0.1:7300:80')
        expect(argv().some(c => c.includes(NEXT) && !c.startsWith('docker rm'))).toBe(false)
        expect(caddy.config.apps.http.servers.ingress.routes[0].handle[0].upstreams).toEqual([{ dial: '127.0.0.1:7300' }])
      }
    })

    // FJS-D2044: the verdict decides whether a failed release may be put back.
    test('a stop-first release is classified too, and its answer names no reason', async () => {
      const { server, argv } = overlapWith(fakeCaddy())
      const body = await (await deploy(server, { hosts: ['shop.example.com'] })).json()
      expect(body).toMatchObject({ swap: 'stop-first', pivot: 'expand', swap_reason: null })
      expect(argv().some(c => c.includes('litestone release'))).toBe(true)
    })

    // FJS-D2044: the branch that matters is what a failed swap does next.
    for (const [name, extra, said] of [
      ['a failed contract stays down',      {},                 /stays stopped/],
      ['a failed rollback past one is put back', { rollback: true }, /serving again|back and is not healthy/],
    ]) {
      test(name, async () => {
        const sick = async () => ({ ok: false, status: 500 })
        const { server } = overlapWith(fakeCaddy(), { answers: { 'docker run --rm': verdict('contract') }, fetch: sick })
        const res = await release(server, extra)
        expect(res.status).toBe(500)
        expect((await res.json()).error).toMatch(said)
      })
    }

    test('a stop-first rollback asks no classifier: its migrations are already recorded', async () => {
      const { server, argv } = overlapWith(fakeCaddy())
      const body = await (await deploy(server, { hosts: ['shop.example.com'], rollback: true })).json()
      expect(body).toMatchObject({ swap: 'stop-first', pivot: null, swap_reason: null })
      expect(argv().some(c => c.includes('litestone release'))).toBe(false)
    })

    // FJS-4128: a rollback puts back bytes this machine built, and Cleanup may
    // have removed them. There is no registry to fetch them from.
    test('a rollback whose image is gone says so, and leaves the live container alone', async () => {
      const { server, argv } = overlapWith(fakeCaddy(), { answers: { 'docker image inspect': { exitCode: 1, stderr: 'Error response from daemon: No such image: fjs-d1@' + DIGEST + '\n' } } })
      const res = await deploy(server, { hosts: ['shop.example.com'], rollback: true, image: 'fjs-d1', digest: DIGEST })
      expect(res.status).toBe(500)
      const { error } = await res.json()
      expect(error).toContain('is not on this machine')
      expect(error).toContain('Cleanup')
      expect(error).toContain('Release the app again')
      expect(argv().some(c => c.startsWith('docker stop') || c.startsWith('docker rename') || c.startsWith('docker run -d'))).toBe(false)
    })

    test('only an expand or an unchanged schema overlaps', () => {
      expect(swapFor({ verdict: 'expand' })).toEqual({ swap: 'start-first', reason: null })
      expect(swapFor({ verdict: 'unchanged' })).toEqual({ swap: 'start-first', reason: null })
      for (const pivot of [{ verdict: 'contract' }, { verdict: 'unknown' }, { verdict: null, reason: 'x' }, {}, { verdict: 'widens' }])
        expect(swapFor(pivot).swap).toBe('stop-first')
    })
  })

  describe('a route follows the container between deploys (FJS-D1890)', () => {
    const LIVE = nameFor('app-1')
    const routeTo = (port, id = 'fjs-app-1') => ({ '@id': id, match: [{ host: ['shop.example.com'] }], handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: `127.0.0.1:${port}` }] }], terminal: true })
    const withRoutes = (...routes) => fakeCaddy({ apps: { http: { servers: { ingress: { listen: [':443'], routes } } } } })
    const dials = (caddy) => caddy.config.apps.http.servers.ingress.routes.map(r => `${r['@id']}=${r.handle[0].upstreams?.[0].dial}`)
    // `docker ps` lists the apps; `ports` is what the daemon says each
    // container published.
    const pass = (caddy, { containers = [LIVE], ports = { [LIVE]: 49200 }, apps = 'app-1\n' } = {}) => {
      const fake = fakeRunner({ containers, 'docker ps -a': { stdout: apps } })
      const run = async (argv, opts) => {
        const at = argv.indexOf('{{json .NetworkSettings.Ports}}')
        if (at < 0) return fake.run(argv, opts)
        fake.calls.push(argv)
        const port = ports[argv[at + 1]]
        return { exitCode: 0, stdout: JSON.stringify(port ? { '80/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port) }] } : {}) + '\n', stderr: '' }
      }
      const said = []
      const log  = { warn: m => said.push(m), error: m => said.push(m) }
      const docker = createDocker({ appsDir: APPS, run })
      return { said, fake, repoint: (ingress = createIngress({ fetch: caddy.fetch })) => docker.repoint({ ingress, log }) }
    }

    test('a route dialing a port the container no longer holds is moved to the one it does, and the move is logged', async () => {
      const caddy = withRoutes(routeTo(49100))
      const { repoint, said } = pass(caddy)
      expect(await repoint()).toEqual({ moves: [{ appId: 'app-1', id: 'fjs-app-1', from: 49100, to: 49200 }] })
      expect(dials(caddy)).toEqual(['fjs-app-1=127.0.0.1:49200'])
      expect(said).toHaveLength(1)
      expect(said[0]).toContain('app-1')
      expect(said[0]).toContain(':49100')
      expect(said[0]).toContain(':49200')
    })

    test('a route already on the live port is not written', async () => {
      const caddy = withRoutes(routeTo(49200))
      const { repoint } = pass(caddy)
      expect(await repoint()).toEqual({ moves: [] })
      expect(caddy.asked.some(a => a.startsWith('PATCH /id/'))).toBe(false)
    })

    test('only the app\'s own routes move: its path routes yes, its redirects and another app\'s no', async () => {
      const redirect = { '@id': 'fjs-app-1-redirects', match: [{ host: ['www.example.com'] }], handle: [{ handler: 'static_response', status_code: 308, headers: { Location: ['https://shop.example.com'] } }] }
      const caddy = withRoutes(routeTo(49100), routeTo(49100, 'fjs-app-1-path-0'), redirect, routeTo(49100, 'fjs-app-2'), routeTo(49100, 'fjs-app-1-path-x'))
      const { repoint } = pass(caddy)
      await repoint()
      expect(dials(caddy)).toEqual([
        'fjs-app-1=127.0.0.1:49200', 'fjs-app-1-path-0=127.0.0.1:49200', 'fjs-app-1-redirects=undefined',
        'fjs-app-2=127.0.0.1:49100', 'fjs-app-1-path-x=127.0.0.1:49100',
      ])
    })

    test('an app mid-swap, with a _next beside it, is left to the swap', async () => {
      const caddy = withRoutes(routeTo(49100))
      const { repoint, fake } = pass(caddy, { containers: [LIVE, `${LIVE}_next`] })
      expect(await repoint()).toEqual({ moves: [] })
      expect(dials(caddy)).toEqual(['fjs-app-1=127.0.0.1:49100'])
      expect(fake.calls.some(c => c.includes('{{json .NetworkSettings.Ports}}'))).toBe(false)
    })

    test('a container with no published port, and an app with no route, move nothing', async () => {
      const caddy = withRoutes(routeTo(49100))
      expect(await pass(caddy, { ports: {} }).repoint()).toEqual({ moves: [] })
      expect(dials(caddy)).toEqual(['fjs-app-1=127.0.0.1:49100'])
      expect(await pass(withRoutes(routeTo(49100, 'fjs-app-9'))).repoint()).toEqual({ moves: [] })
    })

    test('a machine with no Caddy moves nothing, and one failing app does not stop the others', async () => {
      const down = { fetch: async () => { throw new Error('connect ECONNREFUSED') } }
      expect(await pass(down).repoint()).toEqual({ moves: [] })

      const caddy = withRoutes(routeTo(49100, 'fjs-app-2'))
      const real  = createIngress({ fetch: caddy.fetch })
      const { repoint, said } = pass(caddy, { apps: 'app-1\napp-2\n' })
      const ingress = { repoint: ({ appId, port }) => appId === 'app-1' ? Promise.reject(new Error('caddy refused it')) : real.repoint({ appId, port }) }
      expect(await repoint(ingress)).toEqual({ moves: [{ appId: 'app-2', id: 'fjs-app-2', from: 49100, to: 49200 }] })
      expect(said.some(m => m.includes('app-1') && m.includes('caddy refused it'))).toBe(true)
    })
  })


  describe('a redirect answers from Caddy, with no container behind it (FJS-1615)', () => {
    const none = () => fakeRunner({ 'docker inspect --format': { exitCode: 1, stderr: 'Error: No such object' } })
    const routeWith = (server, body) => send(server, 'POST', '/route', { app_id: 'app-1', ...body })

    test('a redirect is a static_response with a Location, beside the app\'s own route', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, fakeRunner({
        'docker run': { stdout: 'container-1\n' },
        'docker inspect --format': { stdout: JSON.stringify({ '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '7302' }] }) + '\n' },
      }))
      await deploy(server, {
        hosts:     ['shop.example.com'],
        redirects: [{ host: 'WWW.example.com', to: 'https://shop.example.com' }, { host: 'old.example.com', to: 'https://shop.example.com/sale' }],
      })
      const routes = caddy.config.apps.http.servers.ingress.routes
      expect(routes.map(r => r['@id'])).toEqual(['fjs-app-1', 'fjs-app-1-redirects'])
      expect(routes[1].match[0].host).toEqual(['www.example.com', 'old.example.com'])
      const [www, old] = routes[1].handle[0].routes
      expect(www.match[0].host).toEqual(['www.example.com'])
      expect(www.handle[0]).toMatchObject({ handler: 'static_response', status_code: 308,
        headers: { Location: ['https://shop.example.com{http.request.uri}'] } })
      // A target that names a page is that page, not the page with the old path on the end.
      expect(old.handle[0].headers.Location).toEqual(['https://shop.example.com/sale'])
    })

    test('a host the call names noindex answers it, served or redirected, and no other host does', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, fakeRunner({
        'docker run': { stdout: 'container-1\n' },
        'docker inspect --format': { stdout: JSON.stringify({ '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '7302' }] }) + '\n' },
      }))
      await deploy(server, { hosts: ['App-1.apps.example', 'app-1.example.com'], noindex: ['App-1.apps.example'] })
      const [served] = caddy.config.apps.http.servers.ingress.routes
      expect(served.handle[0]).toEqual({ handler: 'subroute', routes: [{
        match: [{ host: ['app-1.apps.example'] }], handle: [{ handler: 'headers', response: { set: { 'X-Robots-Tag': ['noindex'] } } }],
      }] })
      expect(served.handle.at(-1).handler).toBe('reverse_proxy')

      // The host's shape says nothing: an app's own Domain can start with its id.
      await deploy(server, { hosts: ['app-1.apps.example'] })
      expect(caddy.config.apps.http.servers.ingress.routes[0].handle.map(h => h.handler)).toEqual(['reverse_proxy'])

      await deploy(server, {
        hosts:     ['shop.example.com'],
        redirects: [{ host: 'app-1.apps.example', to: 'https://shop.example.com' }, { host: 'www.example.com', to: 'https://shop.example.com' }],
        noindex:   ['app-1.apps.example'],
      })
      const [shop, redirects] = caddy.config.apps.http.servers.ingress.routes
      expect(shop.handle.map(h => h.handler)).toEqual(['reverse_proxy'])
      const [ingress, www] = redirects.handle[0].routes
      expect(ingress.handle[0].headers['X-Robots-Tag']).toEqual(['noindex'])
      expect(www.handle[0].headers['X-Robots-Tag']).toBeUndefined()
    })

    test('an app with only redirects needs no container and no port', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, none())
      const res = await routeWith(server, { redirects: [{ host: 'www.example.com', to: 'https://shop.example.com' }] })
      expect(res.status).toBe(200)
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-app-1-redirects'])
    })

    test('dropping the last redirect takes its route out, and a stop takes both', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, none())
      await routeWith(server, { redirects: [{ host: 'www.example.com', to: 'https://shop.example.com' }] })
      await routeWith(server, { redirects: [], removing: ['www.example.com'] })
      expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])

      await routeWith(server, { redirects: [{ host: 'www.example.com', to: 'https://shop.example.com' }] })
      await send(server, 'POST', '/stop', { app_id: 'app-1' })
      expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
    })

    test('a redirect host another app holds is refused, and a target Caddy would expand is refused', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, none())
      await send(server, 'POST', '/route', { app_id: 'app-2', redirects: [{ host: 'www.example.com', to: 'https://shop.example.com' }] })
      const taken = await routeWith(server, { redirects: [{ host: 'www.example.com', to: 'https://elsewhere.example.com' }] })
      expect((await taken.json()).error).toContain('already routed')

      for (const to of ['https://shop.example.com/{env.SECRET}', 'shop.example.com', 'javascript:alert(1)']) {
        const res = await routeWith(server, { redirects: [{ host: 'go.example.com', to }] })
        expect(res.status).toBeGreaterThanOrEqual(400)
      }
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-app-2-redirects'])
    })

    test('a static app between releases is routed to the static origin, redirects beside it', async () => {
      const caddy = fakeCaddy()
      const fake   = none()
      const server = createOutpostServer({ ...CONFIG, staticPort: 7181 }, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
        ingress: createIngress({ fetch: caddy.fetch }), log: { warn() {}, error() {} },
      })
      const res = await routeWith(server, { static: true, hosts: ['shop.example.com'], redirects: [{ host: 'www.example.com', to: 'https://shop.example.com' }] })
      expect(res.status).toBe(200)
      const [app] = caddy.config.apps.http.servers.ingress.routes
      const [encode, proxy] = app.handle
      expect(encode).toMatchObject({ handler: 'encode', prefer: ['zstd', 'gzip'] })
      expect(proxy.upstreams[0].dial).toBe('127.0.0.1:7181')
      expect(proxy.headers.request.set.Host).toEqual(['app-1.localhost'])
    })

    // A container encodes its own answers, and an SSE stream held back by
    // Caddy's minimum length until it fills is an event that never arrives.
    test('a container app is routed with no encode step', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, fakeRunner({
        'docker run': { stdout: 'container-1\n' },
        'docker inspect --format': { stdout: JSON.stringify({ '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '7302' }] }) + '\n' },
      }))
      await deploy(server, { hosts: ['shop.example.com'] })
      expect(caddy.config.apps.http.servers.ingress.routes[0].handle.map(h => h.handler)).toEqual(['reverse_proxy'])
    })
  })

  describe('two apps share one hostname by path (FJS-2647, FJS-D1040)', () => {
    const web = (server, extra = {}) => send(server, 'POST', '/route', { app_id: 'web', static: true, hosts: ['shop.example.com'], ...extra })
    const api = (server, extra = {}) => send(server, 'POST', '/route', { app_id: 'api', port: 7302, paths: [{ host: 'Shop.example.com', prefix: '/api/' }], ...extra })
    const none = () => fakeRunner({ 'docker inspect --format': { exitCode: 1, stderr: 'Error: No such object' } })
    const withStatic = (caddy) => createOutpostServer({ ...CONFIG, staticPort: 7181 }, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: none().run }), inspector: createInspector({ run: none().run }),
      ingress: createIngress({ fetch: caddy.fetch }), log: { warn() {}, error() {} },
    })

    test('a prefix routes to its own app, ahead of the whole-host route that was there first', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      expect((await web(server)).status).toBe(200)
      const res = await api(server)
      expect(res.status).toBe(200)
      expect((await res.json()).paths).toEqual([{ host: 'shop.example.com', prefix: '/api' }])
      const routes = caddy.config.apps.http.servers.ingress.routes
      expect(routes.map(r => r['@id'])).toEqual(['fjs-api-path-0', 'fjs-web'])
      expect(routes[0].match).toEqual([{ host: ['shop.example.com'], path: ['/api', '/api/*'] }])
      expect(routes[0].handle[0].upstreams[0].dial).toBe('127.0.0.1:7302')
    })

    test('the longest prefix leads, whichever app was routed last', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      await api(server, { paths: [{ host: 'shop.example.com', prefix: '/api' }] })
      await web(server)
      await send(server, 'POST', '/route', { app_id: 'v2', port: 7303, paths: [{ host: 'shop.example.com', prefix: '/api/v2' }] })
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-v2-path-0', 'fjs-api-path-0', 'fjs-web'])
    })

    test('only the same host and prefix is refused, and a repeat of the app\'s own route is not', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      await web(server)
      await api(server)
      expect((await api(server)).status).toBe(200)
      const taken = await send(server, 'POST', '/route', { app_id: 'other', port: 7303, paths: [{ host: 'shop.example.com', prefix: '/api' }] })
      expect((await taken.json()).error).toContain('already routed to fjs-api-path-0')
      const wholeHost = await send(server, 'POST', '/route', { app_id: 'other', port: 7303, hosts: ['shop.example.com'] })
      expect((await wholeHost.json()).error).toContain('already routed to fjs-web')
    })

    test('a prefix the app dropped leaves its route, and a stop takes every one', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      await api(server, { paths: [{ host: 'shop.example.com', prefix: '/api' }, { host: 'shop.example.com', prefix: '/ws' }] })
      await api(server, { paths: [{ host: 'shop.example.com', prefix: '/ws' }], removing: ['shop.example.com/api'] })
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-api-path-0'])
      expect(caddy.config.apps.http.servers.ingress.routes[0].match[0].path[0]).toBe('/ws')
      await send(server, 'POST', '/stop', { app_id: 'api' })
      expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
    })

    test('a prefix Caddy would expand, or one that is the whole host, is refused', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      for (const prefix of ['/', '', 'api', '/api/*', '/{env.SECRET}', '/a/../b', '/a//b'])
        expect((await api(server, { paths: [{ host: 'shop.example.com', prefix }] })).status).toBeGreaterThanOrEqual(400)
      expect(caddy.config).toBeNull()
    })

    test('an app id is checked by /route and /stop, and one spelling another app\'s route id is refused (FJS-3886)', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      for (const app_id of ['a-path-0', 'x-redirects', '../x', 'a b'])
        expect((await send(server, 'POST', '/route', { app_id, port: 7302, hosts: ['shop.example.com'] })).status).toBeGreaterThanOrEqual(400)
      expect((await send(server, 'POST', '/stop', { app_id: 'a-path-0' })).status).toBeGreaterThanOrEqual(400)
      expect(caddy.config).toBeNull()
    })

    test('a stop takes the app\'s own path routes and never another app\'s whose id merely begins the same', async () => {
      const caddy  = fakeCaddy()
      const server = withStatic(caddy)
      await send(server, 'POST', '/route', { app_id: 'a-path-extra', static: true, hosts: ['other.example.com'] })
      await send(server, 'POST', '/route', { app_id: 'a', port: 7302, paths: [{ host: 'shop.example.com', prefix: '/api' }] })
      await send(server, 'POST', '/stop', { app_id: 'a' })
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fjs-a-path-extra'])
    })
  })

  describe('/route — hostnames changed between releases (FJS-1610)', () => {
    const bound = (HostIp, HostPort = '7300') => fakeRunner({
      'docker run': { stdout: 'container-1\n' },
      'docker inspect --format': { stdout: JSON.stringify({ '80/tcp': [{ HostIp, HostPort }] }) + '\n' },
    })
    const route = (server, hosts, app_id = 'app-1') => send(server, 'POST', '/route', { app_id, hosts })

    test('a hostname added reaches Caddy, dialing the port the container published', async () => {
      const caddy = fakeCaddy()
      const { server, fake } = serverWith(caddy, bound('127.0.0.1', '7302'))
      await deploy(server, { hosts: ['shop.example.com'] })
      fake.calls.length = 0

      const body = await (await route(server, ['shop.example.com', 'New.Example.com'])).json()
      expect(body).toEqual({ hosts: ['shop.example.com', 'new.example.com'], paths: [], port: 7302, rebind: null })
      const routes = caddy.config.apps.http.servers.ingress.routes
      expect(routes).toHaveLength(1)
      expect(routes[0].match[0].host).toEqual(['shop.example.com', 'new.example.com'])
      expect(routes[0].handle[0].upstreams[0].dial).toBe('127.0.0.1:7302')
      // Routing restarts nothing.
      expect(fake.calls.filter(c => c[1] !== 'inspect' && c[1] !== 'ps')).toEqual([])
    })

    test('the last hostname removed takes the route out, and says nothing reaches the app now', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, bound('127.0.0.1'))
      await deploy(server, { hosts: ['shop.example.com'] })
      const body = await (await send(server, 'POST', '/route', { app_id: 'app-1', hosts: [], removing: ['shop.example.com'] })).json()
      expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
      expect(body.rebind).toContain('bound to loopback with no route')
    })

    test('a first hostname on an app published on every interface routes it, and says the port is still open', async () => {
      const caddy = fakeCaddy()
      const { server } = serverWith(caddy, bound('', '7300'))
      const body = await (await route(server, ['shop.example.com'])).json()
      expect(caddy.config.apps.http.servers.ingress.routes[0]['@id']).toBe('fjs-app-1')
      expect(body.rebind).toContain('still answers off this machine')
    })

    test('no container, or no published port, is refused and nothing is routed', async () => {
      const gone = fakeRunner({ containers: [] })
      const caddy = fakeCaddy()
      const res = await route(serverWith(caddy, gone).server, ['shop.example.com'])
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('no container for app app-1')

      const unpublished = fakeRunner({ 'docker inspect --format': { stdout: '{}\n' } })
      const res2 = await route(serverWith(caddy, unpublished).server, ['shop.example.com'])
      expect((await res2.json()).error).toContain('publishes no port')
      expect(caddy.asked).toEqual([])

      // With no hostnames there is nothing to dial, so a missing container is no refusal.
      expect((await route(serverWith(caddy, gone).server, [])).status).toBe(200)
    })

    test('a stated port routes an app with no container to it — a preview\'s dev server', async () => {
      const caddy = fakeCaddy()
      const gone  = fakeRunner({ containers: [] })
      const res   = await send(serverWith(caddy, gone).server, 'POST', '/route', { app_id: 'app-1', hosts: ['try.preview.example.com'], port: 18020 })
      expect(await res.json()).toEqual({ hosts: ['try.preview.example.com'], paths: [], port: 18020, rebind: null })
      expect(caddy.config.apps.http.servers.ingress.routes[0].handle[0].upstreams[0].dial).toBe('127.0.0.1:18020')

      // A machine with no docker at all is the same answer.
      const nodocker = fakeRunner({ 'docker inspect --format': { exitCode: 127, stderr: 'docker: command not found' } })
      expect((await send(serverWith(fakeCaddy(), nodocker).server, 'POST', '/route', { app_id: 'app-1', hosts: ['a.example.com'], port: 18020 })).status).toBe(200)
    })

    test('a stated port beside a container is refused, and nothing is routed', async () => {
      const caddy = fakeCaddy()
      const res   = await send(serverWith(caddy, bound('127.0.0.1', '7302')).server, 'POST', '/route', { app_id: 'app-1', hosts: ['shop.example.com'], port: 18020 })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('send no port')
      expect(caddy.asked).toEqual([])
    })

    test('a hostname another app holds is refused, as on /deploy', async () => {
      const caddy = fakeCaddy()
      await deploy(serverWith(caddy, bound('127.0.0.1')).server, { hosts: ['shop.example.com'] })
      const res = await route(serverWith(caddy, bound('127.0.0.1', '7301')).server, ['shop.example.com'], 'app-2')
      expect((await res.json()).error).toContain('already routed to fjs-app-1')
    })
  })

  describe('/static/activate and /static/retire — an inline app\'s hostnames', () => {
    const page = (text) => [{ path: 'index.html', content: `<h1>${text}</h1>` }]
    const withStatic = (caddy, staticPort = 7181) => {
      const dir = mkdtempSync(join(tmpdir(), 'outpost-static-route-'))
      const statics = createStatic({ staticDir: dir })
      return {
        origin: createStaticServer({ staticDir: dir }, { log: { warn() {}, error() {} } }),
        server: createOutpostServer({ ...CONFIG, staticPort }, {
          statics, ingress: createIngress({ fetch: caddy.fetch }), log: { warn() {}, error() {} },
          docker: createDocker({ appsDir: APPS, health: FAST, run: fakeRunner({ 'docker inspect --format': { exitCode: 1, stderr: 'Error: No such object' } }).run }),
        }),
      }
    }

    test('activate routes the hostnames to the static origin, and the origin answers them with the release', async () => {
      const caddy = fakeCaddy()
      const { server, origin } = withStatic(caddy)
      const { digest } = await (await send(server, 'POST', '/static/publish', { app_id: 'app-1', files: page('frozen') })).json()
      const res = await send(server, 'POST', '/static/activate', { app_id: 'app-1', slug: 'wb-client', digest, hosts: ['client.preview.example.com'] })
      expect((await res.json()).hosts).toEqual(['client.preview.example.com'])

      const [encode, proxy] = caddy.config.apps.http.servers.ingress.routes[0].handle
      expect(encode.handler).toBe('encode')
      expect(proxy.upstreams[0].dial).toBe('127.0.0.1:7181')
      // What Caddy sends upstream, asked of the origin itself: the public
      // hostname's own first label is 'client', which names no app here.
      const host = proxy.headers.request.set.Host[0]
      const got  = await origin.handle(new Request('http://127.0.0.1:7181/', { headers: { host } }))
      expect(await got.text()).toContain('frozen')

      // A second app taking the same slug moves the slug, not the hostname.
      const other = await (await send(server, 'POST', '/static/publish', { app_id: 'app-2', files: page('someone else') })).json()
      await send(server, 'POST', '/static/activate', { app_id: 'app-2', slug: 'wb-client', digest: other.digest })
      expect(await (await origin.handle(new Request('http://127.0.0.1:7181/', { headers: { host } }))).text()).toContain('frozen')

      await send(server, 'POST', '/static/retire', { app_id: 'app-1', slug: 'wb-client' })
      expect((await origin.handle(new Request('http://127.0.0.1:7181/', { headers: { host } }))).status).toBe(404)
    })

    test('a hostname is refused where the machine serves no static origin, and nothing is routed', async () => {
      const caddy = fakeCaddy()
      const { server } = withStatic(caddy, 0)
      const { digest } = await (await send(server, 'POST', '/static/publish', { app_id: 'app-1', files: page('x') })).json()
      const res = await send(server, 'POST', '/static/activate', { app_id: 'app-1', slug: 'shop', digest, hosts: ['shop.example.com'] })
      expect((await res.json()).error).toContain('serves no static origin')
      expect(caddy.asked).toEqual([])
    })

    test('retire takes the route out with the files, whichever port it dialed', async () => {
      const caddy = fakeCaddy()
      const { server } = withStatic(caddy)
      await send(server, 'POST', '/route', { app_id: 'app-1', hosts: ['client.preview.example.com'], port: 18020 })
      const body = await (await send(server, 'POST', '/static/retire', { app_id: 'app-1', slug: 'wb-client' })).json()
      expect(body).toEqual({ retired: true, unrouted: true })
      expect(caddy.config.apps.http.servers.ingress.routes).toEqual([])
    })
  })

  describe('a pushed wildcard certificate (FJS-D1975)', () => {
    /** A self-signed certificate over `names` and its key, made by openssl the way `cert.js` makes the command port's. */
    const pair = (names = ['*.fjs.test', 'fjs.test']) => {
      const dir = mkdtempSync(join(tmpdir(), 'outpost-cert-'))
      const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
        '-days', '30', '-subj', '/CN=fjs.test', '-addext', `subjectAltName=${names.map(n => `DNS:${n}`).join(',')}`,
        '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { encoding: 'utf8' })
      expect(made.status).toBe(0)
      const out = { cert: readFileSync(join(dir, 'c.pem'), 'utf8'), key: readFileSync(join(dir, 'k.pem'), 'utf8') }
      rmSync(dir, { recursive: true })
      return out
    }
    const ZONE = { id: 'zone', ...pair() }
    const loaded = (caddy) => caddy.config?.apps?.tls?.certificates?.load_pem
    const post = (caddy, path, body) => send(serverWith(caddy).server, 'POST', path, body)
    const writes = (caddy) => caddy.asked.filter(a => !a.startsWith('GET') && !a.endsWith('412')).length

    test('a push writes one load_pem entry by @id, makes apps.tls, and answers its names and expiry', async () => {
      const caddy = fakeCaddy({ apps: { http: { servers: {} } } })
      const res  = await post(caddy, '/certs/load', ZONE)
      const body = await res.json()
      expect(res.status).toBe(200)
      expect(body).toMatchObject({ id: 'zone', names: ['*.fjs.test', 'fjs.test'], changed: true, loaded: true })
      expect(new Date(body.expires_at).getTime()).toBeGreaterThan(Date.now())
      expect(loaded(caddy)).toEqual([{ '@id': 'fjs-cert-zone', certificate: ZONE.cert, key: ZONE.key }])
      expect(caddy.config.apps.http).toEqual({ servers: {} })
    })

    test('it keeps what apps.tls already holds, and loads into an empty Caddy', async () => {
      const caddy = fakeCaddy({ apps: { tls: { automation: { policies: [{ issuers: [{ module: 'internal' }] }] } } } })
      await post(caddy, '/certs/load', ZONE)
      expect(caddy.config.apps.tls.automation.policies).toHaveLength(1)
      expect(loaded(caddy)).toHaveLength(1)
      const empty = fakeCaddy()
      expect((await post(empty, '/certs/load', ZONE)).status).toBe(200)
      expect(loaded(empty)).toHaveLength(1)
    })

    test('the same pair again writes nothing', async () => {
      const caddy = fakeCaddy()
      await post(caddy, '/certs/load', ZONE)
      const before = writes(caddy)
      const again  = await (await post(caddy, '/certs/load', ZONE)).json()
      expect(again.changed).toBe(false)
      expect(writes(caddy)).toBe(before)
    })

    test('a new pair under the same id replaces the entry in place, beside other ids', async () => {
      const caddy = fakeCaddy()
      const other = { id: 'other', ...pair(['*.other.test']) }
      await post(caddy, '/certs/load', ZONE)
      await post(caddy, '/certs/load', other)
      const next = pair()
      const body = await (await post(caddy, '/certs/load', { id: 'zone', ...next })).json()
      expect(body.changed).toBe(true)
      expect(loaded(caddy)).toEqual([
        { '@id': 'fjs-cert-zone', certificate: next.cert, key: next.key },
        { '@id': 'fjs-cert-other', certificate: other.cert, key: other.key },
      ])
    })

    test('a key that is not the certificate\'s, an expired certificate and PEM that does not parse are refused with nothing written', async () => {
      const caddy = fakeCaddy()
      const other = pair()
      const refuse = async (body) => { const r = await post(caddy, '/certs/load', body); return [r.status, (await r.json()).error] }
      expect(await refuse({ ...ZONE, key: other.key })).toEqual([500, 'key does not match the certificate'])
      expect(await refuse({ ...ZONE, cert: 'nope' })).toEqual([500, 'cert is not a PEM certificate'])
      expect(await refuse({ ...ZONE, key: 'nope' })).toEqual([500, 'key is not a PEM private key'])
      expect((await refuse({ ...ZONE, id: '../x' }))[1]).toContain('is not a plain name')
      expect(caddy.asked).toEqual([])

      const late = createIngress({ fetch: caddy.fetch, now: () => Date.now() + 60 * 86_400_000 })
      await expect(late.loadCert(ZONE)).rejects.toThrow(/the certificate expired/)
      expect(caddy.asked).toEqual([])
    })

    test('a drop removes the entry, leaves the others, and says when none was there', async () => {
      const caddy = fakeCaddy()
      const other = { id: 'other', ...pair(['*.other.test']) }
      await post(caddy, '/certs/load', ZONE)
      await post(caddy, '/certs/load', other)
      expect(await (await post(caddy, '/certs/drop', { id: 'zone' })).json()).toEqual({ removed: true })
      expect(loaded(caddy).map(p => p['@id'])).toEqual(['fjs-cert-other'])
      expect(await (await post(caddy, '/certs/drop', { id: 'zone' })).json()).toEqual({ removed: false })
    })

    test('a write landing between the read and the write is merged, not reverted', async () => {
      const caddy = fakeCaddy({ apps: { http: { servers: { ingress: { listen: [':443'], routes: [] } } } } })
      caddy.interleave((config) => { config.apps.http.servers.ingress.routes.push({ '@id': 'fli-shop' }) })
      await post(caddy, '/certs/load', ZONE)
      expect(caddy.config.apps.http.servers.ingress.routes.map(r => r['@id'])).toEqual(['fli-shop'])
      expect(loaded(caddy)).toHaveLength(1)
    })

    test('with no Caddy on the machine a push answers loaded: false, and an app id cannot spell a certificate\'s @id', async () => {
      const fake   = fakeRunner({})
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      const res = await send(server, 'POST', '/certs/load', ZONE)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ loaded: false })
      expect(await (await send(server, 'POST', '/certs/drop', { id: 'zone' })).json()).toEqual({ removed: false })
      await expect(createIngress({ fetch: fakeCaddy().fetch }).route({ appId: 'cert-zone', hosts: ['a.example.com'], port: 7300 })).rejects.toThrow(/certificate id/)
    })
  })

  test('Caddy refusing a route answers in Caddy\'s words', async () => {
    const caddy = fakeCaddy()
    const refusing = async (url, init) => init?.method === 'PUT'
      ? new Response(JSON.stringify({ error: 'loading new config: listen tcp :443: bind: permission denied' }), { status: 400 })
      : caddy.fetch(url, init)
    const { server } = serverWith({ fetch: refusing })
    const res = await deploy(server, { hosts: ['shop.example.com'] })
    expect((await res.json()).error).toContain('bind: permission denied')
  })
})

describe('counting a route\'s traffic off its access log', () => {

  // `/var/log/caddy` on a box. Each case writes its own route's files, so the
  // cases share the directory and nothing else.
  const LOGS = mkdtempSync(join(tmpdir(), 'outpost-caddy-'))
  const serverAt = (dir = LOGS) => createOutpostServer(CONFIG, {
    docker:    createDocker({ appsDir: APPS, health: FAST, run: fakeRunner().run }),
    inspector: createInspector({ run: fakeRunner().run }),
    analytics: createAnalytics({ dir }),
    log: { warn() {}, error() {} },
  })
  const at   = (iso) => Date.parse(iso) / 1000
  const line = (iso, host, uri = '/') => JSON.stringify({ level: 'info', ts: at(iso), logger: 'http.log.access.x', request: { host, uri }, status: 200 })

  test('it keeps the lines in the window and counts them per host', async () => {
    writeFileSync(join(LOGS, 'fjs-shop.access.log'), [
      line('2026-10-01T00:00:00Z', 'shop.test'),
      line('2026-10-02T00:00:00Z', 'shop.test'),
      line('2026-10-02T06:00:00Z', 'Admin.Shop.test'),
      line('2026-10-03T00:00:00Z', 'shop.test'),
      line('2026-10-04T00:00:00Z', 'shop.test'),
    ].join('\n') + '\n')
    const res  = await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-shop', from: '2026-10-02T00:00:00Z', to: '2026-10-03T00:00:00Z' })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ route_id: 'fjs-shop', files: 1, lines: 3, skipped: 0 })
    expect(body.hosts.map(({ host, requests }) => ({ host, requests }))).toEqual([{ host: 'shop.test', requests: 2 }, { host: 'admin.shop.test', requests: 1 }])
  })

  test('the rolled files are read too, gzipped or not, and one rolled before the window is not opened', async () => {
    writeFileSync(join(LOGS, 'fli-blog.access.log'), line('2026-10-10T00:00:00Z', 'blog.test') + '\n')
    writeFileSync(join(LOGS, 'fli-blog.access-2026-10-09T00-00-00.000.log.gz'), gzipSync(line('2026-10-08T12:00:00Z', 'blog.test') + '\n'))
    writeFileSync(join(LOGS, 'fli-blog.access-2026-10-07T00-00-00.000.log'), line('2026-10-06T12:00:00Z', 'blog.test') + '\n')
    // Rolled before `from`, so every line in it is older than the window; a
    // body that is not gzip fails the read if it is opened at all.
    writeFileSync(join(LOGS, 'fli-blog.access-2026-10-01T00-00-00.000.log.gz'), 'not gzip')
    // Another route whose id starts with this one's is not this route's log.
    writeFileSync(join(LOGS, 'fli-blog-api.access.log'), line('2026-10-10T00:00:00Z', 'api.blog.test') + '\n')

    const all = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fli-blog', from: '2026-10-05T00:00:00Z' })).json()
    expect(all).toMatchObject({ files: 3, lines: 3 })
    expect(all.hosts.map(({ host, requests }) => ({ host, requests }))).toEqual([{ host: 'blog.test', requests: 3 }])
  })

  test('how far back the roll reaches is answered whatever the window', async () => {
    writeFileSync(join(LOGS, 'fjs-deep.access.log'), line('2026-10-20T00:00:00Z', 'deep.test') + '\n')
    writeFileSync(join(LOGS, 'fjs-deep.access-2026-10-15T00-00-00.000.log.gz'), gzipSync([
      'not json',
      line('2026-10-12T08:00:00Z', 'deep.test'),
      line('2026-10-14T00:00:00Z', 'deep.test'),
    ].join('\n') + '\n'))
    writeFileSync(join(LOGS, 'fjs-deep.access-2026-10-18T00-00-00.000.log'), line('2026-10-16T00:00:00Z', 'deep.test') + '\n')

    const day = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-deep', from: '2026-10-19T00:00:00Z' })).json()
    expect(day).toMatchObject({ files: 1, lines: 1, kept_since: '2026-10-12T08:00:00.000Z' })

    // A log that is only its live file reaches back to that file's first line.
    writeFileSync(join(LOGS, 'fjs-shallow.access.log'), line('2026-10-20T00:00:00Z', 'shallow.test') + '\n')
    expect(await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-shallow' })).json())
      .toMatchObject({ kept_since: '2026-10-20T00:00:00.000Z' })

    // An oldest roll that cannot be read leaves the depth unknown, not the report.
    writeFileSync(join(LOGS, 'fjs-torn.access.log'), line('2026-10-20T00:00:00Z', 'torn.test') + '\n')
    writeFileSync(join(LOGS, 'fjs-torn.access-2026-10-01T00-00-00.000.log.gz'), 'not gzip')
    expect(await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-torn', from: '2026-10-19T00:00:00Z' })).json())
      .toMatchObject({ lines: 1, kept_since: null })
  })

  test('each host answers its panels', async () => {
    const hit = (uri, status, size, duration, client_ip, remote_ip = '172.70.0.1') => JSON.stringify({
      ts: at('2026-10-01T00:00:00Z'), status, size, duration,
      request: { host: 'pay.test', uri, client_ip, remote_ip },
    })
    writeFileSync(join(LOGS, 'fjs-pay.access.log'), [
      hit('/', 200, 1000, 0.010, '203.0.113.1'),
      hit('/?ref=x', 200, 1000, 0.030, '203.0.113.2'),
      hit('/reset?token=s3cret', 404, 100, 0.002, '203.0.113.1'),
      hit('/reset?token=other', 404, 100, 0.004, '203.0.113.3'),
      hit('/api/pay', 500, 50, 1.500, '203.0.113.3'),
    ].join('\n'))
    const [pay] = (await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-pay' })).json()).hosts
    expect(pay).toMatchObject({ host: 'pay.test', requests: 5, bytes: 2250 })
    // Three addresses behind one Cloudflare edge: `remote_ip` would say one.
    expect(pay.client_ips).toBe(3)
    expect(pay.status).toEqual([{ status: 200, requests: 2 }, { status: 404, requests: 2 }, { status: 500, requests: 1 }])
    expect(pay.paths).toEqual([
      { path: '/', requests: 2, bytes: 2000 }, { path: '/reset', requests: 2, bytes: 200 }, { path: '/api/pay', requests: 1, bytes: 50 },
    ])
    expect(pay.errors).toEqual([{ path: '/reset', status: 404, requests: 2 }, { path: '/api/pay', status: 500, requests: 1 }])
    expect(pay.durations).toEqual([
      { path: '/api/pay', requests: 1, mean_ms: 1500, max_ms: 1500 },
      { path: '/', requests: 2, mean_ms: 20, max_ms: 30 },
      { path: '/reset', requests: 2, mean_ms: 3, max_ms: 4 },
    ])
    // A query is where a token rides, and no panel repeats one.
    expect(JSON.stringify(pay)).not.toContain('s3cret')
  })

  test('a read stops at MAX_LINES, newest first, and says what it covers', async () => {
    const start = at('2026-09-01T00:00:00Z')
    const lines = Array.from({ length: MAX_LINES + 10 }, (_, i) =>
      JSON.stringify({ ts: start + i, status: 200, request: { host: 'busy.test', uri: `/p${i % (TOP + 5)}` } }))
    writeFileSync(join(LOGS, 'fjs-busy.access.log'), lines.join('\n') + '\n')
    const body = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-busy' })).json()
    expect(body).toMatchObject({ lines: MAX_LINES, truncated: true })
    // The ten oldest lines are the ones dropped.
    expect(body.oldest).toBe(new Date((start + 10) * 1000).toISOString())
    const [busy] = body.hosts
    expect(busy.paths).toHaveLength(TOP)
    expect(busy.durations).toHaveLength(TOP)
  })

  test('a window that ends the read early is not a cut, and an empty one is not a missing log', async () => {
    writeFileSync(join(LOGS, 'fjs-calm.access.log'), [
      line('2026-10-01T00:00:00Z', 'calm.test'), line('2026-10-02T00:00:00Z', 'calm.test'), line('2026-10-03T00:00:00Z', 'calm.test'),
    ].join('\n'))
    const recent = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-calm', from: '2026-10-02T00:00:00Z' })).json()
    expect(recent).toMatchObject({ lines: 2, truncated: false, oldest: '2026-10-02T00:00:00.000Z' })

    const later = await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-calm', from: '2026-11-01T00:00:00Z' })
    expect(later.status).toBe(200)
    expect(await later.json()).toMatchObject({ lines: 0, hosts: [], oldest: null })
  })

  test('a rolled file wholly after `to` is not opened', async () => {
    writeFileSync(join(LOGS, 'fjs-old.access.log'), 'not json, and not read')
    writeFileSync(join(LOGS, 'fjs-old.access-2026-10-10T00-00-00.000.log'), 'nor this')
    writeFileSync(join(LOGS, 'fjs-old.access-2026-10-05T00-00-00.000.log'), line('2026-10-04T00:00:00Z', 'old.test') + '\n')
    const body = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-old', to: '2026-10-04T12:00:00Z' })).json()
    expect(body).toMatchObject({ files: 1, lines: 1, skipped: 0 })
  })

  test('lines a real Caddy wrote are read by the fields it names', async () => {
    // `test/fixtures/caddy/capture.mjs` wrote these through ingress.js's own
    // logging config. A field Caddy renames reads as zero here, not as green.
    const real = readFileSync(join(import.meta.dir, 'fixtures/caddy/access.jsonl'), 'utf8')
    writeFileSync(join(LOGS, 'fjs-shop.access.log'), real)
    const body = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-shop' })).json()
    const first = JSON.parse(real.split('\n')[0])
    expect(body).toMatchObject({ lines: 2, skipped: 0, truncated: false, oldest: new Date(first.ts * 1000).toISOString() })
    expect(body.hosts).toHaveLength(1)
    const [shop] = body.hosts
    expect(shop).toMatchObject({ host: 'shop.test', requests: 2, bytes: 21, client_ips: 1 })
    expect(shop.status).toEqual([{ status: 200, requests: 1 }, { status: 404, requests: 1 }])
    expect(shop.paths.map(p => p.path)).toEqual(['/', '/missing'])
    expect(shop.errors).toEqual([{ path: '/missing', status: 404, requests: 1 }])
    for (const d of shop.durations) expect(d.mean_ms).toBeGreaterThan(0)
  })

  test('a line that is not an access line is skipped and counted as skipped', async () => {
    writeFileSync(join(LOGS, 'fjs-odd.access.log'), [
      line('2026-10-01T00:00:00Z', 'odd.test'), '{not json', JSON.stringify({ ts: 1, msg: 'no request' }),
    ].join('\n'))
    const body = await (await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-odd' })).json()
    expect(body).toMatchObject({ lines: 1, skipped: 2, from: null, to: null })
  })

  test('the route id is refused before it becomes a path', async () => {
    for (const route_id of ['../../etc/passwd', 'fjs-../x', 'fjs-a/b', 'shop', '', null, 'fjs-']) {
      const res = await send(serverAt(), 'POST', '/analytics', { route_id })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toMatch(/route_id/)
    }
  })

  test('a window that is not a time, or runs backwards, is refused by name', async () => {
    // A zoneless time would be read in the box's own zone and shift the window
    // by it with nothing saying so.
    for (const from of ['yesterday', '2026-10-28T10:00:00', '2026-10-28', 'Oct 28 2026', 1761609600]) {
      const bad = await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-shop', from })
      expect((await bad.json()).error).toMatch(/^from must be a UTC instant/)
    }
    const back = await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-shop', from: '2026-10-03T00:00:00Z', to: '2026-10-02T00:00:00Z' })
    expect((await back.json()).error).toMatch(/is after to/)
  })

  test('a route with no log, or a machine with no log directory, says so', async () => {
    const none = await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-quiet' })
    expect((await none.json()).error).toBe("no access log for route 'fjs-quiet' on this machine")
    const nodir = await send(serverAt(join(LOGS, 'absent')), 'POST', '/analytics', { route_id: 'fjs-quiet' })
    expect((await nodir.json()).error).toBe("no access log for route 'fjs-quiet' on this machine")
  })

  test('it is signed like every other route', async () => {
    expect((await send(serverAt(), 'POST', '/analytics', { route_id: 'fjs-shop' }, { key: null })).status).toBe(401)
  })
})

describe('reading a container log', () => {

  // The gap this closes is basecamp's own screen, which says its logs tab is
  // absent because *nothing stores or streams a log line*. `fli deploy:logs`
  // answers this over ssh for one app; this answers it for a fleet.

  const serverWith = (fake) => createOutpostServer(CONFIG, {
    docker:    createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir: CONFIG.workDir }),
    inspector: createInspector({ run: fake.run }),
  })

  test('it asks the machine for that app’s container, bounded', async () => {
    const fake = fakeRunner({ 'docker logs': { stdout: 'listening on 3000\n' } })
    const res  = await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-1', tail: 50 })
    expect(res.status).toBe(200)

    const argv = fake.calls.find(c => c[1] === 'logs')
    expect(argv).toEqual(['docker', 'logs', '--tail', '50', 'fjs--acme-prod-web-app-1'])
    expect((await res.json()).stdout).toContain('listening on 3000')
  })

  test('`tail` is CLAMPED, not merely defaulted', async () => {
    // The caller is on another machine and the cost of an unbounded read is
    // paid here: the runner reads the whole stream into this process before
    // anything can trim it.
    const fake = fakeRunner({ 'docker logs': { stdout: '' } })
    await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-1', tail: 10_000_000 })
    expect(fake.calls.find(c => c[1] === 'logs')).toEqual(['docker', 'logs', '--tail', '5000', 'fjs--acme-prod-web-app-1'])

    const fake2 = fakeRunner({ 'docker logs': { stdout: '' } })
    await send(serverWith(fake2), 'POST', '/logs', { app_id: 'app-1', tail: 'not-a-number' })
    expect(fake2.calls.find(c => c[1] === 'logs')).toEqual(['docker', 'logs', '--tail', '200', 'fjs--acme-prod-web-app-1'])
  })

  test('`since` is passed through, and absent when not asked for', async () => {
    const fake = fakeRunner({ 'docker logs': { stdout: '' } })
    await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-1', since: '10m' })
    expect(fake.calls.find(c => c[1] === 'logs')).toContain('--since')

    const fake2 = fakeRunner({ 'docker logs': { stdout: '' } })
    await send(serverWith(fake2), 'POST', '/logs', { app_id: 'app-1' })
    expect(fake2.calls.find(c => c[1] === 'logs')).not.toContain('--since')
  })

  test('a container that is not there answers, rather than failing', async () => {
    // Basecamp asks this about an app it BELIEVES is deployed, so *no such
    // container* is the useful sentence and a 500 is not.
    const fake = fakeRunner({ 'docker logs': { exitCode: 1, stderr: 'Error: No such container: fjs-app-9' } })
    const res  = await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-9' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.running).toBe(false)
    expect(body.error).toBe('no such container')
  })

  test('any other docker failure is still a failure', async () => {
    // The negative control for the row above: swallowing every non-zero exit
    // would make a broken daemon look like an app with no logs.
    const fake = fakeRunner({ 'docker logs': { exitCode: 1, stderr: 'permission denied on /var/run/docker.sock' } })
    const res  = await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-1' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toMatch(/permission denied/)
  })

  // A fake process whose pipes the test writes to, and which records a kill.
  function fakeStream() {
    const pipes = {}
    const proc = {
      argv: null, killed: false,
      stdout: new ReadableStream({ start: c => { pipes.out = c } }),
      stderr: new ReadableStream({ start: c => { pipes.err = c } }),
      kill() { if (proc.killed) return; proc.killed = true; try { pipes.out.close() } catch {} try { pipes.err.close() } catch {} },
    }
    const enc = new TextEncoder()
    return {
      proc,
      out: (t) => pipes.out.enqueue(enc.encode(t)),
      err: (t) => pipes.err.enqueue(enc.encode(t)),
      end: () => { pipes.out.close(); pipes.err.close() },
      spawn: (argv) => { proc.argv = argv; return proc },
    }
  }
  const followServer = (fs) => createOutpostServer(CONFIG, {
    docker: createDocker({ appsDir: APPS, health: FAST, run: fakeRunner({}).run, stream: fs.spawn, workDir: CONFIG.workDir }),
  })
  async function readEvents(res, until) {
    const reader = res.body.getReader(), dec = new TextDecoder()
    let text = ''
    while (!until(text)) {
      const { value, done } = await reader.read()
      if (done) break
      text += dec.decode(value)
    }
    return { text, reader }
  }

  test('/logs/follow streams each line as an event, from both pipes, then `end`', async () => {
    const fs  = fakeStream()
    const res = await send(followServer(fs), 'POST', '/logs/follow', { app_id: 'app-1', tail: 10 })
    expect(res.headers.get('content-type')).toBe('text/event-stream')

    // A line split across two writes arrives once, whole.
    fs.out('listening on ')
    fs.out('3000\n')
    fs.err('warn: slow\n')
    fs.end()
    const { text } = await readEvents(res, t => t.includes('event: end'))
    expect(text).toContain('data: {"stream":"stdout","text":"listening on 3000"}')
    expect(text).toContain('data: {"stream":"stderr","text":"warn: slow"}')
    expect(text).toContain('event: end')
    expect(fs.proc.argv).toEqual(['docker', 'logs', '--follow', '--tail', '10', 'fjs--acme-prod-web-app-1'])
  })

  test('a container the label does not find is a line and an end, with nothing spawned', async () => {
    const fs  = fakeStream()
    const res = await send(createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fakeRunner({ containers: [] }).run, stream: fs.spawn, workDir: CONFIG.workDir }),
    }), 'POST', '/logs/follow', { app_id: 'app-1' })
    const { text } = await readEvents(res, t => t.includes('event: end'))
    expect(text).toContain('no such container for app app-1')
    expect(fs.proc.argv).toBeNull()
  })

  test('a reader that goes away kills the process', async () => {
    // An abandoned `docker logs -f` runs until the container stops.
    const fs  = fakeStream()
    const res = await send(followServer(fs), 'POST', '/logs/follow', { app_id: 'app-1' })
    fs.out('one\n')
    const { reader } = await readEvents(res, t => t.includes('one'))
    await reader.cancel()
    await Bun.sleep(0)
    expect(fs.proc.killed).toBe(true)
  })

  test('/logs/follow is signed like every other route', async () => {
    const fs  = fakeStream()
    const res = await send(followServer(fs), 'POST', '/logs/follow', { app_id: 'app-1' }, { key: null })
    expect(res.status).toBe(401)
    expect(fs.proc.argv).toBe(null)
  })

  test('stdout and stderr stay apart', async () => {
    // That is how the container wrote them; joining them here would invent an
    // interleaving that is not the one that happened.
    const fake = fakeRunner({ 'docker logs': { stdout: 'ok\n', stderr: 'boom\n' } })
    const body = await (await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-1' })).json()
    expect(body.stdout).toBe('ok\n')
    expect(body.stderr).toBe('boom\n')
  })

  test('it takes a signature like every other route', async () => {
    const fake = fakeRunner({ 'docker logs': { stdout: '' } })
    const res  = await send(serverWith(fake), 'POST', '/logs', { app_id: 'app-1' }, { key: null })
    expect(res.status).toBe(401)
    // Nothing reached the machine.
    expect(fake.calls.find(c => c[1] === 'logs')).toBeUndefined()
  })

  test('the signature covers the query string (FJS-678)', async () => {
    // Signed for `/logs` and sent to `/logs?app_id=other`. Until `FJS-678` the
    // canonical string stopped at the pathname, so this was accepted and the
    // only thing standing between a caller and another app's containers was
    // that the parameters happened to ride in the signed body.
    const fake = fakeRunner({ 'docker logs': { stdout: '' } })
    const res  = await send(serverWith(fake), 'POST', '/logs?app_id=other', { app_id: 'app-1' }, { signPath: '/logs' })
    expect(res.status).toBe(401)
    expect(fake.calls.find(c => c[1] === 'logs')).toBeUndefined()
  })

  test('a query signed with the request is accepted', async () => {
    const fake = fakeRunner({ 'docker logs': { stdout: '' } })
    const res  = await send(serverWith(fake), 'POST', '/logs?app_id=app-1', { app_id: 'app-1' })
    expect(res.status).toBe(200)
  })

  test('a signature from another version is refused by name', async () => {
    // Refused as a mismatch it reads exactly like a wrong secret, which is the
    // wrong half to look at while a fleet 401s every call.
    const fake    = fakeRunner({ 'docker logs': { stdout: '' } })
    const payload = JSON.stringify({ app_id: 'app-1' })
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const [k, v] of Object.entries(await sign({ privateKey: HUB.privateKey, method: 'POST', path: '/logs', body: payload })))
      headers.set(k, k.toLowerCase() === 'x-frontier-signature' ? v.replace(/^v1-/, 'v2-') : v)

    const res = await serverWith(fake).handle(new Request('http://outpost.test/logs', {
      method: 'POST', headers, body: payload,
    }))
    expect(res.status).toBe(401)
  })
})

describe('what this machine tells basecamp', () => {

  function reporterWith(answers = {}, extra = {}) {
    const sent = []
    const doFetch = async (url, init) => {
      sent.push({ url, init, body: JSON.parse(init.body) })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const fake = fakeRunner(answers)
    const inspector = createInspector({ run: fake.run, appsDir: mkdtempSync(join(tmpdir(), 'outpost-noapps-')) })
    return { reporter: createReporter(CONFIG, { inspector, fetch: doFetch, log: { warn() {} }, ...extra }), sent, calls: fake.calls }
  }

  test('a heartbeat is signed, and it carries the URL that registers this machine', async () => {
    const { reporter, sent } = reporterWith()
    await reporter.heartbeat()

    const [call] = sent
    expect(call.url).toBe('http://basecamp.test/servers/srv-1')
    expect(call.init.headers['x-service-method']).toBe('heartbeat')
    // Until this lands, basecamp has no address for the machine and refuses
    // every release for it.
    expect(call.body.outpost_url).toBe('https://outpost.test:7180')
    expect(call.init.headers['X-Frontier-Signature']).toMatch(/^v1-ed25519=[A-Za-z0-9_-]{86}$/)
  })

  describe('the runtime reading (box-health 1.1–1.4)', () => {
    const psLine = (name, appId) => JSON.stringify({ Names: name, Image: 'img:1', State: 'running', Status: 'Up 2 hours', Labels: `a=b,fjs.app=${appId}` })
    const UNIT_BLOCKS = ['outpost.service', 'docker.service'].map(id =>
      `Id=${id}\nLoadState=loaded\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Mon 2026-11-02 00:00:00 UTC`).join('\n\n') + '\n'
    const BOOT = '3f2a9c1e-0000-4000-8000-000000000001'
    const osWith = (boot) => createVitals({
      sampleMs: 0, statfs: async () => ({ blocks: 100, bfree: 20, bavail: 10 }),
      readText: async (path) => {
        if (path === '/proc/sys/kernel/random/boot_id') { if (boot === null) throw new Error('ENOENT'); return `${boot}\n` }
        if (path === '/proc/stat') return STAT_A
        if (path === '/proc/meminfo') return MEMINFO
        if (path === '/proc/loadavg') return LOADAVG
        throw new Error(`unexpected read ${path}`)
      },
      readDir: async () => { throw new Error('ENOENT') },
    })
    const containers = [psLine('fjs--acme-prod-web-app-1', 'app-1'), psLine('fjs--acme-prod-web-app-1_replaced', 'app-1'), psLine('fjs--acme-prod-api-app-2', 'app-2')]
    const answers = {
      'docker ps': { stdout: containers.join('\n') + '\n' },
      'systemctl show': { stdout: UNIT_BLOCKS },
      states: {
        'fjs--acme-prod-web-app-1':          { restarts: 3, oom: true, exit: 137, startedAt: '2026-11-03T01:02:03.123456789Z' },
        'fjs--acme-prod-web-app-1_replaced': { running: false, exit: 0 },
      },
    }

    test('a heartbeat carries runtime: boot id, containers read with their history, units', async () => {
      const { reporter, sent } = reporterWith(answers, { vitals: osWith(BOOT) })
      await reporter.heartbeat()

      const { runtime } = sent[0].body
      expect(Object.keys(runtime)).toEqual(['boot_id', 'containers', 'units'])
      expect(runtime.boot_id).toBe(BOOT)
      expect(runtime.containers).toEqual([
        { name: 'fjs--acme-prod-web-app-1', app_id: 'app-1', image: 'img:1', state: 'running', status: 'Up 2 hours',
          restart_count: 3, started_at: '2026-11-03T01:02:03.123456789Z', oom_killed: true, exit_code: 137, replaced: false },
        { name: 'fjs--acme-prod-web-app-1_replaced', app_id: 'app-1', image: 'img:1', state: 'running', status: 'Up 2 hours',
          restart_count: 0, started_at: '2026-11-02T00:00:00Z', oom_killed: false, exit_code: 0, replaced: true },
        { name: 'fjs--acme-prod-api-app-2', app_id: 'app-2', image: 'img:1', state: 'running', status: 'Up 2 hours',
          restart_count: 0, started_at: '2026-11-02T00:00:00Z', oom_killed: false, exit_code: 0, replaced: false },
      ])
      expect(runtime.units).toEqual([
        { unit: 'outpost.service', load: 'loaded', active: 'active', sub: 'running', since: 'Mon 2026-11-02 00:00:00 UTC' },
        { unit: 'docker.service',  load: 'loaded', active: 'active', sub: 'running', since: 'Mon 2026-11-02 00:00:00 UTC' },
      ])
    })

    test('N containers are inspected by ONE docker process', async () => {
      const { reporter, calls } = reporterWith(answers, { vitals: osWith(BOOT) })
      await reporter.heartbeat()

      const inspects = calls.filter(c => c[0] === 'docker' && c[1] === 'inspect')
      expect(inspects).toHaveLength(1)
      expect(inspects[0].slice(4)).toEqual(['fjs--acme-prod-web-app-1', 'fjs--acme-prod-web-app-1_replaced', 'fjs--acme-prod-api-app-2'])
    })

    test('no containers costs no inspect', async () => {
      const { reporter, sent, calls } = reporterWith({ 'docker ps': { stdout: '' } }, { vitals: osWith(BOOT) })
      await reporter.heartbeat()
      expect(sent[0].body.runtime.containers).toEqual([])
      expect(calls.some(c => c[1] === 'inspect')).toBe(false)
    })

    test('a docker ps that fails is containers: null, and the beat still posts', async () => {
      const { reporter, sent } = reporterWith({ ...answers, 'docker ps': { exitCode: 1, stderr: 'daemon down' } }, { vitals: osWith(BOOT) })
      await reporter.heartbeat()

      expect(sent).toHaveLength(1)
      expect(sent[0].body.runtime.containers).toBeNull()
      expect(sent[0].body.runtime.boot_id).toBe(BOOT)
      expect(sent[0].body.runtime.units).toHaveLength(2)
    })

    test('an inspect that fails keeps the list and nulls the four fields, never zeros', async () => {
      const { reporter, sent } = reporterWith({ ...answers, settled: { exitCode: 1, stdout: '', stderr: 'Cannot connect' } }, { vitals: osWith(BOOT) })
      await reporter.heartbeat()

      const rows = sent[0].body.runtime.containers
      expect(rows).toHaveLength(3)
      for (const r of rows) expect(r).toMatchObject({ restart_count: null, started_at: null, oom_killed: null, exit_code: null })
      expect(rows.map(r => r.replaced)).toEqual([false, true, false])
    })

    test('an unreadable boot id is null, and systemctl failing is units: null', async () => {
      const { reporter, sent } = reporterWith({ ...answers, 'systemctl show': { exitCode: 1 } }, { vitals: osWith(null) })
      await reporter.heartbeat()

      expect(sent).toHaveLength(1)
      expect(sent[0].body.runtime.boot_id).toBeNull()
      expect(sent[0].body.runtime.units).toBeNull()
    })

    test('a reader that throws leaves its key null and the heartbeat posts', async () => {
      const inspector = { runtime: async () => { throw new Error('boom') }, units: async () => { throw new Error('boom') }, appContainers: async () => null }
      const sent = []
      const reporter = createReporter(CONFIG, {
        inspector, vitals: osWith(BOOT), log: { warn() {} },
        fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}') },
      })
      await reporter.heartbeat()
      expect(sent[0].runtime).toEqual({ boot_id: BOOT, containers: null, units: null })
    })
  })

  test('a post to a control plane that never answers is abandoned (FJS-3867)', async () => {
    const { reporter, sent } = reporterWith()
    await reporter.heartbeat()
    expect(sent[0].init.signal).toBeInstanceOf(AbortSignal)
  })

  test('the signature is over the bytes actually sent', async () => {
    // Signing a re-serialization is how both sides end up agreeing about a
    // payload and disagreeing about a hash, and every request 401s.
    const { reporter, sent } = reporterWith()
    await reporter.heartbeat()

    const { verifyRequest } = await import('@frontierjs/toolbelt/signature')
    const result = await verifyRequest({
      publicKey: MACHINE.publicKey, method: 'POST', path: '/servers/srv-1',
      body: sent[0].init.body, headers: sent[0].init.headers,
      now: Math.floor(Date.now() / 1000),
    })
    expect(result.ok).toBe(true)
  })

  test('a disk report is the shape cleanup.report parses', async () => {
    const { reporter, sent } = reporterWith({
      'docker system df': { stdout: JSON.stringify({ Type: 'Images', TotalCount: 12, Active: 3, Size: '4.13GB', Reclaimable: '2.5GB (60%)' }) + '\n' },
    })
    await reporter.reportDisk()

    const body = sent[0].body
    expect(sent[0].init.headers['x-service-method']).toBe('report')
    expect(body.server_id).toBe('srv-1')
    expect(body.images.total).toBe(12)
    // Docker has no byte mode for `system df`, so its human sizes are parsed —
    // a screen reading 4.13 bytes is the failure this covers. They are
    // decimal: a 1024 scale reads every disk several percent fuller than it is.
    expect(body.images.size_bytes).toBe(4_130_000_000)
    expect(body.images.reclaimable_bytes).toBe(2_500_000_000)
  })

  test('a disk report reads the lines a real daemon prints', async () => {
    // Captured from Docker 29.8, whose own API put the images at 13,808,647,133
    // bytes and the build cache at 46,774,088,368. `kB` is lowercase there.
    const { reporter, sent } = reporterWith({
      'docker system df': { stdout: [
        '{"Active":"28","Reclaimable":"3.303GB (23%)","Size":"13.81GB","TotalCount":"63","Type":"Images"}',
        '{"Active":"0","Reclaimable":"646.2MB (100%)","Size":"646.2MB","TotalCount":"48","Type":"Containers"}',
        '{"Active":"4","Reclaimable":"638.7MB (53%)","Size":"1.204GB","TotalCount":"13","Type":"Local Volumes"}',
        '{"Active":"0","Reclaimable":"45.94GB","Size":"46.77GB","TotalCount":"803","Type":"Build Cache"}',
      ].join('\n') + '\n' },
    })
    await reporter.reportDisk()

    const body = sent[0].body
    expect(body.images).toMatchObject({ total: 63, unused: 35, size_bytes: 13_810_000_000, reclaimable_bytes: 3_303_000_000 })
    expect(body.containers).toMatchObject({ running: 0, stopped: 48, reclaimable_bytes: 646_200_000 })
    expect(body.build_cache).toMatchObject({ size_bytes: 46_770_000_000, reclaimable_bytes: 45_940_000_000 })
    expect(Math.abs(body.images.size_bytes - 13_808_647_133) / 13_808_647_133).toBeLessThan(0.001)
  })

  test('a volume report reads the shapes a real daemon prints', async () => {
    // Captured from Docker 29.8. `volume ls` never computes a size and says
    // `N/A`; `volume inspect` answers an ARRAY on one line; `system df -v` is
    // where the size is. Read as the shapes this file used to imagine, every
    // volume reported 0 bytes and no mountpoint.
    const mount = '/var/snap/docker/common/var-lib-docker/volumes/tacc_vesselredis/_data'
    const { reporter, sent } = reporterWith({
      'docker volume ls':      { stdout: JSON.stringify({ Driver: 'local', Mountpoint: mount, Name: 'tacc_vesselredis', Scope: 'local', Size: 'N/A' }) + '\n' },
      'docker volume inspect': { stdout: JSON.stringify([{ CreatedAt: '2026-09-27T11:54:43-07:00', Driver: 'local', Mountpoint: mount, Name: 'tacc_vesselredis', Scope: 'local' }]) + '\n' },
      'docker system df':      { stdout: JSON.stringify({ Images: [], Containers: [], BuildCache: [],
        Volumes: [{ Driver: 'local', Links: '1', Mountpoint: mount, Name: 'tacc_vesselredis', Scope: 'local', Size: '612.4MB' }] }) + '\n' },
      'docker ps -a':          { stdout: 'tacc_redis_1\n' },
    })
    await reporter.reportVolumes()

    expect(sent[0].body.volumes).toEqual([{
      name: 'tacc_vesselredis', kind: 'volume', driver: 'local', mountpoint: mount, size_bytes: 612_400_000,
      in_use: true, containers: ['tacc_redis_1'], created_at: '2026-09-27T11:54:43-07:00',
    }])
  })

  // FJS-D1615: app data is a directory Docker never lists, and most of a disk.
  test('each app\'s data directory is a `bind` row, sized by du and held by the containers mounting it', async () => {
    const apps = mkdtempSync(join(tmpdir(), 'outpost-binds-'))
    mkdirSync(join(apps, 'ela', 'data'), { recursive: true })
    mkdirSync(join(apps, 'crm'))
    const run = async (argv) => {
      if (argv[0] === 'du') return { exitCode: 0, stdout: `8192\t${argv[2]}\n`, stderr: '' }
      if (argv[1] === 'ps') return { exitCode: 0, stdout: argv.includes(`volume=${apps}/ela/data`) ? 'fjs-ela\n' : '', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const [row, ...rest] = await createInspector({ run, appsDir: apps }).volumes()
    expect(rest).toEqual([])
    expect(row).toMatchObject({
      name: `${apps}/ela/data`, kind: 'bind', mountpoint: `${apps}/ela/data`, size_bytes: 8192, in_use: true, containers: ['fjs-ela'],
    })
  })

  test('a volume removed between the ls and its inspect is not reported', async () => {
    const run = async (argv) => {
      if (argv[2] === 'ls') return { exitCode: 0, stdout: '{"Name":"kept"}\n{"Name":"gone"}\n', stderr: '' }
      if (argv[2] === 'inspect') return argv[3] === 'gone'
        ? { exitCode: 1, stdout: '', stderr: 'no such volume' }
        : { exitCode: 0, stdout: '[{"Mountpoint":"/var/lib/docker/volumes/kept/_data"}]\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const rows = await createInspector({ run, appsDir: mkdtempSync(join(tmpdir(), 'outpost-binds-')) }).volumes()
    expect(rows.map(r => r.name)).toEqual(['kept'])
  })

  test('a data directory is removed only by its exact path, and never while a container holds it', async () => {
    const apps = mkdtempSync(join(tmpdir(), 'outpost-binds-'))
    for (const app of ['ela', 'crm']) mkdirSync(join(apps, app, 'data'), { recursive: true })
    const run = async (argv) => ({ exitCode: 0, stdout: argv[1] === 'ps' && argv.includes(`volume=${apps}/crm/data`) ? 'fjs-crm\n' : '', stderr: '' })
    const inspector = createInspector({ run, appsDir: apps })
    expect(await inspector.pruneVolumes([`${apps}/ela/data`, `${apps}/crm/data`])).toEqual({ removed: [`${apps}/ela/data`] })
    expect(existsSync(join(apps, 'ela', 'data'))).toBe(false)
    await expect(inspector.removeVolume(`${apps}/crm/data`)).rejects.toThrow('held by fjs-crm')
    expect(existsSync(join(apps, 'crm', 'data'))).toBe(true)
    // FJS-3849: removing a data directory joins the app's chain.
    const chained = []
    const watched = createInspector({ run, appsDir: apps, exclusive: (id, fn) => { chained.push(id); return fn() } })
    await watched.removeVolume(`${apps}/ela/data`).catch(() => {})
    expect(chained).toEqual(['ela'])
    // Anything else is a docker volume name, which `docker volume rm` refuses.
    const seen = []
    const docker = createInspector({ run: async (argv) => { seen.push(argv); return { exitCode: 1, stdout: '', stderr: 'no such volume' } }, appsDir: apps })
    await expect(docker.removeVolume(`${apps}/crm/../crm/data`)).rejects.toThrow('no such volume')
    expect(seen).toEqual([['docker', 'volume', 'rm', `${apps}/crm/../crm/data`]])
    expect(existsSync(join(apps, 'crm', 'data'))).toBe(true)
  })

  // FJS-3844: a failed `docker ps` read as "no holders" rm -rf'd a live app's data.
  test('a docker ps that fails is unknown: no data directory is removed, and the report says null', async () => {
    const apps = mkdtempSync(join(tmpdir(), 'outpost-binds-'))
    mkdirSync(join(apps, 'ela', 'data'), { recursive: true })
    const run = async (argv) => {
      if (argv[0] === 'du') return { exitCode: 0, stdout: `8192\t${argv[2]}\n`, stderr: '' }
      if (argv[1] === 'ps') return { exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const inspector = createInspector({ run, appsDir: apps })
    await expect(inspector.removeVolume(`${apps}/ela/data`)).rejects.toThrow('Cannot connect to the Docker daemon')
    expect(await inspector.pruneVolumes([`${apps}/ela/data`])).toEqual({ removed: [] })
    expect(existsSync(join(apps, 'ela', 'data'))).toBe(true)
    const [row] = await inspector.volumes()
    expect(row).toMatchObject({ name: `${apps}/ela/data`, in_use: null, containers: null })
  })

  // FJS-3854: `container prune` took a swap's kept-back container with it.
  test('a stopped-container sweep removes everything stopped but a _replaced', async () => {
    const seen = []
    const run = async (argv) => {
      seen.push(argv.join(' '))
      if (argv[1] === 'ps') return { exitCode: 0, stdout: 'aaa111\tfjs--acme-prod-web-app-1_replaced\nbbb222\told-thing\nccc333\tfjs--x_replaced-not\n', stderr: '' }
      if (argv[1] === 'rm') return { exitCode: 0, stdout: argv.slice(2).join('\n') + '\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const result = await createInspector({ run }).prune({ targets: ['stopped_containers'] })
    expect(seen).not.toContain('docker container prune -f')
    expect(seen).toContain('docker rm bbb222 ccc333')
    expect(result.removed.containers).toBe(2)
  })

  // FJS-4112: an app stopped by hand keeps its container; only an unlabelled stopped one goes.
  test('a stopped-container sweep keeps a container an App deploy labelled', async () => {
    const seen = []
    const run = async (argv) => {
      seen.push(argv.join(' '))
      if (argv[1] === 'ps') return { exitCode: 0, stdout: 'aaa111\tfjs--acme-prod-web-app-1\tapp-1\nbbb222\told-thing\t\n', stderr: '' }
      if (argv[1] === 'rm') return { exitCode: 0, stdout: argv.slice(2).join('\n') + '\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const result = await createInspector({ run }).prune({ targets: ['stopped_containers'] })
    expect(seen.find(c => c.startsWith('docker ps'))).toContain('fjs.app')
    expect(seen).toContain('docker rm bbb222')
    expect(result.removed.containers).toBe(1)
  })

  // FJS-4111: `image prune -a` took every unused image and `keepImages` was
  // never read, so a rollback to a locally built release could lose its bytes.
  describe('an unused-image sweep', () => {
    const LISTING = [
      'fjs-app\t5\tsha256:e5\t2026-11-05 10:00:00 -0700 MST',
      'fjs-app\t4\tsha256:e4\t2026-11-04 10:00:00 -0700 MST',
      'fjs-app\t3\tsha256:e3\t2026-11-03 10:00:00 -0700 MST',
      'fjs-app\t2\tsha256:e2\t2026-11-02 10:00:00 -0700 MST',
      'fjs-app\t1\tsha256:e1\t2026-11-01 10:00:00 -0700 MST',
      'fjs-other\t1\tsha256:o1\t2026-11-01 10:00:00 -0700 MST',
      '<none>\t<none>\tsha256:d1\t2026-10-01 10:00:00 -0700 MST',
    ].join('\n')

    const sweepWith = ({ listing = LISTING, used = 'sha256:e1\n', ps = { exitCode: 0, stdout: 'c1\n', stderr: '' } } = {}) => {
      const seen = []
      const run = async (argv) => {
        seen.push(argv.join(' '))
        if (argv[1] === 'ps') return ps
        if (argv[1] === 'inspect') return { exitCode: 0, stdout: used, stderr: '' }
        if (argv[1] === 'image' && argv[2] === 'ls') return { exitCode: 0, stdout: listing, stderr: '' }
        if (argv[1] === 'image' && argv[2] === 'rm')
          return { exitCode: 0, stdout: argv.slice(3).map(ref => `Untagged: ${ref}\nDeleted: sha256:${ref}\n`).join(''), stderr: '' }
        if (argv[1] === 'system' && argv[2] === 'df')
          return { exitCode: 0, stdout: JSON.stringify({ Type: 'Images', Size: seen.some(s => s.startsWith('docker image rm')) ? '1GB' : '3GB' }) + '\n', stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      return { seen, sweep: (args) => createInspector({ run }).prune(args) }
    }
    const removedBy = (seen) => seen.filter(s => s.startsWith('docker image rm ')).flatMap(s => s.slice('docker image rm '.length).split(' '))

    test('leaves the newest per repository and never a container\'s image', async () => {
      const { seen, sweep } = sweepWith()
      const result = await sweep({ targets: ['unused_images'], keepImages: 3 })
      expect(seen.some(s => /image prune.* -a/.test(s))).toBe(false)
      // e1 is past the window and a stopped container still holds it.
      expect(removedBy(seen)).toEqual(['fjs-app:2'])
      expect(result.removed.images).toBe(1)
      expect(result.freed_bytes).toBe(2_000_000_000)
    })

    test('a count of zero takes every unused image', async () => {
      const { seen, sweep } = sweepWith()
      await sweep({ targets: ['unused_images'], keepImages: 0 })
      expect(removedBy(seen).sort()).toEqual(['fjs-app:2', 'fjs-app:3', 'fjs-app:4', 'fjs-app:5', 'fjs-other:1'])
    })

    test('two tags on one image are one image, and both go together', async () => {
      const listing = [
        'fjs-app\t3\tsha256:same\t2026-11-03 10:00:00 -0700 MST',
        'fjs-app\t2\tsha256:same\t2026-11-03 10:00:00 -0700 MST',
        'fjs-app\t1\tsha256:old\t2026-11-01 10:00:00 -0700 MST',
      ].join('\n')
      const kept = sweepWith({ listing, used: '' })
      await kept.sweep({ targets: ['unused_images'], keepImages: 2 })
      expect(removedBy(kept.seen)).toEqual([])
      const none = sweepWith({ listing, used: '' })
      await none.sweep({ targets: ['unused_images'], keepImages: 1 })
      expect(removedBy(none.seen)).toEqual(['fjs-app:1'])
    })

    test('a machine whose containers cannot be read loses no image', async () => {
      const { seen, sweep } = sweepWith({ ps: { exitCode: 1, stdout: '', stderr: 'daemon busy' } })
      await sweep({ targets: ['unused_images'], keepImages: 0 })
      expect(removedBy(seen)).toEqual([])
    })

    test('a count missing or not a whole number refuses before anything is swept', async () => {
      for (const keepImages of [undefined, null, '3; rm', -1, 1.5]) {
        const { seen, sweep } = sweepWith()
        await expect(sweep({ targets: ['unused_images', 'build_cache'], keepImages })).rejects.toThrow(/keep_images/)
        expect(seen).toEqual([])
      }
    })

    test('a sweep without unused images needs no count', async () => {
      const { sweep } = sweepWith()
      await expect(sweep({ targets: ['build_cache'] })).resolves.toMatchObject({ removed: { images: 0 } })
    })

    test('dangling layers alone never reach the keep pass', async () => {
      const { seen, sweep } = sweepWith()
      await sweep({ targets: ['dangling_images'], keepImages: 3 })
      expect(seen).toEqual(['docker image prune -f'])
    })
  })

  test('a volume sweep names what the daemon deleted', async () => {
    // The block a real `docker volume prune -f` prints. Asked for `--format`
    // the same daemon exits 125 having removed nothing.
    const fake = fakeRunner({
      'docker volume prune': { stdout: 'Deleted Volumes:\npg-old\ncache-tmp\n\nTotal reclaimed space: 12.3kB\n' },
    })
    const result = await createInspector({ run: fake.run }).prune({ targets: ['unused_volumes'] })
    expect(result.volumes).toEqual(['pg-old', 'cache-tmp'])
    expect(result.freed_bytes).toBe(12_300)
    expect(fake.calls[0]).toEqual(['docker', 'volume', 'prune', '-f'])
  })

  test('a control plane that is down does not take the Outpost with it', async () => {
    const doFetch = async () => new Response('nope', { status: 502 })
    const warned  = []
    const reporter = createReporter(CONFIG, {
      inspector: createInspector({ run: fakeRunner().run }),
      fetch: doFetch, log: { warn: (m) => warned.push(m) },
    })
    const stop = reporter.start()
    await new Promise(r => setTimeout(r, 20))
    stop()
    // The machine still has containers to run; the next tick is the recovery.
    expect(warned.length).toBeGreaterThan(0)
    expect(warned.join(' ')).toContain('502')
  })

  // FJS-3557: the volume report is one docker call per volume and takes
  // minutes on a box with a hundred of them; the disk report queued behind it.
  test('a slow volume report does not hold the disk report back', async () => {
    const posted = []
    const doFetch = async (url) => { posted.push(new URL(url).pathname); return Response.json({ ok: true }) }
    const reporter = createReporter(CONFIG, {
      inspector: { volumes: () => new Promise(() => {}), disk: async () => ({ images: { total: 1 } }) },
      fetch: doFetch, log: { warn: () => {} },
    })
    const stop = reporter.start()
    await new Promise(r => setTimeout(r, 50))
    stop()
    expect(posted).toContain('/maintenanceRuns')
  })

  test('a volume walk longer than the interval is not started again beside itself', async () => {
    let walks = 0
    const reporter = createReporter({ ...CONFIG, reportMs: 5 }, {
      inspector: { volumes: () => { walks++; return new Promise(() => {}) }, disk: async () => ({}) },
      fetch: async () => Response.json({ ok: true }), log: { warn: () => {} },
    })
    const stop = reporter.start()
    await new Promise(r => setTimeout(r, 50))
    stop()
    expect(walks).toBe(1)
  })
})

// ─── what the machine feels like ────────────────────────────────────────────
//
// Every reading here is PAIRED with the wrong answer somebody writes first,
// asserted to differ: a CPU percentage is a delta and reads as a number either
// way, a memory percentage off MemFree reads as a busy machine, and a disk
// percentage off `bfree` disagrees with the `df` printed on the box by exactly
// the root reserve. None of the three fails loudly.

/** `/proc` and `statfs` as canned text, so a reading can be asserted rather
 *  than compared to whatever the test machine happens to be doing. */
function fakeOs({ stat = [], meminfo = '', loadavg = '', statfs, cgroup = null, apps = null } = {}) {
  const reads = []
  const stats = [...stat]
  const readText = async (path) => {
    reads.push(path)
    if (path === '/proc/stat')     return stats.length > 1 ? stats.shift() : stats[0]
    if (path === '/proc/meminfo')  return meminfo
    if (path === '/proc/loadavg')  return loadavg
    // `cgroup` is { 'system.slice/docker.service': anonBytes, ... } under the v2 root.
    const unit = /^\/sys\/fs\/cgroup\/(.+)\/memory\.stat$/.exec(path)?.[1]
    if (cgroup && unit in cgroup) return `file 4096\nanon ${cgroup[unit]}\nkernel 12\n`
    throw new Error(`unexpected read ${path}`)
  }
  // Never the real /sys: an unset tree is a box with no cgroup v2.
  const readDir = async (path) => {
    const parent = path.replace('/sys/fs/cgroup/', '')
    if (!cgroup) throw new Error('ENOENT')
    return Object.keys(cgroup).filter(k => k.startsWith(`${parent}/`)).map(k => k.slice(parent.length + 1))
  }
  return { reads, vitals: createVitals({ readText, statfs, readDir, apps, sampleMs: 0 }) }
}

const STAT_A = 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 2 3 4 5\n'
// 100 more user, 100 more system, 600 more idle, 200 more iowait.
const STAT_B = 'cpu  200 0 200 1400 200 0 0 0 0 0\ncpu0 1 2 3 4 5\n'
// Total climbed, idle fell — the shape a counter reset caught mid-climb leaves.
const STAT_C = 'cpu  1000 0 1000 700 0 0 0 0 0 0\ncpu0 1 2 3 4 5\n'
const MEMINFO = 'MemTotal:       1000 kB\nMemFree:         100 kB\nMemAvailable:    250 kB\n'
const LOADAVG = '0.31 0.20 0.10 1/234 5678\n'
const STATFS  = async () => ({ blocks: 100, bfree: 20, bavail: 10 })

describe('what the machine feels like', () => {

  test('cpu is the delta between two samples, and iowait is idle', async () => {
    const { vitals } = fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    const health = await vitals.read()
    // 1000 jiffies passed, 800 of them idle. Counting the 200 iowait as busy
    // would answer 40 and report every machine copying a file as saturated.
    expect(health.cpu).toBe(20)
  })

  test('the first read makes its own window; the second reuses the first', async () => {
    // `/proc/stat` is cumulative since boot, so one read is not a rate. Without
    // the second sample the first heartbeat carries no CPU at all — thirty
    // seconds of every freshly booted machine drawing two bars instead of three.
    const { vitals, reads } = fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    await vitals.read()
    expect(reads.filter(p => p === '/proc/stat').length).toBe(2)

    await vitals.read()
    expect(reads.filter(p => p === '/proc/stat').length).toBe(3)
  })

  test('memory is MemAvailable, not MemFree', async () => {
    const { vitals } = fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    // Page cache is memory the kernel hands back on demand. MemFree answers 90
    // here and reports every warm machine as nearly out.
    expect((await vitals.read()).memory).toBe(75)
  })

  test('disk is df arithmetic — the root reserve is neither free nor available', async () => {
    const { vitals } = fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    // used 80 over used + bavail 90. `1 - bfree/blocks` answers 80 and
    // disagrees with the `df` printed on the machine by the whole reserve.
    expect((await vitals.read()).disk).toBe(88.89)
  })

  test('load rides along unkept — a number to look at, not one to threshold', async () => {
    // Basecamp keeps cpu, memory and disk as series; anything else lands in
    // `Server.health` and is read on the server's own screen. Load is here
    // because it is not comparable between machines without a core count.
    const { vitals } = fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    expect((await vitals.read()).load).toBe(0.31)
  })

  test('a reading that cannot be taken is absent, not zero', async () => {
    const { vitals } = fakeOs({
      stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG,
      statfs: async () => { throw new Error('ENOSYS') },
    })
    const health = await vitals.read()
    // A machine whose disk cannot be read and a disk at 0% are different facts,
    // and the second is a fleet screen that looks healthy.
    expect('disk' in health).toBe(false)
    expect(health.cpu).toBe(20)
    expect(health.memory).toBe(75)
  })

  // ─── where the memory went (FJS-D1824) ────────────────────────────────────
  // MEMINFO is 1000 kB total and 250 kB available, so 750 kB used.
  const ID = 'a'.repeat(64)
  const CGROUP = {
    [`system.slice/docker-${ID}.scope`]: 100 * 1024,
    'system.slice/docker.service':        200 * 1024,
    'system.slice/caddy-api.service':      50 * 1024,
    'system.slice/outpost.service':        40 * 1024,
    'system.slice/basecamp-litestream.service': 10 * 1024,
    'system.slice/fwupd.service':          20 * 1024,
    'user.slice': 30 * 1024,
    'init.scope': 10 * 1024,
  }
  const breakdownOf = async (os) => (await fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS, ...os }).vitals.read()).memory_breakdown

  test('memory is broken down per unit and grouped, an app by its container\'s App', async () => {
    const b = await breakdownOf({ cgroup: CGROUP, apps: async () => new Map([[ID, 'app_1']]) })
    const row = unit => b.rows.find(r => r.unit === unit)
    expect(row(`docker-${ID}.scope`)).toEqual({ group: 'apps', unit: `docker-${ID}.scope`, bytes: 100 * 1024, app_id: 'app_1' })
    expect(row('docker.service').group).toBe('runtime')
    expect(row('caddy-api.service').group).toBe('runtime')
    expect(row('outpost.service').group).toBe('outpost')
    expect(row('basecamp-litestream.service').group).toBe('outpost')
    expect(['fwupd.service', 'user.slice', 'init.scope'].map(u => row(u).group)).toEqual(['os', 'os', 'os'])
    expect(b.rows[0].bytes).toBe(200 * 1024)   // largest first, kernel last
    expect(b.rows.at(-1).group).toBe('kernel')
  })

  test('kernel is the headline\'s used less the units\' sum, so the table adds up to the bar', async () => {
    const b = await breakdownOf({ cgroup: CGROUP })
    const units = b.rows.filter(r => r.group !== 'kernel').reduce((n, r) => n + r.bytes, 0)
    expect(b.used_bytes).toBe(750 * 1024)
    expect(b.rows.at(-1).bytes).toBe(750 * 1024 - units)
    expect(b.rows.reduce((n, r) => n + r.bytes, 0)).toBe(b.used_bytes)
    // A container with no App to name it is still counted, under its scope.
    expect(b.rows.find(r => r.group === 'apps').app_id).toBeUndefined()
  })

  test('no cgroup tree is an absent breakdown, and the other readings still land', async () => {
    const health = await fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS }).vitals.read()
    expect('memory_breakdown' in health).toBe(false)
    expect(health.memory).toBe(75)
  })

  test('a unit that cannot be read is left out, not zero', async () => {
    const readText = async (path) => {
      if (path === '/proc/meminfo') return MEMINFO
      if (path.includes('docker.service')) throw new Error('EACCES')
      if (path.endsWith('memory.stat')) return 'anon 2048\n'
      throw new Error('unexpected')
    }
    const vitals = createVitals({ readText, statfs: STATFS, sampleMs: 0, readDir: async () => ['docker.service', 'fwupd.service'] })
    const b = (await vitals.read()).memory_breakdown
    expect(b.rows.map(r => r.unit)).not.toContain('docker.service')
    expect(b.rows.find(r => r.unit === 'fwupd.service').bytes).toBe(2048)
  })

  test('a counter that went backwards is a reboot, and no reading at all', async () => {
    const { vitals } = fakeOs({ stat: [STAT_B, STAT_A], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    const health = await vitals.read()
    expect('cpu' in health).toBe(false)
    // The others still land — a bad CPU window is not a bad heartbeat.
    expect(health.memory).toBe(75)
  })

  test('idle falling while total climbs is not a reading either', async () => {
    // The half `total > 0` cannot see: a reset caught mid-climb leaves both
    // counters moving and the arithmetic answers 105.88%, which every consumer
    // takes for a saturated machine.
    const { vitals } = fakeOs({ stat: [STAT_A, STAT_C], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    expect('cpu' in (await vitals.read())).toBe(false)
  })

  test('two reads inside one jiffy are not a window', async () => {
    const { vitals } = fakeOs({ stat: [STAT_A], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    expect('cpu' in (await vitals.read())).toBe(false)
  })

  test('the heartbeat carries the three keys basecamp keeps as series', async () => {
    // `domain/host/server-metrics.ts`'s KEPT list is `cpu`/`memory`/`disk`, and for as
    // long as this reporter sent `load` and `memory` two of the three series
    // were never written and the card drew one bar (`FJS-1027`).
    const sent = []
    const { vitals } = fakeOs({ stat: [STAT_A, STAT_B], meminfo: MEMINFO, loadavg: LOADAVG, statfs: STATFS })
    const reporter = createReporter(CONFIG, {
      inspector: createInspector({ run: fakeRunner().run }),
      fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}', { status: 200 }) },
      log: { warn() {} },
      vitals,
    })
    await reporter.heartbeat()
    expect(sent[0].health).toEqual({ cpu: 20, memory: 75, disk: 88.89, load: 0.31 })
  })
})

describe('it refuses to start half-configured', () => {
  test('the three values with no safe default are named together', () => {
    expect(() => readConfig({})).toThrow(/OUTPOST_SERVER_ID, OUTPOST_SIGNING_KEY, OUTPOST_HUB_KEY, BASECAMP_URL, OUTPOST_TLS_CERT, OUTPOST_TLS_KEY/)
  })

  const required = {
    OUTPOST_SERVER_ID: 'srv-9', OUTPOST_SIGNING_KEY: 'k', OUTPOST_HUB_KEY: 'h', BASECAMP_URL: 'https://bc.test/',
    OUTPOST_TLS_CERT: '/etc/outpost/outpost.crt', OUTPOST_TLS_KEY: '/etc/outpost/outpost.key',
  }

  test('a stated port and URL win over the defaults', () => {
    const config = readConfig({ ...required, OUTPOST_PORT: '7180' })
    expect(config.port).toBe(7180)
    // The trailing slash goes, or every path is built with a double one.
    expect(config.basecampUrl).toBe('https://bc.test')
    expect(config.publicUrl).toBe('https://localhost:7180')
  })

  // Basecamp's Servers page shows this, and a box running 0.1.3 reported 0.1.0.
  test('the version is the running package, and the env cannot override it', () => {
    expect(readConfig({ ...required, OUTPOST_VERSION: '9.9.9' }).version).toBe(pkg.version)
  })

  // Basecamp registers no target for a plain-http URL, so this machine would
  // heartbeat as online and refuse to exist for every deploy (FJS-1603).
  test('a public URL that is not https is refused', () => {
    expect(() => readConfig({ ...required, OUTPOST_PUBLIC_URL: 'http://203.0.113.7:8180' }))
      .toThrow(/OUTPOST_PUBLIC_URL must be https/)
  })
})

describe('a deploy key per app (FJS-D1555)', () => {
  const freshDir = () => mkdtempSync(join(tmpdir(), 'outpost-keys-'))
  const GIT = { kind: 'git', repo: 'git@github.com:acme/private.git', branch: 'main' }
  const keygens = (fake) => fake.calls.filter(c => c[0] === 'ssh-keygen')

  test('is made once, 0600, and read on every ask after', async () => {
    // A regenerated key fails every clone of a repository that trusted it.
    const dir  = freshDir()
    const fake = fakeRunner()
    const first  = await ensureDeployKey(dir, 'app-1', { run: fake.run })
    const second = await ensureDeployKey(dir, 'app-1', { run: fake.run })

    expect(keygens(fake)).toEqual([['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'fjs-app-1', '-f', join(dir, 'app-1')]])
    expect(first).toEqual({ keyPath: join(dir, 'app-1'), publicKey: 'ssh-ed25519 AAAAC3fake fjs-app-1' })
    expect(second).toEqual(first)
    expect(statSync(join(dir, 'app-1')).mode & 0o777).toBe(0o600)
  })

  test('a private half with no public half is read, never replaced', async () => {
    const dir = freshDir()
    writeFileSync(join(dir, 'app-1'), 'kept\n', { mode: 0o600 })
    const fake = fakeRunner({ 'ssh-keygen -y -f': { stdout: 'ssh-ed25519 AAAAderived fjs-app-1\n' } })
    const key  = await ensureDeployKey(dir, 'app-1', { run: fake.run })

    expect(keygens(fake)).toEqual([['ssh-keygen', '-y', '-f', join(dir, 'app-1')]])
    expect(key.publicKey).toBe('ssh-ed25519 AAAAderived fjs-app-1')
    expect(readFileSync(join(dir, 'app-1'), 'utf8')).toBe('kept\n')
  })

  test('listDeployKeys answers the public halves and nothing else', async () => {
    const dir  = freshDir()
    const fake = fakeRunner()
    await ensureDeployKey(dir, 'b-app', { run: fake.run })
    await ensureDeployKey(dir, 'a-app', { run: fake.run })

    expect(listDeployKeys(dir)).toEqual([
      { app_id: 'a-app', public_key: 'ssh-ed25519 AAAAC3fake fjs-a-app' },
      { app_id: 'b-app', public_key: 'ssh-ed25519 AAAAC3fake fjs-b-app' },
    ])
    expect(listDeployKeys(join(dir, 'nothing-here'))).toEqual([])
  })

  test('the heartbeat carries deploy_keys, and never a private half', async () => {
    const dir = freshDir()
    await ensureDeployKey(dir, 'app-1', { run: fakeRunner().run })
    const sent = []
    const reporter = createReporter({ ...CONFIG, deployKeyDir: dir }, {
      inspector: createInspector({ run: fakeRunner().run }), log: { warn() {} },
      fetch: async (url, init) => { sent.push(init.body); return new Response('{}', { status: 200 }) },
    })
    await reporter.heartbeat()

    expect(JSON.parse(sent[0]).deploy_keys).toEqual([{ app_id: 'app-1', public_key: 'ssh-ed25519 AAAAC3fake fjs-app-1' }])
    // The private half sits in the same directory the heartbeat lists.
    expect(readFileSync(join(dir, 'app-1'), 'utf8')).toContain('PRIVATE')
    expect(sent[0]).not.toContain('PRIVATE')
  })

  describe('POST /deploy-key', () => {
    const serverFor = () => {
      const fake   = fakeRunner()
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, deployKeyDir: freshDir() }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      return { fake, server }
    }

    test('answers the public half, made on the first ask', async () => {
      const { fake, server } = serverFor()
      const res = await send(server, 'POST', '/deploy-key', { app_id: 'app-9' })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ app_id: 'app-9', public_key: 'ssh-ed25519 AAAAC3fake fjs-app-9' })
      await send(server, 'POST', '/deploy-key', { app_id: 'app-9' })
      expect(keygens(fake)).toHaveLength(1)
    })

    test.each(['../etc', 'a/b', '.hidden', '', 'a b', undefined])('refuses an app_id of %j before anything runs', async (appId) => {
      const { fake, server } = serverFor()
      const res = await send(server, 'POST', '/deploy-key', { app_id: appId })

      expect(res.status).toBe(500)
      expect(fake.calls).toHaveLength(0)
    })

    test('is signed like every other route', async () => {
      const { server } = serverFor()
      expect((await send(server, 'POST', '/deploy-key', { app_id: 'app-9' }, { key: null })).status).toBe(401)
    })
  })

  describe('a build clones with the key and builds with the App\'s Dockerfile', () => {
    // What fli make:deploy writes: a file that installs from deploy/generated/.
    const SCAFFOLDED = 'FROM oven/bun\n# deploy/generated/ is written by a laptop\nCOPY deploy/generated/ ./deploy/generated/\n'
    const buildWith = async (source, { layout = [], deployDockerfile = SCAFFOLDED, rootDockerfile = null, files = {} } = {}) => {
      const workDir = mkdtempSync(join(tmpdir(), 'outpost-build-'))
      const keyDir  = freshDir()
      for (const path of layout) mkdirSync(join(workDir, 'app-1', path), { recursive: true })
      for (const [path, text] of Object.entries(files)) writeFileSync(join(workDir, 'app-1', path), text)
      if (layout.includes('deploy')) writeFileSync(join(workDir, 'app-1', 'deploy', 'Dockerfile'), deployDockerfile)
      mkdirSync(join(workDir, 'app-1', source.path ?? ''), { recursive: true })
      if (rootDockerfile) writeFileSync(join(workDir, 'app-1', 'Dockerfile'), rootDockerfile)
      const fake = fakeRunner({ 'docker image inspect': { stdout: DIGEST + '\n' }, 'test -d': { exitCode: 1 }, 'git -C': { stdout: 'c0ffee\n' } })
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir, deployKeyDir: keyDir }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      const res = await send(server, 'POST', '/build', { app_id: 'app-1', source, image: 'x' })
      const argv  = fake.calls.map(c => c.join(' '))
      const build = argv.find(c => c.startsWith('docker build'))
      return { res, body: await res.json(), argv, build, fake, workDir, keyDir }
    }

    test('every git names the app\'s key and cannot prompt', async () => {
      const { res, fake, keyDir } = await buildWith(GIT, { rootDockerfile: 'FROM oven/bun\n' })
      expect(res.status).toBe(200)

      const gits = fake.calls.map((c, i) => [c, fake.calls.opts[i]]).filter(([c]) => c[0] === 'git')
      expect(gits.length).toBeGreaterThan(1)
      for (const [, opts] of gits) {
        expect(opts.env.GIT_SSH_COMMAND).toBe(`ssh -i '${join(keyDir, 'app-1')}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`)
        expect(opts.env.GIT_TERMINAL_PROMPT).toBe('0')
      }
      // Made before the clone, or a first build of a private repository fails.
      const at = (pred) => fake.calls.findIndex(pred)
      expect(at(c => c[0] === 'ssh-keygen')).toBeLessThan(at(c => c[1] === 'clone'))
    })

    test('a stored Dockerfile is written into the context and built with -f', async () => {
      const content = 'FROM oven/bun:1\nRUN echo stored\n'
      const { res, body, build, workDir } = await buildWith({ ...GIT, path: 'web', dockerfile: content }, { layout: ['web/deploy'] })

      expect(res.status).toBe(200)
      expect(body.dockerfile).toBe('Dockerfile.basecamp')
      expect(readFileSync(join(workDir, 'app-1', 'web', 'Dockerfile.basecamp'), 'utf8')).toBe(content)
      expect(build).toBe(`docker build -t x -f ${workDir}/app-1/web/Dockerfile.basecamp ${workDir}/app-1/web`)
    })

    test('with none stored, deploy/Dockerfile is used when the checkout has one', async () => {
      const { res, body, build, workDir } = await buildWith({ ...GIT, dockerfile: '  \n' }, { layout: ['deploy', 'deploy/generated'] })

      expect(res.status).toBe(200)
      expect(body.dockerfile).toBe('deploy/Dockerfile')
      expect(build).toBe(`docker build -t x -f ${workDir}/app-1/deploy/Dockerfile ${workDir}/app-1`)
    })

    test('with neither, the root Dockerfile, named by no -f', async () => {
      const { body, build, workDir } = await buildWith(GIT, { rootDockerfile: 'FROM oven/bun\n' })
      expect(body.dockerfile).toBe('Dockerfile')
      expect(build).toBe(`docker build -t x ${workDir}/app-1`)
    })

    test('with none stored and none committed, the build is refused by name before docker build', async () => {
      // A blank seed from a repository Basecamp could not read (FJS-D1570).
      const { res, body, build } = await buildWith(GIT)
      expect(res.status).toBe(500)
      expect(body.error).toContain('the clone has no deploy/Dockerfile or Dockerfile')
      expect(body.error).toContain('store a Dockerfile on the App')
      expect(build).toBeUndefined()

      const sub = await buildWith({ ...GIT, path: 'web' }, { layout: ['web'] })
      expect(sub.body.error).toContain('under web')
    })

    test('a Dockerfile installing from deploy/generated/ with none in the clone is refused before docker build, naming the two ways out', async () => {
      // FJS-D942: its dependencies are link:, and nothing on this machine holds them.
      const { res, body, build } = await buildWith(GIT, { layout: ['deploy'] })

      expect(res.status).toBe(500)
      expect(body.error).toContain('deploy/Dockerfile installs from deploy/generated/')
      expect(body.error).toContain('fli basecamp:deploy --app')
      expect(body.error).toContain('store a Dockerfile on the App')
      expect(body.error).not.toContain('commit')
      expect(build).toBeUndefined()
    })

    test('a clone that links nothing gets deploy/generated/ written from its own manifest and lockfile, then builds', async () => {
      // FJS-4066: dependencies from a registry or a tarball URL need no workspace.
      const manifest = { name: 'kapp', dependencies: { '@frontierjs/junction': 'https://packages.frontierjs.com/j.tgz', hono: '^4.0.0' } }
      const { res, build, workDir } = await buildWith(GIT, { layout: ['deploy'], files: { 'package.json': JSON.stringify(manifest), 'bun.lock': 'LOCK' } })

      expect(res.status).toBe(200)
      expect(build).toContain('-f ')
      expect(JSON.parse(readFileSync(join(workDir, 'app-1', 'deploy/generated/app-manifest.json'), 'utf8'))).toEqual(manifest)
      expect(readFileSync(join(workDir, 'app-1', 'deploy/generated/bun.lock'), 'utf8')).toBe('LOCK')
    })

    test('a clone whose manifest links a package is refused naming it, and nothing is written', async () => {
      const manifest = { dependencies: { '@frontierjs/junction': 'link:@frontierjs/junction' }, devDependencies: { x: 'workspace:*' } }
      const { res, body, build, workDir } = await buildWith(GIT, { layout: ['deploy'], files: { 'package.json': JSON.stringify(manifest) } })

      expect(res.status).toBe(500)
      expect(body.error).toContain('cannot make: @frontierjs/junction, x are linked')
      expect(body.error).toContain('fli basecamp:deploy --app')
      expect(existsSync(join(workDir, 'app-1', 'deploy/generated'))).toBe(false)
      expect(build).toBeUndefined()
    })

    test('a deploy/Dockerfile that installs from the repository builds with no deploy/generated/', async () => {
      // A plain repository's own file for the folder it sits in (FJS-D1560).
      const { res, body, build } = await buildWith(GIT, { layout: ['deploy'], deployDockerfile: 'FROM oven/bun\nCOPY . .\n' })
      expect(res.status).toBe(200)
      expect(body.dockerfile).toBe('deploy/Dockerfile')
      expect(build).toContain('-f ')
    })

    test('a stored Dockerfile is read by the same rule: refused when it installs from deploy/generated/, built when it does not', async () => {
      const own = await buildWith({ ...GIT, dockerfile: 'FROM oven/bun\n' }, { layout: ['deploy'] })
      expect(own.res.status).toBe(200)
      expect(own.body.dockerfile).toBe('Dockerfile.basecamp')

      const imported = await buildWith({ ...GIT, dockerfile: SCAFFOLDED }, { layout: ['deploy'] })
      expect(imported.res.status).toBe(500)
      expect(imported.body.error).toContain('Dockerfile.basecamp installs from deploy/generated/')
      expect(imported.build).toBeUndefined()
    })

    test('needsGenerated reads the Dockerfile, and a comment does not count', async () => {
      const { needsGenerated } = await import('../src/dockerfile.js')
      expect(needsGenerated(SCAFFOLDED)).toBe(true)
      expect(needsGenerated('RUN cp deploy/generated/app-manifest.json package.json\n')).toBe(true)
      expect(needsGenerated('FROM oven/bun\n# deploy/generated/ is not used here\nCOPY . .\n')).toBe(false)
      expect(needsGenerated('')).toBe(false)
      expect(needsGenerated(null)).toBe(false)
    })

    test('exposedPort is the last EXPOSE, its first port, and null when none says', async () => {
      const { exposedPort } = await import('../src/dockerfile.js')
      expect(exposedPort('FROM oven/bun\nEXPOSE 3000\n')).toBe(3000)
      expect(exposedPort('EXPOSE 3000\n  expose 8080/tcp 8443\n')).toBe(8080)
      expect(exposedPort('EXPOSE 80 443\n')).toBe(80)
      expect(exposedPort('# EXPOSE 3000\nFROM busybox\n')).toBeNull()
      expect(exposedPort('EXPOSE 3000\nEXPOSE $PORT\n')).toBeNull()
      expect(exposedPort('EXPOSE 70000\n')).toBeNull()
      expect(exposedPort('')).toBeNull()
      expect(exposedPort(null)).toBeNull()
    })

    test('the build answers the port the file it built with exposes', async () => {
      const own = await buildWith({ ...GIT, dockerfile: 'FROM busybox\nEXPOSE 8080\n' }, { layout: ['deploy'] })
      expect(own.res.status).toBe(200)
      expect(own.body).toMatchObject({ dockerfile: 'Dockerfile.basecamp', exposed_port: 8080 })
      // No stored copy: the clone's deploy/Dockerfile, read by the same rule.
      const clone = await buildWith(GIT, { layout: ['deploy'], deployDockerfile: 'FROM busybox\nEXPOSE 80 443\n' })
      expect(clone.body).toMatchObject({ dockerfile: 'deploy/Dockerfile', exposed_port: 80 })
      const silent = await buildWith(GIT, { layout: ['deploy'], deployDockerfile: 'FROM busybox\n' })
      expect(silent.body.exposed_port).toBeNull()
    })

    test('an app_id that is not a plain name builds nothing', async () => {
      const fake   = fakeRunner()
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, deployKeyDir: freshDir() }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      const res = await send(server, 'POST', '/build', { app_id: '../x', source: GIT, image: 'x' })
      expect(res.status).toBe(500)
      expect(fake.calls).toHaveLength(0)
    })
  })
  describe('POST /source/file reads one file off the clone', () => {
    const cloneFor = () => {
      const workDir = mkdtempSync(join(tmpdir(), 'outpost-src-'))
      mkdirSync(join(workDir, 'app-1', '.git'), { recursive: true })
      mkdirSync(join(workDir, 'app-1', 'deploy'))
      writeFileSync(join(workDir, 'app-1', 'deploy', 'Dockerfile'), 'FROM oven/bun\n')
      const fake   = fakeRunner()
      const server = createOutpostServer(CONFIG, {
        docker: createDocker({ appsDir: APPS, health: FAST, run: fake.run, workDir, deployKeyDir: freshDir() }), inspector: createInspector({ run: fake.run }),
        log: { warn() {}, error() {} },
      })
      return { workDir, server, fake }
    }

    test('answers the file, and null for one the clone lacks', async () => {
      const { server } = cloneFor()
      const res = await send(server, 'POST', '/source/file', { app_id: 'app-1', path: 'deploy/Dockerfile' })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ path: 'deploy/Dockerfile', content: 'FROM oven/bun\n' })
      expect(await (await send(server, 'POST', '/source/file', { app_id: 'app-1', path: 'Dockerfile' })).json())
        .toEqual({ path: 'Dockerfile', content: null })
    })

    test.each(['../app-2/Dockerfile', '/etc/passwd', 'deploy/../../x', '.git/config'])('refuses a path of %j', async (path) => {
      const { server } = cloneFor()
      const res = await send(server, 'POST', '/source/file', { app_id: 'app-1', path })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('source path')
    })

    test('refuses a symlink in the checkout that leads outside it', async () => {
      // The repository's own code planted it; the path names a plain file.
      const { workDir, server } = cloneFor()
      writeFileSync(join(workDir, 'secret'), 'ENCRYPTION_KEY=x\n')
      symlinkSync(join(workDir, 'secret'), join(workDir, 'app-1', 'Dockerfile'))
      const res  = await send(server, 'POST', '/source/file', { app_id: 'app-1', path: 'Dockerfile' })
      const body = await res.json()
      expect(res.status).toBe(500)
      expect(body.error).toContain('outside the clone')
      expect(JSON.stringify(body)).not.toContain('ENCRYPTION_KEY')
    })

    test('an app with no clone here says it has not been built on this machine', async () => {
      const { server } = cloneFor()
      const res = await send(server, 'POST', '/source/file', { app_id: 'app-2', path: 'Dockerfile' })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('has not been built on this machine')
    })

    test('refuses a file over 64 KB', async () => {
      const { workDir, server } = cloneFor()
      writeFileSync(join(workDir, 'app-1', 'Dockerfile'), 'x'.repeat(64 * 1024 + 1))
      const res = await send(server, 'POST', '/source/file', { app_id: 'app-1', path: 'Dockerfile' })
      expect(res.status).toBe(500)
      expect((await res.json()).error).toContain('limit')
    })
  })
})

describe('the command port certificate', () => {
  // Basecamp pins the certificate it was handed at enrollment, so a restart
  // that minted a new one would cut the machine off from every command.
  test('is made once and kept across restarts', () => {
    const dir   = mkdtempSync(join(tmpdir(), 'outpost-cert-'))
    const first = ensureCert(dir)
    expect(first.cert).toStartWith('-----BEGIN CERTIFICATE-----')
    expect(statSync(first.keyPath).mode & 0o777).toBe(0o600)
    expect(ensureCert(dir).cert).toBe(first.cert)
  })
})

// ─── /replicate ───────────────────────────────────────────────────────────────
// The machine's Litestream config is Basecamp's list, rewritten whole, each app
// with its own key (FJS-D1505).

describe('/replicate — every app this machine replicates, each with its own key', () => {
  const entry = (app_id, over = {}) => ({
    app_id, bucket: 'frontier', path: `apps/${app_id}`, endpoint: 'https://s3.us-west-000.backblazeb2.com',
    region: 'us-west-000', access_key_id: `K-${app_id}`, secret_access_key: `S-${app_id}`, ...over,
  })
  const replicating = (answers = {}, { hostDb = null, present = ['ela', 'crm'] } = {}) => {
    const dir        = mkdtempSync(join(tmpdir(), 'outpost-replicate-'))
    const configPath = join(dir, 'basecamp', 'litestream.yml')
    const appsDir    = join(dir, 'apps')
    for (const app of present) mkdirSync(join(appsDir, app, 'data'), { recursive: true })
    const runner     = fakeRunner(answers)
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir, run: runner.run }), inspector: createInspector({ run: runner.run }),
      replicator: createReplicator({ run: runner.run, configPath, appsDir, metaDir: '/var/lib/litestream', hostDb }),
      log: { warn() {}, error() {} },
    })
    return { server, calls: runner.calls, configPath, appsDir }
  }
  const replicate = async (server, body) => {
    const res = await send(server, 'POST', '/replicate', body)
    return { status: res.status, body: await res.json() }
  }

  test('writes each app\'s data directory with its own key and meta-dir outside it, 0600, and restarts the unit', async () => {
    const { server, calls, configPath, appsDir } = replicating()
    const { status, body } = await replicate(server, { replicas: [entry('ela')] })
    expect(status).toBe(200)
    expect(body).toEqual({ replicating: ['ela'], skipped: [] })
    const yml = readFileSync(configPath, 'utf8')
    expect(yml).toContain(`  - dir: ${appsDir}/ela/data\n`)
    expect(yml).toContain('    meta-dir: "/var/lib/litestream/ela"\n')
    expect(yml).toContain('        access-key-id: "K-ela"\n')
    expect(yml).toContain('        path: "apps/ela"\n')
    expect(statSync(configPath).mode & 0o777).toBe(0o600)
    expect(yml).toContain('socket:\n  enabled: true\n  path: "/run/litestream/litestream.sock"\n')
    expect(calls.at(-1)).toEqual(['systemctl', 'restart', 'basecamp-litestream.service'])
  })

  test('the list replaces the last one: an app left out has no entry and no key here', async () => {
    const { server, configPath } = replicating()
    await replicate(server, { replicas: [entry('ela'), entry('crm')] })
    expect(readFileSync(configPath, 'utf8')).toContain('K-crm')
    await replicate(server, { replicas: [entry('ela')] })
    expect(readFileSync(configPath, 'utf8')).not.toContain('K-crm')
    await replicate(server, { replicas: [], clear: true })
    expect(readFileSync(configPath, 'utf8')).toContain('dbs: []')
  })

  // FJS-4109: a re-enrolled machine's hub knows none of its apps and sends [] unasked.
  test('a list that would empty a config holding entries is refused unless it states clear', async () => {
    const { server, calls, configPath } = replicating()
    await replicate(server, { replicas: [entry('ela'), entry('crm')] })
    const restarts = () => calls.filter(c => c[1] === 'restart').length
    const before   = restarts()

    for (const body of [{ replicas: [] }, { replicas: [], clear: 'yes' }, { replicas: [entry('gone')] }]) {
      const refused = await replicate(server, body)
      expect(refused.status).toBe(500)
      expect(JSON.stringify(refused.body)).toContain('ela, crm')
      expect(readFileSync(configPath, 'utf8')).toContain('K-crm')
      expect(restarts()).toBe(before)
    }

    expect((await replicate(server, { replicas: [], clear: true })).status).toBe(200)
    expect(readFileSync(configPath, 'utf8')).not.toContain('K-ela')
    expect(restarts()).toBe(before + 1)
  })

  test('an empty list onto a config with no entries is a re-enrolled machine being filled', async () => {
    const { server, configPath } = replicating()
    expect((await replicate(server, { replicas: [] })).status).toBe(200)
    expect(readFileSync(configPath, 'utf8')).toContain('dbs: []')
    expect((await replicate(server, { replicas: [] })).status).toBe(200)
  })

  test('an app with no data here is skipped, and the others are still written', async () => {
    const { server, configPath } = replicating({}, { present: [] })
    const { status, body } = await replicate(server, { replicas: [entry('ela')] })
    expect(status).toBe(200)
    expect(body.replicating).toEqual([])
    expect(body.skipped[0]).toMatchObject({ app_id: 'ela' })
    expect(readFileSync(configPath, 'utf8')).toContain('dbs: []')
  })

  test('Basecamp\'s own box replicates its database as `host`; any other machine skips it', async () => {
    const { app_id, ...host } = entry('basecamp', { path: 'apps/basecamp' })
    const hostDb = mkdtempSync(join(tmpdir(), 'outpost-hostdb-'))
    const box = replicating({}, { hostDb })
    expect((await replicate(box.server, { replicas: [entry('ela')], host })).body).toEqual({ replicating: ['ela'], skipped: [], host: 'replicating' })
    const yml = readFileSync(box.configPath, 'utf8')
    expect(yml).toContain(`  - dir: ${hostDb}\n`)
    expect(yml).toContain('    meta-dir: "/var/lib/litestream/_host"\n')
    expect(yml).toContain('        access-key-id: "K-basecamp"\n')
    // Sent without it, the host's entry and key are gone.
    await replicate(box.server, { replicas: [entry('ela')] })
    expect(readFileSync(box.configPath, 'utf8')).not.toContain('K-basecamp')

    const other = replicating()
    const { body } = await replicate(other.server, { replicas: [entry('ela')], host })
    expect(body).toMatchObject({ replicating: ['ela'], host: 'skipped' })
    expect(body.skipped[0]).toMatchObject({ host: true, reason: expect.stringContaining('OUTPOST_HOST_DB_PATH') })
    expect(readFileSync(other.configPath, 'utf8')).not.toContain('K-basecamp')
    const gone = replicating({}, { hostDb: join(hostDb, 'missing') })
    expect((await replicate(gone.server, { replicas: [], host })).body.skipped[0].reason).toContain('not a directory')
    rmSync(hostDb, { recursive: true, force: true })
  })

  test('a bad entry is refused before the file is touched', async () => {
    for (const replicas of [undefined, [entry('../x')], [entry('ela'), entry('ela')], [entry('ela', { secret_access_key: '' })], [entry('ela', { endpoint: 'ftp://x' })]]) {
      const { server, calls, configPath } = replicating()
      expect((await replicate(server, { replicas })).status).toBe(500)
      expect(existsSync(configPath)).toBe(false)
      expect(calls).toEqual([])
    }
    const { server, configPath } = replicating()
    expect((await replicate(server, { replicas: [], host: { ...entry('x'), secret_access_key: '' } })).status).toBe(500)
    expect(existsSync(configPath)).toBe(false)
  })

  test('a list already in force is left running, unless the unit is not active', async () => {
    const { server, calls } = replicating()
    await replicate(server, { replicas: [entry('ela')] })
    const before = calls.length
    expect((await replicate(server, { replicas: [entry('ela')] })).body).toMatchObject({ replicating: ['ela'], unchanged: true })
    expect(calls.slice(before).some(c => c[1] === 'restart')).toBe(false)

    const down = replicating({ 'systemctl is-active --quiet': { exitCode: 3 } })
    await replicate(down.server, { replicas: [entry('ela')] })
    await replicate(down.server, { replicas: [entry('ela')] })
    expect(down.calls.filter(c => c[1] === 'restart')).toHaveLength(2)
  })

  describe('status — each app\'s last sync, off the control socket', () => {
    const answering = (body, init = { status: 200 }) => createReplicator({
      fetch: async (url, opts) => { expect(opts.unix).toBe('/run/litestream/litestream.sock'); return new Response(JSON.stringify(body), init) },
    })
    const vol = (app, db) => `/var/lib/outpost/apps/${app}/data/${db}`

    test('an app is as far behind as its furthest database, and one never synced is further', async () => {
      const r = answering({ databases: [
        { path: vol('ela', 'a.db'), status: 'replicating', last_sync_at: '2026-10-24T10:00:05Z' },
        { path: vol('ela', 'b.db'), status: 'replicating', last_sync_at: '2026-10-24T10:00:01Z' },
        { path: vol('crm', 'c.db'), status: 'replicating', last_sync_at: '2026-10-24T10:00:09Z' },
        { path: vol('crm', 'd.db'), status: 'not initialized' },
        { path: '/srv/elsewhere.db', status: 'replicating', last_sync_at: '2026-10-24T10:00:09Z' },
      ] })
      expect(await r.status()).toEqual({ apps: [
        { app_id: 'ela', status: 'replicating',     last_sync_at: '2026-10-24T10:00:01Z', databases: 2 },
        { app_id: 'crm', status: 'not initialized', last_sync_at: null,                   databases: 2 },
      ] })
    })

    test('the host\'s databases read as `host`, not as an app', async () => {
      const r = createReplicator({ hostDb: '/srv/basecamp/db/', fetch: async () => new Response(JSON.stringify({ databases: [
        { path: vol('ela', 'a.db'), status: 'replicating', last_sync_at: '2026-10-24T10:00:05Z' },
        { path: '/srv/basecamp/db/basecamp.db', status: 'replicating', last_sync_at: '2026-10-24T10:00:04Z' },
        { path: '/srv/basecamp/db/basecamp-jobs.db', status: 'replicating', last_sync_at: '2026-10-24T10:00:02Z' },
      ] })) })
      expect(await r.status()).toEqual({
        apps: [{ app_id: 'ela', status: 'replicating', last_sync_at: '2026-10-24T10:00:05Z', databases: 1 }],
        host: { status: 'replicating', last_sync_at: '2026-10-24T10:00:02Z', databases: 2 },
      })
    })

    test('a socket that is not there or does not answer is an error, never a throw', async () => {
      const missing = createReplicator({ fetch: async () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }) } })
      expect((await missing.status()).error).toContain('is not running')
      const hung = createReplicator({ statusTimeoutMs: 20, fetch: (_u, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason))) })
      expect((await hung.status()).error).toContain('did not answer')
      expect((await answering({}, { status: 500 }).status()).error).toContain('answered 500')
    })

    test('the heartbeat carries it', async () => {
      const sent = []
      const reporter = createReporter(CONFIG, {
        inspector: createInspector({ run: fakeRunner({}).run }), log: { warn() {} },
        replicator: { status: async () => ({ apps: [{ app_id: 'ela', status: 'replicating', last_sync_at: '2026-10-24T10:00:01Z', databases: 1 }] }) },
        fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return new Response('{}') },
      })
      await reporter.heartbeat()
      expect(sent[0].replication.apps[0].app_id).toBe('ela')
    })
  })

  test('a unit that will not restart is an error that says the file is written', async () => {
    const { server } = replicating({ 'systemctl restart basecamp-litestream.service': { exitCode: 1, stderr: 'Unit not found.' } })
    const { status, body } = await replicate(server, { replicas: [entry('ela')] })
    expect(status).toBe(500)
    expect(body.error).toContain('is written but basecamp-litestream.service did not restart')
    expect(body.error).toContain('Unit not found.')
  })
})

// FJS-4025, FJS-4030: every config load swaps Caddy's admin listener, which resets a pooled
// socket the old one closed and a fresh connection left in its backlog, and Outpost's caddy()
// surfaced both as "did not answer: ECONNRESET".
describe('the Caddy admin client opens a connection per call', () => {
  const reset = () => Object.assign(new Error('ECONNRESET: The socket connection was closed unexpectedly'), { code: 'ECONNRESET' })
  const answering = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', etag: '"/config/ 1"' } })

  test('a read reset by the listener swap is sent again', async () => {
    const sent = []
    const ingress = createIngress({ admin: 'http://caddy', fetch: async (url, init) => {
      sent.push(init.method)
      if (sent.length === 1) throw reset()
      return answering({ ingress: { listen: [':443'], routes: [] } })
    } })
    expect((await ingress.routes()).caddy).toBe(true)
    expect(sent).toEqual(['GET', 'GET'])
  })

  test('a guarded write reset on the way back is sent again with its etag', async () => {
    const config = { apps: { http: { servers: { ingress: { listen: [':443'], routes: [] } } } } }
    const sent = []
    const ingress = createIngress({ admin: 'http://caddy', fetch: async (url, init) => {
      sent.push(init.method)
      if (init.method === 'POST' && sent.filter(m => m === 'POST').length === 1) throw reset()
      return answering(config)
    } })
    expect(await ingress.reload()).toEqual({ reloaded: true })
    expect(sent).toEqual(['GET', 'POST', 'POST'])
  })

  test('a reset that keeps coming is thrown with the address', async () => {
    const ingress = createIngress({ admin: 'http://caddy', fetch: async () => { throw reset() } })
    await expect(ingress.routes()).rejects.toThrow('http://caddy did not answer: ECONNRESET')
  })

  test('two calls reach the admin API on two connections', async () => {
    const { createServer } = await import('node:net')
    let connections = 0
    const server = createServer((socket) => {
      connections++
      socket.on('error', () => {})
      socket.on('data', () => {
        const body = '{}'
        socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\nconnection: keep-alive\r\n\r\n${body}`)
      })
    })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    try {
      const ingress = createIngress({ admin: `http://127.0.0.1:${server.address().port}` })
      await ingress.routes()
      await ingress.routes()
      expect(connections).toBe(2)
    } finally { server.close() }
  })
})

// An API App's web/ from the commit its image was built from (FJS-D1979):
// the clone's own install, a vite build with the build stamp, and the files
// answered in the shape /static/publish takes.
describe('a web build', () => {
  const SOURCE = { kind: 'git', repo: 'git@git.test:acme/kos.git', branch: 'main' }
  const COMMIT = 'c0ffee'.padEnd(40, '0')
  const BODY   = { app_id: 'app-1', source: SOURCE, commit: COMMIT }
  // `web` and `manifest` lay down what the clone would hold; the vite run writes its output.
  const serverFor = ({ web = true, widgets = false, outDirFlag = true, manifest = { name: 'kos', dependencies: { '@frontierjs/junction': '^0.4.0' } } } = {}) => {
    const workDir = mkdtempSync(join(tmpdir(), 'outpost-web-'))
    const dir = `${workDir}/app-1.web`
    mkdirSync(dir, { recursive: true })
    if (manifest) writeFileSync(`${dir}/package.json`, JSON.stringify(manifest)), writeFileSync(`${dir}/bun.lock`, '{}')
    if (web) mkdirSync(`${dir}/web/config`, { recursive: true }), writeFileSync(`${dir}/web/config/vite.config.js`, '')
    if (widgets) mkdirSync(`${dir}/widgets/config`, { recursive: true }), writeFileSync(`${dir}/widgets/config/sierra.config.js`, '')
    const fake = fakeRunner({ 'git -C': { stdout: COMMIT + '\n' } })
    const run = async (argv, opts) => {
      if (argv.includes('sierra') && argv.includes('--out-dir') && outDirFlag) {
        mkdirSync(`${dir}/.web-release`, { recursive: true })
        writeFileSync(`${dir}/.web-release/lawn.js`, 'void 0')
        writeFileSync(`${dir}/.web-release/_headers`, '/*\n  Access-Control-Allow-Origin: *\n')
      }
      if (argv.includes('vite')) {
        mkdirSync(`${dir}/.web-release/assets`, { recursive: true })
        writeFileSync(`${dir}/.web-release/index.html`, '<h1>kos</h1>')
        writeFileSync(`${dir}/.web-release/assets/app.js`, 'export {}')
      }
      return fake.run(argv, opts)
    }
    const docker = createDocker({ appsDir: APPS, health: FAST, run, workDir, deployKeyDir: mkdtempSync(join(tmpdir(), 'outpost-web-keys-')) })
    const server = createOutpostServer(CONFIG, { docker, inspector: createInspector({ run }), log: { warn() {}, error() {} } })
    return { server, workDir, argv: () => fake.calls.map(c => c.join(' ')) }
  }
  const tail = (c) => c.split(` oven/bun:${Bun.version} `)[1]

  test('installs from the clone, builds web/ stamped with the commit, and answers its files', async () => {
    const { server, workDir, argv } = serverFor()
    const res = await send(server, 'POST', '/web/build', BODY)

    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.commit_sha).toBe(COMMIT)
    expect(body.files.map(f => f.path).sort()).toEqual(['assets/app.js', 'index.html'])
    expect(Buffer.from(body.files.find(f => f.path === 'index.html').content_base64, 'base64').toString()).toBe('<h1>kos</h1>')
    const runs = argv().filter(c => c.startsWith('docker run --rm'))
    expect(runs.map(tail)).toEqual([
      'bun install --frozen-lockfile',
      'bun --bun vite build -c config/vite.config.js --outDir /src/.web-release --emptyOutDir',
    ])
    expect(runs[1]).toContain(`-e NODE_ENV=production -e FRONTIER_PUBLIC_BUILD=${COMMIT}`)
    expect(runs[1]).not.toContain('FRONTIER_PUBLIC_API_URL')
    expect(argv().some(c => c.startsWith('git ') && c.includes('GIT_SSH_COMMAND'))).toBe(false)
    expect(argv().at(-1)).toBe(`rm -rf ${workDir}/app-1.web`)
  })

  test('a commit with no web/ answers skipped and builds nothing', async () => {
    const { server, argv } = serverFor({ web: false })
    const res = await send(server, 'POST', '/web/build', BODY)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ commit_sha: COMMIT, surface: 'web', skipped: 'c0ffee0 has no web/ surface' })
    expect(argv().some(c => c.startsWith('docker run -d'))).toBe(false)
  })

  test('web/ is told the widget origin and never the API\'s', async () => {
    const { server, argv } = serverFor()
    const res = await send(server, 'POST', '/web/build', { ...BODY, surface: 'web', widgets_url: 'https://widgets.kos.test', api_url: 'https://kos.test' })
    expect(res.status).toBe(200)
    const build = argv().filter(c => c.startsWith('docker run --rm'))[1]
    expect(build).toContain('-e FRONTIER_PUBLIC_WIDGETS_URL=https://widgets.kos.test')
    expect(build).not.toContain('FRONTIER_PUBLIC_API_URL')
  })

  test('widgets/ is built by sierra widgets with the API origin, and its out dir answered with the surface', async () => {
    const { server, workDir, argv } = serverFor({ web: false, widgets: true })
    const res = await send(server, 'POST', '/web/build', { ...BODY, surface: 'widgets', api_url: 'https://kos.test', widgets_url: 'https://widgets.kos.test' })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.surface).toBe('widgets')
    expect(body.files.map(f => f.path).sort()).toEqual(['_headers', 'lawn.js'])
    const runs = argv().filter(c => c.startsWith('docker run --rm'))
    expect(runs.map(tail).map(c => c.split('\n')[0])).toEqual([
      'bun install --frozen-lockfile',
      'bun --bun sierra widgets --out-dir /src/.web-release',
    ])
    expect(runs[1]).toContain('-w /src/widgets')
    expect(runs[1]).toContain(`-e NODE_ENV=production -e FRONTIER_PUBLIC_BUILD=${COMMIT} -e FRONTIER_PUBLIC_API_URL=https://kos.test`)
    expect(runs[1]).not.toContain('FRONTIER_PUBLIC_WIDGETS_URL')
    expect(argv().at(-1)).toBe(`rm -rf ${workDir}/app-1.web`)
  })

  test('a Sierra that ignores --out-dir leaves nothing where it was told, and is refused by name', async () => {
    const { server } = serverFor({ web: false, widgets: true, outDirFlag: false })
    const res = await send(server, 'POST', '/web/build', { ...BODY, surface: 'widgets', api_url: 'https://kos.test' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('a Sierra older than --out-dir')
  })

  test('a commit with no widgets/ answers skipped, and one with no widget config is refused by name', async () => {
    const none = serverFor()
    expect(await (await send(none.server, 'POST', '/web/build', { ...BODY, surface: 'widgets' })).json())
      .toEqual({ commit_sha: COMMIT, surface: 'widgets', skipped: 'c0ffee0 has no widgets/ surface' })
    const bare = serverFor({ widgets: true })
    rmSync(`${bare.workDir}/app-1.web/widgets/config/sierra.config.js`)
    const res = await send(bare.server, 'POST', '/web/build', { ...BODY, surface: 'widgets' })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('widgets/ at c0ffee0 has no config/sierra.config.js')
  })

  test('an unknown surface or an origin that is not one is refused before anything runs', async () => {
    for (const extra of [{ surface: 'site' }, { surface: 'web', widgets_url: 'https://w.test/x?y' }, { surface: 'widgets', api_url: 'http://kos.test' }]) {
      const { server, argv } = serverFor()
      const res = await send(server, 'POST', '/web/build', { ...BODY, ...extra })
      expect(res.status).toBe(500)
      expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker '))).toBe(false)
    }
  })

  test('a linked manifest is refused by name before anything installs', async () => {
    const { server, argv } = serverFor({ manifest: { name: 'kos', dependencies: { '@frontierjs/junction': 'link:@frontierjs/junction' } } })
    const res = await send(server, 'POST', '/web/build', BODY)
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('@frontierjs/junction is linked')
    expect(argv().some(c => c.startsWith('docker run -d'))).toBe(false)
  })

  test('a file: tarball is installed only when it is the one bun.lock recorded', async () => {
    const manifest = { name: 'kos', dependencies: { '@frontierjs/mesa': 'file:./vendor/frontierjs-mesa-0.1.13.tgz' } }
    for (const [bytes, installs] of [['packed', true], ['repacked', false]]) {
      const { server, workDir, argv } = serverFor({ manifest })
      const dir = `${workDir}/app-1.web`
      mkdirSync(`${dir}/vendor`, { recursive: true })
      writeFileSync(`${dir}/vendor/frontierjs-mesa-0.1.13.tgz`, bytes)
      writeFileSync(`${dir}/bun.lock`, lockFor('./vendor/frontierjs-mesa-0.1.13.tgz', 'packed'))
      const res = await send(server, 'POST', '/web/build', BODY)
      expect(res.status).toBe(installs ? 200 : 500)
      if (!installs) expect((await res.json()).error).toContain('a repacked tarball needs a new file name')
      expect(argv().some(c => c.includes('bun install'))).toBe(installs)
    }
  })

  test('a commit that is not a commit id is refused before anything runs', async () => {
    const { server, argv } = serverFor()
    const res = await send(server, 'POST', '/web/build', { ...BODY, commit: '--upload-pack=x' })
    expect(res.status).toBe(500)
    expect(argv().some(c => c.startsWith('git ') || c.startsWith('docker '))).toBe(false)
  })
})

describe('the release cache (FJS-D2178)', () => {
  const cacheDir = () => mkdtempSync(join(tmpdir(), 'outpost-cache-'))
  const D1 = 'sha256:' + '11'.repeat(32)
  const D2 = 'sha256:' + '22'.repeat(32)

  // A box whose daemon holds the images named in `held` and no others.
  const boxWith = ({ held = [D1, D2], cache = createReleaseCache({ dir: cacheDir() }) } = {}) => {
    const fake = fakeRunner({ 'docker image inspect': { stdout: 'id\n' } })
    const run = async (argv, opts) => {
      if (argv[1] === 'image' && argv[2] === 'inspect' && !held.includes(argv.at(-1)))
        return { exitCode: 1, stdout: '', stderr: 'No such image' }
      return fake.run(argv, opts)
    }
    const docker = createDocker({ appsDir: APPS, health: FAST, run, workDir: CONFIG.workDir, deployKeyDir: CONFIG.deployKeyDir })
    const server = createOutpostServer({ ...CONFIG, releasesDir: null }, {
      docker, inspector: createInspector({ run, releases: cache, exclusive: docker.exclusive }), releases: cache,
      log: { warn() {}, error() {} },
    })
    return { server, cache, fake, run, docker }
  }
  const deploy = (server, body) => send(server, 'POST', '/deploy', { ...SLUGS, deployment_id: 'dep-1', app_id: 'app-1', image: 'fjs-app-1:rel', config: { env: {}, port: 3000 }, ...body })

  test('a deploy records what ran, newest first, and drops every secret value', async () => {
    const { server, cache } = boxWith()
    const res = await deploy(server, {
      digest: D1, release_id: 'rel-1',
      config: { env: { NODE_ENV: 'production', DB_PASSWORD: 'hunter2-value' }, port: 3000 },
      secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' },
    })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ release_id: 'rel-1', recorded: true })
    await (await deploy(server, { digest: D2, release_id: 'rel-2', config: { env: { NODE_ENV: 'production' }, port: 3000 } })).json()

    const [newest, older] = cache.read('app-1')
    expect(newest).toMatchObject({ release_id: 'rel-2', digest: D2, rollback: false, secret_refs: {}, hosts: [], paths: [], redirects: [], noindex: [] })
    expect(older).toMatchObject({ release_id: 'rel-1', digest: D1, secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' } })
    expect(older.config.env).toEqual({ NODE_ENV: 'production' })
  })

  test('no secret value reaches the file, whatever the key is called', () => {
    const dir   = cacheDir()
    const cache = createReleaseCache({ dir })
    cache.record('app-1', { release_id: 'r', digest: D1, image: 'i', config: { env: { PLAIN: 'ok', TOKEN: 'sk-live-very-secret' } }, secret_refs: { TOKEN: 'TOKEN@2' } })
    const text = readFileSync(join(dir, 'app-1.json'), 'utf8')
    expect(text).not.toContain('sk-live-very-secret')
    expect(text).toContain('TOKEN@2')
    expect(text).toContain('PLAIN')
  })

  test('a ref that is a value is refused before it is written', async () => {
    const { server, cache } = boxWith()
    const res = await deploy(server, { digest: D1, release_id: 'rel-1', secret_refs: { TOKEN: 'line one\nline two' } })
    expect(res.status).toBe(500)
    expect((await res.json()).error).toContain('never a value')
    expect(cache.read('app-1')).toEqual([])
  })

  test('a failed deploy leaves no record', async () => {
    const cache = createReleaseCache({ dir: cacheDir() })
    const { server } = boxWith({ cache, held: [] })
    const res = await deploy(server, { digest: D1, release_id: 'rel-1', rollback: true })
    expect(res.status).toBe(409)
    expect(cache.read('app-1')).toEqual([])
  })

  test('the cache is capped, so a box that is never pruned stops growing', () => {
    const cache = createReleaseCache({ dir: cacheDir() })
    for (let i = 0; i < MAX_RECORDS + 5; i++) cache.record('app-1', { release_id: `r${i}`, digest: D1, image: 'i', config: {} })
    const kept = cache.read('app-1')
    expect(kept.length).toBe(MAX_RECORDS)
    expect(kept[0].release_id).toBe(`r${MAX_RECORDS + 4}`)
  })

  test('one Release deployed twice is one record', () => {
    const cache = createReleaseCache({ dir: cacheDir() })
    cache.record('app-1', { release_id: 'r', digest: D1, image: 'i', config: {} })
    cache.record('app-1', { release_id: 'r', digest: D1, image: 'i', config: {} })
    expect(cache.read('app-1').length).toBe(1)
  })

  test('an app id that is a path is refused', () => {
    expect(() => createReleaseCache({ dir: cacheDir() }).record('../x', { digest: D1 })).toThrow(/not an app id/)
  })

  describe('a rollback is checked against the cache and the image (FJS-D2178)', () => {
    const seeded = () => {
      const box = boxWith()
      box.cache.record('app-1', { release_id: 'rel-1', digest: D1, image: 'fjs-app-1:rel', config: { env: {} } })
      return box
    }

    test('a cached Release id on another digest is refused by name, and nothing stops', async () => {
      const { server, fake } = seeded()
      const res = await deploy(server, { rollback: true, release_id: 'rel-1', digest: D2 })
      expect(res.status).toBe(409)
      const { error } = await res.json()
      expect(error).toContain('rel-1')
      expect(error).toContain(D1)
      expect(error).toContain(D2)
      expect(fake.calls.some(c => c[1] === 'stop' || c[1] === 'rename')).toBe(false)
    })

    test('an image gone from the machine is refused by name before the old one is touched', async () => {
      const { server, fake } = boxWith({ held: [] })
      const res = await deploy(server, { rollback: true, release_id: 'rel-9', digest: D1 })
      expect(res.status).toBe(409)
      expect((await res.json()).error).toContain('is not on this machine')
      expect(fake.calls.some(c => c[1] === 'stop' || c[1] === 'rename')).toBe(false)
    })

    test('a matching record proceeds and says it matched', async () => {
      const { server, cache } = seeded()
      const body = await (await deploy(server, { rollback: true, release_id: 'rel-1', digest: D1 })).json()
      expect(body).toMatchObject({ cache: 'match', release_id: 'rel-1' })
      expect(cache.read('app-1')[0]).toMatchObject({ release_id: 'rel-1', rollback: true })
    })

    test('no record is Basecamp\'s word alone, and the reply says cache: absent', async () => {
      const { server } = boxWith()
      const res = await deploy(server, { rollback: true, release_id: 'rel-unknown', digest: D1 })
      expect(res.status).toBe(200)
      expect((await res.json()).cache).toBe('absent')
    })

    test('a deploy that is not a rollback is not asked', async () => {
      const { server } = seeded()
      const body = await (await deploy(server, { release_id: 'rel-1', digest: D2 })).json()
      expect(body.cache).toBeUndefined()
    })
  })

  describe('a prune takes the records of the images it removed', () => {
    const LISTING = 'fjs-app-1\t1\tsha256:old\t2026-11-01 10:00:00 -0700 MST\nfjs-app-1\t2\tsha256:new\t2026-11-03 10:00:00 -0700 MST'
    test('answers how many, and keeps the record whose image stayed', async () => {
      const cache = createReleaseCache({ dir: cacheDir() })
      cache.record('app-1', { release_id: 'old', digest: 'sha256:old', image: 'i', config: {} })
      cache.record('app-1', { release_id: 'new', digest: 'sha256:new', image: 'i', config: {} })
      let removed = false
      const run = async (argv) => {
        if (argv[1] === 'ps') return { exitCode: 0, stdout: '', stderr: '' }
        if (argv[1] === 'image' && argv[2] === 'ls') return { exitCode: 0, stdout: LISTING, stderr: '' }
        if (argv[1] === 'image' && argv[2] === 'rm') { removed = true; return { exitCode: 0, stdout: 'Untagged: fjs-app-1:1\nDeleted: sha256:old\n', stderr: '' } }
        if (argv[1] === 'image' && argv[2] === 'inspect') return removed && argv.at(-1) === 'sha256:old' ? { exitCode: 1, stdout: '', stderr: 'No such image' } : { exitCode: 0, stdout: 'id\n', stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      const result = await createInspector({ run, releases: cache }).prune({ targets: ['unused_images'], keepImages: 1 })
      expect(result.removed).toMatchObject({ images: 1, releases: 1 })
      expect(cache.read('app-1').map(r => r.release_id)).toEqual(['new'])
    })

    test('a sweep that removed no image reads no record', async () => {
      const cache = createReleaseCache({ dir: cacheDir() })
      cache.record('app-1', { release_id: 'r', digest: 'sha256:x', image: 'i', config: {} })
      const run = async () => ({ exitCode: 0, stdout: '', stderr: '' })
      const result = await createInspector({ run, releases: cache }).prune({ targets: ['build_cache'] })
      expect(result.removed.releases).toBe(0)
      expect(cache.read('app-1').length).toBe(1)
    })
  })

  describe('revertPlan', () => {
    const rec = (release_id, refs, env = { NODE_ENV: 'production' }) => ({ release_id, digest: D1, image: 'i', config: { env }, secret_refs: refs, applied_at: 't', rollback: false })
    const box = (release_id, refs, env) => ({ release_id, secret_refs: refs, env })

    test('refs equal to the live container\'s copy its values and keep the plain env', () => {
      const plan = revertPlan({
        records: [rec('b', { K: 'K@3' }), rec('a', { K: 'K@3' })], targetReleaseId: 'a',
        live: box('b', { K: 'K@3' }, { K: 'live-value', NODE_ENV: 'x' }),
      })
      expect(plan).toMatchObject({ env: { NODE_ENV: 'production', K: 'live-value' }, secret_refs: { K: 'K@3' }, secrets: 'matched', from: 'live' })
    })

    test('refs one revision apart are refused, offering today\'s secrets', () => {
      const plan = revertPlan({
        records: [rec('b', { K: 'K@4' }), rec('a', { K: 'K@3' })], targetReleaseId: 'a',
        live: box('b', { K: 'K@4' }, { K: 'new-value' }),
      })
      expect(plan.env).toBeUndefined()
      expect(plan.offer).toBe('with-todays-secrets')
      expect(plan.refusal).toContain('K@3')
      expect(plan.refusal).toContain('K@4')
    })

    test('the one-step case: the replaced container IS the target and holds its values', () => {
      const plan = revertPlan({
        records: [rec('b', { K: 'K@4' }), rec('a', { K: 'K@3' })], targetReleaseId: 'a',
        live:     box('b', { K: 'K@4' }, { K: 'new-value' }),
        replaced: box('a', { K: 'K@3' }, { K: 'old-value' }),
      })
      expect(plan).toMatchObject({ env: { K: 'old-value' }, secret_refs: { K: 'K@3' }, secrets: 'matched', from: 'replaced' })
    })

    test('today\'s secrets copy the live values and record the refs that actually ran', () => {
      const plan = revertPlan({
        records: [rec('b', { K: 'K@4' }), rec('a', { K: 'K@3' })], targetReleaseId: 'a', todaysSecrets: true,
        live: box('b', { K: 'K@4' }, { K: 'new-value' }),
      })
      expect(plan).toMatchObject({ env: { K: 'new-value' }, secret_refs: { K: 'K@4' }, secrets: 'todays' })
    })

    test('today\'s secrets cannot invent a key the live container never held', () => {
      const plan = revertPlan({
        records: [rec('b', {}), rec('a', { K: 'K@3' })], targetReleaseId: 'a', todaysSecrets: true,
        live: box('b', {}, {}),
      })
      expect(plan.refusal).toContain('K')
      expect(plan.env).toBeUndefined()
    })

    test('a container whose env lacks a value its refs claim is not a source', () => {
      const plan = revertPlan({
        records: [rec('b', { K: 'K@3' }), rec('a', { K: 'K@3' })], targetReleaseId: 'a',
        live: box('b', { K: 'K@3' }, {}),
      })
      expect(plan.offer).toBe('with-todays-secrets')
    })

    test('a release with no secrets needs no container\'s values', () => {
      const plan = revertPlan({ records: [rec('b', {}), rec('a', {})], targetReleaseId: 'a', live: box('b', {}, {}) })
      expect(plan).toMatchObject({ secrets: 'none', env: { NODE_ENV: 'production' } })
    })

    test('an unknown target, and the one already running, are refused by name', () => {
      const live = box('b', {}, {})
      expect(revertPlan({ records: [rec('b', {})], targetReleaseId: 'zz', live }).refusal).toContain('zz')
      expect(revertPlan({ records: [rec('b', {})], targetReleaseId: 'b', live }).refusal).toContain('already running')
    })
  })
})

describe('a revert with Basecamp down (FJS-D2231)', () => {
  const cacheDir = () => mkdtempSync(join(tmpdir(), 'outpost-revert-'))
  const D1   = 'sha256:' + '11'.repeat(32)
  const D2   = 'sha256:' + '22'.repeat(32)
  const LABELS = { 'fjs.app': 'app-1', 'fjs.app.slug': 'web', 'fjs.project': 'acme', 'fjs.env': 'prod' }

  // A box running `rel-2` with `DB_PASSWORD` set, whose daemon holds `held`.
  const boxWith = ({ held = [D1, D2], records = [], live = { release: 'rel-2', env: ['PATH=/usr/bin', 'DB_PASSWORD=today-value'] }, ingress } = {}) => {
    const cache = createReleaseCache({ dir: cacheDir() })
    for (const r of [...records].reverse()) cache.record('app-1', { image: 'fjs-app-1:rel', ...r })
    const fake = fakeRunner()
    // Every call logged with its opts, so `calls.opts[i]` stays `calls[i]`'s.
    const seen = (argv, opts) => { fake.calls.push(argv); fake.calls.opts = [...(fake.calls.opts ?? []), opts] }
    const run = async (argv, opts) => {
      if (argv[1] === 'image' && argv[2] === 'inspect' && argv.includes('{{.Id}}')) {
        seen(argv, opts)
        return held.includes(argv.at(-1)) ? { exitCode: 0, stdout: 'id\n', stderr: '' } : { exitCode: 1, stdout: '', stderr: 'No such image' }
      }
      if (argv[1] === 'inspect' && String(argv[3]).startsWith('{{json .Config.Env}}')) {
        seen(argv, opts)
        const labels = { ...LABELS, ...(live.release ? { 'fjs.release': live.release } : {}) }
        return { exitCode: 0, stdout: `${JSON.stringify(live.env)}\n${JSON.stringify(labels)}\n`, stderr: '' }
      }
      return fake.run(argv, opts)
    }
    const docker = createDocker({ appsDir: APPS, health: FAST, run, workDir: CONFIG.workDir, deployKeyDir: CONFIG.deployKeyDir })
    const server = createOutpostServer({ ...CONFIG, releasesDir: null }, {
      docker, inspector: createInspector({ run, releases: cache, exclusive: docker.exclusive }), releases: cache,
      ...(ingress ? { ingress } : {}), log: { warn() {}, error() {} },
    })
    return { server, cache, fake }
  }
  const revert = (server, body = {}, key = MACHINE.privateKey) => send(server, 'POST', '/revert', { app_id: 'app-1', ...body }, { key })
  const touched = (fake) => fake.calls.some(c => ['stop', 'rename', 'run'].includes(c[1]))
  const shipped = (refs) => [
    { release_id: 'rel-2', digest: D2, config: { env: { NODE_ENV: 'production' }, port: 3000 }, secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' } },
    { release_id: 'rel-1', digest: D1, config: { env: { NODE_ENV: 'production' }, port: 3000 }, secret_refs: { DB_PASSWORD: refs } },
  ]

  test('the box key signs /revert and nothing else; the hub key signs both', async () => {
    const { server } = boxWith()
    const byBox = await send(server, 'POST', '/deploy', { ...SLUGS, app_id: 'app-1', deployment_id: 'd', config: { port: 3000 } }, { key: MACHINE.privateKey })
    expect(byBox.status).toBe(401)
    for (const key of [MACHINE.privateKey, HUB.privateKey]) {
      const res = await revert(server, {}, key)
      expect(res.status).toBe(409)
      expect((await res.json()).error).toContain('no release record of app-1')
    }
    expect((await revert(server, {}, (await generateSigningKeys()).privateKey)).status).toBe(401)
  })

  test('refs that match the running container swap to the newest record not live, and the revert is recorded', async () => {
    const { server, cache, fake } = boxWith({ records: shipped('DB_PASSWORD@3') })
    const res  = await revert(server)
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ release_id: 'rel-1', from_release_id: 'rel-2', secrets: 'matched', secrets_from: 'live', recorded: true })
    const runAt = fake.calls.findIndex(c => c[1] === 'run' && c.includes('-d'))
    const argv  = fake.calls[runAt].join(' ')
    expect(argv).toContain('--label fjs.release=rel-1')
    expect(argv).toContain(D1)
    expect(argv).toContain('-e DB_PASSWORD ')
    expect(argv).not.toContain('today-value')
    expect(fake.calls.opts[runAt]?.env?.DB_PASSWORD).toBe('today-value')
    const [newest] = cache.read('app-1')
    expect(newest).toMatchObject({ release_id: 'rel-1', digest: D1, rollback: true, secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' } })
    expect(newest.config.env).toEqual({ NODE_ENV: 'production' })
  })

  // Caddy's admin API as the revert sees it: what each call received, and the
  // live host the restored route moves off.
  const caddyStub = ({ live = ['new.example.com'] } = {}) => {
    const calls = []
    const note = (name) => async (arg) => { calls.push([name, arg]); return {} }
    return {
      calls,
      dropping: async ({ hosts }) => live.filter(h => !hosts.includes(h)),
      heldBy: async () => [],
      route: note('route'), repoint: note('repoint'), withdraw: note('withdraw'),
      dialed: async () => [], ownRoutes: async () => [], restore: note('restore'),
    }
  }
  const routed = (hosts) => [
    { release_id: 'rel-2', digest: D2, config: { port: 3000 }, hosts: ['new.example.com'], paths: [], redirects: [], noindex: [] },
    { release_id: 'rel-1', digest: D1, config: { port: 3000 }, hosts, paths: [{ host: 'old.example.com', prefix: '/app' }], redirects: [{ host: 'www.old.example.com', to: 'https://old.example.com' }], noindex: ['old.ingress.example.com'] },
  ]

  test('a revert across a host change serves the release under its own routes (FJS-D2232)', async () => {
    const caddy = caddyStub()
    const { server, cache } = boxWith({ records: routed(['old.example.com']), ingress: caddy })
    const res  = await revert(server)
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ release_id: 'rel-1', routes: 'restored', recorded: true })
    const sent = caddy.calls.filter(([name]) => name === 'route').map(([, arg]) => arg)
    expect(sent.length).toBeGreaterThan(0)
    for (const arg of sent) expect(arg).toMatchObject({
      appId: 'app-1', hosts: ['old.example.com'], paths: [{ host: 'old.example.com', prefix: '/app' }],
      redirects: [{ host: 'www.old.example.com', to: 'https://old.example.com' }],
      noindex: ['old.ingress.example.com'], removing: ['new.example.com'],
    })
    expect(caddy.calls.some(([name]) => name === 'repoint')).toBe(false)
    expect(cache.read('app-1')[0]).toMatchObject({ release_id: 'rel-1', rollback: true, hosts: ['old.example.com'], noindex: ['old.ingress.example.com'] })
  })

  test('a record from before routes were kept leaves the live routes where they are (FJS-D2232)', async () => {
    const caddy = caddyStub()
    const { server, cache } = boxWith({ records: shipped('DB_PASSWORD@3'), ingress: caddy })
    const body = await (await revert(server)).json()
    expect(body.routes).not.toBe('restored')
    expect(caddy.calls.some(([name]) => name === 'route' || name === 'withdraw')).toBe(false)
    expect(cache.read('app-1')[0]).not.toHaveProperty('hosts')
  })

  test('the cache keeps the routes it is handed, and a record without them has none (FJS-D2232)', async () => {
    const dir  = cacheDir()
    const cache = createReleaseCache({ dir })
    cache.record('app-1', { release_id: 'r', digest: D1, image: 'i', config: { env: { A: 'plain', S: 'secret' } }, secret_refs: { S: 'S@1' },
      hosts: ['a.example.com'], paths: [{ host: 'a.example.com', prefix: '/x' }], redirects: [], noindex: ['n.example.com'] })
    const [kept] = cache.read('app-1')
    expect(kept).toMatchObject({ hosts: ['a.example.com'], paths: [{ host: 'a.example.com', prefix: '/x' }], redirects: [], noindex: ['n.example.com'] })
    expect(kept.config.env).toEqual({ A: 'plain' })
    cache.record('app-1', { release_id: 'old', digest: D2, image: 'i', config: {} })
    expect(cache.read('app-1').find(r => r.release_id === 'old')).not.toHaveProperty('hosts')
  })

  test('refs one revision apart are refused with the offer, and nothing stops', async () => {
    const { server, fake } = boxWith({ records: shipped('DB_PASSWORD@2') })
    const res = await revert(server)
    expect(res.status).toBe(409)
    const body = await res.json()
    expect(body.offer).toBe('with-todays-secrets')
    expect(body.error).toContain('DB_PASSWORD@2')
    expect(body.error).toContain('DB_PASSWORD@3')
    expect(touched(fake)).toBe(false)
  })

  test('with_todays_secrets starts it on the running values and records the refs they are', async () => {
    const { server, cache, fake } = boxWith({ records: shipped('DB_PASSWORD@2') })
    const body = await (await revert(server, { with_todays_secrets: true })).json()
    expect(body).toMatchObject({ release_id: 'rel-1', secrets: 'todays', secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' } })
    const runAt = fake.calls.findIndex(c => c[1] === 'run' && c.includes('-d'))
    expect(fake.calls.opts[runAt]?.env?.DB_PASSWORD).toBe('today-value')
    expect(cache.read('app-1')[0]).toMatchObject({ release_id: 'rel-1', rollback: true, secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' } })
  })

  test('a target whose image is gone is refused by name before anything stops', async () => {
    const { server, fake } = boxWith({ held: [D2], records: shipped('DB_PASSWORD@3') })
    const res = await revert(server)
    expect(res.status).toBe(409)
    const { error } = await res.json()
    expect(error).toContain(`${D1} is not on this machine`)
    expect(error).toContain('rel-1')
    expect(touched(fake)).toBe(false)
  })

  test('a running container with no release label is refused unless the release is named', async () => {
    const { server } = boxWith({ records: shipped('DB_PASSWORD@3'), live: { release: null, env: ['DB_PASSWORD=x'] } })
    const res = await revert(server)
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('carries no release label')
  })

  test('outpost revert signs with the box key, prints plain lines, and exits non-zero on a refusal', async () => {
    const { runRevert } = await import('../src/revert.js')
    const cert = join(cacheDir(), 'cert.pem')
    writeFileSync(cert, 'not read by the fake fetch')
    const run = async (box, args) => {
      const lines = []
      const fetch = (url, init) => box.server.handle(new Request(`http://outpost.test${new URL(url).pathname}`, init))
      const code = await runRevert(args, { config: { ...CONFIG, tlsCert: cert, releasesDir: null }, fetch, print: l => lines.push(l) })
      return { code, lines }
    }
    const refused = await run(boxWith({ records: shipped('DB_PASSWORD@2') }), ['app-1'])
    expect(refused.code).toBe(1)
    expect(refused.lines[0]).toStartWith('refused: ')
    expect(refused.lines[1]).toContain('--with-todays-secrets')

    const done = await run(boxWith({ records: shipped('DB_PASSWORD@2') }), ['app-1', 'rel-1', '--with-todays-secrets'])
    expect(done.code).toBe(0)
    expect(done.lines[0]).toBe('reverted app-1 to rel-1 (111111111111)')

    expect((await run(boxWith(), ['app-1', '--bogus'])).code).toBe(2)
  })

  test('outpost revert --list prints the cached records without sending anything', async () => {
    const { runRevert } = await import('../src/revert.js')
    const dir = cacheDir()
    createReleaseCache({ dir }).record('app-1', { release_id: 'rel-1', digest: D1, image: 'x', config: {}, secret_refs: { DB_PASSWORD: 'DB_PASSWORD@3' } })
    const lines = []
    const code = await runRevert(['app-1', '--list'], { config: { ...CONFIG, releasesDir: dir }, fetch: () => { throw new Error('sent') }, print: l => lines.push(l) })
    expect(code).toBe(0)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^rel-1  111111111111  \S+  secrets: DB_PASSWORD@3$/)
  })
})

describe('the patch run\'s two routes (server-posture Phase 5)', () => {
  const PLAN = [
    'Inst libc6 [2.35-0ubuntu3.7] (2.35-0ubuntu3.8 Ubuntu:22.04/jammy-security [amd64])',
    'Inst linux-image-5.15.0-199-generic (5.15.0-199.209 Ubuntu:22.04/jammy-security [amd64])',
    'Inst docker-ce [5:27.3.1-1~ubuntu.22.04~jammy] (5:27.4.0-1~ubuntu.22.04~jammy Docker CE:jammy [amd64])',
    'Conf libc6 (2.35-0ubuntu3.8 Ubuntu:22.04/jammy-security [amd64])',
  ].join('\n')

  // Every argv this box would have run, and nothing executed.
  function patchBox({ uid = 0, hostFiles = null, patching = true, upgradeExit = 0, versions } = {}) {
    const argv = []
    const run = async (a) => {
      argv.push(a)
      const line = a.join(' ')
      if (line.includes(' -s ')) return { exitCode: 0, stdout: PLAN, stderr: '' }
      if (a[0] === 'dpkg-query') return { exitCode: 0, stdout: versions ?? 'libc6\t2.35-0ubuntu3.8\nlinux-image-5.15.0-199-generic\t5.15.0-199.209\ndocker-ce\t5:27.3.1-1~ubuntu.22.04~jammy\n', stderr: '' }
      if (line.endsWith('--with-new-pkgs upgrade') && a[0] === 'systemd-run') return { exitCode: upgradeExit, stdout: '', stderr: upgradeExit ? 'E: dpkg was interrupted' : '' }
      if (a[0] === 'stat') return { exitCode: 0, stdout: '1764000000\n', stderr: '' }
      if (a[0] === 'cat') return { exitCode: 0, stdout: 'linux-image-5.15.0-199-generic\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const server = createOutpostServer(CONFIG, {
      docker: createDocker({ appsDir: APPS, health: FAST, run: fakeRunner().run }),
      inspector: createInspector({ run, uid: () => uid, hostFiles, patching }),
      log: { warn() {}, error() {} },
    })
    return { server, argv }
  }

  test('an upgrade answers each package from and to as dpkg reads it after', async () => {
    const { server, argv } = patchBox()
    const res  = await send(server, 'POST', '/system/upgrade', { packages: ['x; reboot'], argv: ['rm', '-rf', '/'] })
    const body = await res.json()
    expect(res.status).toBe(200)
    // docker-ce was planned and did not move, so it is not in the record.
    expect(body.upgrades).toEqual([
      { package: 'libc6', from: '2.35-0ubuntu3.7', to: '2.35-0ubuntu3.8' },
      { package: 'linux-image-5.15.0-199-generic', from: null, to: '5.15.0-199.209' },
    ])
    expect(body.planned).toBe(3)
    expect(body.reboot_required).toBe(true)
    expect(body.reboot_pkgs).toEqual(['linux-image-5.15.0-199-generic'])
    expect(body.error).toBeUndefined()
    // The writes leave the sandbox through the manager, and nothing the body said reached an argv.
    const writes = argv.filter(a => a.includes('apt-get') && !a.includes('-s'))
    expect(writes).toHaveLength(2)
    for (const a of writes) expect(a.slice(0, 2)).toEqual(['systemd-run', '--no-ask-password'])
    expect(writes[1]).toContain('--setenv=DEBIAN_FRONTEND=noninteractive')
    expect(argv.flat().some(w => /reboot|rm/.test(w) && !w.includes('reboot-required'))).toBe(false)
  })

  test('a failed upgrade still answers what moved, beside the error', async () => {
    const { server } = patchBox({ upgradeExit: 100, versions: 'libc6\t2.35-0ubuntu3.8\n' })
    const body = await (await send(server, 'POST', '/system/upgrade', {})).json()
    expect(body.upgrades).toEqual([{ package: 'libc6', from: '2.35-0ubuntu3.7', to: '2.35-0ubuntu3.8' }])
    expect(body.error).toContain('apt-get upgrade failed (exit 100)')
  })

  test('a reboot is scheduled a few seconds out and answered first', async () => {
    const { server, argv } = patchBox()
    const res = await send(server, 'POST', '/system/reboot', {})
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ rebooting: true, in_seconds: 5 })
    expect(argv).toHaveLength(1)
    expect(argv[0][0]).toBe('systemd-run')
    expect(argv[0]).toContain('--on-active=5')
    expect(argv[0].slice(-2)).toEqual(['systemctl', 'reboot'])
  })

  test.each([
    ['a non-root Outpost (a laptop enrolled for a drive)', { uid: 1000 }, 'does not run as root'],
    ['the Outpost on Basecamp\'s own machine', { hostFiles: { db: '/x/basecamp.db', env: null, key: null } }, 'FJS-D2094'],
    ['an Outpost without OUTPOST_PATCH=1 (enrolled before patching)', { patching: false }, 'OUTPOST_PATCH=1'],
  ])('%s refuses both, running nothing', async (_, opts, says) => {
    const { server, argv } = patchBox(opts)
    for (const path of ['/system/upgrade', '/system/reboot']) {
      const res = await send(server, 'POST', path, {})
      expect(res.status).toBe(409)
      expect((await res.json()).error).toContain(says)
    }
    expect(argv).toHaveLength(0)
  })
})
