/*
 * drive.js — a real Chrome, driven over CDP. `@frontierjs/mesa/drive`.
 *
 * Launch a browser, attach to a page, send it INPUT the browser trusts, take
 * its network away (`createNetwork`), and collect everything the page threw.
 * A page opened with `newPage({ clock: true })` holds its time still until the
 * drive moves it (`page.clock(ms)`, `FJS-D2061`).
 * It knows nothing about what is being tested: the caller brings a URL. The spec runner this repo's own drives use
 * sits on top of it in `test/browser/drive.mjs` and is not published.
 *
 * It lives in mesa because mesa is the leaf, so every package's drive and
 * every app's may import it (`FJS-D554`). In-repo callers import it by
 * relative path: a workspace dep resolves to a COPY under `node_modules/.bun/`,
 * so a by-name import drives a snapshot taken at install time.
 *
 * ── Why CDP and not --dump-dom ────────────────────────────────────────
 *
 * `@frontierjs/css` drives Chrome with `--dump-dom`, which is right for a
 * package whose every claim is a computed style. Half of what a component or a
 * screen is asked is a response to INPUT, and a dispatched `KeyboardEvent` is
 * not trusted: it will not move focus, will not type a character and will not
 * dismiss a `[popover]`. Those are the paths most likely to be broken, so input
 * has to come through the browser's own pipeline. The protocol is spoken over
 * the global `WebSocket`, so this adds no dependency.
 *
 * ── Harness rules, paid for once ──────────────────────────────────────
 *
 * Never return a bare `null` from a probe — CDP omits `value` and it reads
 * back as `undefined`; wrap it in an object. Never start an evaluated
 * expression with `return` on its own line — ASI turns it into `return;`.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

// ─── which Chrome ─────────────────────────────────────────────────────

const CANDIDATES = [
  'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

// Synchronous, because a caller deciding whether to skip is inside a probe,
// and a probe answers rather than awaits.
function whichSync(bin) {
  try { return spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).status === 0 }
  catch { return false }
}

/** The binary, or null. A caller that would rather SKIP than fail asks this
 *  first: no Chrome is a fact about the machine, not about the app.
 *
 *  `$FRONTIER_CHROME` is AUTHORITATIVE rather than preferred. Somebody who names a
 *  binary names it for a reason — a specific build, a specific version — and
 *  falling through to whatever else is installed answers a different question
 *  than the one they asked, silently. So a variable pointing at nothing is
 *  null. The world is injectable so both answers are testable on a machine
 *  with either. */
export function findChrome({ run = whichSync, exists = existsSync, candidates = CANDIDATES, env = process.env } = {}) {
  const named = env.FRONTIER_CHROME
  if (named) return (named.includes('/') ? exists(named) : run(named)) ? named : null

  for (const c of candidates) {
    if (c.includes('/')) { if (exists(c)) return c; continue }
    if (run(c)) return c
  }
  return null
}

// ─── the browser's lifetime ───────────────────────────────────────────
//
// A drive that reaches close() cleans up after itself. A drive that throws, or
// takes a Ctrl-C, or dies on an unhandled rejection, used to leave Chrome
// running and its profile behind — and Chrome does not notice its launcher has
// gone, so it is reparented to init and stays up forever. Nineteen of them
// were found alive on one machine, the oldest 6.7 days old, holding 5GB of RAM
// and profile directories that were still growing (FJS-361).
//
// Two halves, because neither alone is enough:
//   · a signal-safe sweep of what THIS process launched, so an interrupted run
//     takes its browsers with it. Synchronous — an exit handler cannot await.
//   · a reap of PREVIOUS runs' profiles on the way in, which is the only thing
//     that covers a SIGKILL no handler can see — a tool call's timeout sends
//     exactly that. A profile is named for the pid that launched it, and the
//     reap takes one whose launcher is dead: it kills the Chrome still holding
//     it, then removes it. An age floor cannot do this job. The orphan touches
//     its profile every 20-50s, so the profile never ages past the floor, and
//     removing it without the kill only lets Chrome write it back — 41
//     profiles and 7.9GB survived that way (FJS-2762). A live launcher is
//     what keeps a concurrent drive safe.
//
// Chrome's own temp files (`com.google.Chrome.*`) follow $TMPDIR — a SIGKILLed
// Chrome left hundreds a day in /tmp — so each launch points it at a
// directory of its own, named like a profile so the reap takes it too. Not
// inside the profile: Chrome's singleton socket lives there, a UNIX socket
// path stops at 107 bytes, and a kept profile under a deep path aborted the
// launch (FJS-4230).
//
// The sweep cannot come from litestone's tmp-dirs.js: mesa is the leaf and
// takes no framework dependency but @frontierjs/toolbelt, which does no I/O by
// ruling (FJS-D26). Change one, ask whether the other needs it.

const PROFILE_PREFIX = 'fjs-drive-'
const OWNED_PROFILE  = /^fjs-drive-(\d+)-/

/** Chrome processes this run launched, with the profile each one holds and
 *  whether that profile is the caller's to keep. */
const launched = new Set()
let sweepInstalled = false

/** Block the thread. An exit handler cannot await, and the wait below is not
 *  optional — see sweepLaunched(). */
function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** The pattern pkill and pgrep take for a profile's holders. It is a regex, so
 *  the path is escaped, and it ends at a space or the end of the command line:
 *  `/x/app` otherwise names the browser on `/x/app-2` as well. */
export function holderPattern(profile) {
  return `user-data-dir=${profile.replace(/[.[\]{}()*+?^$|\\]/g, '\\$&')}( |$)`
}

/** Kill every process holding a profile, Chrome's children included. Killing
 *  the browser alone leaves a renderer or the GPU process winding down with
 *  the profile open, and it writes the directory back after it is removed. The
 *  pattern starts past the dashes, or pkill reads it as an option. */
function killHolders(entry) {
  try { entry.chrome?.kill('SIGKILL') } catch { /* already gone */ }
  try { spawnSync('pkill', ['-KILL', '-f', holderPattern(entry.profile)]) } catch { /* no pkill */ }
}

const holdsProfile = (entry) => {
  try { return spawnSync('pgrep', ['-f', holderPattern(entry.profile)]).status === 0 } catch { return false }
}

/** Kill every holder of these profiles and return once none is left, never
 *  sooner than 300ms. One kill is not enough: a browser that just came up is
 *  still forking helpers, and one forked after pkill read /proc outlives it and
 *  keeps the profile (FJS-4264). So the kill repeats across the wait, which
 *  runs on past 300ms while a holder remains, up to a bound. */
function killAndWait(entries) {
  const start = Date.now()
  for (;;) {
    for (const entry of entries) killHolders(entry)
    sleepSync(50)
    const waited = Date.now() - start
    if (waited >= 3000) return
    if (waited >= 300 && !entries.some(holdsProfile)) return
  }
}

/** Remove what a launch made: its TMPDIR always, its profile unless the
 *  caller keeps it. */
function removeLaunch(entry) {
  const rm = (dir) => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) } catch { /* the next run's reap gets it */ } }
  rm(entry.tmp)
  if (!entry.keep) rm(entry.profile)
}

function sweepLaunched() {
  if (!launched.size) return
  // Every browser dies BEFORE any profile is removed. Removing straight after
  // the kill does not fail — it SUCCEEDS, and Chrome, still shutting down,
  // writes the directory back: measured, a profile removed at 0ms was on disk
  // again 1.5s later with Default/ in it and 16MB, while 200ms was already
  // enough for it to stay gone. `maxRetries` cannot cover that, because the
  // removal is not what fails.
  killAndWait([...launched])
  for (const entry of launched) removeLaunch(entry)
  launched.clear()
}

// The exits below are the process's only when nobody else listens. A drive is
// a script and owns its process; a SERVER that prints through this (a render
// worker) has its own SIGTERM handler, a graceful shutdown that drains
// requests and closes stores. Exiting here as well cut that shutdown off at
// its first await, so a deploy's SIGTERM lost whatever the server was still
// finishing (`FJS-1658`). When another listener owns the event, it decides
// whether and when the process ends, and the 'exit' sweep still takes the
// browsers with it.
// Another copy of this module in the process is not a host: two copies each
// deferring to the other ignored SIGTERM and swallowed every uncaught error.
const OURS = Symbol.for('mesa.drive.sweep')
const hostOwns = (event) => process.listeners(event).some((fn) => !fn[OURS])
const ours = (fn) => Object.assign(fn, { [OURS]: true })

function installSweep() {
  if (sweepInstalled) return
  sweepInstalled = true
  process.on('exit', sweepLaunched)
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, ours(() => { if (hostOwns(sig)) return; sweepLaunched(); process.exit(sig === 'SIGINT' ? 130 : 143) }))
  }
  // Without this an unhandled rejection prints and leaves Chrome up: the
  // default handler exits without running an ordinary exit path on every
  // runtime here. A host that listens for these has chosen to survive them,
  // which adding a listener at all already overrode.
  process.on('uncaughtException',  ours((e) => { if (hostOwns('uncaughtException')) return; sweepLaunched(); console.error(e); process.exit(1) }))
  process.on('unhandledRejection', ours((e) => { if (hostOwns('unhandledRejection')) return; sweepLaunched(); console.error(e); process.exit(1) }))
}

/** Whether a pid names a running process. EPERM is a process somebody else
 *  owns — alive, and its profile is not ours to take. */
function alive(pid) {
  try { process.kill(pid, 0); return true }
  catch (e) { return e.code === 'EPERM' }
}

/** The kept profile a dead launcher's browser still holds, named in that
 *  launch's TMPDIR. Only while that very browser runs: once it is gone the
 *  directory may be a live drive's. */
function keptHolder({ profile: tmp }) {
  try {
    const { pid, profile } = JSON.parse(readFileSync(join(tmp, 'holds'), 'utf8'))
    const cmdline = spawnSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
    return new RegExp(holderPattern(profile)).test(cmdline) ? [{ profile }] : []
  } catch { return [] }
}

function reapOrphanedProfiles() {
  let entries
  try { entries = readdirSync(tmpdir()) } catch { return }
  const orphans = []
  for (const name of entries) {
    const owner = name.match(OWNED_PROFILE)?.[1]
    if (!owner || alive(Number(owner))) continue
    orphans.push({ profile: join(tmpdir(), name) })
  }
  if (!orphans.length) return
  // Kill first, wait, then remove — the order sweepLaunched() explains.
  killAndWait([...orphans, ...orphans.flatMap(keptHolder)])
  for (const { profile } of orphans) {
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }) } catch { /* a concurrent drive got there first */ }
  }
}

// ─── one drive at a time ──────────────────────────────────────────────
//
// Several agent sessions on one laptop each start a drive, and three headless
// browsers drawing in software keep it at its thermal limit, where every one of
// them runs slower and times out. A machine opts in by creating
// `~/.fli/drive.lock`; with no such file nothing queues, which is every server
// and every CI runner.
//
// The turn belongs to a PROCESS, so a drive that opens two browsers does not
// wait on itself. `flock` holds it from a child that lives as long as our end
// of its stdin, so a SIGKILLed drive gives its turn up with no stale file to
// judge. A process started while the turn is held inherits FRONTIER_DRIVE_TURN
// and never waits: its parent would be waiting on it.

const TURN_FILE = join(homedir(), '.fli', 'drive.lock')
const TURN_ENV  = 'FRONTIER_DRIVE_TURN'

let turn = null

const heldBy = (file) => { try { return readFileSync(file, 'utf8').trim() } catch { return '' } }

function takeTurn(file, maxMs) {
  return new Promise((resolve) => {
    const child = spawn('flock', ['-w', String(Math.ceil(maxMs / 1000)), file, 'sh', '-c', 'echo held; exec cat >/dev/null'],
      { stdio: ['pipe', 'pipe', 'ignore'] })
    const say = setTimeout(() => {
      console.error(`drive: waiting for another browser drive to finish (${heldBy(file) || 'unknown'})`)
    }, 1000)
    const settle = (held) => { clearTimeout(say); resolve(held ? child : null) }
    // No flock on this machine: nothing to queue with, so the drive runs.
    child.once('error', () => settle(false))
    child.once('exit', (code) => {
      if (code) console.error(`drive: no turn after ${Math.round(maxMs / 1000)}s, going ahead beside the other drive`)
      settle(false)
    })
    child.stdin.on('error', () => {})
    child.stdout.once('data', () => {
      // Written through the same inode, so the lock stays on it.
      try { writeFileSync(file, `pid ${process.pid}: ${process.argv.slice(1).join(' ').slice(0, 200)}\n`) } catch { /* the name is a courtesy */ }
      // The holder must not keep a finished drive's process alive.
      child.unref(); child.stdin.unref?.(); child.stdout.unref?.()
      settle(true)
    })
  })
}

/** Wait for this machine's one browser-drive turn and answer the function that
 *  gives it back. `openChrome` calls it; a drive on another launcher calls it
 *  before it starts anything. Waits at most `maxMs`, then goes ahead: a drive
 *  left open must not stop every other one. */
export async function driveTurn({ file = TURN_FILE, maxMs = 600_000 } = {}) {
  if (!turn && (process.env[TURN_ENV] || !existsSync(file))) return () => {}
  const mine = turn ??= { users: 0, child: takeTurn(file, maxMs) }
  mine.users++
  const child = await mine.child
  if (child) process.env[TURN_ENV] = String(process.pid)
  let given = false
  return () => {
    if (given) return
    given = true
    if (--mine.users) return
    if (turn === mine) turn = null
    if (child) { delete process.env[TURN_ENV]; child.stdin.end() }
  }
}

// ─── the page clock ───────────────────────────────────────────────────
//
// What `newPage({ clock: true })` runs before any page script (`FJS-D2061`):
// `src/clock.js`'s `virtualClock`, evaluated from its TEXT, with the page's
// `Date`, `setTimeout`/`setInterval`, `requestAnimationFrame` and
// `performance.now` faked over it, so library code holds still with Mesa's.
// Mesa's own `clock` reads `globalThis.__fjsClock` directly and keeps its
// timers' labels for `settle`. Microtasks are not faked: a held page still
// settles a promise.

let clockSource = null

function clockScript({ at, running, realAt }) {
  clockSource ??= readFileSync(new URL('./clock.js', import.meta.url), 'utf8').replace(/^export /gm, '')
  return `(() => {
  if (globalThis.__fjsClock) return;
  const { virtualClock } = (() => {
${clockSource}
    return { virtualClock };
  })();
  const NativeDate = globalThis.Date;
  const native = {
    setTimeout: setTimeout.bind(globalThis), clearTimeout: clearTimeout.bind(globalThis),
    setInterval: setInterval.bind(globalThis), clearInterval: clearInterval.bind(globalThis),
    requestAnimationFrame: globalThis.requestAnimationFrame?.bind(globalThis),
    cancelAnimationFrame: globalThis.cancelAnimationFrame?.bind(globalThis),
    Date: NativeDate, performanceNow: performance.now.bind(performance),
  };
  const running = ${running ? 'true' : 'false'};
  const start = running ? ${Number(at)} + (NativeDate.now() - ${Number(realAt)}) : ${Number(at)};
  const vc = virtualClock(start);
  vc.native = native;
  vc.running = false;

  // Ids start at 1e12 so one the native clock handed out is told apart, and
  // clearing it here does nothing rather than cancelling a fake timer.
  const handles = new Map();
  let nextId = 1e12;
  const keep = (arm) => { const id = nextId++; handles.set(id, arm(id)); return id; };
  const drop = (id) => { const cancel = handles.get(id); if (cancel) { handles.delete(id); cancel(); } };
  const callable = (fn, args) => typeof fn === 'function' ? () => fn.apply(globalThis, args) : () => (0, eval)(String(fn));
  globalThis.setTimeout = function setTimeout(fn, ms, ...args) {
    const run = callable(fn, args);
    return keep((id) => vc.after(ms, () => { handles.delete(id); run(); }, 'setTimeout(' + (Number(ms) || 0) + 'ms)'));
  };
  globalThis.setInterval = function setInterval(fn, ms, ...args) {
    return keep(() => vc.every(ms, callable(fn, args), 'setInterval(' + Math.max(1, Number(ms) || 0) + 'ms)'));
  };
  globalThis.clearTimeout = function clearTimeout(id) { drop(id); };
  globalThis.clearInterval = function clearInterval(id) { drop(id); };
  globalThis.requestAnimationFrame = function requestAnimationFrame(fn) {
    return keep((id) => vc.frame(() => { handles.delete(id); fn(vc.now() - start); }));
  };
  globalThis.cancelAnimationFrame = function cancelAnimationFrame(id) { drop(id); };
  function Date(...args) {
    if (!new.target) return new NativeDate(vc.now()).toString();
    return Reflect.construct(NativeDate, args.length ? args : [vc.now()], new.target);
  }
  Date.prototype = NativeDate.prototype;
  Object.setPrototypeOf(Date, NativeDate);
  Date.now = function now() { return vc.now(); };
  globalThis.Date = Date;
  performance.now = function now() { return vc.now() - start; };

  // Real time flowing into virtual time: a timer's throw is reported as the
  // page's own uncaught error, which is what it would have been unfaked.
  let ticker = null, last = 0, flight = null;
  const tick = () => {
    if (flight) return;
    const t = NativeDate.now(); const d = t - last; last = t;
    flight = vc.advance(d)
      .catch((e) => { native.setTimeout(() => { throw e; }, 0); })
      .finally(() => { flight = null; });
  };
  vc.real = () => { if (!ticker) { last = NativeDate.now(); ticker = native.setInterval(tick, 20); vc.running = true; } return vc.now(); };
  // An advance already under way still moves time, so hold answers after it.
  vc.hold = async () => { if (ticker) { native.clearInterval(ticker); ticker = null; vc.running = false; } await flight; return vc.now(); };
  if (running) vc.real();
  globalThis.__fjsClock = vc;
})()`
}

/** Hold one page's clock and answer its `clock(verb)`; the main page and every
 *  `newPage` share it. Registers the page's new-document scripts — the clock
 *  ahead of `bootstrap`, so neither a bootstrap nor the page arms a timer on
 *  the native clock, where it would keep its native handle and fire on real
 *  time whatever the drive does. They are re-registered after every clock
 *  verb, so the next document, a reload the page does itself included, opens
 *  on the same virtual time and state.
 *
 *  `clock()` answers now; `clock(ms)` runs every timer due on the way at its
 *  own time (Playwright's `runFor`); `clock('settle')` runs one-shot timers and
 *  frames until none is armed and throws naming what still is, unless
 *  `{ allowArmed: true }`; `clock('real')` lets virtual time follow real time
 *  and `clock('hold')` stops it again. */
async function holdPageClock({ clock, bootstrap, cmd, evaluate, opener }) {
  const held = clock ? { at: Number(clock?.at ?? Date.now()), running: false } : null
  let scripts = []
  const register = async () => {
    for (const identifier of scripts) await cmd('Page.removeScriptToEvaluateOnNewDocument', { identifier })
    scripts = []
    if (held) scripts.push((await cmd('Page.addScriptToEvaluateOnNewDocument',
      { source: clockScript({ ...held, realAt: Date.now() }) })).identifier)
    if (bootstrap) scripts.push((await cmd('Page.addScriptToEvaluateOnNewDocument', { source: bootstrap })).identifier)
  }
  await register()
  if (held) await evaluate(`${clockScript({ ...held, realAt: Date.now() })}; return true`)

  return async function pageClock(verb, options = {}) {
    if (!held) throw new Error(`page.clock(): this page holds no clock — open it with ${opener}`)
    const on = `if (!globalThis.__fjsClock) throw new Error('page.clock(): no clock in this document');`
    try {
      if (verb === undefined) return await evaluate(`${on} return __fjsClock.now()`)
      if (typeof verb === 'number') {
        // A page that reloads itself mid-verb must not open on an earlier time,
        // so the next document is registered at the verb's end first.
        held.at = await evaluate(`${on} return __fjsClock.now() + ${Math.max(0, Number(verb) || 0)}`)
        await register()
        return await evaluate(`${on} await __fjsClock.advance(${Number(verb)}); return __fjsClock.now()`)
      }
      if (verb === 'real' || verb === 'hold') {
        held.running = verb === 'real'
        return await evaluate(`${on} return __fjsClock.${verb}()`)
      }
      if (verb === 'settle') {
        const { limit, allowArmed = false } = options
        const r = await evaluate(`${on} return await __fjsClock.settle(${JSON.stringify(limit == null ? {} : { limit })})`)
        if (!r.settled && !allowArmed)
          throw new Error(`page.clock('settle'): still armed after settling: ${r.armed.join(', ')} — ` +
            'an every never settles; turn it off with its when, or pass { allowArmed: true }')
        return r
      }
      throw new Error(`page.clock(): no verb ${JSON.stringify(verb)} — a number of ms, 'settle', 'real' or 'hold'`)
    } finally {
      held.at = await evaluate('return globalThis.__fjsClock?.now() ?? null').catch(() => null) ?? held.at
      await register()
    }
  }
}

// ─── the browser ──────────────────────────────────────────────────────

/** Launch Chrome, attach to one page, and answer everything a drive needs to
 *  reach it. The caller closes it.
 *
 *  `errors` is a live array — anything the page threw or reported since it was
 *  last emptied. A component that throws while rendering still leaves a
 *  partial tree, so an assertion about what IS there passes over the top of
 *  it; read this after every step that can fail. `failed` is the same for
 *  responses of 400 and above, kept apart because a page asking a signed-out
 *  session for its account gets a 401 by design.
 *
 *    windowSize — `'W,H'`
 *    bootstrap  — script run before anything else in every document, for a
 *                 drive over a page it does not own
 *    profile    — a directory the CALLER owns, kept across close() and across
 *                 launches. IndexedDB, Cache Storage, the service worker and
 *                 OPFS belong to the profile, so a drive that reopens an
 *                 offline app on a fresh temp one is measuring a new phone.
 *                 Omitted, each launch gets a temp profile that is removed
 *                 with it. Two browsers cannot hold one profile at once;
 *                 close() waits for Chrome to exit, so a relaunch after it is
 *                 safe
 *    args       — further Chrome flags, appended. The port and the profile are
 *                 the driver's and refused here: the attach reads the port
 *                 Chrome picked, and the sweep finds its browsers by profile
 *    headed     — a real window on $DISPLAY (Xvfb serves). Only a headed
 *                 browser hands a notification to the desktop's daemon, so
 *                 only it can be clicked (example `verify:push`)
 *    clock      — `true` or `{ at: <epoch ms> }`: the first page holds its
 *                 time, as `newPage({ clock })` does, and `clock(verb)` moves
 *                 it — so a held spec clicks through `clickAt`/`press`, the
 *                 trusted-input path. Off by default
 *    queue      — `false` never waits for the machine's drive turn
 *                 (`driveTurn`). For a server that prints: the drive holding
 *                 the turn may be waiting on that very page
 *
 *  `downloads` is the directory every file the browser saves lands in, removed
 *  with it; a drive that keeps one copies it out before close().
 *
 *  The handle's `send(method, params, sessionId)` is the browser-level call,
 *  for a drive that attaches targets of its own — an extension's popup or its
 *  service worker; `cmd` is the same call bound to the page.
 *
 *  A launch that fails THROWS, with a sentence naming the fix. It never exits
 *  the process: the caller may be a long-lived one (fli, a lesson) for which
 *  no Chrome is a skip.
 *
 *  @param {{ windowSize?: string, bootstrap?: string, profile?: string, args?: string[], headed?: boolean, clock?: boolean | { at?: number }, queue?: boolean }} [options] */
export async function openChrome({ windowSize = '1280,900', bootstrap, profile: kept, args = [], headed = false, clock, queue = true } = {}) {
  const owned = args.find((a) => /^--(remote-debugging-port|user-data-dir)\b/.test(a))
  if (owned) throw new Error(`openChrome: ${owned.split('=')[0]} is the driver's own flag — the attach and the profile sweep depend on it`)
  const exe = findChrome()
  if (!exe)
    throw new Error(process.env.FRONTIER_CHROME
      ? `$FRONTIER_CHROME names ${process.env.FRONTIER_CHROME} and there is no such binary`
      : 'no Chrome on this machine — install Chrome or Chromium, or point $FRONTIER_CHROME at a binary')

  const giveTurn = queue ? await driveTurn() : () => {}
  installSweep()
  reapOrphanedProfiles()
  if (kept) mkdirSync(kept, { recursive: true })
  const profile = kept ?? mkdtempSync(join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-`))
  const chromeTmp = mkdtempSync(join(tmpdir(), `${PROFILE_PREFIX}${process.pid}-tmp-`))
  // A port Chrome PICKS and a profile of its own, both. A fixed 9222 is held by
  // whichever browser bound it first, so a second drive attaches to another
  // run's session and grades that screen — measured in example's `verify:stock`,
  // reading *Sign out* and 43 rows while asserting a signed-out visitor is
  // refused (`FJS-740` one layer over). The default profile carries a previous
  // run's `localStorage`, and with it that run's sign-in.
  const chrome  = spawn(exe, [
    // A headed first run waits on its welcome dialog before it opens the
    // DevTools port, which reads as a launch that never announced one.
    ...(headed ? ['--no-first-run', '--no-default-browser-check', '--password-store=basic'] : ['--headless=new']),
    '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    `--window-size=${windowSize}`,
    // Specs read color and geometry; a non-sRGB profile or a scrollbar taking
    // width makes a hit test land on the wrong element.
    '--force-color-profile=srgb', '--hide-scrollbars',
    ...args,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, TMPDIR: chromeTmp } })

  const entry = { chrome, profile, tmp: chromeTmp, keep: !!kept }
  launched.add(entry)
  if (kept) writeFileSync(join(chromeTmp, 'holds'), JSON.stringify({ pid: chrome.pid, profile }))

  // A launch that fails leaves no browser and no temp profile behind.
  const abandon = (e) => {
    launched.delete(entry)
    try { chrome.kill('SIGKILL') } catch { /* never started */ }
    removeLaunch(entry)
    giveTurn()
    throw e
  }

  const wsUrl = await new Promise((resolve, reject) => {
    let buf = ''
    // What Chrome printed is the only account of why it did not start — a
    // sandbox, a profile directory, a missing library — so it travels with
    // the refusal rather than being dropped with the process.
    const said = () => buf.trim().split('\n').slice(-12).join('\n')
    const timer = setTimeout(() => {
      const s = said()
      reject(new Error(`Chrome never announced a DevTools port${s ? ` — it printed:\n${s}` : ' and printed nothing'}`))
    }, 15000)
    // A Chrome that dies at launch will never announce a port; waiting out the
    // timer refuses after the caller (a server's idle timeout is 10s) is gone.
    // 'close', not 'exit': stderr can still hold the reason when 'exit' fires.
    chrome.once('close', (code, signal) => {
      clearTimeout(timer)
      const s = said()
      reject(new Error(`Chrome exited (${signal ?? `code ${code}`}) before announcing a DevTools port${s ? ` — it printed:\n${s}` : ' and printed nothing'}`))
    })
    chrome.on('error', (e) => { clearTimeout(timer); reject(new Error(`could not launch ${exe}: ${e.message}`)) })
    chrome.stderr.on('data', (d) => {
      buf += d
      const m = buf.match(/ws:\/\/[^\s]+/)
      if (m) { clearTimeout(timer); resolve(m[0]) }
    })
  }).catch(abandon)

  const browser = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    browser.addEventListener('open', resolve, { once: true })
    browser.addEventListener('error', () => reject(new Error('could not attach to Chrome')), { once: true })
  }).catch(abandon)

  let nextId = 1
  const pending = new Map()

  // Bounded, because a service worker or a database worker that takes the
  // renderer down with it leaves every renderer-bound call unanswered, and an
  // unbounded one is a drive that sits silent forever — a renderer crash filed
  // as a hang (`FJS-1179`).
  //
  // A browser that is GONE answers nothing either, and waiting out the bound
  // for it held a cancelled run 30s per call in flight (`FJS-3249`): once the
  // socket closes, every pending call and every later one is refused at once.
  let gone = null
  function call(method, params = {}, sessionId, ms = 30000) {
    if (gone) return Promise.reject(new Error(`${method}: ${gone}`))
    const id = nextId++
    browser.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return
        reject(Object.assign(new Error(`${method} did not answer in ${ms / 1000}s`), { unanswered: true }))
      }, ms)
      pending.set(id, { method, timer, resolve, reject })
    })
  }

  function send(method, params = {}, sessionId) {
    return call(method, params, sessionId).catch(async (e) => {
      if (!e.unanswered) throw e
      throw new Error(`${e.message} — ${await whyUnanswered(method, params, sessionId)}`)
    })
  }

  // Which side stopped answering decides the fix, and a bare timeout named
  // none: the print page's own wait on an event its disabled scripts never
  // fire read as a wedged renderer (`FJS-3829`).
  async function whyUnanswered(method, params, sessionId) {
    const answers = (p) => p.then(() => true, () => false)
    const [browserUp, rendererUp] = await Promise.all([
      answers(call('Browser.getVersion', {}, undefined, 3000)),
      sessionId ? answers(call('Runtime.evaluate', { expression: '1' }, sessionId, 3000)) : null,
    ])
    if (!browserUp) return 'the browser itself answers nothing: stopped, gone, or starved of CPU'
    // Asked first: a page mid-navigation answers no evaluate either.
    const doc = documents.get(sessionId)
    if (method === 'Page.navigate' && doc) return `the browser answers and ${doc.url} has had no response from its server`
    if (rendererUp === false) return "the browser answers and this page's renderer does not: busy or hung"
    if (params.awaitPromise) return 'the renderer answers, so the promise the page was asked to await never settled'
    return 'the browser and the renderer both answer, so this one call stalled'
  }

  function refuseAll(why) {
    if (gone) return
    gone = why
    for (const { method, timer, reject } of pending.values()) {
      clearTimeout(timer)
      reject(new Error(`${method}: ${why}`))
    }
    pending.clear()
  }
  browser.addEventListener('close', () => refuseAll('Chrome closed before answering'))
  chrome.once('exit', () => refuseAll('Chrome exited before answering'))

  const errors = []
  const failed = []
  const listeners = new Map()
  // Each page's document request still waiting on its server, by session.
  const documents = new Map()

  /** Hear a CDP event — `on('Network.webSocketFrameReceived', (params) => …)`.
   *  An Observer: it receives the event and cannot change what the page does.
   *  Answers the unsubscribe. The collected `errors` are the driver's policy on
   *  the console; a drive that holds a stricter one, or counts frames, reads
   *  the events here instead of opening a second socket to the same browser.
   *  A domain must be enabled for its events to arrive: Page and Runtime are. */
  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, new Set())
    listeners.get(method).add(fn)
    return () => listeners.get(method).delete(fn)
  }

  browser.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { timer, resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      clearTimeout(timer)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
      return
    }
    for (const fn of listeners.get(msg.method) ?? []) fn(msg.params, msg.sessionId)
    if (msg.method === 'Network.requestWillBeSent' && msg.params.type === 'Document')
      documents.set(msg.sessionId, { id: msg.params.requestId, url: msg.params.request.url })
    if ((msg.method === 'Network.responseReceived' || msg.method === 'Network.loadingFailed')
      && documents.get(msg.sessionId)?.id === msg.params.requestId)
      documents.delete(msg.sessionId)
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails
      errors.push('exception: ' + (d?.exception?.description ?? d?.text))
    }
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error')
      errors.push('console.error: ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '))
    // A framework warning is a failure. Mesa reports a corrupt render it
    // SURVIVES — a duplicate {#each} key, an unknown block — through
    // console.warn, and carries on drawing something wrong: a keyed list given
    // one key twice left an orphaned node on screen per render, which every
    // assertion about the current page walked straight past (`FJS-315`). Only
    // [Mesa] and [Mesa <area>] are promoted; a page's own warnings are its
    // business.
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'warning') {
      const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')
      if (/^\[Mesa[\] ]/.test(text)) errors.push('console.warn: ' + text)
    }
    // The browser's own favicon probe is not a request the page made.
    if (msg.method === 'Network.responseReceived') {
      const { status, url } = msg.params.response
      if (status >= 400 && !url.endsWith('/favicon.ico')) failed.push(`${status} ${url}`)
    }
  })

  // Chrome's default is the user's Downloads folder, so a drive that clicked a
  // download wrote there on every run (FJS-4279). Browser-wide, so a newPage()
  // saves here too, and inside the launch's TMPDIR, so close() removes it.
  const downloads = join(chromeTmp, 'downloads')
  mkdirSync(downloads)
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads }).catch(abandon)

  const { targetId }  = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const cmd = (method, params) => send(method, params, sessionId)

  // A headless window's FOCUS belongs to the browser, not the page: about thirty
  // seconds after launch Chrome starts its component extensions, the window
  // blurs, and from then on `el.focus()` moves `activeElement` and fires no
  // `focus` event. A combobox that opens on focus then never opens, and the
  // failure lands on whichever step the drive reached at that second
  // (`FJS-1084`). Emulated focus keeps the page focused whatever the window does.
  await cmd('Emulation.setFocusEmulationEnabled', { enabled: true })
  await cmd('Page.enable')
  await cmd('Runtime.enable')
  await cmd('Network.enable')

  // Runs before anything else in EVERY document, including one this drive
  // navigates to later. A drive over a page it owns installs its probes from
  // that page's own script; a drive over a page it does NOT own — the REPL,
  // a devtools panel — has nowhere to put them, and reaching for a probe that
  // is not there reads as the page being broken. A held clock goes in first.
  const mainClock = await holdPageClock({ clock, bootstrap, cmd, evaluate, opener: 'openChrome({ clock: true })' })

  async function evaluate(expression) {
    // The inspector holds an awaited promise weakly, so one whose only holder is
    // a network read in flight can be collected on a GC mid-await and the call
    // fails with 'Promise was collected' on a page that is fine. The page keeps
    // the promise until it settles.
    const r = await cmd('Runtime.evaluate', {
      expression: `(() => {
        const p = (async () => { ${expression} })();
        (globalThis.__driveHeld ??= new Set()).add(p);
        return p.finally(() => globalThis.__driveHeld.delete(p));
      })()`,
      awaitPromise: true, returnByValue: true,
    })
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }

  /** Navigate, wait for load, and optionally poll an expression the page sets
   *  once its own boot has finished. */
  async function navigate(url, ready) {
    await newDocument(cmd, sessionId, url)
    await loaded(evaluate, ready)
  }

  // A URL that differs from the page's only by its fragment, or matches it and
  // has one, is a same-document navigation: the hash moves, the page under test
  // stays up, and the drive grades the old one (FJS-4238). Chrome answers such
  // a navigation with no loaderId, and a reload sent before the hash commits
  // reloads the old URL.
  async function newDocument(call, session, url) {
    const once = (event) => {
      let off
      const heard = new Promise((r) => { off = on(event, (_, s) => { if (s === session) { off(); r() } }) })
      return { heard, off: () => off() }
    }
    const moved = once('Page.navigatedWithinDocument')
    try {
      const { loaderId, errorText } = await call('Page.navigate', { url })
      // No server answered. An aborted load (a download, a 204) and an empty
      // error response are a server that did.
      if (errorText && !/ERR_ABORTED|ERR_HTTP_RESPONSE_CODE_FAILURE/.test(errorText))
        throw new Error(`navigate: ${url} did not load: ${errorText}`)
      if (loaderId) return
      await moved.heard
    } finally { moved.off() }
    const reloaded = once('Page.loadEventFired')
    try {
      await call('Page.reload')
      await reloaded.heard
    } finally { reloaded.off() }
  }

  // A dev server on a cold dependency cache re-optimizes and reloads the page
  // while this waits, and the wait dies with the old document (FJS-4245); it is
  // asked again of the new one.
  async function loaded(evalOn, ready) {
    const until = Date.now() + 30000
    for (;;) {
      try {
        return await evalOn(`
          if (document.readyState !== 'complete')
            await new Promise(r => window.addEventListener('load', r, { once: true }));
          ${ready ? `await new Promise(r => { const n = globalThis.__fjsClock?.native ?? globalThis; const t = n.setInterval(() => { if (${ready}) { n.clearInterval(t); r() } }, 10) });` : ''}
          return true;
        `)
      } catch (e) {
        if (!/navigated or closed|context was destroyed|Cannot find context/i.test(e.message) || Date.now() > until) throw e
        await new Promise((r) => setTimeout(r, 50))
      }
    }
  }

  /** Press a key through the input pipeline. A dispatched KeyboardEvent is not
   *  trusted and moves no focus and types no character. A printable key needs
   *  `text` — and must NOT also get a separate `char` event, which types
   *  everything twice and reads exactly like a control that cannot filter.
   *
   *  `text` also decides whether the browser runs a key's DEFAULT ACTION.
   *  Enter on a focused <button> is a click Chrome synthesizes from the
   *  character, so an Enter with no `text` moves through every listener and
   *  activates nothing — a control that ignores Enter and a harness that never
   *  pressed it look identical. That is why Enter carries `\r` in the table
   *  below rather than being treated as non-printable. */
  async function key(k, opts = {}) {
    const { code = k.length === 1 ? `Key${k.toUpperCase()}` : k, keyCode = 0, modifiers = 0, text } = opts
    // Code points, not units: an emoji is two units and would read as a key name.
    const printable = [...k].length === 1 && modifiers === 0
    const chars = text ?? (printable ? k : null)
    const base = {
      key: k, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers,
      ...(chars !== null ? { text: chars, unmodifiedText: chars } : {}),
    }
    await cmd('Input.dispatchKeyEvent', { type: 'keyDown', ...base })
    await cmd('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
  }

  const KEYS = {
    Tab:        { code: 'Tab',        keyCode: 9 },
    Enter:      { code: 'Enter',      keyCode: 13, text: '\r' },
    Escape:     { code: 'Escape',     keyCode: 27 },
    ' ':        { code: 'Space',      keyCode: 32 },
    End:        { code: 'End',        keyCode: 35 },
    Home:       { code: 'Home',       keyCode: 36 },
    ArrowLeft:  { code: 'ArrowLeft',  keyCode: 37 },
    ArrowUp:    { code: 'ArrowUp',    keyCode: 38 },
    ArrowRight: { code: 'ArrowRight', keyCode: 39 },
    ArrowDown:  { code: 'ArrowDown',  keyCode: 40 },
    Backspace:  { code: 'Backspace',  keyCode: 8 },
    PageUp:     { code: 'PageUp',     keyCode: 33 },
    PageDown:   { code: 'PageDown',   keyCode: 34 },
    Insert:     { code: 'Insert',     keyCode: 45 },
    Delete:     { code: 'Delete',     keyCode: 46 },
  }
  for (let n = 1; n <= 12; n++) KEYS[`F${n}`] = { code: `F${n}`, keyCode: 111 + n }

  const press = (k, modifiers = 0) => key(k, { ...(KEYS[k] ?? {}), modifiers })
  // Chrome drops a key named "\n"; a line break is the Enter key.
  const type  = async (text) => {
    for (const ch of String(text).replace(/\r\n?/g, '\n')) await (ch === '\n' ? press('Enter') : key(ch))
  }

  /** A real click at an element's center, through the input pipeline.
   *
   *  `el.click()` is enough for a handler, and not enough for anything the
   *  browser itself decides: light-dismissing a `[popover]`, closing a
   *  `<dialog>` by its backdrop, or a `:focus-visible` that only a real
   *  pointer or key produces.
   *
   *  The press waits for the element's box to hold still across two frames.
   *  A disclosure closing above it, a panel sliding in, a list settling all
   *  move it for ~100ms after the state that caused them reads as done, and a
   *  box measured at the first frame is a point the element has left by the
   *  time the press arrives. Under load the move outlasts the round trips, so
   *  the click lands on a neighbor on some runs and not others (FJS-3577).
   *  Capped, so an element that never stops (a spinner) is pressed where it is. */
  async function clickAt(selector) {
    const box = await settledCenter(selector)
    for (const kind of ['mousePressed', 'mouseReleased'])
      await cmd('Input.dispatchMouseEvent', {
        type: kind, x: box.x, y: box.y, button: 'left', clickCount: 1,
        buttons: kind === 'mousePressed' ? 1 : 0,
      })
  }

  /** A real pointer move onto an element's center: `pointerenter`, `mouseover`
   *  and `:hover` come from the browser, which a dispatched event does not
   *  prove. Waits for the box to settle as `clickAt` does. */
  async function hoverAt(selector) {
    const box = await settledCenter(selector)
    await cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none', buttons: 0 })
  }

  // An element playing its exit is still in the page, and inert: a press meant
  // for the menu that just opened would land on the one leaving.
  const pressable = (selector) => `((all) => all.find((e) => !e.closest('[inert]')) ?? all[0])([...document.querySelectorAll(${JSON.stringify(selector)})])`

  async function settledCenter(selector) {
    return await evaluate(`
      const el = ${pressable(selector)};
      if (!el) throw new Error('clickAt: no element for ' + ${JSON.stringify(selector)});
      // A held page clock fakes these globals; CSS animations run on real time,
      // so the wait has to watch real frames or it never returns.
      const n = globalThis.__fjsClock?.native ?? globalThis;
      const frame = () => new Promise((res) => { n.requestAnimationFrame(res); n.setTimeout(res, 50) });
      const key = () => { const b = el.getBoundingClientRect(); return [b.left, b.top, b.width, b.height].join() };
      // An animation's first frames hold the start value, so two equal boxes
      // are not yet a stopped element while a finite one is still running.
      const moving = () => document.getAnimations().some((a) =>
        a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity);
      const until = n.Date.now() + 500;
      for (let was = key(); ; ) {
        await frame();
        const now = key();
        if ((now === was && !moving()) || n.Date.now() > until) break;
        was = now;
      }
      // No box at all (display: none) measures 0,0 and would press the corner.
      if (!el.getClientRects().length)
        throw new Error('clickAt: ' + ${JSON.stringify(selector)} + ' has no box, so there is nothing to press');
      // A press is dispatched at viewport coordinates, so an element below the
      // fold is clicked at a point that is off-screen — the event lands on
      // whatever is at those coordinates, or nowhere, and the assertion
      // afterwards reads as a control that does nothing. The test is the POINT
      // this will press, not the element: a control straddling the bottom edge
      // has its top in view and its center past it, which is the whole of a
      // full-width field at the end of a long form. Scroll ONLY when that
      // point is out of view — a spec that has positioned the page
      // deliberately (a popover testing where it flips) must not have that
      // undone. In view is not enough either: a control scrolled under a
      // sticky bar has its point on screen and the press lands on the bar, so
      // a point something else answers for counts as out of view and the
      // control is centered, where no bar reaches.
      let r = el.getBoundingClientRect();
      const at = () => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      let p = at();
      // An inner scroller can clip the point away and leave only an ancestor
      // painted there.
      const clipped = () => {
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
          if (getComputedStyle(a).overflow === 'visible') continue;
          const c = a.getBoundingClientRect();
          if (p.x < c.left || p.x > c.right || p.y < c.top || p.y > c.bottom) return true;
        }
        return false;
      };
      const covered = () => {
        const top = document.elementFromPoint(p.x, p.y);
        return !top || (!el.contains(top) && (!top.contains(el) || clipped()));
      };
      if (p.x < 0 || p.x > innerWidth || p.y < 0 || p.y > innerHeight || covered()) {
        // instant: a page's smooth scrolling is still moving when the box is read.
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        await new Promise((res) => n.setTimeout(res, 50));
        r = el.getBoundingClientRect();
        p = at();
      }
      return p;
    `)
  }

  /** Poll an expression until it is truthy and answer its value. A drive
   *  that sleeps a guessed interval passes on a fast machine and fails on a
   *  loaded one. A throw counts as not yet: the element it reads may not
   *  exist yet, and the last one is named if time runs out. The budget is
   *  `ms`; an option this does not read is refused by name, since `{ timeout }`
   *  would otherwise wait the full default in silence (FJS-4225). */
  async function waitFor(expression, opts = {}) {
    const known = ['ms', 'every', 'label']
    for (const k of Object.keys(opts))
      if (!known.includes(k))
        throw new Error(`waitFor: no option ${JSON.stringify(k)} — ${known.join(', ')}${k === 'timeout' ? ' (the budget is `ms`)' : ''}`)
    const { ms = 15000, every = 50, label = expression } = opts
    const until = Date.now() + ms
    let threw = null
    for (;;) {
      try {
        const v = await evaluate(`return (${expression})`)
        if (v) return v
        threw = null
      } catch (e) { threw = e }
      if (Date.now() > until)
        throw new Error(`waitFor: ${label} was not true after ${ms}ms${threw ? ` (last threw: ${threw.message})` : ''}`)
      await new Promise((r) => setTimeout(r, every))
    }
  }

  /** Replace a field's text through the keyboard. A value assigned by script
   *  fires no input event the browser trusts, and a framework bound to the
   *  field reads the old one. */
  async function fill(selector, text) {
    await clickAt(selector)
    await evaluate(`
      const el = ${pressable(selector)};
      if (el.select) el.select();
      else if (el.isContentEditable) getSelection().selectAllChildren(el);
      return true`)
    await press('Backspace')
    await type(text)
  }

  /** The page as it stands, as a PNG at `path`. */
  async function shot(path) {
    const { data } = await cmd('Page.captureScreenshot', { format: 'png' })
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, Buffer.from(data, 'base64'))
    return path
  }

  /** Open a SECOND page on the same browser, and answer a handle to it.
   *
   *  A relay between two tabs cannot be asked of one: `BroadcastChannel` is
   *  same-origin and cross-document by definition, so a single target can post
   *  and never receive its own message. The handle is deliberately small —
   *  evaluate, navigate, close — because a spec driving two pages at once
   *  wants the second one to be a fixture, not a second drive. Its errors are
   *  collected into the SAME array, so a throw in the other tab still fails
   *  the spec that opened it.
   *
   *  `newPage({ url, ready, clock })` with `clock: true` (or `{ at: <epoch ms> }`)
   *  holds the page's time: see `pageClock` below. */
  async function newPage(urlOrOptions = 'about:blank', readyArg) {
    const opts = urlOrOptions && typeof urlOrOptions === 'object' ? urlOrOptions : { url: urlOrOptions, ready: readyArg }
    const { url = 'about:blank', ready } = opts
    const t2 = await send('Target.createTarget', { url: 'about:blank' })
    const s2 = await send('Target.attachToTarget', { targetId: t2.targetId, flatten: true })
    const cmd2 = (method, params) => send(method, params, s2.sessionId)
    await cmd2('Page.enable')
    await cmd2('Runtime.enable')
    await cmd2('Network.enable')

    const evaluate2 = async (expression) => {
      const r = await cmd2('Runtime.evaluate', {
        expression: `(async () => { ${expression} })()`,
        awaitPromise: true, returnByValue: true,
      })
      if (r.exceptionDetails)
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result.value
    }

    const navigate2 = async (to, waitFor) => {
      await newDocument(cmd2, s2.sessionId, to)
      await loaded(evaluate2, waitFor)
    }

    const pageClock = await holdPageClock({ clock: opts.clock, bootstrap, cmd: cmd2, evaluate: evaluate2, opener: 'newPage({ clock: true })' })
    if (url !== 'about:blank') await navigate2(url, ready)

    return {
      evaluate: evaluate2,
      navigate: navigate2,
      clock: pageClock,
      close: () => send('Target.closeTarget', { targetId: t2.targetId }).catch(() => {}),
    }
  }

  async function close() {
    // A browser that stopped answering never answers this, and send's own bound
    // is 30s. SIGTERM to a stopped process stays pending too, so an unanswered
    // close goes straight to SIGKILL rather than waiting out the exit below.
    const answered = await Promise.race([
      cmd('Target.closeTarget', { targetId }).then(() => true, () => false),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ])
    chrome.kill(answered ? 'SIGTERM' : 'SIGKILL')
    // Chrome is still flushing its profile when kill() returns, so removing
    // the directory straight away throws ENOTEMPTY — and threw it before the
    // report was printed, which turned every run into a stack trace with no
    // results.
    //
    // Waiting for 'exit' is not enough either, and the failure is the other
    // way round: the removal SUCCEEDS and Chrome's children, still winding
    // down, write the profile back. Measured — every drive run left a full
    // ~1MB profile behind for as long as this file has existed, 174 of them
    // and 1.8GB by the time anyone looked (FJS-361). The extra wait is after
    // the browser is already gone, so it costs one run 300ms, once.
    await new Promise((r) => { chrome.once('exit', r); setTimeout(r, 3000) })
    killHolders(entry)
    await new Promise((r) => setTimeout(r, 300))
    removeLaunch(entry)
    launched.delete(entry)
    giveTurn()
  }

  return { cmd, send, evaluate, navigate, newPage, clock: mainClock, key, press, type, clickAt, hoverAt, fill, waitFor, shot, on, errors, failed, downloads, close }
}

// ─── the network ──────────────────────────────────────────────────────
//
// An offline app makes claims about what it does with no server reachable, and
// every one of them is easy to prove against a stub and wrong in a stockroom. A
// `fetch` swapped for a throwing function drops no WebSocket, fails no request
// already in flight and survives no reconnect, which is where the defects are.
// So this is Chrome's own offline mode, the one the DevTools network panel
// switches.
//
// **The emulation does not close a socket that is already open.** New
// connections are refused and an existing one keeps carrying frames, so an app
// is still talking to its server while the page is told it is offline, and
// that reads green and means nothing. Going offline is therefore two things:
// the emulation, and severing the sockets the page opened, through a registry
// installed before the page's first script so the app's own socket is in it.
// Severing is harsher than a real outage, which leaves a socket that looks
// open and swallows a send; `withOffline(fn, { sever: false })` is that case.
//
// Vite's HMR socket is never severed: its client reloads the page when it
// closes, and with the network down the reload lands on
// ERR_INTERNET_DISCONNECTED and the app is gone mid-assertion. It is told apart
// by its SUBPROTOCOL, `vite-hmr`, not its origin — a dev server that proxies
// the API puts the app's socket on the page's origin too.
//
// The emulation is per TARGET: a page from `newPage()` stays on the network.
// A service worker has a network of its own and is not covered.

const OFFLINE = { offline: true,  latency: 0, downloadThroughput: 0,  uploadThroughput: 0 }
const ONLINE  = { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }

/** Network controls for a browser from `openChrome`. Call it BEFORE the first
 *  navigation, or the page's sockets are not in the registry and
 *  `goOffline()` answers null.
 *
 *    const net = await createNetwork(browser)
 *    await net.withOffline(async () => { … })   // restored even on a throw */
export async function createNetwork(browser) {
  const { cmd, evaluate } = browser
  await cmd('Network.enable')

  // How many sockets the last going-offline cut: the difference between the
  // app's connection being down and the page never having had one. Without it
  // waitOnline waits out its budget on a page that opens no socket at all.
  let lastSevered = 0

  // A Proxy rather than a subclass, so `instanceof WebSocket` and the static
  // constants still read through.
  await cmd('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      (() => {
        const Native = WebSocket
        const open = new Set()
        globalThis.__fjsSockets = open
        globalThis.WebSocket = new Proxy(Native, {
          construct(target, args, newTarget) {
            // newTarget, or a page's subclass of WebSocket builds a plain one
            const sock = Reflect.construct(target, args, newTarget)
            sock.__fjsVite = [].concat(args[1] ?? []).includes('vite-hmr')
            open.add(sock)
            sock.addEventListener('close', () => open.delete(sock))
            return sock
          },
        })
      })()
    `,
  })

  const emulate = (conditions) => cmd('Network.emulateNetworkConditions', conditions)

  /** Close the sockets the app opened; null when the page has no registry. */
  const severSockets = () => evaluate(`
    const open = globalThis.__fjsSockets
    if (!open) return { n: null }
    // Kept on the page: with the cut socket gone from the registry and the next
    // one not yet made, an empty set must not read as a page with no socket.
    let n = 0
    for (const s of [...open]) {
      if (s.__fjsVite) continue
      if (s.readyState === 0 || s.readyState === 1) { n++; s.close(4000, 'drive: offline'); globalThis.__fjsSevered = true }
      open.delete(s)
    }
    return { n }
  `).then((r) => r.n)

  /** Is the app's socket back? Asked of the registry, not of anything the app
   *  renders: a status attribute is an app's choice and most do not make it,
   *  so a wait on one silently never waits. Null is a page with no socket. */
  const socketUp = () => evaluate(`
    const open = globalThis.__fjsSockets
    if (!open) return { up: null }
    let any = false
    for (const s of open) {
      if (s.__fjsVite) continue
      any = true
      if (s.readyState === 1) return { up: true }
    }
    return { up: any || globalThis.__fjsSevered ? false : null }
  `).then((r) => r.up)

  /** Wait for the network, and by default for the app's socket to come back
   *  with it. They are not the same moment: the gap is the client's reconnect
   *  backoff, and a drive that asserts the instant goOnline() resolves is
   *  asking a client that is still down. A page that never opens another
   *  socket takes `socket: false`, or this answers false at the last try. */
  async function waitOnline({ tries = 120, socket = true } = {}) {
    // Nothing was cut, so there is no reconnect to wait for. A page that opens
    // its socket lazily is the ordinary case, not a failure.
    const wantSocket = socket && lastSevered > 0
    for (let i = 0; i < tries; i++) {
      if (await evaluate('return navigator.onLine')) {
        if (!wantSocket) return true
        const up = await socketUp()
        if (up === null || up === true) return true
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    return false
  }

  return {
    /** Refuse new connections and close the page's open sockets. Answers how
     *  many it severed, or null when the page loaded before the registry. */
    async goOffline() {
      await emulate(OFFLINE)
      const n = await severSockets()
      lastSevered = n ?? 0
      return n
    },

    /** The page can reach the network again; its socket may not be back yet. */
    goOnline: () => emulate(ONLINE),

    waitOnline,

    /** How many sockets the last going-offline cut. */
    get severed() { return lastSevered },

    /** Run `fn` with the network down and put it back whatever happens — a
     *  failed assertion inside would otherwise leave every later one running
     *  against a dead network. `sever: false` leaves the app's socket open,
     *  which is a real outage's first seconds, before the peer has noticed. */
    async withOffline(fn, { sever = true } = {}) {
      await emulate(OFFLINE)
      try {
        lastSevered = sever ? ((await severSockets()) ?? 0) : 0
        return await fn()
      }
      finally { await emulate(ONLINE) }
    },
  }
}

// ─── what a rendered page owes ─────────────────────────

/**
 * The page-level accessibility facts a machine can settle, as an expression a
 * drive evaluates on a rendered page: an array of findings, empty when the
 * page is in order. Sierra writes `lang` and the skip link (`FJS-D836`) and the
 * layout renders the landmarks; this is the one reader of both, so a screen
 * that drops its `<main>` or skips from `h1` to `h3` fails here by name
 * rather than passing in every drive that never asked. Component-level facts
 * (a control with no name, a `<th>` with no scope) are an app's own audit,
 * beside this one.
 */
export const PAGE_AUDIT = `(() => {
  const out = []
  if (!document.documentElement.getAttribute('lang')) out.push('no lang on <html>')
  // A hidden element and a closed <dialog>'s content are not on the page.
  const all = (s) => [...document.querySelectorAll(s)].filter(el => !el.checkVisibility || el.checkVisibility())
  const mains = all('main')
  if (mains.length !== 1) out.push('<main> count = ' + mains.length)
  const skips = document.querySelectorAll('.skip-link')
  if (skips.length !== 1) out.push('skip link count = ' + skips.length)
  else {
    const first = document.body.querySelector('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')
    if (first !== skips[0]) out.push('skip link is not the first focusable: ' + (first ? first.outerHTML.slice(0, 40) : 'none'))
    const id = (skips[0].getAttribute('href') || '').replace(/^#/, '')
    const target = id && document.getElementById(id)
    if (!target) out.push('skip link target #' + id + ' is not on the page')
    else if (!target.hasAttribute('tabindex')) out.push('skip link target #' + id + ' cannot take focus: no tabindex')
  }
  const navs = all('nav')
  if (navs.length > 1) for (const n of navs)
    if (!n.getAttribute('aria-label') && !n.getAttribute('aria-labelledby')) out.push('one of ' + navs.length + ' navs has no name')
  const hs = all('h1,h2,h3,h4,h5,h6').map(h => +h.tagName[1])
  const h1s = hs.filter(n => n === 1).length
  if (h1s !== 1) out.push('h1 count = ' + h1s)
  for (let i = 1; i < hs.length; i++)
    if (hs[i] - hs[i - 1] > 1) out.push('heading jumps h' + hs[i - 1] + ' to h' + hs[i])
  return out
})()`
