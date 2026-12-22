#!/usr/bin/env bun

// ─── Runtime check ────────────────────────────────────────────────────────────
// fli runs under bun (`FJS-D593`): a command body's shell is `Bun.$`, and an
// app's API cannot run anywhere else either. A node-run fli would get as far as
// the first command and die inside it, which names nothing.
if (!process.versions.bun) {
  console.error('fli runs under Bun 1.4 or later — install it at https://bun.sh')
  process.exit(1)
}
const [major, minor] = process.versions.bun.split('.').map(Number)
if (major < 1 || (major === 1 && minor < 4)) {
  console.error(`fli requires Bun 1.4 or later. You have ${process.versions.bun}.`)
  console.error('Upgrade with: bun upgrade')
  process.exit(1)
}

// ─── A reader that quit first ────────────────────────────────────────────────
// `fli list | head -3` closes the pipe while we are still writing to it, and
// node raises EPIPE on the stream with no `error` listener anywhere — so the
// process dies printing thirty lines of `Unhandled 'error' event` over whatever
// the person was actually reading. Every read-only listing has the same shape,
// and piping one to `head`, `grep` or `less` is the first thing anybody does
// with a 174-command listing. Handled once here rather than guarded per write.
// Invisible when stderr is merged into the same pipe, which is why it survived.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', err => {
    if (err?.code === 'EPIPE') process.exit(0)
    // Nothing can be printed about a broken stderr, so leave without pretending.
    if (stream === process.stderr) process.exit(1)
    console.error(`${chalk.red('✗')} stdout: ${err?.message || err}`)
    process.exit(1)
  })
}

// ─── A reader that reads everything ──────────────────────────────────────────
// Under Bun, once anything has touched `process.stdout`, `console.log` to a pipe
// makes one write to the non-blocking fd and silently drops what did not fit —
// `fli decisions --json | jq` got 8192 bytes of a 275 KB document. `echo` is
// console.log, and every test, CI phase and fli-from-fli call reads fli through
// a pipe. The stream queues and drains, so the stdout methods go through it.
if (process.versions.bun) {
  const { format } = await import('node:util')
  for (const m of ['log', 'info', 'debug']) {
    console[m] = (...args) => { process.stdout.write(format(...args) + '\n') }
  }
}

import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import { chalk } from '../core/color.js'

// ─── FLI root — where this package lives (never changes) ─────────────────────
// bin/fli.js is at <fliRoot>/bin/fli.js
global.fliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// ─── Project root — user's project (walk up from cwd, see findProjectRoot) ───
// Falls back to cwd if nothing matches (e.g. running in /tmp)
//
// `--project <dir>` (or FLI_PROJECT) pins it explicitly, so a command can be
// run against an app that isn't cwd — `fli project:map --project example`
// from a monorepo root. Stripped from the command's flags in bootstrap.js.
const { findProjectRoot, fliTmpRoot, sweepStaleTmp } = await import('../core/utils.js')

// Reap session dirs from runs that were killed before their exit handler. Cheap
// (one readdir plus a few kill probes) and lives here rather than in runtime.js
// so it also fires for commands that compile nothing — `fli list`, `fli help`.
sweepStaleTmp(fliTmpRoot(global.fliRoot))

const CREATES_PROJECT = new Set(['new', 'project:new'])

const explicitProject = (() => {
  const argv = process.argv.slice(2)
  const i = argv.indexOf('--project')
  if (i !== -1) {
    const next = argv[i + 1]
    if (!next || next.startsWith('-')) {
      console.error(`${chalk.red('✗')} --project needs a directory`)
      process.exit(1)
    }
    return next
  }
  const eq = argv.find(a => a.startsWith('--project='))
  if (eq) return eq.slice('--project='.length)
  return process.env.FLI_PROJECT || null
})()

if (explicitProject) {
  const abs = resolve(process.cwd(), explicitProject)
  if (!existsSync(abs)) {
    console.error(`${chalk.red('✗')} --project directory not found: ${abs}`)
    process.exit(1)
  }
  global.projectRoot = abs
} else if (CREATES_PROJECT.has(process.argv[2])) {
  // The enclosing app is not the project being made: walking up wrote <name>/
  // beside its root and made `--here` count its files.
  global.projectRoot = process.cwd()
} else {
  global.projectRoot = findProjectRoot(process.cwd(), global.fliRoot)
}

// Warn if we couldn't find a real project root (cwd has no package.json above
// it). A handful of commands work without one — list, help, search, the
// fli:* namespace — but most need to resolve project paths. Suppress the
// warning for those obvious no-project commands so it doesn't fire for
// `fli list` in /tmp.
// `new` and its alias are here because they CREATE the project this warns about
// not finding — the scaffold's first line was a complaint that the directory it
// was about to write does not exist yet. `haven` walks into an app that is not
// this directory's.
const NO_PROJECT_NEEDED = new Set(['list', 'help', '?', 'init', 'new', 'project:new', 'haven', 'haven:walk'])
const firstArg = process.argv[2]
// `completion:*` runs from ~/.bashrc on every new shell and on every tab press —
// a warning there prints on terminal open and corrupts the prompt mid-line.
// The basecamp box commands run in fli's own checkout of Basecamp wherever they
// are typed; `basecamp:deploy` reads the app here and is not one of them.
const basecampBox = firstArg === 'basecamp' || /^basecamp:(create|install|dns|stop|destroy)$/.test(firstArg ?? '')
const projectLessNs = firstArg?.startsWith('fli:') || firstArg?.startsWith('completion:') || firstArg === '--help' || firstArg === '-h' || !firstArg || basecampBox
const cwdHasPkg = existsSync(resolve(process.cwd(), 'package.json'))
if (!explicitProject && global.projectRoot === process.cwd() && !cwdHasPkg
    && !NO_PROJECT_NEEDED.has(firstArg) && !projectLessNs) {
  console.error(`${chalk.yellow('⚠')} no project root found above ${process.cwd()}`)
  console.error(chalk.dim('  paths.* will resolve relative to cwd. cd into a project or run `fli init`'))
}

// No .md loader hook is registered here. `module.register()` starts a hooks
// thread — 56ms of a ~200ms invocation, on every command — and nothing in the
// CLI ever imports a `.md`: the runtime compiles a command WITH its namespace
// module script, which a hooks thread cannot see, and imports the shim. The
// hooks stay exported from core/compiler.js for `node --import`.

const { run } = await import('../core/bootstrap.js')

try {
  await run(process)
} catch (err) {
  // Signal-based exits should already be handled inside exec/stream, but if
  // anything slips through, treat them as quiet exits.
  if (err?.interrupt) process.exit(err.interrupt)
  if (err?.signal === 'SIGINT')  process.exit(130)
  if (err?.signal === 'SIGTERM') process.exit(143)

  // Print a clean error message. Full stack only when --debug is passed,
  // since most users don't need to see node's internals.
  // Frames from a command body name a temp shim that is deleted on exit; this
  // puts the command's own .md and the author's own line back. One call, here,
  // because this is where a failure is printed (`FJS-066`).
  const { rewriteStack } = await import('../core/stack.js')
  rewriteStack(err)

  // A REFUSAL has already printed its reason and the ways out (`FJS-589`).
  // What is owed here is a non-zero exit and one line naming what stopped —
  // not a generic message on top of a specific one, and not an invitation to
  // re-run with --debug for a stack that says nothing.
  if (err?.quiet) {
    console.error(`\n${chalk.red('✗')} ${err.message}\n`)
    process.exit(1)
  }

  const debug = process.argv.includes('--debug') || process.env.FLI_DEBUG
  if (debug) {
    console.error(err)
  } else {
    console.error(`\n${chalk.red('✗')} ${err?.message || err}`)
    console.error(chalk.dim('  pass --debug or set FLI_DEBUG=1 to see the full stack trace') + '\n')
  }
  process.exit(1)
}
