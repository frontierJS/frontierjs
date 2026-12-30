/**
 * web/test/verify.mjs — drive Basecamp in a real browser and assert what happens.
 *
 * Starts from an EMPTY database of its own and works the way a person does: navigate, fill,
 * click. Nothing here calls the API to make the UI look right — the few direct
 * calls that exist are seeding a precondition or checking a refusal the UI never
 * offers, and each says so.
 *
 * It covers first-run setup, login and the navigation guard; workspace
 * switching; Projects → Environments → Apps; deployments including the live
 * step timeline; the server fleet, its custom methods and the outpost heartbeat;
 * jobs and their run history; the admin zone; and an accessibility pass on
 * every screen.
 *
 * Unit tests cannot settle any of it. The failures this guards against are
 * silent ones — a navigation guard registered too late protects client-side
 * navigation while leaving a direct load of the same URL wide open, a channel
 * that delivers nothing looks identical to one with nothing to say, and a
 * method returning a partial row renders "undefined" in a heading while every
 * data assertion still passes. Only a real browser on a real URL tells you.
 *
 * Usage, from the package root:
 *
 *   bun run verify
 *
 * The API runs against a scratch directory -- the database, the jobs queue
 * beside it, the audit trail and the site clones -- removed at
 * the end, so the dev database in db/ is never opened. It starts the API and
 * the web server itself and stops them at the end, so it needs both ports free. Needs Chrome on PATH (or $FRONTIER_CHROME), the same
 * requirement the css package's harness has.
 *
 * Exits non-zero and prints what differed if any assertion fails.
 */

// What `fli prove` queues on: this checkout's ports. The database is the run's own.
export const holds = ['ports']

import { generateSigningKeys, signRequest } from '@frontierjs/toolbelt/signature'
import { createOutpostServer } from '@frontierjs/outpost/server'
import { createStaticServer }  from '@frontierjs/outpost/serve'
import { createDocker } from '@frontierjs/outpost/docker'
import { ensureCert }   from '@frontierjs/outpost/cert'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChrome, PAGE_AUDIT } from '../../../mesa/src/drive.js'
import { portFor } from '@frontierjs/cli/core/ports.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG  = join(HERE, '../..')            // packages/basecamp

// The dev slot by default; `API_PORT`/`UI_PORT` move the drive (the test slot
// is 7120/7020) so it can run beside a dev server holding 8120/8020.
const API_PORT = Number(process.env.API_PORT ?? await portFor(import.meta.url, 'be', { env: 'dev' }))
const WEB_PORT = Number(process.env.UI_PORT ?? await portFor(import.meta.url, 'fe', { env: 'dev' }))
// The fake Basecamp outpost. `volumes.remove` refuses to forget a row until the
// machine says the disk is gone, so proving the happy path needs something
// that answers as an outpost — the same reason the channels checks send a real
// webhook at a URL that does not resolve, one step further along.
// The command port and, one above it, the static origin: two back-to-back
// service slots of the backend category. A literal 3011 sat outside the
// formula, so a peer lane or an orphaned bun held it and `fli prove` refused to
// start (FJS-3116).
const OUTPOST_PORT = await portFor(import.meta.url, 'be', { env: 'dev', service: 8 })
// The mail provider, standing in for a real one. Basecamp's own slot on the
// port formula — env 8, category 1 (backend), project 2, service 1 — beside the
// API on 8120, the same shape `example` uses for its sink on 8111.
const MAIL_PORT = await portFor(import.meta.url, 'be', { env: 'dev', service: 1 })
// One key pair PER MACHINE, made at enrollment (FJS-D1604): a machine that has
// not enrolled is refused whatever it signs with, and a machine that has is
// refused anything but its own key. This drive is the machines as well as the
// operator, so it does what a machine does — make a pair and present the
// public half with a one-time token, once. The answer is the hub's public key,
// the one a machine verifies commands with.
//
// Keyed by server id and looked up per call, which is the same rule the app
// answers on its side (`OUTPOST_ENDPOINTS` in core/hooks.ts): the machine is named
// in the path for a heartbeat and in `server_id` for the two reports. A single
// shared key here would be this drive disagreeing with the app about what a
// machine is.
const machineKeys = new Map()
let hubKey = null

/** Which machine is this outpost call about? Path id, else the body says. */
function machineOf(path, body) {
  const inPath = path.match(/^\/servers\/([0-9a-f-]{36})/)?.[1]
  return inPath ?? body?.server_id ?? null
}
const BASE     = `http://localhost:${WEB_PORT}`
// Where an inline release lands. A temp directory per run: a shared one would
// serve the last run's bytes and the drive would pass against a broken tree,
// which is the hazard `scaffold`'s per-run cache exists for one layer out.
// Declared up here because cleanup() removes it and runs on a throw from
// anywhere below.
const STATIC_DIR = mkdtempSync(join(tmpdir(), 'basecamp-static-'))
// Every path the API writes, so a run neither needs the dev database empty nor
// touches it. The jobs queue is `jobsDatabasePath(DATABASE_URL)`, beside the
// main file; the audit trail is a second declared path and would follow the
// CWD into db/ unless stated (`FJS-633`).
const SCRATCH = mkdtempSync(join(tmpdir(), 'basecamp-verify-'))
const SCRATCH_ENV = {
  DATABASE_URL:  join(SCRATCH, 'basecamp.db'),
  AUDIT_PATH:    join(SCRATCH, 'audit.db'),
  SITES_DIR:     join(SCRATCH, 'sites'),
}
// The command port's certificate. The sink below serves it, enrollment hands
// it over, and Basecamp's conduit target pins it — the TLS a fleet machine
// speaks, which is the only way the app will send it a command (FJS-1603).
const OUTPOST_TLS = ensureCert(mkdtempSync(join(tmpdir(), 'basecamp-outpost-tls-')))

const ACCOUNT = {
  workspace: 'Acme',
  name:      'Sam',
  email:     'sam@example.com',
  password:  'hunter2hunter2',
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const children = []
let browser = null

function fail(message) {
  console.error(`\n  ${message}\n`)
  cleanup().then(() => process.exit(1))
}

async function cleanup() {
  for (const c of children) { try { c.kill() } catch {} }
  await browser?.close()
  // The inline releases this run wrote. Per-run, so nothing here can be served
  // to the next one — see STATIC_DIR.
  await rm(STATIC_DIR, { recursive: true, force: true }).catch(() => {})
  await rm(SCRATCH,    { recursive: true, force: true }).catch(() => {})
}

// Nothing here is a child of the shell — the API, the Vite and the Chrome are
// children of THIS process — so a SIGTERM to the wrapper (a `timeout`, a
// Ctrl-C, an editor stopping the task) would kill the runner and orphan all
// three, and the next run would meet its own port check.
//
// `once`: cleanup is not re-entrant, and a second signal while it awaits would
// exit before the kills land.
let quitting = false
function stop(reason, code = 1) {
  if (quitting) return
  quitting = true
  console.error(`\n  ${reason} — stopping the servers this run started\n`)
  cleanup().then(() => process.exit(code))
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal))

// A THROW is the common case, not the interesting one: any check calling
// evaluate() on a control that moved throws, and an unhandled throw exits
// without running a single kill, and an orphaned API holds the port the next
// run refuses.
process.on('uncaughtException',  e => { console.error(e); stop('uncaught error') })
process.on('unhandledRejection', e => { console.error(e); stop('unhandled rejection') })

// ─── Ports ────────────────────────────────────────────────────────────────
// A port still held by an earlier run is the worst failure mode here: the stale
// API answers from ITS scratch database, which cleanup() has already unlinked
// and a SQLite handle keeps alive, so every request reads somebody else's run.
async function portFree(port) {
  const net = await import('node:net')
  return new Promise(resolve => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, '0.0.0.0')
  })
}

// Chrome's debugging port is NOT in this list — it is asked for as 0 and read
// back, which is the only thing that makes two harnesses on one machine safe.
// See the browser block below for what a fixed one cost.
for (const [port, who] of [[API_PORT, 'API'], [WEB_PORT, 'web'], [OUTPOST_PORT, 'outpost sink']]) {
  if (!(await portFree(port))) {
    console.error(`\n  Port ${port} (${who}) is in use — stop it first:\n\n    bun run stop\n`)
    process.exit(1)
  }
}

// ─── Servers ──────────────────────────────────────────────────────────────
// The API is given a mail provider by env, which is the whole of what
// core/mailer.ts reads. Without MAIL_URL the app has no `app.mail` at all —
// a supported state, and the one every other run of this drive used to be in.
children.push(spawn('bun', ['api/index.ts'], { cwd: PKG, stdio: 'ignore', env: {
  ...process.env,
  ...SCRATCH_ENV,
  MAIL_URL:         `http://localhost:${MAIL_PORT}`,
  MAIL_API_KEY:     'dev-mail-key',
  MAIL_FROM:        'basecamp@example.test',
  FRONTIER_APP_URL: BASE,
  FRONTIER_PORT_BE: String(API_PORT),
} }))
children.push(spawn('bun', ['run', 'web'], {
  cwd: PKG, stdio: 'ignore',
  env: { ...process.env, API_PORT: String(API_PORT), UI_PORT: String(WEB_PORT) },
}))

// ─── The mail sink ──────────────────────────────────────────────────────────
// The mail provider, over a real socket. It speaks Resend's `POST /emails`,
// which is the shape core/mailer.ts builds, and it checks the bearer token —
// so the credential really is resolved through conduit's `env:` ref rather
// than assumed.
//
// A SEPARATE LISTENER rather than an in-process fake, for the same reason the
// outpost above is the real one: an in-process stub would prove that a payload
// was built and nothing else. No provider is reached, no credential resolved,
// no failure kind reachable.
const mailbox = []
{
  const http = await import('node:http')
  const sink = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST' && req.url === '/emails') {
        if (req.headers.authorization !== 'Bearer dev-mail-key') {
          res.statusCode = 401
          return res.end(JSON.stringify({ message: 'bad api key' }))
        }
        mailbox.push(JSON.parse(body || '{}'))
        return res.end(JSON.stringify({ id: `mail_${mailbox.length}` }))
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'not a mail route' }))
    })
  })
  sink.listen(MAIL_PORT)
  children.push({ kill: () => sink.close() })
}

// ─── The outpost sink ───────────────────────────────────────────────────────
// Stands in for the Basecamp outpost on gateway-01. It records what it was asked
// to do, which is the half a database check cannot see: a `remove` that deleted
// the row and never left the process looks identical from the outside, and the
// disk stays exactly as full.
//
// It is not asked to be a good outpost — no HMAC verification, no real disk. What
// it proves is that the request was MADE, and with which name.
const outpostSaw = { deleted: [], pruned: [], ran: [], swept: [], deploy: [], routed: [], docker: [], followKilled: 0 }

// Set to a sentence and the machine's Caddy refuses every route with it — the
// way a release meets a Caddy that is down. Only `route`: Outpost's `unroute`
// answers an unreachable Caddy as nothing to remove, so refusing it here would
// be a failure the real machine never has.
let caddyDown = null

// The bytes this sink claims to be running. A real outpost answers the digest
// docker resolved; the point of asserting on it is that Basecamp records what
// the MACHINE said ran, rather than the tag it asked for — two servers at one
// commit hold two images with the same tag (IDEAS/deploy-plane.md).
const SINK_DIGEST = 'sha256:' + 'a1'.repeat(32)


// The real Outpost, over a machine that does not exist: every docker command it
// would run goes through this runner instead, which resolves one image digest
// and reports every container as up. What is NOT faked is the Outpost — its
// route table, its snake_case wire contract and its signature check are the
// shipped ones, so a change to either side of the protocol shows up here.
let realOutpost = null

// The containers `docker run` made, by name, with the App each is labelled for.
// Outpost finds an App's container with `docker ps --filter label=fjs.app=…`
// before it grades it healthy, so a runner that lists none fails every deploy
// as not running.
const ranContainers = new Map()
function dockerContainers(argv) {
  const [, verb, ...rest] = argv
  if (verb === 'run') {
    const name  = rest[rest.indexOf('--name') + 1]
    const label = rest.find(a => a.startsWith('fjs.app='))
    if (name && label) ranContainers.set(name, label.slice('fjs.app='.length))
    return null
  }
  if (verb === 'rename') { const app = ranContainers.get(rest[0]); ranContainers.delete(rest[0]); if (app) ranContainers.set(rest[1], app); return null }
  if (verb === 'rm')     { for (const n of rest) ranContainers.delete(n); return null }
  const filter = verb === 'ps' && rest.find(a => a.startsWith('label=fjs.app='))
  if (!filter) return null
  const appId = filter.slice('label=fjs.app='.length)
  return [...ranContainers].filter(([, app]) => app === appId).map(([n]) => n).join('\n')
}

/** Build the real Outpost around the key this machine made and the hub's key
 *  the exchange answered, so it cannot exist before the exchange. It carries the
 *  machine's own id, which the hub names in every command it signs. */
const buildOutpost = (signingKey, serverId) => createOutpostServer(
  { serverId, signingKey, hubKey, version: '0.4.1',
    publicUrl: `https://localhost:${OUTPOST_PORT}`, workDir: '/tmp/outpost-drive',
    // An inline release writes real files. The store is the shipped one over a
    // real directory — faking it would assert this drive's idea of a symlink.
    staticDir: STATIC_DIR, staticUrl: `http://localhost:${OUTPOST_PORT + 1}` },
  {
    docker: createDocker({
      run: async (argv) => {
        outpostSaw.docker.push(argv.join(' '))
        const listed = dockerContainers(argv)
        if (listed != null) return { exitCode: 0, stdout: listed, stderr: '' }
        // Outpost parses this one as JSON, and a digest is not JSON.
        if (argv.includes('{{json .Config.User}}')) return { exitCode: 0, stdout: '""', stderr: '' }
        if (argv.slice(0, 3).join(' ') === 'docker image inspect') return { exitCode: 0, stdout: SINK_DIGEST, stderr: '' }
        // The settle check reads one state line per container and fails a
        // release whose container it cannot read as running.
        if (argv.includes('docker') && argv.some(a => a.includes('{{.RestartCount}}')))
          return { exitCode: 0, stdout: argv.slice(4).map(n => `/${n} true 2026-01-01T00:00:00Z 0 false 0`).join('\n'), stderr: '' }
        if (argv.slice(0, 2).join(' ') === 'docker inspect')       return { exitCode: 0, stdout: 'true', stderr: '' }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      // `docker logs --follow`: two lines, then open until the reader leaves,
      // when the kill is counted — a follow nobody stops runs forever.
      stream: (argv) => {
        outpostSaw.docker.push(argv.join(' '))
        const enc = new TextEncoder()
        const pipes = {}
        const proc = {
          stdout: new ReadableStream({ start: c => {
            pipes.out = c
            c.enqueue(enc.encode('{"level":"error","message":"follow canary","time":"2026-01-01T00:00:00.000Z"}\n\x1b[32mready\x1b[0m\n'))
          } }),
          stderr: new ReadableStream({ start: c => { pipes.err = c } }),
          killed: false,
          kill() {
            if (proc.killed) return
            proc.killed = true
            outpostSaw.followKilled++
            try { pipes.out.close() } catch {}
            try { pipes.err.close() } catch {}
          },
        }
        return proc
      },
    }),
    // Caddy is the machine's, and `outpost`'s own verify:docker drives a real
    // one. What this grades is what Basecamp SENDS it: the app's hostnames.
    ingress: {
      route:   async ({ appId, hosts, port }) => {
        if (caddyDown) throw new Error(caddyDown)
        outpostSaw.routed.push({ appId, hosts, port })
        return { hosts }
      },
      unroute:   async () => ({ removed: false }),
      withdraw:  async () => ({ removed: false }),
      checkDrop: async () => {},
      heldBy:    async () => [],
      ownRoutes: async () => [],
      restore:   async () => ({ restored: false }),
      dialed:  async ({ appId }) => {
        const last = outpostSaw.routed.findLast(r => r.appId === appId)
        return last?.port != null ? [last.port] : []
      },
    },
    log: { warn: (m) => console.log(`    outpost: ${m}`), error: (m) => console.log(`    outpost: ${m}`) },
  }
)
{
  const https = await import('node:https')
  const { readFileSync } = await import('node:fs')
  const outpost = https.createServer({ cert: OUTPOST_TLS.cert, key: readFileSync(OUTPOST_TLS.keyPath) }, (req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', async () => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'DELETE' && req.url.startsWith('/volumes/')) {
        outpostSaw.deleted.push(decodeURIComponent(req.url.slice('/volumes/'.length)))
        return res.end(JSON.stringify({ ok: true }))
      }
      // A recipe run. The command it was handed is the half nothing else can
      // see: a run row saying `success` proves the job wrote a row, not that
      // a machine was ever asked to do anything.
      if (req.method === 'POST' && req.url === '/exec') {
        const command = JSON.parse(body || '{}').command ?? ''
        outpostSaw.ran.push(command)
        return res.end(JSON.stringify({
          exit_code: command.includes('exit 3') ? 3 : 0,
          stdout:    'Filesystem      Size  Used Avail Use%\n/dev/vda1        79G   42G   34G  55%',
          stderr:    command.includes('exit 3') ? 'du: permission denied' : '',
        }))
      }
      // A reclaim sweep. It answers a fresh `usage` snapshot as well as what it
      // freed, because it has just run `docker system df` to work that out —
      // asking again a second later would be a second answer to one question.
      if (req.method === 'POST' && req.url === '/system/prune') {
        const sent = JSON.parse(body || '{}')
        outpostSaw.swept.push((sent.targets ?? []).join('+'))
        return res.end(JSON.stringify({
          freed_bytes: 3 * 1024 ** 3,
          removed:     { images: 22, containers: 2, build_cache_bytes: 2 * 1024 ** 3 },
          volumes:     [],
          usage: {
            images:      { total: 12, unused: 0, dangling: 0, size_bytes: 4 * 1024 ** 3, reclaimable_bytes: 0 },
            containers:  { running: 4, stopped: 0, reclaimable_bytes: 0 },
            build_cache: { size_bytes: 0, reclaimable_bytes: 0 },
          },
        }))
      }
      // The release protocol, answered by the REAL Outpost rather than by a
      // hand-written stand-in. `@frontierjs/outpost` is the process a fleet
      // server runs, and the only thing faked here is the machine underneath
      // it: `createDocker({ run })` takes the runner, so this exercises the
      // actual route table, the actual digest handling, and the actual
      // signature check — against the signature Conduit really sends.
      //
      // A stand-in agrees with itself. Same argument the repo makes about fake
      // clients hiding real bugs, one layer out.
      if (req.method === 'POST' && ['/pull', '/deploy', '/stop', '/health-check',
                                    '/static/publish', '/static/activate', '/static/health',
                                    '/static/retire', '/static/releases'].includes(req.url)) {
        outpostSaw.deploy.push({ path: req.url, body: JSON.parse(body || '{}') })
        // Nothing should reach here before the machine enrolled: Basecamp only
        // learns this address from a heartbeat, and a heartbeat needs the
        // key the exchange recorded. Said out loud so a request that
        // arrives early is a named failure rather than a null dereference.
        if (!realOutpost) {
          res.statusCode = 503
          return res.end(JSON.stringify({ error: 'the drive has not enrolled this machine yet' }))
        }
        const answer = await realOutpost.handle(new Request(`http://localhost:${OUTPOST_PORT}${req.url}`, {
          method: 'POST', headers: req.headers, body,
        }))
        res.statusCode = answer.status
        return res.end(await answer.text())
      }
      // A stream, passed through as it arrives: buffering it would hold a
      // follow forever. The caller leaving cancels the read, which is what
      // reaches the Outpost as the kill.
      if (req.method === 'POST' && req.url === '/logs/follow' && realOutpost) {
        const answer = await realOutpost.handle(new Request(`http://localhost:${OUTPOST_PORT}${req.url}`, {
          method: 'POST', headers: req.headers, body,
        }))
        res.writeHead(answer.status, Object.fromEntries(answer.headers))
        const reader = answer.body.getReader()
        res.on('close', () => reader.cancel().catch(() => {}))
        for (;;) {
          const { value, done } = await reader.read().catch(() => ({ done: true }))
          if (done) break
          res.write(value)
        }
        return res.end()
      }
      if (req.method === 'POST' && req.url === '/volumes/prune') {
        const names = (JSON.parse(body || '{}').names ?? [])
        outpostSaw.pruned.push(...names)
        // Answering the names back is the contract prune relies on: it forgets
        // exactly what the outpost says it removed, never what it asked for.
        return res.end(JSON.stringify({ removed: names }))
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'not an outpost route' }))
    })
  })
  outpost.listen(OUTPOST_PORT)
  // `children` is killed in cleanup(); a server is not a child process, so it
  // gets a kill() of its own rather than a second teardown path to forget.
  children.push({ kill: () => outpost.close() })
}

let probe = null
for (let i = 0; i < 60; i++) {
  try {
    const res = await fetch(`${BASE}/setup/probe`, { headers: { accept: 'application/json' } })
    if (res.ok) { probe = await res.json(); break }
  } catch {}
  await sleep(500)
}
if (!probe) fail(`No answer from ${BASE}/setup/probe after 30s — did the servers start?`)


// ─── Browser ──────────────────────────────────────────────────────────────
browser = await openChrome({ windowSize: '1280,800' }).catch(async (e) => {
  console.error(`\n  ${e.message}\n`)
  await cleanup()
  process.exit(1)
})
const send = browser.cmd

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  const ex = r.exceptionDetails
  if (ex) throw new Error(ex.exception?.description ?? JSON.stringify(ex))
  return r.result?.value
}

// A navigation, then time for the guard to resolve `ready` and commit a route.
// The guard awaits a network round trip, so this is not instant.
async function goto(path) {
  // Under load the old document outlives the fixed sleep, and a read then
  // sees the previous page's h1 (FJS-3964). The marker is gone once the new
  // document commits; a hash-only navigation keeps it, so the wait is capped.
  await evaluate(`window.__nav = true`).catch(() => {})
  await send('Page.navigate', { url: BASE + path })
  for (let waited = 0; waited < 5_000; waited += 100) {
    const old = await evaluate(`window.__nav === true`).catch(() => false)
    if (!old) break
    await sleep(100)
  }
  // The served shell already holds Sierra's skip link, and <main id="main"> is
  // the root layout's, so a page read before Mesa mounts audits as no <main>
  // and a dead skip target (FJS-4449).
  await waitFor(`!!document.getElementById('main')`, Boolean, 10_000)
  await sleep(2500)
}

// Setting .value on an input does not notify Mesa — bind:value listens for
// input events, so a value written without one submits as an empty string.
// By id, or by the column's name — a resource's default form names each
// control after its column and leaves the id to the kit.
const fill = fields => evaluate(`
  (() => {
    ${Object.entries(fields).map(([id, v]) =>
      `{ const el = document.getElementById(${JSON.stringify(id)})
           ?? document.querySelector('[name=' + ${JSON.stringify(JSON.stringify(id))} + ']')
         if (!el) throw new Error('no field #${id} on ' + location.pathname)
         el.value = ${JSON.stringify(v)}
         el.dispatchEvent(new Event('input', { bubbles: true })) }`).join('\n    ')}
  })()
`)

const submit = () => evaluate(`document.querySelector('button[type=submit]').click()`)

/**
 * Poll until an expression settles, instead of sleeping a guessed amount.
 *
 * The checks that depend on something arriving — a channel push, a job run
 * landing on Caravan's thread — were fixed sleeps, and a fixed sleep is a bet:
 * one run of this harness reported 89/90 with no way to tell which line lost
 * the race. Polling turns "wait long enough" into "wait until true, or fail
 * with what it actually was".
 */
async function waitFor(expression, predicate, ms = 15_000) {
  let value = null
  for (let waited = 0; waited < ms; waited += 250) {
    value = await evaluate(expression)
    if (predicate(value)) return value
    await sleep(250)
  }
  return value
}

// A picker read once after goto()'s fixed sleep is absent under load, and
// `sel.options` then threw "reading 'options' of null" and ended the drive
// (FJS-3964). The element is waited for; the caller then reads it as before.
const pickerReady = selector =>
  waitFor(`!!document.querySelector(${JSON.stringify(selector)})`, v => v === true)

const results = []
function check(name, got, want) {
  const ok = typeof want === 'function' ? want(got) : got === want
  results.push({ name, ok, got })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}${ok ? '' : `   got: ${JSON.stringify(got)}`}`)
}

const path     = () => evaluate('location.pathname')
// goto() sleeps a fixed 2.5 s for the guard to commit a route; under load
// (other lanes running suites) the h1 is not there yet and a single read got
// null (FJS-3975). A missing h1 is waited for; a wrong one is read as it is.
const heading  = () => waitFor(`document.querySelector('h1')?.textContent ?? null`, t => t !== null)
const _badges   = () => evaluate(`[...document.querySelectorAll('.badge')].map(e => e.textContent.trim()).join('|')`)
const hasToken = () => evaluate(`!!localStorage.getItem('basecamp_token')`)
// Who is signed in is the Account menu's label, and the menu is `{#if open}`,
// so the page's text carries no email until it is pressed. Pressed again to
// close it: the sign-out step opens the same menu and a second press would shut it.
async function accountMenuText() {
  await evaluate(`document.getElementById('account-menu')?.click()`)
  const text = await waitFor(`document.querySelector('[role="menu"]')?.textContent ?? ''`, t => t.includes('@'), 3_000)
  await evaluate(`document.getElementById('account-menu')?.click()`)
  await waitFor(`!document.querySelector('[role="menu"]')`, Boolean, 3_000)
  return text
}

await evaluate(`window.__errs = []; addEventListener('error', e => __errs.push(String(e.message)))`)

console.log('\nBasecamp — auth flow\n')

// 1. With no account, the wizard owns the app — including on a direct load.
// Polled: this is the first load on a Vite that just started, and its dep
// optimization can outlast goto's fixed wait — the two checks then failed in
// some runs and not others.
await goto('/')
check('empty database sends / to the wizard',
  await waitFor(`location.pathname`, p => p === '/setup/'), '/setup/')
check('the wizard renders',
  await waitFor(`document.querySelector('h1')?.textContent ?? null`, h => h === 'Set up Basecamp'), 'Set up Basecamp')
await goto('/login/')
check('and /login/ too — there is nobody to log in as',
  await waitFor(`location.pathname`, p => p === '/setup/'), '/setup/')

// 2. First run.
await goto('/setup/')
await fill({
  workspace: ACCOUNT.workspace,
  name:      ACCOUNT.name,
  email:     ACCOUNT.email,
  password:  ACCOUNT.password,
})
await submit()

// Polled, not slept. This was `sleep(3500)`, and a fixed sleep is a bet — the
// harness says so about its own history. The shell now loads three resources at
// mount for the notice bar, so the redirect lands later than it used to.
check('setup lands on home',
  await waitFor(`location.pathname`, p => p === '/'), '/')
check('signed in as the new user', await accountMenuText(), t => t.includes(ACCOUNT.email))
// The header's switcher names the workspace the page is scoped to. Empty
// means /auth/workspace answered nothing and every scoped request from here
// would 400.
const switcherText = `(() => { const s = document.getElementById('workspace-switch'); return s?.selectedOptions?.[0]?.textContent.trim() ?? '' })()`
check('workspace resolved',
  await waitFor(switcherText, t => t === ACCOUNT.workspace),
  ACCOUNT.workspace)
check('token persisted', await hasToken(), true)
// The socket opens only once a token is stored, so this is also the proof that
// storing it and handing it to the client happen together.
check('websocket live',
  await waitFor(`document.querySelector('header [role=status]')?.textContent.trim()`, t => t === 'Live'), 'Live')

// 3. Setup closes behind itself.
await goto('/setup/')
check('setup is unreachable once done', await path(), '/')

// 4. Sign out.
// Two clicks, because the control is two controls: the shell keeps Sign out in
// the account DropdownMenu, whose panel is `{#if open}` — so a search of every
// button on the page finds nothing until the trigger has been pressed.
await evaluate(`document.getElementById('account-menu').click()`)
await sleep(400)
await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('Sign out')).click()`)
await sleep(2000)
check('sign out returns to /login/', await path(), '/login/')
check('token cleared', await hasToken(), false)
await goto('/')
check('signed out, / is guarded', await path(), '/login/')

// 5. A wrong password is a message, not a broken app.
await fill({ email: ACCOUNT.email, password: 'wrongwrongwrong' })
await submit()
await sleep(2000)
check('wrong password explains itself',
  await evaluate(`document.querySelector('.alert.danger')?.textContent.trim() ?? null`),
  t => typeof t === 'string' && t.includes('Wrong email or password'))
check('and stays on the form', await path(), '/login/')

// 6. The right one.
await fill({ email: ACCOUNT.email, password: ACCOUNT.password })
await submit()
await sleep(3000)
check('login lands on home',
  await waitFor(`location.pathname`, p => p === '/'), '/')
check('token stored again', await hasToken(), true)

// 7. A reload is the real test of session restore — it re-runs the guard with
//    nothing in memory, only what localStorage kept.
await goto('/')
check('reload keeps the session', await path(), '/')
check('reload keeps the user', await accountMenuText(), t => t.includes(ACCOUNT.email))

// ── 8. Workspace scoping ──────────────────────────────────────────────
// Seeded over HTTP rather than through the UI: creating projects is Phase 3,
// but the scoping claim can be tested now, and a claim that can be tested now
// and is not is a claim nobody is checking.
const token = await evaluate(`localStorage.getItem('basecamp_token')`)

async function apiCall(path, { method = 'GET', body, workspace, header, outpost } = {}) {
  const headers = outpost ? { accept: 'application/json' }
                          : { accept: 'application/json', authorization: `Bearer ${token}` }
  if (body) headers['content-type'] = 'application/json'
  if (workspace) headers['x-workspace-id'] = workspace
  // Custom methods dispatch on X-Service-Method, never a sub-path.
  if (header) Object.assign(headers, header)

  // The three endpoints a MACHINE calls carry no session — an outpost has none
  // — and until FJS-349 they carried nothing else either, so an unsigned POST
  // could bring a server online and point every later fleet command at an
  // address it chose. Signed with the machine's own key, over the exact bytes sent:
  // the hash is of the body, so signing a re-serialization would not match.
  const payload = body ? JSON.stringify(body) : undefined
  if (outpost) {
    const machine = machineOf(path, body)
    const privateKey = machineKeys.get(machine)
    // Named rather than answered 401. A drive that signed with the wrong key
    // would report the app refusing a machine, which is the assertion working —
    // and the fixture, not the app, would be wrong.
    if (!privateKey) throw new Error(
      `no enrolled key for machine ${machine ?? '(none named)'} — call enrollAs() before signing as it`)
    Object.assign(headers, await signRequest({
      privateKey, method, path, serviceMethod: headers['x-service-method'], body: payload ?? '',
      // The kit is pure — the clock and the nonce belong to whoever is calling.
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    }))
  }

  const res = await fetch(`http://localhost:${API_PORT}${path}`, {
    method, headers, body: payload,
  })
  const text = await res.text()
  const data = text ? JSON.parse(text) : null
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text}`)
  return data
}

// The hub row is where `fli deploy` points the host machine (FJS-D1514), so an
// install that skipped /hub/settings/ must still have one.
const hubAfterSetup = await apiCall('/hubConfig', { method: 'POST', header: { 'x-service-method': 'current' } })
  .catch(e => ({ id: e.message }))
check('setup wrote the hub settings', hubAfterSetup?.id, 'hub')

// The machines here check in only when a step sends a heartbeat, and the
// minute's reachability sweep moves one to `unreachable` 120s after its last.
// A loaded run took longer than that between deploy-01's one heartbeat and the
// second release, which was then refused (FJS-4273). The sweep is graded at a
// stated instant in api/test/reachability.test.ts; in this drive it must not fire.
await apiCall('/hubConfig', {
  method: 'POST', header: { 'x-service-method': 'save' },
  body: { heartbeatTimeoutSeconds: 3600, version: hubAfterSetup.version },
})

const firstWs = (await apiCall('/workspaces')).data[0]
await apiCall('/projects', { method: 'POST', workspace: firstWs.id, body: { name: 'Website', slug: 'website' } })

const secondWs = await apiCall('/workspaces', { method: 'POST', workspace: firstWs.id, body: { name: 'Skunkworks', slug: 'skunkworks' } })
await apiCall('/projects', { method: 'POST', workspace: secondWs.id, body: { name: 'Prototype', slug: 'prototype' } })
await apiCall('/projects', { method: 'POST', workspace: secondWs.id, body: { name: 'Spike',     slug: 'spike' } })

await goto('/')
check('switcher lists both workspaces',
  await evaluate(`[...document.querySelectorAll('#workspace-switch option')].map(o => o.textContent.trim()).sort().join(',')`),
  'Acme,Skunkworks')
check('first workspace shows its one project',
  await evaluate(`document.getElementById('project-count')?.textContent.trim()`), '1 projects')
check('and only its own row',
  await evaluate(`[...document.querySelectorAll('#project-rows td')].map(t => t.textContent.trim()).join('|')`),
  t => t.includes('Website') && !t.includes('Prototype'))

// Switching is a <select> change, which is what a person does.
await evaluate(`
  (() => {
    const sel = document.getElementById('workspace-switch')
    sel.value = ${JSON.stringify(secondWs.id)}
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()
`)
await sleep(2000)

check('switching re-scopes the list without a reload',
  await evaluate(`document.getElementById('project-count')?.textContent.trim()`), '2 projects')
check('showing the other workspace rows',
  await evaluate(`[...document.querySelectorAll('#project-rows td')].map(t => t.textContent.trim()).join('|')`),
  t => t.includes('Prototype') && t.includes('Spike') && !t.includes('Website'))
check('and the heading follows',
  await evaluate(`document.querySelector('h1')?.textContent.trim()`), 'Skunkworks')

// The choice has to survive a reload, or a switch silently undoes itself.
await goto('/')
check('the chosen workspace survives a reload',
  await evaluate(`document.querySelector('h1')?.textContent.trim()`), 'Skunkworks')

// ── 9. Projects → Environments → Apps, through the UI ─────────────────
// Everything below is done the way a person does it: navigate, fill, click.
// Nothing here calls the API directly — the point is that the screens work,
// not that the service does.
//
// A control marked `data-confirm` asks before it acts (ConfirmProvider), and a
// click the drive never confirmed did nothing at all: every refusal check read
// "" and every delete left its row, 27 failures from one cause (FJS-1602). So
// click() answers the panel the way a person would, and a confirm the control
// promised that never opens is a throw rather than a silent no-op.
//
// A control named only by its aria-label (one Delete per row) is found by it.
// `row` narrows it to the control in the table row naming that text: a table
// of Remove buttons otherwise answers the first, whichever row sorts first.
const CONFIRM_PANEL = `[role="dialog"][aria-modal="false"]`
async function click(text, { row } = {}) {
  const confirmLabel = await evaluate(`
    (() => {
      const row = ${JSON.stringify(row ?? null)}
      const el = [...document.querySelectorAll('button, a')]
        .find(e => (e.textContent.trim() === ${JSON.stringify(text)} || e.getAttribute('aria-label') === ${JSON.stringify(text)})
          && (row === null || e.closest('tr')?.textContent.includes(row)))
      if (!el) throw new Error('no control labeled ' + ${JSON.stringify(text)} + (row ? ' in the row naming ' + row : '') + ' on ' + location.pathname)
      el.click()
      return el.hasAttribute('data-confirm') ? (el.getAttribute('data-confirm-label') || 'Confirm') : null
    })()
  `)
  if (confirmLabel === null) return
  const opened = await waitFor(`!!document.querySelector(${JSON.stringify(CONFIRM_PANEL)})`, Boolean, 5_000)
  if (!opened) throw new Error(`'${text}' is marked data-confirm and no confirmation opened`)
  await evaluate(`
    [...document.querySelectorAll(${JSON.stringify(CONFIRM_PANEL + ' button')})]
      .find(b => b.textContent.trim() === ${JSON.stringify(confirmLabel)}).click()
  `)
}

await goto('/projects/')
check('the projects list renders', await heading(), 'Projects')

await click('New project')
await sleep(1500)
check('new project form opens', await heading(), 'New project')

await fill({ name: 'Checkout rewrite' })
// The slug derives from the name until someone edits it — nothing is typed
// into #slug here, and the form must still submit a valid one.
check('slug derives from the name', await evaluate(`document.getElementById('slug').value`), 'checkout-rewrite')
await submit()
await sleep(2500)

check('creating lands on the project', await heading(), 'Checkout rewrite')
const projectPath = await path()
check('…at its own URL', projectPath, p => /^\/projects\/[0-9a-f-]{36}\/$/.test(p))

// Rename in place.
await click('Edit')
await sleep(800)
await fill({ name: 'Checkout rewrite v2', description: 'Phase 3 verification' })
await click('Save')
await sleep(2000)
check('renaming updates the heading', await heading(), 'Checkout rewrite v2')

// Environments: the picker's options come from the schema's EnvironmentTier
// enum, not from a list written in the component.
// #tier-select, not `select` — the first <select> on the page is the workspace
// switcher in the topbar, and setting THAT to 'production' silently does
// nothing while the tier stays at its default.
check('tier options come from the schema enum',
  await evaluate(`[...document.querySelectorAll('#tier-select option')].map(o => o.value).join(',')`),
  t => t.includes('development') && t.includes('production'))

await evaluate(`
  (() => {
    const sel = document.getElementById('tier-select')
    sel.value = 'production'
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()
`)
await click('Add environment')
await sleep(2500)
check('the environment is listed',
  await evaluate(`document.getElementById('project-envs')?.textContent ?? ''`),
  t => t.includes('Production'))
// The only environment is the one selected, so the apps column names it.
check('…and the apps column is scoped to it',
  await evaluate(`document.querySelector('#project-layout h2')?.textContent ?? ''`),
  t => t.includes('Production'))

// Into the environment, through the rail's link to the selected one.
await evaluate(`document.getElementById('env-open').click()`)
await sleep(2500)
check('the environment opens', await heading(), 'Production')
const envPath = await path()
check('protected environments say so',
  await evaluate(`document.querySelector('.alert.warning')?.textContent ?? ''`),
  t => t.includes('protected'))

// Variables are rows of their own (`Variable`), edited from the environment.
await fill({ 'var-key': 'DATABASE_URL', 'var-value': 'sqlite://./data/app.sqlite' })
await click('Set variable')
await waitFor(`document.getElementById('var-rows')?.textContent ?? ''`, t => t.includes('DATABASE_URL'))
check('the variable is saved',
  await evaluate(`[...document.querySelectorAll('#var-rows td')].map(t => t.textContent.trim()).join('|')`),
  t => t.includes('DATABASE_URL') && t.includes('sqlite://./data/app.sqlite'))
check('…and the page still knows what it is showing', await heading(), 'Production')

// A secret is encrypted at rest and absent from the response, so the table
// can say it is set and nothing more — there is no value in the page to reveal.
await fill({ 'var-key': 'API_TOKEN', 'var-value': 'tok_live_123' })
await evaluate(`
  (() => {
    const box = document.getElementById('var-secret')
    box.checked = true
    box.dispatchEvent(new Event('change', { bubbles: true }))
  })()
`)
await click('Set variable')
await waitFor(`document.getElementById('var-rows')?.textContent ?? ''`, t => t.includes('API_TOKEN'))
check('a secret variable says it is set and carries no value',
  await evaluate(`document.body.innerHTML`),
  t => t.includes('secret · set') && !t.includes('tok_live_123'))

await click('Remove', { row: 'DATABASE_URL' })
await sleep(2000)
check('removing a variable leaves the other',
  await evaluate(`[...document.querySelectorAll('#var-rows td')].map(t => t.textContent.trim()).join('|')`),
  t => !t.includes('DATABASE_URL') && t.includes('API_TOKEN'))

// A reload proves it was persisted rather than held in the component.
await goto(envPath)
await waitFor(`document.getElementById('var-rows')?.textContent ?? ''`, t => t.includes('API_TOKEN'))
check('variables survive a reload',
  await evaluate(`[...document.querySelectorAll('#var-rows td')].map(t => t.textContent.trim()).join('|')`),
  t => t.includes('API_TOKEN'))

// The .env round trip. A download leaves no trace a page can read, so the
// blob handed to createObjectURL is kept on the window.
await evaluate(`
  (() => {
    const make = URL.createObjectURL.bind(URL)
    URL.createObjectURL = (blob) => { window.__envBlob = blob; return make(blob) }
  })()
`)
await click('Export .env')
await waitFor(`!!window.__envBlob`, Boolean)
check('Export .env writes the secret as a marked blank',
  await evaluate(`window.__envBlob.text()`),
  t => t.includes('# secret\nAPI_TOKEN=\n') && !t.includes('tok_live_123'))

await click('Import .env')
await fill({ 'var-env-text': '# secret\nAPI_TOKEN=\nLOG_LEVEL=warn\nSTRIPE_KEY=sk_test_1\n' })
await click('Preview')
await waitFor(`document.getElementById('var-import-preview')?.textContent ?? ''`, t => t.includes('STRIPE_KEY'))
check('the preview names each change, and a blank secret is left as it is',
  await evaluate(`[...document.querySelectorAll('#var-import-preview tr[data-key]')].map(r => r.dataset.key + ':' + r.dataset.action).join(' ')`),
  'API_TOKEN:unchanged LOG_LEVEL:create STRIPE_KEY:create')
check('a key named like a credential is offered as a secret',
  await evaluate(`document.getElementById('var-import-secret-STRIPE_KEY')?.checked`), true)
await click('Apply 2 changes')
await waitFor(`document.getElementById('var-rows')?.textContent ?? ''`, t => t.includes('STRIPE_KEY') && t.includes('LOG_LEVEL'))
check('the import lands, the credential secret and the plain value shown',
  await evaluate(`document.body.innerHTML`),
  t => t.includes('warn') && !t.includes('sk_test_1') && !t.includes('var-import-panel'))

// ── 10. Deployments, and the live channel ─────────────────────────────
// This is the one screen the WebSocket exists for. Everything asserted below
// happens WITHOUT a reload: the page is loaded once, a release is started, and
// the job's pushes are what change it.
//
// The channel had never had a subscriber before this phase, and it did not
// work: the connection joined `workspace:${session.workspace_id}` (a field that
// does not exist — it is workspaceId, and auth never sets it), and the job
// called `channel.publish()` (a manager method, not a channel one) behind a
// guard that swallowed the miss. Both are fixed; these checks are what stop
// them regressing into silence again.
await goto(envPath)

// An app first — it is what a release releases, and an App belongs to exactly
// one environment, so this is where it is created.
await fill({ 'app-name': 'web' })
await click('Add app')
await sleep(2500)
check('the app is listed',
  await evaluate(`document.getElementById('app-rows')?.textContent ?? ''`),
  t => t.includes('web') && t.includes('container'))

// ── 9b. The App's own screen ─────────────────────────────────────────
// The largest single gap in docs/screens.md until 2026-08-06: an App could be
// created from an Environment and then never looked at again.
const appOwnerEnvPath = await path()
await evaluate(`document.querySelector('#app-rows a[href^="/apps/"]').click()`)
await sleep(2000)
const appDetailPath = await path()
check('an app has its own screen', await heading(), 'web')
check('…opening in one request, with placement, releases and jobs',
  await evaluate(`document.getElementById('app-overview')?.textContent ?? ''`),
  t => t.includes('Placement') && t.includes('Details'))

// Domains & SSL — the tab the mock has and the schema could not describe until
// `Domain` replaced `App.domain`, one nullable string.
await evaluate(`[...document.querySelectorAll('#app-tabs button')].find(b => b.textContent.trim() === 'domains').click()`)
await sleep(600)
await click('Add hostname')
await sleep(800)
await fill({ hostname: 'app.acme.test' })
await submit()
check('the first hostname becomes the primary',
  await waitFor(`document.getElementById('domain-list')?.textContent ?? ''`, t => t.includes('app.acme.test')),
  t => t.includes('app.acme.test') && t.includes('primary'))
check('…and reports having no certificate, rather than looking fine',
  await evaluate(`document.getElementById('domain-list')?.textContent ?? ''`),
  t => t.includes('none'))

// A certificate goes in once. What comes back is metadata; the key is a Secret.
await click('Upload certificate')
await sleep(600)
const CERT_CANARY = 'KEYCANARYzzz'
await fill({
  certPem:   '-----BEGIN CERTIFICATE-----CERTCANARYzzz',
  keyPem:    `-----BEGIN PRIVATE KEY-----${CERT_CANARY}`,
  expiresAt: new Date(Date.now() + 10 * 86400000).toISOString(),
})
await click('Store certificate')
check('a stored certificate reports its condition, derived from the expiry',
  await waitFor(`
    (document.getElementById('screen-error')?.textContent ?? '')
    + (document.getElementById('domain-list')?.textContent ?? '')`,
    t => t.includes('expiring_soon')),
  t => t.includes('expiring_soon'))
check('the private key is not on the page',
  await evaluate(`document.body.textContent.includes(${JSON.stringify(CERT_CANARY)})`), false)
check('…nor in what the API answers for the domain',
  await evaluate(`
    fetch('/domains', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    }}).then(r => r.text()).then(t => t.includes(${JSON.stringify(CERT_CANARY)}))`),
  false)

// ── 9c. The container log ────────────────────────────────────────────
// The tab that could not exist: this screen carried a comment saying it was
// absent because *nothing stores or streams a log line*, which was true of the
// whole fleet rather than of this screen. The Outpost answers `POST /logs` now
// and `apps.logs` asks it through the same executor a release goes through.
//
// What is asserted here is the path that needs NO machine, and it is the one an
// operator hits first: this app is placed nowhere, so there is nothing to read
// and the screen has to SAY so. An empty pre element and a fleet that cannot be
// reached look identical, which is the whole reason `reason` is carried back.
await evaluate(`[...document.querySelectorAll('#app-tabs button')].find(b => b.textContent.trim() === 'logs').click()`)
await sleep(600)
check('the app screen has a logs tab',
  await evaluate(`!!document.getElementById('app-logs-load')`), true)
check('…which reads nothing until asked',
  await evaluate(`!!document.getElementById('app-logs-stdout')`), false)

await evaluate(`document.getElementById('app-logs-load').click()`)
// Not matched against the sentence: `resolveExecutor` has three reasons a
// release cannot be carried (placed nowhere, no server that can take one, no
// outpost registered) and which one this fixture hits is a property of the seed
// rather than of the screen. What the screen owes is that it names ONE of them
// instead of rendering an empty pre — a blank log and an unreachable fleet look
// identical, which is why `reason` is carried back at all.
check('an app with nothing to read says why, rather than showing an empty log',
  await waitFor(`
    (document.getElementById('app-logs-none')?.textContent ?? '')
    + (document.getElementById('screen-error')?.textContent ?? '')`,
    t => t.trim().length > 0),
  t => t.trim().length > 0)
check('…and renders no log body when there is none',
  await evaluate(`!!document.getElementById('app-logs-stdout') || !!document.getElementById('app-logs-stderr')`),
  false)

// Back to where the next section starts. The tabs are one screen's panels
// rather than four routes, so a section that leaves the wrong one showing takes
// the next one's controls off the page with it — which is how this was found.
await evaluate(`[...document.querySelectorAll('#app-tabs button')].find(b => b.textContent.trim() === 'domains').click()`)
await sleep(600)

// The primary cannot be deleted while it is the only route to the app.
await click('Delete')
await sleep(1200)
check('deleting the only primary hostname is allowed — it is the last one',
  await evaluate(`document.getElementById('domain-list')?.textContent ?? ''`),
  t => !t.includes('app.acme.test'))

await goto(appOwnerEnvPath)

// A release with nowhere to run is refused where the button is, not five steps
// in. Until FJS-257 this deploy reported six green steps in 23ms, set the App
// to `running`, and issued no command — there was no machine, and nothing said
// so. The app has no placement yet: the fleet does not exist until §11.
await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('#app-rows button')].find(b => b.textContent.trim() === 'Deploy')
    if (!btn) throw new Error('no Deploy button — is there an app in this environment?')
    btn.click()
  })()
`)
// Polled, not slept. The screen sets `error` and a live push then reloads the
// environment, which clears it — so a fixed sleep is a bet on landing inside
// that window, and it lost once in ten runs with the message already gone.
check('a release with no placement is refused, by name',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`,
    t => t.includes('not placed on any server'), 8000),
  t => t.includes('not placed on any server'))
check('…and no release was opened',
  await path(), p => p === appOwnerEnvPath)

// ── 11. Servers ───────────────────────────────────────────────────────
// The richest service: custom methods that transition status, Json columns,
// an event trail, and a heartbeat that arrives from a machine rather than a
// person.
await goto('/servers/')
check('the servers list renders', await heading(), 'Servers')
check('status filter is built from the schema enum',
  await evaluate(`[...document.querySelectorAll('#filter-status option')].map(o => o.value).join(',')`),
  t => t.includes('online') && t.includes('draining') && t.includes('unreachable'))

// `Import existing`, not the primary button beside it: this section adds a
// machine by address, which is now its own screen. The primary act on
// /servers/ buys one at a cloud and is `verify:provision`'s.
await click('Import existing')
await sleep(1500)
// camelCase, because the wire contract is the schema's field names. `ip_address`
// would not error — autoValidate strips it and the column comes back null.
await fill({ name: 'gateway-01', ipAddress: '10.0.9.10', region: 'nbg1' })
await submit()
await sleep(2500)

check('creating opens the server', await heading(), 'gateway-01')
const serverPath = await path()
check('a new server starts pending',
  await evaluate(`document.getElementById('server-status')?.textContent.trim()`), 'pending')
check('ipAddress persisted',
  await evaluate(`document.body.textContent`), t => t.includes('10.0.9.10'))

// A pending server cannot be drained, and the page does not offer it.
check('pending offers no drain',
  await evaluate(`document.getElementById('server-actions')?.textContent ?? ''`),
  t => !t.includes('Drain'))

// The outpost's own endpoint — no session, authenticated at the transport, and
// the only path in the app a machine uses. Bringing the server online this way
// is also what makes the drain path reachable.
const serverId = serverPath.split('/').filter(Boolean)[1]

// ─── The machine gets a credential of its own ────────────────────────────
// The two steps a real imported machine takes, and the only two: an operator
// issues an enrollment token, and the machine exchanges it — once, inside a
// short window — presenting a key pair it made, whose private half nothing else
// holds. There is no fleet-wide key to fall back on, so everything a machine does below this line depends on it.
async function enrollAs(id, workspaceId, { announce = false } = {}) {
  // `issueEnrollment` reads the machine through the CALLER's scoped client, so
  // the workspace here MUST be the one the machine is in — a wrong one is a 404
  // rather than a header nobody consults.
  const issued = await apiCall(`/servers/${id}`, {
    method: 'POST', token, workspace: workspaceId,
    header: { 'x-service-method': 'issueEnrollment' },
  })
  // The token rides in the command as an env var, never in the URL — a URL puts
  // it in an access log, a proxy's, and the shell history of whoever pasted it.
  const enrollToken = issued.command.match(/ENROLL_TOKEN=(bcen_[0-9a-f]+)/)?.[1]

  const keys = await generateSigningKeys()
  const exchanged = await fetch(`http://localhost:${API_PORT}/servers/${id}/enroll`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: enrollToken, cert: OUTPOST_TLS.cert, publicKey: keys.publicKey }),
  })
  const enrolled = await exchanged.json()
  if (!enrolled.hubKey) throw new Error(`enrollAs(${id}): ${exchanged.status} ${JSON.stringify(enrolled)}`)

  machineKeys.set(id, keys.privateKey)
  hubKey = enrolled.hubKey

  if (announce) {
    check('an operator can issue an enrollment token', !!issued?.command, true)
    check('…carrying a single-use token, in the command rather than a URL',
      !!enrollToken && !issued.command.includes(`install.sh?`), true)
    check('the machine enrolls a key of its own', exchanged.status === 200, true)
  }
  return keys.privateKey
}

// The browser switched to Skunkworks in §8 and every row since belongs to it.
await enrollAs(serverId, secondWs.id, { announce: true })

// The heartbeat payload is the OUTPOST's contract and it is snake_case
// (`outpost_version`), unlike every other call in this file — the schema's
// camelCase applies to model fields, and these are not model fields. Sending
// `outpostVersion` is not an error: it is ignored, and the page reports the
// outpost as 'not installed' while everything else looks fine.
await apiCall(`/servers/${serverId}`, {
  method: 'POST', workspace: firstWs.id, outpost: true,
  body: { outpost_version: '0.4.1', health: { cpu: 12, memory: 41 } },
  header: { 'x-service-method': 'heartbeat' },
})
// No reload: the heartbeat published to the workspace channel and the open page
// picked it up.
check('a heartbeat brings the server online with no reload',
  await waitFor(`document.getElementById('server-status')?.textContent.trim()`, v => v === 'online'),
  'online')
check('…and its health arrives with it',
  await evaluate(`document.body.textContent`), t => t.includes('cpu') && t.includes('12'))
check('…and the outpost version it reported',
  await evaluate(`document.body.textContent`), t => t.includes('0.4.1'))

// Now the transitions, through the buttons.
await click('Drain')
check('draining transitions the status',
  await waitFor(`document.getElementById('server-status')?.textContent.trim()`, v => v === 'draining'),
  'draining')
check('and the trail records it',
  await evaluate(`document.getElementById('server-events')?.textContent ?? ''`),
  t => t.includes('drain'))

// The Toaster is mounted once in the shell; anything can call toasts.success().
// Asserted here rather than in a chrome section of its own because a toast is
// transient — the only honest place to look for one is straight after the act.
check('the transition is confirmed in a toast',
  await waitFor(`document.querySelector('.toast-stack')?.textContent ?? ''`, t => t.includes('draining')),
  t => t.includes('draining'))

check('a draining server offers cancel, not drain',
  await evaluate(`document.getElementById('server-actions')?.textContent ?? ''`),
  t => t.includes('Cancel drain') && !t.includes('>Drain'))

await click('Cancel drain')
check('cancelling returns it to online',
  await waitFor(`document.getElementById('server-status')?.textContent.trim()`, v => v === 'online'),
  'online')

// The service refuses to remove an online server. The button is NOT disabled —
// the refusal is the server's to make, and showing it is more honest than
// guessing at it.
await click('Remove')
await sleep(2000)
check('removing an online server is refused, in words',
  await evaluate(`document.querySelector('.alert.danger')?.textContent.trim() ?? ''`),
  t => t.includes('drain it first'))
check('…and it is still here', await path(), serverPath)

// ── 11b. A release, now that there is a machine to run it on ──────────
// This is the one screen the WebSocket exists for. Everything asserted below
// happens WITHOUT a reload: the page is loaded once, a release is started, and
// the job's pushes are what change it.
//
// It runs HERE rather than beside the app screen because a release now needs a
// placement, and a placement needs a server that has reported an outpost. The
// deploy below therefore goes out over Conduit to the sink at the top of this
// file — a real request, over HTTP, off this process — where it used to assert
// a pipeline that sent nothing (FJS-257).
//
// The channel had never had a subscriber before this phase, and it did not
// work: the connection joined `workspace:${session.workspace_id}` (a field that
// does not exist — it is workspaceId, and auth never sets it), and the job
// called `channel.publish()` (a manager method, not a channel one) behind a
// guard that swallowed the miss. Both are fixed; these checks are what stop
// them regressing into silence again.

// A second machine, and it is a second machine on purpose: gateway-01 must go
// on carrying no outpost URL, because §13c-ter asserts what happens to a volume
// record when there is no outpost to ask. Created over HTTP — §11 already
// proved the create screen, and repeating it here would only cost time.
// secondWs, not firstWs: the browser switched to Skunkworks in §8 and that
// choice persists, so the app on screen and this machine have to be in the same
// workspace or the placement select will not offer it.
const releaseServer = await apiCall('/servers', {
  method: 'POST', workspace: secondWs.id,
  body: { name: 'deploy-01', slug: 'deploy-01', role: 'general', ipAddress: '10.0.0.9' },
})
// This is the machine the REAL Outpost stands in for — `/pull`, `/deploy`,
// `/stop` and `/health-check` are the only routes delegated to it, and they are
// all this machine's. So the outpost is built with THIS machine's key: Basecamp
// signs outbound with the credential of the machine it is addressing, and the
// far side verifies with the one it was handed. Two machines are two keys, and
// a single shared one would be the drive disagreeing with the app.
await enrollAs(releaseServer.id, secondWs.id)
realOutpost = buildOutpost(machineKeys.get(releaseServer.id), releaseServer.id)

await apiCall(`/servers/${releaseServer.id}`, {
  method: 'POST', workspace: secondWs.id, outpost: true,
  // The URL is what registers the Conduit target `outpost:<id>`; without it the
  // machine is online and unreachable, and the release below is refused.
  body: { outpost_version: '0.4.1', outpost_url: `https://localhost:${OUTPOST_PORT}`,
          health: { cpu: 8, memory: 30 } },
  header: { 'x-service-method': 'heartbeat' },
})

// Place the app on it, through the screen an operator would use. The row it
// writes is `@@gate(2.8)` — the service checks the caller against the
// workspace and writes it through asSystem(), which is why there is no
// placements service to POST to.
await goto(appDetailPath)
await pickerReady('#place-on')
await evaluate(`
  (() => {
    const sel = document.getElementById('place-on')
    const opt = [...sel.options].find(o => o.textContent.includes('deploy-01'))
    if (!opt) throw new Error('deploy-01 is not offered — did the heartbeat land?')
    sel.value = opt.value
    sel.dispatchEvent(new Event('input',  { bubbles: true }))
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()
`)
await sleep(400)
await click('Place')
await sleep(1500)
check('an app can be placed on a machine',
  await evaluate(`document.getElementById('app-placement')?.textContent ?? ''`),
  t => t.includes('deploy-01') && t.includes('replica 0'))

// An image to ship, and the port a hostname routes to. The app was created
// with a name alone, and a container app naming no image is refused at create,
// since there is nothing to pull or build. Without this the Deploy below never left the
// environment screen (FJS-1602).
await apiCall(`/apps/${appDetailPath.split('/')[2]}`, {
  method: 'PATCH', workspace: secondWs.id,
  body: { source: { kind: 'image', image: 'nginx:alpine' }, port: 18080 },
})

// Back to the environment, which is where a release is started from.
await goto(appOwnerEnvPath)

// Record every push the browser receives, through the app's OWN module — the
// same resource instance the screens use, so this observes the real socket
// rather than a second connection made for the test.
//
// Asserting "the status is still 'pending' three seconds in" would be racy:
// the job's work is simulated and a release can finish before the page
// settles. What is not racy is whether pushes arrived at all — which is the
// actual claim, and the thing that was broken.
await evaluate(`
  (async () => {
    const m = await import('/src/resources/Deployment.mesa')
    window.__pushes = []
    m.deployments.service.on('patched', r => window.__pushes.push(r.status))
  })()
`)

await evaluate(`
  (() => {
    const btn = [...document.querySelectorAll('#app-rows button')].find(b => b.textContent.trim() === 'Deploy')
    if (!btn) throw new Error('no Deploy button — is there an app in this environment?')
    btn.click()
  })()
`)
await sleep(3000)

check('deploying opens the release', await path(), p => /^\/deployments\/[0-9a-f-]{36}\/$/.test(p))
const deployPath = await path()
check('the step list is written up front',
  await evaluate(`document.querySelectorAll('#deploy-steps li').length`), n => n >= 3)

// Now wait — without touching the page. If nothing arrives on the socket this
// sits on 'pending' until it times out, which is exactly the failure the old
// code had.
const live = await waitFor(
  `document.getElementById('deploy-status')?.textContent.trim()`,
  v => ['success', 'failed', 'rolledBack', 'cancelled'].includes(v),
  40_000)
check('the release finishes on screen with no reload', live, 'success')
// The job pushes on every step transition, so a six-step release produces
// several. Zero means the socket delivered nothing and the screen only looked
// right because it was re-fetched.
check('…because the job pushed over the socket',
  await evaluate(`(window.__pushes ?? []).length`), n => n > 0)
check('…including the terminal state',
  await evaluate(`JSON.stringify(window.__pushes ?? [])`), t => t.includes('success'))
check('…and every step reports complete',
  await evaluate(`document.getElementById('step-progress')?.textContent.trim()`),
  t => /^(\d+) \/ \1 complete$/.test(t))

// The list carries the same state, and gets there the same way.
await goto('/deployments/')
check('the deployments list shows the release',
  await evaluate(`document.getElementById('deployment-rows')?.textContent ?? ''`),
  t => t.includes('success'))

// ── 11b-ii. Following the log, on the machine that ran the release ──────
// The socket path end to end: the page opens /ws/stream/logs, the API grades
// the row and asks the Outpost over conduit, the Outpost runs `docker logs
// --follow` and streams it back. Stopping must reach the machine as a kill.
await goto(`${appDetailPath}?tab=logs`)
await sleep(600)
await evaluate(`document.getElementById('app-logs-follow').click()`)
check('Follow streams the container log onto the screen',
  // The screen's error rides along, so a refused socket fails naming why.
  await waitFor(`(document.getElementById('app-logs-stdout')?.textContent ?? '')
    + (document.getElementById('screen-error')?.textContent ?? '')`,
    t => t.includes('follow canary') && t.includes('ready'), 10_000),
  t => t.includes('follow canary') && t.includes('ready'))
check('…asked of the machine as a follow',
  outpostSaw.docker.some(c => c.startsWith('docker logs --follow')), true)
check('…toned: the error line is marked, and the ANSI escape is drawn rather than printed',
  await evaluate(`(() => {
    const box = document.getElementById('app-logs-stdout')
    return JSON.stringify({
      error: !!box.querySelector('.log-line[data-level="danger"]'),
      green: box.querySelector('.tone-success')?.textContent ?? null,
      raw:   box.textContent.includes('[32m'),
    })
  })()`),
  '{"error":true,"green":"ready","raw":false}')
await evaluate(`document.getElementById('app-logs-follow').click()`)
check('Stop following ends the command on the machine',
  await waitFor(`0`, () => outpostSaw.followKilled > 0, 5_000).then(() => outpostSaw.followKilled),
  n => n > 0)

// ── 9f. A pasted app ─────────────────────────────────────────────────
//
// The prototyping door: an app whose source is the files themselves. No
// repository, no image, no build — an HTML page that loads its libraries from a
// CDN is a whole app, and the point of the kind is that pressing one button
// puts it on the internet.
//
// Everything below the browser is real: the release goes through the shipped
// Outpost, which writes the bytes into a real directory, swaps a real symlink
// and answers the digest it read back off what it wrote. The last check fetches
// the page through the static server the Outpost process runs — so what is
// asserted at the end is not that a status column says success, but that the
// characters typed into a textarea come back over HTTP.
{
  const envId    = appOwnerEnvPath.split('/')[2]
  const serverId = releaseServer.id

  const pastedId = await evaluate(`
    (async () => {
      const m = await import('/src/resources/App.mesa')
      const created = await m.apps.service.create({
        environmentId: ${JSON.stringify(envId)}, name: 'pasted', slug: 'pasted', kind: 'static' })
      await m.apps.service.invoke('place', created.id, { serverId: ${JSON.stringify(serverId)} })
      return created.id
    })()
  `)
  check('a static app can be created with no source at all', typeof pastedId, 'string')

  await goto(`/apps/${pastedId}/`)
  await sleep(1200)
  await click('source')
  await sleep(400)

  check('a static app with nothing in it is offered the editor',
    await evaluate(`!!document.getElementById('app-source-starter')`), true)

  await evaluate(`document.getElementById('app-source-starter').click()`)
  await sleep(400)

  // What somebody actually pastes. The CDN tag is the whole reason this kind
  // exists — nothing here builds it, bundles it or installs anything.
  const PASTED = '<!doctype html><html><head><meta charset="utf-8">'
    + '<script src="https://cdnjs.cloudflare.com/ajax/libs/react/18.3.1/umd/react.production.min.js"></scr'
    + 'ipt></head><body><h1 id="hi">pasted and running</h1></body></html>'

  await evaluate(`
    (() => {
      const el = document.getElementById('app-source-body-0')
      if (!el) throw new Error('no editor — did the starter button fire?')
      el.value = ${JSON.stringify(PASTED)}
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })()
  `)
  await sleep(400)
  check('an edited draft says so before it is saved',
    await evaluate(`document.getElementById('app-source-dirty')?.textContent ?? ''`), 'unsaved')

  await evaluate(`document.getElementById('app-source-deploy').click()`)
  await sleep(2500)

  check('save and deploy opens the release', await path(), p => /^\/deployments\/[0-9a-f-]{36}\/$/.test(p))
  const pastedDeploy = (await path()).split('/')[2]

  // Four steps, and not one container word: an inline release has no image to
  // build, push, start or stop. A step list read off the app's TYPE alone would
  // put six here and fail on the fourth.
  check('the release runs the inline pipeline',
    await evaluate(`[...document.querySelectorAll('#deploy-steps li strong')].map(el => el.textContent.trim()).join('|')`),
    'Validate|Upload files|Activate|Health check')

  check('the release finishes on screen',
    await waitFor(`document.getElementById('deploy-status')?.textContent.trim()`,
      v => ['success', 'failed', 'rolledBack', 'cancelled'].includes(v), 40_000),
    'success')

  // The digest is the MACHINE's reading of the bytes it wrote, not a tag this
  // app chose — which is what makes a rollback able to name a release and an
  // unchanged redeploy able to mint the same one.
  // Read through the browser's own resource, not `apiCall`: `deployments` is
  // workspace-scoped and the SPA is the thing that knows which workspace this
  // tab is in. A fetch from the drive would have to guess at the header.
  const readRelease = (id) => evaluate(`
    (async () => {
      const m = await import('/src/resources/Deployment.mesa')
      return await m.deployments.service.get(${JSON.stringify(id)})
    })()
  `)
  const release = await readRelease(pastedDeploy)
  check('…recording the digest the machine read off the bytes',
    release.builtImage ?? '', t => /^sha256:[0-9a-f]{64}$/.test(t))
  check('…and the Activate step says where it is being served',
    JSON.stringify((release.steps ?? []).map(s => s.output)),
    t => t.includes(`http://localhost:${OUTPOST_PORT + 1}/pasted/`))

  // The end of the claim. Not a status column — the page itself, off the disk
  // the Outpost wrote, through the server that process runs.
  const served = await createStaticServer({ staticDir: STATIC_DIR })
    .handle(new Request('http://pasted.fleet.test/', { headers: { host: 'pasted.fleet.test' } }))
  check('the pasted page is served, by hostname, off the machine', served.status, 200)
  check('…and it is the characters that were typed',
    await served.text(), t => t.includes('pasted and running') && t.includes('cdnjs.cloudflare.com'))

  // A second deploy of the same bytes is the same release: the directory is
  // named for its own digest, so nothing new is written and nothing is minted.
  await goto(`/apps/${pastedId}/`)
  await sleep(1200)
  await click('source')
  await sleep(400)
  await evaluate(`document.getElementById('app-source-deploy').click()`)
  await sleep(2500)
  check('an unchanged redeploy still ships',
    await waitFor(`document.getElementById('deploy-status')?.textContent.trim()`,
      v => ['success', 'failed'].includes(v), 40_000), 'success')
  // Read AFTER it finished: a digest fetched mid-release is null on every run
  // and the comparison would pass by matching nothing against nothing.
  const again = await readRelease((await path()).split('/')[2])
  check('…addressed by the same digest, because the bytes did not change',
    again.builtImage, release.builtImage)
}

// Cancel is a state change, not a delete — history is the point of the record.
await goto(deployPath)
check('a finished release offers no cancel',
  await evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Cancel')`),
  false)

// …and the move it DOES offer, which is the pair: both buttons are read off
// `@@transitions(status, …)` at this caller's level, so a screen that rendered
// neither and a screen that rendered both would each satisfy the row above
// alone (`FJS-517`).
check('…and offers to roll it back instead',
  await evaluate(`document.getElementById('deploy-rollback')?.textContent.trim() ?? ''`),
  'Roll back')

// The refusal, in words, on the screen. This is the app's FIRST release, so
// there is no predecessor to put back — and the ordering the service is built
// around says the release must be exactly where it was afterwards. A rollback
// that retired this release and then discovered it had nowhere to go is the
// worst outcome the method has available, and it is invisible from the button.
await click('Roll back')
check('rolling back a first release says why, rather than doing half of it',
  await waitFor(`document.querySelector('.alert.danger')?.textContent ?? ''`,
                t => t.includes('roll back')),
  t => t.includes('first release'))
check('…and the release is still exactly where it was',
  await evaluate(`document.getElementById('deploy-status')?.textContent.trim()`),
  'success')


// What the machine was actually asked to do. A release that reports six green
// steps having sent nothing is the exact failure this section exists for, and
// the deployment row cannot see the difference — only the sink can.
// An image app's steps are Validate · Pull · Start · Health, so what leaves
// the process is /exec, /pull, /deploy and /health-check. No /stop: /deploy replaces the container after its own checks, and a
// stop sent first takes the app down for a release it then refuses (FJS-1682).
check('the outpost was asked to start and health-check, and to stop nothing',
  outpostSaw.deploy.map(d => d.path).join(','),
  t => !t.includes('/stop') && t.includes('/deploy') && t.includes('/health-check'))
check('…and the release records the digest the MACHINE reported, not the tag it asked for',
  await evaluate(`document.getElementById('deploy-digest')?.textContent.trim() ?? ''`),
  SINK_DIGEST)
// The digest travels forward: /deploy answers which bytes it started, and the
// health check is then asked about those bytes rather than about the app in
// general. A release whose steps each address a different image is the failure
// this carries the value to prevent.
check('…and the health check was addressed by it',
  outpostSaw.deploy.filter(d => d.path === '/health-check').map(d => d.body.digest).join(','),
  SINK_DIGEST)
// FJS-D564: every /deploy names the hostnames Caddy on the machine fronts the
// app by. This app's only one was deleted on the domains tab, so none is sent
// and nothing is routed — a deleted name that still reached the machine would
// be a certificate requested for a name nobody points here.
check('…and the machine was told the app has no hostname, since its only one was deleted',
  JSON.stringify([outpostSaw.deploy.find(d => d.path === '/deploy')?.body.hosts, outpostSaw.routed]),
  JSON.stringify([[], []]))


// ── 11c. Shell chrome — the attention system and ⌘K ───────────────────
// The mock's NoticeBar / ActionQueue / CommandPalette, over real rows. The
// notice rules are src/notices.js, a leaf module both the shell and the home
// screen call, so "needs attention" has one definition.

// Pressure reported by the outpost. Nothing here reloads: the heartbeat
// publishes to the workspace channel, the shell's servers store takes the
// push, and the notice is DERIVED from the store — so this asserts the whole
// chain, not a re-fetch.
await apiCall(`/servers/${serverId}`, {
  method: 'POST', workspace: firstWs.id, outpost: true,
  body: { outpost_version: '0.4.1', health: { cpu: 95, memory: 41 } },
  header: { 'x-service-method': 'heartbeat' },
})
check('a notice appears with no reload, off the same push the page reads',
  await waitFor(`document.body.textContent`, t => t.includes('CPU at 95%')),
  t => t.includes('CPU at 95%'))

// ⌘K. The listener is on `mesa:window`, so the event goes to the window.
await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true, bubbles: true }))`)
await sleep(500)
check('⌘K opens the palette',
  await evaluate(`!!document.querySelector('.fjs-cp-panel')`), true)
check('…and the fleet is in it, not just the nav',
  await evaluate(`document.querySelector('.fjs-cp-panel')?.textContent ?? ''`),
  t => t.includes('Provision a machine') && t.includes('gateway-01'))
await evaluate(`document.querySelector('.fjs-cp-input')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
await sleep(400)
check('…and Escape closes it', await evaluate(`!!document.querySelector('.fjs-cp-panel')`), false)

// The queue is the same notices, unfolded, on the home screen.
await goto('/')
check('the home screen opens on what needs attention',
  await waitFor(`document.getElementById('notice-rows')?.textContent ?? ''`, t => t.includes('CPU at 95%')),
  t => t.includes('CPU at 95%'))
check('…counted by priority',
  await evaluate(`document.getElementById('notice-warning')?.textContent ?? ''`),
  t => t.includes('warning'))

// Targeted, not click('✕'): the shell's NoticeBar carries a dismiss with the
// same glyph and sits ABOVE the queue, so the loose match would have dismissed
// the wrong one and the check would have failed for the wrong reason.
await evaluate(`document.querySelector('#notice-rows button[aria-label^="Dismiss"]').click()`)
await sleep(400)
check('a notice can be dismissed',
  await evaluate(`document.getElementById('notice-rows')?.textContent ?? ''`),
  t => !t.includes('CPU at 95%'))

// ── 11d. A release the machine refuses ────────────────────────────────
// Caddy down on the machine, which is how FJS-1682 was reproduced. Outpost
// refuses /deploy before it removes the old container, so the app keeps
// serving. A /stop sent ahead of /deploy had already taken it down by then.
// Here, after the notices, because a failed release raises one and the
// dismiss above takes the first in the queue.
{
  const appId = await evaluate(`
    (async () => {
      const m = await import('/src/resources/Deployment.mesa')
      return (await m.deployments.service.get(${JSON.stringify(deployPath.split('/')[2])})).appId
    })()
  `)
  // A hostname is what puts Caddy in the release at all.
  await goto(`/apps/${appId}/`)
  await sleep(1200)
  await evaluate(`[...document.querySelectorAll('#app-tabs button')].find(b => b.textContent.trim() === 'domains').click()`)
  await sleep(600)
  await click('Add hostname')
  await sleep(800)
  await fill({ hostname: 'refused.acme.test' })
  await submit()
  await waitFor(`document.getElementById('domain-list')?.textContent ?? ''`, t => t.includes('refused.acme.test'))

  const caddyDownSaid = 'Caddy admin API is not answering on localhost:2019'
  caddyDown = caddyDownSaid
  const dockerFrom = outpostSaw.docker.length
  const sentFrom   = outpostSaw.deploy.length
  await evaluate(`document.getElementById('app-deploy').click()`)
  await sleep(2500)
  const refusedStatus = await waitFor(`document.getElementById('deploy-status')?.textContent.trim()`,
    v => ['success', 'failed'].includes(v), 40_000)
  caddyDown = null

  check('a release whose route Caddy refuses fails', refusedStatus, 'failed')
  // FJS-1683: run order, and the step after the refusal never ran. Listed by
  // `startedAt`, the never-started ones sorted to the top, and marked `failed`
  // they read as though the health check had failed.
  check('…listing its steps in run order, the one that stopped failed and the rest skipped',
    await evaluate(`JSON.stringify([...document.querySelectorAll('#deploy-steps li')].map(li =>
      [li.querySelector('strong')?.textContent.trim(), li.querySelector('.pill')?.textContent.trim()]))`),
    JSON.stringify([['Validate', 'success'], ['Pull image', 'success'],
                    ['Start container', 'failed'], ['Health check', 'skipped']]))
  check('…with the machine\'s reason on the step that stopped',
    await evaluate(`document.getElementById('deploy-steps')?.textContent ?? ''`),
    t => t.includes(caddyDownSaid))
  // Reading the live container's published port is not touching it, and the
  // pivot probe's throwaway volume (`fjs-before-<app id>-…`) is named for the
  // app without being its container.
  check('…and the running container was never touched',
    outpostSaw.docker.slice(dockerFrom)
      .filter(c => c.includes(appId.slice(0, 8)) && !/^docker (ps|inspect) /.test(c) && !c.includes('fjs-before-')).join(' | '), '')
  check('…because nothing stopped it first',
    outpostSaw.deploy.slice(sentFrom).map(d => d.path).join(','),
    t => t.includes('/deploy') && !t.includes('/stop'))
  // FJS-1691: the old container is answering, so the App is not in error.
  check('…so the App still reads running',
    await evaluate(`
      (async () => {
        const m = await import('/src/resources/App.mesa')
        return (await m.apps.service.get(${JSON.stringify(appId)})).status
      })()
    `), 'running')
}

// ── 12. Jobs ──────────────────────────────────────────────────────────
// Seeded fleets have jobs; a fresh database does not, so one is created over
// HTTP. Running it is the part that matters here — the run happens on
// Caravan's thread, not in the request.
// secondWs, not firstWs: the browser switched to Skunkworks back in the
// workspace-switcher checks and that choice persists across reloads, so a job
// created in Acme is correctly invisible here — `Job '...' not found`, which is
// the tenancy boundary working rather than a bug.
const job = await apiCall('/jobs', {
  method: 'POST', workspace: secondWs.id,
  body: { name: 'Nightly backup', kind: 'oneShot', command: '/usr/local/bin/backup.sh' },
})

await goto('/jobs/')
check('the jobs list renders', await heading(), 'Jobs')
check('and shows the job',
  await evaluate(`document.getElementById('job-rows')?.textContent ?? ''`),
  t => t.includes('Nightly backup'))

await goto(`/jobs/${job.id}/`)
check('the job opens', await heading(), 'Nightly backup')
check('the job shows what it will run',
  await evaluate(`document.body.textContent`), t => t.includes('/usr/local/bin/backup.sh'))

// A oneShot job is dispatched ON CREATION — the queue picks up anything
// pending — so it has already run by the time this page loads. The run fails
// with 'No server assigned and no local target registered', which is correct
// for a fleet with nothing attached, and is exactly the kind of history this
// screen exists to show.
const runsBefore = await evaluate(`document.querySelectorAll('#job-runs li').length`)
check('its run history is already there', runsBefore, n => n >= 1)

await click('Run now')
check('running it again adds to the history',
  await waitFor(`document.querySelectorAll('#job-runs li').length`, n => n > runsBefore),
  n => n > runsBefore)

// A scheduled job's *Next run* is the clock's answer, not a column. It was a
// stored `now + 60s` written once on create, so a weekly job showed a time a
// minute after it was made for ever (`FJS-1241`). The API and the browser run on
// this host, so both read the expression in the same zone.
const weekly = await apiCall('/jobs', {
  method: 'POST', workspace: secondWs.id,
  body: { name: 'Weekly report', kind: 'scheduled', cronExpression: '0 9 * * 1', command: '/usr/local/bin/report.sh' },
})
const nextRun = (await apiCall(`/jobs/${weekly.id}`, { workspace: secondWs.id })).nextRunAt
check('a scheduled job\'s next run is the next Monday at 09:00',
  nextRun, v => {
    const d = v && new Date(v)
    return !!d && d.getTime() > Date.now() && d.getDay() === 1 && d.getHours() === 9 && d.getMinutes() === 0
  })

await goto(`/jobs/${weekly.id}/`)
check('and the job screen shows it',
  await waitFor(`[...document.querySelectorAll('.facts dt')].find(d => d.textContent === 'Next run')?.nextElementSibling?.textContent ?? ''`,
    t => t.includes('09:00:00')),
  t => t.includes('09:00:00'))

// ── 13. The sysadmin zone ─────────────────────────────────────────────
await goto('/admin/')
check('admin opens on members', await heading(), 'Administration')
check('the owner is listed',
  await evaluate(`document.getElementById('member-rows')?.textContent ?? ''`),
  t => t.includes(ACCOUNT.email))
check('and is not offered a way to remove themselves',
  await evaluate(`document.getElementById('member-rows')?.textContent ?? ''`),
  t => t.includes('you'))

// FJS-410. The service refuses a caller moving their own role — nobody grades
// themselves — so the picker on your own row is disabled rather than offering a
// control that answers 403. An affordance check: the refusal itself is
// `api/test/services.test.ts`, which is where a boundary belongs.
check('nor a way to move their own role',
  await evaluate(`
    (() => {
      const rows = [...document.querySelectorAll('#member-rows tbody tr')]
      const mine = rows.find(r => r.textContent.includes(${JSON.stringify(ACCOUNT.email)}))
      return mine?.querySelector('select')?.disabled ?? null
    })()
  `), true)

// The trail. Everything done above should be in it.
//
// Asked through the screen's own FILTER rather than off the first page. The
// page is time-ordered and every section above it writes to the trail, so
// `projects.create` — written near the start of this run — sits on page one
// only until somebody adds a section that records more than a page of events
// before this point. Adding the inline-release section did exactly that, and
// the check failed over work that had nothing to do with it. Filtering asks
// the question the line means: is this in the trail, rather than is it recent.
await goto('/admin/audit/')
check('the trail renders what has been happening',
  await evaluate(`document.getElementById('audit-rows')?.textContent ?? ''`), t => t.length > 0)

await fill({ 'audit-filter': 'projects' })
await click('Filter')
await sleep(1500)
check('the audit trail lists what happened',
  await evaluate(`document.getElementById('audit-rows')?.textContent ?? ''`),
  t => t.includes('projects.create'))
check('…and the filter narrowed it to that subject',
  await evaluate(`document.getElementById('audit-rows')?.textContent ?? ''`),
  t => !t.includes('servers.') && !t.includes('deployments.'))

// Append-only, and that is enforced by the service rather than by the UI
// hiding a button. Verified at the API, because the UI never offers it.
let forged = null
try {
  await apiCall('/auditEvents', {
    method: 'POST', workspace: firstWs.id,
    body: { action: 'forged.event', subjectType: 'projects', subjectId: 'x' },
  })
  forged = 'accepted'
} catch (e) {
  forged = String(e.message)
}
check('the trail refuses to be written to', forged, t => t.includes('405'))

await goto('/admin/providers/')
check('the providers are listed',
  await evaluate(`document.getElementById('provider-tiles')?.textContent ?? ''`),
  t => t.includes('Infisical') && t.includes('Forgejo'))
check('…and unconfigured ones say so, rather than reading as broken',
  await evaluate(`document.getElementById('provider-tiles')?.textContent ?? ''`),
  t => t.includes('unconfigured'))

// ── 13b. Portal — the same appliances, measured rather than declared ──
// /admin/providers/ asks whether an adapter is WIRED and pings nothing; this
// screen asks whether it answers RIGHT NOW. The service splits the same way:
// find() is the declaration, get(id) is the ping.
await goto('/portal/')
check('the portal lists the appliances', await heading(), 'Portal')
check('…with their URLs, not just their names',
  await evaluate(`document.getElementById('portal-tiles')?.textContent ?? ''`),
  t => t.includes('Typesense') && t.includes('Zot'))

await evaluate(`document.getElementById('portal-check-all').click()`)
check('checking pings every adapter for real',
  await waitFor(`document.getElementById('portal-tiles')?.textContent ?? ''`,
    t => !t.includes('not checked')),
  t => !t.includes('not checked'))

// An appliance opens at its own URL, and opening it IS the health check.
await evaluate(`document.querySelector('#portal-tiles a[href^="/portal/"]').click()`)
await sleep(1800)
check('an appliance has its own screen',
  await evaluate(`document.getElementById('appliance-facts')?.textContent ?? ''`),
  t => t.includes('Adapter'))
check('…and says whether it is real or a stub',
  await evaluate(`document.getElementById('appliance-status')?.textContent.trim() ?? ''`),
  t => t.length > 0)

// ── 13c. Networking, Alerts, Secrets ─────────────────────────────────
// Three sets of models sat in db/schema.lite with NO API surface at all until
// 2026-08-06 — `Network`+`ServerNetwork`+`AppNetwork`, `AlertRule`+`AlertEvent`
// and `Secret`. These checks are the proof they are reachable.

await goto('/networks/')
check('networking renders', await heading(), 'Networking')
await click('New network')
await sleep(800)
await fill({ name: 'Mesh prod', cidr: '10.10.0.0/16' })
await submit()
check('a network is created',
  await waitFor(`document.getElementById('network-list')?.textContent ?? ''`, t => t.includes('Mesh prod')),
  t => t.includes('Mesh prod') && t.includes('10.10.0.0/16'))

// The join table is the point of the service — a network nothing is on tells
// an operator nothing.
await click('Attach a server')
await pickerReady('#network-list select')
await evaluate(`
  (() => {
    const sel = document.querySelector('#network-list select')
    sel.value = [...sel.options].find(o => o.value)?.value
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
// The Attach button follows the picker. It is a kit <Button> immediately
// followed by another one, and until `FJS-110` two components separated only by
// whitespace shared a compiled anchor: the second registration replaced the
// first in the component registry, so Attach never received another prop push
// and stayed disabled forever — while a plain <button> carrying the identical
// expression followed the pick. Nothing about the DOM looked wrong, which is
// exactly why it needs an assertion rather than a glance.
check('the Attach button follows the picker',
  await waitFor(`(() => {
    const b = [...document.querySelectorAll('#network-list button')]
      .find(x => x.textContent.trim() === 'Attach')
    return b ? String(b.disabled) : 'no Attach button'
  })()`, v => v === 'false'), 'false')

await click('Attach')
// Poll on the MEMBER COUNT, not on the server's name: the name is also the text
// of the <option> in the picker, so a predicate looking for it passes before
// anything has been attached and the poll exits on its own setup. Nor on
// `.alert.danger` — the shell's notice bar is one, permanently.
check('a server joins the network',
  await waitFor(`document.getElementById('network-list')?.textContent ?? ''`, t => t.includes('1 attached')),
  t => t.includes('1 attached'))

// Deleting is refused while anything is on it — the service's judgement, shown
// rather than pre-empted by a disabled button.
await click('Delete')
await sleep(1200)
check('a populated network refuses to be deleted, in words',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('detach')),
  t => t.includes('detach'))

await goto('/alerts/')
check('alerts renders', await heading(), 'Alerts')
check('…and says what evaluates these rules, now that something does',
  await evaluate(`document.body.textContent`), t => t.includes('Evaluated once a minute'))
await click('New rule')
await sleep(800)
// A series the scrape really writes. `operator` and `forMinutes` are left
// untouched for `severity`'s reason one line down — both are columns with
// schema defaults, and a form that had to state them would mean the defaults
// were not reaching it.
await fill({ name: 'DB memory high', metricName: 'process.memoryMb', threshold: '85' })
// severity is left untouched on purpose: it must arrive from the schema's own
// `@default(warning)`. Until 2026-08-06 the schema defaulted to "medium" and
// the service refused that value — a vocabulary owned in two places.
await submit()
check('an alert rule is created',
  await waitFor(`
    (document.getElementById('alert-list')?.textContent ?? '')
    + (document.getElementById('screen-error')?.textContent ?? '')
    + [...document.querySelectorAll('.field-error, .field-group')].map(e => e.textContent).join(' ')`,
    t => t.includes('DB memory high')),
  t => t.includes('DB memory high'))
// THE CONDITION IS RENDERED, which is the assertion the old shape could not
// pass. `condition` was a Json blob and this form wrote `{operator, threshold}`
// while the seeder wrote `{op, value}` — so a seeded rule's card read `> —` and
// nothing errored anywhere. Columns is what makes both writers the same writer.
check('…and its condition reads as a condition rather than an em-dash',
  await waitFor(`document.getElementById('alert-list')?.textContent ?? ''`, t => t.includes('> 85')),
  t => t.includes('> 85') && !t.includes('> —'))
// The rule names `process.memoryMb`, which `metrics` mints on its first
// scrape — at boot, so it is there. A rule watching a TYPO never fires and looks
// exactly like a threshold nobody crossed, so the card answers which it is.
// Only the server can see the series; this is the half that makes anyone find out.
check('…and the card says whether anything actually writes that series',
  await waitFor(`document.getElementById('alert-list')?.textContent ?? ''`, t => t.includes('live')),
  t => t.includes('live') && !t.includes('nothing writes this metric'))
await click('History')
check('a rule that never fired says so, rather than showing an empty box',
  await waitFor(`document.getElementById('alert-list')?.textContent ?? ''`, t => t.includes('never fired')),
  t => t.includes('never fired'))

// ── 13c-ii. Channels — where an alert actually goes ──────────────────
// `AlertRule.channels` was `Json @default("[]")`, an array of ids pointing at
// rows no model declared. These checks are that the pointer now lands
// somewhere: a channel exists, a rule reaches it, and the credential it holds
// is nowhere a browser can see.
await goto('/channels/')
check('channels renders', await heading(), 'Notification channels')
check('…and an alert rule with nowhere to go is visible as such',
  await evaluate(`document.body.textContent`), t => t.includes('where alerts get delivered'))

await click('New channel')
await sleep(800)
// The kind picker decides which fields the form asks for, so it is set before
// the rest is filled: `url` does not exist as a control until kind is webhook.
await evaluate(`
  (() => {
    const sel = document.getElementById('kind')
    sel.value = 'webhook'
    sel.dispatchEvent(new Event('input',  { bubbles: true }))
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
await sleep(500)
await fill({ name: 'Ops webhook', configValue: 'https://hooks.invalid.test/basecamp', secret: 'WEBHOOKTOKENCANARY' })
await submit()
check('a channel is created',
  await waitFor(`document.getElementById('channel-rows')?.textContent ?? ''`, t => t.includes('Ops webhook')),
  t => t.includes('Ops webhook') && t.includes('active'))

// The credential went into a Secret (@encrypted). Not masked — absent.
check('the token it was given is nowhere on the page',
  await evaluate(`document.body.textContent.includes('WEBHOOKTOKENCANARY')`), false)
check('…nor in what the channels API answers',
  await evaluate(`
    fetch('/notificationChannels', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    }}).then(r => r.text()).then(t => t.includes('WEBHOOKTOKENCANARY'))`),
  false)

// A test really sends. Nothing answers on .invalid.test, so it must FAIL —
// and say so. A test that reported success here would be the exact failure
// this screen exists to rule out.
await click('Send test')
check('a test that could not be delivered says so',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('Delivery failed')),
  t => t.includes('Delivery failed'))
check('…and does not mark the channel as tested',
  await evaluate(`document.getElementById('channel-rows')?.textContent ?? ''`),
  t => t.includes('never'))

// Attach it to the rule created above, from the alerts screen.
await goto('/alerts/')
check('a rule with no channel reports that it reaches nobody',
  await waitFor(`document.body.textContent`, t => t.includes('Delivers to')),
  t => t.includes('nobody'))

await pickerReady('select[id^="attach-"]')
await evaluate(`
  (() => {
    const sel = [...document.querySelectorAll('select')].find(s => s.id.startsWith('attach-'))
    sel.value = [...sel.options].find(o => o.value)?.value
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
await sleep(400)
await click('Attach')
check('attaching a channel is reflected on the rule',
  await waitFor(`document.getElementById('alert-list')?.textContent ?? ''`, t => t.includes('Ops webhook')),
  t => t.includes('Ops webhook'))

// ── 13c-ii-b. The same channel, picked for an app's crashes (FJS-D2273) ──
// The switch and the picker each write, and a reload reads both back: a card
// that only moved its own state would pass every check before the reload.
await goto(appDetailPath)
await pickerReady('#crash-channel')
check('an app starts with crash alerts on and no channel picked',
  await evaluate(`[document.getElementById('crash-alerts-switch')?.checked, !!document.getElementById('crash-channels-empty')].join()`),
  'true,true')
await waitFor(`document.getElementById('crash-channel')?.textContent ?? ''`, t => t.includes('Ops webhook'))
await evaluate(`
  (() => {
    const sel = document.getElementById('crash-channel')
    sel.value = [...sel.options].find(o => o.textContent.includes('Ops webhook')).value
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
await sleep(400)
await evaluate(`document.getElementById('crash-channel-attach').click()`)
check('attaching a channel lists it on the crash card',
  await waitFor(`document.getElementById('crash-channels')?.textContent ?? ''`, t => t.includes('Ops webhook')),
  t => t.includes('Ops webhook'))
await evaluate(`document.getElementById('crash-alerts-switch').click()`)
check('switching crash alerts off says so',
  await waitFor(`!!document.getElementById('crash-alerts-off')`, Boolean), true)
await goto(appDetailPath)
check('…and a reload still has the channel and the switch off',
  await waitFor(`[document.getElementById('crash-channels')?.textContent.includes('Ops webhook'), document.getElementById('crash-alerts-switch')?.checked].join()`, t => t === 'true,false'),
  'true,false')
await evaluate(`document.querySelector('#crash-channels button').click()`)
check('removing it empties the list',
  await waitFor(`!!document.getElementById('crash-channels-empty')`, Boolean), true)

// The refusal is the server's: a channel with a rule attached cannot be
// deleted. The mock made that call in the browser over an array it happened
// to have loaded.
await goto('/channels/')
check('…and the channel now counts the rule',
  await waitFor(`document.getElementById('channel-rows')?.textContent ?? ''`, t => t.includes('Ops webhook')),
  t => t.includes('Ops webhook'))
await click('Delete')
check('a channel a rule delivers through refuses to be deleted, in words',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('detach')),
  t => t.includes('detach'))

// ── 13c-iii. Flags — a default, and a real environment overriding it ──
// The mock kept per-environment state in a map keyed by TIER NAME. That
// vocabulary already exists as `model Environment`, one row per environment
// per project, so the string would have meant every project sharing one
// "production" belonging to none of them. These checks are that an override
// points at the real row — and that the resolution rule lives in the service.
await goto('/flags/')
check('flags renders', await heading(), 'Feature flags')

await click('New flag')
await sleep(800)
await fill({ key: 'new-checkout-flow', description: 'One-page summary' })
await submit()
check('a flag is created',
  await waitFor(`
    (document.getElementById('flag-list')?.textContent ?? '')
    + (document.getElementById('screen-error')?.textContent ?? '')`,
    t => t.includes('new-checkout-flow')),
  t => t.includes('new-checkout-flow'))
// `type` and `isEnabled` were left untouched: both must arrive from the
// schema's own defaults. A String[] with `@default("[]")` used to reach the
// browser as `"default": "[]"` — a JSON Schema whose own default failed its
// own type check — so every create that omitted `tags` 400'd naming a field
// nobody sent.
check('…defaulting to off, and to boolean, from the schema',
  await evaluate(`document.getElementById('flag-list')?.textContent ?? ''`),
  t => t.includes('off by default') && t.includes('boolean'))

await click('Environments')
check('with no override, every environment follows the default',
  await waitFor(`document.getElementById('flag-list')?.textContent ?? ''`, t => t.includes('follows the default')),
  t => t.includes('follows the default'))

await pickerReady('select[id^="env-"]')
await evaluate(`
  (() => {
    const sel = [...document.querySelectorAll('select')].find(s => s.id.startsWith('env-'))
    sel.value = [...sel.options].find(o => o.value)?.value
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
// Assert the button followed the picker BEFORE clicking it. A disabled button
// swallows `.click()` silently, so without this a failure downstream cannot be
// told apart from a request that was made and refused — which is exactly the
// ambiguity `FJS-110` hid behind for a day.
check('the override button follows the picker',
  await waitFor(`(() => {
    const b = [...document.querySelectorAll('#flag-list button')]
      .find(x => x.textContent.trim() === 'Turn on here')
    return b ? String(b.disabled) : 'no button'
  })()`, v => v === 'false'), 'false')

await click('Turn on here')
check('an override names a real environment, not a tier',
  await waitFor(`
    (document.getElementById('flag-list')?.textContent ?? '')
    + (document.getElementById('screen-error')?.textContent ?? '')`,
    t => t.includes('override(s)')),
  t => t.includes('override(s)') && t.includes('Production'))

await click('Clear')
check('clearing it returns that environment to the default',
  await waitFor(`document.getElementById('flag-list')?.textContent ?? ''`, t => t.includes('follows the default')),
  t => t.includes('follows the default'))

await goto('/secrets/')
check('secrets renders', await heading(), 'Secrets')
await click('Add a secret')
await sleep(800)
// Kind comes first and decides the value fields: an SSH key is a private-key box.
await evaluate(`document.querySelector('input[type=radio][name=kind][value=sshKey]').click()`)
await waitFor(`document.getElementById('value-privateKey') ? '1' : ''`, t => t === '1')
await fill({ 'value-privateKey': 'ssh-ed25519 AAAAC3NzaC1PLAINTEXTCANARY', name: 'deploy-key' })
await submit()
check('a secret is stored',
  await waitFor(`document.getElementById('secret-rows')?.textContent ?? ''`, t => t.includes('deploy-key')),
  t => t.includes('deploy-key') && t.includes('unverified'))

// The one that matters. Not "is it masked" — the key is ABSENT from the
// response, because @encrypted is enforced at the Data boundary.
check('the plaintext is nowhere on the page',
  await evaluate(`document.body.textContent.includes('PLAINTEXTCANARY')`), false)
check('…nor in what the API answers',
  await evaluate(`
    fetch('/secrets', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    }}).then(r => r.text()).then(t => t.includes('PLAINTEXTCANARY'))`),
  false)

// ── 13c-bis. API keys — the token this app ISSUES ─────────────────────
// Two halves, and the second is the one worth having. The screen is easy to
// check; what matters is that the token it hands you AUTHENTICATES A REQUEST
// and is refused everywhere it was not scoped for. Until 2026-08-09 it could
// not: @frontierjs/auth's verifySession never fell through to verifyApiKey, so
// createApiKey() succeeded and the key it returned was anonymous on every
// call. A screen that mints unusable tokens looks identical to one that works.
await goto('/api-keys/')
check('api keys render', await heading(), 'API keys')
check('the scope list comes from the server, not a copy in the page',
  await waitFor(`document.getElementById('new-key') ? '1' : ''`, t => t === '1'), '1')

await click('New key')
await sleep(800)
await fill({ name: 'ci-bot production' })
// Scope ids are the checkbox ids with the colon swapped — see the screen.
await evaluate(`
  (() => {
    for (const id of ['scope-servers-read', 'scope-projects-read']) {
      const el = document.getElementById(id)
      if (!el) throw new Error('no scope checkbox #' + id)
      el.click()
    }
  })()
`)
await submit()

const minted = await waitFor(
  `document.getElementById('minted-token')?.textContent?.trim() ?? ''`,
  t => t.startsWith('fjs_'))
check('the token is shown once, in full', minted, t => t.startsWith('fjs_') && t.length > 20)
check('…with a warning that it will not be shown again',
  await evaluate(`document.getElementById('minted-key')?.textContent ?? ''`),
  t => t.includes('shown once'))

// The list stores a hint, never the token. Asserted against the API as well as
// the page: a screen can mask what a response leaked.
check('the list shows a hint, not the key',
  await waitFor(`document.getElementById('key-rows')?.textContent ?? ''`, t => t.includes('ci-bot')),
  t => t.includes('ci-bot') && t.includes('…') && !t.includes(minted))
check('…and the API never answers the token again',
  await evaluate(`
    fetch('/apiKeys', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    }}).then(r => r.text()).then(t => t.includes(${JSON.stringify(minted)}))`),
  false)

// ── the half that is not a screen ────────────────────────────────────
// Called with fetch rather than through apiCall(), because apiCall carries the
// SESSION token and the whole question here is what the KEY can do. Relative
// URLs, through vite's proxy — the page's own origin is :8020, so an absolute
// http://localhost:8120 is cross-origin and dies as `TypeError: Failed to
// fetch` with no status to assert on.
const asKey = (path, method = 'GET') => evaluate(`
  fetch(${JSON.stringify(path)}, {
    method: ${JSON.stringify(method)},
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: 'Bearer ' + ${JSON.stringify(minted)},
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    },
    ${method === 'GET' ? '' : 'body: JSON.stringify({ name: "from-a-key" }),'}
  }).then(r => r.status)
`)

check('the key authenticates a real request', await asKey('/servers'), 200)
check('a scope it does not hold is refused by name',
  await evaluate(`
    fetch('/secrets', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + ${JSON.stringify(minted)},
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    }}).then(r => r.json()).then(j => j.detail)`),
  t => typeof t === 'string' && t.includes("'secrets:read' scope"))
check('read does not imply write', await asKey('/servers', 'POST'), 403)
check('a key cannot manage keys', await asKey('/apiKeys'), 403)
check('a key cannot be pointed at another workspace',
  await evaluate(`
    fetch('/servers', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + ${JSON.stringify(minted)},
      'x-workspace-id': ${JSON.stringify(firstWs.id)},
    }}).then(r => r.status)`),
  403)

// Usage is attributed to the key, and only for what it was allowed to do —
// one allowed call above, four refusals.
check('usage is counted against the key that made the call',
  await waitFor(`
    fetch('/apiKeys', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': ${JSON.stringify(secondWs.id)},
    }}).then(r => r.json()).then(j => String(j.data[0].totalUses))`,
    t => Number(t) >= 1),
  t => Number(t) === 1)

await goto('/api-keys/')
await click('Revoke')
check('revoking says so on the row',
  await waitFor(`document.getElementById('key-rows')?.textContent ?? ''`, t => t.includes('revoked')),
  t => t.includes('revoked'))
check('…and the token stops working immediately', await asKey('/servers'), 401)
check('a revoked key is still listed — revocation is a state, not a deletion',
  await evaluate(`document.getElementById('key-rows')?.textContent ?? ''`),
  t => t.includes('ci-bot'))

// ── 13c-ter. Volumes — the first thing here that is OBSERVED ─────────
// Every other model in this app is something a person created and Basecamp then
// acted on. A volume is the other direction, and that changes what is worth
// checking: not "can I make one" but "does the picture match the machine, and
// does deleting the record delete the disk".
//
// The server is gateway-01 in Skunkworks — the browser switched workspaces back
// in the switcher checks and that choice persists, so this is the workspace the
// screen is showing.
// No authorization header, deliberately: an outpost holds no session, and
// `report` is exempted from sessionScope for that reason. What it carries
// instead is a signature over the exact bytes (FJS-349) — the exemption used to
// be the whole of the authentication, and an unsigned POST could write the
// fleet's disk picture.
const REPORT = (volumes) => apiCall('/volumes', {
  method: 'POST', outpost: true, header: { 'x-service-method': 'report' },
  body:   { server_id: serverId, volumes },
})

const created = await fetch(`http://localhost:${API_PORT}/volumes`, {
  method:  'POST',
  headers: { accept: 'application/json', authorization: `Bearer ${token}`,
             'content-type': 'application/json', 'x-workspace-id': secondWs.id },
  body:    JSON.stringify({ name: 'invented', serverId }),
})
check('a volume cannot be created — there is no disk to correspond to it', created.status, 405)

const report = await REPORT([
  { name: 'pg-data',     mountpoint: '/var/lib/docker/volumes/pg-data/_data',
    size_bytes: 5 * 1024 ** 3, in_use: true, containers: ['pg-data-svc'] },
  { name: 'build-cache', mountpoint: '/var/lib/docker/volumes/build-cache/_data',
    size_bytes: 2 * 1024 ** 3, in_use: false, containers: [] },
  { name: 'orphan-tmp',  mountpoint: '/var/lib/docker/volumes/orphan-tmp/_data',
    size_bytes: 100 * 1024 ** 2, in_use: false, containers: [] },
])
check('an outpost with no session can report what it found', report.added, 3)

await goto('/volumes/')
check('volumes render', await heading(), 'Volumes')
// Read the page, not the badge strip: when the strip is missing the failure
// message is the empty string, and the reason it is missing — a refusal in
// `#screen-error` — is the only thing worth printing.
check('the totals are the fleet\'s, not the page\'s',
  await waitFor(`document.body.textContent`, t => t.includes('3 volumes')),
  t => t.includes('3 volumes') && t.includes('1 in use') && t.includes('2 unused'))
// Bytes in the column, a sentence on the screen. 100 MB stored as 0.1 GB is a
// number nothing can un-round.
check('…and a size reads in the unit that suits it, from bytes',
  await evaluate(`document.getElementById('volume-list')?.textContent ?? ''`),
  t => t.includes('5.0 GB') && t.includes('100 MB'))

// The refusal that stops somebody deleting a database. Named containers, not a
// count — "stop the container first" is only actionable if it says which.
await click('Delete pg-data')
check('a mounted volume refuses to be deleted, naming what holds it',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('mounted by')),
  t => t.includes('pg-data-svc') && t.includes('stop the container first'))

// No outpost has registered yet: gateway-01's heartbeats have carried no URL. The
// row must SURVIVE, because forgetting it would leave the disk full and the
// fleet's picture wrong in the one direction nothing can detect.
await click('Delete build-cache')
check('with no outpost to ask, the record is left alone and it says so',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('outpost')),
  t => t.includes('No outpost is registered'))
check('…and the volume is still listed',
  await evaluate(`document.getElementById('volume-list')?.textContent ?? ''`),
  t => t.includes('build-cache'))

// Register the outpost, the only way one ever is: a heartbeat carrying a URL.
// gateway-01 is already online, so this exercises the half that used to sit
// inside the status transition and therefore never ran for a live machine.
await apiCall(`/servers/${serverId}`, {
  method: 'POST', workspace: secondWs.id, outpost: true,
  body: { outpost_version: '0.4.1', health: { cpu: 12, memory: 41 },
          outpost_url: `https://localhost:${OUTPOST_PORT}` },
  header: { 'x-service-method': 'heartbeat' },
})

await goto('/volumes/')
await click('Delete build-cache')
check('with an outpost, the row goes',
  await waitFor(`document.getElementById('volume-list')?.textContent ?? ''`, t => !t.includes('build-cache')),
  t => !t.includes('build-cache'))
// The check that makes the one above mean anything. A remove that deleted the
// row without leaving the process looks identical from the browser.
check('…because the disk was deleted on the machine first',
  outpostSaw.deleted.join(','), 'build-cache')
check('…and the reclaimable total went down with it',
  await evaluate(`document.getElementById('volume-usage')?.textContent ?? ''`),
  t => t.includes('2 volumes') && t.includes('1 unused'))

await click('Prune unused')
check('prune says how many it took',
  await waitFor(`document.querySelector('.toast-stack')?.textContent ?? ''`, t => t.includes('Pruned')),
  t => t.includes('Pruned 1 volume(s)'))
check('…having asked the outpost, and forgotten only what it confirmed',
  outpostSaw.pruned.join(','), 'orphan-tmp')
check('…leaving nothing reclaimable',
  await waitFor(`document.getElementById('volume-usage')?.textContent ?? ''`, t => t.includes('0 unused')),
  t => t.includes('1 volumes') && t.includes('0 unused'))

// A report is the whole truth about one machine at one moment, so a volume
// missing from it is a volume that no longer exists. Nothing here reloads: the
// report published to the workspace channel and the open page took the push,
// which is the whole reason an outpost endpoint announces at all.
const second = await REPORT([
  { name: 'pg-data', size_bytes: 6 * 1024 ** 3, in_use: true, containers: ['pg-data-svc'] },
  { name: 'metrics', size_bytes: 512 * 1024 ** 2, in_use: false, containers: [] },
])
check('a report adds what is new', second.added, 1)
check('a new disk appears with no reload',
  await waitFor(`document.getElementById('volume-list')?.textContent ?? ''`, t => t.includes('metrics')),
  t => t.includes('metrics'))

await REPORT([{ name: 'pg-data', size_bytes: 6 * 1024 ** 3, in_use: true, containers: ['pg-data-svc'] }])
// Reloaded, not watched. The push arrives and the screen starts its reload, and
// that reload does not settle. There is deliberately no `goto` here: this reads
// whatever the PUSH-DRIVEN reload produced, so the live path is asserted rather
// than stepped around. It used to navigate first, which made the check pass
// whether or not the reload ever settled — and that is what let `FJS-139` sit
// open with the only reproduction of it masked by the test that found it.
// Read the whole page, not `#volume-list`: an empty list renders an EmptyState
// and no list at all, so scoping the read to the list cannot tell "the row went"
// from "everything went".
// The poll waits for the whole claim: `pg-data` is on the page before the
// push lands, so waiting for it alone read the page before the reload.
check('…and one the machine no longer has is forgotten',
  await waitFor(`document.body.textContent`, t => !t.includes('metrics') && t.includes('pg-data')),
  t => !t.includes('metrics') && t.includes('pg-data'))

// Only pg-data is left and it is mounted, so filtering to unused must empty the
// screen. Asserted on the EMPTY STATE rather than on the absence of a name: a
// screen still saying "Loading…" also lacks the name, and would pass a check
// written the other way round while proving nothing.
await evaluate(`[...document.querySelectorAll('#volume-filters button')]
  .find(b => b.textContent.trim() === 'Unused').click()`)
check('the unused filter is the service\'s answer, not the browser\'s',
  await waitFor(`document.body.textContent`, t => t.includes('No volumes')),
  t => t.includes('No volumes') && !t.includes('/var/lib/docker/volumes/pg-data'))

// ── 13c-ter. How full the disk is ────────────────────────────────────
// Every other number on /cleanup/ comes from `docker system df` and is about
// DOCKER. This one is the disk, off the heartbeat's `statfs('/')` — a different
// wire on a different clock — and it is the denominator the rest of the screen
// needs: bytes a sweep would free mean nothing without it.
//
// The pair is one machine in two states, and only a browser can ask it. Absent
// and zero are the same value to every reader that coerces, and they render as
// opposite claims: a sentence saying the machine has not reported, against a
// green bar saying the disk is empty. gateway-01 has been checking in with
// `{ cpu, memory }` all run, so the absent half is its real state here.

await goto('/cleanup/')
check('cleanup renders', await heading(), 'Disk cleanup')
check('a machine that has not reported its disk says so, rather than drawing an empty one',
  await waitFor(`document.getElementById('fullness-${serverId}')?.textContent ?? ''`,
    t => t.includes('has not reported')),
  t => t.includes('has not reported how full it is') && !t.includes('%'))

// The same machine, one check-in later. A machine reporting its disk for the
// first time on a later heartbeat is the ordinary case, not a contrivance: the
// reading is per-check-in and an outpost that could not take it sends no key.
await apiCall(`/servers/${serverId}`, {
  method: 'POST', workspace: secondWs.id, outpost: true,
  body: { outpost_version: '0.4.1', health: { cpu: 12, memory: 41, disk: 63 } },
  header: { 'x-service-method': 'heartbeat' },
})
await goto('/cleanup/')
check('…and once it has, the bar is drawn at what the machine measured',
  await waitFor(`document.getElementById('fullness-${serverId}')?.textContent ?? ''`,
    t => t.includes('63')),
  t => t.includes('Disk in use') && t.includes('63%'))

// ── 13c-quater. Dashboards — a vocabulary, not a stored query ────────
// The phase's whole question was whether a tile's data source is declared or
// free-form. It is declared, so what is worth checking is the two halves of
// that: the picker cannot offer a kind the service would refuse, and a tile
// cannot be made to carry a query even by a caller that does not use the UI.
//
// The browser is in Skunkworks here — the workspace the volumes checks left it
// in — which is the one with `gateway-01` in it, so the subject checks below
// have a real server to point at.

await goto('/dashboards/')
check('dashboards render', await heading(), 'Dashboards')

await click('New dashboard')
await sleep(800)
await fill({ name: 'Ops overview', description: 'morning check' })
await submit()
check('creating a board opens it',
  await waitFor(`location.pathname`, p => p.startsWith('/dashboards/') && p !== '/dashboards/'),
  p => /^\/dashboards\/[0-9a-f-]+\/$/.test(p))
const boardPath = await path()
check('and the board is named on its own screen', await heading(), t => t.includes('Ops overview'))

await click('Add tile')
await sleep(800)
// Nine, and from the SERVICE: the picker is built from the `kinds` action, so a
// kind that exists in the schema and not in the service — or the other way
// round — cannot be offered. A hardcoded list in the bundle would pass this
// check while being exactly the drift it is here to catch.
check('the picker is the service\'s own vocabulary',
  await evaluate(`document.querySelectorAll('#tile-kinds button').length`), 9)

const pick = label => evaluate(`
  [...document.querySelectorAll('#tile-kinds > *')]
    .find(c => c.textContent.includes(${JSON.stringify(label)})).querySelector('button').click()`)

await pick('Server fleet')
await sleep(500)
await click('Add to dashboard')
check('a tile is added and renders its own data',
  await waitFor(`document.getElementById('tile-grid')?.textContent ?? ''`, t => t.includes('Server fleet')),
  t => t.includes('Server fleet') && t.includes('gateway-01'))

// A kind with a required subject, added with none. The refusal is the
// service's, in words — the screen does not pre-empt it, because which kinds
// need a subject is not a fact the browser owns.
await click('Add tile')
await sleep(600)
await pick('Server health')
await sleep(500)
await click('Add to dashboard')
check('a tile that needs a subject says so rather than being placed',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('needs a server')),
  t => t.includes('needs a server'))

await pickerReady('#tile-subject')
await evaluate(`
  (() => {
    const sel = document.getElementById('tile-subject')
    sel.value = [...sel.options].find(o => o.value)?.value
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
await sleep(400)
await click('Add to dashboard')
check('…and placed once it has one, with the subject named on the card',
  await waitFor(`document.getElementById('tile-grid')?.textContent ?? ''`, t => t.includes('Server health')),
  t => t.includes('Server health') && t.includes('gateway-01'))

// The bars are the readings the ANSWER declares, filtered by what this machine
// actually reported — the card holds no list of its own, which is how two of
// its three bars drew nothing for a year (`FJS-1027`). gateway-01's heartbeats
// carry cpu and memory and have never carried disk, so the pair is: two bars
// drawn, and the third ABSENT rather than a zero. A card inventing a flat disk
// bar at 0% is the failure this separates — *never reported* and *empty* are
// different facts and only the first is worth telling somebody.
const healthCard = `(() => {
  const card = [...document.querySelectorAll('#tile-grid article.card')]
    .find(c => c.querySelector('h2')?.textContent.trim() === 'Server health')
  return card?.textContent ?? ''
})()`
check('the card draws the readings this machine reported',
  await waitFor(healthCard, t => t.includes('CPU')),
  t => t.includes('CPU') && t.includes('Memory'))
check('…and nothing at all for the one it never has',
  await evaluate(healthCard),
  t => !t.includes('Disk'))
// The card no longer says it cannot draw a trend, because it can: the heartbeat
// records `server.cpuPercent{serverId}` and the card reads it back (`FJS-956`).
// What is asserted is that the FRAME still works for the one kind that
// legitimately cannot — `serviceHealth` needs latency history and nothing
// records a ping — because a `needs` sentence nobody prints any more is a
// mechanism that has quietly stopped, and the card that needs it looks fine.
await click('Add tile')
await sleep(600)
await pick('Service health')
await sleep(500)
// The sentence is printed TWICE from one vocabulary field — on the chooser
// before the card is placed, and on the card afterwards — so both are asserted.
// A frame that stopped reading `needs` would leave the chooser's copy passing.
check('the chooser says what the card will not be able to draw',
  await evaluate(`document.body.textContent`), t => t.includes('latency history'))
// This kind carries a config field, and Add is refused without it — so the
// selection is part of placing it, not a nicety.
await pickerReady('#tile-service')
await evaluate(`
  (() => {
    const sel = document.getElementById('tile-service')
    sel.value = [...sel.options].find(o => o.value)?.value
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
await sleep(400)
await click('Add to dashboard')
check('…and the placed card says it too, rather than drawing a plausible line',
  await waitFor(`document.getElementById('tile-grid')?.textContent ?? ''`,
                t => t.includes('Not shown')),
  t => t.includes('Not shown') && t.includes('latency history'))
// …and the two that were answered do NOT, which is the pair: a frame that
// printed the sentence unconditionally would satisfy the row above on its own.
check('…and the server-health card, which can now, does not',
  await evaluate(`document.getElementById('tile-grid')?.textContent ?? ''`),
  t => !t.includes('metric store'))

// A counter counts. The mock's version is a number typed in when the tile is
// added, which is a dashboard displaying whatever it was told.
await click('Add tile')
await sleep(600)
await pick('Counter')
await sleep(500)
await click('Add to dashboard')
const fleetSize = (await apiCall('/servers', { workspace: secondWs.id })).total
check('a counter reads a real total, not a value typed into the tile',
  await waitFor(`document.getElementById('tile-grid')?.textContent ?? ''`, t => t.includes('Servers')),
  t => t.includes(String(fleetSize)))

// The picker cannot express a query — so this is asked of the API directly,
// the way a caller who skipped the UI would. Both halves matter: an unknown
// kind, and a config key nothing reads. A tile accepting either is a stored
// read that no policy graded.
const boardId = boardPath.split('/').filter(Boolean)[1]
const refuse = (body) => fetch(`http://localhost:${API_PORT}/dashboards/${boardId}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json',
             authorization: `Bearer ${token}`, 'x-workspace-id': secondWs.id,
             'x-service-method': 'addTile' },
  body: JSON.stringify(body),
}).then(async r => ({ status: r.status, body: await r.text() }))

const badKind = await refuse({ kind: 'sql_query' })
check('a kind outside the vocabulary is refused, and named', badKind.status, 400)
check('…with the vocabulary in the message', badKind.body, t => t.includes('serverFleet'))

const badConfig = await refuse({ kind: 'statCounter', config: { source: 'servers', where: '1=1' } })
check('a tile cannot be given a query to run', badConfig.status, 400)
check('…and the key it refused is named', badConfig.body, t => t.includes('where'))

// Layout is the board's, and reordering rewrites every position rather than
// swapping two — so the check is that the first card CHANGED, which a partial
// write would leave alone.
await goto(boardPath)
await click('Edit layout')
await sleep(500)
const firstBefore = await evaluate(`document.querySelector('#tile-grid h2')?.textContent.trim() ?? ''`)
await evaluate(`[...document.querySelectorAll('#tile-grid button')]
  .find(b => (b.getAttribute('aria-label') ?? '').startsWith('Move') && b.textContent.trim() === '→').click()`)
check('reordering moves the card',
  await waitFor(`document.querySelector('#tile-grid h2')?.textContent.trim() ?? ''`, t => t && t !== firstBefore),
  t => t !== firstBefore)

// ── 13d. Activity — the trail as a narrative ─────────────────────────
// The point of this check is not the table. It is that the trail now records
// ACTIONS: before 2026-08-06 the audit hook ran on create/patch/remove only,
// so draining a server — the operator verb — was recorded nowhere.
//
// The feed shows the newest 100 audit rows, and by here the drive has written
// more than that since §11's drain, so the drain this section reads is made
// here. Leaning on §11's passed only while its undrain was row 99 or newer,
// and how many rows the jobs write in between moves with the machine's speed.
check('a server drains and undrains again for the feed to read',
  await evaluate(`
    (async () => {
      const m = await import('/src/resources/Server.mesa')
      const drained = await m.servers.service.invoke('drain', ${JSON.stringify(serverId)})
      const back    = await m.servers.service.invoke('undrain', ${JSON.stringify(serverId)})
      return drained.status + '→' + back.status
    })()
  `), 'draining→online')
await goto('/activity/')
check('the activity feed renders', await heading(), 'Activity')
check('the trail records custom actions, not only CRUD',
  await waitFor(`document.getElementById('activity-rows')?.textContent ?? ''`, t => t.includes('drain')),
  t => t.includes('drain'))
check('…and an actor id is resolved to a person',
  await evaluate(`document.getElementById('activity-rows')?.textContent ?? ''`),
  t => t.includes('sam@example.com') || t.includes('Sam'))

// What changed, not only that something did. `AuditEvent.diff` was declared and
// nothing wrote it, so the trail could say a server was drained and not what
// state it was in (FJS-154).
await evaluate(`
  (() => {
    const row = [...document.querySelectorAll('#activity-rows tr')]
      .find(tr => tr.textContent.includes('drain') && tr.querySelector('details'))
    if (!row) throw new Error('no drain row carries a diff')
    row.querySelector('details').open = true
  })()
`)
await sleep(300)
check('…and the trail says WHAT changed, not only that something did',
  await evaluate(`[...document.querySelectorAll('#activity-rows details')].map(d => d.textContent).join('|')`),
  t => t.includes('status') && t.includes('online') && t.includes('draining'))

// Two sources, one feed. `AuditEvent` is what people did; `ServerEvent` is what
// the machines did — and until `servers.feed` landed the second was readable
// per-server only, so a fleet view meant one request per server merged in the
// browser (`FJS-104`). The drain above wrote both: an audit row for the person
// and a server event for the transition.
check('the fleet\'s own events are in the feed, not only the human trail',
  await waitFor(`document.getElementById('activity-rows')?.textContent ?? ''`, t => t.includes('outpost')),
  t => t.includes('outpost'))

const kindCount = await evaluate(`document.querySelectorAll('#activity-kinds button').length`)
check('the kind filter is built from what happened, not declared', kindCount, n => n > 1)
await evaluate(`[...document.querySelectorAll('#activity-kinds button')].find(b => b.textContent.trim() === 'servers').click()`)
await sleep(600)
check('filtering to one kind drops the others',
  await evaluate(`document.getElementById('activity-rows')?.textContent ?? ''`),
  t => t.includes('servers') && !t.includes('projects'))

// A push carries the row WITHOUT the includes `deployments.find` answers, so a
// list holding pushed rows loses the app's name at the first announcement.
// The producer of a `patched` push is the release job: a user's patch cannot
// move a row (`status` and the timings are the engine's, the rest is not
// shown), so the drive starts a release with the list already open and reads
// the row move to `success` with no navigation -- asked as a pair: the row
// MOVES (the push was applied) while the app cell keeps the name (it was
// applied by re-reading, not by adopting the pushed row). A list that ignored
// pushes passes the second row alone; one that adopted them passes the first.
// It runs after the activity feed is read: a release writes enough audit rows to
// push the drain out of that feed's 100-row window.
const releasedAppId = await evaluate(`
  (async () => {
    const m = await import('/src/resources/Deployment.mesa')
    return (await m.deployments.service.get(${JSON.stringify(deployPath.split('/')[2])})).appId
  })()
`)
await goto('/deployments/')
const startedId = await evaluate(`
  (async () => {
    const m = await import('/src/resources/Deployment.mesa')
    return (await m.deployments.service.create({ appId: ${JSON.stringify(releasedAppId)} })).id
  })()
`)
const startedCell = (col) =>
  `[...document.querySelectorAll('#deployment-rows tbody tr')].find(tr => tr.querySelector('a[href*="${startedId}"]'))?.querySelector('td[data-col="${col}"]')?.textContent.trim() ?? ''`
check('…a release started elsewhere reaches the open list',
  await waitFor(startedCell('status'), t => t.length > 0, 10_000), t => t.length > 0)
check('a pushed patch moves the list without a navigation',
  await waitFor(startedCell('status'), t => t === 'success' || t === 'failed', 40_000), 'success')
check('…and the app cell still names the app after the push',
  await evaluate(startedCell('appId')), t => t.length > 0 && !/^[0-9a-f-]{36}$/.test(t))

// Delete the project, which cascades in the schema.
await goto(projectPath)
await click('Delete')
await sleep(2500)
check('deleting returns to the list', await path(), '/projects/')
check('and the project is gone',
  await evaluate(`document.getElementById('project-rows')?.textContent ?? ''`),
  t => !t.includes('Checkout rewrite'))

// ── 13e. Recipes and reclaim — the two ways to act on a machine ──────
// One screen runs arbitrary code and one names declared targets, and the pair
// is the phase. What is worth checking is therefore not "does a row appear" but
// the two things a database read cannot see: that a MACHINE was actually asked,
// and with what.
//
// The browser is in Skunkworks — the workspace the volumes checks left it in —
// where `gateway-01` has a registered outpost and the sink above is answering as
// it. That is what makes both screens reachable without inventing a second one.

await goto('/recipes/')
check('recipes render', await heading(), 'Recipes')

// The refusal comes from the SCHEMA, in the browser, before a request is made:
// `script` is required on Recipe, and createResource validates by default.
await click('New recipe')
await sleep(600)
await fill({ name: 'Nameless', description: 'no script at all' })
await submit()
await sleep(800)
// Refused by the SCHEMA, in the browser, before a request is made. The message
// is the length rule rather than "required" because `make()` seeds every field
// — an empty string is present, so `script @length(1, 20000)` is what catches
// it, and that is the sentence a person sees.
// The kit renders a field's message as `.field-hint.danger` with role=alert —
// there is no `.field-error` class, which is worth knowing before writing a
// selector against a form anywhere in this app.
check('a recipe with no script is refused before the request is made',
  await evaluate(`[...document.querySelectorAll('[role=alert]')].map(e => e.textContent.trim()).join(' | ')`),
  t => t.includes('Script'))

await fill({ script: '#!/bin/bash\ndf -h /\n' })
await submit()
check('a recipe is saved and listed',
  await waitFor(`document.getElementById('recipe-list')?.textContent ?? ''`, t => t.includes('Nameless')),
  t => t.includes('Nameless'))

// A machine with no outpost is refused AT THE CLICK, naming the machine — not
// queued and failed a minute later where nobody is looking.
const outpostless = await apiCall('/servers', {
  method: 'POST', workspace: secondWs.id, body: { name: 'no-outpost-01' },
})
await goto('/recipes/')
await evaluate(`(() => {
  const sel = document.getElementById('run-target')
  sel.value = ${JSON.stringify(outpostless.id)}
  sel.dispatchEvent(new Event('input',  { bubbles: true }))
  sel.dispatchEvent(new Event('change', { bubbles: true }))
})()`)
await click('Run Nameless')
check('running on a machine with no outpost is refused, naming it',
  await waitFor(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.includes('outpost')),
  t => t.includes('no-outpost-01') && t.includes('No outpost is registered'))

// Now the machine that has one. The queue carries it, the job sends it, and
// the run row fills in from a channel push with nothing polling.
await goto('/recipes/')
await evaluate(`(() => {
  const sel = document.getElementById('run-target')
  sel.value = ${JSON.stringify(serverId)}
  sel.dispatchEvent(new Event('input',  { bubbles: true }))
  sel.dispatchEvent(new Event('change', { bubbles: true }))
})()`)
await click('Run Nameless')
check('a run finishes and the exit code is on screen',
  await waitFor(`document.getElementById('recipe-runs')?.textContent ?? ''`, t => t.includes('success')),
  t => t.includes('success') && t.includes('gateway-01'))
// The check that makes the one above mean anything: a run row saying success
// proves the job wrote a row, not that any machine was asked.
check('…because the script really reached the outpost',
  outpostSaw.ran.join('|'), t => t.includes('df -h /'))
check('…and its output is the machine\'s, not the recipe\'s text',
  await evaluate(`document.getElementById('recipe-detail')?.textContent ?? ''`),
  t => t.includes('/dev/vda1'))

// The one property that survives editing: a run keeps the script it ran, so
// output and script cannot silently stop matching. Asked of the API because the
// screen shows the recipe's current text — which is the point.
const recipeId = await evaluate(`(async () => {
  const res = await fetch('/recipes', { headers: {
    accept: 'application/json',
    authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
    'x-workspace-id': ${JSON.stringify(secondWs.id)},
  }})
  const j = await res.json()
  return j.data.find(r => r.name === 'Nameless').id
})()`)
await apiCall(`/recipes/${recipeId}`, {
  method: 'PATCH', workspace: secondWs.id, body: { script: '#!/bin/bash\nrm -rf /tmp/nothing\n' },
})
// A single read unwraps its envelope and a list keeps one, so this is the row
// itself — `.data` here is the LIST shape and would be undefined.
const kept = await apiCall(`/recipes/${recipeId}`, { workspace: secondWs.id })
check('editing a recipe does not rewrite what already ran',
  kept.runs[0].script, t => t.includes('df -h /'))

// ── The declared half ────────────────────────────────────────────────
await goto('/cleanup/')
check('disk cleanup renders', await heading(), 'Disk cleanup')
// From the service, not the bundle: the checkboxes are the `targets` action's
// answer, so this screen cannot offer something the API would refuse.
check('the targets are the service\'s own vocabulary',
  await evaluate(`document.querySelectorAll('#cleanup-targets input[type=checkbox]').length`), 5)
check('…and the one that destroys data is off by default',
  await evaluate(`[...document.querySelectorAll('#cleanup-targets label')]
    .find(l => l.textContent.includes('Unused volumes'))?.querySelector('input').checked`), false)
check('a machine that has never reported says so, rather than showing zeroes',
  await evaluate(`document.getElementById('cleanup-list')?.textContent ?? ''`),
  t => t.includes('never reported'))

// The outpost's endpoint — no session, like the volume report and the
// heartbeat, and signed for the same reason all three are (FJS-349).
const DISK = {
  server_id: serverId,
  images:      { total: 58, unused: 9, dangling: 22, size_bytes: 18 * 1024 ** 3, reclaimable_bytes: 9 * 1024 ** 3 },
  containers:  { running: 1, stopped: 2, reclaimable_bytes: 40 * 1024 ** 2 },
  build_cache: { size_bytes: 8 * 1024 ** 3, reclaimable_bytes: 8 * 1024 ** 3 },
}
await apiCall('/maintenanceRuns', {
  method: 'POST', outpost: true, header: { 'x-service-method': 'report' }, body: DISK,
})
check('an outpost with no session can report a disk', true, true)

// …and the same call without a signature cannot. This is the whole of FJS-349:
// the three machine endpoints are exempted from sessionScope because a machine
// holds no session, and until 2026-08-19 that exemption WAS the authentication
// — an unsigned POST wrote the fleet's disk picture, and the same door on
// `servers.heartbeat` pointed every outbound command at an address the caller
// named.
const unsigned = await fetch(`http://localhost:${API_PORT}/maintenanceRuns`, {
  method:  'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json',
             'x-service-method': 'report' },
  body:    JSON.stringify(DISK),
})
check('…and an unsigned one is refused', unsigned.status, 401)

await goto('/cleanup/')
check('the figures on screen are the ones Docker measured',
  await waitFor(`document.getElementById('cleanup-list')?.textContent ?? ''`, t => t.includes('58 images')),
  t => t.includes('22 dangling') && t.includes('2 stopped'))

// Both image targets draw on ONE reclaimable figure, and Docker reports no
// split. Ticking the second must not double the estimate — the mock added
// invented per-category numbers and would have promised twice what a sweep
// could deliver.
const estimateBefore = await evaluate(`document.getElementById('cleanup-list')?.textContent ?? ''`)
await evaluate(`[...document.querySelectorAll('#cleanup-targets input[type=checkbox]')][0].click()`)
await sleep(400)
check('two image targets do not add up to twice the images',
  await evaluate(`document.getElementById('cleanup-list')?.textContent ?? ''`),
  t => t.match(/(\d+\.\d) GB by these targets/)?.[1] === estimateBefore.match(/(\d+\.\d) GB by these targets/)?.[1])

await click('Clean gateway-01')
check('a sweep records what the machine says it freed',
  await waitFor(`document.getElementById('cleanup-history')?.textContent ?? ''`, t => t.includes('3.0 GB')),
  t => t.includes('3.0 GB') && t.includes('success'))
check('…having asked the outpost for exactly the targets that were ticked',
  outpostSaw.swept.join('|'), t => t.includes('unused_images') && !t.includes('unused_volumes'))
// The outpost answers a fresh picture with what it freed, written through the
// same path the report endpoint uses — so the screen is not left showing what
// was there before the sweep.
check('…and the picture is the one the outpost left behind',
  await waitFor(`document.getElementById('cleanup-summary')?.textContent ?? ''`, t => t.includes('0 B')),
  t => t.includes('0 B reclaimable'))

// Two refusals the UI never offers, asked of the API directly.
const unknownTarget = await fetch(`http://localhost:${API_PORT}/maintenanceRuns`, {
  method: 'POST',
  headers: { accept: 'application/json', authorization: `Bearer ${token}`,
             'content-type': 'application/json', 'x-workspace-id': secondWs.id,
             'x-service-method': 'run' },
  body: JSON.stringify({ serverId, targets: ['everything'] }),
})
check('a target outside the vocabulary is refused by name', unknownTarget.status, 400)
check('…and the refusal says what it does know',
  await unknownTarget.text(), t => t.includes('everything') && t.includes('dangling_images'))

const inventedRun = await fetch(`http://localhost:${API_PORT}/maintenanceRuns`, {
  method: 'POST',
  headers: { accept: 'application/json', authorization: `Bearer ${token}`,
             'content-type': 'application/json', 'x-workspace-id': secondWs.id },
  body: JSON.stringify({ serverId, status: 'success', freedBytes: 999 }),
})
check('a sweep that never happened cannot be recorded from the wire', inventedRun.status, 405)

// ── 13f. The platform hub — the one tier that is not a workspace ──────
//
// Everything else in this file is scoped to a workspace by a header. These
// four screens are not: they read across every tenant behind `isSystemAdmin`,
// a column on User, and the whole point of the section is that the flag is
// enforced on the SERVER — the topbar link and the router redirect are
// affordances that could both be deleted without changing who can read what.
//
// The section leaves the world as it found it: both suspensions are undone
// before the a11y pass, which drives every screen as this same user.

await goto('/hub/')
check('the hub opens', await heading(), 'Platform hub')
// By href: the hub is a `direct` group, a sidebar link labeled with the
// group's name and drawn outside every `.navlist`.
check('the shell offers it to a system administrator',
  await evaluate(`!!document.querySelector('.sidebar a.navlink[href="/hub/"]')`), true)

// Read at request time from the things that own them — SQLite for its own
// version, Caravan for the queues. Nothing here is stored, so there is nothing
// that can be stale.
check('the runtime is measured, not declared',
  await evaluate(`document.getElementById('hub-runtime')?.textContent ?? ''`),
  t => /\d+\.\d+/.test(t) && t.includes('basecamp.db'))
check('every configured queue is listed, including the one added last',
  await evaluate(`document.getElementById('hub-queues')?.textContent ?? ''`),
  t => t.includes('fleet') && t.includes('deployments'))
// The subscriber count is real now — IEventBus.stats() (FJS-143). It was the
// second thing this card could not measure. CPU is read now (`FJS-D1824`); the
// memory table is the one that remains without an enrolled Outpost, and the
// screen still says so rather than printing a plausible number. Read off the
// element: `body.textContent` carries the shell's <style> text too.
check('the event-bus subscriber count is measured',
  await evaluate(`document.getElementById('hub-stats')?.textContent ?? ''`),
  t => /\d+ event subscribers/.test(t))
check('…and the figure that cannot be measured still says so',
  await evaluate(`document.getElementById('hub-memory-owed')?.textContent ?? ''`),
  t => /memory table needs (the )?Outpost/.test(t))

// ── Workspaces: a cross-tenant read the workspaces service refuses to do ──
await goto('/hub/workspaces/')
check('every tenant is listed, not the caller\'s memberships',
  await evaluate(`document.getElementById('hub-workspace-rows')?.textContent ?? ''`),
  t => t.includes('Acme') && t.includes('Skunkworks'))
check('…with the counts nothing else joins up',
  await evaluate(`document.getElementById('hub-ws-stats')?.textContent ?? ''`),
  t => t.includes('2 workspaces') && t.includes('2 active'))

// Suspension is the action worth proving, and proving it means proving it bites
// somewhere else: a status column nothing reads is a button that reports
// success and revokes nothing.
await click('Suspend Skunkworks')
check('suspending a workspace is visible where it was done',
  await waitFor(`document.getElementById('hub-ws-stats')?.textContent ?? ''`, t => t.includes('1 suspended')),
  t => t.includes('1 suspended'))

let suspendedRead = null
try {
  await apiCall('/projects', { workspace: secondWs.id })
  suspendedRead = 'answered'
} catch (e) { suspendedRead = String(e.message) }
check('…and a suspended workspace is refused by every scoped service',
  suspendedRead, t => t.includes('403') && t.includes('suspended'))
check('…while the hub itself stays reachable',
  (await apiCall('/hub', { method: 'POST', header: { 'x-service-method': 'overview' } })).runtime.pid,
  n => Number.isInteger(n))

await click('Reinstate Skunkworks')
check('reinstating gives it back',
  await waitFor(`(async () => {
    const r = await fetch('/projects', { headers: { accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': ${JSON.stringify(secondWs.id)} } })
    return r.status
  })()`, s => s === 200), 200)

// ── Users and bots ───────────────────────────────────────────────────
await goto('/hub/users/')
check('the actor list is there',
  await evaluate(`document.getElementById('hub-user-rows')?.textContent ?? ''`),
  t => t.includes(ACCOUNT.email))
// /setup is the only place a system administrator is CREATED rather than
// granted — without it the tier would exist and nobody could ever reach it.
check('the bootstrap user is the first system administrator',
  await evaluate(`document.getElementById('hub-user-rows')?.textContent ?? ''`),
  t => t.includes('sysadmin'))
check('…and is not offered a way to lock themselves out',
  await evaluate(`document.getElementById('hub-user-rows')?.textContent ?? ''`),
  t => t.includes('you'))

await evaluate(`document.getElementById('new-bot').click()`)
await sleep(400)
await fill({ 'bot-name': 'CI deploy' })
// The workspace is CHOSEN, not left at the form's default — the picker is
// ordered newest-first, so the default is Skunkworks, and a bot in the wrong
// tenant fails later as "not a member of this workspace" rather than here.
await pickerReady('#bot-ws')
await evaluate(`(() => {
  const sel = document.getElementById('bot-ws')
  const opt = [...sel.options].find(o => o.textContent.trim() === 'Acme')
  if (!opt) throw new Error('no Acme in the bot workspace picker')
  sel.value = opt.value
  sel.dispatchEvent(new Event('change', { bubbles: true }))
})()`)
await evaluate(`document.getElementById('create-bot').click()`)
check('a bot account can be created',
  await waitFor(`document.getElementById('hub-user-rows')?.textContent ?? ''`, t => t.includes('CI deploy')),
  t => t.includes('CI deploy'))
// RFC 2606 reserves .invalid, so the address resolves nowhere — `User.email`
// is required and unique, and a plausible one would eventually be mailed.
check('…at an address that can never receive mail',
  await evaluate(`document.getElementById('hub-user-rows')?.textContent ?? ''`),
  t => t.includes('ci-deploy@bots.invalid'))

// The gap this closes, recorded in api-keys.service.ts since Phase 6: a key
// belonged to whoever pressed the button, so CI's key was a person's key.
const botId = (await apiCall('/hub', { method: 'POST', header: { 'x-service-method': 'users' } }))
  .data.find(u => u.kind === 'bot').id
const botKey = await apiCall('/apiKeys', {
  method: 'POST', workspace: firstWs.id,
  body: { name: 'ci-pipeline', userId: botId, scopes: ['servers:read'] },
})
check('a key can now belong to a bot rather than to a person', botKey.userId, botId)

let humanKey = null
try {
  await apiCall('/apiKeys', {
    method: 'POST', workspace: firstWs.id,
    body: { name: 'not-mine', userId: botId + 'x', scopes: ['servers:read'] },
  })
  humanKey = 'accepted'
} catch (e) { humanKey = String(e.message) }
check('…and only to a bot — naming anyone else is refused',
  humanKey, t => t.includes('400') && t.includes('bot account'))

// A bot with the run of every tenant is a credential, not a revocable human.
let botAdmin = null
try {
  await apiCall('/hub', {
    method: 'POST', header: { 'x-service-method': 'setSystemAdmin' },
    body: { userId: botId, isSystemAdmin: true },
  })
  botAdmin = 'accepted'
} catch (e) { botAdmin = String(e.message) }
check('a bot cannot be made a system administrator', botAdmin, t => t.includes('403'))

// ── Suspension of a person, at the door they come in through ─────────
// Done at the API rather than through the screen because it needs a SECOND
// human, and the browser is signed in as the first — swapping sessions costs
// two logins against auth's 10-per-15-minutes limit, which every later check
// then pays for.
//
// account-mail.ts mails a verification, so register answers 202 and makes no
// account until the link in the mail is followed (`FJS-D1310`). The link is
// read from the sink, which is where the mail actually went. An invited address
// is made only by its invitation (`FJS-3870`): a register for it would carry
// the registrant's password into the account the invitee's click made, so the
// click is refused and Pat comes in through the invitation link.
// A workspace of its own: the checks below need Pat a stranger to the other two.
const patWs     = await apiCall('/workspaces', { method: 'POST', workspace: firstWs.id, body: { name: 'Pat lobby', slug: 'pat-lobby' } })
const patInvite = await apiCall('/invitations', { method: 'POST', workspace: patWs.id, body: { email: 'pat@example.com', role: 'viewer' } })
const patMailFrom = mailbox.length
const patAsked = await fetch(`http://localhost:${API_PORT}/auth/register`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ email: 'pat@example.com', name: 'Pat', password: 'hunter2hunter2' }),
})
check('registering answers 202 and no session', patAsked.status, 202)
let patMail = null
for (let waited = 0; waited < 5000 && !patMail; waited += 100) {
  patMail = mailbox.slice(patMailFrom).find(m => [].concat(m.to).includes('pat@example.com'))
  if (!patMail) await sleep(100)
}
const patLink = /#token=([^\s"&<]+)/.exec(`${patMail?.text ?? ''} ${patMail?.html ?? ''}`)?.[1]
check('…and mails the address a verification link', patLink, t => typeof t === 'string' && t.length > 0)
const patClicked = await fetch(`http://localhost:${API_PORT}/auth/email/verify`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ token: decodeURIComponent(patLink ?? '') }),
})
check('…and following it for an invited address makes no account', patClicked.ok, false)
const pat = await fetch(`http://localhost:${API_PORT}/invitations`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json', 'x-service-method': 'accept' },
  // The token is a protected column the wire drops; the link carries it.
  body: JSON.stringify({ token: /\/invite\/([^/]+)\//.exec(patInvite?.acceptUrl ?? '')?.[1], name: 'Pat', password: 'hunter2hunter2' }),
}).then(r => r.json())
check('the invitation link makes the account and signs it in', pat?.user?.email, 'pat@example.com')

const patLogin = () => fetch(`http://localhost:${API_PORT}/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json' },
  body: JSON.stringify({ email: 'pat@example.com', password: 'hunter2hunter2' }),
})
check('a second human can sign in', (await patLogin()).status, 200)

// `User.status` was a free String nothing read until this phase — @frontierjs/auth
// never looks at it, so "suspended" was a word with no enforcement anywhere.
await apiCall('/hub', {
  method: 'POST', header: { 'x-service-method': 'setUserStatus' },
  body: { userId: pat.user.id, status: 'suspended' },
})
const refused = await patLogin()
check('a suspended account cannot sign in', refused.status, 403)
check('…and is told why, rather than reading as a wrong password',
  await refused.text(), t => t.includes('suspended'))

// The token issued BEFORE the suspension is the other half: deleting the
// Session rows does not cover an API key, which is a Credential.
const stale = await fetch(`http://localhost:${API_PORT}/workspaces`, {
  headers: { accept: 'application/json', authorization: `Bearer ${pat.token}` },
})
check('…and a token issued before it stops working too', stale.status, s => s === 401 || s === 403)

await apiCall('/hub', {
  method: 'POST', header: { 'x-service-method': 'setUserStatus' },
  body: { userId: pat.user.id, status: 'active' },
})
check('restoring lets them back in', (await patLogin()).status, 200)

// The tier is enforced on the server. Everything above ran as a sysadmin; this
// is the same API asked by somebody who is not one.
const patToken = await patLogin().then(r => r.json()).then(r => r.token)
const patHub = await fetch(`http://localhost:${API_PORT}/hub`, {
  method:  'POST',
  headers: { accept: 'application/json', authorization: `Bearer ${patToken}`,
             'x-service-method': 'overview' },
})
// 403 naming the level, not 404: /hub ships in every member's bundle, so
// hiding it hid nothing (FJS-1342). A 404 here means the declared SYSADMIN
// gate was lost and something else answered.
check('the hub refuses a non-administrator', patHub.status, 403)
check('…naming the level it needs', await patHub.text(), t => t.includes('requires level 7'))

// ── The gate ladder, asked of somebody who is not a sysadmin ──────────
//
// Everything above ran as the setup user, who is `isSystemAdmin` and therefore
// SYSADMIN(7) — a level that clears every gate in the schema. So none of it
// proves a gate; it proves the app still works with gates on. This section is
// the other half, and it is the only place the ladder is exercised at all.
//
// Pat is a real second human with no standing anywhere. What each refusal
// below is coming FROM matters:
//
//   POST /servers   @@gate(2.4.4.5) refuses a viewer; the body must be one the
//                   model declares, or validation answers 400 before the gate
//   GET  /secrets   ONLY @@gate(5) refuses — the secrets service has no role
//                   hook on find, so before this landed a viewer could list
//                   every secret in the workspace
//
// The second is why this is worth the requests: it fails if `memberRole` never
// reaches the principal, which is the one thing no unit test can see.

const asPat = (path, opts = {}) => fetch(`http://localhost:${API_PORT}${path}`, {
  method:  opts.method ?? 'GET',
  headers: {
    accept: 'application/json', authorization: `Bearer ${patToken}`,
    'x-workspace-id': opts.workspace ?? firstWs.id,
    ...(opts.body ? { 'content-type': 'application/json' } : {}),
  },
  body: opts.body ? JSON.stringify(opts.body) : undefined,
})

check('a non-member is refused the workspace outright', (await asPat('/servers')).status, 403)

await apiCall(`/workspaces/${firstWs.id}`, {
  method: 'POST', header: { 'x-service-method': 'addMember' },
  body:   { userId: pat.user.id, role: 'viewer' },
})

check('a viewer reads the fleet',          (await asPat('/servers')).status, 200)
check('…and creates nothing',              (await asPat('/servers', { method: 'POST', body: { name: 'nope', slug: 'nope' } })).status, 403)

const viewerSecrets = await asPat('/secrets')
check('…and cannot list secrets', viewerSecrets.status, 403)
// Naming the operation is what makes this check about the GATE. A 403 alone
// would also be what a role hook answers ("…role in this workspace (you have:
// viewer)"), and the point of this one is that there is no role hook on
// secrets.find — the schema is the only thing refusing, and app.ts's error
// mapper says its level as a role, ending in the operation it refused.
check('…refused by a level, which is the schema talking',
  await viewerSecrets.text(), t => t.includes('role in this workspace to read'))

await apiCall(`/workspaces/${firstWs.id}`, {
  method: 'POST', header: { 'x-service-method': 'setMemberRole' },
  body:   { userId: pat.user.id, role: 'developer' },
})

check('promoting to developer opens the write',
  (await asPat('/projects', { method: 'POST', body: { name: 'Pat project', slug: 'pat-project' } })).status, 201)
check('…and secrets stay shut at the Data boundary', (await asPat('/secrets')).status, 403)

// The standing is per workspace, not per person: the same token, one header
// apart. Without applyStanding re-resolving, a developer here would be a
// developer everywhere they can name.
check('standing does not travel to another workspace',
  (await asPat('/servers', { workspace: secondWs.id })).status, 403)

// ── Flags at hub scope ───────────────────────────────────────────────
await goto('/hub/flags/')
// The flag was authored above while the switcher was on Skunkworks, and the
// workspace it belongs to is named on the row — which is the whole reason this
// screen exists. Reading it across tenants is useless if you cannot tell whose
// killswitch you are about to flip.
check('a workspace-scoped model, read across every tenant',
  await evaluate(`document.getElementById('hub-flag-groups')?.textContent ?? ''`),
  t => t.includes('new-checkout-flow') && t.includes('Skunkworks'))
// Grouped by the prefix convention in the key. A flag that follows none is in
// `ungrouped` rather than dropped — the convention is a grouping, not a filter.
check('…grouped by the convention in the key, with a home for keys that follow none',
  await evaluate(`document.getElementById('hub-flag-groups')?.textContent ?? ''`),
  t => t.includes('ungrouped'))

const flagBefore = await evaluate(`document.getElementById('hub-flag-groups')?.textContent ?? ''`)
await evaluate(`[...document.querySelectorAll('#hub-flag-groups button')][0].click()`)
check('toggling one from the hub changes the flag\'s own default',
  await waitFor(`document.getElementById('hub-flag-groups')?.textContent ?? ''`, t => t !== flagBefore),
  t => t !== flagBefore)

// ── 13b. Invitations ──────────────────────────────────────────────────
//
// The only door into this app for a human who is not the first one. Until
// `FJS-032` closed there was none: `workspaces.addMember` takes a `userId`, so
// it could only reach somebody who already had an account, and the one route
// that makes one — `/auth/register` — leaves them with no account row and no
// workspace, so every scoped request 400s afterwards.
//
// Driven end to end because the halves fail apart: the link can be right and
// the mail never sent, the mail can go and the link be dead, and the accept can
// write a membership the person cannot use. So this section asks the machine
// each time — the mail sink for what actually left the process, the browser for
// what the person sees, and the API for what the row says.
const wsBefore = await evaluate(`localStorage.getItem('basecamp_workspace')`)
const mailBefore = mailbox.length

await goto('/admin/')
// goto()'s fixed sleep loses to load: the form was absent on one read and
// #invite-email threw next (FJS-3982). A missing form is waited for.
check('an owner is offered a way to invite somebody',
  await waitFor(`!!document.getElementById('invite-send')`, v => v === true), true)

await fill({ 'invite-email': 'grace@example.test' })
await evaluate(`
  (() => {
    const sel = document.getElementById('invite-role')
    sel.value = 'developer'
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()
`)
await sleep(400)
await evaluate(`document.getElementById('invite-send').click()`)

check('the invitation is issued and the link shown once',
  await waitFor(`document.getElementById('minted-link')?.textContent.trim() ?? ''`, t => t.includes('/invite/')),
  t => t.includes('/invite/'))
const inviteLink = await evaluate(`document.getElementById('minted-link')?.textContent.trim()`)

// The half no database check can see. `mailed: true` is the app's own claim;
// this is the provider saying it received something, with the right key. Waited
// on HERE rather than in the page — the mailbox is this process's, and waitFor
// polls the browser.
async function mailsUntil(n, ms = 10_000) {
  for (let waited = 0; waited < ms && mailbox.length < n; waited += 200) await sleep(200)
  return mailbox.length
}
check('…and a mail really left the process', await mailsUntil(mailBefore + 1), n => n > mailBefore)
check('…addressed to the person invited', mailbox.at(-1)?.to?.[0], 'grace@example.test')
check('…carrying the same link the screen shows',
  String(mailbox.at(-1)?.html ?? ''), t => t.includes(inviteLink))
check('…from the address the app was configured with', mailbox.at(-1)?.from, 'basecamp@example.test')

check('the pending invitation is listed',
  await evaluate(`document.getElementById('invite-rows')?.textContent ?? ''`),
  t => t.includes('grace@example.test'))

// Resending is not "send the same link again" — it mints a new token, which is
// how an invitation forwarded to the wrong person is taken back.
await evaluate(`[...document.querySelectorAll('#invite-rows button')].find(b => b.textContent.includes('Resend')).click()`)
const resentLink = await waitFor(
  `document.getElementById('minted-link')?.textContent.trim() ?? ''`,
  t => t.includes('/invite/') && t !== inviteLink)
check('resending mints a different link', resentLink, t => t !== inviteLink)
check('…and sends a second mail', await mailsUntil(mailBefore + 2), n => n > mailBefore + 1)

const invitePath = new URL(resentLink).pathname
const deadPath   = new URL(inviteLink).pathname

// Opened by the wrong person. The guard lets the URL through — a stranger has
// to be able to reach it — and the SERVICE is what refuses, which is what this
// screen renders rather than a blank page.
// Polled, not read once. The screen asks the service what the link is after it
// mounts, so a fixed wait after navigation is a bet on a round trip — and this
// page is reached with no session at all below, where the whole SPA boot
// happens first.
const invitePage = () => waitFor(
  `document.getElementById('invite-summary') || document.getElementById('invite-error') ? document.body.textContent : ''`,
  t => t !== '')

await goto(deadPath)
await invitePage()
check('a link that has been superseded says so, rather than showing nothing',
  await evaluate(`document.getElementById('invite-error')?.textContent.trim() ?? ''`),
  t => t.includes('not valid'))

await goto(invitePath)
check('a live link opened by the wrong account names both addresses',
  await invitePage(),
  t => t.includes('grace@example.test') && t.includes(ACCOUNT.email))
check('…and offers to switch, not to accept',
  await evaluate(`!!document.getElementById('invite-switch') && !document.getElementById('invite-accept')`), true)

// Signed out entirely. This is the population the link exists for: no session,
// no account, no membership.
await evaluate(`document.getElementById('account-menu').click()`)
await sleep(400)
await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('Sign out')).click()`)
await sleep(2000)

await goto(invitePath)
check('a signed-out stranger reaches the invitation at all', await path(), invitePath)
check('…and is asked for a name and a password, because there is no account yet',
  await waitFor(`!!document.getElementById('invite-name') && !!document.getElementById('invite-password')`, v => v === true), true)
check('…being told which workspace and which role',
  await evaluate(`document.getElementById('invite-summary')?.textContent ?? ''`),
  t => t.includes('developer'))

await fill({ 'invite-name': 'Grace', 'invite-password': 'hopperhopper' })
await evaluate(`document.getElementById('invite-accept').click()`)

check('accepting lands them inside the app', await waitFor(`location.pathname`, p => p === '/'), '/')
check('…signed in as themselves', await accountMenuText(), t => t.includes('grace@example.test'))
check('…scoped to the workspace they were invited to',
  await evaluate(`localStorage.getItem('basecamp_workspace')`), wsBefore)

await goto('/admin/')
check('the members list now has them', await waitFor(
  `document.getElementById('member-rows')?.textContent ?? ''`, t => t.includes('grace@example.test')),
  t => t.includes('grace@example.test'))
// A developer may not read invitations (`@@gate(5)`), so the screen does not
// offer a form whose every use would be refused — the affordance is derived
// from the read that was already made, not from a second copy of the rule.
check('…and a developer is offered no way to invite anybody',
  await evaluate(`!!document.getElementById('invite-send')`), false)

// The link is consumed, not merely marked used: the row is gone, so a forwarded
// mail is worth nothing to whoever it reaches next.
await goto(invitePath)
await invitePage()
check('the accepted link is dead',
  await evaluate(`document.getElementById('invite-error')?.textContent.trim() ?? ''`),
  t => t.includes('not valid'))

// Back to the owner, and back to the workspace this section started in — the
// a11y sweep below drives every screen, including /hub/, as this same user.
//
// Signed out FIRST. Grace is still signed in here, and the guard sends a signed-
// in caller straight off /login/ — so navigating there without this lands on /
// and the fill below fails naming a field that is on another screen.
await goto('/')
await evaluate(`document.getElementById('account-menu').click()`)
await sleep(400)
await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('Sign out')).click()`)
await waitFor(`location.pathname`, p => p === '/login/')
await fill({ email: ACCOUNT.email, password: ACCOUNT.password })
await submit()
await waitFor(`location.pathname`, p => p === '/')
await evaluate(`
  (() => {
    const sel = document.getElementById('workspace-switch')
    if (sel && sel.value !== ${JSON.stringify(wsBefore)}) {
      sel.value = ${JSON.stringify(wsBefore)}
      sel.dispatchEvent(new Event('change', { bubbles: true }))
    }
  })()
`)
await sleep(1500)
check('the owner is back, in the workspace this section started in',
  await evaluate(`localStorage.getItem('basecamp_workspace')`), wsBefore)

// ── 14. Accessibility, on every screen ────────────────────────────────
// The app detail screen is a dynamic route, so it is audited by its captured
// path after the static loop rather than being left out of the pass.
// Not a substitute for using the thing with a keyboard and a screen reader —
// it is the subset a machine can settle, run everywhere so a new screen cannot
// quietly drop a label or a table header. The page-level half — lang, the
// skip link, the landmarks, the heading order — is the driver's `PAGE_AUDIT`,
// read beside this one; what is left here is the app's own controls.
const AUDIT = `(() => {
  const out = []
  for (const el of document.querySelectorAll('input, select, textarea')) {
    const labeled = (el.id && document.querySelector('label[for="' + el.id + '"]'))
      || el.closest('label') || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')
    if (!labeled) out.push('control without a name: ' + (el.id || el.className))
  }
  for (const th of document.querySelectorAll('th'))
    if (!th.getAttribute('scope')) out.push('th without scope: ' + th.textContent.trim().slice(0, 20))
  for (const el of document.querySelectorAll('button, a'))
    if (!el.textContent.trim() && !el.getAttribute('aria-label'))
      out.push('control with no text: ' + el.outerHTML.slice(0, 40))
  return out
})()`

// ── 13g. A project from a repository (FJS-D1555) ──────────────────────
// Through the form, against whatever executor this run has: no clone is made
// here, so the Dockerfile is seeded from the template button rather than from
// the repository, and the stored copy is what the App page must show back.
await goto('/projects/create/')
await fill({ name: 'Repo App' })
await evaluate(`document.querySelector('#from-repo input[type=checkbox], input#from-repo').click()`)
await waitFor(`!!document.getElementById('repo')`, Boolean, 5_000)
check('the from-repository section opens with the Dockerfile box empty',
  await evaluate(`document.getElementById('dockerfile')?.value`), '')
const repoFormIssues = await evaluate(AUDIT)
check('a11y: the from-repository form', Array.isArray(repoFormIssues) ? repoFormIssues.join(' | ') : String(repoFormIssues), '')
await fill({ repo: 'git@github.com:acme/repo-app.git' })
await click('Use the FrontierJS template')
check('the template seeds the box',
  await waitFor(`document.getElementById('dockerfile')?.value ?? ''`, t => t.length > 0),
  t => t.includes('FROM'))
// The form picks a server by itself only when exactly one is online, and this
// workspace holds two, so the drive names deploy-01.
await evaluate(`
  (() => {
    const sel = document.getElementById('serverId')
    if (![...sel.options].some(o => o.value === ${JSON.stringify(releaseServer.id)}))
      throw new Error('deploy-01 is not offered on the create form')
    sel.value = ${JSON.stringify(releaseServer.id)}
    sel.dispatchEvent(new Event('input',  { bubbles: true }))
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()
`)
await waitFor(`!!document.getElementById('deploy-on-push')`, Boolean, 5_000)
await evaluate(`document.getElementById('create-submit').click()`)
// A placed App turns on deploy on push, whose secret is shown once on this
// panel before the App page.
check('fromRepo with a server shows the webhook once',
  await waitFor(`document.getElementById('connect-push-url')?.textContent ?? ''`, t => t.includes('/hooks/git/'), 20_000),
  t => t.includes('/hooks/git/'))
await evaluate(`document.getElementById('connect-done').click()`)
await waitFor(`location.pathname`, p => p.startsWith('/apps/'), 20_000)
await sleep(1500)
check('fromRepo lands on the App page', await path(), p => p.startsWith('/apps/'))
check('the Deploy key card is present',
  await evaluate(`!!document.getElementById('app-deploy-key')`), true)
check('the Dockerfile card shows the stored content',
  await waitFor(`document.getElementById('app-dockerfile-body')?.value ?? ''`, t => t.length > 0),
  t => t.includes('FROM'))

// The ENCRYPTION_KEY the call minted is a secret variable; an administrator reveals it.
await evaluate(`[...document.querySelectorAll('#app-tabs button')].find(b => b.textContent.trim() === 'config').click()`)
await waitFor(`document.getElementById('app-var-rows')?.textContent ?? ''`, t => t.includes('ENCRYPTION_KEY'))
check('ENCRYPTION_KEY is listed as a secret, value unseen',
  await evaluate(`document.querySelector('#app-var-rows tr[data-key="ENCRYPTION_KEY"]')?.textContent ?? ''`),
  t => t.includes('secret · set'))
await click('Reveal', { row: 'ENCRYPTION_KEY' })
check('Reveal returns a 64-hex value for the administrator',
  await waitFor(`document.querySelector('[data-revealed]')?.textContent.trim() ?? ''`, t => t.length > 0),
  t => /^[0-9a-f]{64}$/.test(t))

for (const route of [appDetailPath, boardPath, '/', '/dashboards/', '/projects/', '/projects/create/', '/servers/', '/servers/provision/', '/servers/import/',
                     '/deployments/', '/jobs/', '/networks/', '/volumes/', '/cleanup/', '/recipes/',
                     '/alerts/', '/channels/', '/flags/', '/secrets/',
                     '/api-keys/', '/activity/', '/portal/',
                     '/admin/', '/admin/audit/', '/admin/providers/',
                     '/hub/', '/hub/workspaces/', '/hub/users/', '/hub/flags/']) {
  await goto(route)
  const issues = [...await evaluate(PAGE_AUDIT), ...await evaluate(AUDIT)]
  check(`a11y: ${route}`, issues.join(' | '), '')
}

check('no uncaught page errors', await evaluate('JSON.stringify(window.__errs ?? [])'), '[]')

if (process.env.FRONTIER_SHOT) {
  const shot = await send('Page.captureScreenshot', { format: 'png' })
  await Bun.write(process.env.FRONTIER_SHOT, Buffer.from(shot.data, 'base64'))
  console.log(`\n  screenshot → ${process.env.FRONTIER_SHOT}`)
}

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed\n`)
await cleanup()
process.exit(failed.length ? 1 : 0)
