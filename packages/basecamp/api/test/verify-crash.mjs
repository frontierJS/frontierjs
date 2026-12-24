/*
 * verify-crash.mjs — an app Basecamp released crashes, and the picked places hear it once.
 *
 *   bun run verify:crash
 *
 * `crash.test.ts` holds Basecamp's half against a request the test makes, and
 * notifications' `crash-ping.test.ts` the app's half against a stand-in hub.
 * Neither can see whether the two meet: that a release hands the container an
 * address it can really reach and the id of its own App, that the report leaves
 * before the process exits, and that the window outlives the restart Docker
 * makes. So the app here is a real container, released by a real Basecamp
 * through a real Outpost, and nothing in it is configured by this file but the
 * ntfy pair an operator would set as Variables.
 *
 * It needs no browser. It needs docker, and the ports `verify:outpost` takes
 * except Caddy's: 7120, 7126, 8180 and 8181.
 *
 * Traps:
 *   - The container reaches this machine by the docker bridge's gateway, never
 *     `localhost`, so FRONTIER_API_URL names the gateway and the listener binds
 *     every interface. A machine will not enroll with that address, so it
 *     enrolls against loopback first and Basecamp restarts. A firewall that drops bridge traffic is refused by name.
 *   - The crash signal is sent from inside the container. `docker kill` marks
 *     it stopped by hand, whatever signal it carries, and the restart policy
 *     then leaves it down.
 *   - The ten-minute window is aged by rewriting its file in the container; the
 *     app's clock is not this file's to move.
 *   - `.outpost/` is the developer's: moved aside, put back.
 */

// What `fli prove` queues on: this checkout's ports.
export const holds = ['ports']

import { spawn, spawnSync }                                          from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir }                                                    from 'node:os'
import { dirname, join }                                             from 'node:path'
import { fileURLToPath }                                             from 'node:url'
import { createConnection }                                          from 'node:net'
import { portFor }                                                   from '@frontierjs/cli/core/ports.js'

const ROOT     = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const API_PORT = await portFor(import.meta.url, 'be')
const API      = `http://localhost:${API_PORT}`
const APP_PORT = await portFor(import.meta.url, 'be', { service: 6 })
// The launcher's two, which it binds and this run only reaches.
const OUTPOST  = await portFor(import.meta.url, 'be', { env: 'dev', project: 'outpost' })
const STATIC   = await portFor(import.meta.url, 'be', { env: 'dev', project: 'outpost', service: 1 })
const SCRATCH  = mkdtempSync(join(tmpdir(), 'basecamp-crash-'))
const OWN      = join(ROOT, '.outpost')
const ASIDE    = join(ROOT, `.outpost.aside-${process.pid}`)
const BASE     = 'oven/bun:1.4.5'
const TAG      = `fjs-verify-crash:${process.pid}`
const FALLBACK = 'crash-drive-fallback'
const RECORD   = '/data/.crash-ping'
const WINDOW   = 10 * 60_000

const sh      = (...argv) => spawnSync(argv[0], argv.slice(1), { encoding: 'utf8' })
const sleep   = ms => new Promise(r => setTimeout(r, ms))
const gateway = sh('docker', 'network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}').stdout.trim()

// ─── The listener: the webhook, the workspace's ntfy and the app's own ────

const heard = []
const listener = Bun.serve({ port: 0, hostname: '0.0.0.0', async fetch(req) {
  heard.push({
    path:     new URL(req.url).pathname,
    title:    req.headers.get('Title'),
    priority: req.headers.get('Priority'),
    body:     await req.text(),
  })
  return Response.json({ id: 'drive' })
} })
const hooks    = () => heard.filter(h => h.path === '/picked')
const unpicked = () => heard.filter(h => h.path === '/unpicked')
// The seeded fleet may push about its own monitors, so a push is counted by title.
const pushes   = () => heard.filter(h => h.path.includes('-critical-') && / crashed$/.test(h.title ?? ''))
const direct   = () => heard.filter(h => h.path === `/${FALLBACK}`)
const tally    = () => [hooks().length, pushes().length, direct().length].join()

const ENV = {
  ...process.env,
  DATABASE_URL:     join(SCRATCH, 'basecamp.db'),
  AUDIT_PATH:       join(SCRATCH, 'audit.db'),
  PORT:             String(API_PORT),
  BASECAMP_URL:     API,
  NTFY_BASE_URL:    `http://127.0.0.1:${listener.port}`,
  NTFY_TOKEN:       '',
}

// ─── Harness ─────────────────────────────────────────────────────────────

const children = []
let app = null
let failed = 0, passed = 0

function start(args, env = {}) {
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...ENV, ...env }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  child.out = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', d => { child.out += d; if (process.env.DEBUG) process.stdout.write(d) })
  children.push(child)
  return child
}

const exited = child => new Promise(r => child.exitCode !== null ? r() : child.once('exit', r))
const until  = async (ask, ms) => {
  for (const end = Date.now() + ms; Date.now() < end;) { if (await ask()) return true; await sleep(250) }
  return false
}
const answers = port => new Promise(done => {
  const s = createConnection({ port, host: '127.0.0.1' })
  s.once('connect', () => { s.destroy(); done(true) })
  s.once('error',   () => done(false))
})

function check(name, ok) {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}`)
  ok ? passed++ : failed++
}

async function call(path, { token, workspace, body, serviceMethod } = {}) {
  const headers = { accept: 'application/json' }
  if (body)          headers['content-type']     = 'application/json'
  if (token)         headers.authorization       = `Bearer ${token}`
  if (workspace)     headers['x-workspace-id']   = workspace
  if (serviceMethod) headers['x-service-method'] = serviceMethod
  const res  = await fetch(API + path, {
    method: body || serviceMethod ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} ${serviceMethod ?? ''} answered ${res.status}: ${text.slice(0, 500)}`)
  return text ? JSON.parse(text) : null
}

const container = () => sh('docker', 'ps', '-a', '--filter', `label=fjs.app=${app?.id}`, '--format', '{{.Names}}').stdout.trim().split('\n')[0]
const inspect   = format => sh('docker', 'inspect', '--format', format, container()).stdout.trim()
const appIsUp   = () => fetch(`http://localhost:${APP_PORT}/health`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)
const record    = () => {
  try { return JSON.parse(sh('docker', 'exec', container(), 'cat', RECORD).stdout) } catch { return null }
}

/** Kills the app with an uncaught throw and waits for Docker to bring it back. */
async function crash() {
  const before = Number(inspect('{{.RestartCount}}'))
  sh('docker', 'exec', container(), 'sh', '-c', 'kill -USR2 1')
  if (!await until(async () => Number(inspect('{{.RestartCount}}')) === before + 1 && await appIsUp(), 60_000))
    throw new Error(`the app did not come back from its crash: ${inspect('{{json .State}}')}`)
  return true
}

/** The window's file as it would read eleven minutes from now. */
function ageWindow() {
  const r = record()
  const aged = JSON.stringify({ ...r, pingedAt: r.pingedAt - WINDOW - 60_000 })
  sh('docker', 'exec', container(), 'bun', '-e', `require('fs').writeFileSync('${RECORD}', '${aged}')`)
}

// Long enough for a second delivery to show: a retried job re-sends to both.
const settle = () => sleep(8000)

async function buildImage() {
  const dir = join(OWN, 'crash-app')   // a snap-packaged docker cannot read /tmp
  mkdirSync(dir, { recursive: true })
  const out = await Bun.build({ entrypoints: [join(ROOT, 'api/test/fixtures/crash-app.ts')], target: 'bun', outdir: dir })
  if (!out.success) throw new Error(`the app did not bundle: ${out.logs.join('\n')}`)
  // The working directory is where the window's file goes with no database.
  writeFileSync(join(dir, 'Dockerfile'), `FROM ${BASE}\nCOPY crash-app.js /app/crash-app.js\nWORKDIR /data\nCMD ["bun", "/app/crash-app.js"]\n`)
  const built = sh('docker', 'build', '-t', TAG, dir)
  if (built.status !== 0) throw new Error(`the image did not build:\n${built.stderr}`)
  return sh('docker', 'image', 'inspect', '--format', '{{.Id}}', TAG).stdout.trim()
}

async function stopAll(which) {
  for (const c of which) { try { process.kill(-c.pid, 'SIGTERM') } catch {} }
  await Promise.race([Promise.all(which.map(exited)), sleep(10_000)])
  for (const c of which) { try { process.kill(-c.pid, 'SIGKILL') } catch {} }
}

let moved = false
async function cleanup() {
  await stopAll(children)
  listener.stop(true)
  if (app) for (const n of sh('docker', 'ps', '-aq', '--filter', `label=fjs.app=${app.id}`).stdout.split('\n').filter(Boolean))
    sh('docker', 'rm', '-f', n)
  sh('docker', 'rmi', TAG)
  if (moved) {
    // The container wrote its record as root, which this user cannot remove.
    if (existsSync(join(OWN, 'apps'))) sh('docker', 'run', '--rm', '-v', `${join(OWN, 'apps')}:/a`, '--entrypoint', 'sh', BASE, '-c', 'rm -rf /a/*')
    rmSync(OWN, { recursive: true, force: true })
    if (existsSync(ASIDE)) renameSync(ASIDE, OWN)
  }
  rmSync(SCRATCH, { recursive: true, force: true })
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.on(signal, () => cleanup().then(() => process.exit(130)))

// ─── The run ─────────────────────────────────────────────────────────────

console.log('\nBasecamp — an app it released crashes\n')

try {
  if (!gateway) throw new Error('no docker daemon answers, or it has no bridge network — the app is a container')
  for (const port of [API_PORT, OUTPOST, STATIC, APP_PORT])
    if (await answers(port)) throw new Error(`port ${port} is already held — this would test a process it did not start`)

  moved = true
  if (existsSync(OWN)) renameSync(OWN, ASIDE)
  const digest = await buildImage()
  // Spawned, not `sh`: a synchronous wait would block the listener being asked.
  const reach  = spawn('docker', ['run', '--rm', '--entrypoint', 'bun', TAG, '-e',
    `await fetch('http://${gateway}:${listener.port}/reach', { signal: AbortSignal.timeout(5000) })`], { stdio: 'ignore' })
  await exited(reach)
  if (reach.exitCode !== 0) throw new Error(`a container cannot reach this machine at ${gateway} — a firewall is dropping docker's bridge`)

  const seed = start(['db/seed.js'])
  await exited(seed)
  if (seed.exitCode !== 0) throw new Error(`db/seed.js exited ${seed.exitCode}\n${seed.out}`)

  // Twice: a machine enrolls only with https or loopback, and a container
  // reaches neither here, so the address it is released with comes second.
  const up = async (address) => {
    const api = start(['api/index.ts'], { FRONTIER_API_URL: address })
    if (!await until(() => fetch(`${API}/health`).then(r => r.ok, () => false), 60_000)) throw new Error(`the API did not come up\n${api.out}`)
    const dev = start(['api/src/providers/outpost-dev.ts'])
    if (!await until(() => dev.out.includes('is online'), 60_000)) throw new Error(`the Outpost did not come online\n${dev.out}`)
    return { api, dev }
  }
  const enrolling = await up(API)
  await stopAll([enrolling.dev, enrolling.api])
  const { api } = await up(`http://${gateway}:${API_PORT}`)

  // ── Released, with one channel picked and one not ──
  const machine   = JSON.parse(readFileSync(join(OWN, 'machine.json'), 'utf8'))
  const { token } = await call('/auth/login', { body: { email: 'dev@knight.works', password: 'test1234' } })
  const auth      = { token, workspace: machine.workspaceId }
  const environment = (await call('/environments', auth)).data[0]
  const slug = `crash-${process.pid}`
  app = await call('/apps', { ...auth, body: {
    environmentId: environment.id, name: slug, slug, kind: 'container', source: { kind: 'image', image: TAG },
    port: APP_PORT, containerPort: 3000, healthCheck: '/health', volumePath: '/data',
  } })
  for (const [key, value] of [['NTFY_BASE_URL', `http://${gateway}:${listener.port}`], ['NTFY_TOPIC', FALLBACK]])
    await call('/variables', { ...auth, body: { appId: app.id, key, value } })
  const channel = path => call('/notificationChannels', { ...auth, body: {
    name: `${path}-${process.pid}`, kind: 'webhook', config: { url: `http://127.0.0.1:${listener.port}/${path}` } } })
  const picked = await channel('picked')
  await channel('unpicked')
  const detail = await call(`/apps/${app.id}`, { ...auth, serviceMethod: 'attachChannel', body: { channelId: picked.id } })
  check('a new app has crash alerts on, and the picked channel is on it',
    detail.isCrashAlerted === true && detail.crashChannels?.map(c => c.channelId).join() === picked.id)

  await call(`/apps/${app.id}`, { ...auth, serviceMethod: 'place', body: { serverId: machine.serverId, replicaIndex: 0 } })
  const release = await call('/deployments', { ...auth, body: { appId: app.id, toImage: TAG, builtImage: digest } })
  let ran = null
  await until(async () => ['success', 'failed'].includes((ran = await call(`/deployments/${release.id}`, auth)).status), 120_000)
  check('Basecamp releases the app as a container', ran?.status === 'success' && await appIsUp())
  if (ran?.status !== 'success')
    throw new Error(`the release failed: ${ran?.error ?? ''}\n${(ran?.steps ?? []).map(s => `    ${s.status} ${s.name}  ${s.output ?? ''}`).join('\n')}`)
  check('…and nothing has been told of a crash', tally() === '0,0,0')

  // ── The crash that rings ──
  check('the app crashes and Docker brings it back', await crash())
  await until(() => hooks().length && pushes().length, 30_000)
  await settle()
  const [hook] = hooks(), [push] = pushes()
  const page = hook ? JSON.parse(hook.body) : {}
  check('the picked webhook hears it once', hooks().length === 1)
  check('…naming the app, the error and its App id',
    page.title === `[crashed] ${slug}` && page.text?.includes('verify-crash: crashed on purpose') && page.appId === app.id)
  check('…and the machine is the container that died', !!page.host && inspect('{{.Config.Hostname}}') === page.host)
  check('the workspace\'s push topic hears it once, at the priority that rings', pushes().length === 1 && push?.priority === '5')
  check('the channel nobody picked hears nothing', unpicked().length === 0)
  check('…nor does the app\'s own ntfy topic, which is only the fallback', direct().length === 0)

  // ── A repeat inside the window ──
  check('it crashes again inside ten minutes and comes back', await crash())
  await settle()
  check('…and nobody hears the repeat', tally() === '1,1,0')
  check('…which the app counted, in a file that outlived both restarts', record()?.since === 1)

  // ── Basecamp stopped ──
  await stopAll([api])
  check('Basecamp is stopped', !(await answers(API_PORT)))
  ageWindow()
  check('the window over, it crashes with nobody at Basecamp to tell', await crash())
  await until(() => direct().length, 10_000)
  await settle()
  const [last] = direct()
  check('the app\'s own ntfy topic hears it once, at the priority that rings', direct().length === 1 && last?.priority === '5')
  check('…with the error, and the repeat nobody was told of',
    last?.body.startsWith('verify-crash: crashed on purpose') && last.body.includes('Crashed 1 more time'))
  check('…and the webhook and the workspace topic hear nothing', tally() === '1,1,1')
  check('a repeat with Basecamp stopped comes back', await crash())
  await settle()
  check('…and is as quiet as the first', tally() === '1,1,1' && record()?.since === 1)
} catch (err) {
  console.log(`\n  ✗ ${err.message}`)
  failed++
} finally {
  if (failed) console.log(`\nheard: ${JSON.stringify(heard, null, 2)}\n${app ? sh('docker', 'logs', '--tail', '40', container()).stderr : ''}`)
  await cleanup()
  console.log(`\n${passed}/${passed + failed} checks passed\n`)
  process.exit(failed ? 1 : 0)
}
