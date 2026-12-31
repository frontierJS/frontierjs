#!/usr/bin/env node
// web/test/verify-clerk.mjs — /clerk/ reads a Clerk repo: today's journal, a
// search that opens a source, and the one-hop plex between wiki pages.
//
//   bun web/test/verify-clerk.mjs
//   API_PORT=7121 UI_PORT=7021 bun web/test/verify-clerk.mjs   # pin the ports
//   CLERK_SHOTS=/some/dir bun web/test/verify-clerk.mjs         # also save screenshots there
//
// Starts and stops its own database, API, web server and Chrome. CLERK_DIR
// points at a repo this drive seeds in a temp directory; the owner's
// ~/vision/clerk is fingerprinted before and after and must not have changed.
//
// Ingest runs against a fixture page this drive serves and a stand-in `claude`
// that writes a wiki page, a journal line and an index entry, so no model and
// no network are involved. The same stand-in tells an ask, a keep and an ingest
// apart by argv and prompt, answers an ask with a link to the fixture's wiki
// page, and says in its answer whether it was started with --resume; the scratch repo is a real git repo, so Accept's
// commit and Discard's clean tree are read from git itself.
//
// Phase 7, action items: the same API runs with a scratch chat database this drive seeds
// (an open room, a direct and a private one, a bot) and TODOS_BIN pointed at a stand-in
// `basecamp` whose answers are files in a scratch folder; the stand-in `claude` answers an
// action check from the same folder and records the prompt, so what reached the model is
// read back. CHAT_DATABASE_URL points at the scratch file, never the owner's chat.db. The
// to-do is made from a Basecamp item: a message item's link needs a chat server.
//
// The chat's commands: stand-in `tpm` and `workbench` on the API's PATH, and skills in a
// scratch HOME. A question of `RUN <command>` makes the stand-in `claude` put that command
// to the host and run it only when allowed, so what the program was told is read back.
//
// ─── Traps ───────────────────────────────────────────────────────────────
//
//   A link inside the rendered file is clicked as a real anchor, so a link the
//   page failed to intercept navigates the browser and the pathname gives it
//   away. Workbench lives in the global port block, which has no slot for a
//   drive, so both servers take an OS-chosen port. `bun run web` spawns vite,
//   so cleanup kills the process GROUP.

import { execFileSync, spawn } from 'node:child_process'
import { createServer as createHttp } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { Database } from 'bun:sqlite'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

async function cleanup() {
  for (const c of children) { try { process.kill(-c.pid, 'SIGTERM') } catch { try { c.kill?.() } catch {} } }
  await sleep(500)
  for (const c of children) { try { process.kill(-c.pid, 'SIGKILL') } catch {} }
  await browser?.close()
  fixture.close()
  rmSync(SCRATCH, { recursive: true, force: true })
}
function fail(msg) { console.error(`\n✗ ${msg}\n`); cleanup().then(() => process.exit(1)) }
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => cleanup().then(() => process.exit(130)))

for (const [name, port] of [['API', API_PORT], ['web', WEB_PORT]]) {
  const answered = await fetch(`http://localhost:${port}/`).then(() => true).catch(() => false)
  if (answered) fail(`Something already answers on :${port} (${name}). Stop it — this drive would test it instead.`)
}

// ─── the scratch repo ────────────────────────────────────────────────────

const SCRATCH = mkdtempSync(join(tmpdir(), 'workbench-clerk-'))
const REPO    = join(SCRATCH, 'clerk')
const put = (rel, text) => { mkdirSync(dirname(join(REPO, rel)), { recursive: true }); writeFileSync(join(REPO, rel), text) }

const p = n => String(n).padStart(2, '0')
const now   = new Date()
const TODAY = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
const SOURCE = 'sources/2026-12-18-zebra-post.md'

put('index.md', '# Index\n\n- [Cloud](wiki/cloud.md) — the parent\n- [SSH keys](wiki/keys.md) — keys\n- [Boxes](wiki/boxes.md) — boxes\n')
put(`journal/${TODAY}.md`, `# ${TODAY}\n\n## Read\n- ingested [the zebrafish post](../${SOURCE}) → [SSH keys](../wiki/keys.md)\n`)
put('journal/2026-12-01.md', '# 2026-12-01\n\n## Decided\n- an older day\n')
put(SOURCE, '---\nurl: https://example.com/zebra\ntitle: The zebrafish post\ntrust: untrusted\n---\n\nThe zebrafish migrates at night.\n\n[click](javascript:alert(1)) and [out](https://example.com/out)\n')
put('wiki/cloud.md', '---\ntype: project\n---\n\n# Cloud\n\nThe parent of the others.\n')
put('wiki/keys.md', '---\ntype: resource\nup:\n  - "[[cloud]]"\n  - "[[ghost]]"\nsame:\n  - "[[boxes]]"\n---\n\n# SSH keys\n\nSee [boxes](boxes.md) and the [post](../sources/2026-12-18-zebra-post.md).\n')
put('wiki/boxes.md', '---\ntype: note\nup:\n  - "[[cloud]]"\n---\n\n# Boxes\n')

const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8' })
git('init', '-q', '-b', 'main')
git('config', 'user.email', 'drive@example.com')
git('config', 'user.name', 'Drive')
git('config', 'commit.gpgsign', 'false')
git('add', '-A')
git('commit', '-qm', 'seed')
const commitCount = () => Number(git('rev-list', '--count', 'HEAD').trim())
const porcelain   = () => git('status', '--porcelain').trim()

// Realpath: the API answers a folder's real path, and a temp dir may sit behind a link.
const OPENED = join(realpathSync(SCRATCH), 'opened')
mkdirSync(join(OPENED, 'inner'), { recursive: true })

const BCDIR = join(SCRATCH, 'bc')
mkdirSync(BCDIR)
const FAKE_BASECAMP = join(SCRATCH, 'basecamp')
writeFileSync(FAKE_BASECAMP, String.raw`#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2).filter(x => x !== '--json'), d = __DIR__
const read = (f, or) => { try { return JSON.parse(fs.readFileSync(d + '/' + f, 'utf8')) } catch { return or } }
const out = data => { console.log(JSON.stringify({ ok: true, data })); process.exit(0) }
fs.appendFileSync(d + '/calls', JSON.stringify(a) + '\n')
if (fs.existsSync(d + '/down')) { console.log(JSON.stringify({ ok: false, error: 'Not logged in', code: 'auth_required' })); process.exit(1) }
if (a[0] === 'api') {
  const m = /type=(\w+).*page=(\d+)/.exec(a[2])
  if (m) out(m[2] === '1' ? read(m[1] + '.json', []) : [])
  if (/^\/projects\/\d+\.json/.test(a[2])) out({ dock: [{ name: 'todoset', enabled: true, id: 7 }] })
  if (/todolists\.json/.test(a[2])) out([{ id: 11, name: 'Dev' }])
}
if (a[0] === 'projects') out(read('projects.json', []))
if (a[0] === 'people') out(read('people.json', []))
if (a[0] === 'assignments') out(a[2] === 'overdue' ? read('todos.json', []) : [])
if (a[0] === 'todos' && a[1] === 'create') out({ app_url: 'https://app.basecamp.com/1/buckets/2/todos/99' })
console.error('unexpected ' + a.join(' ')); process.exit(2)
`.replaceAll('__DIR__', JSON.stringify(BCDIR)))
chmodSync(FAKE_BASECAMP, 0o755)

const HOME  = join(SCRATCH, 'home')
const BIN   = join(SCRATCH, 'bin')
const CALLS = join(SCRATCH, 'program-calls')
mkdirSync(BIN)
mkdirSync(join(HOME, 'code'), { recursive: true })
for (const name of ['basecamp', 'tpm', 'workbench', 'daily-check']) {
  mkdirSync(join(HOME, '.claude', 'skills', name), { recursive: true })
  writeFileSync(join(HOME, '.claude', 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: The scratch ${name} skill, for this drive.\n---\n`)
}
for (const name of ['tpm', 'workbench']) {
  writeFileSync(join(BIN, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(CALLS)}\n`)
  chmodSync(join(BIN, name), 0o755)
}
const calls = () => existsSync(CALLS) ? readFileSync(CALLS, 'utf8').trim().split('\n') : []

const FAKE_CLAUDE = join(SCRATCH, 'fake-claude')
writeFileSync(FAKE_CLAUDE, String.raw`#!/usr/bin/env node
const fs = require('fs')
let input = ''
const out = o => console.log(JSON.stringify(o))
const waiting = new Map()
if (!process.argv.includes('--permission-prompt-tool')) {
  process.stdin.on('data', d => input += d)
  process.stdin.on('end', () => run())
} else require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
  if (m.type === 'control_response') return waiting.get(m.response.request_id)(m.response.response)
  input = m.message.content.map(b => b.text).join('')
  // STORE <path> <text> writes a page the way the Write tool does; LOOK <folder> lists one.
  const page = /\n\nSTORE (\S+) (.+)$/.exec(input), look = /\n\nLOOK (.+)$/.exec(input)?.[1]
  const command = /\n\nRUN (.+)$/.exec(input)?.[1]
  if (page || look) {
    const file_path = page && process.cwd() + '/' + page[1]
    out({ type: 'system', subtype: 'init', session_id: require('crypto').randomUUID() })
    waiting.set('p1', answer => {
      if (page && answer.behavior === 'allow') fs.writeFileSync(file_path, '---\ntype: resource\n---\n\n# ' + page[2] + '\n')
      const text = answer.behavior === 'allow' ? page ? 'Drafted ' + page[1] + '.' : 'I looked.' : answer.message
      out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
      out({ type: 'result', subtype: 'success', is_error: false, result: text })
    })
    return out({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: page ? 'Write' : 'Glob', input: page ? { file_path, content: page[2] } : { pattern: '**/*', path: look }, tool_use_id: 't1' } })
  }
  if (!command) return run()
  fs.writeFileSync(__DIR__ + '/asks.ndjson', JSON.stringify(process.argv.slice(2)) + '\n', { flag: 'a' })
  out({ type: 'system', subtype: 'init', session_id: require('crypto').randomUUID() })
  waiting.set('p1', answer => {
    if (answer.behavior === 'allow') require('child_process').execSync(command)
    const text = answer.behavior === 'allow' ? 'It ran.' : 'It did not run.'
    out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: text })
  })
  out({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command }, tool_use_id: 't1' } })
})
const run = () => {
  const argv = process.argv.slice(2)
  if (input.includes('<posts>')) {
    // An action check: record the prompt, answer the spec in answer.json after a pause the page can show.
    const d = __DIR__
    fs.appendFileSync(d + '/prompts.txt', input + '\n=====\n')
    const spec = JSON.parse(fs.readFileSync(d + '/answer.json', 'utf8'))
    const num = t => { const l = input.split('\n').find(x => x.includes(t) && /^\[\d+\]/.test(x)); return l ? Number(/^\[(\d+)\]/.exec(l)[1]) : 0 }
    const items = (spec.items || []).map(i => ({ ...i, post: num(i.post) }))
    return setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { items, settled: [] } }), 1500)
  }
  if (input.includes('<data>')) {
    return setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: { first: 'Send Ann the logo files', points: [
      { section: 'late', label: 'Site', text: 'Renew the domain', when: 'Jan 1' }, { section: 'you', label: 'Ann', text: 'Send the logo files', when: '' },
      { section: 'others', label: 'Vlad', text: 'Fix the XSS thing', when: '' }, { section: 'journal', label: 'SSH keys', text: 'Read the key post', when: '' },
      { section: 'nowhere', label: 'X', text: 'DROPPED', when: '' }] } }), 800)
  }
  const edit = !argv.includes('--permission-prompt-tool') && (argv[argv.indexOf('--tools') + 1] || '').includes('Edit')
  const resumed = argv.includes('--resume')
  if (edit && input.includes('## Asked')) {
    // Keep this: one line under today's ## Asked.
    const day = /journal\/(\d{4}-\d\d-\d\d)\.md/.exec(input)[1]
    const file = 'journal/' + day + '.md'
    const line = '- "kept" → answered from [SSH keys](../wiki/keys.md)\n'
    if (fs.existsSync(file)) fs.appendFileSync(file, '\n## Asked\n' + line)
    else fs.writeFileSync(file, '# ' + day + '\n\n## Asked\n' + line)
    return out({ type: 'result', subtype: 'success', is_error: false, result: 'Filed one line under ## Asked.' })
  }
  if (edit) {
    const source = /sources\/[\w.-]+\.md/.exec(input)[0]
    fs.mkdirSync('wiki', { recursive: true })
    fs.mkdirSync('journal', { recursive: true })
    fs.writeFileSync('wiki/zebrafish.md', '---\ntype: note\n---\n\n# Zebrafish\n\nStripes form in a day. (' + source + ')\n')
    fs.writeFileSync('journal/2099-01-01.md', '# 2099-01-01\n\n## Read\n- ingested ' + source + '\n')
    fs.appendFileSync('index.md', '- [Zebrafish](wiki/zebrafish.md)\n')
    return out({ type: 'result', subtype: 'success', is_error: false, result: 'Review: stripes form in a day.\n\nNext steps:\n\n- journal: try one' })
  }
  if (input) fs.appendFileSync(__DIR__ + '/asks.ndjson', JSON.stringify(argv) + '\n')
  // An ask: a session, a streamed start, then the cited answer.
  const sid = require('crypto').randomUUID()
  const kept = process.env.CLAUDE_CONFIG_DIR + '/projects/-repo/'
  fs.mkdirSync(kept, { recursive: true })
  // Workbench also starts claude with no prompt, to ask it about itself.
  if (input) fs.writeFileSync(kept + sid + '.jsonl', input)
  out({ type: 'system', subtype: 'init', session_id: sid })
  out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Reading the wiki. ' } } })
  const text = (resumed ? 'Resumed the chat: the older keys are in ' : 'The post says stripes form at night; see ') + '[SSH keys](wiki/keys.md).'
  setTimeout(() => {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: process.cwd() + '/index.md' } }] } })
    out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: text })
  }, 2500)
}
`.replaceAll('__DIR__', JSON.stringify(BCDIR)))
chmodSync(FAKE_CLAUDE, 0o755)

const para = n => `<p>Paragraph ${n}: the zebrafish embryo develops a stripe pattern within a day, and the <a href="/lab/stripes">stripe study</a> follows each cell through that time.</p>`
const FIXTURE = `<!doctype html><html><head><title>Zebrafish stripes | The Lab</title></head><body>
<nav><ul>${Array.from({ length: 40 }, (_, i) => `<li><a href="/menu/${i}">Menu item number ${i} with a long label</a></li>`).join('')}</ul></nav>
<main><h1>Zebrafish stripes</h1>${[1, 2, 3, 4].map(para).join('')}<pre><code>fish --stripes</code></pre></main></body></html>`
const fixture = createHttp((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(FIXTURE) })
await new Promise(done => fixture.listen(0, '127.0.0.1', done))
const FIXTURE_URL = `http://127.0.0.1:${fixture.address().port}/post`

// The owner's repo, fingerprinted before and after: file names and mtimes.
const REAL = join(homedir(), 'vision', 'clerk')
const fingerprint = () => {
  if (!existsSync(REAL)) return 'absent'
  const out = []
  const walk = dir => { for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name)
    if (e.isDirectory()) walk(abs); else out.push(`${abs}:${statSync(abs).mtimeMs}`)
  } }
  walk(REAL)
  return out.sort().join('\n')
}
const realBefore = fingerprint()

const CHAT_DB = join(SCRATCH, 'chat.db')
const CLAUDE_DIR = join(SCRATCH, 'claude')
children.push(spawn('bun', ['api/index.ts'], {
  cwd: PKG, stdio: 'ignore', detached: true,
  env: { ...process.env, HOME, PATH: `${BIN}:${process.env.PATH}`, DATABASE_URL: join(SCRATCH, 'workbench.db'), AUDIT_PATH: join(SCRATCH, 'audit.db'),
         FRONTIER_APP_URL: BASE, PORT: String(API_PORT), WORKBENCH_KEY: KEY, CLERK_DIR: REPO,
         WORKBENCH_DIR: join(SCRATCH, 'workbench'), CLAUDE_CONFIG_DIR: CLAUDE_DIR, CLAUDE_BIN: FAKE_CLAUDE, TODOS_BIN: FAKE_BASECAMP, CHAT_DATABASE_URL: CHAT_DB, XDG_CONFIG_HOME: join(SCRATCH, 'xdg') },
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
const snap = async name => { if (process.env.CLERK_SHOTS) mkdirSync(process.env.CLERK_SHOTS, { recursive: true }); if (process.env.CLERK_SHOTS) await browser.shot(join(process.env.CLERK_SHOTS, `${name}.png`)) }
const goto = async path => { await send('Page.navigate', { url: BASE + path }); await sleep(1200) }

const tid    = id => `document.querySelector('[data-testid="${id}"]')`
const click  = id => evaluate(`(() => { const e = ${tid(id)}; if (!e) throw new Error('no ${id}'); e.click() })()`)
const clickA = href => evaluate(`(() => { const a = document.querySelector('.fjs-markdown a[href=${JSON.stringify(href)}]'); if (!a) throw new Error('no link ${href}'); a.click() })()`)
const fileText = () => evaluate(`${tid('file')}?.textContent.replace(/\\s+/g, ' ') ?? ''`)
const onFile   = (path, label) => until(`${tid('file')}?.dataset.path ?? ''`, v => v === path, label)
const pathname = () => evaluate('location.pathname')

const consoleErrors = []
browser.on('Runtime.consoleAPICalled', (pp) => {
  if (pp.type !== 'error') return
  const t = pp.args.map(a => a.value ?? a.description ?? '').join(' ')
  if (!/favicon|\[vite\]/i.test(t)) consoleErrors.push(t)
})

try {
  await goto('/login/')
  await until(`!!document.getElementById('key')`, v => v, 'the sign-in form never rendered')
  await evaluate(`(() => { const el = document.getElementById('key'); el.value = ${JSON.stringify(KEY)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await evaluate(`document.querySelector('button[type=submit]').click()`)
  await until(`location.pathname`, pn => pn === '/home/', 'sign-in never landed on home')
  ok('signed in with the pass-phrase')

  console.log('\n  /clerk/ — today, the days, the index')
  await goto('/clerk/')
  await onFile(`journal/${TODAY}.md`, 'today\'s journal never opened')
  check('the page names the scratch repo', (await evaluate(`document.querySelector('.clerk-head')?.textContent ?? ''`)).includes(REPO))
  check('today\'s journal is shown', (await fileText()).includes('ingested the zebrafish post'), await fileText())
  const days = await evaluate(`[...document.querySelectorAll('[data-testid=days] button')].map(b => b.textContent.trim())`)
  check('the recent days list both journal files, newest first', JSON.stringify(days) === JSON.stringify([TODAY, '2026-12-01']), JSON.stringify(days))
  await evaluate(`document.querySelectorAll('[data-testid=days] button')[1].click()`)
  await onFile('journal/2026-12-01.md', 'a recent day never opened')
  check('a recent day opens', (await fileText()).includes('an older day'))
  await click('index')
  await onFile('index.md', 'the index never opened')
  check('the index opens', (await fileText()).includes('the parent'))
  await clickA('wiki/cloud.md')
  await onFile('wiki/cloud.md', 'a link in the index never opened a page')
  check('a relative link opens in the view, not the browser', await pathname() === '/clerk/', await pathname())

  console.log('\n  search — a word from the source')
  await evaluate(`(() => { const el = ${tid('query')}; el.value = 'ZEBRAFISH'; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
  await click('search')
  await until(`!!${tid('results')}`, v => v, 'no results came back')
  const hitList = await evaluate(`[...document.querySelectorAll('[data-testid=hit]')].map(b => b.textContent.trim())`)
  check('the source and the journal both answer', hitList.some(h => h.startsWith(`${SOURCE}:`)) && hitList.some(h => h.startsWith(`journal/${TODAY}.md:`)), JSON.stringify(hitList))
  await evaluate(`[...document.querySelectorAll('[data-testid=hit]')].find(b => b.textContent.startsWith(${JSON.stringify(SOURCE)})).click()`)
  await onFile(SOURCE, 'the hit never opened the source')
  check('the source text is shown', (await fileText()).includes('The zebrafish migrates at night'))
  check('a source says it is untrusted', await evaluate(`!!${tid('untrusted')}`))
  check('no javascript: link survives', await evaluate(`![...document.querySelectorAll('.fjs-markdown a')].some(a => /^\\s*(javascript|data):/i.test(a.getAttribute('href') ?? ''))`))
  check('an http link leaves in a new tab', await evaluate(`document.querySelector('.fjs-markdown a[href="https://example.com/out"]')?.target === '_blank'`))
  check('the front matter is not drawn', !(await fileText()).includes('trust: untrusted'))

  console.log('\n  a link in a journal day opens its target')
  await click('today')
  await onFile(`journal/${TODAY}.md`, 'Today never came back')
  await clickA(`../${SOURCE}`)
  await onFile(SOURCE, 'the journal\'s source link never opened')
  check('still on /clerk/', await pathname() === '/clerk/', await pathname())

  console.log('\n  the plex — page to parent and back')
  await click('today')
  await onFile(`journal/${TODAY}.md`, 'Today never came back')
  await clickA('../wiki/keys.md')
  await onFile('wiki/keys.md', 'the journal\'s wiki link never opened the page')
  await until(`!!${tid('plex')}`, v => v, 'the plex never drew')
  await snap('plex')
  check('the plex names the page in the middle', await evaluate(`${tid('plex-here')}.textContent`) === 'SSH keys')
  check('up holds the parent', await evaluate(`!!${tid('up-cloud')}`))
  check('a name with no page is there but cannot be pressed', await evaluate(`${tid('up-ghost')}?.disabled === true`))
  check('same holds the associate', await evaluate(`!!${tid('same-boxes')}`))
  await click('up-cloud')
  await onFile('wiki/cloud.md', 'the parent never opened')
  await until(`!!${tid('down-keys')}`, v => v, 'the parent\'s plex never listed its child')
  const kids = await evaluate(`[...document.querySelectorAll('[data-testid=plex-down] button')].map(b => b.dataset.testid).sort()`)
  check('the parent lists its children, which no page wrote', JSON.stringify(kids) === JSON.stringify(['down-boxes', 'down-keys']), JSON.stringify(kids))
  await click('down-keys')
  await onFile('wiki/keys.md', 'the child never opened')
  check('back on the child through the plex', await evaluate(`${tid('plex-here')}.textContent`) === 'SSH keys')
  await click('same-boxes')
  await onFile('wiki/boxes.md', 'the associate never opened')
  await until(`!!${tid('same-keys')}`, v => v, 'the associate does not find the page that names it')
  check('same is found from the other side', true)

  console.log('\n  ingest — a page, the diff, Accept')
  const ingestOnce = async () => {
    await goto('/clerk/')
    await onFile(`journal/${TODAY}.md`, 'the Clerk screen never opened')
    await evaluate(`(() => { const el = ${tid('ingest-url')}; el.value = ${JSON.stringify(FIXTURE_URL)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await click('ingest')
    await until(`!!${tid('ingest-panel')}`, v => v, 'no ingest panel appeared')
    await until(`${tid('ingest-panel')}?.dataset.state ?? ''`, v => v === 'done' || v === 'failed', 'the ingest never finished', 60_000)
    // The review is read one call after the state says done.
    await until(`!!${tid('ingest-files')} || ${tid('ingest-panel')}.dataset.state === 'failed'`, v => v, 'the review never arrived')
  }
  const before = commitCount()
  await ingestOnce()
  check('the ingest finished', await evaluate(`${tid('ingest-panel')}.dataset.state`) === 'done', await evaluate(`${tid('ingest-panel')}.textContent`))
  const reply = await evaluate(`${tid('ingest-reply')}?.textContent ?? ''`)
  check('the run\'s review and next steps are shown', reply.includes('stripes form in a day') && reply.includes('Next steps'), reply)
  const changed = await evaluate(`[...document.querySelectorAll('[data-testid=ingest-file]')].map(d => d.dataset.path).sort()`)
  check('every changed file is listed', changed.length === 4 && changed.includes('index.md') && changed.includes('wiki/zebrafish.md') && changed.includes('journal/2099-01-01.md') && changed.some(f => f.startsWith('sources/')), JSON.stringify(changed))
  const indexDiff = await evaluate(`document.querySelector('[data-testid=ingest-file][data-path="index.md"] pre').textContent`)
  check('a tracked file shows as a diff', indexDiff.includes('+- [Zebrafish](wiki/zebrafish.md)'), indexDiff)
  const sourceBody = await evaluate(`[...document.querySelectorAll('[data-testid=ingest-file]')].find(d => d.dataset.path.startsWith('sources/')).querySelector('pre').textContent`)
  check('the saved source holds the article, not the menu', sourceBody.includes('Paragraph 4') && !sourceBody.includes('Menu item') && sourceBody.includes('trust: untrusted') && sourceBody.includes(FIXTURE_URL), sourceBody.slice(0, 300))
  check('nothing is committed before Accept', commitCount() === before)
  await click('accept')
  await until(`!${tid('ingest-panel')}`, v => v, 'Accept never closed the panel')
  check('Accept leaves exactly one new commit', commitCount() === before + 1, String(commitCount() - before))
  check('and a clean tree', porcelain() === '', porcelain())
  check('the commit is named for the page', git('log', '-1', '--format=%s').trim() === 'ingest: Zebrafish stripes | The Lab', git('log', '-1', '--format=%s'))

  console.log('\n  ingest again — Discard')
  const afterAccept = commitCount()
  await ingestOnce()
  check('the second ingest finished with changes to review', await evaluate(`document.querySelectorAll('[data-testid=ingest-file]').length`) >= 2)
  check('the tree is dirty while it waits', porcelain() !== '')
  await click('discard')
  await until(`!${tid('ingest-panel')}`, v => v, 'Discard never closed the panel')
  check('Discard leaves a clean tree', porcelain() === '', porcelain())
  check('and no new commit', commitCount() === afterAccept)

  console.log('\n  ask — a cited answer, a follow-up, a reload, Keep this')
  await goto('/clerk/')
  await onFile(`journal/${TODAY}.md`, 'the Clerk screen never opened for the chat')
  const turns   = () => evaluate(`[...document.querySelectorAll('[data-testid=turn]')].map(t => ({ state: t.dataset.state, answer: t.querySelector('[data-testid=turn-answer]')?.textContent.trim() ?? '' }))`)
  const askOnce = async (q, n) => {
    await evaluate(`(() => { const el = document.querySelector('[data-testid=composer] textarea'); el.value = ${JSON.stringify(q)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await until(`document.querySelector('[data-testid=composer] button').disabled`, v => v === false, 'the Ask button never came on')
    await evaluate(`document.querySelector('[data-testid=composer] button').click()`)
    await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === n, `turn ${n} never appeared`)
    return until(`[...document.querySelectorAll('[data-testid=turn]')].pop().dataset.state`, v => v === 'done' || v === 'failed', `answer ${n} never finished`, 60_000)
  }
  const asking = askOnce('What does the zebrafish post say?', 1)
  await until(`!!${tid('chat-running')}`, v => v, 'no running indicator while the answer was written')
  const early = await until(`${tid('turn')}.dataset.state + '|' + (${tid('turn')}.querySelector('[data-testid=turn-answer]')?.textContent ?? '')`, v => v.includes('Reading the wiki') || !v.startsWith('running'), 'the streamed start never showed')
  check('the reply streams in before the run ends', early.startsWith('running|') && early.includes('Reading the wiki'), early)
  check('a second question cannot be sent while one answers', await evaluate(`document.querySelector('[data-testid=composer] button').disabled === true`))
  check('the answer finished', await asking === 'done', JSON.stringify(await turns()))
  const cite = `[data-testid=chat] .fjs-markdown a[href="wiki/keys.md"]`
  check('the answer cites the wiki page with a link', await evaluate(`!!document.querySelector('${cite}')`))
  await evaluate(`document.querySelector('${cite}').click()`)
  await onFile('wiki/keys.md', 'the citation never opened the page')
  check('the citation opens in the Clerk view, not the browser', await pathname() === '/clerk/', await pathname())

  check('the follow-up finished', await askOnce('And the older ones?', 2) === 'done', JSON.stringify(await turns()))
  const both = await turns()
  check('the follow-up resumed the session', both.length === 2 && both[1].answer.startsWith('Resumed the chat') && !both[0].answer.startsWith('Resumed'), JSON.stringify(both))

  await goto('/clerk/')
  await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 2, 'the thread did not come back after a reload')
  await snap('chat')

  // Short enough that the two answers overflow: the thread scrolls, the page and the question box do not.
  const frame = () => evaluate(`(() => { const log = document.querySelector('[data-testid=chat] .fjs-transcript'), box = document.querySelector('[data-testid=composer]').getBoundingClientRect(); return { page: document.scrollingElement.scrollHeight - innerHeight, over: log.scrollHeight - log.clientHeight, left: Math.round(log.scrollHeight - log.clientHeight - log.scrollTop), boxTop: box.top, boxBottom: box.bottom, tall: innerHeight } })()`)
  for (const [w, h, name] of [[1280, 380, 'desktop'], [390, 380, 'phone']]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
    await goto('/clerk/')
    await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 2, 'the thread did not come back at a short height')
    await sleep(400)
    const f = await frame()
    check(`${name}: the page itself does not scroll`, f.page <= 1, JSON.stringify(f))
    check(`${name}: the thread scrolls and opens on its newest answer`, f.over > 0 && f.left <= 2, JSON.stringify(f))
    check(`${name}: the question box is on screen at the bottom`, f.boxBottom <= f.tall && f.tall - f.boxBottom < 40, JSON.stringify(f))
    await evaluate(`document.querySelector('[data-testid=chat] .fjs-transcript').scrollTop = 0`)
    await sleep(200)
    const up = await frame()
    check(`${name}: scrolling the thread leaves the box where it was`, up.boxTop === f.boxTop && up.left > 2, JSON.stringify(up))
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await sleep(300)
  await snap('chat-390')
  await click('side-toggle')
  check('on a phone the menu opens over the chat', await evaluate(`${tid('today')}.offsetParent !== null && ${tid('chat')}.offsetParent === null`))
  await click('today')
  await onFile(`journal/${TODAY}.md`, 'Today never opened from the phone menu')
  check('a page covers the chat', await evaluate(`${tid('chat')}.offsetParent === null && ${tid('today')}.offsetParent === null`))
  await click('pane-close')
  check('Close goes back to the chat', await evaluate(`!${tid('pane')} && ${tid('chat')}.offsetParent !== null`))
  await send('Emulation.clearDeviceMetricsOverride')
  await sleep(300)
  check('the thread survives a reload', JSON.stringify(await turns()) === JSON.stringify(both), JSON.stringify(await turns()))

  const beforeKeep = commitCount()
  await evaluate(`[...document.querySelectorAll('[data-testid=keep]')].pop().click()`)
  await until(`!!${tid('ingest-panel')}`, v => v, 'Keep this opened no panel')
  await until(`${tid('ingest-panel')}?.dataset.state ?? ''`, v => v === 'done' || v === 'failed', 'the keep never finished', 60_000)
  check('the keep finished', await evaluate(`${tid('ingest-panel')}.dataset.state`) === 'done', await evaluate(`${tid('ingest-panel')}.textContent`))
  const kept = await evaluate(`[...document.querySelectorAll('[data-testid=ingest-file]')].map(d => d.dataset.path)`)
  check('the review lists the journal day only', JSON.stringify(kept) === JSON.stringify([`journal/${TODAY}.md`]), JSON.stringify(kept))
  const keptDiff = await evaluate(`document.querySelector('[data-testid=ingest-file] pre').textContent`)
  check('the journal diff holds an Asked line', keptDiff.includes('+## Asked') && keptDiff.includes('answered from [SSH keys]'), keptDiff)
  check('nothing is committed before Accept', commitCount() === beforeKeep && porcelain() !== '')
  await click('accept')
  await until(`!${tid('ingest-panel')}`, v => v, 'Accept never closed the keep panel')
  check('Accept leaves exactly one new commit', commitCount() === beforeKeep + 1, String(commitCount() - beforeKeep))
  check('and a clean tree', porcelain() === '', porcelain())
  check('the commit is named for the question', git('log', '-1', '--format=%s').trim() === 'ask: And the older ones?', git('log', '-1', '--format=%s'))

  await click('new-chat')
  await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 0, 'New chat left the thread')
  await goto('/clerk/')
  await onFile(`journal/${TODAY}.md`, 'the Clerk screen never reopened')
  check('New chat stays empty after a reload', (await turns()).length === 0)

  console.log('\n  folders — walk to one, give it, take it back')
  await click('folders-link')
  await until(`document.querySelectorAll('[data-testid=folder-dirs] button').length`, v => v > 0, 'the picker listed nothing')
  check('the home folder itself cannot be given', await evaluate(`${tid('folder-add')}.disabled && !!${tid('folder-refusal')}`))
  const goFolder = async path => {
    await evaluate(`(() => { const el = ${tid('folder-path')}; el.value = ${JSON.stringify(path)}; el.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await click('folder-go')
  }
  await goFolder(OPENED)
  await until(`document.querySelector('[data-testid=folder-dirs] button')?.textContent.trim() ?? ''`, v => v === 'inner', 'a typed path never opened')
  await evaluate(`document.querySelector('[data-testid=folder-dirs] button').click()`)
  await until(`${tid('folder-path')}.value`, v => v === join(OPENED, 'inner'), 'pressing a folder never went into it')
  await click('folder-up')
  await until(`${tid('folder-path')}.value`, v => v === OPENED, 'Up a level never went up')
  await click('folder-add')
  await until(`${tid('folders-count')}.textContent`, v => v === '1', 'the folder was never added')
  check('the folder is listed', (await evaluate(`${tid('folders-list')}.textContent`)).includes(OPENED))
  await snap('folders')
  await askOnce('What is in my folder?', 1)
  const lastArgv = () => JSON.parse(readFileSync(join(BCDIR, 'asks.ndjson'), 'utf8').trim().split('\n').pop())
  const given = lastArgv()
  check('the next question is given the folder', given[given.indexOf('--add-dir') + 1] === OPENED, JSON.stringify(given))
  await click('folder-remove')
  await until(`${tid('folders-count')}.textContent`, v => v === '0', 'Remove left the folder')
  await askOnce('And now?', 2)
  check('and the one after Remove is not', !lastArgv().includes(OPENED), JSON.stringify(lastArgv()))
  check('a plain question searches nothing wider', !lastArgv().includes('--disallowedTools'))
  await click('computer')
  await askOnce('Find my lease', 3)
  const wide = lastArgv()
  check('the toggle makes the next question a computer search, with no Bash', wide.includes('--disallowedTools') && wide[wide.indexOf('--tools') + 1] === 'Read,Grep,Glob', JSON.stringify(wide))
  check('and the answer says so', await evaluate(`document.querySelectorAll('[data-testid=turn-computer]').length`) === 1)
  await snap('computer')
  await click('computer')
  await askOnce('And in your notes?', 4)
  check('off again, the next question is a plain one', !lastArgv().includes('--disallowedTools'))
  await click('forget-open')
  await until(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Forget for good' && getComputedStyle(b).visibility === 'visible')`, v => v, 'Forget never asked')
  await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Forget for good').click()`)
  await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 0, 'the folder chat was never forgotten')

  console.log('\n  past chats — continue one, forget one')
  const CHAT_LOG = join(SCRATCH, 'workbench', 'logs', 'clerk-chat.ndjson')
  const saved    = () => readdirSync(join(CLAUDE_DIR, 'projects', '-repo')).length
  const rows     = () => evaluate(`[...document.querySelectorAll('[data-testid=past-chat]')].map(r => r.querySelector('.title').textContent)`)
  const confirmForget = async () => {
    await until(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Forget for good' && getComputedStyle(b).visibility === 'visible')`, v => v, 'Forget never asked')
    await snap('forget-confirm')
    await evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Forget for good').click()`)
  }
  await askOnce('A quiet pelican question', 1)
  await click('chats-link')
  await until(`document.querySelectorAll('[data-testid=past-chat]').length`, v => v === 2, 'the two chats were never listed')
  check('both chats are listed, the last used first', JSON.stringify(await rows()) === JSON.stringify(['A quiet pelican question', 'What does the zebrafish post say?']), JSON.stringify(await rows()))
  await snap('past-chats')
  await click('open-chat')
  await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 2, 'Continue never brought the chat back')
  check('Continue brings the old chat back', JSON.stringify(await turns()) === JSON.stringify(both), JSON.stringify(await turns()))
  check('its next question finished', await askOnce('One more thing', 3) === 'done')
  check('and resumed the old session', (await turns())[2].answer.startsWith('Resumed the chat'))

  await click('chats-link')
  await until(`document.querySelectorAll('[data-testid=past-chat]').length`, v => v === 2, 'the list never came back')
  const savedBefore = saved()
  await evaluate(`[...document.querySelectorAll('[data-testid=past-chat]')].find(r => r.textContent.includes('pelican')).querySelector('[data-testid=forget-chat]').click()`)
  await confirmForget()
  await until(`document.querySelectorAll('[data-testid=past-chat]').length`, v => v === 1, 'the forgotten chat stayed listed')
  check('the forgotten chat is out of the log', !readFileSync(CHAT_LOG, 'utf8').includes('pelican'))
  check('and its Claude Code transcript is deleted', saved() === savedBefore - 1, `${saved()} of ${savedBefore}`)
  check('the open chat is untouched', (await turns()).length === 3)
  await click('forget-open')
  await confirmForget()
  await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 0, 'Forget left the open chat on the screen')
  check('forgetting the open chat leaves no chat text and no transcript', !readFileSync(CHAT_LOG, 'utf8').includes('zebrafish') && saved() === 0, String(saved()))
  await until(`!!${tid('chats-empty')}`, v => v, 'the empty list never said so')
  await click('pane-close')

  console.log('\n  action items — Messages: open rooms only, grouped by person')
  const ago = h => new Date(Date.now() - h * 3600_000).toISOString()
  const chatDb = new Database(CHAT_DB)
  for (let i = 0; i < 100 && !chatDb.query("select name from sqlite_master where name = 'post'").get(); i++) await sleep(300)
  const room = (id, type, name) => chatDb.run('insert into channel (externalId, type, name, displayName, header, purpose, totalMessageCount) values (?,?,?,?,?,?,0)', [id, type, name, name, '', ''])
  const prof = (id, username, bot) => chatDb.run("insert into profile (externalId, username, firstName, lastName, nickname, roles, isBot) values (?,?,'','','','',?)", [id, username, bot ? 1 : 0])
  const post = (id, channel, who, message, hoursAgo) => chatDb.run("insert into post (externalId, channelExternalId, profileExternalId, message, type, isPinned, props, hashtags, replyCount, createdAt) values (?,?,?,?,'',0,'{}','',0,?)", [id, channel, who, message, ago(hoursAgo)])
  room('c-dev', 'open', 'dev'); room('c-dm', 'direct', 'dm'); room('c-sec', 'private', 'sec')
  prof('p-vlad', 'vlad'); prof('p-jordan', 'jordan'); prof('p-bot', 'helper', true)
  const XSS = 'XSS-ASK <img src=x onerror=alert(1)> and [x](javascript:alert(1)) please fix'
  post('m-footer', 'c-dev', 'p-vlad', 'ASK-FOOTER Jordan, please update the footer by Friday', 3)
  post('m-docs', 'c-dev', 'p-jordan', 'PROMISE-DOCS I will send the docs', 2)
  post('m-xss', 'c-dev', 'p-vlad', XSS, 1)
  post('m-bot', 'c-dev', 'p-bot', 'BOT-NOISE build passed', 1)
  post('m-dm', 'c-dm', 'p-vlad', 'SECRET-DM pay me', 1)
  post('m-sec', 'c-sec', 'p-vlad', 'SECRET-PRIV pay me', 1)
  const friday = (() => { const d = new Date(Date.now() + 4 * 86400_000); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` })()
  const answer = spec => writeFileSync(join(BCDIR, 'answer.json'), JSON.stringify(spec))
  const bcFile = (name, data) => writeFileSync(join(BCDIR, name), JSON.stringify(data))
  const prompts = () => existsSync(join(BCDIR, 'prompts.txt')) ? readFileSync(join(BCDIR, 'prompts.txt'), 'utf8') : ''
  answer({ items: [
    { post: 'ASK-FOOTER', person: 'Jordan', kind: 'asked', title: 'Update the footer', due: friday },
    { post: 'PROMISE-DOCS', person: 'Jordan', kind: 'promised', title: 'Send the docs' },
    { post: 'XSS-ASK', person: 'Vlad', kind: 'asked', title: 'Fix the XSS thing' },
    { post: 'ASK-FOOTER', person: 'Nobody', kind: 'asked', title: 'Check the logo' },
  ] })
  bcFile('Comment.json', [{ id: 1, created_at: ago(2), content: '<div>Please send the new logo files</div>', app_url: 'https://app.basecamp.com/1/buckets/2/c/1', creator: { name: 'Ann Client', client: true }, bucket: { id: 2, name: 'Site' }, parent: { title: 'Logo' } }])
  for (const f of ['Message', 'Todo']) bcFile(`${f}.json`, [])
  bcFile('projects.json', [{ id: 2, name: 'Site', dock: [] }])
  bcFile('people.json', [{ name: 'Jordan Knight', employee: true }])
  bcFile('todos.json', [{ type: 'todo', id: 7, content: 'Renew the domain', due_on: '2020-01-01', app_url: 'https://app.basecamp.com/1/buckets/2/todos/7', bucket: { id: 2, name: 'Site' } }])

  await goto('/clerk/')
  await onFile(`journal/${TODAY}.md`, 'the Clerk screen never reopened')
  check('the side nav has Action items, with a count, and a button per source', await evaluate(`!!${tid('actions-link')} && ${tid('actions-count')}.textContent.trim() === '0' && !!${tid('check-messages')} && !!${tid('check-basecamp')}`))
  check('the side list marks the day that is open', await evaluate(`${tid('today')}.getAttribute('aria-current') === 'page' && ${tid('actions-link')}.getAttribute('aria-current') === 'false'`))
  await click('actions-link')
  await until(`${tid('actions-link')}.getAttribute('aria-current')`, v => v === 'page', 'the side list never marked Action items')
  check('and moves the mark when another view opens', await evaluate(`${tid('today')}.getAttribute('aria-current') === 'false'`))
  await until(`!!${tid('actions-empty')}`, v => v, 'the first-use state never showed')
  check('first use says what to press', (await evaluate(`${tid('actions-empty')}.textContent`)).includes('Press Messages or Basecamp'))
  await click('check-messages')
  await until(`!!${tid('check-running')}`, v => v, 'the running state never showed')
  check('progress shows while the check runs', (await evaluate(`${tid('check-running')}.parentElement.textContent`)).includes('Checking messages'))
  const actionCount = () => evaluate(`document.querySelectorAll('[data-testid=action]').length`)
  await until(`document.querySelectorAll('[data-testid=action]').length`, v => v === 4, 'the messages check found no four items')
  const groupsNow = () => evaluate(`[...document.querySelectorAll('[data-testid=group]')].map(g => g.dataset.group + ':' + g.querySelector('[data-testid=group-count]')?.textContent.trim())`)
  const g1 = await groupsNow()
  check('items group by person, Unclear last, each with a count', JSON.stringify(g1) === JSON.stringify(['Jordan:2', 'Vlad:1', 'Unclear:1']), JSON.stringify(g1))
  check('the line for Messages says when and how many posts', (await evaluate(`${tid('line-messages')}.textContent`)).includes('read 3 posts'), await evaluate(`${tid('line-messages')}.textContent`))
  check('the side nav counts the open items', await evaluate(`${tid('actions-count')}.textContent.trim()`) === '4')
  check('each item links to its message thread', await evaluate(`[...document.querySelectorAll('[data-testid=source-link]')].every(a => /^\\/messages\\/c-dev\\/\\?thread=m-/.test(a.getAttribute('href')))`))
  check('a due date shows', await evaluate(`document.querySelector('[data-testid=due]')?.textContent.includes(${JSON.stringify(friday)})`))
  const said = prompts()
  check('only the open room reached the model', said.includes('ASK-FOOTER') && !said.includes('SECRET-DM') && !said.includes('SECRET-PRIV') && !said.includes('BOT-NOISE'))
  const quote = await evaluate(`(() => { const q = [...document.querySelectorAll('[data-testid=action]')].find(a => a.textContent.includes('Fix the XSS thing')).querySelector('[data-testid=quote]'); return { text: q.textContent, imgs: q.querySelectorAll('img, a').length } })()`)
  check('a quote with markup is drawn as text', quote.text.includes('<img src=x onerror=alert(1)>') && quote.text.includes('[x](javascript:alert(1))') && quote.imgs === 0, JSON.stringify(quote))
  check('no link with a javascript: target anywhere', await evaluate(`![...document.querySelectorAll('a')].some(a => /^\\s*javascript:/i.test(a.getAttribute('href') ?? ''))`))
  await evaluate(`(() => { window.__copied = null; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { window.__copied = t } } }) })()`)
  await click('copy-markdown')
  const copiedMd = await until(`window.__copied`, v => !!v, 'Copy as Markdown put nothing on the clipboard')
  check('Copy as Markdown copies every group as a heading and every item as a checkbox', /^# Action items, /.test(copiedMd) && copiedMd.includes('## Jordan') && copiedMd.includes('## Vlad') && copiedMd.includes('## Unclear') && (copiedMd.match(/^- \[ \] /gm) ?? []).length === 4, copiedMd)
  check('the copy escapes a quote\'s markup and links back to the message', copiedMd.includes('\\<img src=x onerror=alert(1)\\>') && copiedMd.includes('\\[x\\](javascript:alert(1))') && /\[message\]\(https?:\/\/[^)]+\/messages\/c-dev\/\?thread=m-/.test(copiedMd), copiedMd)
  await snap('actions-desktop')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  await snap('actions-390')
  check('at 390px nothing overflows sideways', await evaluate(`document.documentElement.scrollWidth <= window.innerWidth + 1`), await evaluate(`document.documentElement.scrollWidth + ' > ' + window.innerWidth`))
  await send('Emulation.clearDeviceMetricsOverride')

  console.log('\n  Dismiss, Undo, and a second check')
  const press = (title, id) => evaluate(`(() => { const a = [...document.querySelectorAll('[data-testid=action]')].find(x => x.textContent.includes(${JSON.stringify(title)})); if (!a) throw new Error('no item ${title}'); a.querySelector('[data-testid=${id}]').click() })()`)
  await press('Check the logo', 'dismiss')
  await until(`document.querySelectorAll('[data-testid=action]').length`, v => v === 3, 'Dismiss left the item in the list')
  check('Dismiss takes it out of the list and offers Undo', await evaluate(`!!${tid('undo')}`))
  await click('undo')
  await until(`document.querySelectorAll('[data-testid=action]').length`, v => v === 4, 'Undo did not put it back')
  ok('Undo puts the item back')
  await press('Check the logo', 'dismiss')
  await until(`document.querySelectorAll('[data-testid=action]').length`, v => v === 3, 'the second Dismiss failed')
  post('m-new', 'c-dev', 'p-vlad', 'NEW-ASK Jordan, review the pricing page', 0)
  answer({ items: [{ post: 'NEW-ASK', person: 'Jordan', kind: 'asked', title: 'Review the pricing page' }] })
  await click('check-messages')
  await until(`document.querySelectorAll('[data-testid=action]').length`, v => v === 4, 'the second check added nothing')
  const second = prompts().split('\n=====\n').filter(Boolean).pop()
  check('the second check reads only the new post', second.includes('NEW-ASK') && !second.includes('ASK-FOOTER'))
  check('the dismissed item did not return', await evaluate(`![...document.querySelectorAll('[data-testid=action]')].some(a => a.textContent.includes('Check the logo'))`))

  console.log('\n  Add to journal — one commit')
  const beforeJournal = commitCount()
  await press('Send the docs', 'journal')
  await until(`${tid('notice')}?.textContent ?? ''`, v => v.includes('Added to the journal'), 'Add to journal never answered')
  check('one new commit', commitCount() === beforeJournal + 1, String(commitCount() - beforeJournal))
  check('named for the item', git('log', '-1', '--format=%s').trim() === 'open: Send the docs')
  check('under ## Open in today\'s journal', readFileSync(join(REPO, `journal/${TODAY}.md`), 'utf8').includes('## Open\n- [ ] Send the docs (Jordan) → journal · from #dev'))
  check('and a clean tree', porcelain() === '', porcelain())
  check('the item left the list', await evaluate(`![...document.querySelectorAll('[data-testid=action]')].some(a => a.textContent.includes('Send the docs'))`))

  console.log('\n  Basecamp — a check, the to-dos, a to-do made')
  answer({ items: [{ post: 'Please send the new logo files', person: 'Ann Client (client)', kind: 'asked', title: 'Send the new logo files' }] })
  await click('check-basecamp')
  await until(`!!document.querySelector('[data-group="Ann Client (client)"]')`, v => v, 'the Basecamp check showed no client group')
  check('a client is named as one', true)
  check('your to-dos have their own group, overdue shown', await evaluate(`document.querySelector('[data-group=todos]')?.textContent.includes('Overdue')`))
  await evaluate(`document.querySelector('[data-group="Ann Client (client)"] [data-testid=make-todo]').click()`)
  await until(`!!document.querySelector('[data-todo-dialog]')`, v => v, 'Make a to-do opened no dialog')
  await until(`document.querySelector('[data-todo-list]')?.options.length ?? 0`, v => v > 0, 'the dialog never loaded its lists')
  check('the dialog preselects the item\'s project', await evaluate(`document.querySelector('[data-todo-project]').value`) === '2')
  await evaluate(`document.querySelector('[data-todo-save]').click()`)
  await until(`!!document.querySelector('[data-todo-done]')`, v => v, 'the to-do was never made')
  const created = readFileSync(join(BCDIR, 'calls'), 'utf8').split('\n').filter(l => l.includes('"create"')).map(l => JSON.parse(l))
  check('the program was told once, with the link alone', created.length === 1 && created[0].includes('--description') && created[0].includes('https://app.basecamp.com/1/buckets/2/c/1') && !JSON.stringify(created[0]).includes('Please send'), JSON.stringify(created))
  await evaluate(`document.querySelector('[data-todo-done] button').click()`)
  await until(`!document.querySelector('[data-group="Ann Client (client)"]')`, v => v, 'the item stayed after its to-do')
  ok('the item left the list')

  console.log('\n  a failing basecamp keeps the list and says what to run')
  const keptCount = await actionCount()
  writeFileSync(join(BCDIR, 'down'), '')
  await click('check-basecamp')
  await until(`!!${tid('check-error')}`, v => v, 'a failing basecamp showed no error')
  check('the message names the command', (await evaluate(`${tid('check-error')}.textContent`)).includes('basecamp auth login'))
  check('the previous list stays', await actionCount() === keptCount, `${await actionCount()} vs ${keptCount}`)
  rmSync(join(BCDIR, 'down'))
  await click('check-basecamp')
  await until(`!${tid('check-error')}`, v => v, 'the error stayed after a new check started')
  ok('the error clears when a new check starts')
  await until(`${tid('check-running')} === null`, v => v, 'the check never ended')

  console.log('\n  the recap — counts, lists, reminders, the written paragraph')
  await goto('/clerk/recap/')
  const count = async key => Number((await evaluate(`${tid('count-' + key)}?.textContent ?? ''`)).match(/\d+/)?.[0] ?? -1)
  const rowsOf = id => evaluate(`document.querySelectorAll('[data-testid=${id}]').length`)
  await until(`document.querySelectorAll('[data-testid=mine], [data-testid=theirs]').length`, v => v > 1, 'the recap drew no items')
  const onYou = await count('you'), onOthers = await count('others')
  check('the counts match both lists', onYou === await rowsOf('mine') && onOthers === await rowsOf('theirs') && onYou > 0 && onOthers > 0, `${onYou}/${onOthers}`)
  check('an overdue to-do is counted', await count('overdue') >= 1)
  check('only Recap is the current nav entry', await evaluate(`[...document.querySelectorAll('.topbar-nav [aria-current=page]')].map(a => a.textContent.trim()).join()`) === 'Recap')
  await evaluate(`document.querySelector('[data-testid=theirs] [data-testid=done]').click()`)
  await until(`document.querySelectorAll('[data-testid=theirs]').length`, v => v === onOthers - 1, 'Done did not remove the item')
  ok('an item is marked done')

  await evaluate(`document.querySelector('[data-testid=mine] [data-testid=remind]').click()`)
  await until(`!!${tid('remind-tomorrow')}`, v => v, 'Remind me offered no times')
  await click('remind-tomorrow')
  await until(`document.querySelectorAll('[data-testid=reminder]').length`, v => v === 1, 'no reminder on the item')
  ok('a reminder is set on an item')
  const fill = (id, value) => evaluate(`(() => { const e = ${tid(id)}; e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })) })()`)
  await fill('note', 'Water the plants')
  await fill('note-at', '2099-01-02T09:30')
  await until(`!${tid('note-add')}.disabled`, v => v, 'Add stayed disabled')
  await click('note-add')
  await until(`document.querySelectorAll('[data-testid=reminder]').length`, v => v === 2, 'no free note')
  ok('a free note is set')
  await fill('note', 'Too late')
  await fill('note-at', '2000-01-01T09:00')
  await click('note-add')
  await until(`${tid('reminder-error')}?.textContent ?? ''`, v => v.includes('in the past'), 'a past time was not refused on the page')
  ok('a past time is refused by name')
  await evaluate(`[...document.querySelectorAll('[data-testid=reminder]')].at(-1).querySelector('[data-testid=cancel]').click()`)
  await until(`document.querySelectorAll('[data-testid=reminder]').length`, v => v === 1, 'Cancel left the reminder')
  ok('a reminder is cancelled')

  await click('write-recap')
  await until(`${tid('recap-text')}?.textContent ?? ''`, v => v.includes('logo files'), 'the recap was never written')
  await goto('/clerk/recap/')
  await until(`${tid('recap-text')}?.textContent ?? ''`, v => v.includes('logo files'), 'the recap was gone after a reload')
  ok('the written recap survives a reload')
  check('its bullets sit under their own headings', await evaluate(`${tid('recap-late')}?.textContent.includes('Renew the domain') && ${tid('recap-others')}?.textContent.includes('Vlad') && !${tid('recap-reminders')} && !document.body.textContent.includes('DROPPED')`))
  await until(`document.querySelectorAll('[data-testid=reminder]').length`, v => v === 1, 'the reminder was gone after a reload')
  for (const [name, w, h] of [['recap-desktop', 1280, 1100], ['recap-phone', 390, 1600]]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false })
    await sleep(500)
    await snap(name)
  }
  check('the recap fits a phone', await evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
  check('and scrolls', await evaluate('document.documentElement.scrollHeight > 844'))
  await send('Emulation.clearDeviceMetricsOverride')
  await evaluate(`[...document.querySelectorAll('[data-testid=journal-day] a')].find(a => a.getAttribute('href') === '../wiki/keys.md').click()`)
  await until(`${tid('file')}?.dataset.path ?? ''`, v => v === 'wiki/keys.md', 'a journal link on the recap did not open its file in Clerk')
  ok('a journal link on the recap opens its file in Clerk')

  console.log('\n  commands — the Skills pane, a read, a card, Allow and Deny')
  await goto('/clerk/')
  await until(`!!${tid('skills-link')}`, v => v, 'no Skills entry')
  if (await evaluate(`!!${tid('new-chat')}`)) await click('new-chat')
  await until(`document.querySelectorAll('[data-testid=turn]').length`, v => v === 0, 'New chat left turns')
  const modeOf = name => `document.querySelector('[data-skill="${name}"] [data-testid=skill-mode]')`
  const setMode = async (name, mode) => {
    await evaluate(`(() => { const e = ${modeOf(name)}; e.value = ${JSON.stringify(mode)}; e.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until(`${modeOf(name)}.value + ':' + ${modeOf(name)}.disabled`, v => v === mode + ':false', `${name} never became ${mode}`)
  }
  await click('skills-link')
  await until(`document.querySelectorAll('[data-testid=skill]').length`, v => v === 4, 'the skills never listed')
  const listed = await evaluate(`[...document.querySelectorAll('[data-testid=skill]')].map(l => l.dataset.skill + ':' + l.querySelector('select').value)`)
  check('programs come first and ask; a skill without one is off', JSON.stringify(listed) === JSON.stringify(['basecamp:ask', 'tpm:ask', 'workbench:ask', 'daily-check:off']), JSON.stringify(listed))
  check('the pane says whom the settings bind', (await evaluate(`${tid('skills')}.textContent`)).includes('bind Clerk only'))
  check('and that a skill with no program always asks', (await evaluate(`document.querySelector('[data-skill="daily-check"]').textContent`)).includes('every command it runs will ask'))
  await setMode('daily-check', 'ask')
  await goto('/clerk/')
  await until(`!!${tid('skills-link')}`, v => v, 'no Skills entry after a reload')
  await click('skills-link')
  await until(`${modeOf('daily-check')}?.value ?? ''`, v => v === 'ask', 'the changed mode was lost on reload')
  ok('a changed mode survives a reload')
  await snap('skills')

  const say = async q => {
    await evaluate(`(() => { const e = ${tid('composer')}.querySelector('textarea'); e.value = ${JSON.stringify(q)}; e.dispatchEvent(new Event('input', { bubbles: true })) })()`)
    await until(`!${tid('composer')}.querySelector('button').disabled`, v => v, 'the question could not be sent')
    await evaluate(`${tid('composer')}.querySelector('button').click()`)
  }
  const settled = n => until(`document.querySelectorAll('[data-testid=turn]:not([data-state=running])').length`, v => v === n, `answer ${n} never settled`)
  const outcomes = () => evaluate(`[...document.querySelectorAll('[data-testid=change]')].map(c => c.dataset.outcome).join()`)

  await say('RUN tpm projects list')
  await settled(1)
  check('a read runs with no card', calls().join() === 'tpm projects list' && !(await evaluate(`!!${tid('waiting')}`)) && await outcomes() === '', calls().join())

  await say('RUN tpm todos done 1')
  await until(`${tid('waiting-command')}?.textContent ?? ''`, v => v === 'tpm todos done 1', 'no card for a change')
  check('a change shows a card and has not run', calls().length === 1)
  await click('deny')
  await settled(2)
  check('Deny leaves the program uncalled and says so', calls().length === 1 && await outcomes() === 'denied', `${calls().join()} | ${await outcomes()}`)

  await say('RUN tpm todos done 2')
  await until(`!!${tid('waiting')}`, v => v, 'no second card')
  await goto('/clerk/')
  await until(`${tid('waiting-command')}?.textContent ?? ''`, v => v === 'tpm todos done 2', 'the card was gone after a reload')
  ok('a reload still shows the waiting card')
  await snap('waiting')
  await click('allow')
  await settled(3)
  check('Allow runs it once', calls().filter(c => c === 'tpm todos done 2').length === 1 && calls().length === 2, calls().join())
  check('the change is kept with the answer', await outcomes() === 'denied,allowed', await outcomes())

  await say('RUN workbench chat send @ana --message "Lunch at <b>noon</b>?" --yes')
  await until(`!!${tid('waiting-message')}`, v => v, 'a send was not laid out')
  check('a send shows who and what, as text', await evaluate(`${tid('waiting-to')}.textContent.includes('@ana') && ${tid('waiting-message')}.textContent === 'Lunch at <b>noon</b>?' && !${tid('waiting')}.querySelector('b + b, pre b')`))
  await snap('waiting-send')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  check('the card fits a phone', await evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
  await snap('waiting-phone')
  await send('Emulation.clearDeviceMetricsOverride')
  await click('deny')
  await settled(4)

  await click('skills-link')
  await until(`!!${modeOf('tpm')}`, v => v, 'no tpm row')
  await setMode('tpm', 'read')
  await say('RUN tpm todos done 3')
  await settled(5)
  check('a Read only skill\'s change is refused with no card', calls().length === 2 && !(await evaluate(`!!${tid('waiting')}`)), calls().join())

  console.log('\n  asked to store something, the chat drafts it and Save commits it')
  const beforeStore = commitCount()
  await say('STORE wiki/this-machine.md This machine')
  await settled(6)
  await until(`${tid('draft')}?.dataset.state ?? ''`, v => v === 'done', 'no draft under the answer')
  await until(`${tid('draft-file')}?.textContent ?? ''`, v => v.includes('wiki/this-machine.md'), 'the draft does not name its file')
  ok('the draft is under the answer, naming the file')
  check('nothing is committed yet', commitCount() === beforeStore && porcelain().includes('wiki/this-machine.md'), porcelain())
  await say('STORE wiki/this-machine.md My laptop')
  await settled(7)
  await until(`document.querySelectorAll('[data-testid=turn]')[6]?.querySelectorAll('[data-testid=draft]').length`, v => v === 1, 'the changed draft did not move under the newer answer')
  check('a second message changes the same draft', await evaluate(`document.querySelectorAll('[data-testid=draft]').length`) === 1 && readFileSync(join(REPO, 'wiki/this-machine.md'), 'utf8').includes('My laptop'))
  await snap('draft')
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false })
  await sleep(500)
  check('the draft fits a phone', await evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
  await send('Emulation.clearDeviceMetricsOverride')
  await click('draft-save')
  await until(`${tid('file')}?.dataset.path ?? ''`, v => v === 'wiki/this-machine.md', 'Save did not open the page')
  check('Save is one commit and a clean tree', commitCount() === beforeStore + 1 && porcelain() === '', porcelain())
  check('the notice says so and the draft is gone', await evaluate(`${tid('notice')}?.textContent.includes('Committed') && !${tid('draft')}`))
  await say('STORE wiki/unwanted.md Unwanted')
  await settled(8)
  await until(`!!${tid('draft-discard')}`, v => v, 'no second draft')
  await click('draft-discard')
  await until(`!${tid('draft')}`, v => v, 'Discard left the draft')
  check('Discard leaves no commit and no file', commitCount() === beforeStore + 1 && porcelain() === '', porcelain())
  await say('STORE CLAUDE.md New rules')
  await settled(9)
  check('the rules file cannot be written', porcelain() === '' && !(await evaluate(`!!${tid('draft')}`)), porcelain())

  console.log('\n  a folder it was not given')
  const project = join(realpathSync(HOME), 'code', 'app')
  mkdirSync(join(project, '.git'), { recursive: true })
  await say(`LOOK ${project}`)
  await until(`${tid('waiting-folder')}?.textContent ?? ''`, v => v === project, 'no card for the folder')
  await snap('waiting-folder')
  const foldersBefore = Number(await evaluate(`${tid('folders-count')}.textContent`))
  await click('allow')
  await settled(10)
  await until(`Number(${tid('folders-count')}.textContent)`, v => v === foldersBefore + 1, 'the allowed folder is not on the list')
  ok('Allow reads it and adds it to Folders')

  check('the owner\'s repo was not touched', fingerprint() === realBefore)
  check('no console errors on the screen', !consoleErrors.length, consoleErrors.join(' | ').slice(0, 300))
} catch (e) {
  bad('the drive stopped', e.message + (consoleErrors.length ? ` | console: ${consoleErrors.join(' | ').slice(0, 400)}` : ''))
}

await cleanup()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
