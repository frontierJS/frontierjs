#!/usr/bin/env node
// ============================================================
// Does a page of an INSTALLED app draw under `fli dev`?
//
//   node scripts/dev-page.mjs <app root>
//
// A child of scaffold-build.mjs, which is synchronous end to end and a browser
// is not. Prints one `DEV_PAGE {json}` line: { ok }, { skipped } or { error, output }.
//
// A build cannot answer it. Vite's dev server adds `?v=` to a file under
// node_modules, so a plugin that answers the same file without the query gives
// the browser two copies: state set in one never reaches the other, and every
// page is blank with no error, a 200 and a terminal that says READY. The bundle
// has one copy either way, and an app in this repo has no node_modules path
// (`FJS-5029`, `FJS-5038`).
// ============================================================

import { spawn }                  from 'node:child_process'
import { createServer }           from 'node:net'
import { findChrome, openChrome } from '../packages/mesa/src/drive.js'

const BOOT_MS = 60_000
const PAGE    = '/register/'
// The page's own field, never the shell's: a blank page still holds the skip link.
const DRAWN   = `document.querySelector('#app input[type="email"]')`

const [app] = process.argv.slice(2)
const answer = await grade(app).catch(err => ({ error: err.message }))
console.log('DEV_PAGE ' + JSON.stringify(answer))
process.exit(0)

async function grade(app) {
  if (!app) return { error: 'no app root given' }
  if (!findChrome()) return { skipped: 'no Chrome' }

  const web = await freePort()
  const api = await freePort()
  const dev = startDev(app, { web, api })
  let chrome
  try {
    const url = `http://localhost:${web}${PAGE}`
    await answering(url, dev)
    chrome = await openChrome()
    await chrome.navigate(url)
    const drawn = await chrome.waitFor(DRAWN + ' !== null', { ms: 20_000, label: `a form on ${PAGE}` })
      .then(() => null, err => err.message)
    const twice = loadedTwice(await chrome.evaluate(`return performance.getEntriesByType('resource').map(r => r.name)`))
    const why = [
      drawn && `${PAGE} drew no form: ${drawn}`,
      twice.length && `the browser loaded ${twice.length} framework module(s) twice: ${twice.slice(0, 4).join(', ')}`,
    ].filter(Boolean)
    if (!why.length) return { ok: true }
    return { error: why.join(' · '), output: [...chrome.errors.map(String), dev.output()].join('\n').slice(-3000) }
  } catch (err) {
    return { error: err.message, output: dev.output().slice(-3000) }
  } finally {
    await chrome?.close()
    await dev.stop()
  }
}

// One file under two urls that differ only by `?v=` is two modules.
function loadedTwice(urls) {
  const seen = new Map()
  for (const url of new Set(urls)) {
    const { pathname } = new URL(url)
    if (!pathname.includes('/node_modules/@frontierjs/') || !pathname.endsWith('.js')) continue
    seen.set(pathname, (seen.get(pathname) ?? 0) + 1)
  }
  return [...seen].filter(([, n]) => n > 1).map(([path]) => path.split('/node_modules/').at(-1))
}

// The app's OWN fli, in its own process group: `fli dev` starts the api and vite
// as children, and killing the parent alone leaves both holding their ports.
function startDev(app, { web, api }) {
  let text = ''
  const child = spawn('bun', ['node_modules/@frontierjs/cli/bin/fli.js', 'dev'], {
    cwd: app, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, FRONTIER_PORT_FE: String(web), FRONTIER_PORT_BE: String(api) },
  })
  child.stdout.on('data', d => { text += d })
  child.stderr.on('data', d => { text += d })
  child.on('error', err => { text += err.message })
  const exited = new Promise(done => { child.once('exit', done); child.once('error', done) })
  const signal = name => { try { process.kill(-child.pid, name) } catch { /* the group is gone */ } }
  return {
    output: () => text,
    dead:   () => child.exitCode !== null || child.signalCode !== null,
    async stop() {
      signal('SIGINT')
      await Promise.race([exited, new Promise(r => setTimeout(r, 5000))])
      signal('SIGKILL')
    },
  }
}

async function answering(url, dev) {
  const until = Date.now() + BOOT_MS
  while (Date.now() < until) {
    if (dev.dead()) throw new Error('`fli dev` exited before it served a page')
    try { if ((await fetch(url)).ok) return } catch { /* not listening yet */ }
    await new Promise(r => setTimeout(r, 200))
  }
  throw new Error(`\`fli dev\` served no ${url} within ${BOOT_MS}ms`)
}

function freePort() {
  return new Promise((done, fail) => {
    const s = createServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)) })
  })
}
