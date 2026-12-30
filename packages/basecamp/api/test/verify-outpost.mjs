/*
 * verify-outpost.mjs — `bun run dev:outpost`, run as processes and graded.
 *
 *   bun run verify:outpost
 *
 * The launcher is glue between three processes — the API, itself, and the
 * Outpost it spawns — so what it gets wrong only shows when all three are
 * running: a SIGTERM that stops the launcher and leaves its child holding both
 * ports, an identity file that mints a second Server row per restart, a
 * re-enrollment the API refuses. Nothing in `api/test/` can see any of those.
 *
 * It needs no browser. It does need two ports of the Outpost's own (8180,
 * 8181) and one for the API, which is TEST-tier 7120 rather than 8120, so a
 * developer's dev server — or another session's `verify` — keeps its port.
 *
 * Traps, each paid for once:
 *   - A port that answers is not evidence the right process is on it. Every
 *     port is REFUSED if held at the start, or the checks below grade a stale
 *     API serving a database this run deleted (FJS-740).
 *   - Its own database: DATABASE_URL and AUDIT_PATH point into a temp
 *     directory, and the jobs database follows DATABASE_URL. Deleting `db/`
 *     instead wrecks whatever else is running off it.
 *   - `.outpost/` is the developer's. It is moved aside at the start and put
 *     back at the end, or a run erases the identity their laptop enrolled as.
 *   - SIGTERM, then SIGKILL after a grace. A graceful shutdown that hangs
 *     leaves the port held for the next run, which then reports on it.
 *   - Caddy is a stand-in on 7129, held by this process: the admin API's
 *     config tree, answering as the real one does (outpost's own suite
 *     drives the real Caddy). What it proves is that a Domain written with
 *     no release reaches the machine as a route, dialing the port the
 *     container published (FJS-1610).
 *   - The container release runs on the developer's REAL daemon. It removes
 *     only the container it started and the image only if it pulled it, and
 *     never calls a prune route: on a workstation those delete somebody
 *     else's images. The one app data directory it fills is the restore's,
 *     under this run's own `.outpost`, and goes with it.
 *   - The bucket an archive round-trips through is conduit-s3's sink in this
 *     process, on a port of its own picking. The Outpost runs as this user
 *     on a root daemon, so its take uploads only because the capture hands
 *     the archive back to it (FJS-3793).
 */

// What `fli prove` queues on: this checkout's ports.
export const holds = ['ports']

import { spawn, spawnSync }                                   from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir }                                             from 'node:os'
import { dirname, join }                                      from 'node:path'
import { fileURLToPath }                                      from 'node:url'
import { createConnection }                                   from 'node:net'
import { createHash }                                         from 'node:crypto'
import { Database }                                           from 'bun:sqlite'
import { portFor }                                            from '@frontierjs/cli/core/ports.js'
import { writeBasecamp }                                      from '@frontierjs/cli/core/basecamps.js'
import { startS3Sink }                                        from '@frontierjs/conduit-s3/sink'

const ROOT     = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const API_PORT = await portFor(import.meta.url, 'be')
const API      = `http://localhost:${API_PORT}`
const SCRATCH  = mkdtempSync(join(tmpdir(), 'basecamp-outpost-'))
const OWN      = join(ROOT, '.outpost')
const ASIDE    = join(ROOT, `.outpost.aside-${process.pid}`)
const MACHINE  = join(OWN, 'machine.json')
const APP_PORT = await portFor(import.meta.url, 'be', { service: 6 })
const CADDY    = await portFor(import.meta.url, 'be', { service: 9 })
// The launcher's two, which it binds and this run only reaches.
const OUTPOST  = await portFor(import.meta.url, 'be', { env: 'dev', project: 'outpost' })
const STATIC   = await portFor(import.meta.url, 'be', { env: 'dev', project: 'outpost', service: 1 })
const IMAGE    = 'traefik/whoami:v1.10.3'
const sh       = (...argv) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' })
/** spawnSync's answer without holding this process's event loop. */
const spawned  = (cmd, argv, { cwd, env, timeout }) => new Promise((resolve) => {
  const child = spawn(cmd, argv, { cwd, env })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const timer = setTimeout(() => child.kill('SIGTERM'), timeout)
  child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
})
const hadImage = sh('docker', 'image', 'inspect', IMAGE).status === 0
let container  = null
let routeId    = null
// Apps this drive released. Their containers are found by the `fjs.app` label,
// because the name spells slugs and an id's head, not the id.
const owned    = []
const named    = (id) => sh('docker', 'ps', '-a', '--filter', `label=fjs.app=${id}`, '--format', '{{.Names}}').stdout
  .split('\n').filter(n => n && !n.endsWith('_replaced'))[0] ?? null
let built      = []

const ENV = {
  ...process.env,
  DATABASE_URL: join(SCRATCH, 'basecamp.db'),
  AUDIT_PATH:   join(SCRATCH, 'audit.db'),
  PORT:         String(API_PORT),
  BASECAMP_URL: API,
  OUTPOST_CADDY_ADMIN: `http://127.0.0.1:${CADDY}`,
}

// ─── Caddy's admin API, stood in ─────────────────────────────────────────
//
// A path not created yet is a 400 and an @id never seen a 404, as the real
// one answers; outpost's ingress branches on both.

let caddyConfig = null
// A call Outpost makes that this file has not learned fails the job far from
// here, and reads as a release that never started (FJS-3325, FJS-4140).
const unanswered = new Set()
const caddyRoutes = () => caddyConfig?.apps?.http?.servers?.ingress?.routes ?? []
function startCaddy() {
  const answer = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), { status })
  return Bun.serve({ port: CADDY, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname
    const text = await req.text()
    const data = text ? JSON.parse(text) : undefined
    const id   = path.startsWith('/id/') ? path.slice(4) : null
    const at   = id ? caddyRoutes().findIndex(r => r['@id'] === id) : -1
    if (req.method === 'GET' && path === '/config/') return answer(200, caddyConfig)
    if (req.method === 'PUT' && path === '/config/apps/http/servers/ingress') {
      caddyConfig = { apps: { http: { servers: { ingress: data } } } }
      return answer(200)
    }
    // Outpost reads the order back after every write and PATCHes the array to
    // settle it, then sets the access log by POSTing the whole config; a
    // stand-in without these fails every /route at its last step, after the
    // route landed, so no rebind is asked.
    if (req.method === 'POST' && path === '/config/' && caddyConfig) {
      caddyConfig = data
      return answer(200)
    }
    if (path === '/config/apps/http/servers/ingress/routes' && req.method === 'GET')
      return caddyConfig ? answer(200, caddyRoutes()) : answer(400, { error: 'invalid traversal path at: config/apps/http/servers/ingress' })
    if (path === '/config/apps/http/servers/ingress/routes' && req.method === 'PATCH') {
      caddyConfig.apps.http.servers.ingress.routes = data
      return answer(200)
    }
    if (req.method === 'POST' && path === '/config/apps/http/servers/ingress/routes') {
      if (!caddyConfig) return answer(400, { error: 'invalid traversal path at: config/apps/http/servers/ingress' })
      caddyRoutes().push(data)
      return answer(200)
    }
    if (id && at < 0) return answer(404, { error: `unknown object ID '${id}'` })
    if (req.method === 'PATCH')  { caddyRoutes()[at] = data; return answer(200) }
    if (req.method === 'DELETE') { caddyRoutes().splice(at, 1); return answer(200) }
    unanswered.add(`${req.method} ${path}`)
    return answer(400, { error: `unexpected ${req.method} ${path}` })
  } })
}
let caddy  = null
let bucket = null

// ─── Harness ─────────────────────────────────────────────────────────────

const children = []
const sleep    = ms => new Promise(r => setTimeout(r, ms))
let failed = 0, passed = 0

function start(args, { echo = false } = {}) {
  const child = spawn(process.execPath, args, {
    cwd: ROOT, env: ENV, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.out = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', d => { child.out += d; if (echo) process.stdout.write(d) })
  children.push(child)
  return child
}

const exited = child => new Promise(r => child.exitCode !== null ? r() : child.once('exit', r))
const until  = async (ask, ms) => {
  for (let t = 0; t < ms; t += 500) { if (await ask()) return true; await sleep(500) }
  return false
}
// A connect, not a fetch: the command port speaks TLS, and a plain-http fetch at it fails
// whether or not anything is listening.
const answers = port => new Promise(done => {
  const s = createConnection({ port, host: '127.0.0.1' })
  s.once('connect', () => { s.destroy(); done(true) })
  s.once('error',   () => done(false))
})

function check(name, ok) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}`)
  ok ? passed++ : failed++
}

async function call(path, { token, workspace, body, serviceMethod, method } = {}) {
  const headers = { accept: 'application/json' }
  if (body)          headers['content-type']     = 'application/json'
  if (token)         headers.authorization       = `Bearer ${token}`
  if (workspace)     headers['x-workspace-id']   = workspace
  if (serviceMethod) headers['x-service-method'] = serviceMethod
  const res  = await fetch(API + path, {
    method:  method ?? (body || serviceMethod ? 'POST' : 'GET'),
    headers, body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  return text ? JSON.parse(text) : null
}

const machine = () => JSON.parse(readFileSync(MACHINE, 'utf8'))

async function released(appId, auth) {
  const release = await call('/deployments', { ...auth, body: { appId } })
  let row = null
  await until(async () => {
    row = await call(`/deployments/${release?.id}`, auth)
    return ['success', 'failed'].includes(row?.status)
  }, 30_000)
  return row
}

async function cleanup() {
  for (const c of children) { try { process.kill(-c.pid, 'SIGTERM') } catch {} }
  caddy?.stop(true)
  bucket?.stop()
  await sleep(3000)
  for (const c of children) { try { process.kill(-c.pid, 'SIGKILL') } catch {} }
  for (const id of owned)
    for (const n of sh('docker', 'ps', '-a', '--filter', `label=fjs.app=${id}`, '--format', '{{.Names}}').stdout.split('\n').filter(Boolean))
      sh('docker', 'rm', '-f', n)
  for (const [name, tag] of built) { sh('docker', 'rm', '-f', name); sh('docker', 'rmi', tag) }
  if (!hadImage) sh('docker', 'rmi', IMAGE)
  rmSync(OWN, { recursive: true, force: true })
  if (existsSync(ASIDE)) renameSync(ASIDE, OWN)
  rmSync(SCRATCH, { recursive: true, force: true })
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => cleanup().then(() => process.exit(130)))

// ─── The run ─────────────────────────────────────────────────────────────

console.log('\nBasecamp — dev:outpost\n')

try {
  for (const port of [API_PORT, OUTPOST, STATIC, APP_PORT, CADDY])
    if (await answers(port))
      throw new Error(`port ${port} is already held — this would test a process it did not start`)
  if (sh('docker', 'info').status !== 0)
    throw new Error('no docker daemon answers — the container release needs one')

  if (existsSync(OWN)) renameSync(OWN, ASIDE)
  caddy = startCaddy()

  const seed = start(['db/seed.js'])
  await exited(seed)
  if (seed.exitCode !== 0) throw new Error(`db/seed.js exited ${seed.exitCode}\n${seed.out}`)

  start(['api/index.ts'])
  check('the API comes up on its own port and its own database',
    await until(() => fetch(`${API}/health`).then(r => r.ok, () => false), 30_000))

  // ── First run: enroll, come online ──
  let dev = start(['api/src/providers/outpost-dev.ts'], { echo: true })
  check('the launcher reports the machine ONLINE, not merely started',
    await until(() => dev.out.includes('is online'), 40_000))
  check('…and remembers which machine it is', existsSync(MACHINE))
  const first = machine()

  // ── A second launcher refuses the ports rather than sharing them ──
  const second = start(['api/src/providers/outpost-dev.ts'])
  await exited(second)
  check('a second launcher refuses the held port, by number',
    second.out.includes(`port ${OUTPOST} is already answering`))
  // Pinned the way Basecamp pins it: the certificate the launcher enrolled with.
  const health = await fetch(`https://localhost:${OUTPOST}/health`, {
    tls: { ca: first.cert, checkServerIdentity: () => undefined },
  }).then(r => r.json(), () => ({}))
  check('…and the first is still the machine answering', health.server_id === first.serverId)

  // ── A release reaches it, and the page comes back off the disk ──
  const { token } = await call('/auth/login', { body: { email: 'dev@knight.works', password: 'test1234' } })
  const auth = { token, workspace: first.workspaceId }

  // The Outpost posts its posture once at start: signed, accepted, graded, kept
  // (FJS-2713). This laptop is no fleet box, so what it grades is not asserted.
  let posture = null
  check('the machine\'s own posture report landed and was graded',
    await until(async () => {
      posture = await call(`/serverPostures/${first.serverId}`, { ...auth, serviceMethod: 'latest' }).catch(() => null)
      return posture?.reported === true
    }, 60_000))
  check('…every control answered, unknown where the box could not read',
    posture?.controls?.length > 0 && posture.controls.every(c => [true, false, 'unknown'].includes(c.ok)))

  // The heartbeat's runtime reading, stored as it came with the time it was read.
  // A part this laptop could not take is null, which is a shape and not a failure.
  const runtimeOf = async () => (await call(`/servers/${first.serverId}`, auth).catch(() => null))?.runtime ?? null
  let runtime = null
  check('a heartbeat carries the machine\'s runtime and the Server row holds it, with checked_at',
    await until(async () => !!(runtime = await runtimeOf())?.checked_at, 45_000))
  check('…naming its boot id, containers and units, each read or null',
    !!runtime && 'boot_id' in runtime && [runtime.containers, runtime.units].every(p => p === null || Array.isArray(p)))

  // Its own app rather than whichever one the seed put in this workspace:
  // the seed spreads its app kinds across workspaces by a counter.
  const environment = (await call('/environments', auth))?.data?.[0]
  const slug = `pasted-${process.pid}`
  const app  = await call('/apps', { ...auth, body: {
    environmentId: environment?.id, name: 'pasted', slug, kind: 'static',
    source: { kind: 'inline', files: [
      { path: 'index.html', content: '<!doctype html><title>pasted</title><h1>served off this laptop</h1>' },
    ] },
  } })
  check('an inline app is made in the workspace the machine enrolled into', !!app?.id)

  // A seeded placement on a machine that does not exist sits beside it, as it
  // would for anybody who places a seeded app on their laptop — the executor
  // has to pick the replica it can REACH, not the first one that says online.
  //
  // The decoy is replica 0 and this laptop replica 5, because the executor
  // walks placements in replica order: tied at 0, the order is the database's,
  // and a run that happened to list the laptop first would pass against the
  // bug this exists for.
  const decoy = ((await call('/servers?$limit=200', auth))?.data ?? [])
    .find(s => s.status === 'online' && s.id !== first.serverId)
  check('the seed left an online machine with no outpost to place beside it', !!decoy)
  await call(`/apps/${app.id}`, { ...auth, serviceMethod: 'place', body: { serverId: decoy?.id, replicaIndex: 0 } })
  await call(`/apps/${app.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 5 } })

  const shipped = await released(app.id, auth)
  check('a release goes to the replica that can be reached', shipped?.status === 'success')
  check('…and the page is served off this laptop',
    (await fetch(`http://localhost:${STATIC}/${slug}/`).then(r => r.text(), () => '')).includes('served off this laptop'))

  // ── Stopped the way `bun run stop` stops it: a SIGTERM to the launcher ──
  process.kill(dev.pid, 'SIGTERM')
  check('stopping the launcher takes its Outpost with it — both ports free',
    await until(async () => !(await answers(OUTPOST)) && !(await answers(STATIC)), 10_000))

  // ── A restart is the same machine ──
  dev = start(['api/src/providers/outpost-dev.ts'])
  check('a restart comes online again', await until(() => dev.out.includes('is online'), 40_000))
  check('…as the SAME server row', machine().serverId === first.serverId)
  const rows = ((await call('/servers?$limit=200', auth))?.data ?? []).filter(s => s.slug === 'dev-outpost')
  check('…and the fleet has exactly one of it', rows.length === 1)

  // ── A lost identity file finds the row it left, under a new key pair ──
  process.kill(dev.pid, 'SIGTERM')
  await until(async () => !(await answers(OUTPOST)), 10_000)
  rmSync(MACHINE)
  dev = start(['api/src/providers/outpost-dev.ts'])
  const back = await until(() => dev.out.includes('is online'), 40_000)
  check('a lost identity file re-enrolls the row it left behind', back)
  if (!back) throw new Error(`re-enrollment did not come online:\n${dev.out}`)
  check('…which is the same row', machine().serverId === first.serverId)
  check('…under a NEW key pair', machine().signingKey !== first.signingKey)

  // The row has to hold the new public half and the machine the hub's, or a
  // re-enrolled machine is one whose heartbeats or commands are all refused.
  const after = await released(app.id, auth)
  check('a release after re-enrolling still reaches the machine', after?.status === 'success')

  // ── A container app, released the way the app screen releases one ──
  // `{ appId }` and nothing else: the image is the one its SOURCE names, and
  // the release carries it to /pull, /deploy and /health-check on this
  // laptop's own daemon.
  // Every runtime column set, so each one is read back off the container the
  // daemon started rather than off the request (`FJS-1605`). whoami answers
  // any path, so `/health` proves the path is asked, not that it is checked.
  const name = `whoami-${process.pid}`
  const box  = await call('/apps', { ...auth, body: {
    environmentId: environment?.id, name, slug: name, kind: 'container',
    source: { kind: 'image', image: IMAGE },
    port: APP_PORT, containerPort: 80, healthCheck: '/health', cpuLimit: 0.5, memLimitMb: 64,
  } })
  if (!box?.id) throw new Error(`the app was not made: ${JSON.stringify(box)}`)
  await call('/variables', { ...auth, body: { appId: box.id, key: 'WHOAMI_NAME', value: name } })
  owned.push(box.id)
  routeId = `fjs-${box.id}`
  await call(`/apps/${box?.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 0 } })

  const ran   = await released(box?.id, auth)
  const steps = ran?.steps ?? []
  if (ran?.status !== 'success')
    console.log(`\n${ran?.error ?? ''}\n${steps.map(s => `    ${s.status.padEnd(8)} ${s.name}  ${s.output ?? ''}`).join('\n')}\n`)
  container = named(box.id)
  check('a container app releases through the real daemon', ran?.status === 'success')
  check('…recording the image its source names', ran?.toImage === IMAGE)
  check('…which a step PULLED', steps.some(s => /pull/i.test(s.name) && s.status === 'success'))

  const imageId = sh('docker', 'image', 'inspect', '--format', '{{.Id}}', IMAGE).stdout.trim()
  const running = sh('docker', 'inspect', '--format', '{{.Image}}', container).stdout.trim()
  check('…and the digest it records is the bytes the daemon holds', !!imageId && ran?.builtImage === imageId)
  check('…the bytes the container named for the app is running', !!imageId && running === imageId)
  check('…answering on the port its columns name, with its variable',
    (await fetch(`http://localhost:${APP_PORT}/`).then(r => r.text(), () => '')).includes(`Name: ${name}`))
  const limits = sh('docker', 'inspect', '--format', '{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}}', container).stdout.trim()
  check('…started with the limits its columns name', limits === `500000000 ${64 * 1024 * 1024}`)
  check('…and its health step asked the path', steps.some(s => /health/i.test(s.name) && s.status === 'success'))
  check('…and the next heartbeat reports its container running',
    await until(async () => (await runtimeOf())?.containers?.some(c => c.app_id === box.id && c.state === 'running' && !c.replaced), 45_000))

  const again = await released(box?.id, auth)
  const held  = sh('docker', 'ps', '-a', '--filter', `name=^${container}$`, '--format', '{{.ID}}').stdout.trim().split('\n').filter(Boolean)
  check('a second release replaces the container rather than adding one', again?.status === 'success' && held.length === 1)

  // ── Two volumes: each its own host directory, each mounted (`FJS-D2529`) ──
  // An extra volume left unmounted writes into the container's layer and is
  // gone at the next release, so the mounts are read off the daemon.
  const twoName = `two-vol-${process.pid}`
  const two = await call('/apps', { ...auth, body: {
    environmentId: environment?.id, name: twoName, slug: twoName, kind: 'container',
    source: { kind: 'image', image: IMAGE }, volumePath: '/data',
    extraVolumes: [{ name: 'repos', path: '/srv/repos' }, { name: 'conf', path: '/etc/conf' }],
  } })
  if (two?.id) owned.push(two.id)
  await call(`/apps/${two?.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 0 } })
  const twoRan = await released(two?.id, auth)
  if (twoRan?.status !== 'success')
    console.log(`\n${twoRan?.error ?? ''}\n${(twoRan?.steps ?? []).map(s => `    ${s.status.padEnd(8)} ${s.name}  ${s.output ?? ''}`).join('\n')}\n`)
  const mounts = JSON.parse(sh('docker', 'inspect', '--format', '{{json .Mounts}}', named(two?.id).trim()).stdout || '[]')
  const bound  = (src, dst) => mounts.some(m => m.Type === 'bind' && m.Source === src && m.Destination === dst)
  const twoDir = join(OWN, 'apps', String(two?.id))
  check('a two-volume app releases through the real daemon', twoRan?.status === 'success')
  check('…with data bound at its volumePath', bound(join(twoDir, 'data'), '/data'))
  check('…and each other volume bound at its own path from volumes/<name>',
    bound(join(twoDir, 'volumes', 'repos'), '/srv/repos') && bound(join(twoDir, 'volumes', 'conf'), '/etc/conf'))

  // ── A group: two Apps that reach each other by service name (FJS-D2530) ──
  // A sibling left on the default bridge starts healthy and resolves nothing,
  // so the name is resolved on the network itself, and the loose App above is
  // read off the daemon to still be on the default bridge.
  const groupSlug = `grp-${process.pid}`
  const groupBp = await call('/blueprints', { ...auth, serviceMethod: 'import', body: { text: [
    'services:', '  web:', `    image: ${IMAGE}`, '    depends_on: [echo]', '  echo:', `    image: ${IMAGE}`,
    'x-blueprint:', `  slug: ${groupSlug}`, '  name: Group', '  category: Test', '  description: Two services.', '  version: "1"', '  main: web', '  port: 80', '',
  ].join('\n') } })
  const groupMain = await call('/apps', { ...auth, serviceMethod: 'fromBlueprint', body: { blueprintId: groupBp?.id, environmentId: environment?.id, name: groupSlug } })
  const groupEcho = (await call(`/apps?groupId=${groupMain?.id}&composeService=echo`, auth))?.data?.[0]
  for (const a of [groupMain, groupEcho]) if (a?.id) owned.push(a.id)
  for (const a of [groupEcho, groupMain])
    await call(`/apps/${a?.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 0 } })
  const mainEarly = await released(groupMain?.id, auth)
  // The refusal is the first step's output; a release refused before it starts keeps no error of its own.
  check('a sibling released before what it depends on is refused by name (FJS-D2532)',
    mainEarly?.status === 'failed' && (mainEarly?.steps ?? []).some(s => String(s.output ?? '').includes(`Release ${groupEcho?.slug} first`)))
  const echoRan = await released(groupEcho?.id, auth)
  const mainRan = await released(groupMain?.id, auth)
  if (mainRan?.status !== 'success')
    console.log(`\n${mainRan?.error ?? ''}\n${(mainRan?.steps ?? []).map(s => `    ${s.status.padEnd(8)} ${s.name}  ${s.output ?? ''}`).join('\n')}\n`)
  const networksOf = (id) => Object.keys(JSON.parse(sh('docker', 'inspect', '--format', '{{json .NetworkSettings.Networks}}', named(id)?.trim() ?? '').stdout || '{}'))
  const groupNet = networksOf(groupMain?.id).find(n => n.startsWith('fjs-g-'))
  check('both siblings release, the main after the one it depends on', echoRan?.status === 'success' && mainRan?.status === 'success')
  check('…each joined to one group network', !!groupNet && networksOf(groupEcho?.id).includes(groupNet))
  const reached = groupNet ? sh('docker', 'run', '--rm', '--network', groupNet, 'busybox:1.36', 'wget', '-qO-', '-T', '5', 'http://echo:80/') : { stdout: '' }
  check('…where the service name echo answers over HTTP', /Hostname: /.test(reached.stdout))
  check('an App in no group is still on the default bridge only', JSON.stringify(networksOf(two?.id)) === '["bridge"]')
  for (const a of [groupMain, groupEcho]) for (const n of sh('docker', 'ps', '-aq', '--filter', `label=fjs.app=${a?.id}`).stdout.split('\n').filter(Boolean)) sh('docker', 'rm', '-f', n)
  if (groupNet) sh('docker', 'network', 'rm', groupNet)

  // Backed up and put back, every volume rides in the one archive: the data at
  // its root, each other volume under volumes/<name>/ behind a volumes.json
  // listed first. A volume left out would be data lost with no error.
  writeFileSync(join(twoDir, 'data', 'app.db'), 'two-volume database')
  mkdirSync(join(twoDir, 'volumes', 'repos', 'r1'), { recursive: true })
  writeFileSync(join(twoDir, 'volumes', 'repos', 'r1', 'HEAD'), 'ref: main')
  writeFileSync(join(twoDir, 'volumes', 'conf', 'app.conf'), 'port=1')
  const twoTaken = await call('/appBackups', { ...auth, serviceMethod: 'take', body: { appId: two?.id, serverId: first.serverId } })
  const twoArchive = twoTaken?.location?.split('/').pop()
  const twoListed  = twoArchive ? sh('docker', 'run', '--rm', '--mount', `type=bind,src=${join(OWN, 'backups')},dst=/out,readonly`, 'busybox:1.36',
    'tar', '-tzf', `/out/${twoArchive}`).stdout.split('\n') : []
  check('a two-volume backup archives the data root and each volume behind a volumes.json listed first',
    twoTaken?.status === 'success' && twoTaken?.fileCount === 3 && twoListed[0] === 'volumes.json'
      && twoListed.includes('./app.db') && twoListed.includes('volumes/repos/r1/HEAD') && twoListed.includes('volumes/conf/app.conf'))
  // The restore refuses a directory a container holds, so the drive's own container goes first.
  sh('docker', 'rm', '-f', named(two?.id).trim())
  writeFileSync(join(twoDir, 'volumes', 'repos', 'r1', 'HEAD'), 'changed after the backup')
  rmSync(join(twoDir, 'volumes', 'conf', 'app.conf'))
  writeFileSync(join(twoDir, 'data', 'app.db'), 'changed after the backup')
  mkdirSync(join(OWN, 'restore'), { recursive: true })
  if (twoArchive) writeFileSync(join(OWN, 'restore', 'two.tar.gz'), readFileSync(join(OWN, 'backups', twoArchive)))
  const twoBack = await call(`/apps/${two?.id}`, { ...auth, serviceMethod: 'restoreVolume', body: { serverId: first.serverId, path: 'two.tar.gz', isOverwriting: true } })
  const holds = (path, text) => existsSync(path) && readFileSync(path, 'utf8') === text
  check('…and a restore puts the data and both volumes back where they were',
    twoBack?.files === 3 && holds(join(twoDir, 'data', 'app.db'), 'two-volume database')
      && holds(join(twoDir, 'volumes', 'repos', 'r1', 'HEAD'), 'ref: main') && holds(join(twoDir, 'volumes', 'conf', 'app.conf'), 'port=1'))
  check('…leaving no volumes/ or volumes.json behind in data',
    !existsSync(join(twoDir, 'data', 'volumes')) && !existsSync(join(twoDir, 'data', 'volumes.json')))

  // ── A hostname added with no release reaches the machine's Caddy ──
  // The domain:dns job pushes it; nothing here presses deploy. Its zone is
  // skipped (no edge account), and the route is pushed anyway.
  let runningId  = sh('docker', 'inspect', '--format', '{{.Id}}', container).stdout.trim()
  const releases  = (await call(`/deployments?appId=${box.id}`, auth))?.data?.length
  const hostname  = `${name}.example.test`
  const domain    = await call('/domains', { ...auth, body: { appId: box.id, hostname } })
  const routeOf   = () => caddyRoutes().find(r => r['@id'] === routeId)
  const routed    = await until(() => routeOf()?.match?.[0]?.host?.includes(hostname), 30_000)
  check('a Domain added after the release is routed on the machine with nobody pressing release', routed)
  check('…dialing the port the container published',
    routeOf()?.handle?.[0]?.upstreams?.[0]?.dial === `127.0.0.1:${APP_PORT}`)
  // The container was released with no hostname, so its port answers on every
  // interface, around Caddy. The route moved and the bind did not, and that
  // is a release of the live bytes (`FJS-D577`).
  let rebound = null
  await until(async () => {
    rebound = ((await call(`/deployments?appId=${box.id}`, auth))?.data ?? []).find(d => d.trigger === 'rebind')
    return ['success', 'failed'].includes(rebound?.status)
  }, 60_000)
  check('…and the stale bind is moved by a release of its own', rebound?.status === 'success'
    && (await call(`/deployments?appId=${box.id}`, auth))?.data?.length === releases + 1)
  check('…of the bytes that were live, built nothing', rebound?.builtImage === imageId && rebound?.toImage === IMAGE)
  check('…which binds the port to loopback',
    sh('docker', 'inspect', '--format', '{{json .HostConfig.PortBindings}}', container).stdout.includes('"HostIp":"127.0.0.1"'))
  runningId = sh('docker', 'inspect', '--format', '{{.Id}}', container).stdout.trim()

  // ── A release the machine refuses leaves the live one serving ──
  // With Caddy gone, /deploy refuses an app that has a hostname. A release
  // that stopped the old container first and only then asked /deploy took
  // the app down for a release that never started (`FJS-1682`).
  caddy.stop(true)
  const refused = await released(box.id, auth)
  const said    = (refused?.steps ?? []).find(s => s.status === 'failed' && /caddy/i.test(s.output ?? ''))
  if (refused?.status !== 'failed' || !said)
    console.log(`\n${refused?.status}\n${(refused?.steps ?? []).map(s => `    ${s.status.padEnd(8)} ${s.name}  ${s.output ?? ''}`).join('\n')}\n`)
  check('a release the machine refuses fails, naming why', refused?.status === 'failed' && !!said)
  check('…and the container it would have replaced is still the one running',
    sh('docker', 'inspect', '--format', '{{.Id}} {{.State.Running}}', container).stdout.trim() === `${runningId} true`)
  check('…still answering',
    (await fetch(`http://localhost:${APP_PORT}/`).then(r => r.text(), () => '')).includes(`Name: ${name}`))
  caddy = startCaddy()
  // A rebind is skipped while a failed release is newer than the last success
  // (`FJS-4129`), and the refusal above is one.
  check('…and with Caddy back the next release lands', (await released(box.id, auth))?.status === 'success')

  await call(`/domains/${domain?.id}`, { ...auth, method: 'DELETE' })
  // Gone only counts after it was there.
  check('…and deleted, its route goes with it', routed && await until(() => !routeOf(), 30_000))
  // Loopback with no route in front of it reaches nothing, so the last
  // hostname gone is a release too.
  let unbound = null
  await until(async () => {
    unbound = ((await call(`/deployments?appId=${box.id}`, auth))?.data ?? []).filter(d => d.trigger === 'rebind')
    return unbound.length === 2 && ['success', 'failed'].includes(unbound.find(d => d.id !== rebound?.id)?.status)
  }, 60_000)
  check('…and the release that follows puts the port back on every interface',
    unbound?.find(d => d.id !== rebound?.id)?.status === 'success'
      && !sh('docker', 'inspect', '--format', '{{json .HostConfig.PortBindings}}', container).stdout.includes('127.0.0.1'))
  check(`the Caddy stand-in answered every admin call${unanswered.size ? `, but not ${[...unanswered].join(', ')}` : ''}`, !unanswered.size)

  // ── Adopting an app's data: an archive on the machine, into its directory ──
  // Placed and never released, the order an adoption takes: the files land
  // before a container holds them (`FJS-D943`), as plain files on the host
  // (`FJS-D1544`).
  const adopt = await call('/apps', { ...auth, body: {
    environmentId: environment?.id, name: `adopt-${process.pid}`, slug: `adopt-${process.pid}`, kind: 'container',
    source: { kind: 'image', image: IMAGE }, volumePath: '/data',
  } })
  const dataDir = join(OWN, 'apps', String(adopt?.id), 'data')
  await call(`/apps/${adopt?.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 0 } })
  const tree = join(OWN, 'restore', 'tree')
  mkdirSync(tree, { recursive: true })
  writeFileSync(join(tree, 'app.db'), 'the adopted database')
  sh('tar', '-czf', join(OWN, 'restore', 'adopt.tar.gz'), '-C', tree, 'app.db')
  const restore = (body) => call(`/apps/${adopt?.id}`, { ...auth, serviceMethod: 'restoreVolume', body: { serverId: first.serverId, ...body } })
  const restored = await restore({ path: 'adopt.tar.gz' })
  check('an archive on the machine restores into the app\'s data directory', restored?.data_dir === dataDir && restored?.files === 1)
  check('…a plain file on the host holding the bytes the archive did',
    existsSync(join(dataDir, 'app.db')) && readFileSync(join(dataDir, 'app.db'), 'utf8') === 'the adopted database')
  const again2 = await restore({ path: 'adopt.tar.gz' })
  check('a second restore into a directory with files is refused in the machine\'s words', /overwrite: true/.test(again2?.detail ?? ''))
  const off = await restore({ path: '/etc/passwd' })
  check('…and a path off the restore directory is refused', /under/.test(off?.detail ?? ''))

  // ── Backing it up: the data tarred on the machine, the path recorded (`FJS-1782`) ──
  const taken = await call('/appBackups', { ...auth, serviceMethod: 'take', body: { appId: adopt?.id, serverId: first.serverId } })
  check('an app\'s data is archived on its machine and the row says where',
    taken?.status === 'success' && taken?.fileCount === 1 && taken?.location?.startsWith(`${join(OWN, 'backups')}/`))
  check('…and the archive holds the file the directory did',
    taken?.location && sh('docker', 'run', '--rm', '--mount', `type=bind,src=${join(OWN, 'backups')},dst=/out,readonly`, 'busybox:1.36',
      'tar', '-tzf', `/out/${taken.location.split('/').pop()}`).stdout.includes('app.db'))

  // ── An app's archive downloaded, uploaded to another app, restored there ──
  // The bucket is the S3 stand-in in this process; the Outpost fetches and
  // PUTs on the host, so 127.0.0.1 reaches it.
  bucket = startS3Sink()
  const dest = await call('/backupDestinations', { ...auth, body: {
    name: `archives-${process.pid}`, endpoint: bucket.url, region: bucket.region, bucket: 'archives', secret: bucket.credential,
  } })
  const archived = async (name) => {
    const made = await call('/apps', { ...auth, body: {
      environmentId: environment?.id, name: `${name}-${process.pid}`, slug: `${name}-${process.pid}`, kind: 'container',
      source: { kind: 'image', image: IMAGE }, volumePath: '/data', backupDestinationId: dest?.id,
    } })
    await call(`/apps/${made?.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 0 } })
    return { ...made, dataDir: join(OWN, 'apps', String(made?.id), 'data') }
  }
  const from = await archived('from')
  mkdirSync(from.dataDir, { recursive: true })
  const write = (dir, line) => { const d = new Database(join(dir, 'app.db')); d.run('CREATE TABLE IF NOT EXISTS note (line TEXT)'); d.run('INSERT INTO note VALUES (?)', [line]); d.close() }
  const lines = (dir) => { const d = new Database(join(dir, 'app.db'), { readonly: true }); try { return d.query('SELECT line FROM note').all().map(r => r.line) } finally { d.close() } }
  write(from.dataDir, 'written before the download')
  const sent = await call('/appBackups', { ...auth, serviceMethod: 'take', body: { appId: from.id, serverId: first.serverId, destinationId: dest?.id } })
  check('an app with a destination is archived into its bucket by an Outpost that is not root (FJS-3793)',
    sent?.status === 'success' && !!sent?.location && !sent.location.startsWith('/') && !sent?.error)
  const link  = await call(`/appBackups/${sent?.id}`, { ...auth, serviceMethod: 'download' })
  const bytes = link?.url ? new Uint8Array(await (await fetch(link.url)).arrayBuffer()) : new Uint8Array()
  check('…and downloads by its link as the bytes the machine took',
    bytes.byteLength > 0 && createHash('sha256').update(bytes).digest('hex') === sent?.sha256 && link?.name?.startsWith(`${from.slug}-`))

  const to = await archived('to')
  const upload = async (name, body) => {
    const signed = await call('/appBackups', { ...auth, serviceMethod: 'upload', body: { appId: to.id, name } })
    const res = await fetch(API + signed?.url, { method: 'PUT', body })
    return { status: res.status, row: await res.json().catch(() => null) }
  }
  const landed = await upload(link?.name, bytes)
  check('that archive uploaded to a second app lands as a row of its own',
    landed.status === 201 && landed.row?.appId === to.id && landed.row?.kind === 'found' && landed.row?.sha256 === sent?.sha256)
  const restoreTo = (body) => call(`/apps/${to.id}`, { ...auth, serviceMethod: 'restoreVolume', body: { serverId: first.serverId, ...body } })
  const restoredTo = await restoreTo({ backupId: landed.row?.id })
  check('…which Restore puts on the machine', restoredTo?.data_dir === to.dataDir && restoredTo?.files === 1)
  check('…holding the row the first app wrote before the download',
    existsSync(join(to.dataDir, 'app.db')) && lines(to.dataDir).join() === 'written before the download')

  // A bare `.db` is wrapped on the way in and replaces that database only (`FJS-D1724`).
  write(from.dataDir, 'written after it')
  writeFileSync(join(to.dataDir, 'upload.txt'), 'a file beside the database')
  const bare = await upload('app.db', readFileSync(join(from.dataDir, 'app.db')))
  check('a bare .db uploads as a wrapped archive', bare.status === 201 && /\.db\.tar\.gz$/.test(bare.row?.location ?? ''))
  const swapped = await restoreTo({ backupId: bare.row?.id, isOverwriting: true })
  check('…whose Restore replaces that database',
    swapped?.per_file === true && lines(to.dataDir).join() === 'written before the download,written after it')
  check('…and leaves the volume\'s other files', existsSync(join(to.dataDir, 'upload.txt')))

  // ── An image built where the workspace is, released by digest (`FJS-D942`) ──
  // `fli basecamp:deploy` from an app root: build here, load onto the machine
  // (this laptop's daemon, so nothing is shipped), release the image id. The
  // App's source is a git repository that does not exist, so a release that
  // built anything would fail on the clone.
  const me     = await call('/account/me', auth).catch(() => null)
  const minted = await call('/apiKeys', { ...auth, body: {
    userId: me?.id ?? me?.user?.id, name: `deploy-${process.pid}`, scopes: ['apps:read', 'deployments:read', 'deployments:write'],
  } })
  const fliApp = await call('/apps', { ...auth, body: {
    environmentId: environment?.id, name: `fli-${process.pid}`, slug: `fli-${process.pid}`, kind: 'container',
    source: { kind: 'git', repo: 'https://git.invalid/nothing.git' },
  } })
  owned.push(fliApp?.id)
  await call(`/apps/${fliApp?.id}`, { ...auth, serviceMethod: 'place', body: { serverId: first.serverId, replicaIndex: 0 } })
  const appDir = join(OWN, 'fli-app')
  // `db/schema.lite` is what fli reads as an app root; without one it walks up to
  // basecamp's own. No model, or the preflight refuses a history that cannot build it.
  mkdirSync(join(appDir, 'deploy'), { recursive: true })
  mkdirSync(join(appDir, 'db'), { recursive: true })
  writeFileSync(join(appDir, 'db', 'schema.lite'), '// marks the app root\n')
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'fli-app', private: true }))
  writeFileSync(join(appDir, 'deploy', 'Dockerfile'), `FROM ${IMAGE}\nLABEL fjs.verify=${process.pid}\n`)
  // A release is a commit, and under this repository's ignored `.outpost` the app has none.
  sh('git', '-C', appDir, 'init', '-q')
  sh('git', '-C', appDir, 'add', '.')
  sh('git', '-C', appDir, '-c', 'user.name=verify', '-c', 'user.email=verify@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'release')
  // An entry in basecamps.json is the only way to name a Basecamp, and the
  // developer's own file would send this run's App id to their real fleet. HOME
  // stays theirs, for the docker client and `~/.ssh/config`.
  const fliHome = join(SCRATCH, 'fli-home')
  writeBasecamp('dev', { url: API, apiKey: minted?.token ?? '' }, { home: fliHome })
  // Awaited: the Caddy stand-in answers from this process, and a blocked loop
  // times out the Outpost's route write, which fails the release.
  const fli = await spawned(process.execPath, [join(ROOT, '..', 'cli', 'bin', 'fli.js'), 'basecamp:deploy', '--app', String(fliApp?.id), '--basecamp', 'dev', '--server', 'localhost'], {
    cwd: appDir, env: { ...ENV, XDG_CONFIG_HOME: join(fliHome, '.config') }, timeout: 300_000,
  })
  const tag  = `fjs-${fliApp?.id}:`
  const made = sh('docker', 'image', 'ls', '--format', '{{.Repository}}:{{.Tag}} {{.ID}}').stdout.split('\n').find(l => l.startsWith(tag))
  if (made) built.push([`fjs-${fliApp?.id}`, made.split(' ')[0]])
  if (fli.status !== 0) console.log(`\n${fli.stdout}\n${fli.stderr}\n`)
  check('fli basecamp:deploy builds here and releases what it built', fli.status === 0 && !!made)
  const fliRelease = ((await call(`/deployments?appId=${fliApp?.id}`, auth))?.data ?? [])[0]
  const steps2  = (await call(`/deployments/${fliRelease?.id}`, auth))?.steps ?? []
  const madeId  = made ? sh('docker', 'image', 'inspect', '--format', '{{.Id}}', made.split(' ')[0]).stdout.trim() : null
  check('…naming the image id as the release\'s bytes', !!madeId && fliRelease?.builtImage === madeId && fliRelease?.status === 'success')
  check('…and building nothing from the app\'s git source', steps2.length > 0 && !steps2.some(s => /build/i.test(s.name)))
  check('…the container runs those bytes',
    !!madeId && sh('docker', 'inspect', '--format', '{{.Image}}', named(fliApp?.id) ?? '').stdout.trim() === madeId)
} catch (err) {
  console.log(`\n  ✗ ${err.message}`)
  failed++
} finally {
  await cleanup()
  console.log(`\n${passed}/${passed + failed} checks passed\n`)
  process.exit(failed ? 1 : 0)
}
