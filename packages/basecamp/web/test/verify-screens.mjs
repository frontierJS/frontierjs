#!/usr/bin/env node
// web/test/verify-screens.mjs — the screens Phases 13 and 14 added, in a browser.
//
// Five from Phase 13 (blueprints, registry, hub backups, hub settings, the
// caller's own settings) plus the audit window, and the six from Phase 14 that
// closed the mock: the graph, the setup checks, DNS, cloud spend, git activity
// and observability.
//
//   bun web/test/verify-screens.mjs
//
// Starts and stops everything itself. **Its own database, in a temp directory**
// — `DATABASE_URL` is pointed at a scratch file that this script seeds — so it
// touches nothing local and never asks anybody to reset a dev fleet.
//
// That is also why this is a separate drive from `verify.mjs`: that one asserts
// the first-run wizard owns an EMPTY app, and three of the screens here are
// about rendering a populated catalog. An empty grid and a broken query look
// identical, which is the whole reason `db/seed.js` exists.
//
// ─── Traps this file has already paid for ────────────────────────────────
//
//   A dev server serves the code it started with. It is started here, after the
//   files are written, and killed at the end.
//   Setting `.value` on an input does not notify Mesa — it listens for `input`.
//   `--headless=new` delivers almost no rendering lifecycle after load, so
//   everything is polled rather than slept on.
//   Backgrounding a server from a tool call is unreliable; this spawns, polls
//   until each answers, asserts, and kills.

// What `fli prove` queues on: this checkout's ports.
export const holds = ['ports']

import { spawn, spawnSync } from 'node:child_process'
import { readdir, rm } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChrome } from '../../../mesa/src/drive.js'
import { tempDir } from '../../../litestone/src/tmp-dirs.js'
import { portFor } from '@frontierjs/cli/core/ports.js'
// The count is the enum's; `db/test/schema.test.ts` holds this list equal to it.
import { NOTIFICATION_KIND_NAMES } from '../../api/src/domain/notification/kinds.ts'
import { totp } from '../../../auth/totp.ts'

const KINDS = NOTIFICATION_KIND_NAMES.length

const HERE     = dirname(fileURLToPath(import.meta.url))
const PKG      = join(HERE, '..', '..')
// The dev slot by default; `API_PORT`/`UI_PORT` move the whole drive (the test
// slot is 7120/7020) so it can run beside a dev server holding 8120/8020.
const API_PORT = Number(process.env.API_PORT ?? await portFor(import.meta.url, 'be', { env: 'dev' }))
const WEB_PORT = Number(process.env.UI_PORT ?? await portFor(import.meta.url, 'fe', { env: 'dev' }))
const BASE     = `http://localhost:${WEB_PORT}`
// Cloudflare's stand-in, on the basecamp slot's `7`: 8127 beside the dev API,
// 7127 beside the test one (`docs/PORTS.md`).
const CF_PORT  = API_PORT + 7
const CF_SINK  = `http://localhost:${CF_PORT}/client/v4`
// The S3 stand-in, on the slot's `5`: 8125 beside the dev API, 7125 beside
// the test one. A SigV4 verifier, so the destination `test` below is real.
const S3_PORT  = API_PORT + 5
const S3_SINK  = `http://127.0.0.1:${S3_PORT}`
// GitHub's stand-in, on the slot's `3`: 7126 is the container app
// `verify:outpost` releases, and 8126 is the dev stand-in this runs beside.
const GH_PORT  = API_PORT + 3
const GH_SINK  = `http://localhost:${GH_PORT}`
const EMAIL    = 'dev@knight.works'      // the seeded owner, and a sysadmin
const PASSWORD = 'test1234'

const sleep = ms => new Promise(r => setTimeout(r, ms))
const children = []
let passed = 0, failed = 0
let browser = null

function ok(label)          { passed++; console.log(`  ✓ ${label}`) }
function bad(label, detail) { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`) }
function check(label, cond, detail) { cond ? ok(label) : bad(label, detail) }

async function cleanup() {
  for (const c of children) { try { c.kill?.() ?? process.kill(-c.pid, 'SIGTERM') } catch {} }
  await sleep(300)
  await browser?.close()
  await rm(SCRATCH, { recursive: true, force: true })
}
function fail(msg) { console.error(`\n✗ ${msg}\n`); cleanup().then(() => process.exit(1)) }

// ─── A database of its own ───────────────────────────────────────────────
const SCRATCH = tempDir('basecamp-screens-')
const DB      = join(SCRATCH, 'basecamp.db')
// A database is TWO declared paths, and redirecting one of them is what this
// drive used to do: `database main` moved here and `database audit` followed
// the CWD, which is `PKG`, so every audit row 83 checks generate landed in the
// developer's own `db/audit/` and nothing failed either way (`FJS-633`).
const AUDIT   = join(SCRATCH, 'audit.db')

// The dev placeholder cannot be attested (it is public), and the seed and the
// API must encrypt with the same key, so one is minted before either spawns.
process.env.ENCRYPTION_KEY ??= randomBytes(32).toString('hex')

console.log('\nBasecamp — the screens\n')
console.log(`  seeding ${DB}`)

const seed = spawn('bun', ['db/seed.js'], {
  cwd: PKG, stdio: ['ignore', 'ignore', 'pipe'],
  env: { ...process.env, DATABASE_URL: DB, AUDIT_PATH: AUDIT },
})
let seedErr = ''
seed.stderr.on('data', d => { seedErr += d })
const seedCode = await new Promise(r => seed.on('exit', r))
if (seedCode !== 0) fail(`db/seed.js exited ${seedCode}\n${seedErr}`)

// ─── Refuse a port that already answers ──────────────────────────────────
// A stale dev server means this drive would assert against the OTHER app's
// build and report a pass. Vite sets strictPort, so it would die anyway; the
// API would not.
for (const [name, port] of [['API', API_PORT], ['web', WEB_PORT], ['Cloudflare sink', CF_PORT], ['S3 sink', S3_PORT], ['GitHub sink', GH_PORT]]) {
  const answered = await fetch(`http://localhost:${port}/`).then(() => true).catch(() => false)
  if (answered) fail(`Something already answers on :${port} (${name}). Stop it — this drive would test it instead.`)
}

// ─── Servers ─────────────────────────────────────────────────────────────
// Held by name as well as in `children`: the last assertions stop the API on
// purpose, to see what a detail screen says when the read cannot be answered,
// and killing every child would take the dev server and the browser with it.
// Its output is kept: with no mail provider the API logs the password-reset
// link, and that line is the only way this drive can follow one.
let apiLog = ''
const api = spawn('bun', ['api/index.ts'], {
  cwd: PKG, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  env: { ...process.env, DATABASE_URL: DB, FRONTIER_APP_URL: BASE, AUDIT_PATH: AUDIT, FRONTIER_PORT_BE: String(API_PORT),
    CLOUDFLARE_URL: CF_SINK, GITHUB_URL: GH_SINK },
})
api.stdout.on('data', d => { apiLog += d })
api.stderr.on('data', d => { apiLog += d })
children.push(api)
children.push(spawn('bun', [fileURLToPath(import.meta.resolve('@frontierjs/conduit-cloudflare/sink'))], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, CF_SINK_PORT: String(CF_PORT) },
}))
children.push(spawn('bun', [fileURLToPath(import.meta.resolve('@frontierjs/conduit-s3/sink'))], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, S3_SINK_PORT: String(S3_PORT) },
}))
children.push(spawn('bun', [fileURLToPath(import.meta.resolve('@frontierjs/conduit-github/sink'))], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, GH_SINK_PORT: String(GH_PORT) },
}))
children.push(spawn('bun', ['run', 'web'], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, API_PORT: String(API_PORT), UI_PORT: String(WEB_PORT) },
}))

const waitFor = async (url, label) => {
  for (let i = 0; i < 120; i++) {
    try { await fetch(url); return } catch {}
    await sleep(500)
  }
  fail(`${label} never answered ${url}`)
}
await waitFor(`http://localhost:${API_PORT}/health`, 'the API')
await waitFor(BASE, 'the web server')
await waitFor(`${CF_SINK}/zones`, 'the Cloudflare stand-in')
await waitFor(`${S3_SINK}/_sink/seen`, 'the S3 stand-in')
await waitFor(`${GH_SINK}/user`, 'the GitHub stand-in')

// ─── Chrome ──────────────────────────────────────────────────────────────
// Headless Chrome answers (hover: none) and (pointer: none), so every rule
// gated on a mouse is off and a dispatched mouseMoved hovers nothing it opens.
// The flag reports the desktop this app is used on; setEmulatedMedia has no
// hover feature.
browser = await openChrome({
  args: ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'],
}).catch(async (e) => {
  console.error(`\n✗ ${e.message}\n`)
  await cleanup()
  process.exit(1)
})
const send = browser.cmd

async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    .catch(e => { throw new Error(`${e.message} evaluating ${expression.trim().slice(0, 160)}`) })
  const ex = r.exceptionDetails
  if (ex) throw new Error(ex.exception?.description ?? JSON.stringify(ex))
  return r.result?.value
}

/** Poll until an expression settles rather than sleeping a guessed amount. */
async function until(expression, predicate, label, ms = 15_000) {
  const deadline = Date.now() + ms
  let last
  while (Date.now() < deadline) {
    last = await evaluate(expression)
    if (predicate(last)) return last
    await sleep(250)
  }
  throw new Error(`${label} — last value: ${JSON.stringify(last)?.slice(0, 200)}`)
}

/**
 * Write `n` audit rows into the scratch database, newest-first, tagged.
 *
 * A subprocess rather than an HTTP call because the trail is written by a hook
 * and the service is read-only — there is no request that puts a row there. It
 * is also the honest fixture: these arrive the way real ones do, underneath a
 * screen that is already open.
 */
async function auditFixture(n, tag) {
  const p = spawn('bun', ['web/test/audit-fixture.mjs', String(n), tag], {
    cwd: PKG, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DATABASE_URL: DB, AUDIT_PATH: AUDIT },
  })
  let err = ''
  p.stderr.on('data', d => { err += d })
  const code = await new Promise(r => p.on('exit', r))
  if (code !== 0) fail(`audit-fixture.mjs exited ${code}\n${err}`)
}

/** Three notifications for the seeded owner, two unread; answers what it
 *  wrote, newest first. A subprocess for auditFixture's reason: only the
 *  driver writes a notification, and it does so through `asSystem()`. */
async function notificationFixture(tag) {
  const p = spawn('bun', ['web/test/notification-fixture.mjs', tag], {
    cwd: PKG, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATABASE_URL: DB, AUDIT_PATH: AUDIT },
  })
  let out = '', err = ''
  p.stdout.on('data', d => { out += d })
  p.stderr.on('data', d => { err += d })
  const code = await new Promise(r => p.on('exit', r))
  if (code !== 0) fail(`notification-fixture.mjs exited ${code}\n${err}`)
  return JSON.parse(out.trim().split('\n').pop())
}

// FRONTIER_SHOT=<dir> keeps a picture of the screens that ask for one.
async function shoot(name) {
  const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
  writeFileSync(join(process.env.FRONTIER_SHOT, `${name}.png`), Buffer.from(data, 'base64'))
}

const goto = async path => { await send('Page.navigate', { url: BASE + path }); await sleep(1200) }
const text = sel => evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`)
const body = () => evaluate(`document.body.textContent`)
const click = sel => evaluate(`
  (() => { const el = document.querySelector(${JSON.stringify(sel)})
           if (!el) throw new Error('no ' + ${JSON.stringify(sel)})
           el.click(); return true })()`)
const fill = fields => evaluate(`
  (() => {
    ${Object.entries(fields).map(([id, v]) =>
      `{ const el = document.getElementById(${JSON.stringify(id)})
         if (!el) throw new Error('no field #${id} on ' + location.pathname)
         el.value = ${JSON.stringify(v)}
         el.dispatchEvent(new Event('input', { bubbles: true })) }`).join('\n    ')}
  })()`)

// The console is watched throughout: a Mesa keying warning or a runtime throw
// is a defect the assertions below would otherwise walk straight past.
const consoleErrors = []
browser.on('Runtime.consoleAPICalled', (params) => {
  if (['error', 'warning'].includes(params.type)) {
    const t = params.args.map(a => a.value ?? a.description ?? '').join(' ')
    // Vite's own dev-time noise, and a favicon nobody has drawn.
    if (/favicon|\[vite\]|Download the .* DevTools/i.test(t)) return
    consoleErrors.push(t)
  }
})

try {
  // ─── Sign in ───────────────────────────────────────────────────────────
  await goto('/login/')
  await until(`!!document.getElementById('email')`, v => v, 'the sign-in form never rendered')
  await fill({ email: EMAIL, password: PASSWORD })
  await evaluate(`document.querySelector('button[type=submit]').click()`)
  await until(`location.pathname`, p => p === '/', 'sign-in never landed on the overview')
  ok('signed in as the seeded owner')

  // ─── Blueprints ────────────────────────────────────────────────────────
  console.log('\n  /blueprints/ — the catalog')
  await goto('/blueprints/')
  await until(`document.querySelectorAll('#blueprint-grid .card').length`, n => n > 0,
    'the catalog never rendered a card')

  const cards = await evaluate(`document.querySelectorAll('#blueprint-grid .card').length`)
  // Nine of ten: Ghost is seeded withdrawn, and a withdrawn blueprint is off
  // the list while still readable by id.
  check('nine blueprints offered, the withdrawn one hidden', cards === 9, `saw ${cards}`)

  const chips = await evaluate(`[...document.querySelectorAll('#blueprint-filters .pill')].map(e => e.textContent.trim())`)
  check('category chips are derived from the rows', chips.some(c => c.startsWith('Analytics (2)')),
    chips.join(' | '))
  // CMS is Ghost's category and Ghost is withdrawn — a chip for it would mean
  // the count came from somewhere other than the offered rows.
  check('a withdrawn entry contributes no chip', !chips.some(c => c.startsWith('CMS')), chips.join(' | '))

  await evaluate(`
    (() => { const el = document.getElementById('blueprint-search')
             el.value = 'redis'; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await until(`document.querySelectorAll('#blueprint-grid .card').length`, n => n === 1,
    'search never narrowed to one card')
  ok('search narrows the grid')

  await click('#blueprint-grid .card button')
  await until(`!!document.getElementById('blueprint-detail')`, v => v, 'the detail pane never opened')
  const detail = await text('#blueprint-detail')
  check('the detail names the image', detail.includes('redis:7.2-alpine'), detail.slice(0, 120))
  check('and every parameter', detail.includes('REDIS_PASSWORD') && detail.includes('MAXMEMORY_POLICY'))
  check('marking which are secret', detail.includes('secret'))

  // ─── Registry ──────────────────────────────────────────────────────────
  console.log('\n  /registry/ — the mirror')
  await goto('/registry/')
  await until(`document.querySelectorAll('#registry-list .card').length`, n => n > 0,
    'the repository list never rendered')

  const freshness = await text('#registry-freshness')
  check('the header says when the mirror was last seen', /mirror last seen/.test(freshness ?? ''), freshness)

  const totals = await text('#registry-totals')
  // The seeded workspace has two repositories of five tags each; `latest` and
  // `v2.14.1` share a digest, so four digests are charged per repository. A
  // per-tag sum would report ~25% more.
  check('two repositories, ten tags', /2 repositories/.test(totals) && /10 tags/.test(totals), totals)

  await click('#registry-list .card button')
  await until(`document.querySelectorAll('#registry-list tbody tr').length`, n => n >= 5,
    'the tag table never opened')
  const tagText = await evaluate(`document.querySelector('#registry-list table').textContent`)
  check('an aliased tag is marked as the same image', /same image as/.test(tagText),
    tagText.slice(0, 160))

  // ─── Dependencies ──────────────────────────────────────────────────────
  // The seed is one project's push, already checked, with one package per
  // verdict — so the order, the advisory and the range note are each a row.
  console.log('\n  /dependencies/ — the mirror and its verdicts')
  await goto('/dependencies/')
  await until(`document.querySelectorAll('#dependencies-list tbody tr').length`, n => n === 5,
    'the package table never rendered five rows')

  const depsFresh = await text('#dependencies-freshness')
  check('the header carries both clocks', /pushed .+ · checked /.test((depsFresh ?? '').replace(/\s+/g, ' ')), depsFresh)

  const depRow = (name) => evaluate(`document.querySelector('#dependencies-list tr[data-package="${name}"]')?.textContent ?? ''`)
  const inGroup = (g) => evaluate(`[...document.querySelectorAll('#dependencies-list [data-group="${g}"] tbody tr')].map(r => r.dataset.package)`)
  const depRuntime = await inGroup('runtime'), depDev = await inGroup('dev')
  check('runtime first, worst first — the advisory leads, on-latest is last', depRuntime.join() === 'lodash,request,zod', depRuntime)
  check('a package declared only as dev is grouped apart', depDev.join() === 'typescript,vite', depDev)
  check('the package on latest says so', (await depRow('zod')).includes('On latest'))

  check('the advisory is named on its row', (await depRow('lodash')).includes('GHSA-p6mc-m468-83gw'))
  check('a range that cannot reach latest says so', (await depRow('typescript')).includes('range excludes it'))
  check('a patch a reinstall reaches does not', !(await depRow('vite')).includes('range excludes'))

  await click('#dependencies-tiles [data-status="vulnerable"]')
  await until(`document.querySelectorAll('#dependencies-list tbody tr').length`, n => n === 1,
    'the vulnerable tile did not narrow the table to one row')
  ok('a status tile narrows the table')

  // ─── Servers ───────────────────────────────────────────────────────────
  // Nothing else types into this box — `verify` filters by status and role
  // only — and a refused key renders as an error over an empty list, which
  // is how it answered 400 unseen (FJS-1284). The name is read off the first
  // row rather than written here, because the seed names machines by counter.
  console.log('\n  /security/ — the advisories against a machine\'s own components')
  await goto('/security/')
  await until(`document.querySelectorAll('#security-machines tbody tr').length`, n => n > 1, 'the machines table never rendered')
  check('the drifted machine\'s row counts its advisories',
    await evaluate(`document.querySelector('#security-machines [data-advisories]')?.dataset.advisories`) === '2')
  check('and no other row claims one', await evaluate(`document.querySelectorAll('#security-machines [data-advisories]').length`) === 1)
  const driftedPath = await evaluate(`document.querySelector('#security-machines [data-advisories]').closest('tr').querySelector('a').getAttribute('href')`)
  await goto(driftedPath)
  await until(`document.querySelectorAll('#posture-components tbody tr').length`, n => n === 7, 'the components table never rendered seven rows')
  const component = (id) => evaluate(`document.querySelector('#posture-components [data-component="${id}"]')?.textContent.replace(/\\s+/g, ' ') ?? ''`)
  const bunRow = await component('bun')
  check('a component names its advisory, how severe, and the release that fixes it',
    bunRow.includes('1.4.4') && bunRow.includes('GHSA-p268-p2w7-qr8x high, fixed in 1.4.5'), bunRow)
  check('a clean one says none is published', (await component('caddy')).includes('none published'))
  check('SQLite is shown and not called clean', (await component('sqlite')).includes('shown, not checked'))
  check('the control fails beside them', (await evaluate(`document.querySelector('[data-control="patch.component-advisories"]')?.textContent`))?.includes('GHSA-vfmq-r373-x89f'))

  console.log('\n  /servers/ — the search box')
  await goto('/servers/')
  await until(`document.querySelectorAll('#server-rows tbody tr').length`, n => n > 1,
    'the server list never rendered two rows to narrow')
  const everyRow = `[...document.querySelectorAll('#server-rows tbody tr td:first-child')].map(td => td.textContent.trim())`
  const unfiltered = await evaluate(everyRow)
  const wanted     = unfiltered[0]

  await fill({ 'filter-search': wanted })
  await evaluate(`document.getElementById('filter-search').form.requestSubmit()`)
  await until(`location.search`, s => s.includes('search='), 'submitting never wrote ?search= into the URL')
  const narrowed = await until(everyRow, rows => rows.length > 0 && rows.length < unfiltered.length,
    'the list never narrowed').catch(e => e)
  // The page's own banner sits under its header. The shell draws notices of
  // its own in the same tone — a seeded machine that is unreachable — so a
  // bare `.alert.danger` reads one of those as this page failing.
  const banner = await text('.section-header + .alert.danger')
  check('searching by name answers rather than refusing', !banner, banner)
  check('and narrows to the rows holding it',
    Array.isArray(narrowed) && narrowed.every(n => n.includes(wanted)), String(narrowed?.message ?? narrowed))

  // ─── Hub settings ──────────────────────────────────────────────────────
  // hub.key-escrowed stays owed until the attestation further down. The stub
  // reads what the click copied, which headless Chrome will not hand back.
  console.log('\n  /hub/ — what is owed, copied for diagnosis')
  await goto('/hub/')
  await until(`!!document.querySelector('#hub-owed #hub-owed-copy')`, v => v, 'the owed panel never offered a copy')
  await evaluate(`navigator.clipboard.writeText = t => { window.__copied = t; return Promise.resolve() }; document.getElementById('hub-owed-copy').click()`)
  const copied = await until(`window.__copied ?? ''`, v => v, 'the click copied nothing')
  check('what the hub says is owed copies as a prompt to diagnose it',
    copied.includes('Diagnose them') && copied.includes('### hub.key-escrowed') && copied.includes('- Severity: high')
      && copied.includes('- Reported: ') && copied.includes('- Suggested fix: ') && !copied.includes('undefined'), copied)

  console.log('\n  /hub/settings/ — the installation')
  await goto('/hub/settings/')
  await until(`!!document.getElementById('cfg-backup-cron')`, v => v, 'the settings form never rendered')
  const seededCron = await evaluate(`document.getElementById('cfg-backup-cron').value`)
  check('the seeded settings load', seededCron === '0 2 * * *', seededCron)

  await fill({ 'cfg-heartbeat': '300' })
  await click('#save-settings')
  await until(`document.body.textContent`, t => t.includes('Settings saved'), 'the save never reported')
  await goto('/hub/settings/')
  await until(`document.getElementById('cfg-heartbeat')?.value ?? ''`, v => v === '300',
    'the heartbeat timeout did not survive a reload')
  ok('a save round-trips through the singleton')

  // The word goes the moment a logo saves, comes back for an address that is no
  // image (the dev server answers one with the SPA shell), and after a clear.
  const topbarBrand = `[document.querySelector('.topbar-logo')?.getAttribute('src') ?? null, document.querySelector('.topbar strong')?.textContent ?? null]`
  const LOGO = `${BASE}/favicon.svg`
  await fill({ 'cfg-logo-url': LOGO })
  await click('#save-settings')
  await until(topbarBrand, v => v[0] === LOGO && v[1] === null, 'a saved logo did not replace the word')
  await goto('/hub/settings/')
  await until(topbarBrand, v => v[0] === LOGO && v[1] === null, 'the logo did not survive a reload')
  ok('a saved logo replaces the word in the topbar, across a reload')

  await fill({ 'cfg-logo-url': `${BASE}/no-such-logo.png` })
  await click('#save-settings')
  await until(topbarBrand, v => v[0] === null && v[1] === 'Basecamp', 'an address that is no image did not fall back to the word')
  ok('a logo that does not load draws the word')

  await fill({ 'cfg-logo-url': '' })
  await click('#save-settings')
  await until(`document.getElementById('cfg-logo-url')?.value ?? 'x'`, v => v === '', 'the logo field never cleared')
  await until(topbarBrand, v => v[0] === null && v[1] === 'Basecamp', 'clearing the logo did not bring the word back')
  ok('clearing the logo draws the word')
  // A toast still up would answer the next save's wait for one.
  await goto('/hub/settings/')
  await until(`!!document.getElementById('cfg-keep-local-count')`, v => v, 'the settings form never came back')

  // Retention is four numbers on the same form; an empty days field is no age limit.
  await fill({ 'cfg-keep-local-count': '3' })
  await click('#save-settings')
  await until(`document.body.textContent`, t => t.includes('Settings saved'), 'the retention save never reported')
  await goto('/hub/settings/')
  const keep = await until(`[document.getElementById('cfg-keep-local-count')?.value, document.getElementById('cfg-keep-local-days')?.value]`,
    v => v[0] === '3', 'the keep-count did not survive a reload').catch(e => [String(e.message)])
  check('a keep-count saves and an unset age stays empty', keep[0] === '3' && keep[1] === '', JSON.stringify(keep))

  // The version guard, proved rather than described: a save carrying a stale
  // revision must be refused. Done through the client so the payload is exactly
  // what the screen sends, minus a correct version.
  const conflict = await evaluate(`
    (async () => {
      try {
        await window.__fjsClient.service('hubConfig')
          .invoke('save', null, { name: 'Stale write', version: 1 })
        return 'accepted'
      } catch (e) { return e.message }
    })()
  `).catch(() => 'no client handle')
  if (conflict === 'no client handle') {
    console.log('  · skipped: no client handle on window (the version guard is covered by the API tests)')
  } else {
    check('a save carrying a stale revision is refused', conflict !== 'accepted', conflict)
  }

  // ─── A bucket, tested where the person is looking (1.8) ────────────────
  // Adding a destination runs `test` at once — a PUT and a DELETE of a probe
  // key through the registered target, against the SigV4 stand-in — and the
  // answer is a line under the picker. Second bucket under `private/`, which
  // the stand-in refuses for every key: the line has to say `forbidden`, not
  // a bare 403, because the fix is the policy and not the credential. Nothing
  // here is saved: the picker is left pointing at a bucket, and the page is
  // left without `#save-settings`, so the hub schedule stays on local disk.
  console.log('\n  /hub/settings/ — a backup destination is tested on the spot')
  await goto('/hub/settings/')
  await until(`!!document.getElementById('add-destination')`, v => v, 'the destination picker never rendered')
  await click('#add-destination')
  await until(`!!document.getElementById('dest-secret')`, v => v, 'the inline bucket form never opened')
  await fill({ 'dest-name': 'Stand-in bucket', 'dest-endpoint': S3_SINK, 'dest-region': 'us-east-1',
    'dest-bucket': 'frontier-basecamp', 'dest-prefix': 'basecamp-', 'dest-secret': 'AKIADEV:devsecret' })
  await evaluate(`document.getElementById('dest-secret').form.requestSubmit()`)
  const probed = await until(`document.getElementById('destination-test')?.textContent ?? ''`, t => t.length > 0,
    'adding a bucket never reported its test').catch(e => String(e.message))
  check('adding a bucket tests it, and a good key says the probe was written and deleted',
    /written and deleted/.test(probed), probed.slice(0, 160))
  const stamped = await text('#destination-tested')
  check('and the picker line carries the stamp', /Last tested/.test(stamped ?? '') && !/never/.test(stamped ?? ''), (stamped ?? '').slice(0, 120))
  const sinkSaw = await fetch(`${S3_SINK}/_sink/seen`).then(r => r.json())
  const probeVerbs = sinkSaw.requests.filter(r => r.path.startsWith('/frontier-basecamp/basecamp-/basecamp-probe-')).map(r => `${r.method} ${r.status}`)
  check('the stand-in saw one signed PUT and one DELETE and holds no key', probeVerbs.join(',') === 'PUT 200,DELETE 204' && sinkSaw.keys.length === 0,
    `${probeVerbs.join(',')} · keys ${sinkSaw.keys.length}`)

  await click('#add-destination')
  await until(`!!document.getElementById('dest-secret')`, v => v, 'the inline bucket form never reopened')
  await fill({ 'dest-name': 'Refused bucket', 'dest-endpoint': S3_SINK, 'dest-region': 'us-east-1',
    'dest-bucket': 'frontier-basecamp', 'dest-prefix': 'private/', 'dest-secret': 'AKIADEV:devsecret' })
  await evaluate(`document.getElementById('dest-secret').form.requestSubmit()`)
  const refusedLine = await until(`document.getElementById('destination-test')?.textContent ?? ''`, t => /Refused bucket/.test(t),
    'the refused bucket never reported its test').catch(e => String(e.message))
  check('a key the policy refuses is said as forbidden with the S3 code, not as a bare 403',
    /forbidden:/.test(refusedLine) && /AccessDenied/.test(refusedLine) && /policy/.test(refusedLine), refusedLine.slice(0, 200))
  const refusedTone = await evaluate(`document.getElementById('destination-test')?.className ?? ''`)
  check('and in the danger tone', /danger/.test(refusedTone), refusedTone)

  // The refused bucket names no archive, so it can go; the Stand-in one is
  // read again at the hub restore below and stays.
  await click('#remove-destination')
  await until(`!!document.querySelector('[role=dialog][aria-modal=false]')`, v => v, 'removing a bucket asked nothing')
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  const pickerAfter = await until(`[...document.querySelectorAll('#cfg-backup-destination option')].map(o => o.textContent).join('|')`,
    t => /Stand-in bucket/.test(t) && !/Refused bucket/.test(t), 'the removed bucket stayed in the picker').catch(e => String(e.message))
  check('removing a bucket takes it out of the picker and leaves the other', !/Refused bucket/.test(pickerAfter) && /Stand-in/.test(pickerAfter), pickerAfter)
  const pickedAfter = await evaluate(`document.getElementById('cfg-backup-destination')?.value ?? null`)
  check('and the draft no longer names it', pickedAfter === '', String(pickedAfter))

  // ─── Hub backups ───────────────────────────────────────────────────────
  console.log('\n  /hub/backups/ — archives')
  await goto('/hub/backups/')
  await until(`!!document.getElementById('take-backup')`, v => v, 'the backups screen never rendered')

  // The Take button renders before the hub's config is answered; the card
  // waits on that read, so it is polled for like the key line below.
  await until(`!!document.getElementById('backup-schedule')`, v => v, 'the schedule card never rendered')
  const schedule = await text('#backup-schedule')
  check('the schedule says what a fire does', /each fire of this expression/i.test(schedule ?? ''),
    (schedule ?? '').slice(0, 120))

  // The key: the line says an archive without it cannot be read, the control
  // reads red until a person attests a copy, and green after (1.7).
  await until(`!!document.getElementById('key-escrow')`, v => v, 'the key line never rendered')
  const keyLine = await text('#key-escrow')
  check('the backups screen says an archive without its key cannot be read',
    /cannot be read/.test(keyLine ?? '') && /not escrowed/.test(keyLine ?? ''), (keyLine ?? '').slice(0, 160))
  await click('#attest-escrow')
  await until(`!!document.querySelector('[role=dialog][aria-modal=false]')`, v => v, 'attesting asked nothing')
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  const attested = await until(`document.getElementById('key-escrow')?.textContent ?? ''`,
    t => /was attested off this box/.test(t), 'attesting never turned the control green')
  check('attesting a copy turns hub.key-escrowed green', /\bescrowed\b/.test(attested) && !/not escrowed/.test(attested),
    attested.slice(0, 160))

  const before = await evaluate(`document.querySelectorAll('#backup-history tbody tr').length`)
  await click('#take-backup')

  // A refusal renders in the screen's own alert. Read for it as a REASON, not
  // as a wait: without it the assertions below fail with `1 → 1` and say
  // nothing about why.
  const refusal = await evaluate(`
    (async () => { await new Promise(r => setTimeout(r, 500))
                   return document.getElementById('screen-error')?.textContent ?? null })()`)
  if (refusal) bad('taking a backup was refused', refusal.trim())

  // Poll the row COUNT, never the text. The seeded archive is already
  // `success` with a size, so a text predicate matches before the new row has
  // been written at all — which is a drive that passes on the fixture and would
  // pass with the button disconnected. Measured: it did.
  const after = await until(
    `document.querySelectorAll('#backup-history tbody tr').length`,
    n => n > before, 'taking a backup never added a row', 30_000)
  check('taking one adds a row', after > before, `${before} → ${after}`)

  // Then the NEW row settles — a real `VACUUM INTO` onto a real file, so the
  // size is what the machine reported rather than anything this app chose.
  const newest = await until(
    `document.querySelector('#backup-history tbody tr')?.textContent ?? ''`,
    t => /success/.test(t) && /manual/.test(t), 'the new backup never succeeded', 30_000)
  check('and it finishes with a size the machine reported',
    /\d(\.\d)?\s?(B|kB|MB|GB)/.test(newest), newest.trim().slice(0, 120))

  // Download is a NAVIGATION to a link the API signed (IDEAS/backups.md 4.2):
  // through the dev proxy's navigated paths, which hand any other API path
  // asked for as a document the shell. So the file Chrome saves is read back
  // and listed — a shell saved as .tar.gz would be the same click.
  const saved = join(SCRATCH, 'downloads')
  await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: saved })
  await evaluate(`document.querySelector('#backup-history tbody tr [aria-label^="Download "]').click()`)
  const tarball = await (async () => {
    for (let i = 0; i < 60; i++) {
      const done = (await readdir(saved).catch(() => [])).find(f => /^basecamp-.*\.tar\.gz$/.test(f))
      if (done) return join(saved, done)
      await sleep(250)
    }
    return null
  })()
  const listed = tarball ? spawnSync('tar', ['-tzf', tarball], { encoding: 'utf8' }) : null
  check('Download saves the archive as a tarball of its databases',
    listed?.status === 0 && /\/[^/]+\.db$/m.test(listed.stdout),
    tarball ? (listed.stdout || listed.stderr).trim().slice(0, 160) : `nothing saved; ${await text('#screen-error')}`)

  // ─── An App's backups (IDEAS/backups.md 5.3) ───────────────────────────
  // The seed's App with a `found` archive in its bucket, beside the one its
  // machine took. The seeded machines run no Outpost, so Back up now and
  // Restore are each answered by the executor's refusal: what proves the
  // buttons reach `take` and `restoreVolume` with a real row is that the
  // refusal is the MACHINE's, not a 400 or 404 about the request.
  console.log('\n  /apps/[id]/ — the Backups tab')
  const appArchives = await evaluate(`
    fetch('/appBackups', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': localStorage.getItem('basecamp_workspace'),
    }}).then(r => r.json())`)
  const foundArchive = appArchives?.data?.find(b => b.kind === 'found')
  check('the seeded workspace has a found app archive', !!foundArchive, JSON.stringify(appArchives)?.slice(0, 160))
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!document.getElementById('app-backups-history')`, v => v, 'the Backups tab never listed a row')
  const archiveRows = await evaluate(`document.querySelectorAll('#app-backups-history tbody tr[data-backup]').length`)
  const restores    = await evaluate(`document.querySelectorAll('#app-backups-history [aria-label^="Restore "]').length`)
  check('the tab lists the found archive and the one its machine kept', archiveRows >= 2, `${archiveRows} rows`)
  check('only the archive in the bucket with a sha256 offers Restore',
    restores === 1 && !!(await evaluate(`!!document.querySelector('tr[data-backup="${foundArchive?.id}"] [aria-label^="Restore "]')`)),
    `${restores} Restore buttons`)
  check('an App with a backup destination offers Rescan bucket', !!(await text('#app-backups-rescan')))

  // The schedule is edited here (FJS-4135): a bad expression is refused by
  // the service and shown, a good one lands on the App row, and Stop clears it.
  const setCron = (v) => evaluate(`(() => { const i = document.querySelector('#app-backups-cron-input'); i.value = ${JSON.stringify(v)}; i.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  const appCron = async () => (await evaluate(`
    fetch('/apps/${foundArchive?.appId}', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': localStorage.getItem('basecamp_workspace'),
    }}).then(r => r.json())`))?.backupCron ?? null
  await setCron('nightly')
  await click('#app-backups-cron-save')
  const cronRefused = await until(`document.getElementById('app-backups-error')?.textContent ?? ''`,
    t => t.length > 0, 'a bad cron said nothing').catch(() => '')
  check('a cron the clock cannot hold is refused and shown', /backupCron/.test(cronRefused), cronRefused.trim().slice(0, 160))
  await setCron('15 3 * * *')
  await click('#app-backups-cron-save')
  await until(`document.getElementById('app-backups-cron')?.textContent ?? ''`, t => /15 3/.test(t), 'Schedule never showed the cron')
  check('Schedule puts backupCron on the App row', (await appCron()) === '15 3 * * *', String(await appCron()))
  await click('#app-backups-cron-clear')
  await until(`!document.getElementById('app-backups-cron')`, v => v, 'Stop scheduling left the cron badge')
  check('Stop scheduling clears backupCron on the App row', (await appCron()) === null, String(await appCron()))

  // The replica is chosen here too. The destination's endpoint is a closed
  // local port so the bucket check that follows the save is refused without
  // sending the seeded key to a real vendor.
  const replicaApi = (path, method, body) => evaluate(`
    fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: {
      accept: 'application/json', 'content-type': 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': localStorage.getItem('basecamp_workspace'),
    }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))}` : ''} }).then(r => r.json())`)
  const appBefore = await replicaApi(`/apps/${foundArchive?.appId}`, 'GET')
  check('the seeded App shows the replica it already has', /Replica bucket/.test(await text('#app-replica-state') ?? ''), await text('#app-replica-state'))
  const closedBucket = await replicaApi('/backupDestinations', 'POST', {
    name: 'Drive replica', endpoint: 'http://127.0.0.1:1', region: 'auto', bucket: 'drive-replica', secret: 'drive-id:drive-key',
  })
  check('a destination to point the App at was created', !!closedBucket?.id, JSON.stringify(closedBucket)?.slice(0, 160))
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!Array.from(document.querySelectorAll('#app-replica-destination option')).find(o => o.value === ${JSON.stringify(closedBucket?.id)})`,
    v => v, 'the new destination was never offered')
  await evaluate(`(() => { const s = document.querySelector('#app-replica-destination'); s.value = ${JSON.stringify(closedBucket?.id)}; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await click('#app-replica-save')
  const replicaSaid = await until(`document.getElementById('app-replica-test')?.textContent ?? ''`,
    t => t.length > 0, 'the save said nothing about the bucket').catch(() => '')
  const replicaOf = async () => (await replicaApi(`/apps/${foundArchive?.appId}`, 'GET'))?.replicaDestinationId ?? null
  check('Change destination puts replicaDestinationId on the App row', (await replicaOf()) === closedBucket?.id, String(await replicaOf()))
  check('the bucket check runs after the save and its refusal is shown', /bucket check failed/.test(replicaSaid), replicaSaid.trim().slice(0, 160))
  check('the state names the destination now in use', /Drive replica/.test(await text('#app-replica-state') ?? ''), await text('#app-replica-state'))
  const sinkBucket = await replicaApi('/backupDestinations', 'POST', {
    name: 'Drive sink', endpoint: S3_SINK, region: 'us-east-1', bucket: 'drive-sink', secret: 'AKIADEV:devsecret',
  })
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!Array.from(document.querySelectorAll('#app-replica-destination option')).find(o => o.value === ${JSON.stringify(sinkBucket?.id)})`,
    v => v, 'the stand-in bucket was never offered')
  await evaluate(`(() => { const s = document.querySelector('#app-replica-destination'); s.value = ${JSON.stringify(sinkBucket?.id)}; s.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await click('#app-replica-save')
  const replicaPassed = await until(`document.getElementById('app-replica-test')?.textContent ?? ''`,
    t => t.length > 0, 'a working bucket said nothing').catch(() => '')
  check('a bucket that takes the probe says so, and never more than it read about a lock',
    /took a write and a delete/.test(replicaPassed), replicaPassed.trim().slice(0, 160))
  await click('#app-replica-stop')
  const stopWarned = await text('[role=dialog][aria-modal=false]')
  check('Stop replicating says the key is not revoked', /revoke it at the vendor/.test(stopWarned ?? ''), (stopWarned ?? '').slice(0, 160))
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  await until(`document.getElementById('app-replica-state')?.textContent?.trim() === 'off'`, v => v, 'Stop replicating left the state on')
  check('Stop replicating clears replicaDestinationId on the App row', (await replicaOf()) === null, String(await replicaOf()))
  await replicaApi(`/apps/${foundArchive?.appId}`, 'PATCH', { replicaDestinationId: appBefore?.replicaDestinationId ?? null })
  for (const made of [closedBucket, sinkBucket]) await replicaApi(`/backupDestinations/${made?.id}`, 'DELETE')
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!document.getElementById('app-backups-history')`, v => v, 'the Backups tab never came back')

  await click('#app-backups-take')
  const takeRefused = await until(`document.getElementById('app-backups-error')?.textContent ?? ''`,
    t => t.length > 0, 'Back up now said nothing').catch(() => '')
  check('Back up now reaches the machine, and its refusal is shown', /No outpost is registered/.test(takeRefused),
    takeRefused.trim().slice(0, 160))

  // Reloaded, or the take's refusal is still on screen and reads as this one.
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!document.querySelector('tr[data-backup="${foundArchive?.id}"] [aria-label^="Restore "]')`, v => v,
    'the found archive lost its Restore')
  await evaluate(`document.querySelector('tr[data-backup="${foundArchive?.id}"] [aria-label^="Restore "]').click()`)
  await until(`!!document.querySelector('[role=dialog][aria-modal=false]')`, v => v, 'Restore asked nothing')
  const restoreWarned = await text('[role=dialog][aria-modal=false]')
  check('Restore says the volume\'s files are replaced', /are replaced by this archive/.test(restoreWarned ?? ''),
    (restoreWarned ?? '').slice(0, 160))
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  const restoreRefused = await until(`document.getElementById('app-backups-error')?.textContent ?? ''`,
    t => t.length > 0, 'Restore said nothing').catch(() => '')
  check('Restore reaches the machine with the archive, and its refusal is shown',
    /No outpost is registered/.test(restoreRefused), restoreRefused.trim().slice(0, 160))

  // Download navigates to the bucket's pre-signed GET, and the seeded bucket
  // is Backblaze's real host — so that one request is answered here, with the
  // disposition the link was signed to ask for, as a bucket answers it. The
  // kept archive is pulled through the hub first (FJS-D1833), so its Download
  // is answered by the machine, which here runs no Outpost.
  const downloads = await evaluate(`document.querySelectorAll('#app-backups-history [aria-label^="Download "]').length`)
  check('the archive in the bucket and the one its machine kept both offer Download',
    downloads === 2 && !!(await evaluate(`!!document.querySelector('tr[data-backup="${foundArchive?.id}"] [aria-label^="Download "]')`)),
    `${downloads} Download buttons`)
  await evaluate(`document.querySelector('tr[data-backup]:not([data-backup="${foundArchive?.id}"]) [aria-label^="Download "]').click()`)
  const pullRefused = await until(`document.getElementById('app-backups-error')?.textContent ?? ''`,
    t => t.length > 0, 'Download of the kept archive said nothing').catch(() => '')
  check('Download of the kept archive asks its machine, and the machine\'s refusal is shown',
    /No outpost is registered|so its archive cannot be fetched/.test(pullRefused), pullRefused.trim().slice(0, 160))
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!document.querySelector('tr[data-backup="${foundArchive?.id}"] [aria-label^="Download "]')`, v => v,
    'the found archive lost its Download')
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://s3.us-west-000.backblazeb2.com/*', requestStage: 'Request' }] })
  let signed = null
  const stopBucket = browser.on('Fetch.requestPaused', ({ requestId, request }) => {
    signed = new URL(request.url)
    const disposition = signed.searchParams.get('response-content-disposition') ?? ''
    send('Fetch.fulfillRequest', { requestId, responseCode: 200, body: Buffer.from('stand-in').toString('base64'),
      responseHeaders: [{ name: 'Content-Type', value: 'application/gzip' }, { name: 'Content-Disposition', value: disposition }] })
  })
  await evaluate(`document.querySelector('tr[data-backup="${foundArchive?.id}"] [aria-label^="Download "]').click()`)
  const appTarball = await (async () => {
    for (let i = 0; i < 60; i++) {
      const done = (await readdir(saved).catch(() => [])).find(f => f.endsWith('.tar.gz') && !f.startsWith('basecamp-'))
      if (done) return done
      await sleep(250)
    }
    return null
  })()
  stopBucket()
  await send('Fetch.disable', {})
  check('Download follows the signed link to the archive\'s key, saved as the app\'s name',
    !!signed && signed.pathname.endsWith(`/${foundArchive?.location}`) && !!appTarball
      && signed.searchParams.get('response-content-disposition') === `attachment; filename="${appTarball}"`,
    `${signed?.pathname ?? 'no request'} → ${appTarball ?? `nothing saved; ${await text('#app-backups-error')}`}`)

  // Upload is two hops: `upload` signs a link, and the file is PUT to it
  // through the dev proxy. A file that is not SQLite is refused by the stream
  // route before anything reaches the bucket, so the refusal on screen is
  // that route's, and the seeded bucket, a real host, is never asked.
  check('an App with a backup destination offers Upload', !!(await evaluate(`!!document.querySelector('#app-backups-upload input[type=file]')`)))
  await evaluate(`(() => {
    const input = document.querySelector('#app-backups-upload input[type=file]')
    const dt = new DataTransfer()
    dt.items.add(new File(['not a database'], 'shop.db', { type: 'application/octet-stream' }))
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await until(`!document.getElementById('app-backups-upload-send')?.disabled`, v => v, 'choosing a file never enabled Upload')
  await click('#app-backups-upload-send')
  const uploadRefused = await until(`document.getElementById('app-backups-error')?.textContent ?? ''`,
    t => t.length > 0, 'Upload said nothing').catch(() => '')
  check('Upload reaches the stream route, and its refusal of a .db that is not SQLite is shown',
    /SQLite/.test(uploadRefused), uploadRefused.trim().slice(0, 160))

  // A real `.db` lands, so the app is pointed at the stand-in bucket added on
  // /hub/settings/ above. The machine half of the round trip, a Restore that
  // reads the row back, is `verify:outpost`'s: no Outpost runs here.
  const asOwner = (method, path, payload) => evaluate(`
    fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: {
      'content-type': 'application/json', accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': localStorage.getItem('basecamp_workspace'),
    }, ${payload ? `body: JSON.stringify(${JSON.stringify(payload)}),` : ''} })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))`)
  const standIn = (await asOwner('GET', '/backupDestinations'))?.body?.data?.find(d => d.name === 'Stand-in bucket')
  const archiveApp = (await asOwner('GET', `/apps/${foundArchive?.appId}`))?.body
  const moved = await asOwner('PATCH', `/apps/${foundArchive?.appId}`, { backupDestinationId: standIn?.id, version: archiveApp?.version })
  check('the archive\'s app moves onto the stand-in bucket', moved.status < 300 && !!standIn, JSON.stringify(moved).slice(0, 160))
  const sqlite = new Database(':memory:')
  sqlite.run('CREATE TABLE note (line TEXT)')
  const dbBytes = Buffer.from(sqlite.serialize()).toString('base64')
  sqlite.close()
  await goto(`/apps/${foundArchive?.appId}/?tab=backups`)
  await until(`!!document.querySelector('#app-backups-upload input[type=file]')`, v => v, 'the Backups tab lost Upload')
  await evaluate(`(() => {
    const input = document.querySelector('#app-backups-upload input[type=file]')
    const dt = new DataTransfer()
    dt.items.add(new File([Uint8Array.from(atob(${JSON.stringify(dbBytes)}), c => c.charCodeAt(0))], 'shop.db'))
    input.files = dt.files
    input.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
  await until(`!document.getElementById('app-backups-upload-send')?.disabled`, v => v, 'choosing a file never enabled Upload')
  await click('#app-backups-upload-send')
  const wrappedRow = await until(`[...document.querySelectorAll('#app-backups-history tbody tr[data-backup]')]
      .find(tr => tr.querySelector('[aria-label^="Restore "]')?.dataset.confirm?.includes('-wal'))?.dataset.backup ?? ''`,
    id => id.length > 0, 'the uploaded .db never listed a row offering Restore').catch(() => '')
  const sinkKeys = (await fetch(`${S3_SINK}/_sink/seen`).then(r => r.json())).keys
  check('a SQLite .db uploads into the bucket and lists as a row offering Restore',
    !!wrappedRow && sinkKeys.some(k => k.endsWith('.db.tar.gz')),
    `${wrappedRow || 'no row'} · ${sinkKeys.join(' ')} · ${await text('#app-backups-error')}`)
  await evaluate(`document.querySelector('tr[data-backup="${wrappedRow}"] [aria-label^="Restore "]')?.click()`)
  await until(`!!document.querySelector('[role=dialog][aria-modal=false]')`, v => v, 'Restore on the upload asked nothing').catch(() => {})
  const wrappedWarned = await text('[role=dialog][aria-modal=false]')
  check('its Restore says only that database and its -wal and -shm are replaced',
    /-wal and -shm, are replaced/.test(wrappedWarned ?? '') && /other databases and files stay/.test(wrappedWarned ?? ''),
    (wrappedWarned ?? '').slice(0, 200))
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:first-child')?.click()`)

  // ─── An App's read-only copy (IDEAS/read-only-copy.md 2.1) ─────────────
  // The seed's copy, served nightly. No Outpost runs here, so the refresh a
  // turn-on queues lands as the machine's refusal on the row, and the off
  // answer says the machine could not be told: both prove the card reached
  // the service and the job with a real row.
  console.log('\n  /apps/[id]/ — the read-only copy card')
  const seededCopy = (await asOwner('GET', '/appCopies'))?.body?.data?.[0]
  check('the seeded workspace has a read-only copy', !!seededCopy?.appId, JSON.stringify(seededCopy)?.slice(0, 160))
  const copyOf = async () => (await asOwner('GET', `/appCopies?appId=${seededCopy?.appId}`))?.body?.data?.[0] ?? null
  await goto(`/apps/${seededCopy?.appId}/?tab=backups`)
  const asOfLine = await until(`document.getElementById('app-copy-as-of')?.textContent ?? ''`, t => /As of/.test(t),
    'the card never said how old the copy is').catch(e => e.message)
  check('the card says the copy is on, as of when, and on which machine',
    /As of .+ on\s+\S+/s.test(asOfLine) && await evaluate(`document.getElementById('app-copy-on')?.checked`) === true, asOfLine)
  check('its status is the row\'s', (await text('[data-copy-status]'))?.trim() === 'success', await text('[data-copy-status]'))
  // Serving at the main address asks once more on the card, and the machine
  // routes the App's hostnames before the row says so (3.1): with no Outpost
  // to route them, the refusal reaches the card and the row stays as it was.
  await click('#app-copy-serve')
  const confirmLine = await until(`document.getElementById('app-copy-confirm')?.textContent ?? ''`, t => !!t,
    'Serve at the main address asked nothing').catch(e => e.message)
  check('Serve at the main address asks first, saying users get the copy as of when',
    /Every user of this app will be sent to this copy, read-only and as of/.test(confirmLine), confirmLine.slice(0, 200))
  await click('#app-copy-serve-confirm')
  const unrouted = await until(`document.getElementById('app-copy-error')?.textContent ?? ''`, t => !!t,
    'confirming never answered').catch(e => e.message)
  check('…and with no Outpost to route the hostnames, the refusal reaches the card and nothing is switched',
    /did not route the App's hostnames to the copy/.test(unrouted) && (await copyOf())?.isServingMainAddress === false
      && !(await evaluate(`!!document.getElementById('app-copy-serving')`)), unrouted.slice(0, 200))
  await evaluate(`[...document.querySelectorAll('#app-copy button')].find(b => b.textContent.trim() === 'Cancel')?.click()`)

  // The seed holds no ingress zone, so the copy has no address (2.2, FJS-D1982).
  const addressLine = await text('#app-copy-address')
  check('with no ingress zone the row answers no address, and the card says what it waits on',
    seededCopy?.address === null && /needs an ingress zone/.test(addressLine ?? ''), `${seededCopy?.address} · ${addressLine}`)

  await evaluate(`(() => { const el = document.getElementById('app-copy-cron')
    el.value = '0 */6 * * *'; el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  let rescheduled = null
  for (const deadline = Date.now() + 5000; Date.now() < deadline && rescheduled?.cron !== '0 */6 * * *'; await sleep(250))
    rescheduled = await copyOf()
  check('choosing another schedule writes it to the row', rescheduled?.cron === '0 */6 * * *', rescheduled?.cron)

  await click('#app-copy-on')
  await until(`document.getElementById('app-copy-on')?.checked === false && !document.getElementById('app-copy-as-of')`, v => v,
    'turning it off never cleared the card').catch(e => bad('the switch turns the copy off', e.message))
  check('turning it off deletes the row', await copyOf() === null)
  const offToast = await until(`document.body.textContent`, t => /could not be told to stop serving/.test(t), 'no warning').catch(() => '')
  check('with no Outpost to reach, the card warns the copy may still be serving', !!offToast)

  // A Domain gives the turn-on a certificate to put on the copy's machine
  // (2.4, FJS-D1988); with no Outpost there, that failure reaches the card too.
  const copyDomain = await asOwner('POST', '/domains', { appId: seededCopy?.appId, hostname: `copy-${process.pid}.example.test` })
  check('a Domain is added to the copied App', copyDomain?.status === 201 || copyDomain?.status === 200, JSON.stringify(copyDomain)?.slice(0, 200))

  // With several machines none is preselected: it could be the App's own, and
  // a copy there dies with it (FJS-D1983).
  await goto(`/apps/${seededCopy?.appId}/?tab=backups`)
  const machineIds = await until(`[...(document.querySelector('#app-copy-machine')?.options ?? [])].map(o => o.value).filter(Boolean)`,
    ids => ids.length > 0, 'the card never listed a machine').catch(() => [])
  const unpicked = await evaluate(`({ value: document.getElementById('app-copy-machine')?.value, off: document.getElementById('app-copy-on')?.disabled })`)
  check('with several machines the card preselects none, and the copy cannot be turned on',
    machineIds.length > 1 && unpicked?.value === '' && unpicked?.off === true, `${machineIds.length} machines · ${JSON.stringify(unpicked)}`)
  await evaluate(`(() => { const el = document.getElementById('app-copy-machine')
    el.value = ${JSON.stringify(seededCopy?.serverId)}; el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  // The reload put the schedule back to its default too.
  await evaluate(`(() => { const el = document.getElementById('app-copy-cron')
    el.value = '0 */6 * * *'; el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await until(`document.getElementById('app-copy-on')?.disabled === false`, v => v, 'choosing a machine never enabled the switch')
    .catch(e => bad('choosing a machine enables the switch', e.message))

  await click('#app-copy-on')
  const failedRefresh = await until(`document.getElementById('app-copy-refresh-error')?.textContent ?? ''`, t => !!t,
    'the refresh the turn-on queued never landed on the card', 30_000).catch(e => e.message)
  const turnedOn = await copyOf()
  check('turning it on writes the row and queues a refresh now', turnedOn?.cron === '0 */6 * * *' && turnedOn?.serverId === seededCopy?.serverId && turnedOn?.status === 'failed', JSON.stringify(turnedOn)?.slice(0, 200))
  check('the machine\'s refusal reaches the card', /The last refresh failed:/.test(failedRefresh), failedRefresh)
  // The card polls only while the refresh is unsettled, and the certificate
  // job runs on another queue, so it is read as a person coming back reads it.
  for (const deadline = Date.now() + 30_000; Date.now() < deadline && !(await copyOf())?.certError; await sleep(500));
  await goto(`/apps/${seededCopy?.appId}/?tab=backups`)
  const failedCert = await until(`document.getElementById('app-copy-cert-error')?.textContent ?? ''`, t => !!t,
    'the certificate job the turn-on queued never landed on the card', 30_000).catch(e => e.message)
  check('…and so does the Domain\'s certificate that could not be put there, by hostname',
    failedCert.includes(`copy-${process.pid}.example.test:`) && /Not every hostname/.test(failedCert), failedCert.slice(0, 240))
  check('a copy that has never served cannot be sent users', await evaluate(`document.getElementById('app-copy-serve')?.disabled`) === true)

  // ─── Your settings ─────────────────────────────────────────────────────
  console.log('\n  /settings/ — the caller\'s own account')
  await goto('/settings/')
  await until(`document.querySelectorAll('#notification-kinds > div').length`, n => n === KINDS,
    `the ${KINDS} notification kinds never rendered`)
  ok(`all ${KINDS} kinds render, stored merged over defaults`)

  // The shell's notices — the seeded unreachable machines — take a right rail
  // where the screen is wide enough and stack above the content where it is
  // not. Measured, because both layouts render every element either way.
  const railAt = async (width) => {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
    return until(`(() => {
      const r = document.querySelector('.notice-rail')?.getBoundingClientRect()
      const b = document.querySelector('.screen-body')?.getBoundingClientRect()
      return r && b && r.width ? { rL: r.left, rT: r.top, rB: r.bottom, bR: b.right, bT: b.top } : null
    })()`, v => v, `the notice rail never rendered at ${width}px`)
  }
  const wide = await railAt(1920)
  check('at 1920px the notices sit in a right rail beside the content',
    wide.rL >= wide.bR && Math.abs(wide.rT - wide.bT) < 2, JSON.stringify(wide))
  const narrow = await railAt(1024)
  check('at 1024px they stack above it', narrow.rB <= narrow.bT, JSON.stringify(narrow))
  await send('Emulation.clearDeviceMetricsOverride')

  // The collapsed sidebar is the kit's .sidebar.rail. Basecamp's own styles
  // are unlayered and beat the kit's, so a local width or padding left behind
  // wins over the rail's while the rail's negative end margin still lands —
  // the Screen then slides under the open rail. Measured, because every
  // element renders either way.
  const railGeometry = `(() => {
    const n = document.querySelector('.sidebar.rail')
    if (!n) return null
    const probe = document.createElement('div')
    probe.style.inlineSize = 'var(--rail-width)'
    n.append(probe)
    const want = probe.getBoundingClientRect().width
    probe.remove()
    const r = n.getBoundingClientRect()
    const icon = n.querySelector('.navlink .icon').getBoundingClientRect()
    const border = parseFloat(getComputedStyle(n).borderInlineEndWidth)
    return {
      w: r.width, want, left: r.left, top: r.top, h: r.height,
      screen: document.querySelector('.screen').getBoundingClientRect().left,
      offCenter: Math.abs(icon.left + icon.width / 2 - (r.left + (r.width - border) / 2)),
      text: getComputedStyle(n.querySelector('.navlink .navlink-text')).opacity,
      group: getComputedStyle(n.querySelector('.nav-group > summary')).opacity,
      groupText: getComputedStyle(n.querySelector('.nav-group > summary .navlink-text')).opacity,
    }
  })()`
  // A pointer click, not el.click(): the pointer stays over the rail it just
  // collapsed, which is where a rail that opened under it undid the click
  // (FJS-2847). The cleared override resizes the page late, and a toggle
  // measured at 1024px is clicked where it no longer is.
  await until(`innerWidth`, w => w !== 1024, 'the 1024px override never cleared')
  const toggleAt = await evaluate(`(() => {
    const t = document.getElementById('rail-toggle')
    t.scrollIntoView({ block: 'center' })
    const r = t.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...toggleAt })
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...toggleAt, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...toggleAt, button: 'left', clickCount: 1 })
  const shut = await until(railGeometry, v => v && Math.abs(v.w - v.want) < 1,
    'the collapsed sidebar never settled at --rail-width')
  check('a collapsed sidebar is the kit\'s rail, --rail-width wide', true, JSON.stringify(shut))
  check('its icons sit centered in it', shut.offCenter < 0.5, `${shut.offCenter.toFixed(2)}px off`)
  check('the labels fade and the group glyphs stay',
    shut.text === '0' && shut.groupText === '0' && shut.group === '1', JSON.stringify(shut))

  // Settling at --rail-width is not staying there: a peeking rail reaches it
  // and then opens again under the same pointer, after its transition.
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: shut.left + shut.w / 2, y: shut.top + 120 })
  await sleep(800)
  const held = await evaluate(railGeometry)
  check('under the pointer that collapsed it, the rail stays shut',
    held && Math.abs(held.w - held.want) < 1 && held.text === '0', JSON.stringify(held))
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1200, y: 600 })
  await click('#rail-toggle')
  await until(`!document.querySelector('.sidebar.rail')`, v => v, 'the sidebar never expanded again')

  const kindsText = await text('#settings-notifications')
  // Two are seeded chosen and the rest have never been touched. A screen that
  // flattened the two states would show one identical row per kind.
  check('chosen and default are distinguished', /chosen/.test(kindsText) && /default/.test(kindsText))
  check('and the count agrees', kindsText.includes(`2 of ${KINDS} chosen`), kindsText.slice(0, 80))

  const sessionsText = await text('#settings-sessions')
  check('this session is listed and marked', /this one/.test(sessionsText ?? ''),
    (sessionsText ?? '').slice(0, 120))

  check('the profile shows the signed-in address', (await text('#settings-profile')).includes(EMAIL))

  // The profile form. Read back through the API, never off the form, which
  // shows what was typed whether or not the write landed.
  const nameBox = `document.querySelector('#settings-profile [name=nickname]')`
  await until(`!!${nameBox}`, v => v, 'the profile form never rendered')
  check('the form offers no address box — a new address is proven first, and that is auth\'s',
    !(await evaluate(`!!document.querySelector('#settings-profile [name=email]')`)))
  await evaluate(`(() => { const el = ${nameBox}
    el.value = 'Sam Drive'; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await click('#profile-save')
  await until(`document.body.textContent`, t => t.includes('Profile saved'), 'the profile save never reported')
  const mine = (await apiGet('/users/me')).body
  check('a profile save lands on the caller\'s own row', mine?.nickname === 'Sam Drive',
    JSON.stringify(mine)?.slice(0, 120))
  await goto('/settings/')
  await until(`${nameBox}?.value ?? ''`, v => v === 'Sam Drive', 'the name did not survive a reload')
  ok('and it survives a reload')
  check('two-step sign-in is offered, and is off', await evaluate(
    `document.getElementById('settings-totp')?.dataset.totpState`) === 'off')

  // Flip one and prove it stuck — the write goes through `save`, which fills the
  // other transport from the KIND's default rather than the column's.
  await click('#notify-MemberJoined-email')
  await until(`document.getElementById('settings-notifications').textContent`,
    t => t.includes(`3 of ${KINDS} chosen`), 'flipping a switch never marked the kind chosen')
  ok('flipping a transport marks that kind chosen')

  await goto('/settings/')
  await until(`document.getElementById('settings-notifications')?.textContent ?? ''`,
    t => t.includes(`3 of ${KINDS} chosen`), 'the choice did not survive a reload')
  ok('and it survives a reload')

  // The theme is a class on <html>, and only there: one left on <body> would
  // win by inheritance and the picker would change nothing on screen.
  const rootClass = `document.documentElement.className`
  check('the app opens on its own theme', /\btheme-basecamp\b/.test(await evaluate(rootClass)),
    await evaluate(rootClass))
  check('and the body carries no theme to shadow it',
    !/\btheme-/.test(await evaluate(`document.body.className`)))
  await click('#settings-theme input[value="theme-default"]')
  await until(rootClass, c => /\btheme-default\b/.test(c) && !/\btheme-basecamp\b/.test(c),
    'picking a theme never moved the class on <html>')
  check('and the surface follows it', await evaluate(
    `getComputedStyle(document.body).colorScheme`) !== 'dark')
  await goto('/settings/')
  await until(rootClass, c => /\btheme-default\b/.test(c), 'the theme did not survive a reload')
  ok('picking a theme applies it, and it survives a reload')
  // The class is restored before the screen's reads finish, and the card waits on them.
  await until(`!!document.querySelector('#settings-theme input[value="theme-basecamp"]')`, v => v,
    'the theme picker never rendered after the reload')
  await click('#settings-theme input[value="theme-basecamp"]')

  // ─── The audit trail ───────────────────────────────────────────────────
  // The one screen here whose job is to be COMPLETE, and the one shape a
  // numbered page is worst for: a trail only grows, and it grows at the end a
  // reader starts from, so every offset means something different a second
  // later. This asserts the window instead (`FJS-D145`) — a far edge named by
  // the last row's sort keys rather than by a count of rows before it.
  console.log('\n  /admin/audit/ — a window that grows')

  await auditFixture(60, 'window')

  await goto('/admin/audit/')
  await until(`document.querySelectorAll('#audit-rows tbody tr').length`, n => n > 0,
    'the audit trail never rendered a row')

  const firstWindow = await evaluate(`document.querySelectorAll('#audit-rows tbody tr').length`)
  check('the first window is one page and stops there', firstWindow === 50, `saw ${firstWindow}`)
  // The half that was missing before: a capped list said nothing about the rows
  // it was not showing, which reads exactly like a trail that has fifty rows.
  check('and it offers the rest', await evaluate(`!!document.getElementById('audit-more')`))

  // Three rows written ABOVE the window's start, between reading it and
  // growing it. This is the whole argument: under an offset, `offset=50` now
  // names three rows that were on page one, so growing repeats them and skips
  // three others — silently, and only ever under a list somebody is writing to.
  await auditFixture(3, 'inserted')

  await click('#audit-more')
  const grown = await until(`document.querySelectorAll('#audit-rows tbody tr').length`,
    n => n > firstWindow, 'growing the window added no rows')

  const tokens = () => evaluate(`
    [...document.querySelectorAll('#audit-rows tbody tr')]
      .map(tr => (tr.textContent.match(/\\b[wi]-\\d{3}\\b/) ?? [null])[0])
      .filter(Boolean)`)

  const seen = await tokens()
  check('growing appended rows past the edge', grown > firstWindow, `${firstWindow} → ${grown}`)
  check('and served none of them twice', new Set(seen).size === seen.length,
    `${seen.length} rows, ${new Set(seen).size} distinct`)
  // A keyset scan resumes from a POSITION, so rows written above the window
  // cannot move it. They are legitimately absent — a reload is how you see
  // them, which is what a trail's "newest first" already means.
  check('rows written above the window did not enter it',
    !seen.some(t => t.startsWith('i-')), seen.filter(t => t.startsWith('i-')).join(','))

  // Five fixture rows share one `createdAt`, straddling the 50-row edge. A
  // cursor built from the sort column alone names a position five rows wide:
  // resuming past it loses two, resuming at it repeats three. The tiebreaker is
  // litestone's, appended to the sort keys; this is where it shows.
  const tie = ['w-047', 'w-048', 'w-049', 'w-050', 'w-051']
  check('the rows sharing one timestamp all survive the edge, once each',
    tie.every(t => seen.filter(x => x === t).length === 1),
    tie.map(t => `${t}:${seen.filter(x => x === t).length}`).join(' '))

  // Growing to the end: the button is the only statement about whether more
  // exists, so it has to stop being there.
  for (let i = 0; i < 6 && await evaluate(`!!document.getElementById('audit-more')`); i++) {
    const n = await evaluate(`document.querySelectorAll('#audit-rows tbody tr').length`)
    await click('#audit-more')
    await until(`document.querySelectorAll('#audit-rows tbody tr').length`,
      c => c > n, 'growing the window stopped adding rows before the end')
  }
  check('growing to the end retires the button and says so',
    await evaluate(`!!document.getElementById('audit-end')`))

  const all = await tokens()
  check('and the whole trail was served once each', new Set(all).size === all.length,
    `${all.length} rows, ${new Set(all).size} distinct`)
  check('every fixture row is in it', all.filter(t => t.startsWith('w-')).length === 60,
    `${all.filter(t => t.startsWith('w-')).length} of 60`)

  // ─── The six screens that closed the mock ──────────────────────────────
  //
  // Two of them read the database (the graph, the setup checks) and four are
  // mostly a statement about what is NOT wired. The first two are asserted
  // against rows; the other four are asserted on the one thing that can be
  // wrong about them — that the skeleton is there and the reason beside it is
  // the adapter's real state rather than a sentence somebody typed.

  /** A write through the app's own API, from the page, with the session it is
   *  already holding. A subprocess against the database would not go through
   *  the gate, the row policies or the workspace stamp — and those are what
   *  decides whether these rows are the ones the screens can read. */
  async function apiPost(path, payload) {
    return evaluate(`
      fetch(${JSON.stringify(path)}, {
        method: 'POST',
        headers: {
          'content-type':   'application/json',
          accept:           'application/json',
          authorization:    'Bearer ' + localStorage.getItem('basecamp_token'),
          'x-workspace-id': localStorage.getItem('basecamp_workspace'),
        },
        body: JSON.stringify(${JSON.stringify(payload)}),
      }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))`)
  }

  /** The same read, and the workspace is a PARAMETER. Every service here is
   *  scoped by the caller's membership row for the workspace the request
   *  names, so asking the same question about two of them is the only way to
   *  see that the scope is doing anything at all. */
  async function apiGet(path, workspaceId = null) {
    return evaluate(`
      fetch(${JSON.stringify(path)}, { headers: {
        accept:           'application/json',
        authorization:    'Bearer ' + localStorage.getItem('basecamp_token'),
        'x-workspace-id': ${workspaceId ? JSON.stringify(workspaceId) : `localStorage.getItem('basecamp_workspace')`},
      }}).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))`)
  }

  // db/seed.js makes servers, apps and placements and no domains or networks,
  // so two of the graph's four node kinds and the whole of /dns/ would be
  // asserted against an empty list — which is exactly the shape that passes
  // with a broken query. One of each is created here.
  const appList = await evaluate(`
    fetch('/apps', { headers: {
      accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': localStorage.getItem('basecamp_workspace'),
    }}).then(r => r.json())`)
  const firstApp = appList?.data?.[0]
  check('the seeded workspace has an app to hang a hostname on', !!firstApp,
    JSON.stringify(appList)?.slice(0, 120))

  const madeDomain = await apiPost('/domains', {
    appId: firstApp.id, hostname: 'drive.example.test', isPrimary: false,
  })
  check('a hostname was created for the drive', madeDomain.status < 300, JSON.stringify(madeDomain).slice(0, 200))

  const madeNetwork = await apiPost('/networks', {
    name: 'Drive mesh', slug: 'drive-mesh', cidr: '10.9.0.0/16',
  })
  check('and a network', madeNetwork.status < 300, JSON.stringify(madeNetwork).slice(0, 200))

  // ── /onboarding/ ───────────────────────────────────────────────────────
  console.log('\n  /onboarding/ — the setup checklist home opens with, nothing stored')
  await goto('/onboarding/')
  await until(`document.querySelectorAll('#launch-steps .step').length`, n => n > 0,
    'the step list never rendered')

  const steps = await evaluate(`[...document.querySelectorAll('#launch-steps .step:not([data-advisory])')].map(li => li.dataset.step)`)
  check('the launch steps, Cloudflare second', steps.length === 7 && steps[1] === 'dns', JSON.stringify(steps))
  // FJS-D1895: the seeded workspace holds the hub host, whose backups are never read here.
  check('and the hub host\'s backups beside them, not counted',
    await evaluate(`document.querySelector('#launch-steps [data-step="host-backups"]')?.matches('[data-advisory]:not(.complete)')`))

  const progress = await evaluate(`(() => {
    const el = document.getElementById('launch-progress')
    return el ? { value: el.value, max: el.max } : null })()`)
  check('the progress element carries the real numbers', progress?.max === 7, JSON.stringify(progress))

  const complete = await evaluate(`document.querySelectorAll('#launch-steps .step.complete:not([data-advisory])').length`)
  check('and it agrees with the steps marked complete', complete === progress?.value,
    `${complete} complete, progress says ${progress?.value}`)

  // The DNS provider is the step a fresh install walked past: it needs no
  // machine, so its button is there whether or not it is the next step.
  check('the Cloudflare step links to where it is done',
    await evaluate(`!!document.querySelector('#launch-steps [data-step="dns"] a[href]')`))
  check('and no button claims to complete a step',
    !(await evaluate(`[...document.querySelectorAll('#launch-steps button, #launch-steps a')]
      .some(b => /complete|mark/i.test(b.textContent))`)))

  // ── /infra-graph/ ──────────────────────────────────────────────────────
  console.log('\n  /infra-graph/ — the fleet, drawn from rows')
  await goto('/infra-graph/')
  await until(`document.querySelectorAll('#infra-graph g').length`, n => n > 0,
    'the graph never drew a node')

  const drawn = await evaluate(`document.querySelectorAll('#infra-graph g').length`)
  const lines = await evaluate(`document.querySelectorAll('#infra-graph line').length`)
  check('nodes are drawn', drawn > 0, `${drawn} nodes`)
  check('and the edges between them', lines > 0, `${lines} edges`)

  const summary = await text('#graph-summary')
  check('the summary counts what is on the canvas',
    summary.includes(`${drawn} nodes`) && summary.includes(`${lines} edges`), summary)

  // The two kinds the fixture created — both are on the canvas, which is the
  // only proof the edge kinds beyond `host` are wired at all.
  const labels = await evaluate(`[...document.querySelectorAll('#infra-graph text')].map(t => t.textContent)`)
  check('the created hostname is a node', labels.some(l => l.includes('drive.example.test')), labels.slice(0, 8).join(' | '))
  check('and the created network', labels.some(l => l.includes('Drive mesh')), labels.slice(0, 8).join(' | '))

  // A filter takes a lane out of the projection rather than hiding it with CSS
  // — the node count has to fall.
  await evaluate(`[...document.querySelectorAll('#graph-filters button')]
    .find(b => b.textContent.trim().startsWith('Networks')).click()`)
  await until(`document.querySelectorAll('#infra-graph g').length`, n => n < drawn,
    'turning a kind off removed no nodes')
  ok('turning a kind off removes its nodes')

  // ── /dns/ ──────────────────────────────────────────────────────────────
  console.log('\n  /dns/ — hostnames and certificates')
  await goto('/dns/')
  await until(`document.querySelectorAll('#dns-rows tbody tr').length`, n => n > 0,
    'the hostname table never rendered a row')
  const dns = await text('#dns-rows')
  check('the created hostname is listed', dns.includes('drive.example.test'), dns.slice(0, 120))
  check('with the app it points at resolved to a name', dns.includes(firstApp.name), dns.slice(0, 200))
  check('and a certificate status rather than a blank cell', dns.includes('none'), dns.slice(0, 200))
  check('the vendor half is a skeleton, not a number',
    await evaluate(`document.querySelectorAll('[aria-busy="true"] .skeleton').length`) > 0)
  // The word comes from the portal's ping, not from the page. The seed holds no
  // edge account, so it must read unconfigured — and must stop reading it the
  // moment one is connected, which is the next block.
  check('and the edge adapter reports its real state', (await text('#edge-status')).trim() === 'unconfigured',
    await text('#edge-status'))

  // Connected: a Cloudflare token as a provider key, through the app's own
  // secrets service, pointed at the stand-in by `CLOUDFLARE_URL`. The sink's
  // `example.test` zone holds an apex CNAME, an MX and a TXT, and no record for
  // `drive.example.test` — the hostname created above, so it is the one the
  // screen must name as resolving nowhere.
  console.log('\n  /dns/ — a connected edge account')
  const cf = await apiPost('/secrets', { name: 'cf-drive', kind: 'providerKey', providerKind: 'cloudflare', data: 'cfat_devtoken' })
  check('a Cloudflare token is accepted as a provider key', cf.status === 201 || cf.status === 200, JSON.stringify(cf.body).slice(0, 160))
  await goto('/dns/')
  await until(`document.querySelector('#edge-status')?.textContent.trim()`, v => v === 'healthy',
    'the edge adapter never read healthy with an account connected')
  ok('the edge adapter reports healthy once an account is connected')
  await until(`document.querySelectorAll('#zone-records tbody tr').length`, n => n > 0,
    'the first zone\'s records never rendered')
  const zonesText = await text('#edge-zones')
  check('the account\'s zones are listed, every page of them',
    ['example.test', 'shop.test', 'pending.test', 'broken.test'].every(z => zonesText.includes(z)), zonesText.slice(0, 160))
  const recText = await text('#zone-records')
  check('the zone\'s records are the vendor\'s, types and all',
    ['CNAME', 'MX', 'TXT', 'ingress-1.fleet.test'].every(t => recText.includes(t)), recText.slice(0, 200))
  check('a hostname with no record is named as resolving nowhere',
    (await text('#zone-missing')).includes('drive.example.test'), await text('#zone-missing'))
  // FJS-3532: no screen set the ingress zone, so a push was refused and the
  // warning said only that the name resolved nowhere.
  check('and says the cause is no ingress zone', (await text('#zone-missing')).includes('no ingress zone'),
    await text('#zone-missing'))
  await click('#ingress-use')
  await until(`!!document.querySelector('[role=dialog][aria-modal=false]')`, v => v, 'Use for ingress asked no confirmation')
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  await until(`!!document.getElementById('ingress-badge')`, v => v, 'the zone never read as the ingress zone')
  await until(`document.querySelector('#zone-missing')?.textContent ?? ''`, t => t.includes('drive.example.test') && !t.includes('no ingress zone'),
    'the missing hostname still blamed no ingress zone once one was set')
  ok('Use for ingress sets the zone, and the missing hostname stops blaming it')
  check('and the zone list marks it', (await text('#edge-zones')).includes('ingress'), await text('#edge-zones'))

  // An ingress record marked as the app's and naming an address it runs at
  // nowhere, written at the stand-in directly: `stale` drift. Red when the app
  // runs on no online machine (`down`, FJS-D567), amber otherwise — so the
  // tone is graded against the sentence the same callout prints.
  const ingressName = `${firstApp.id}.example.test`
  const planted = await fetch(`${CF_SINK}/zones/zone-example/dns_records/batch`, {
    method: 'POST', headers: { authorization: 'Bearer cfat_devtoken', 'content-type': 'application/json' },
    body: JSON.stringify({ posts: [{ type: 'A', name: ingressName, content: '192.0.2.99', comment: `basecamp:app:${firstApp.id}` }] }),
  })
  check('an ingress record naming the wrong machine is planted at the stand-in', planted.ok, String(planted.status))
  await goto('/dns/')
  await until(`document.querySelector('#zone-stale')?.textContent ?? ''`, t => t.includes(ingressName),
    'an ingress record naming the wrong machine was never named on /dns/')
  const staleText = await text('#zone-stale')
  const staleTone = await evaluate(`document.querySelector('#zone-stale').closest('.alert').classList.contains('danger') ? 'danger' : 'warning'`)
  check('a stale ingress record is named, with the address it holds', staleText.includes('192.0.2.99'), staleText)
  check(`and its tone is the one its sentence calls for (${staleTone})`,
    staleTone === (staleText.includes('no online machine') ? 'danger' : 'warning'), `${staleTone}: ${staleText}`)
  await evaluate(`[...document.querySelectorAll('#edge-zones button')].find(b => b.textContent.includes('broken.test')).click()`)
  await until(`document.querySelector('#zone-error')?.textContent ?? ''`, t => t.includes('Invalid zone configuration'),
    'a zone the vendor refused did not show the vendor\'s reason')
  ok('a zone the vendor refused shows the vendor\'s reason')
  check('and the hostnames above it still render', (await text('#dns-rows')).includes('drive.example.test'))

  // ── /portal/:id/ → /portal/ ────────────────────────────────────────────
  // `Portal service 'null' not found` had no screen behind it (`FJS-1018`). The
  // detail page re-reads on `page.params.id`, and a client-side navigation
  // OUT of it is the one move that changes that value while the page is still
  // on screen, so the move is made the way a person makes it: the link, not
  // `goto`, which reloads and so never reaches it. The API's own log is the
  // witness — a 400 for an id-less call or a 404 for the string 'null'.
  console.log('\n  /portal/edge/ — leaving a detail page by its link')
  await goto('/portal/edge/')
  await until(`document.querySelector('h1')?.textContent.trim()`, v => !!v && v !== 'Checking…',
    'the appliance detail never rendered')
  const logMark = apiLog.length
  await evaluate(`document.querySelector('a.navlink[href="/portal/"]').click()`)
  await until(`location.pathname`, p => p === '/portal/', 'the back link never left the detail page')
  await sleep(1500)
  const afterLeaving = apiLog.slice(logMark)
  check('leaving the detail page asks the portal for no id-less appliance',
    !/portal\.get needs an appliance id|Portal service '(null|undefined)'/.test(afterLeaving),
    afterLeaving.split('\n').filter(l => /portal/i.test(l)).slice(0, 3).join(' | '))

  // ── /cloud-spend/ ──────────────────────────────────────────────────────
  console.log('\n  /cloud-spend/ — the inventory a bill would cover')
  await goto('/cloud-spend/')
  await until(`document.querySelectorAll('#spend-rows tbody tr').length`, n => n > 0,
    'the fleet table never rendered')
  const fleetRows = await evaluate(`document.querySelectorAll('#spend-rows tbody tr').length`)
  const providerTotal = await evaluate(`[...document.querySelectorAll('#spend-by-provider dd')]
    .reduce((n, dd) => n + Number(dd.textContent), 0)`)
  check('the provider tally sums to the fleet', providerTotal === fleetRows,
    `${providerTotal} tallied, ${fleetRows} rows`)
  check('and the money is a skeleton',
    await evaluate(`document.querySelectorAll('[aria-busy="true"] .skeleton').length`) > 0)
  check('with the spend adapter reporting its real state',
    (await text('#spend-status')).trim() === 'unconfigured', await text('#spend-status'))
  check('with no currency figure anywhere on it', !/[$£€]\s?\d/.test(await body()))

  // ── The counts are a PROJECTION, and the projection is scoped ─────────
  //
  // `view fleetByProvider` in db/schema.lite. Two things are asserted and only
  // the second needs this app: that the number on screen is the database's
  // answer rather than a tally of whatever page of servers the screen fetched,
  // and that the projection narrows to ONE workspace with no where-clause
  // written anywhere — not in the service, not on the screen. Tenancy is
  // declared once at the top of the schema and the parser gives a scoped view
  // a generated READ deny; `membershipClaim` resolves the claim per request.
  const activeWs = await evaluate(`localStorage.getItem('basecamp_workspace')`)
  const fleetApi = await apiGet('/fleet')
  const projected = (fleetApi.body?.data ?? []).reduce((n, r) => n + (r.servers ?? 0), 0)
  check('the total on screen is the projection, not a tally of the listed page',
    Number((await text('#spend-total')).trim()) === projected,
    `screen ${await text('#spend-total')}, projection ${projected}`)
  check('and the projection only carries this workspace',
    (fleetApi.body?.data ?? []).length > 0 &&
    (fleetApi.body?.data ?? []).every(r => r.workspaceId === activeWs),
    JSON.stringify(fleetApi.body?.data?.map(r => r.workspaceId)))

  // The other half, and the one a single-tenant app cannot ask. The seeded
  // owner is a member of every workspace, so the SAME principal asking the
  // SAME question about a different one gets a different answer — which is the
  // declared claim doing the narrowing, since nothing in the path writes a
  // filter.
  const wsList = await apiGet('/workspaces')
  const otherWs = (wsList.body?.data ?? []).find(w => w.id !== activeWs)
  check('the seeded owner belongs to more than one workspace', !!otherWs,
    JSON.stringify(wsList.body?.data?.map(w => w.id)))
  if (otherWs) {
    const otherFleet = await apiGet('/fleet', otherWs.id)
    check('the same principal asking about another workspace gets that one',
      (otherFleet.body?.data ?? []).length > 0 &&
      (otherFleet.body?.data ?? []).every(r => r.workspaceId === otherWs.id),
      JSON.stringify(otherFleet.body?.data?.map(r => r.workspaceId)))
  }

  // The negative control, and it is what separates *scoped by the membership
  // row* from *scoped by whatever the header said*. A workspace this caller is
  // not in must not answer rows, and the refusal has to be a status rather
  // than an empty list — an empty projection and a refused one look identical
  // to a reader counting rows.
  const strangerWs = await apiGet('/fleet', '00000000-0000-4000-8000-000000000000')
  check('a workspace the caller is not in is refused, not answered empty',
    strangerWs.status >= 400,
    `${strangerWs.status} ${JSON.stringify(strangerWs.body)?.slice(0, 120)}`)

  // ── /git-activity/ and /observability/ ─────────────────────────────────
  // Both report an adapter the test environment does not configure, and the
  // word they print comes from the portal's own ping — the same read
  // /admin/providers/ makes. A screen that hardcoded "not connected" would pass
  // an assertion on the text and be wrong the day one is wired.
  for (const [path, id, label] of [
    ['/git-activity/',   'git-status',           'git activity'],
    ['/observability/',  'observability-status', 'observability'],
  ]) {
    console.log(`\n  ${path}`)
    await goto(path)
    await until(`!!document.getElementById(${JSON.stringify(id)})`, v => v, `${label} never reported a status`)
    const status = await text(`#${id}`)
    check(`${label} reports the adapter's real state`, status.trim() === 'unconfigured', status)
    check('and shows a skeleton where the data would be',
      await evaluate(`document.querySelectorAll('[aria-busy="true"] .skeleton').length`) > 0)
  }

  // ── /admin/providers/ ───────────────────────────────────────────────────
  // Ten providers in two groups. The split is the SERVICE's (`hosted`), so an
  // adapter added to one list cannot go missing from the other.
  console.log('\n  /admin/providers/ — ten, in two kinds')
  await goto('/admin/providers/')
  await until(`document.querySelectorAll('#provider-tiles .card').length`, n => n > 0,
    'the appliance grid never rendered')
  const appliances = await evaluate(`document.querySelectorAll('#provider-tiles .card').length`)
  const hostedN    = await evaluate(`document.querySelectorAll('#hosted-tiles .card').length`)
  check('eight self-hosted appliances', appliances === 8, `saw ${appliances}`)
  check('and two hosted services', hostedN === 2, `saw ${hostedN}`)
  const hostedText = await text('#hosted-tiles')
  check('the hosted pair are the two the screens ask about',
    hostedText.includes('Edge & DNS') && hostedText.includes('Cloud spend'), hostedText.slice(0, 120))
  // The edge tile reads the workspace's ACCOUNT, connected on /dns/ above; the
  // spend tile beside it still has nothing behind it. Paired, so a tile that
  // said *set* for everything does not pass.
  const credentialOf = name => evaluate(`[...document.querySelectorAll('#hosted-tiles .card')]
    .find(c => c.textContent.includes(${JSON.stringify(name)}))?.querySelector('dd code')?.textContent.trim() ?? null`)
  check('the edge tile reads the connected account as its credential', await credentialOf('Edge & DNS') === 'set',
    await credentialOf('Edge & DNS'))
  check('and the spend tile, with nothing behind it, does not', await credentialOf('Cloud spend') === 'not set',
    await credentialOf('Cloud spend'))

  // ── A detail screen with no record ─────────────────────────────────────
  //
  // `FJS-968`. Every one of these screens used to answer with one of three
  // wrong things: `apps/[id]` said *App not found — it may have been deleted*
  // for ANY throw in load(), five rendered NOTHING at all when the row was
  // genuinely absent, and the same five rendered a failure as an alert with no
  // heading above it. Each state is asserted here PAIRED with the one it was
  // being confused with, because a component that gave one answer to
  // everything is exactly what was there before.
  //
  // It goes last: the failure case stops the API, and nothing after it could
  // read anything.
  console.log('\n  /apps/ — which project a row belongs to')
  const listedApp = (await apiGet('/apps')).body?.data?.[0]
  const listedWhere = `${listedApp?.environment?.project?.name} / ${listedApp?.environment?.name}`
  await goto('/apps/')
  const drawnWhere = await until(`document.querySelector('#app-rows td[data-col="_where"]')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''`,
    t => t.length > 0, 'the Apps list drew no project cell')
  check('an Apps row names its project and environment', drawnWhere === listedWhere, `${drawnWhere} · ${listedWhere}`)

  console.log('\n  a detail screen with no record')

  // GONE. A real id that is not in the database, over the real transport — so
  // this is the boundary answering, not a stub.
  await goto('/apps/00000000-0000-4000-8000-0000000000ff/')
  await until(`document.querySelector('h1')?.textContent ?? ''`, t => t.length > 0,
    'the missing-record screen rendered no heading at all')
  const goneHeading = (await text('h1')).trim()
  check('a record that is not there says so, in a heading',
    goneHeading === 'App not found', goneHeading)
  check('and says the two things it could be',
    (await body()).includes('deleted, or it belongs to another workspace'))
  // The pair. A screen that said this for every state would pass the two rows
  // above and be the bug this closed.
  check('with no failure alert beside it — nothing failed',
    await evaluate(`!document.getElementById('screen-error')`))
  check('and no retry button, because retrying cannot make it exist',
    !(await body()).includes('Try again'))

  // The control: the same screen, a real id, still renders the record. Without
  // it every row above passes against a detail screen that renders nothing.
  const realApp = await apiGet('/apps')
  const realId  = realApp.body?.data?.[0]?.id
  check('the same screen still opens a record that IS there', !!realId)
  await goto(`/apps/${realId}/`)
  await until(`document.getElementById('app-status') !== null`, v => v,
    'the app detail never rendered for a real id')
  check('and its heading is the record, not a state',
    (await text('h1')).trim() !== 'App not found', await text('h1'))

  // A hostname written from OUTSIDE the screen — not its own add button, which
  // reloads by itself — arrives with no reload. The listener that does it is one
  // declaration whose `const` spelling the compiler makes lazy, and read only
  // in teardown it registered at destroy (`FJS-1062`).
  const liveHost = 'live.example.test'
  // On the Domains tab: this app already has a primary hostname from the /dns/
  // section above, so a second one is listed there and nowhere on the overview.
  await evaluate(`[...document.querySelectorAll('#app-tabs [role=tab]')].find(b => b.textContent.trim() === 'domains').click()`)
  await until(`!!document.getElementById('domain-list')`, v => v, 'the domains tab never opened')
  const madeLive = await apiPost('/domains', { appId: realId, hostname: liveHost, isPrimary: false })
  check('a hostname written behind the open screen was accepted', madeLive.status < 300,
    JSON.stringify(madeLive).slice(0, 200))
  const liveSeen = await until(`document.body.textContent.includes(${JSON.stringify(liveHost)})`, v => v,
    'the hostname never appeared', 8_000).catch(() => false)
  check('and the open app screen shows it without a reload', !!liveSeen)

  // The ingress name card: the seeded workspace has no ingress zone, so an App
  // with the switch on is `waiting`; the switch patches the row and the card
  // follows the answer.
  await until(`!!document.getElementById('ingress-name')`, v => v, 'the ingress name card never rendered')
  check('the domains tab shows the ingress name card, waiting on the workspace zone',
    (await text('#ingress-name')).includes('answers once'), (await text('#ingress-name')).slice(0, 200))
  await evaluate(`document.querySelector('#ingress-name-switch').click()`)
  await until(`document.getElementById('ingress-name')?.textContent.includes('not published')`, v => v,
    'the card never turned off', 8_000)
  check('turning the switch off patches the row',
    (await apiGet(`/apps/${realId}`)).body?.isIngressNamePublished === false)
  await evaluate(`document.querySelector('#ingress-name-switch').click()`)
  await until(`document.getElementById('ingress-name')?.textContent.includes('answers once')`, v => v,
    'the card never came back on', 8_000)
  check('and on again patches it back',
    (await apiGet(`/apps/${realId}`)).body?.isIngressNamePublished === true)

  // ─── The edit surfaces ─────────────────────────────────────────────────
  // Four screens take their form from the resource file's markup half, and
  // what the schema says about each column is the whole of what decides the
  // box: `@immutable` frozen on an edit and writable on a create, `@system`
  // never offered. Every check changes a value and reads it back through the
  // API, because a drawer that closes on a refused save looks like a pass.
  console.log('\n  the edit surfaces — each model\'s default form')

  const typeIn = (sel, v) => evaluate(`
    (() => { const el = document.querySelector(${JSON.stringify(sel)})
             if (!el) throw new Error('no ' + ${JSON.stringify(sel)})
             el.value = ${JSON.stringify(v)}
             el.dispatchEvent(new Event('input',  { bubbles: true }))
             el.dispatchEvent(new Event('change', { bubbles: true }))
             return true })()`)
  const frozen  = sel => evaluate(`!!document.querySelector(${JSON.stringify(sel)})?.disabled`)
  const present = sel => evaluate(`!!document.querySelector(${JSON.stringify(sel)})`)
  const clickText = (scope, label) => evaluate(`
    (() => { const b = [...document.querySelectorAll(${JSON.stringify(scope + ' button')})]
               .find(b => b.textContent.trim() === ${JSON.stringify(label)})
             if (!b) throw new Error('no button "' + ${JSON.stringify(label)} + '" in ' + ${JSON.stringify(scope)})
             b.click(); return true })()`)
  // `data-confirm` stops the first click and asks; the panel's last button is
  // the one that lets it through.
  const confirmIt = async () => {
    await until(`!!document.querySelector('[role=dialog][aria-modal=false]')`, v => v, 'no confirmation was asked')
    await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  }

  // App — the drawer, and what the schema froze.
  await goto(`/apps/${realId}/`)
  await until(`!!document.getElementById('app-breadcrumb')`, v => v, 'the app screen never rendered')
  check('an app names its project and its environment above it',
    await evaluate(`document.querySelectorAll('#app-breadcrumb a').length`) === 2)
  await click('#app-more')
  await until(`!!document.getElementById('app-edit')`, v => v, 'the app menu never opened')
  await click('#app-edit')
  await until(`!!document.getElementById('app-edit-save')`, v => v, 'the app form never opened')
  check('an app\'s address is shown frozen on an edit', await frozen('dialog[open] [name=slug]'))
  check('and so is the environment it lives in', await frozen('dialog[open] [name=environmentId]'))
  // The live picker reads a name; the frozen one read the raw key (`FJS-1542`).
  await until(`document.querySelector('dialog[open] [name=environmentId]')?.value ?? ''`,
    v => v && !/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(v), 'the frozen environment still reads as its key')
  check('and it reads the environment\'s name rather than its key',
    !/^[0-9a-f]{8}-/.test(await evaluate(`document.querySelector('dialog[open] [name=environmentId]')?.value ?? ''`)))
  check('and the status the machine reports is not offered at all',
    !(await present('dialog[open] [name=status]')))
  await typeIn('dialog[open] [name=name]', 'web-edited')
  // The host port is the machine's pick, and with a hostname it is not the
  // address, so the form withholds it (FJS-D1557, FJS-D930); the container
  // port is the app's own and stays offered.
  check('and the host port is withheld from an app that has a hostname', !(await present('dialog[open] [name=port]')))
  await typeIn('dialog[open] [name=containerPort]', '3100')
  await click('#app-edit-save')
  await until(`document.querySelector('h1')?.textContent.includes('web-edited')`, v => v,
    'the app heading never took the new name')
  const appAfter = (await apiGet(`/apps/${realId}`)).body
  check('and the save reached the row', appAfter?.name === 'web-edited' && appAfter?.containerPort === 3100,
    JSON.stringify({ name: appAfter?.name, containerPort: appAfter?.containerPort }))

  // Environment — rename, and a variable edited where it stands.
  const envId = appAfter?.environmentId
  await goto(`/environments/${envId}/`)
  await until(`!!document.getElementById('env-edit')`, v => v, 'the environment screen never rendered')
  await click('#env-edit')
  await until(`!!document.getElementById('env-edit-save')`, v => v, 'the environment form never opened')
  check('an environment\'s project is frozen on an edit', await frozen('dialog[open] [name=projectId]'))
  await typeIn('dialog[open] [name=name]', 'Production edited')
  await click('#env-edit-save')
  await until(`document.querySelector('h1')?.textContent.includes('Production edited')`, v => v,
    'the environment heading never took the new name')
  ok('an environment is renamed from its own screen')

  await typeIn('#var-key', 'SCREENS_PROBE')
  await typeIn('#var-value', 'first')
  await clickText('form.card', 'Set variable')
  await until(`document.getElementById('var-rows')?.textContent.includes('SCREENS_PROBE')`, v => v,
    'the variable never appeared')
  check('the emptied form is not marked invalid after a variable is added', await evaluate(`
    ['var-key', 'var-value'].every(id => { const el = document.getElementById(id); return el.value === '' && !el.matches(':user-invalid') })`))
  await clickText('#var-rows tr[data-key=SCREENS_PROBE]', 'Edit')
  await until(`!!document.getElementById('var-edit-SCREENS_PROBE')`, v => v, 'the value never became editable')
  check('the value, Cancel and Save sit on one line', await evaluate(`(() => {
    const form = document.getElementById('var-edit-SCREENS_PROBE').closest('form')
    const mid  = [...form.querySelectorAll('input, button')].map(el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2 })
    return mid.length === 3 && Math.max(...mid) - Math.min(...mid) < 3 })()`))
  if (process.env.FRONTIER_SHOT) await shoot('edit')
  await typeIn('#var-edit-SCREENS_PROBE', 'second')
  await clickText('#var-rows tr[data-key=SCREENS_PROBE]', 'Save')
  await until(`document.getElementById('var-rows')?.textContent.includes('second')`, v => v,
    'the edited value never showed')
  const envVars = (await apiGet(`/variables?environmentId=${envId}&appId=null`)).body
  check('a variable edited in place is the one stored',
    envVars?.data?.find(v => v.key === 'SCREENS_PROBE')?.value === 'second')
  await clickText('#var-rows tr[data-key=SCREENS_PROBE]', 'Add note')
  await until(`!!document.getElementById('var-note-SCREENS_PROBE')`, v => v, 'the note never became editable')
  await typeIn('#var-note-SCREENS_PROBE', 'from the ops account')
  await clickText('#var-rows tr[data-key=SCREENS_PROBE]', 'Save note')
  await until(`document.querySelector('#var-rows tr[data-key=SCREENS_PROBE] [data-notes]')?.textContent ?? ''`,
    t => t.includes('from the ops account'), 'the note never showed under its key')
  const noted = (await apiGet(`/variables?environmentId=${envId}&appId=null`)).body?.data?.find(v => v.key === 'SCREENS_PROBE')
  check('a note is stored beside the value and leaves it alone',
    noted?.notes === 'from the ops account' && noted?.value === 'second', JSON.stringify(noted))

  // The search: fuzzy over keys, plain values and notes, never a secret's value.
  await typeIn('#var-key', 'SCREENS_TOKEN')
  await typeIn('#var-value', 'hunter-zebra')
  await click('#var-secret')
  await clickText('form.card', 'Set variable')
  await until(`!!document.querySelector('#var-rows tr[data-key=SCREENS_TOKEN]')`, v => v, 'the secret never appeared')
  await clickText('#var-rows tr[data-key=SCREENS_TOKEN]', 'Reveal')
  await until(`document.querySelector('#var-rows [data-revealed]')?.textContent ?? ''`, t => t === 'hunter-zebra', 'the secret never revealed')
  const found = async q => {
    await typeIn('#var-search', q)
    await sleep(150)
    return (await evaluate(`[...document.querySelectorAll('#var-rows tr[data-key]')].map(tr => tr.dataset.key).join(' ')`))
  }
  const hits = {}
  for (const q of ['scrprobe', 'second', 'ops account', 'token', 'hunter-zebra', '']) hits[q] = await found(q)
  check('variables are found by a loose key, a plain value and a note',
    ['scrprobe', 'second', 'ops account'].every(q => hits[q] === 'SCREENS_PROBE'), JSON.stringify(hits))
  check('a secret is found by its key and never by its value, revealed or not',
    hits.token === 'SCREENS_TOKEN' && hits['hunter-zebra'] === '', JSON.stringify(hits))
  check('and an empty search lists them all again', hits[''].split(' ').length >= 2, hits[''])
  if (process.env.FRONTIER_SHOT) { await found('scr'); await shoot('search'); await found('') }

  // Job — the create form may choose what the edit form freezes.
  await goto('/jobs/')
  await until(`!!document.getElementById('job-new')`, v => v, 'the jobs screen never rendered')
  await click('#job-new')
  await until(`!!document.getElementById('job-create-save')`, v => v, 'the job form never opened')
  check('a new job may choose its kind', !(await frozen('dialog[open] [name=kind]')))
  check('and is not offered a state — it is born pending', !(await present('dialog[open] [name=status]')))
  await typeIn('dialog[open] [name=name]', 'Screens probe')
  await typeIn('dialog[open] [name=kind]', 'scheduled')
  await typeIn('dialog[open] [name=cronExpression]', '*/5 * * * *')
  await click('#job-create-save')
  await until(`document.getElementById('job-rows')?.textContent.includes('Screens probe')`, v => v,
    'the new job never appeared in the list')
  const probe = (await apiGet('/jobs')).body?.data?.find(j => j.name === 'Screens probe')
  check('and it was made the kind that was chosen', probe?.kind === 'scheduled', probe?.kind)

  await goto(`/jobs/${probe?.id}/`)
  await until(`!!document.getElementById('job-edit')`, v => v, 'the job screen never rendered')
  await click('#job-edit')
  await until(`!!document.getElementById('job-edit-save')`, v => v, 'the job edit form never opened')
  check('the same column is frozen once the job exists', await frozen('dialog[open] [name=kind]'))
  await typeIn('dialog[open] [name=cronExpression]', '0 * * * *')
  await click('#job-edit-save')
  await until(`document.body.textContent.includes('0 * * * *')`, v => v, 'the new schedule never showed')
  ok('a job\'s schedule is edited from its screen')

  await click('#job-delete')
  await confirmIt()
  await until(`location.pathname`, p => p === '/jobs/', 'deleting the job never left its screen')
  check('and a deleted job is gone from the list',
    !(await apiGet('/jobs')).body?.data?.some(j => j.id === probe?.id))

  // Alert rule — the column the old form never had.
  await goto('/alerts/')
  await until(`!!document.getElementById('alert-list')`, v => v, 'the alerts screen never rendered')
  await clickText('#alert-list', 'Edit')
  await until(`!!document.querySelector('[id^=alert-edit-save-]')`, v => v, 'the rule form never opened')
  await typeIn('#alert-list [name=description]', 'Pages the on-call when it holds')
  await evaluate(`document.querySelector('[id^=alert-edit-save-]').click()`)
  await until(`document.getElementById('alert-list')?.textContent.includes('Pages the on-call')`, v => v,
    'the description never showed on the card')
  ok('an alert rule is edited, description included')

  // Deleting from a watched screen: the delete's own push empties the record
  // under the handler, which is how the job screen above once deleted the row
  // and then stayed where it was.
  await goto(`/apps/${realId}/`)
  await until(`!!document.getElementById('app-more')`, v => v, 'the app screen never rendered')
  await click('#app-more')
  await until(`!!document.getElementById('app-delete')`, v => v, 'the app menu never opened')
  await click('#app-delete')
  await confirmIt()
  await until(`location.pathname`, p => p === `/environments/${envId}/`,
    'deleting the app never landed on its environment')
  check('an app deleted from its menu lands on the environment it was in, and is gone',
    (await apiGet(`/apps/${realId}`)).status === 404)

  // ─── Account: two-step sign-in, and a forgotten password ───────────────
  // Both walk the whole loop a person does. The code is computed from the
  // secret the screen showed, which is what an authenticator does; the reset
  // link is read from the API's log, which is where it goes with no mailer.
  console.log('\n  your account — two-step sign-in, and a forgotten password')
  await goto('/settings/')
  await until(`document.getElementById('settings-totp')?.dataset.totpState`, v => v === 'off',
    'the two-step card never said off')
  await fill({ 'totp-password': PASSWORD })
  await click('#totp-enable')
  const secret = await until(`document.getElementById('totp-secret')?.textContent.trim()`, v => v,
    'setting up never showed a secret')
  await fill({ 'totp-code': totp(secret, new Date()) })
  await click('#totp-confirm')
  const codes = await until(`document.querySelectorAll('#recovery-codes [data-recovery-code]').length`, n => n > 0,
    'confirming never showed the recovery codes')
  check('confirming a code from the secret turns it on, and shows ten recovery codes', codes === 10, `saw ${codes}`)
  await click('#recovery-done')
  const remaining = await until(`document.getElementById('totp-remaining')?.textContent.trim()`, v => v,
    'the on state never rendered')
  check('and the card counts them', remaining === '10', remaining)
  // With the factor on, confirming the session takes the code beside the password.
  await fill({ 'totp-password': PASSWORD, 'totp-sudo-code': totp(secret, new Date()) })
  await click('#totp-disable')
  await confirmIt()
  await until(`document.getElementById('settings-totp')?.dataset.totpState`, v => v === 'off',
    'turning it off never came back off')
  ok('and turning it off, with the password and a code, puts it back')

  // ─── The hub requires an authenticator of owners ───────────────────────
  // The seeded owner has none again, so with the switch on the next sign-in is
  // a session held to enrollment (`FJS-D1008`), and every screen but this one
  // would be a wall of 403s.
  console.log('\n  /hub/settings/ — an authenticator required of owners')
  await goto('/hub/settings/')
  await until(`!!document.getElementById('cfg-2fa')`, v => v, 'the 2FA switch never rendered')
  await click('#cfg-2fa')
  await click('#save-settings')
  await until(`document.body.textContent`, t => t.includes('Settings saved'), 'switching 2FA on never saved')
  await evaluate(`localStorage.removeItem('basecamp_token')`)
  await goto('/login/')
  await until(`!!document.getElementById('email')`, v => v, 'the sign-in form never rendered')
  await fill({ email: EMAIL, password: PASSWORD })
  await evaluate(`document.querySelector('button[type=submit]').click()`)
  await until(`location.pathname`, p => p === '/settings/', 'a held sign-in never landed on /settings/')
  await until(`!!document.getElementById('enrollment-required')`, v => v, 'the screen never said why')
  check('a held sign-in lands on the authenticator card alone',
    !(await present('#settings-profile')) && await present('#settings-totp'))
  const followLink = href => evaluate(`(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(href)}; document.body.append(a); a.click(); a.remove() })()`)
  await followLink('/servers/')
  await sleep(800)
  check('and a link elsewhere is sent back to it', await evaluate(`location.pathname`) === '/settings/',
    await evaluate(`location.pathname`))
  await goto('/')
  await until(`location.pathname`, p => p !== '/', 'a reload while held never settled')
  await until(`!!document.getElementById('enrollment-required')`, v => v,
    `a reload while held did not stay held, at ${await evaluate('location.pathname')}`)
  ok('and a reload while held stays held, on /settings/')

  await until(`document.getElementById('settings-totp')?.dataset.totpState`, v => v === 'off',
    'the held two-step card never said off')
  await fill({ 'totp-password': PASSWORD })
  await click('#totp-enable')
  const heldSecret = await until(`document.getElementById('totp-secret')?.textContent.trim()`, v => v,
    'a held session never got a secret')
  await fill({ 'totp-code': totp(heldSecret, new Date()) })
  await click('#totp-confirm')
  await until(`document.querySelectorAll('#recovery-codes [data-recovery-code]').length`, n => n > 0,
    'confirming while held never showed the recovery codes')
  await until(`!!document.getElementById('settings-profile')`, v => v, 'confirming never released the screen')
  check('confirming ends the hold: the rest of the screen opens, the codes still on it',
    !(await present('#enrollment-required')) && await present('#recovery-codes'))
  await click('#recovery-done')
  await followLink('/servers/')
  await until(`location.pathname`, p => p === '/servers/', 'the released session still could not leave')
  check('and the workspace was loaded behind it',
    !!(await evaluate(`localStorage.getItem('basecamp_workspace')`)))

  // Off again, in the order the hub allows: the switch, then the factor.
  await goto('/hub/settings/')
  await until(`document.getElementById('cfg-2fa')?.checked`, v => v === true, 'the 2FA switch did not stay on')
  await click('#cfg-2fa')
  await click('#save-settings')
  await until(`document.body.textContent`, t => t.includes('Settings saved'), 'switching 2FA off never saved')
  await goto('/settings/')
  await until(`document.getElementById('settings-totp')?.dataset.totpState`, v => v === 'on',
    'the two-step card never said on')
  await fill({ 'totp-password': PASSWORD, 'totp-sudo-code': totp(heldSecret, new Date()) })
  await click('#totp-disable')
  await confirmIt()
  await until(`document.getElementById('settings-totp')?.dataset.totpState`, v => v === 'off',
    'turning the held enrollment off never came back off')
  ok('and with the switch off the factor comes off again')

  // Forgot password. Open while signed in, as the mail's link must be.
  await goto('/reset-password/')
  await until(`!!document.getElementById('reset-email')`, v => v, 'the reset request form never rendered')
  await fill({ 'reset-email': EMAIL })
  await click('#reset-send')
  await until(`!!document.getElementById('reset-sent')`, v => v, 'sending never confirmed')
  check('asking for a link answers without saying whether the address exists',
    /If .* is a Basecamp account/.test(await text('#reset-sent')))
  const link = await (async () => {
    for (let i = 0; i < 40; i++) {
      const m = apiLog.match(/reset your password link for \S+: (\S+)/)
      if (m) return m[1]
      await sleep(250)
    }
    return null
  })()
  check('with no mailer, the API logs the link rather than dropping it', !!link, apiLog.slice(-300))
  if (link) {
    const url = new URL(link)
    check('the link points at this app\'s reset screen', url.pathname === '/reset-password/', link)
    await goto(url.pathname + url.search + url.hash)
    await until(`!!document.getElementById('reset-password')`, v => v, 'the new-password form never rendered')
    await fill({ 'reset-password': PASSWORD, 'reset-confirm': PASSWORD })
    await click('#reset-submit')
    await until(`location.pathname`, p => p === '/login/', 'a reset never landed on sign-in')
    ok('a new password from the link lands on sign-in')
    check('where the form offers the way back here', await present('#forgot-password'))
    await goto(url.pathname + url.search + url.hash)
    await until(`!!document.getElementById('reset-password')`, v => v, 'the form never rendered twice')
    await fill({ 'reset-password': PASSWORD, 'reset-confirm': PASSWORD })
    await click('#reset-submit')
    await until(`document.body.textContent`, t => /expired or was already used/.test(t),
      'a spent link was not refused in words')
    ok('and the same link a second time is refused, saying why')

    // The reset signed every session out. Back in, for what follows.
    await goto('/login/')
    await until(`!!document.getElementById('email')`, v => v, 'the sign-in form never rendered')
    await fill({ email: EMAIL, password: PASSWORD })
    await evaluate(`document.querySelector('button[type=submit]').click()`)
    await until(`location.pathname`, p => p === '/', 'signing in with the new password never landed')
    ok('and the new password signs in')
  }

  // ─── Account: a new email address ──────────────────────────────────────
  // Moved and then moved back, so every section below still signs in as the
  // seeded owner. The link is read from the API's log, as the reset's is; the
  // address in the pattern is what tells this link from an earlier one.
  console.log('\n  your account — a new email address')
  const linkFor = async (address) => {
    const re = new RegExp(`verify your email link for ${address.replace(/[.+]/g, '\\$&')}: (\\S+)`)
    for (let i = 0; i < 40; i++) {
      const m = apiLog.match(re)
      if (m) return m[1]
      await sleep(250)
    }
    return null
  }
  const moveEmail = async (from, to) => {
    await goto('/settings/')
    await until(`!!document.getElementById('email-new')`, v => v, 'the change-email form never rendered')
    await evaluate(`document.getElementById('change-email').open = true`)
    await fill({ 'email-new': to, 'email-password': PASSWORD })
    await click('#email-change-submit')
    await until(`document.getElementById('email-change-sent')?.textContent ?? ''`, t => t.includes(to),
      'asking for the change never said where the link went')
    check(`asking to move to ${to} leaves the account on ${from} until the link is opened`,
      (await text('#settings-profile')).includes(from))
    const link = await linkFor(to)
    check('the link is logged with no mailer, addressed to the NEW address', !!link, apiLog.slice(-300))
    if (!link) return false
    const url = new URL(link)
    await goto(url.pathname + url.search + url.hash)
    await until(`document.getElementById('verify-email')?.dataset.state`, s => s && s !== 'working',
      'the verify page never settled')
    check('opening it lands on the verify page, done',
      (await evaluate(`document.getElementById('verify-email').dataset.state`)) === 'done',
      await text('#verify-email'))
    await goto('/settings/')
    await until(`document.getElementById('settings-profile')?.textContent ?? ''`, t => t.includes(to),
      `settings never showed ${to} after the link`)
    ok(`and the account answers to ${to} afterwards, still signed in`)
    return true
  }
  const MOVED = 'sam.moved@example.com'
  if (await moveEmail(EMAIL, MOVED)) {
    await fill({ 'email-new': EMAIL.toUpperCase(), 'email-password': 'not-the-password' })
    await evaluate(`document.getElementById('change-email').open = true`)
    await click('#email-change-submit')
    await until(`document.getElementById('email-change-error')?.textContent ?? ''`, t => t.length > 0,
      'a wrong password was not refused on screen')
    check('a wrong password is refused and the session that typed it survives',
      (await evaluate(`location.pathname`)) === '/settings/')
    await moveEmail(MOVED, EMAIL)
  }

  // ─── Flags, secrets, recipes, channels — the writes each screen lacked ──
  // Each changes a value on screen and reads the row back through the API.
  console.log('\n  flags, secrets, recipes and channels — edits and rotations')
  const byLabel = label => evaluate(`
    (() => { const b = document.querySelector('[aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']')
             if (!b) throw new Error('no control labelled ' + ${JSON.stringify(label)})
             b.click(); return true })()`)
  const pickIn = (sel, v) => evaluate(`
    (() => { const el = document.querySelector(${JSON.stringify(sel)})
             if (!el) throw new Error('no ' + ${JSON.stringify(sel)})
             el.value = ${JSON.stringify(v)}
             el.dispatchEvent(new Event('input',  { bubbles: true }))
             el.dispatchEvent(new Event('change', { bubbles: true }))
             return el.value })()`)
  // A relation picker is a Combobox, whose `[name]` is its TEXT box: `pickIn`
  // there types the id as a search, the list reads *No options* and nothing
  // is picked (`FJS-3477`). It is opened and its row clicked instead — matched
  // whole, since seeded names share prefixes and the first partial match is
  // another row.
  const choose = async (sel, label) => {
    const row = `[...(document.querySelector(${JSON.stringify(sel)})?.closest('.fjs-combobox')?.querySelectorAll('[role=option]') ?? [])]
                   .find(o => o.textContent.trim() === ${JSON.stringify(label)})`
    await evaluate(`document.querySelector(${JSON.stringify(sel)})?.focus()`)
    await until(`!!${row}`, v => v, `${sel} never offered ${label}`)
    await evaluate(`${row}.click()`)
  }

  // Flags — a variant flag can be made at all, which the create form could
  // not do: the service needs two variants and there was nowhere to type one.
  await goto('/flags/')
  await until(`!!document.getElementById('new-flag')`, v => v, 'the flags screen never rendered')
  await click('#new-flag')
  await until(`!!document.getElementById('key')`, v => v, 'the new-flag form never opened')
  await typeIn('#key', 'drive-variant')
  await pickIn('#type', 'variant')
  await until(`!!document.getElementById('new-variant-add')`, v => v, 'choosing variant never offered a variants editor')
  await click('#new-variant-add'); await click('#new-variant-add')
  await until(`document.querySelectorAll('[data-variant-row]').length`, n => n === 2, 'two variant rows never appeared')
  await typeIn('#new-variant-key-0', 'a'); await typeIn('#new-variant-weight-0', '50')
  await typeIn('#new-variant-key-1', 'b'); await typeIn('#new-variant-weight-1', '50')
  await typeIn('#rollout', '40')
  await evaluate(`document.querySelector('#key').form.requestSubmit()`)
  const flagRow = await (async () => {
    for (let i = 0; i < 40; i++) {
      const f = (await apiGet('/flags')).body?.data?.find(f => f.key === 'drive-variant')
      if (f) return f
      await sleep(250)
    }
    return null
  })()
  check('a variant flag is created with its variants and its rollout',
    flagRow?.variants?.length === 2 && flagRow?.rollout === 40, JSON.stringify(flagRow)?.slice(0, 200))

  await until(`!!document.querySelector('[aria-label="Edit drive-variant"]')`, v => v, 'the new flag never listed')
  await byLabel('Edit drive-variant')
  await until(`!!document.getElementById('flag-edit-save')`, v => v, 'the flag edit drawer never opened')
  await typeIn('#edit-rollout', '70')
  await typeIn('#edit-variant-weight-0', '60'); await typeIn('#edit-variant-weight-1', '40')
  await click('#flag-edit-save')
  await until(`!document.getElementById('flag-edit-save')`, v => v, 'the flag edit never closed')
  const flagEdited = (await apiGet(`/flags/${flagRow?.id}`)).body
  check('its rollout and weights are edited from the drawer',
    flagEdited?.rollout === 70 && flagEdited?.variants?.map(v => v.weight).join() === '60,40',
    JSON.stringify({ r: flagEdited?.rollout, v: flagEdited?.variants }))

  await clickText('#flag-list .card:has([aria-label="Edit drive-variant"])', 'Environments')
  const envSel = `#env-${flagRow?.id}`
  await until(`document.querySelectorAll('${envSel} option').length`, n => n > 1, 'the override picker never filled')
  const envOption = await evaluate(`[...document.querySelectorAll('${envSel} option')].find(o => o.value)?.textContent ?? ''`)
  check('an environment is named with its project', envOption.includes(' / '), envOption)
  const envPicked = await evaluate(`[...document.querySelectorAll('${envSel} option')].find(o => o.value).value`)
  await pickIn(envSel, envPicked)
  await clickText('#flag-list .card:has([aria-label="Edit drive-variant"])', 'Force off here')
  await until(`!!document.querySelector('#pin-${flagRow?.id}-${envPicked}')`, v => v, 'the forced-off override never listed')
  await pickIn(`#pin-${flagRow?.id}-${envPicked}`, 'b')
  const pinned = await (async () => {
    for (let i = 0; i < 40; i++) {
      const o = (await apiGet(`/flags/${flagRow?.id}`)).body?.overrides?.[0]
      if (o?.variantKey === 'b') return o
      await sleep(250)
    }
    return (await apiGet(`/flags/${flagRow?.id}`)).body?.overrides?.[0]
  })()
  check('an environment can be forced off, and a variant pinned there without turning it back on',
    pinned?.isEnabled === false && pinned?.variantKey === 'b', JSON.stringify(pinned)?.slice(0, 160))

  // Secrets — rotated in place: the same row, so nothing that holds its id
  // has to be told, and unverified until tested again.
  await goto('/secrets/')
  await until(`!!document.querySelector('[aria-label^="Rotate "]')`, v => v, 'no secret offers a rotation')
  const secretsBefore = (await apiGet('/secrets')).body?.data ?? []
  const verifiedOne = secretsBefore.find(x => x.verifiedAt && x.kind === 'sshKey')
  await byLabel(`Rotate ${verifiedOne?.name}`)
  await until(`!!document.getElementById('value-privateKey')`, v => v, 'the rotate drawer never opened')
  await typeIn('#value-privateKey', 'ssh-ed25519 AAAAC3NzaC1ROTATED')
  await click('#rotate-save')
  await until(`!document.getElementById('rotate-save')`, v => v, 'the rotation never closed')
  const rotated = (await apiGet(`/secrets/${verifiedOne?.id}`)).body
  check('a secret is rotated in place, and is unverified until tested',
    rotated?.id === verifiedOne?.id && rotated?.verifiedAt === null && rotated?.version > verifiedOne?.version,
    JSON.stringify({ v: rotated?.verifiedAt, before: verifiedOne?.version, after: rotated?.version }))

  // Recipes — the author's four columns and none of the run job's.
  await goto('/recipes/')
  await until(`!!document.getElementById('recipe-list')`, v => v, 'the recipes screen never rendered')
  const ran = (await apiGet('/recipes')).body?.data?.find(r => r.runCount > 0)
  await byLabel(`Run ${ran?.name}`).catch(() => {})
  // That opened a confirmation; nothing is run by this drive.
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .btn.ghost')?.click()`)
  await clickText(`#recipe-list .card:has([aria-label="Run ${ran?.name}"])`, 'Script and history')
  await until(`document.querySelectorAll('#recipe-runs a[href^="/servers/"]').length`, n => n > 0,
    'a run never linked to its machine')
  ok('each run links to the machine it ran on')
  await click('#recipe-edit')
  await until(`!!document.querySelector('#recipe-edit-save')`, v => v, 'the recipe drawer never opened')
  check('the recipe drawer offers a timeout', await present('dialog[open] [name=timeoutSeconds]'))
  check('and not the run counters', !(await present('dialog[open] [name=runCount]')) && !(await present('dialog[open] [name=lastRunAt]')))
  await typeIn('dialog[open] [name=timeoutSeconds]', '120')
  await click('#recipe-edit-save')
  await until(`!document.querySelector('#recipe-edit-save')`, v => v, 'the recipe drawer never closed')
  check('a recipe\'s timeout is edited', (await apiGet(`/recipes/${ran?.id}`)).body?.timeoutSeconds === 120)

  // Channels — edited, the credential rotated behind the SAME secret, and the
  // rules that deliver through one listed.
  await goto('/channels/')
  await until(`!!document.getElementById('channel-rows')`, v => v, 'the channels screen never rendered')
  const chans = (await apiGet('/notificationChannels')).body?.data ?? []
  // The seed picks each workspace's kinds at random, so whichever carries a
  // credential — one already stored, or a kind that takes one.
  const slackCh = chans.find(c => c.secretId) ?? chans.find(c => ['slack', 'webhook', 'pagerduty'].includes(c.kind))
  await byLabel(`Edit ${slackCh?.name}`)
  await until(`!!document.getElementById('channel-edit-save')`, v => v, 'the channel drawer never opened')
  await typeIn('#edit-name', `${slackCh?.name} ops`)
  await typeIn('#edit-secret', 'rotated-credential-value')
  await click('#channel-edit-save')
  await until(`!document.getElementById('channel-edit-save')`, v => v, 'the channel drawer never closed')
  const chAfter = (await apiGet(`/notificationChannels/${slackCh?.id}`)).body
  check('a channel is renamed from its drawer', chAfter?.name === `${slackCh?.name} ops`, chAfter?.name)
  if (slackCh?.secretId) {
    const chSecret = (await apiGet(`/secrets/${slackCh.secretId}`)).body
    check('and its credential is rotated behind the same secret', chAfter?.secretId === slackCh.secretId && chSecret?.verifiedAt === null,
      JSON.stringify({ same: chAfter?.secretId === slackCh.secretId, verified: chSecret?.verifiedAt }))
  } else {
    check('and a channel that held no credential is given one', !!chAfter?.secretId, JSON.stringify(chAfter?.secretId))
  }
  const ruled = chans.find(c => c.rule_count > 0)
  if (ruled) {
    await byLabel(`Rules delivering through ${ruled.id === slackCh?.id ? `${slackCh.name} ops` : ruled.name}`)
    const listed = await until(`document.querySelectorAll('#rules-${ruled.id} li').length`, n => n > 0,
      'the rules never listed').catch(() => 0)
    check('the rules that deliver through a channel are listed', listed === ruled.rule_count, `${listed} of ${ruled.rule_count}`)
  } else bad('the seed has a rule delivering through a channel')

  // ─── Workspace, and a key a bot owns ───────────────────────────────────
  console.log('\n  the workspace itself, and a key for a bot')
  const homeWs = await evaluate(`localStorage.getItem('basecamp_workspace')`)
  await goto('/admin/workspace/')
  await until(`!!document.getElementById('ws-name')`, v => v, 'the workspace screen never rendered')
  const wsName = await evaluate(`document.getElementById('ws-name').value`)
  await typeIn('#ws-name', `${wsName} renamed`)
  await click('#ws-save')
  const renamed = await (async () => {
    for (let i = 0; i < 40; i++) {
      const w = (await apiGet(`/workspaces/${homeWs}`)).body
      if (w?.name === `${wsName} renamed`) return w
      await sleep(250)
    }
    return null
  })()
  check('the workspace is renamed from its admin screen', !!renamed)
  // The screen settles on the saved row before it is edited again: the save
  // resets the draft from the answer, and a keystroke before that is lost.
  // Save is disabled while the call is in flight too, so `disabled` cannot tell
  // in flight from settled and a click on it is dropped; the toast is raised
  // after the reload, just before busy clears.
  await until(`[...document.querySelectorAll('.toast-stack .toast')]
    .some(t => t.textContent.includes('Workspace saved'))`, v => v === true, 'the rename never settled')
  await until(`document.getElementById('ws-save')?.disabled`, v => v === true, 'the rename never settled')
  await typeIn('#ws-name', wsName)
  await until(`document.getElementById('ws-save')?.disabled`, v => v === false, 'the name typed back never enabled Save')
  await click('#ws-save')
  await until(`document.getElementById('ws-save')?.disabled && document.getElementById('ws-name')?.value
    || document.getElementById('workspace-error')?.textContent`,
    v => v === wsName, 'renaming back never settled')

  await typeIn('#ws-new-name', 'Drive scratch')
  await click('#ws-create')
  await until(`location.pathname === '/' || document.getElementById('workspace-error')?.textContent || location.pathname`,
    v => v === true, 'creating a workspace never landed home')
  const scratchWs = await until(`localStorage.getItem('basecamp_workspace')`, v => v && v !== homeWs,
    'the new workspace was never switched to')
  const scratchRow = (await apiGet('/workspaces')).body?.data?.find(w => w.id === scratchWs)
  check('a new workspace is made, and is the one you are in', scratchRow?.name === 'Drive scratch', JSON.stringify(scratchRow?.name))
  await goto('/admin/workspace/')
  await until(`document.getElementById('ws-name')?.value`, v => v === 'Drive scratch', 'the scratch workspace never loaded')
  check('deleting is refused until the name is typed', await evaluate(`document.getElementById('ws-delete').disabled`))
  await typeIn('#ws-delete-confirm', 'Drive scratch')
  await click('#ws-delete')
  await until(`localStorage.getItem('basecamp_workspace')`, v => v !== scratchWs, 'deleting never moved off the workspace')
  check('and typing it deletes it', !(await apiGet('/workspaces')).body?.data?.some(w => w.id === scratchWs))
  await evaluate(`localStorage.setItem('basecamp_workspace', ${JSON.stringify(homeWs)})`)

  // ─── Handing a workspace over, and leaving it ──────────────────────────
  // On a workspace of its own, so the seeded owner every later section signs
  // in as keeps the home one.
  console.log('\n  handing a workspace over, and leaving it')
  const callWs = (id, method, payload = {}) => evaluate(`
    fetch('/workspaces/' + ${JSON.stringify(id)}, { method: 'POST', headers: {
      'content-type': 'application/json', accept: 'application/json',
      'x-service-method': ${JSON.stringify(method)},
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
    }, body: JSON.stringify(${JSON.stringify(payload)}) })
      .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))`)
  const handWs = (await apiPost('/workspaces', { name: 'Drive handover' })).body
  const homeMembers = (await callWs(homeWs, 'members')).body?.data ?? []
  const kim = homeMembers.find(m => m.user?.email === 'kim@example.com')
  const added = await callWs(handWs?.id, 'addMember', { userId: kim?.userId, role: 'developer' })
  check('a workspace to hand over, with a second member', added.status < 300, JSON.stringify(added).slice(0, 160))

  await evaluate(`localStorage.setItem('basecamp_workspace', ${JSON.stringify(handWs?.id)})`)
  await goto('/settings/')
  const standing = await until(`document.getElementById('standing-role')?.textContent ?? ''`,
    t => /here/.test(t), 'the standing never rendered')
  check('settings says what you hold in the workspace you are in', standing.trim() === 'owner here', standing)
  await click('#leave-workspace')
  await confirmIt()
  const onlyOwner = await until(`document.getElementById('screen-error')?.textContent ?? ''`, t => t.length > 0,
    'leaving as the only owner was not refused')
  check('the only owner is refused, and told to make another member an owner first',
    /another member an owner/.test(onlyOwner), onlyOwner)

  // Handing over is promoting a member to owner (FJS-D1669): the giver stays
  // an owner, so leaving afterwards is what steps them down.
  await goto('/admin/')
  const kimRole = await until(`[...document.querySelectorAll('#member-rows tbody tr')]
    .find(r => r.textContent.includes('kim@example.com'))?.querySelector('[id^=role-]')?.id ?? ''`,
    v => v, 'no role picker on the other member')
  await pickIn(`#${kimRole}`, 'owner')
  const handed = await (async () => {
    for (let i = 0; i < 40; i++) {
      const rows = (await callWs(handWs.id, 'members')).body?.data ?? []
      const roles = Object.fromEntries(rows.map(m => [m.user?.email, m.role]))
      if (roles['kim@example.com'] === 'owner') return roles
      await sleep(250)
    }
    return null
  })()
  check('promoting them to owner leaves you an owner too',
    handed?.['kim@example.com'] === 'owner' && handed?.[EMAIL] === 'owner', JSON.stringify(handed))

  await goto('/settings/')
  await until(`document.getElementById('standing-role')?.textContent ?? ''`, t => t.trim() === 'owner here',
    'settings never showed the standing')
  await click('#leave-workspace')
  await confirmIt()
  await until(`localStorage.getItem('basecamp_workspace')`, v => v !== handWs.id, 'leaving never moved off the workspace')
  check('and then you can leave it, and it is gone from your list',
    !(await apiGet('/workspaces')).body?.data?.some(w => w.id === handWs.id))
  await evaluate(`localStorage.setItem('basecamp_workspace', ${JSON.stringify(homeWs)})`)

  // A bot, then a key that belongs to it.
  await goto('/hub/users/')
  await until(`!!document.getElementById('new-bot')`, v => v, 'the hub users screen never rendered')
  await click('#new-bot')
  await until(`!!document.getElementById('bot-name')`, v => v, 'the bot form never opened')
  await typeIn('#bot-name', 'Drive CI')
  await pickIn('#bot-ws', homeWs)
  await click('#create-bot')
  const bot = await (async () => {
    for (let i = 0; i < 40; i++) {
      const m = await evaluate(`
        fetch('/apiKeys', { method: 'POST', headers: {
          accept: 'application/json', 'content-type': 'application/json', 'x-service-method': 'owners',
          authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
          'x-workspace-id': ${JSON.stringify(homeWs)} }, body: '{}' }).then(r => r.json())`)
      const b = (m?.data ?? []).find(x => /Drive CI/.test(x.name ?? ''))
      if (b) return b
      await sleep(250)
    }
    return null
  })()
  check('a bot account is made in this workspace', !!bot)

  await goto('/api-keys/')
  await until(`!!document.getElementById('new-key')`, v => v, 'the API keys screen never rendered')
  await click('#new-key')
  await until(`document.querySelectorAll('#key-owner option').length`, n => n > 1, 'the key form offers no owner')
  await pickIn('#key-owner', bot?.userId ?? '')
  await typeIn('#name', 'drive-bot-key')
  await evaluate(`document.querySelector('#scope-picker input[type=checkbox]').click()`)
  await click('#issue-key')
  await until(`!!document.getElementById('minted-token')`, v => v, 'no token was minted for the bot')
  const botKey = (await apiGet('/apiKeys')).body?.data?.find(k => k.name === 'drive-bot-key')
  check('a key issued from the form belongs to the bot it named', botKey?.userId === bot?.userId,
    JSON.stringify({ key: botKey?.userId, bot: bot?.userId }))

  // ─── A lost second factor, reset from the hub ──────────────────────────
  // Another person enrols over HTTP — the drive stands in for them — and the
  // seeded owner, a sysadmin, resets it from /hub/users/. auth's
  // account-recovery grades both by basecamp's `standingLevel`.
  console.log('\n  /hub/users/ — resetting somebody else\'s second factor')
  const API = `http://localhost:${API_PORT}`
  const eventually = async (read, pred) => {
    for (let i = 0; i < 40; i++) { const v = await read(); if (pred(v)) return v; await sleep(250) }
    return read()
  }
  const KIM = 'kim@example.com'
  const asKim = async (method, body, token) => (await fetch(`${API}/account/me`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', accept: 'application/json',
               authorization: `Bearer ${token}`, 'x-service-method': method },
  })).json()
  const kimLogin = async () => (await fetch(`${API}/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ email: KIM, password: PASSWORD }),
  })).json()

  const kimToken = (await kimLogin()).token
  const { secret: kimSecret } = await asKim('setupTotp', {}, kimToken)
  await asKim('confirmTotp', { code: totp(kimSecret, new Date()) }, kimToken)
  check('the other person has two-step sign-in on', (await asKim('totpStatus', {}, kimToken))?.enabled === true)
  check('so a password alone no longer signs them in', !(await kimLogin()).token)

  await goto('/hub/users/')
  await until(`!!document.querySelector('[aria-label^="Reset two-step sign-in for "]')`, v => v,
    'the hub offers no Reset 2FA')
  const kimLabel = await evaluate(`[...document.querySelectorAll('[aria-label^="Reset two-step sign-in for "]')]
    .map(b => b.getAttribute('aria-label')).find(l => /kim/i.test(l)) ?? ''`)
  check('it is offered on a person who is not an administrator', !!kimLabel)
  check('and not on an administrator', !(await evaluate(`[...document.querySelectorAll('#hub-user-rows tr')]
    .some(tr => /sysadmin/.test(tr.textContent) && tr.querySelector('[aria-label^="Reset two-step sign-in"]'))`)))
  await byLabel(kimLabel)
  await confirmIt()
  const signedIn = await eventually(async () => (await kimLogin()).token, t => !!t)
  check('after the reset, their password alone signs them in', !!signedIn,
    await text('#screen-error'))

  // ─── DNS, networks, dashboards, backups, blueprints ─────────────────────
  console.log('\n  dns, networks, dashboards, backups and blueprints')
  const apiCall = (method, path, payload, serviceMethod) => evaluate(`
    fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: {
      'content-type': 'application/json', accept: 'application/json',
      authorization: 'Bearer ' + localStorage.getItem('basecamp_token'),
      'x-workspace-id': localStorage.getItem('basecamp_workspace'),
      ${serviceMethod ? `'x-service-method': ${JSON.stringify(serviceMethod)},` : ''}
    }, ${payload ? `body: JSON.stringify(${JSON.stringify(payload)}),` : ''} })
    .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }))`)

  // DNS — edit a hostname, and the certificate action lands on the one form.
  // Its own hostname: the app an earlier section gave one to has since been
  // deleted, and its domains with it.
  const dnsApp = (await apiGet('/apps')).body?.data?.[0]
  const dnsRow = (await apiPost('/domains', { appId: dnsApp?.id, hostname: 'dns-drive.example.test', isPrimary: false })).body
  await goto('/dns/')
  await until(`!!document.querySelector('[aria-label="Edit dns-drive.example.test"]')`, v => v, 'the DNS row offers no edit')
  await byLabel('Edit dns-drive.example.test')
  await until(`!!document.querySelector('#domain-edit-save')`, v => v, 'the domain drawer never opened')
  check('the domain drawer does not offer the certificate columns', !(await present('dialog[open] [name=certExpiresAt]')))
  await typeIn('dialog[open] [name=port]', '8443')
  await click('#domain-edit-save')
  const domEdited = await eventually(async () => (await apiGet(`/domains/${dnsRow?.id}`)).body, d => d?.port === 8443)
  check('a hostname is edited from DNS', domEdited?.port === 8443, JSON.stringify(domEdited?.port))

  // A path route is made and removed from the same screen (`FJS-3323`), not
  // only through /domain-routes. It needs an app other than the hostname's own.
  // The picker labels an app "name · project · environment" (`FJS-3497`,
  // `FJS-3639`), so one app is picked by that whole label.
  const routeApps  = (await apiGet('/apps?$limit=100')).body?.data ?? []
  const routeApp = routeApps.find(a => a.id !== dnsApp?.id)
  const routeEnv = routeApp?.environment
  await goto('/dns/')
  await until(`!!document.getElementById('route-add')`, v => v, 'the DNS screen offers no way to add a path route')
  await click('#route-add')
  await until(`!!document.querySelector('#route-save')`, v => v, 'the route drawer never opened')
  await choose('dialog[open] [name=domainId]', 'dns-drive.example.test')
  await choose('dialog[open] [name=appId]', `${routeApp?.name} · ${routeEnv?.project?.name} · ${routeEnv?.name}`)
  await typeIn('dialog[open] [name=pathPrefix]', '/api')
  await click('#route-save')
  const madeRoute = await eventually(async () => (await apiGet(`/domainRoutes?domainId=${dnsRow?.id}`)).body?.data?.[0], r => !!r)
  check('a path route is made from DNS', madeRoute?.pathPrefix === '/api' && madeRoute?.appId === routeApp?.id,
    `prefix ${madeRoute?.pathPrefix} app ${madeRoute?.appId} wanted ${routeApp?.id}`)
  await until(`document.querySelectorAll('#route-rows tbody tr').length`, n => n > 0, 'the new route never listed')
  const routeText = await text('#route-rows')
  check('and listed with its hostname, prefix and the app that answers it',
    routeText.includes('dns-drive.example.test') && routeText.includes('/api') && routeText.includes(routeApp?.name), routeText.slice(0, 160))
  await byLabel('Delete /api')
  await confirmIt()
  const routesLeft = await eventually(async () => (await apiGet(`/domainRoutes?domainId=${dnsRow?.id}`)).body?.data, rs => rs?.length === 0)
  check('and removed from DNS', routesLeft?.length === 0, JSON.stringify(routesLeft))
  await goto('/dns/')
  await until(`!!document.querySelector('[aria-label="Upload a certificate for dns-drive.example.test"]')`, v => v,
    'a hostname with no certificate offers none')
  await byLabel('Upload a certificate for dns-drive.example.test')
  await until(`!!document.getElementById('certPem')`, v => v, 'the certificate link never opened the upload form')
  check('and its certificate action opens the app\'s upload form for that hostname',
    (await evaluate(`location.pathname`)) === `/apps/${dnsRow?.appId}/`)

  // Networks — edit, and an address given on attach.
  const net = (await apiGet('/networks')).body?.data?.[0]
  await goto('/networks/')
  await until(`!!document.querySelector('[aria-label="Edit ${net?.name}"]')`, v => v, 'the network offers no edit')
  await byLabel(`Edit ${net?.name}`)
  await until(`!!document.querySelector('#network-edit-save')`, v => v, 'the network drawer never opened')
  check('the network drawer does not offer the slug', !(await present('dialog[open] [name=slug]')))
  await typeIn('dialog[open] [name=cidr]', '10.9.0.0/16')
  await click('#network-edit-save')
  const netEdited = await eventually(async () => (await apiGet(`/networks/${net?.id}`)).body, n => n?.cidr === '10.9.0.0/16')
  check('a network is edited', netEdited?.cidr === '10.9.0.0/16', JSON.stringify(netEdited?.cidr))
  // The save reloads the list, which is a moment with no list in it.
  await until(`[...document.querySelectorAll('#network-list button')].some(b => b.textContent.trim() === 'Attach a server')`,
    v => v, 'the network list never came back after the save')
  await clickText(`#network-list .card:has([aria-label="Edit ${net?.name}"])`, 'Attach a server')
  await until(`document.querySelectorAll('#attach-${net?.id} option').length`, n => n > 1, 'no server to attach')
  const attachSrv = await evaluate(`[...document.querySelectorAll('#attach-${net?.id} option')].find(o => o.value).value`)
  await pickIn(`#attach-${net?.id}`, attachSrv)
  await typeIn(`#attach-ip-${net?.id}`, '10.9.0.5')
  // Only the card in attach mode has an Attach button, and it has no Edit.
  await clickText('#network-list', 'Attach')
  await until(`document.getElementById('network-list').textContent`, t => t.includes('10.9.0.5'),
    'the address given on attach never showed')
  ok('a server attached with an address shows it')

  // Dashboards — a tile whose server is gone is re-pointed; rename, pin, delete.
  const board = (await apiPost('/dashboards', { name: 'Drive board' })).body
  const fleetNow = (await apiGet('/servers')).body?.data ?? []
  const doomed = fleetNow.find(x => x.status !== 'online')
  const keeper = fleetNow.find(x => x.id !== doomed?.id)
  await apiCall('POST', `/dashboards/${board?.id}`, { kind: 'serverHealth', serverId: doomed?.id, cols: 1 }, 'addTile')
  const gone = await apiCall('DELETE', `/servers/${doomed?.id}`)
  check('the tile\'s server is removed', gone.status < 300, `${gone.status}`)
  await goto(`/dashboards/${board?.id}/`)
  const wid = await until(`document.querySelector('[data-repoint]')?.dataset.repoint`, v => v,
    'a tile whose server is gone offers no re-point')
  await until(`document.querySelectorAll('#repoint-${wid} option').length`, n => n > 1, 'the re-point list never filled')
  await pickIn(`#repoint-${wid}`, keeper?.id)
  await clickText(`[data-repoint="${wid}"]`, 'Re-point')
  const repointed = await eventually(async () => (await apiGet(`/dashboards/${board?.id}`)).body,
    b => b?.tiles?.[0]?.serverId === keeper?.id)
  check('an orphaned tile is re-pointed at another server', repointed?.tiles?.[0]?.serverId === keeper?.id)

  await click('#rename-board')
  await until(`!!document.querySelector('#board-save')`, v => v, 'the rename drawer never opened')
  await typeIn('dialog[open] [name=name]', 'Drive board renamed')
  await click('#board-save')
  const renamedBoard = await eventually(async () => (await apiGet(`/dashboards/${board?.id}`)).body,
    b => b?.name === 'Drive board renamed')
  check('a dashboard is renamed from its own screen', renamedBoard?.name === 'Drive board renamed')
  await click('#pin-board')
  const pinnedRow = await eventually(async () => (await apiGet(`/dashboards/${board?.id}`)).body, b => b?.isPinned === true)
  check('Pin is stored', pinnedRow?.isPinned === true, await text('#screen-error'))
  await goto('/')
  const pinnedStrip = await until(`document.getElementById('pinned-dashboards')?.textContent ?? ''`,
    t => t.includes('Drive board renamed'), 'a pinned board never reached the home screen').catch(e => e.message)
  check('pinning puts the board on the home screen', String(pinnedStrip).includes('Drive board renamed'))
  await goto(`/dashboards/${board?.id}/`)
  await until(`!!document.getElementById('delete-board')`, v => v, 'the board never rendered')
  await click('#delete-board')
  await confirmIt()
  await until(`location.pathname`, p => p === '/dashboards/', 'deleting a board never left it')
  check('a dashboard is deleted from its own screen', (await apiGet(`/dashboards/${board?.id}`)).status === 404)

  // Backups — Delete says the archive goes, then the row does (FJS-D1494).
  // The OLDEST row: the newest good backup is refused, as the hub's only restore.
  await goto('/hub/backups/')
  await until(`!!document.querySelector('[aria-label^="Delete "]')`, v => v, 'no settled backup offers Delete')
  const kept = await evaluate(`document.querySelectorAll('#backup-history tbody tr').length`)
  await evaluate(`[...document.querySelectorAll('[aria-label^="Delete "]')].at(-1).click()`)
  const warned = await until(`document.querySelector('[role=dialog][aria-modal=false]')?.textContent ?? ''`, t => t,
    'deleting asked nothing')
  check('deleting a backup says the archive is deleted', /is deleted|from this list/.test(warned), warned.slice(0, 120))
  await evaluate(`document.querySelector('[role=dialog][aria-modal=false] .cluster button:last-child').click()`)
  const left = await until(`document.querySelectorAll('#backup-history tbody tr').length`, n => n < kept,
    'the deleted backup stayed listed').catch(() => kept)
  check('and it leaves the list', left < kept, `${kept} → ${left} ${await text('#screen-error')}`)

  // Blueprints — a sysadmin adds one, gives it ordered parameters, and edits it.
  await goto('/blueprints/')
  await until(`!!document.getElementById('new-blueprint')`, v => v, 'a sysadmin is not offered New blueprint')
  await click('#new-blueprint')
  await until(`!!document.querySelector('#blueprint-save')`, v => v, 'the blueprint drawer never opened')
  for (const [k, v] of Object.entries({ slug: 'drive-app', name: 'Drive app', category: 'Testing',
                                          description: 'Made by the drive', version: '1.0', image: 'nginx:alpine' }))
    await typeIn(`dialog[open] [name=${k}]`, v)
  await click('#blueprint-save')
  const bp = await eventually(async () => (await apiGet('/blueprints')).body?.data?.find(b => b.slug === 'drive-app'), b => !!b)
  check('a blueprint is added to the catalog', !!bp,
    await evaluate(`document.querySelector('dialog[open]')?.textContent.replace(/\\s+/g, ' ').slice(0, 300) ?? ''`))
  await until(`!!document.getElementById('blueprint-params-edit')`, v => v, 'the new blueprint never opened its details')
  await click('#blueprint-params-edit')
  await click('#param-add'); await click('#param-add')
  await typeIn('#param-key-0', 'API_TOKEN'); await typeIn('#param-label-0', 'API token')
  await evaluate(`document.querySelector('#param-secret-0')?.click()`)
  await pickIn('#param-generate-0', 'randomHex')
  await until(`!!document.getElementById('param-length-0')`, v => v, 'a measured generator never asked for its length')
  await typeIn('#param-length-0', '24')
  await typeIn('#param-key-1', 'PORT'); await typeIn('#param-label-1', 'Port'); await typeIn('#param-default-1', '8080')
  await byLabel('Move parameter 2 up')
  await click('#params-save')
  const withParams = await eventually(async () => (await apiGet(`/blueprints/${bp?.id}`)).body, b => b?.params?.length === 2)
  check('its parameters are saved in the order arranged',
    withParams?.params?.map(p => p.key).join() === 'PORT,API_TOKEN', withParams?.params?.map(p => p.key).join())
  check('with the secret flag and the generator', withParams?.params?.[1]?.isSecret === true
    && withParams?.params?.[1]?.generate === 'randomHex' && withParams?.params?.[1]?.generateLength === 24, JSON.stringify(withParams?.params?.[1]))
  await click('#blueprint-edit')
  await until(`!!document.querySelector('dialog[open] [name=description]')`, v => v, 'the blueprint edit never opened')
  check('the edit does not offer the slug', !(await present('dialog[open] [name=slug]')))
  await typeIn('dialog[open] [name=description]', 'Edited by the drive')
  await click('#blueprint-save')
  const bpEdited = await eventually(async () => (await apiGet(`/blueprints/${bp?.id}`)).body, b => b?.description === 'Edited by the drive')
  check('a blueprint is edited', bpEdited?.description === 'Edited by the drive',
    await evaluate(`(() => { const d = document.querySelector('dialog[open]')
      if (!d) return 'drawer closed'
      const why = [...d.querySelectorAll('.alert, [role=alert], .field-error, [aria-invalid=true]')]
        .map(e => e.id || e.getAttribute('name') || e.textContent.trim()).join(' | ')
      return why || d.textContent.replace(/\\s+/g, ' ').slice(0, 200) })()`))

  // Import file — a sysadmin pastes a `<slug>.blueprint.yml` and it joins the
  // catalog. Both refusals are the server's sentence, shown in the drawer.
  const blueprintFile = (slug, name) => `services:
  ${slug}:
    image: nginx:alpine
    environment:
      GREETING: hello
x-blueprint:
  slug: ${slug}
  name: ${name}
  category: Testing
  description: Imported by the drive
  version: '1'
`
  const importFile = async text => {
    await goto('/blueprints/')
    await until(`!!document.getElementById('import-blueprint')`, v => v, 'a sysadmin is not offered Import file')
    await click('#import-blueprint')
    await until(`!!document.getElementById('import-text')`, v => v, 'the import drawer never opened')
    await typeIn('#import-text', text)
    await until(`document.getElementById('import-save')?.disabled === false`, v => v, 'Add to catalog never enabled')
    await click('#import-save')
  }
  await goto('/blueprints/')
  await until(`!!document.getElementById('import-blueprint')`, v => v, 'a sysadmin is not offered Import file')
  ok('a system admin is offered Import file beside New blueprint')

  await importFile(blueprintFile('drive-imported', 'Drive imported'))
  const imported = await eventually(async () => (await apiGet('/blueprints')).body?.data?.find(b => b.slug === 'drive-imported'), b => !!b)
  check('a pasted blueprint file is added to the catalog', !!imported)
  const importedCard = await until(`document.getElementById('blueprint-grid')?.textContent.includes('Drive imported') ?? false`,
    v => v, 'the imported blueprint never showed in the grid').catch(() => false)
  check('and its card is on the screen', importedCard === true)
  check('the drawer closes on success', !(await present('#import-text')))

  const beforeRefused = ((await apiGet('/blueprints')).body?.data ?? []).length
  await importFile(blueprintFile('postgres', 'Not Postgres'))
  const bundledRefusal = await until(`document.getElementById('import-error')?.textContent.trim() ?? ''`,
    t => t.length > 0, 'a bundled slug was not refused on the screen').catch(() => '')
  check('a file naming a bundled blueprint is refused, naming the slug', bundledRefusal.includes("'postgres'"), bundledRefusal.slice(0, 200))
  check('the drawer stays open on the refusal', await present('#import-text'))
  check('and nothing is added to the catalog',
    ((await apiGet('/blueprints')).body?.data ?? []).length === beforeRefused
      && !((await apiGet('/blueprints')).body?.data ?? []).some(b => b.name === 'Not Postgres'))

  await importFile(blueprintFile('drive-imported', 'Drive imported twice'))
  const heldRefusal = await until(`document.getElementById('import-error')?.textContent.trim() ?? ''`,
    t => t.length > 0, 'a slug the catalog holds was not refused on the screen').catch(() => '')
  check('a file naming a slug the catalog holds is refused, naming the slug', heldRefusal.includes("'drive-imported'"), heldRefusal.slice(0, 200))

  // A person who is not a system admin: Kim, back from her second-factor reset,
  // signs in by token swap and is not offered the button.
  const adminToken = await evaluate(`localStorage.getItem('basecamp_token')`)
  await evaluate(`localStorage.setItem('basecamp_token', ${JSON.stringify(signedIn)})`)
  await goto('/blueprints/')
  await until(`document.querySelectorAll('#blueprint-grid .card').length`, n => n > 0,
    'the catalog never rendered for a person who is not a system admin')
  check('a person who is not a system admin is offered no Import file',
    !(await present('#import-blueprint')) && !(await present('#new-blueprint')))
  await evaluate(`localStorage.setItem('basecamp_token', ${JSON.stringify(adminToken)})`)
  await goto('/blueprints/')

  // ─── Home, the palette's New entries, a release's own screen ───────────
  console.log('\n  home, ⌘K\'s New entries, the deployment screen')

  await goto('/')
  await until(`document.querySelectorAll('#project-rows a').length`, n => n > 0,
    'home never listed its projects as links')
  const home = (await body()).replace(/\s+/g, ' ')
  check('home carries no build-phase or header-debug text',
    !/Phase [0-9]|X-Workspace-Id/.test(home), home.match(/.{40}(Phase [0-9]|X-Workspace-Id).{40}/)?.[0])
  check('and each project row opens its project', await evaluate(
    `[...document.querySelectorAll('#project-rows a')].every(a => /^\\/projects\\/[^/]+\\/$/.test(a.getAttribute('href')))`))

  // ?new is what the palette's New entries go to: from another route, a full
  // load, and on the same route, which the router answers without remounting.
  await goto('/networks/?new=1')
  await until(`document.getElementById('new-network')?.textContent.trim()`, t => t === 'Cancel',
    '/networks/?new never opened the create form')
  ok('?new opens a list screen with its create form open')
  await goto('/jobs/')
  await until(`!!document.getElementById('job-new')`, v => v, 'the jobs screen never rendered')
  check('and the same screen without it does not', !(await present('dialog[open] [name=name]')))
  await evaluate(`(() => {
    const a = document.createElement('a'); a.href = '/jobs/?new=1'; a.id = 'drive-new'
    document.body.appendChild(a); a.click(); a.remove()
  })()`)
  await until(`!!document.querySelector('dialog[open] [name=name]')`, v => v,
    '?new on the route already open did not open the drawer')
  ok('?new reached by the router on the open route opens it too')

  const releases = (await apiGet('/deployments?$limit=50')).body?.data ?? []
  // An app deleted by a section above leaves its releases with no app to link.
  const release  = releases.find(d => d.app && d.previousDeploymentId) ?? releases.find(d => d.app)
  check('the seed has a release to open', !!release)
  await goto(`/deployments/${release?.id}/`)
  await until(`!!document.getElementById('deploy-breadcrumb')`, v => v, 'the deployment screen never rendered')
  check('a release links its app from the breadcrumb', await evaluate(
    `!!document.querySelector('#deploy-breadcrumb a[href="/apps/${release?.appId}/"]')`))
  // `development` names an environment in every project, so the breadcrumb
  // alone did not say which product shipped.
  check('and opens with its project', await evaluate(
    `document.querySelector('#deploy-breadcrumb li:first-child a')?.getAttribute('href') === '/projects/${release?.app?.projectId}/'`))
  const facts = (await text('.deploy-details'))?.replace(/\s+/g, ' ') ?? ''
  // A release picked up at once has nothing to say about the queue.
  const waited = !!release?.startedAt && Date.parse(release.startedAt) - Date.parse(release.queuedAt) > 1000
  check('and states branch, author, and a wait for a worker only when there was one',
    /Branch/.test(facts) && /Author/.test(facts) && /Queued/.test(facts) === waited, facts.slice(0, 160))
  check('and links the release it replaced', !release?.previousDeploymentId || await evaluate(
    `!!document.querySelector('#deploy-previous a[href="/deployments/${release?.previousDeploymentId}/"]')`))

  // The seed's statuses are drawn at random, so a release is STOPPED here
  // rather than hoped for: one in flight, cancelled from its own screen.
  const inFlight = releases.find(d => d.app && (d.status === 'building' || d.status === 'pending'))
  check('the seed has a release in flight to stop', !!inFlight,
    JSON.stringify(releases.reduce((n, d) => ({ ...n, [d.status]: (n[d.status] ?? 0) + 1 }), {})))
  if (inFlight) {
    await goto(`/deployments/${inFlight.id}/`)
    await until(`!!document.getElementById('deploy-status')`, v => v, 'the in-flight release never rendered')
    check('a release in flight does not offer Deploy again', !(await present('#deploy-again')))
    await clickText('.section-header', 'Cancel')
    await confirmIt()
    await until(`document.getElementById('deploy-status')?.textContent.trim()`, t => t === 'cancelled',
      'cancelling from the screen never landed')
    await until(`!!document.getElementById('deploy-again')`, v => v, 'a cancelled release offered no Deploy again')
    ok('once cancelled, it offers Deploy again')
    await click('#deploy-again')
    // Either a new release to watch, or the service's sentence on this screen;
    // a press that does neither is the silent failure.
    const answered = await until(`location.pathname !== '/deployments/${inFlight.id}/' ? 'moved'
      : document.querySelector('.alert.danger')?.textContent.trim() || ''`, v => !!v,
      'Deploy again neither moved nor said why')
    check('and pressing it ships or says why not', !!answered, answered)
  }
  await goto('/settings/')
  await until(`!!document.getElementById('notification-delivery')`, v => v, 'settings never rendered')
  check('settings no longer says nothing delivers',
    !/nothing delivers/.test(await text('#settings-notifications')))
  check('and points at where in-app notifications land',
    await present('#settings-notifications a[href="/notifications/"]'))

  // ─── What runs on a machine, what shipped to an environment ────────────
  console.log('\n  a server\'s apps, an environment\'s releases')
  const allApps = (await apiGet('/apps?$limit=100')).body?.data ?? []
  let host = null, hosted = []
  for (const srv of (await apiGet('/servers?$limit=100')).body?.data ?? []) {
    hosted = (await apiGet(`/apps?serverId=${srv.id}`)).body?.data ?? []
    if (hosted.length) { host = srv; break }
  }
  check('the seed places an app on a machine', !!host)
  check('and ?serverId= narrows the list rather than answering every app',
    hosted.length > 0 && hosted.length < allApps.length, `${hosted.length} of ${allApps.length}`)
  if (host) {
    await goto(`/servers/${host.id}/`)
    const shown = await until(`[...document.querySelectorAll('#server-apps a')].map(a => a.getAttribute('href')).sort().join()`,
      v => !!v, 'the server screen never listed its apps')
    check('the server screen lists exactly the apps placed on it',
      shown === hosted.map(x => `/apps/${x.id}/`).sort().join(), shown)

    // Reached from the list, the row is already in the store and `subscribe`
    // answers during the script's first run; a `goto` starts cold and cannot
    // see a state read before its `let`.
    await goto('/servers/')
    await until(`!!document.querySelector('td a[href="/servers/${host.id}/"]')`, v => v, 'the list never showed the machine')
    await click(`td a[href="/servers/${host.id}/"]`)
    await until(`!!document.querySelector('#server-apps a')`, v => v, 'the server screen never rendered from the list')
    const banner = await evaluate(`[...document.querySelectorAll('.alert-content')].map(e => e.textContent).join(' | ')`)
    check('the server screen opened from the list shows no error', !/before initialization/.test(banner), banner)

    // ─── Remind me… — set from the record, listed with notifications, cancelled ──
    console.log('\n  a reminder, set from a server and cancelled from /notifications/')
    await click('.section-header [data-remind-open]')
    await until(`!!document.querySelector('[data-remind-form]')`, v => v, 'Remind me… opened no form')
    const prefilled = await evaluate(`document.querySelector('input[name="remind-note"]')?.value ?? ''`)
    check('the note is prefilled from the record', prefilled === `Check ${host.name}`, prefilled)
    await click('[data-remind-preset="tomorrow"]')
    const remindAt = await until(`document.querySelector('input[name="remind-at"]')?.value ?? ''`, v => !!v,
      'the Tomorrow 9:00 preset filled no time')
    check('Tomorrow 9:00 reads 09:00 in the viewer\'s own zone', /T09:00$/.test(remindAt), remindAt)
    await click('[data-remind-form] button[type="submit"]')
    const said = await until(`document.querySelector('[data-remind-set]')?.textContent.trim() ?? ''`, v => !!v,
      'setting the reminder neither confirmed nor said why: ' + await text('[data-remind-error]'))
    check('the button reads Reminder set for … · Cancel', /^Reminder set for .+ ·\s*Cancel$/s.test(said), said)
    const mine = (await apiGet('/reminders?$limit=100')).body?.data ?? []
    const mineRow = mine.find(r => r.subjectId === host.id && !r.cancelledAt)
    check('the API holds it, about this server, in the future',
      !!mineRow && mineRow.subjectType === 'Server' && Date.parse(mineRow.at) > Date.now(), JSON.stringify(mineRow))
    check('and the time sent is the UTC instant of 09:00 local',
      !!mineRow && new Date(mineRow.at).getHours() === 9, mineRow?.at)

    await goto('/notifications/')
    const rowText = await until(`document.querySelector('#open-reminders [data-reminder]')?.textContent.trim() ?? ''`, v => !!v,
      'the notifications screen listed no open reminder')
    check('/notifications/ lists the open reminder with its note', rowText.includes(`Check ${host.name}`), rowText)
    await click('#open-reminders [data-reminder-cancel]')
    // The seed leaves the owner a reminder of their own, so the list is not empty afterwards.
    await until(`[...document.querySelectorAll('#open-reminders [data-reminder]')].every(r => !r.textContent.includes(${JSON.stringify('Check ' + host.name)}))`,
      v => v, 'Cancel left the reminder listed')
    ok('Cancel takes it off the list')
    const after = (await apiGet(`/reminders/${mineRow?.id}`)).body
    check('and the row is stamped cancelled rather than deleted', !!after?.cancelledAt, JSON.stringify(after))
  }

  // ─── An enrolled machine can be enrolled again ─────────────────────────
  // Re-enrolling is the only path that moves a running Outpost to a new
  // version (FJS-D1820), and the screen offered the command only to a machine
  // with no key. Enrolled through the real route, on a box no later section
  // deploys to: an enrolled row is one Basecamp sends commands to.
  // Patch and reboot is drawn for an online machine and not for Basecamp's own
  // (FJS-D2094). Looked at, never clicked: a click queues a real run.
  console.log('\n  patch and reboot')
  const patchable = ((await apiGet('/servers?$limit=100')).body?.data ?? []).find(s => s.status === 'online' && s.id !== host?.id)
  check('the seed has an online machine that is not the host', !!patchable)
  if (patchable) {
    await goto(`/servers/${patchable.id}/`)
    await until(`!!document.getElementById('server-actions')`, v => v, 'the server page never drew its actions')
    await until(`!!document.getElementById('server-patch')`, v => v, 'an online machine offered no Patch and reboot')
    check('the button is named for what it does',
      (await evaluate(`document.getElementById('server-patch').textContent`)).includes('Patch and reboot'))
    check('the patching card is drawn', await evaluate(`!!document.getElementById('server-patching')`))
    check('there is no bare Reboot', await evaluate(`![...document.querySelectorAll('#server-actions button')].some(b => b.textContent.trim() === 'Reboot')`))
  }
  if (host) {
    await goto(`/servers/${host.id}/`)
    await until(`!!document.getElementById('server-actions')`, v => v, 'the host page never drew its actions')
    await until(`!document.getElementById('server-patch')`, v => v, 'Basecamp\'s own machine offered Patch and reboot')
  }

  console.log('\n  re-enrolling a machine')
  const spare = ((await apiGet('/servers?$limit=100')).body?.data ?? [])
    .find(s => !s.outpostPublicKey && !['online', 'destroyed'].includes(s.status) && s.id !== host?.id)
  check('the seed has a machine with no key to enroll', !!spare)
  if (spare) {
    await goto(`/servers/${spare.id}/`)
    await until(`!!document.getElementById('needs-enrollment')`, v => v, 'a machine with no key was not offered enrollment')
    await click('#needs-enrollment button')
    const token = (await until(`document.getElementById('enroll-command')?.textContent ?? ''`, v => !!v,
      'the install command never appeared')).match(/bcen_[0-9a-f]{64}/)?.[0]
    const { publicKey } = await (await import('@frontierjs/toolbelt/signature')).generateSigningKeys()
    const enrolled = await fetch(`http://localhost:${API_PORT}/servers/${spare.id}/enroll`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, publicKey,
        cert: (await import('@frontierjs/outpost/cert')).ensureCert(join(SCRATCH, 'outpost-tls')).cert }),
    })
    check('the machine enrolls with the token the screen handed over', enrolled.status === 200, enrolled.status)

    await goto(`/servers/${spare.id}/`)
    await until(`!!document.getElementById('server-reenroll')`, v => v, 'an enrolled machine offered no Re-enroll')
    check('an enrolled machine is not told it has no credential',
      await evaluate(`!document.getElementById('needs-enrollment')`))
    await click('#server-reenroll')
    await click('#reenroll button')
    const again = await until(`document.getElementById('enroll-command')?.textContent ?? ''`, v => !!v,
      'Re-enroll never handed over a command')
    check('Re-enroll hands over the same install command, with a fresh token',
      /curl -fsSL .*\/install\.sh; \} \| sudo bash$/.test(again.trim()) && !again.includes(token), again.trim().slice(0, 120))
  }

  // A release's environment is its App's; the Deployment row carries none.
  const shipped = ((await apiGet('/deployments?$limit=100')).body?.data ?? []).find(d => d.app?.environmentId)
  check('the seed has a release that names its environment', !!shipped)
  if (shipped) {
    const envId   = shipped.app.environmentId
    const here    = (await apiGet(`/deployments?environmentId=${envId}&$limit=10`)).body?.data ?? []
    check('?environmentId= answers only that environment\'s releases',
      here.length > 0 && here.every(d => d.app?.environmentId === envId))
    await goto(`/environments/${envId}/`)
    const rows = await until(`[...document.querySelectorAll('#env-releases a[href^="/deployments/"]')].map(a => a.getAttribute('href')).join()`,
      v => !!v, 'the environment screen never listed its releases')
    check('the environment screen lists its releases, newest first',
      rows === here.map(d => `/deployments/${d.id}/`).join(), rows)
  }

  // ─── The inbox ─────────────────────────────────────────────────────────
  console.log('\n  the bell and /notifications/')
  const inbox = await notificationFixture('inbox')
  const [failedDeploy, failedJob, resolved] = inbox

  // A full load: the fixture wrote underneath an open page, and a row nobody
  // pushed reaches the store on the next read.
  await goto('/')
  const unreadAtFirst = await until(`Number(document.getElementById('bell-count')?.textContent.trim() ?? 0)`,
    n => n >= 2, 'the bell never counted the two unread')
  ok(`the bell counts what is unread (${unreadAtFirst})`)
  check('and its name says so to a screen reader',
    /unread/.test(await evaluate(`document.getElementById('bell').getAttribute('aria-label')`)))
  check('and counts in red while a failure is among them',
    await evaluate(`document.getElementById('bell-count').classList.contains('danger')`))

  await click('#bell')
  const menu = await until(`[...document.querySelectorAll('[role=menuitem]')].map(b => b.textContent.trim()).join(' | ')`,
    t => t.includes(failedDeploy.title), 'the bell menu never listed the unread notification')
  check('the menu lists the unread and not the read one',
    menu.includes(failedJob.title) && !menu.includes(resolved.title), menu.slice(0, 200))
  await evaluate(`[...document.querySelectorAll('[role=menuitem]')]
    .find(b => b.textContent.includes(${JSON.stringify(failedDeploy.title)})).click()`)
  await until(`location.pathname`, p => p === failedDeploy.url, 'opening a notification never went to its action')
  ok('opening one goes where it points')
  await until(`Number(document.getElementById('bell-count')?.textContent.trim() ?? 0)`,
    n => n === unreadAtFirst - 1, 'the bell never counted the opened one as read')
  ok('and marks it read — the bell counts one fewer')

  await goto('/notifications/')
  await until(`!!document.getElementById('notifications-rows')`, v => v, '/notifications/ never listed anything')
  const unreadRows = await body()
  check('the screen opens on Unread, without the one just read or the read one',
    unreadRows.includes(failedJob.title) && !unreadRows.includes(failedDeploy.title) && !unreadRows.includes(resolved.title))
  await clickText('#notifications-filter', 'All')
  await until(`document.getElementById('notifications-rows')?.textContent ?? ''`,
    t => t.includes(resolved.title) && t.includes(failedDeploy.title), 'All never showed the read ones')
  ok('All shows the read ones too')

  await click('#notifications-read-all')
  await until(`!document.getElementById('bell-count')`, v => v, 'Mark all read left the bell counting')
  ok('Mark all read empties the bell')
  const inboxAfter = (await apiGet('/notifications?$limit=50')).body?.data ?? []
  check('and the server agrees — nothing of this fixture is unread',
    inbox.every(n => inboxAfter.find(r => r.id === n.id)?.readAt), JSON.stringify(inboxAfter.map(r => [r.data?.title, r.readAt])).slice(0, 200))

  // ─── Undo, and the trash ───────────────────────────────────────────────
  // Two doors to one verb: the toast a delete ends with, and /trash/ with no
  // clock on it. Every press is read back through the API, because a toast
  // saying *restored* over a refused restore looks exactly like a pass.
  console.log('\n  Undo, and /trash/')
  const binPrj = (await apiPost('/projects', { name: 'Drive trash', slug: 'drive-trash' })).body
  const binEnv = (await apiPost('/environments', { projectId: binPrj?.id, name: 'Drive env', slug: 'drive-env' })).body
  check('a project with an environment in it, to delete', !!binPrj?.id && !!binEnv?.id, JSON.stringify(binEnv)?.slice(0, 160))

  const deleteProject = async () => {
    await goto(`/projects/${binPrj.id}/`)
    await until(`document.querySelector('h1')?.textContent ?? ''`, t => t === 'Drive trash', 'the project never rendered')
    await clickText('.section-header', 'Delete')
    await confirmIt()
    await until(`location.pathname`, p => p === '/projects/', 'deleting the project never left it')
  }
  const undoButton = `[...document.querySelectorAll('.toast-stack .toast')]
    .find(t => t.textContent.includes('Drive trash deleted'))?.querySelector('button:not([aria-label])')`

  await deleteProject()
  check('the delete took', (await apiGet(`/projects/${binPrj.id}`)).status === 404)
  const undoLabel = await until(`${undoButton}?.textContent.trim() ?? ''`, t => t, 'the delete offered no Undo')
  check('the toast a delete ends with offers Undo', undoLabel === 'Undo', undoLabel)
  await evaluate(`${undoButton}.click()`)
  const undone = await eventually(async () => (await apiGet(`/projects/${binPrj.id}`)).status, s => s === 200)
  check('pressing Undo brings the project back', undone === 200, `GET answered ${undone}`)
  check('and its environment with it', (await apiGet(`/environments/${binEnv.id}`)).status === 200)
  const backInList = await until(`document.body.textContent.includes('Drive trash')`, v => v,
    'the restored project never reappeared on the list').catch(() => false)
  check('the list it was deleted from shows it again, with no reload', backInList)

  await deleteProject()
  await goto('/trash/')
  const binRow = `document.querySelector('#trash-rows tr[data-trash-id="projects:${binPrj.id}"]')`
  const rowText = await until(`${binRow}?.textContent.replace(/\\s+/g, ' ') ?? ''`, t => t, 'the project never reached /trash/')
  check('/trash/ lists the deleted project', rowText.includes('Drive trash'), rowText.slice(0, 160))
  check('as one row that says what went with it', rowText.includes('with 1 environment'), rowText.slice(0, 160))
  check('and not its environment as a second row, which could not be restored alone',
    !(await evaluate(`!!document.querySelector('#trash-rows tr[data-trash-id="environments:${binEnv.id}"]')`)))
  await evaluate(`[...${binRow}.querySelectorAll('button')].find(b => b.textContent.trim() === 'Restore').click()`)
  const restored = await eventually(async () => (await apiGet(`/projects/${binPrj.id}`)).status, s => s === 200)
  check('Restore on /trash/ brings it back', restored === 200, `GET answered ${restored}`)
  const leftBin = await until(`!${binRow}`, v => v, 'the restored row stayed on /trash/').catch(() => false)
  check('and it leaves the trash', leftBin)
  check('the trash answers what the screen showed', !((await apiGet('/trash')).body?.data ?? []).some(i => i.ref === binPrj.id))

  // ─── Snoozing a rule ───────────────────────────────────────────────────
  // Read back through the API each time: a badge that says *snoozed* over a
  // refused call looks exactly like a pass.
  console.log('\n  /alerts/ — snooze')
  const snoozeRule = ((await apiGet('/alertRules')).body?.data ?? [])[0]
  check('the seed has an alert rule to snooze', !!snoozeRule)
  await goto('/alerts/')
  await until(`!!document.querySelector('[data-snooze="${snoozeRule.id}"]')`, v => v, 'the rule card offers no Snooze')
  await click(`[data-snooze="${snoozeRule.id}"]`)
  await until(`[...document.querySelectorAll('[role=menuitem]')].some(i => i.textContent.trim() === '1 hour')`, v => v,
    'Snooze opened no durations')
  await evaluate(`[...document.querySelectorAll('[role=menuitem]')].find(i => i.textContent.trim() === '1 hour').click()`)
  const snoozedBadge = await until(`document.querySelector('[data-snoozed="${snoozeRule.id}"]')?.textContent ?? ''`, t => t,
    'the card never said it was snoozed')
  check('the card says until when', /snoozed until/.test(snoozedBadge), snoozedBadge)
  const snoozedRow = (await apiGet(`/alertRules/${snoozeRule.id}`)).body
  const inMs = Date.parse(snoozedRow?.snoozedUntil ?? '') - Date.now()
  check('the rule is snoozed for an hour, by the server clock', inMs > 55 * 60_000 && inMs <= 60 * 60_000,
    snoozedRow?.snoozedUntil)
  await click(`[data-unsnooze="${snoozeRule.id}"]`)
  await until(`!document.querySelector('[data-snoozed="${snoozeRule.id}"]')`, v => v, 'Unsnooze left the badge up')
  check('and Unsnooze clears it', (await apiGet(`/alertRules/${snoozeRule.id}`)).body?.snoozedUntil === null)

  // ─── Deploying from a blueprint ────────────────────────────────────────
  // No machine is picked, so this is the app alone; `place` and a release are
  // the app screen's own buttons, driven elsewhere. What is read back is what
  // only the server can say: which blueprint, and that the typed password is
  // in no column an app read returns.
  console.log('\n  /blueprints/ — deploy')
  const envForBp = ((await apiGet('/environments')).body?.data ?? [])[0]
  check('the seed has an environment to deploy into', !!envForBp)
  await goto('/blueprints/')
  await until(`!!document.querySelector('[aria-label="Deploy Redis"]')`, v => v, 'no Deploy on the Redis card')
  await click('[aria-label="Deploy Redis"]')
  await until(`document.querySelectorAll('#deploy-environment option').length > 1`, v => v,
    'the deploy drawer never listed the environments')
  await evaluate(`(() => { const el = document.getElementById('deploy-environment')
    el.value = ${JSON.stringify(envForBp.id)}; el.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await fill({ 'deploy-name': 'Drive cache', 'deploy-param-REDIS_PASSWORD': 'drive-pw-7c1' })
  check('a secret parameter is masked', await evaluate(`document.getElementById('deploy-param-REDIS_PASSWORD').type`) === 'password')
  await until(`document.getElementById('deploy-save')?.disabled === false`, v => v, 'Create app never enabled')
  await click('#deploy-save')
  const landedApp = await until(`location.pathname`, p => /^\/apps\/[^/]+\/$/.test(p), 'deploying never reached the app screen')
  const bpAppId = landedApp.split('/')[2]
  const bpApp = (await apiGet(`/apps/${bpAppId}`)).body
  const redisBp = ((await apiGet('/blueprints')).body?.data ?? []).find(b => b.name === 'Redis')
  check('the app records the blueprint it came from', !!redisBp && bpApp?.blueprintId === redisBp.id, bpApp?.blueprintId)
  check('and runs its image', bpApp?.source?.image === redisBp?.image, JSON.stringify(bpApp?.source))
  const bpVars = (await apiGet(`/variables?appId=${bpAppId}`)).body
  const bpPw   = (bpVars?.data ?? []).find(v => v.key === 'REDIS_PASSWORD')
  check('the password is a secret variable on the app, and no read carries the value',
    bpPw?.isSecret === true && bpPw.value === null
      && !JSON.stringify(bpVars).includes('drive-pw-7c1') && !JSON.stringify(bpApp).includes('drive-pw-7c1'),
    JSON.stringify(bpVars)?.slice(0, 200))
  const drawerGone = await until(`!document.getElementById('blueprint-deploy')`, v => v, 'the drawer stayed open').catch(() => false)
  check('the app screen names it', drawerGone && (await body()).includes('Drive cache'))
  await evaluate(`[...document.querySelectorAll('#app-tabs [role=tab]')].find(b => b.textContent.trim() === 'config').click()`)
  const bpRow = await until(`document.querySelector('#app-var-rows tr[data-key=REDIS_PASSWORD]')?.textContent ?? ''`,
    t => t.includes('REDIS_PASSWORD'), 'the Config tab never listed the app\'s variables').catch(() => '')
  check('its Config tab lists the password as set, and the page holds no value',
    bpRow.includes('secret · set') && !(await evaluate(`document.body.innerHTML`)).includes('drive-pw-7c1'),
    bpRow)

  // What the app gets from its environment, and whether its current release
  // was sent it. The release is written to the database: nothing here deploys,
  // and a release the App has not had is one the notice must say nothing about.
  const varCall  = (method, path, payload) => apiCall(method, path, payload)
  const notice   = () => evaluate(`[...document.querySelectorAll('#app-variable-changes li')].map(li => li.dataset.key + ':' + li.dataset.change).join()`)
  const noticeIs = (want, why) => until(`[...document.querySelectorAll('#app-variable-changes li')].map(li => li.dataset.key + ':' + li.dataset.change).join()`,
    v => v === want, why).then(() => true, () => false)
  const inherited = key => `document.querySelector('#app-inherited-rows tr[data-key=${key}]')?.textContent ?? ''`
  await varCall('POST', '/variables', { environmentId: bpApp.environmentId, key: 'DRIVE_SHARED', value: 'from-env' })
  check('a variable set on the environment arrives in the app\'s list from it',
    (await until(inherited('DRIVE_SHARED'), t => t.includes('from-env'), 'never listed').catch(() => '')).includes('from-env'))
  check('an app that was never released is not told to deploy', await notice() === '', await notice())

  const shippedVars = Object.fromEntries((await apiGet('/variables?$limit=200')).body.data
    .filter(v => v.environmentId === bpApp.environmentId && (!v.appId || v.appId === bpAppId)).map(v => [v.key, v]))
  const snapshot = { source: {}, runtime: {}, env: {}, secretEnv: {} }
  for (const v of Object.values(shippedVars)) {
    if (v.isSecret) snapshot.secretEnv[v.key] = { variableId: v.id, revision: v.revision }
    else snapshot.env[v.key] = v.value ?? ''
  }
  const releaseDb = new Database(DB)
  const stamp = new Date().toISOString()
  releaseDb.run('PRAGMA busy_timeout = 5000')
  releaseDb.run(`INSERT INTO "deployment" (id, appId, workspaceId, status, configSnapshot, queuedAt, finishedAt, createdAt, updatedAt)
    VALUES (?, ?, ?, 'success', ?, ?, ?, ?, ?)`,
    [crypto.randomUUID(), bpAppId, bpApp.workspaceId, JSON.stringify(snapshot), stamp, stamp, stamp, stamp])
  releaseDb.close()
  await goto(`/apps/${bpAppId}/?tab=config`)
  await until(inherited('DRIVE_SHARED'), t => t.includes('from-env'), 'the Config tab lost the environment\'s variables')
  check('right after a release there is nothing to deploy', await notice() === '', await notice())

  await varCall('PATCH', `/variables/${shippedVars.DRIVE_SHARED.id}`, { value: 'moved', version: shippedVars.DRIVE_SHARED.version })
  check('an environment variable changed since says so, with no reload', await noticeIs('DRIVE_SHARED:changed', 'no notice'), await notice())
  await varCall('PATCH', `/variables/${shippedVars.REDIS_PASSWORD.id}`, { value: 'drive-pw-7c2', version: shippedVars.REDIS_PASSWORD.version })
  check('a replaced secret is named and its value is not on the page',
    await noticeIs('DRIVE_SHARED:changed,REDIS_PASSWORD:changed', 'no second line')
      && !(await evaluate(`document.body.innerHTML`)).includes('drive-pw-7c2'), await notice())
  await varCall('POST', '/variables', { appId: bpAppId, key: 'DRIVE_SHARED', value: 'from-env' })
  check('the app\'s own value marks the environment\'s as overridden, and one equal to what shipped clears its line',
    await noticeIs('REDIS_PASSWORD:changed', 'the overridden key stayed')
      && (await until(inherited('DRIVE_SHARED'), t => t.includes('overridden'), 'not marked').catch(() => '')).includes('overridden'), await notice())

  // The blueprint's limits land on columns the release reads (`FJS-1605`), so
  // the tab shows them as the API holds them rather than as a Json blob.
  const runtime = await text('#app-runtime')
  check('its Config tab shows the runtime the blueprint gave it',
    bpApp?.memLimitMb === redisBp?.memLimitMb && bpApp?.cpuLimit === redisBp?.cpuLimit
      && runtime.includes(`${redisBp?.memLimitMb} MiB`) && runtime.includes(String(redisBp?.port)),
    runtime)

  // Download blueprint — saved through a hidden anchor, which headless Chrome
  // does not let this drive observe, so the page's own calls are wrapped: the
  // Blob's text is read as it is made and the click is recorded, not followed.
  await goto(`/apps/${bpAppId}/`)
  await until(`!!document.getElementById('app-export')`, v => v, 'the app screen offers no Download blueprint')
  await evaluate(`(() => {
    window.__saved = null
    const make = URL.createObjectURL.bind(URL)
    URL.createObjectURL = blob => { blob.text().then(t => { window.__saved = { text: t, type: blob.type } }); return make(blob) }
    HTMLAnchorElement.prototype.click = function () { window.__clicked = { download: this.download, href: this.href } }
  })()`)
  await until(`document.getElementById('app-export')?.disabled === false`, v => v, 'Download blueprint never enabled')
  await click('#app-export')
  const exported = await until(`window.__saved`, v => !!v, 'Download blueprint never made a file').catch(() => null)
  const exportClick = await evaluate(`window.__clicked ?? null`)
  check('Download blueprint saves a file named for the app, ending .blueprint.yml',
    /^[^/]+\.blueprint\.yml$/.test(exportClick?.download ?? '') && /^blob:/.test(exportClick?.href ?? ''), JSON.stringify(exportClick))
  check('the file is a compose service with its blueprint header',
    /^services:/m.test(exported?.text ?? '') && /^x-blueprint:/m.test(exported?.text ?? ''), (exported?.text ?? '').slice(0, 200))
  check('it carries the image the app runs', (exported?.text ?? '').includes(redisBp?.image ?? 'no image'), (exported?.text ?? '').slice(0, 200))
  check('and not the password typed for it', !!exported?.text && !exported.text.includes('drive-pw-7c1'))
  check('the screen says nothing is wrong', !(await present('#screen-error')), await text('#screen-error'))
  // The grace was settable by API patch alone, with nowhere to read it back (FJS-3984).
  check('…and says the grace is the machine\'s default while none is set',
    bpApp?.stopGraceSeconds == null && /Stop grace\s*the machine's default/.test(runtime), runtime)
  check('…and the same of the health wait (FJS-4015)',
    bpApp?.healthTimeoutSeconds == null && /Health wait\s*the machine's default/.test(runtime), runtime)
  const tooLong = await asOwner('PATCH', `/apps/${bpAppId}`, { healthTimeoutSeconds: 900, version: bpApp?.version })
  check('a health wait past 600 s is refused', tooLong.status === 400 || tooLong.status === 422, JSON.stringify(tooLong).slice(0, 160))
  const graced = await asOwner('PATCH', `/apps/${bpAppId}`, { stopGraceSeconds: 90, healthTimeoutSeconds: 120, version: bpApp?.version })
  check('an app takes a stop grace and a health wait', graced.status < 300 && graced.body?.stopGraceSeconds === 90 && graced.body?.healthTimeoutSeconds === 120, JSON.stringify(graced).slice(0, 160))
  await goto(`/apps/${bpAppId}/?tab=config`)
  const gracedRuntime = await until(`document.getElementById('app-runtime')?.textContent ?? ''`,
    t => t.includes('Stop grace'), 'the Config tab never drew the runtime').catch(() => '')
  check('its Config tab shows the stop grace in seconds', /Stop grace\s*90 s/.test(gracedRuntime), gracedRuntime)
  check('…and the health wait', /Health wait\s*120 s/.test(gracedRuntime), gracedRuntime)

  // FJS-D2049: a release that failed is offered a rollback only where one began
  // replacing the last that worked. Same row both times; the step's start differs.
  const failDb = new Database(DB)
  failDb.run('PRAGMA busy_timeout = 5000')
  const brokenId = crypto.randomUUID(), swapId = crypto.randomUUID(), failedAt = new Date().toISOString()
  failDb.run(`INSERT INTO "deployment" (id, appId, workspaceId, status, configSnapshot, queuedAt, finishedAt, createdAt, updatedAt)
    VALUES (?, ?, ?, 'failed', '{}', ?, ?, ?, ?)`, [brokenId, bpAppId, bpApp.workspaceId, failedAt, failedAt, failedAt, failedAt])
  failDb.run(`INSERT INTO "deployment_step" (id, deploymentId, position, name, status) VALUES (?, ?, 0, 'Start container', 'skipped')`, [swapId, brokenId])
  const offers = async (path, button) => {
    await goto(path)
    await until(`document.body.innerText`, t => /Retry|Deploy again/.test(t), `${path} never drew the failed release`)
    return present(button)
  }
  check('a release that failed before its swap offers no rollback, on the app or on its own page',
    !await offers(`/apps/${bpAppId}/`, '#app-rollback') && !await offers(`/deployments/${brokenId}/`, '#deploy-rollback'))
  failDb.run(`UPDATE "deployment_step" SET status = 'failed', startedAt = ? WHERE id = ?`, [failedAt, swapId])
  check('one that failed during its swap offers it on both, beside the retry',
    await offers(`/apps/${bpAppId}/`, '#app-rollback') && await offers(`/deployments/${brokenId}/`, '#deploy-rollback'))
  check('…and says it puts back the last build that worked',
    (await evaluate(`document.getElementById('deploy-rollback')?.dataset.confirm ?? ''`)).includes('last build that worked'))
  failDb.run(`DELETE FROM "deployment_step" WHERE id = ?`, [swapId])
  failDb.run(`DELETE FROM "deployment" WHERE id = ?`, [brokenId])
  failDb.close()

  // The swap an app asks for (FJS-D1882): stop-first until the owner says otherwise.
  check('…and says the old release is stopped first while no swap is asked for',
    bpApp?.swap === 'stopFirst' && /Swap order\s*Stop the old release, then start the new one/.test(gracedRuntime), gracedRuntime)
  const swapped = await asOwner('PATCH', `/apps/${bpAppId}`, { swap: 'startFirst', version: graced.body?.version })
  check('an app takes start-first', swapped.status < 300 && swapped.body?.swap === 'startFirst', JSON.stringify(swapped).slice(0, 160))
  await goto(`/apps/${bpAppId}/?tab=config`)
  const swappedRuntime = await until(`document.getElementById('app-swap')?.textContent ?? ''`,
    t => t.includes('Start the new release'), 'the Config tab never drew the swap').catch(() => '')
  check('its Config tab says the new release starts first, and only for an expand',
    /Start the new release before stopping the old one\s*— only when the schema change is an expand/.test(swappedRuntime), swappedRuntime)
  check('…and that an app naming no health check swaps stop-first anyway (FJS-4012)',
    bpApp?.healthCheck == null && /this app names no health check, so it swaps stop-first/.test(swappedRuntime), swappedRuntime)
  await click('#app-more')
  await until(`!!document.getElementById('app-edit')`, v => v, 'the app menu never opened')
  await click('#app-edit')
  await until(`!!document.getElementById('app-edit-save')`, v => v, 'the app form never opened')
  check('the edit form offers the swap order, set to what the app asks',
    await evaluate(`document.querySelector('dialog[open] [name=swap]')?.value ?? ''`) === 'startFirst')

  // ─── Deploy on push (FJS-3393) ─────────────────────────────────────────
  console.log('\n  app detail — deploy on push')
  const gitApp = ((await apiGet('/apps')).body?.data ?? []).find(a => a.source?.kind === 'git')
  check('the seed holds a git-source app to enable push on', !!gitApp)
  await goto(`/apps/${gitApp?.id}/`)
  await until(`document.getElementById('app-status') !== null`, v => v, 'the git app never rendered')
  await evaluate(`[...document.querySelectorAll('#app-tabs [role=tab]')].find(b => b.textContent.trim() === 'config').click()`)
  await until(`document.getElementById('app-push-enable') !== null`, v => v, 'the Config tab offered no Enable deploy on push')
  await evaluate(`document.getElementById('app-push-enable').click()`)
  const pushSecret = await until(`document.getElementById('app-push-secret')?.textContent ?? ''`,
    t => t.length >= 32, 'enabling push never showed its secret')
  const pushUrl = await text('#app-push-url')
  check('enabling shows the webhook URL for this app, and a secret',
    pushUrl.includes(`/hooks/git/${gitApp.id}`) && /^[0-9a-f]{64}$/.test(pushSecret.trim()), pushUrl)
  check('the token URL carries the minted token', (await text('#app-push-token-url')).includes('bcpt_'))
  const pushRow = (await apiGet(`/apps/${gitApp.id}`)).body
  check('the row says push is on and no read carries the secret',
    pushRow?.isDeployedOnPush === true && !JSON.stringify(pushRow).includes(pushSecret.trim()), String(pushRow?.isDeployedOnPush))
  await until(`document.getElementById('app-push-off') !== null`, v => v, 'the card never offered Turn off')
  await evaluate(`document.getElementById('app-push-off').click()`)
  await until(`document.getElementById('app-push-enable') !== null && !document.getElementById('app-push-secret')`, v => v,
    'turning push off never cleared the keys')
  check('turning it off clears the row', (await apiGet(`/apps/${gitApp.id}`)).body?.isDeployedOnPush === false)

  // ─── Editors, and the way into /sites/ (FJS-D1230) ─────────────────────
  // A static site built from git, made here: an earlier section deletes the
  // seed's own first app, which is where the seed's Harbor Spa lived. The owner
  // holds no grant on it, so the Edit site link is absent until one is added
  // from the card.
  console.log('\n  app detail — editors')
  const madeSite = await apiPost('/apps', { environmentId: envId, name: 'Harbor Spa', slug: `harbor-spa-${process.pid}`,
    kind: 'static', source: { kind: 'git', repo: 'git@forgejo.local:acme/harbor-spa.git', branch: 'main', path: 'site' } })
  const harbor = madeSite.body
  check('a static git site is made', madeSite.status < 300 && !!harbor?.id, JSON.stringify(madeSite).slice(0, 200))
  const setSelect = (id, value) => evaluate(`(() => { const s = document.getElementById(${JSON.stringify(id)})
    if (!s) throw new Error('no #${id}'); s.value = ${JSON.stringify(value)}
    s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); return s.value })()`)
  await goto(`/apps/${harbor?.id}/`)
  await until(`document.getElementById('app-editors') !== null`, v => v, 'a git static app drew no Editors card')
  await until(`document.getElementById('app-editors-empty') !== null`, v => v, 'a site with no grants did not say so')
  check('no Edit site link while the owner holds no grant',
    await evaluate(`document.getElementById('app-edit-site') === null`))
  const roleValue = (email) => evaluate(`[...document.querySelectorAll('#app-editors-list li')].find(li => li.textContent.includes(${JSON.stringify(email)}))?.querySelector('select')?.value`)
  const adminControls = await evaluate(`['editor-role','editor-email','editor-member'].every(id => !document.getElementById(id)?.disabled)`)
  check('the controls are live for an owner', adminControls)

  // By member: the picker lists the workspace's members who hold no grant.
  const pickable = await evaluate(`[...document.querySelectorAll('#editor-member option')].filter(o => o.value).map(o => ({ value: o.value, label: o.textContent.trim() }))`)
  const member = pickable.find(o => !o.label.includes(EMAIL)) ?? pickable[0]
  const memberEmail = member?.label.split('·').pop().trim()
  check('the picker offers the workspace\'s members', pickable.length > 0 && !!memberEmail, JSON.stringify(pickable))
  await setSelect('editor-member', member?.value)
  await evaluate(`document.getElementById('editor-add-member').click()`)
  await until(`[...document.querySelectorAll('#app-editors-list li')].some(li => li.textContent.includes(${JSON.stringify(memberEmail)}))`, v => v, 'adding a member drew no row')
  check('a member is added with the default role', await roleValue(memberEmail) === 'edit')
  check('the added member leaves the picker',
    !(await evaluate(`[...document.querySelectorAll('#editor-member option')].some(o => o.value === ${JSON.stringify(member?.value)})`)))

  // A client who belongs to no workspace, by the address of their account.
  await fill({ 'editor-email': 'LEE@example.com' })
  await evaluate(`document.getElementById('editor-add-email').click()`)
  await until(`[...document.querySelectorAll('#app-editors-list li')].some(li => li.textContent.includes('Lee Carter'))`, v => v, `adding a client by email drew no row: ${await text('#app-editors-error')} / ${await evaluate(`document.getElementById('editor-email')?.tagName + ':' + document.getElementById('editor-email')?.value + ':' + document.getElementById('editor-add-email')?.disabled`)}`)
  check('a client is found by address in any case, and shown by name and address',
    (await evaluate(`[...document.querySelectorAll('#app-editors-list li')].find(li => li.textContent.includes('Lee Carter')).textContent.replace(/\\s+/g, ' ')`)).includes('lee@example.com'))

  // By email: an address with no account is the server's sentence, not an invite.
  await fill({ 'editor-email': 'nobody-here@example.com' })
  await evaluate(`document.getElementById('editor-add-email').click()`)
  const refused = await until(`document.getElementById('app-editors-error')?.textContent ?? ''`, t => t.length > 0, 'an unknown address showed no error')
  check('an address no account has is refused in the server\'s words', /No account has the address 'nobody-here@example\.com'/.test(refused), refused)

  // The owner adds themself by address, in capitals, as a publisher.
  await setSelect('editor-role', 'publish')
  await fill({ 'editor-email': EMAIL.toUpperCase() })
  await evaluate(`document.getElementById('editor-add-email').click()`)
  await until(`[...document.querySelectorAll('#app-editors-list li')].some(li => li.textContent.includes(${JSON.stringify(EMAIL)}))`, v => v, 'adding by email drew no row')
  check('an address finds its account whatever its case, with the chosen role', await roleValue(EMAIL) === 'publish')
  const grants = (await apiGet(`/appEditors?appId=${harbor.id}`)).body
  const granted = grants.data
  check('the API lists each grant with its narrow person',
    granted.length === 3 && granted.every(g => g.user && Object.keys(g.user).sort().join() === 'avatarUrl,email,id,name,nickname'),
    JSON.stringify(grants)?.slice(0, 400))

  // The link follows the grant, on the app screen and on the project's row.
  await until(`document.getElementById('app-edit-site') !== null`, v => v, 'a grant holder was offered no Edit site link')
  check('Edit site points at the site editor', await evaluate(`document.getElementById('app-edit-site').getAttribute('href')`) === `/sites/${harbor.id}/`)
  const harborFull = (await apiGet(`/apps/${harbor.id}`)).body
  await goto(`/projects/${harborFull.environment.projectId}/?env=${harborFull.environment.slug}`)
  await until(`document.getElementById('project-apps') !== null`, v => v, 'the project screen drew no apps table')
  await until(`document.querySelector('#project-apps [data-edit-site="${harbor.id}"]') !== null`, v => v, 'the project row offered no Edit site link')
  check('the project row links the site editor', await evaluate(`document.querySelector('#project-apps [data-edit-site="${harbor.id}"]').getAttribute('href')`) === `/sites/${harbor.id}/`)
  check('and only for the app held',
    await evaluate(`document.querySelectorAll('#project-apps [data-edit-site]').length`) === 1)

  // Change a role and remove a grant.
  await goto(`/apps/${harbor.id}/`)
  await until(`document.querySelectorAll('#app-editors-list li').length >= 3`, v => v, 'the grants did not come back')
  const leeRow = await evaluate(`[...document.querySelectorAll('#app-editors-list li')].find(li => li.textContent.includes('lee@example.com'))?.querySelector('select')?.id`)
  await setSelect(leeRow, 'publish')
  await until(`(() => { const li = [...document.querySelectorAll('#app-editors-list li')].find(li => li.textContent.includes('lee@example.com')); return li?.querySelector('select')?.value === 'publish' })()`, v => v, 'a role change did not stick')
  const leeGrant = granted.find(g => g.user?.email === 'lee@example.com')
  check('the role change reached the row', (await apiGet(`/appEditors/${leeGrant.id}`)).body?.role === 'publish')
  // The row is busy until the role change and its reload settle, and a
  // disabled button swallows the click: the drive pressed Remove inside that
  // window and waited for a dialog nothing had been asked to open.
  await until(`[...document.querySelectorAll('#app-editors-list li')].find(li => li.textContent.includes('lee@example.com'))?.querySelector('[id^=editor-remove-]')?.disabled === false`, v => v, 'the row stayed busy after the role change')
  await evaluate(`[...document.querySelectorAll('#app-editors-list li')].find(li => li.textContent.includes('lee@example.com')).querySelector('[id^=editor-remove-]').click()`)
  await until(`[...document.querySelectorAll('[role=dialog]')].some(d => d.textContent.includes('Remove this editor?'))`, v => v, 'Remove asked nothing first')
  await evaluate(`[...document.querySelectorAll('[role=dialog]')].find(d => d.textContent.includes('Remove this editor?')).querySelector('.cluster button:last-child').click()`)
  await until(`![...document.querySelectorAll('#app-editors-list li')].some(li => li.textContent.includes('lee@example.com'))`, v => v, 'removing a grant left its row')
  check('the removed grant is gone from the API', (await apiGet(`/appEditors/${leeGrant.id}`)).status === 404)

  // A git app that is not a static site has no card.
  const notSite = ((await apiGet('/apps')).body?.data ?? []).find(a => a.source?.kind === 'git' && a.kind !== 'static')
  if (notSite) {
    await goto(`/apps/${notSite.id}/`)
    await until(`document.getElementById('app-status') !== null`, v => v, 'the non-static git app never rendered')
    check('an app that is not a static site has no Editors card', await evaluate(`document.getElementById('app-editors') === null`))
  } else console.log('  (no git app that is not static in the seed: the negative card case is not driven)')

  // ─── Creation ends in Connect your repository (FJS-D1558) ──────────────
  // The credentials are in the create's answer and nowhere else, so the form
  // gives way to one panel that shows the deploy key and the webhook once.
  console.log('\n  /projects/create/ — connect your repository')
  const onlineBox = ((await apiGet('/servers?$limit=200')).body?.data ?? []).find(s => s.status === 'online')
  check('the seed holds an online server to place the app on', !!onlineBox)
  await goto('/projects/create/')
  await until(`document.getElementById('from-repo') !== null`, v => v, 'the create page never offered From a repository')
  await click('#from-repo')
  await until(`document.getElementById('serverId') !== null`, v => v, 'the repository fields never showed')
  const connectTag = String(Math.floor(Math.random() * 9000) + 1000)
  check('the form asks for no host port — the server picks it (FJS-D1557)', !(await present('#from-repo-fields [name=port]')))
  await fill({ name: `Connect ${connectTag}`, repo: 'git@github.com:acme/connect.git',
               dockerfile: 'FROM oven/bun:1\n', serverId: onlineBox.id })
  check('Deploy on push appears once a server is picked, and starts on',
    await until(`document.getElementById('deploy-on-push')?.checked ?? null`, v => v !== null, 'the switch never appeared'))
  await click('#create-submit')
  const connectSecret = await until(`document.getElementById('connect-push-secret')?.textContent ?? ''`,
    t => t.length >= 32, 'creating never showed the Connect your repository panel')
  const connectUrl = await text('#connect-push-url')
  const connectApp = ((await apiGet('/apps?$limit=200')).body?.data ?? []).find(a => a.name === `Connect ${connectTag}`)
  check('the panel shows the webhook URL for the new app, and a secret',
    !!connectApp && connectUrl.includes(`/hooks/git/${connectApp.id}`) && /^[0-9a-f]{64}$/.test(connectSecret.trim()), connectUrl)
  check('the token URL carries the minted token', (await text('#connect-push-token-url')).includes('bcpt_'))
  check('the deploy key is on the same panel, or the machine\'s reason is',
    (await evaluate(`!!(document.getElementById('connect-deploy-key') || document.getElementById('connect-deploy-key-note'))`)))
  check('the form is gone and the panel says it is shown once',
    (await evaluate(`!document.getElementById('create-submit') && !!document.getElementById('connect-once')`)))
  const connectRow = (await apiGet(`/apps/${connectApp?.id}`)).body
  check('the row says push is on and no read carries the secret',
    connectRow?.isDeployedOnPush === true && !JSON.stringify(connectRow).includes(connectSecret.trim()), String(connectRow?.isDeployedOnPush))
  check('and the machine picked its host port, which no other App there publishes',
    Number.isInteger(connectRow?.port) && connectRow.port >= 10000 && !(connectRow.portsTaken ?? []).includes(connectRow.port), String(connectRow?.port))
  await click('#connect-done')
  await until(`location.pathname`, p => p === `/apps/${connectApp?.id}/`, 'Open the app never reached the App page')
  await until(`document.getElementById('app-status') !== null`, v => v, 'the App page never rendered')
  check('Open the app lands on the App page, and nothing there shows the secret',
    !(await body()).includes(connectSecret.trim()))

  // ─── Basecamp makes the GitHub trip (FJS-D1571) ────────────────────────
  // With a GitHub token in the workspace the form offers Connect, and the
  // panel says done where it said add these. The seed's machine makes no key,
  // so the hook is the half written, and the sink holds what was sent.
  console.log('\n  /projects/create/ — connected at GitHub')
  const gh = await apiPost('/secrets', { name: 'gh-drive', kind: 'providerKey', providerKind: 'github', data: 'github_pat_devtoken' })
  check('a GitHub token is accepted as a provider key', gh.status === 201 || gh.status === 200, JSON.stringify(gh.body).slice(0, 160))
  await goto('/projects/create/')
  await until(`document.getElementById('from-repo') !== null`, v => v, 'the create page never offered From a repository')
  await click('#from-repo')
  await until(`document.getElementById('serverId') !== null`, v => v, 'the repository fields never showed')
  const linkedTag = String(Math.floor(Math.random() * 9000) + 1000)
  await fill({ name: `Linked ${linkedTag}`, repo: 'git@github.com:sink-owner/app.git',
               dockerfile: 'FROM oven/bun:1\n', serverId: onlineBox.id })
  check('Connect at GitHub appears for a GitHub repository, and starts on',
    await until(`document.getElementById('connect-github')?.checked ?? null`, v => v !== null, 'the switch never appeared'))
  await click('#create-submit')
  await until(`!!document.getElementById('connect-push-done')`, v => v, 'the panel never said the webhook was added')
  check('the webhook half says done, and no secret is left to copy',
    await evaluate(`!document.getElementById('connect-push-secret') && !document.getElementById('connect-once')`))
  const linkedApp = ((await apiGet('/apps?$limit=200')).body?.data ?? []).find(a => a.name === `Linked ${linkedTag}`)
  const ghHooks = await fetch(`${GH_SINK}/repos/sink-owner/app/hooks`, {
    headers: { authorization: 'Bearer github_pat_devtoken', 'user-agent': 'verify-screens' },
  }).then(r => r.json())
  check('the hook is on the repository at GitHub, pointed at the new app',
    !!linkedApp && ghHooks.some(h => h.config?.url?.endsWith(`/hooks/git/${linkedApp.id}`)), JSON.stringify(ghHooks).slice(0, 200))
  // No build has run, so no clone exists: only the token can answer the import.
  await goto(`/apps/${linkedApp?.id}/`)
  await until(`document.getElementById('app-dockerfile-import') !== null`, v => v, 'the App page offered no Import from repository')
  await click('#app-dockerfile-import')
  const importSays = await until(`document.getElementById('app-dockerfile-says')?.textContent ?? ''`, t => t.length > 0,
    'Import from repository never answered')
  check('Import from repository reads GitHub through the token before any build, and says so',
    /Filled from Dockerfile in the repository/.test(importSays)
      && (await evaluate(`document.querySelector('#app-dockerfile-body textarea, textarea#app-dockerfile-body')?.value ?? ''`)).includes('EXPOSE 3000'),
    importSays)

  // ─── A second environment connects from the App page (FJS-D2051) ───────
  // A development App tracking `dev` on the repository production was made
  // from: Connect writes its own hook beside production's. On production,
  // whose push is on, Connect leaves the hook and says so (FJS-D2052).
  console.log('\n  app detail — connect at GitHub')
  const linkedRow = (await apiGet(`/apps/${linkedApp?.id}`)).body
  const devEnv = (await apiPost('/environments', {
    projectId: linkedRow?.environment?.projectId, name: 'development', slug: 'development', tier: 'development',
  })).body
  const devApp = (await apiPost('/apps', {
    environmentId: devEnv?.id, name: `Linked dev ${linkedTag}`, kind: 'container',
    source: { kind: 'git', repo: 'git@github.com:sink-owner/app.git', branch: 'dev', dockerfile: 'FROM oven/bun:1\n' },
  })).body
  const devPlaced = await apiCall('POST', `/apps/${devApp?.id}`, { serverId: onlineBox.id }, 'place')
  check('a development App on the same repository is made and placed', devPlaced.status < 300, JSON.stringify(devPlaced.body).slice(0, 160))
  await goto(`/apps/${devApp?.id}/?tab=config`)
  await until(`document.getElementById('app-push-connect') !== null`, v => v, 'the Config tab offered no Connect to GitHub')
  await click('#app-push-connect')
  const devSays = await until(`document.getElementById('app-push-connect-says')?.textContent ?? ''`, t => t.length > 0,
    'Connect to GitHub never answered')
  check('Connect says the webhook was added, with the workspace token', /Webhook added at GitHub with gh-drive/.test(devSays), devSays)
  check('…and no secret is left to copy', !(await present('#app-push-secret')))
  const devHooks = await fetch(`${GH_SINK}/repos/sink-owner/app/hooks`, {
    headers: { authorization: 'Bearer github_pat_devtoken', 'user-agent': 'verify-screens' },
  }).then(r => r.json())
  check('the repository holds a hook for each App, production\'s and development\'s',
    devHooks.some(h => h.config?.url?.endsWith(`/hooks/git/${devApp?.id}`))
      && devHooks.some(h => h.config?.url?.endsWith(`/hooks/git/${linkedApp?.id}`)), JSON.stringify(devHooks).slice(0, 200))
  check('the development App\'s push is on', (await apiGet(`/apps/${devApp?.id}`)).body?.isDeployedOnPush === true)
  await goto(`/apps/${linkedApp?.id}/?tab=config`)
  await until(`document.getElementById('app-push-connect') !== null`, v => v, 'production\'s Config tab offered no Connect to GitHub')
  await click('#app-push-connect')
  const prodSays = await until(`document.getElementById('app-push-connect-says')?.textContent ?? ''`, t => t.length > 0,
    'Connect on production never answered')
  check('Connect on an App whose push is on leaves its hook and says so', /already on, so its webhook was left as it is/.test(prodSays), prodSays)

  // ─── The door each release came through ────────────────────────────────
  // Nothing else on a row tells a build from a computer from a push, so the overview's
  // notice and the Releases tab both read the trigger; the seed draws it.
  console.log('\n  app detail — the door on each release')
  let computerApp = null
  for (const a of (await apiGet('/apps?$limit=200')).body?.data ?? []) {
    const full = (await apiGet(`/apps/${a.id}`)).body
    if (full?.recent_deployments?.find(d => d.status === 'success')?.trigger === 'laptop') { computerApp = full; break }
  }
  check('the seed has an app whose live release is a build from a computer', !!computerApp)
  await goto(`/apps/${computerApp?.id}/`)
  await until(`!!document.getElementById('app-live-build')`, v => v, 'the overview never said a build from a computer is live')
  const liveNote = await text('#app-live-build')
  check('the overview says a build from a computer is live, and what replaces it',
    /build from a computer is live/.test(liveNote) && (computerApp?.source?.kind !== 'git' || /next push/.test(liveNote)), liveNote)
  await evaluate(`[...document.querySelectorAll('#app-tabs [role=tab]')].find(b => b.textContent.trim() === 'releases').click()`)
  const doors = await until(`[...document.querySelectorAll('#app-releases tbody tr')].map(tr => tr.children[4]?.textContent.trim() ?? '')`,
    v => v.length > 0, 'the Releases tab never listed rows')
  const expectedDoors = (computerApp?.recent_deployments ?? []).map(d => d.trigger === 'laptop' ? 'computer' : d.trigger)
  check('the Releases tab names each row\'s door',
    doors.length === expectedDoors.length && doors.every((t, i) => t.startsWith(expectedDoors[i])), JSON.stringify(doors))

  // ─── Home's fleet summary ──────────────────────────────────────────────
  console.log('\n  home — the fleet summary')
  await goto('/')
  const tiles = await until(`[...document.querySelectorAll('#fleet-summary .tile')]
      .map(t => ({ label: t.querySelector('.tile-label')?.textContent.trim(), value: t.querySelector('.tile-value')?.textContent.trim() }))`,
    ts => ts.length === 4 && ts.every(t => t.value), 'the summary tiles never filled in')
  const sum = (await apiCall('POST', '/infra', null, 'summary')).body
  const tile = label => tiles.find(t => t.label === label)?.value
  check('Machines is the server\'s count', tile('Machines') === String(sum?.servers?.total), `${tile('Machines')} vs ${sum?.servers?.total}`)
  check('Apps counts the one just deployed', tile('Apps') === String(sum?.apps?.total) && sum.apps.total > 0,
    `${tile('Apps')} vs ${sum?.apps?.total}`)
  check('Releases today and Alerts firing match too',
    tile('Releases today') === String(sum?.releases?.total) && tile('Alerts firing') === String(sum?.alerts?.firing),
    JSON.stringify(tiles))
  check('each tile opens its list', await evaluate(
    `[...document.querySelectorAll('#fleet-summary a.tile')].map(a => a.getAttribute('href')).join(' ')`) === '/servers/ /apps/ /deployments/ /alerts/')

  // FAILED. The API is stopped under a page that is already signed in, and the
  // next screen is reached by CLICKING — a client-side navigation, so the
  // session stays in memory and the only thing that fails is this screen's own
  // read. That is the shape of the flake that filed this. A full page load
  // instead exercises a different path entirely, asserted below.
  //
  // `detached: true` means the child leads its own process GROUP and
  // `bun api/index.ts` spawns under it, so killing the pid alone leaves the app
  // holding the port and the read is answered by a process that never went away
  // (`FJS-740`, one layer along). The negative pid is the group.
  try { process.kill(-api.pid, 'SIGTERM') } catch { try { api.kill('SIGTERM') } catch {} }
  // Probed from node against the API's own port. Asked through the page it goes
  // via vite's proxy, which answers 500 rather than refusing the connection — a
  // resolved fetch, so *is it down* would read as *it is up*.
  {
    const deadline = Date.now() + 10_000
    let down = false
    while (Date.now() < deadline && !down) {
      try { await fetch(`http://localhost:${API_PORT}/health`, { signal: AbortSignal.timeout(500) }) }
      catch { down = true }
      if (!down) await sleep(250)
    }
    check('the API really stopped, so the next read cannot be answered', down)
  }

  // The SAME URL as the *gone* rows above, which is the sharpest pair this
  // drive can make: one address, two reasons for having no record, two
  // sentences. It has to be a record nothing has read — a node already in the
  // client's store answers from memory with the API down, which is correct and
  // would have made this row green against the bug. The link is injected and
  // clicked so the router handles it: `Page.navigate` is a full load, whose
  // session restore is the other path (asserted below).
  await evaluate(`(() => {
    const a = document.createElement('a')
    a.href = '/apps/00000000-0000-4000-8000-0000000000ff/'
    a.id = 'drive-nav'
    document.body.appendChild(a)
    a.click()
  })()`)
  await until(`location.pathname.startsWith('/apps/') && document.querySelector('h1')?.textContent || ''`,
    t => t && t !== 'Loading…', 'a failed load rendered no heading')
  const failHeading = (await text('h1')).trim()
  check('a load that FAILED does not say the record was deleted',
    failHeading !== 'App not found', failHeading)
  check('it says it could not load, in a heading a screen reader lands on',
    failHeading === 'Could not load this app', failHeading)
  check('and it offers a retry, which is the whole difference from gone',
    (await body()).includes('Try again'))

  // A FULL load with the API down: the proxy answers 502, which is silence and
  // not the server speaking (`FJS-3704`), so the remembered session is
  // restored rather than signed out. The person stays where they asked to be,
  // and the record that could not be read says so, with the same retry.
  await goto(`/apps/${realId}/`)
  await until(`location.pathname.startsWith('/apps/') && document.querySelector('h1')?.textContent || ''`,
    t => t && t !== 'Loading…', 'a full load with no API rendered no heading')
  const landed = await evaluate(`location.pathname`)
  check('a full load with no API keeps the session rather than signing out',
    landed === `/apps/${realId}/`, landed)
  check('and the record it could not read says so, with a retry',
    (await text('h1'))?.trim() === 'Could not load this app' && (await body()).includes('Try again'),
    (await body()).replace(/\s+/g, ' ').slice(0, 160))

  // ─── The console ───────────────────────────────────────────────────────
  console.log('\n  the console')
  check('no console errors or warnings across every screen',
    consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '))

} catch (e) {
  bad('the run stopped', e.message)
}

console.log(`\n${failed ? '✗' : '✓'} ${passed}/${passed + failed} checks passed\n`)
await cleanup()
process.exit(failed ? 1 : 0)
