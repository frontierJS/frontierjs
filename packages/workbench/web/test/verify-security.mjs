#!/usr/bin/env node
// web/test/verify-security.mjs — /security/ lists what fails on every machine
// every Basecamp watches, in a real browser over stub Basecamps.
//
//   bun web/test/verify-security.mjs
//   API_PORT=7121 UI_PORT=7021 bun web/test/verify-security.mjs   # pin the ports
//   SHOT=/some/file.png bun web/test/verify-security.mjs          # keep a picture of the page
//
// Starts and stops its own database, API, web server, Chrome and stubs. The API
// runs with HOME and XDG_CONFIG_HOME in a scratch directory, so the owner's
// basecamps.json is never read and no real box is asked.
//
// ─── What only this can ask ──────────────────────────────────────────────
//
//   That a person SEES the unread Basecamp and is never told the page is clean
//   while one is unread; that Refresh asks again; and that the page is reachable
//   from the nav through the dev proxy, where the service shares its URL.

// Workbench lives in the global port block, which has no slot for a drive, so
// both servers take an OS-chosen port and nothing is held.
export const holds = []

import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeBasecamp } from '@frontierjs/cli/core/basecamps.js'
import { openChrome } from '../../../mesa/src/drive.js'

const HERE     = dirname(fileURLToPath(import.meta.url))
const PKG      = join(HERE, '..', '..')
const freePort = () => new Promise((done, fail) => {
  const s = createServer()
  s.on('error', fail)
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) })
})
const API_PORT = Number(process.env.API_PORT ?? await freePort())
const WEB_PORT = Number(process.env.UI_PORT ?? await freePort())
const BASE     = `http://localhost:${WEB_PORT}`
const API      = `http://localhost:${API_PORT}`
const KEY      = 'workbench-drive-key'

const sleep = ms => new Promise(r => setTimeout(r, ms))

const children = []
let passed = 0, failed = 0
let browser = null

function ok(label)          { passed++; console.log(`  ✓ ${label}`) }
function bad(label, detail) { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
function check(label, cond, detail) { cond ? ok(label) : bad(label, detail) }

// The GROUP, not the child: `bun run web` spawns vite, so killing the direct
// child leaves the server holding its port.
async function cleanup() {
  for (const c of children) { try { process.kill(-c.pid, 'SIGTERM') } catch { try { c.kill?.() } catch {} } }
  await sleep(500)
  for (const c of children) { try { process.kill(-c.pid, 'SIGKILL') } catch {} }
  await browser?.close()
}
function fail(msg) { console.error(`\n✗ ${msg}\n`); cleanup().then(() => process.exit(1)) }
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => cleanup().then(() => process.exit(130)))

for (const [name, port] of [['API', API_PORT], ['web', WEB_PORT]]) {
  const answered = await fetch(`http://localhost:${port}/`).then(() => true).catch(() => false)
  if (answered) fail(`Something already answers on :${port} (${name}). Stop it — this drive would test it instead.`)
}

// ─── stub Basecamps ──────────────────────────────────────────────────────

const SCRATCH = mkdtempSync(join(tmpdir(), 'workbench-security-'))
const BCKEY   = 'bc_drive_key'
const at      = new Date().toISOString()
const fail_   = (id, severity, message, fix) => ({ id, severity, ok: false, message, fix })
const docker  = fail_('patch.component-advisories', 'medium', 'Docker Engine 29.9.3 has GHSA-vfmq-r373-x89f', 'Run Patch and reboot')
const escrow  = { id: 'hub.key-escrowed', severity: 'high', ok: true, message: 'A copy of ENCRYPTION_KEY aaaaaaaaaaaa was attested off this box on 2026-12-01' }

// What each stub answers now; the drive empties these to show the page turn clean.
const answers = {
  first:  { controls: [docker, escrow, fail_('hub.backup-recent', 'high', 'Last backup finished 44 days ago', 'Take one now')] },
  second: { controls: [docker, escrow] },
  down:   { broken: true, controls: [] },
}
const stubs = Object.keys(answers).map(name => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    if (answers[name].broken) return Response.json({ message: 'stub is down' }, { status: 503 })
    const path = new URL(req.url).pathname, method = req.headers.get('x-service-method')
    if (path === '/serverPostures') return Response.json({ servers: [] })
    if (method === 'hostPosture') return Response.json({ enrolled: true, serverId: name, serverName: name, reported: true, stale: false, at, controls: answers[name].controls, readings: null })
    return Response.json({ total: 0, limit: 500, offset: 0, data: [] })
  } })
  const url = `http://127.0.0.1:${server.port}`
  writeBasecamp(name, { url, apiKey: BCKEY }, { home: SCRATCH })
  return server
})

// Nothing listens here, as when the owner's dev Basecamp is off.
writeBasecamp('dev', { url: 'http://127.0.0.1:1', apiKey: BCKEY }, { home: SCRATCH })

children.push(spawn('bun', ['api/index.ts'], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, DATABASE_URL: join(SCRATCH, 'workbench.db'), AUDIT_PATH: join(SCRATCH, 'audit.db'), FRONTIER_APP_URL: BASE, PORT: String(API_PORT),
         WORKBENCH_KEY: KEY, WORKBENCH_DIR: join(SCRATCH, 'workbench'), HOME: SCRATCH, XDG_CONFIG_HOME: join(SCRATCH, '.config') },
}))
children.push(spawn('bun', ['run', 'web'], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, API_PORT: String(API_PORT), UI_PORT: String(WEB_PORT) },
}))

const waitFor = async (url, label) => {
  for (let i = 0; i < 120; i++) { try { await fetch(url); return } catch {} await sleep(500) }
  fail(`${label} never answered ${url}`)
}
await waitFor(`${API}/health`, 'the API')
await waitFor(BASE, 'the web server')

browser = await openChrome().catch(async (e) => { console.error(`\n✗ ${e.message}\n`); await cleanup(); process.exit(1) })
const send = browser.cmd

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? JSON.stringify(r.exceptionDetails))
  return r.result?.value
}
async function until(expression, predicate, label, ms = 20_000) {
  const deadline = Date.now() + ms
  let last
  while (Date.now() < deadline) {
    last = await evaluate(expression)
    if (predicate(last)) return last
    await sleep(250)
  }
  throw new Error(`${label} — last value: ${JSON.stringify(last)?.slice(0, 200)}`)
}
const goto = async path => { await send('Page.navigate', { url: BASE + path }); await sleep(1200) }

const q = JSON.stringify
const pageErrors = []
browser.on('Runtime.exceptionThrown', p => pageErrors.push(p.exceptionDetails.exception?.description ?? p.exceptionDetails.text))
browser.on('Runtime.consoleAPICalled', (p) => {
  const t = p.args.map(a => a.value ?? a.description ?? '').join(' ')
  if (p.type === 'error' && !/favicon|\[vite\]/i.test(t)) pageErrors.push(t)
})
const textOf  = sel => evaluate(`document.querySelector(${q(sel)})?.innerText ?? null`)
const refresh = () => evaluate(`document.getElementById('security-refresh').click()`)

try {
  await goto('/login/')
  await until(`!!document.getElementById('key')`, v => v, 'the sign-in form never rendered', 40_000)
  await evaluate(`(() => { const el = document.getElementById('key'); el.value = ${q(KEY)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await evaluate(`document.querySelector('button[type=submit]').click()`)
  await until(`location.pathname`, p => p === '/home/', 'sign-in never landed on home')

  check('the nav offers Security', await evaluate(`!!document.querySelector('a[href="/security/"]')`))
  await goto('/security/')
  await until(`document.querySelectorAll('[data-finding]').length`, n => n > 0, 'no finding ever rendered', 30_000)

  const ids = await evaluate(`[...document.querySelectorAll('#security-findings [data-finding]')].map(e => e.dataset.finding)`)
  check('high findings come first', ids.at(-1) === 'patch.component-advisories' && ids.length === 3, q(ids))
  const flaw = await textOf('[data-finding="patch.component-advisories"]')
  check('one Docker flaw names both Basecamps and says its fix once', /first/.test(flaw) && /second/.test(flaw) && flaw.split('Run Patch and reboot').length === 2, flaw)
  check('the shared encryption key is a finding', /first/.test(await textOf('[data-finding="fleet.shared-key"]') ?? ''))
  check('the Basecamp that did not answer is shown as unread', /not known to be safe[\s\S]*down/i.test(await textOf('#security-unread') ?? ''), await textOf('#security-unread'))
  check('the dev Basecamp is left out, and the page says so', !(await evaluate(`!!document.querySelector('[data-unread="dev"]')`)) && /left out/.test(await textOf('#security-dev') ?? ''))
  check('each machine has a row', await evaluate(`document.querySelectorAll('[data-machine]').length`) === 2)
  check('no key reaches the page', !(await evaluate('document.documentElement.outerHTML')).includes(BCKEY))

  if (process.env.SHOT) {
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    writeFileSync(process.env.SHOT, Buffer.from(data, 'base64'))
  }

  answers.first.controls = []; answers.second.controls = []
  await refresh()
  await until(`document.querySelectorAll('[data-finding]').length`, n => n === 0, 'Refresh never cleared the fixed findings')
  check('nothing failing is not called clean while a Basecamp is unread', await evaluate(`!document.getElementById('security-clean')`))

  answers.down.broken = false
  await refresh()
  await until(`!!document.getElementById('security-clean')`, v => v, 'the page never turned clean once everything was read')
  ok('it says clean once every Basecamp answered and passes')
  check('no page error', !pageErrors.length, pageErrors.join(' | ').slice(0, 300))
} catch (e) {
  bad('the drive ran to its end', e.message)
}

for (const s of stubs) s.stop(true)
await cleanup()
console.log(`\n  ${passed} passed, ${failed} failed\n`)
process.exit(failed ? 1 : 0)
