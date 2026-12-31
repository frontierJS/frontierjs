import { execSync, spawn } from 'child_process'
import { createHash } from 'crypto'
import { pathToFileURL } from 'url'
import { compileCliWithMap, extractFrontmatter } from './compiler.js'
import { registerShim } from './stack.js'
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, rmSync, rmdirSync } from 'fs'
import { resolve, dirname, basename, join } from 'path'
import { logger, findWorkspaceRoot, fliTmpRoot, sweepStaleTmp } from './utils.js'
import { getModule } from './registry.js'
import { printPlanFromFile, renderProse } from './prose.js'
import { isVerbose } from './verbosity.js'
import { declarationProblem, valueProblem, withModuleFlags, DEFAULT_FLAGS } from './flags.js'
import { effectsProblem, approvalRefusal, APPROVED } from './effects.js'
import { createTty, settleTtys, ttyAside } from './tty.js'
import { chalk as colorChalk } from './color.js'
import { lines, untag } from './text.js'
import { gitOut } from './git.js'
import { commandContext } from './shell.js'
import { binCommand, SNAPSHOT_BINS } from './snapshots.js'
import { shQuote } from './machine.js'
import { missingRequires, acquireMissing } from './requires.js'
import { releasableMembers } from './workspace-members.js'

const env = process.env

// ─── Temp file registry — guaranteed cleanup on exit ─────────────────────────
// Compiled command bodies are written as .mjs shims so we can `import()` them
// (an ESM loader resolves real files, not in-memory strings). Where they may
// live is `fliTmpRoot()`'s decision, not this file's — under a global install
// fliRoot is not writable.
//
// Session dirs are PID-keyed so concurrent fli processes don't step on each
// other, a single rmSync at exit handles the whole session, and a startup sweep
// reaps dirs from runs that crashed before cleanup.
//
// Lazy-init: we don't create the dir or register handlers until first temp
// file is needed, so importing this module before `global.fliRoot` is set
// (e.g. tests that import directly) doesn't crash.
let _sessionDir = null
let _cleanupRegistered = false

const _ensureSession = () => {
  if (_sessionDir) return _sessionDir
  if (!global.fliRoot) {
    throw new Error('runtime: global.fliRoot is not set — bin/fli.js must initialize globals before commands run')
  }
  const tmpRoot = fliTmpRoot(global.fliRoot)
  _sessionDir = join(tmpRoot, String(process.pid))
  mkdirSync(_sessionDir, { recursive: true })
  sweepStaleTmp(tmpRoot)

  if (!_cleanupRegistered) {
    process.on('exit', _cleanupTmp)
    process.on('SIGINT',  () => { if (ttyAside()) _asideInterrupt = Date.now(); else _signal(130) })
    process.on('SIGTERM', () => _signal(143))
    _cleanupRegistered = true
  }
  return _sessionDir
}

// A command's `tty.onExit` gets its capped turn before the exit. Only a second
// SIGNAL skips it — that is the person saying the first one meant it. A child
// that died of the same Ctrl-C reaches `_stop` too, and is not a second one.
let _stopping = null
let _signals  = 0
const _stop = (code) => (_stopping ??= (async () => {
  await settleTtys()
  _cleanupTmp()
  process.exit(code)
})())
const _signal = (code) => {
  if (++_signals > 1) { _cleanupTmp(); process.exit(code) }
  _stop(code)
}

// The terminal sends one Ctrl-C to the child and to this process, and the
// child's exit can be heard first. Ending the aside then left this process's
// own copy to arrive outside it and stop the command (`FJS-3273`). Capped,
// because a signal sent to the child alone has no second copy.
let _asideInterrupt = 0
const _ownInterrupt = (since, done) => {
  if (_asideInterrupt >= since) return done()
  const settle = () => { clearTimeout(timer); process.off('SIGINT', settle); done() }
  const timer  = setTimeout(settle, 250)
  process.on('SIGINT', settle)
}

const _cleanupTmp = () => {
  for (const dir of _appSessions.values()) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
    try { rmdirSync(dirname(dir)) } catch {}   // only when no other session shares it
  }
  if (!_sessionDir) return
  try { rmSync(_sessionDir, { recursive: true, force: true }) } catch {}
}

// A shim resolves a bare or `#` specifier from where it sits. Under fliRoot
// that is the cli package, which has no `#shared/*` entry, so an app's own
// command could not import the code its `imports` map names (FJS-4165). A
// command outside fliRoot is therefore written beside the nearest package.json
// that declares `imports`; every other command stays under `fliTmpRoot()`.
const _appSessions = new Map()

function _importsOwner(file) {
  const root = global.fliRoot
  if (!file || (root && (file === root || file.startsWith(root + '/')))) return null
  for (let dir = dirname(resolve(file)); ; dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pkg.imports) return dir
    } catch {}
    if (dirname(dir) === dir) return null
  }
}

function _appSession(owner) {
  if (_appSessions.has(owner)) return _appSessions.get(owner)
  const tmpRoot = join(owner, '.fli-tmp')
  const dir     = join(tmpRoot, String(process.pid))
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return null   // read-only app: the shim goes under fliTmpRoot as before
  }
  sweepStaleTmp(tmpRoot)
  _ensureSession()   // registers the exit and signal handlers
  _appSessions.set(owner, dir)
  return dir
}

const _tmpFile = (sourceFile) => {
  const owner = _importsOwner(sourceFile)
  const dir   = (owner && _appSession(owner)) || _ensureSession()
  return join(dir, `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}.mjs`)
}

// ─── Module cache ─────────────────────────────────────────────────────────────
// Skips recompiling and temp file writes for commands invoked more than once
// per session (workspace loops, step files, etc). Each entry holds
// { run, metadata } from the compiled module.
//
// Keyed by what is COMPILED — the file's text and its namespace module's — not
// by mtime: Linux stamps mtime from a clock that ticks every few ms, so two
// writes inside one tick shared a key and the second ran the first's body.
//
// Bounded LRU: long-running GUI sessions can accumulate entries when files
// are edited (each edit gets its own key, prior entries linger). We evict
// the oldest entry when count exceeds MAX. Map preserves insertion order;
// re-insertion on hit moves an entry to "most recent".
const _moduleCache = new Map()
const MODULE_CACHE_MAX = 256

const _cacheKey = (file, template, script) =>
  `${file}:${createHash('sha1').update(template).update('\0').update(script).digest('hex')}`

function _cacheGet(key) {
  if (!_moduleCache.has(key)) return undefined
  const v = _moduleCache.get(key)
  // Touch — move to the end of the iteration order
  _moduleCache.delete(key)
  _moduleCache.set(key, v)
  return v
}

function _cacheSet(key, value) {
  if (_moduleCache.size >= MODULE_CACHE_MAX && !_moduleCache.has(key)) {
    // Evict oldest
    const oldest = _moduleCache.keys().next().value
    _moduleCache.delete(oldest)
  }
  _moduleCache.set(key, value)
}

const dirs = {
  web:       env.WEB_DIR       || 'web',
  api:       env.API_DIR       || 'api',
  // A surface of its own at the app root, never a folder inside web/: its
  // config, its host pages and its release are a different set of answers, and
  // an app may have this one and no web/ at all. See core/widget-surface.js.
  widgets:   env.WIDGETS_DIR   || 'widgets',
  // The public, prerendered site — `target: 'static'`, one HTML file per route,
  // served from an origin with no application server behind it. A peer of
  // `web/` and never a routesDir inside it: a page built at one moment and read
  // at another is a different set of answers about config, tests and release.
  // See core/site-surface.js.
  site:      env.SITE_DIR      || 'site',
  mobile:    env.MOBILE_DIR    || 'mobile',
  extension: env.EXTENSION_DIR || 'extension',
  desktop:   env.DESKTOP_DIR   || 'desktop',
  tests:     env.TESTS_DIR     || 'tests',
  db:        env.DB_DIR        || 'db',
  wiki:      env.WIKI_DIR      || 'wiki',
  cli:       env.CLI_DIR       || 'cli',
}

// ─── Command() ────────────────────────────────────────────────────────────────
// emit: optional async (event) => void for web/SSE runs
//   event shapes: { type: 'log', level, text } | { type: 'output', text }
export async function Command({ file, arg, flag, emit }) {
  let run, metadata, mod = null
  if (file.endsWith('.md')) {
    const template = readFileSync(file, 'utf8')
    // Load namespace module if one exists
    const ns = (extractedMeta => extractedMeta?.title?.split(':')?.[0])(extractFrontmatter(template, file))
    mod      = ns ? getModule(ns) : null

    const cacheKey = _cacheKey(file, template, mod?.script || '')
    const cached   = _cacheGet(cacheKey)
    if (cached) ({ run, metadata } = cached)

    if (!run) {
      const { code: source, sourceLineOffset } = compileCliWithMap(template, mod?.script || '', file)
      const tmpFile = _tmpFile(file)
      // The only place holding the shim path and the .md path at once, which is
      // what lets a frame from this command name the line its author wrote.
      registerShim(tmpFile, file, sourceLineOffset)
      try {
        writeFileSync(tmpFile, source)
        ;({ run, metadata } = await import(pathToFileURL(tmpFile)))
      } catch (err) {
        // Re-throw with the actual command file path so users see what's broken,
        // not the disposable temp shim path.
        const wrapped = new Error(`${file}:\n  ${err.message}`)
        wrapped.cause = err
        wrapped.signal = err.signal
        throw wrapped
      }
      // No per-file unlink — the session dir is wiped on process exit.
      // (Per-file sync unlink would also work, but the dir-sweep is simpler
      // and lets us survive a crash without needing every code path to clean up.)
      _cacheSet(cacheKey, { run, metadata })
    }
  } else {
    ;({ run, metadata } = await import(pathToFileURL(file)))
  }

  if (!metadata) {
    const msg = `Command at [ ${file} ] is missing frontmatter metadata`
    if (emit) await emit({ type: 'log', level: 'error', text: msg })
    else logger(msg, 'error')
    throw new Error('Command not configured')
  }

  // ── Module: merge defaults then check requires ───────────────────────────────
  if (mod) metadata.flags = withModuleFlags(metadata.flags, mod)

  // A key the namespace or this one command cannot run without — a command's
  // own `requires:` is for a namespace whose siblings do not all need it. At a
  // terminal it is acquired — the page offered, the token pasted and stored —
  // and the run goes on; anywhere else (`fli gui`, a pipe) it is the refusal,
  // with the setup docs, because a namespace with an index command never
  // reaches printNamespace.
  {
    const missing = missingRequires({ requires: [...(mod?.meta?.requires ?? []), ...(metadata.requires ?? [])] })
    if (missing.length) {
      const ns  = mod?.meta?.namespace || metadata.title?.split(':')?.[0]
      const say = emit ? (t, level = 'error') => emit({ type: 'log', level, text: t }) : (t, level = 'error') => logger(t, level)
      const left = await acquireMissing(ns, missing, {
        interactive: !emit && !!process.stdin.isTTY,
        write:       flag?.dry !== true,
        say,
      })
      if (left.length) {
        const verbose = isVerbose()
        if (!verbose) await say(`  Or run:    fli ${ns} --verbose  for setup instructions`)
        else if (mod?.prose) emit ? await emit({ type: 'output', text: mod.prose }) : renderProse(mod.prose, {})
        throw new Error('Missing required environment variables')
      }
    }
  }

  const config = getConfig(metadata, arg, flag)

  // ── A person approves a `confirm: human` run ──────────────────────────────
  // `fli gui` runs in this process, so its stdin is the terminal `fli gui` was
  // started from; a run with `emit` has no person at that terminal.
  const refusal = approvalRefusal(metadata, {
    approved:    config.flag.approved === true,
    interactive: !emit && !!process.stdin.isTTY,
  })
  if (refusal) {
    if (emit) await emit({ type: 'log', level: 'error', text: refusal })
    else logger(refusal, 'error')
    throw new Error('command cancelled')
  }

  // ── Validate required args ────────────────────────────────────────────────
  const missing = config.args.find((a) => a.required && !a.value)
  if (missing) {
    const msg = `arg [ ${missing.name} ] is required!`
    if (emit) await emit({ type: 'log', level: 'error', text: msg })
    else logger(msg, 'error')
    throw new Error('command cancelled')
  }

  // ── Validate required flags ───────────────────────────────────────────────
  // A flag with required: true must have a value — either from the user or a
  // defaultValue. A flag with both required and a default is always satisfied
  // because defaultValue fills it in before this check runs.
  const missingFlagEntry = Object.entries(config.flags || {})
    .find(([key, def]) => def.required && (config.flag[key] === undefined || config.flag[key] === null || config.flag[key] === ''))

  if (missingFlagEntry) {
    const msg = `flag [ --${missingFlagEntry[0]} ] is required!`
    if (emit) await emit({ type: 'log', level: 'error', text: msg })
    else logger(msg, 'error')
    throw new Error('command cancelled')
  }

  config.run   = run.bind(config)
  config.paths = buildPaths()

  // ─── context.fli — how a command invokes fli ───────────────────────────────
  //
  // The RUNNING cli, quoted and ready to prefix a shell command. Never a bare
  // `fli`: that is a GLOBAL install, present for anyone who has run `bun add -g`
  // and on no CI runner, in no container, and for nobody who arrived through
  // `npm create frontier` — there it is `/bin/sh: 1: fli: not found`, and a
  // command that composes others silently does half its job. It is also how a
  // command in this tree gets tested against a DIFFERENT build of itself, which
  // is the shape that hid FJS-343 for as long as it stood.
  //
  //   context.exec({ command: `cd ${root} && ${context.fli} keygen aes --env` })
  config.fli = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(global.fliRoot, 'bin', 'fli.js'))}`

  // ─── context.bin — how a command invokes litestone, sierra or junction ─────
  //
  // The APP's copy, resolved the way its own imports resolve it, quoted and
  // ready to prefix a shell command. Never `bunx`: on a machine with no install
  // that fetches whatever the registry holds under the bare name, which is not
  // ours (FJS-1586). Unresolved is a refusal, not a fallback.
  //
  //   context.exec({ command: `${context.bin('litestone')} migrate apply`, cwd: root })
  config.bin = (name, from = config.paths.root) => {
    const command = binCommand(name, from)
    if (!command) throw new Error(`${SNAPSHOT_BINS.get(name)} is not installed where ${from} can reach it — run bun install`)
    return command
  }

  // ─── context.forwarded — what was typed after the command name ─────────────
  //
  // The raw argv tail, for a command that hands its arguments to another one:
  // `flag` is fli's reading of the argv, defaults filled in, so forwarding it
  // would send `--test` and friends to a target that never asked for them. A
  // web run has no argv of its own — `process.argv` there is the server's.
  //
  //   context.exec({ command: `${context.fli} dev:desktop`, args: context.forwarded })
  config.forwarded = emit ? [] : forwardedArgs(process.argv)
  config.env   = process.env
  config.env.browser ??= env.BROWSER || 'firefox'

  // log — chalk output for CLI, structured events for web
  config.log = emit
    ? {
        error:   (text) => emit({ type: 'log', level: 'error',   text }),
        warn:    (text) => emit({ type: 'log', level: 'warn',    text }),
        info:    (text) => emit({ type: 'log', level: 'info',    text }),
        success: (text) => emit({ type: 'log', level: 'success', text }),
        done:    (text) => emit({ type: 'log', level: 'done',    text }),
        dry:     (text) => emit({ type: 'log', level: 'dry',     text }),
        detail:  (text) => emit({ type: 'log', level: 'detail',  text }),
      }
    : terminalLog

  // tty: keys, a footer, the screen lent to an editor — core/tty.js. Closed by
  // the functions Command() returns, whichever way the body ends.
  config.tty = createTty({ yes: config.flag.yes === true, emit })

  // echo: a command's output line. The web runner's is an SSE event, the
  // terminal's is console.log — which the tty footer and bin/fli.js's pipe
  // fix both patch, so going through it is what keeps a line above a footer.
  // On the context rather than a global, which is what makes two concurrent
  // web runs safe.
  //
  // Also a template tag, echo`  ● ${name}`, which prints what the template
  // would have built — see untag.
  config.echo = emit
    ? (...args) => {
        const text = untag(args).map(a => typeof a === 'string' ? a : String(a)).join(' ') + '\n'
        emit({ type: 'output', text })
      }
    : (...args) => console.log(...untag(args))
  // A method rather than a name on `$`: thirteen bodies declare their own
  // `const lines`, which a destructured `lines` would make a redeclaration.
  config.echo.lines = (rows, opts) => config.echo(lines(rows, opts))
  config.chalk = colorChalk
  // The web runner's event sink, or null on a terminal — what `$`…`` reads to
  // know its output has nowhere to inherit.
  config.emit = emit ?? null

  // ─── context.exec — synchronous shell execution ────────────────────────────
  // Use for short-lived commands where output is not needed live (git, rsync,
  // quick docker commands). Respects --dry automatically.
  //
  // SIGINT/SIGTERM (e.g. user hits Ctrl+C while a long-running child is going)
  // is not an error — it's the user telling us to stop. We swallow the throw
  // and exit cleanly with the matching exit code (130 for SIGINT, 143 for
  // SIGTERM) instead of bubbling a stack trace.
  // `describe` is what --dry prints when the command itself is not the
  // interesting part. A deploy step runs `ssh host sh -s` and pipes the real
  // script to it, so printing the command shows every step as the same line.
  // `args` is appended to `command` one shell word each, so a value carrying a
  // space or a quote arrives as typed rather than as shell syntax.
  config.exec = ({ command, args, dry, describe, allowFailure, ...opts }) => {
    if (args !== undefined && !Array.isArray(args)) {
      throw new Error(`context.exec takes args as an array of words, got ${typeof args}`)
    }
    if (args?.length) command = `${command} ${args.map(shQuote).join(' ')}`
    if (dry ?? config.flag.dry) return config.log.dry(describe ?? command)
    refuseUnknownExecOptions(opts)
    try {
      return execSync(command, { stdio: 'inherit', ...opts })
    } catch (err) {
      // A non-zero exit that the caller is asking about rather than being
      // stopped by — a probe. The thrown error IS the answer: `status` is the
      // exit code and `stdout`/`stderr` are what the child wrote, so a caller
      // reads the same two places on both paths. A signal still stops
      // everything, because Ctrl+C is not a probe result.
      if (allowFailure && err.signal !== 'SIGINT' && err.signal !== 'SIGTERM') return err
      if (err.signal === 'SIGINT' || err.signal === 'SIGTERM') {
        const code = err.signal === 'SIGINT' ? 130 : 143
        const note = err.signal === 'SIGINT' ? 'aborted (Ctrl+C)' : 'terminated'
        if (emit) emit({ type: 'log', level: 'warn', text: note })
        else logger(note, 'warn')
        // exec is synchronous, so the SIGINT handler has not run and exiting
        // here would skip tty.onExit. The function Command() returns catches
        // this once the body has unwound and goes through _stop.
        throw Object.assign(new Error(note), { interrupt: code, quiet: true })
      }
      throw err
    }
  }

  config.execute = (actions) => actions.forEach((action) => config.exec(action))

  // ─── context.stream — async streaming shell execution ─────────────────────
  // Use for long-running commands where live output matters: docker build,
  // deploy:logs --follow, bun dev, etc. Respects --dry automatically.
  //
  // CLI mode:  stdout/stderr inherit directly — output appears as it arrives.
  // Web/SSE:   stdout/stderr piped and emitted line-by-line as SSE events.
  //
  // Usage:  await context.stream({ command: `ssh ${host} "docker logs -f ${c}"` })
  // Returns a Promise that resolves on exit code 0, rejects on non-zero.
  config.stream = ({ command, dry, ...opts } = {}) => {
    if (dry ?? config.flag.dry) return Promise.resolve(config.log.dry(command))

    return new Promise((resolve, reject) => {
      // CLI: inherit gives live output with no buffering.
      // SSE: pipe stdout/stderr so we can emit each chunk as it arrives.
      const stdio = emit
        ? ['inherit', 'pipe', 'pipe']
        : 'inherit'

      const started = Date.now()
      const child = spawn(command, { shell: true, stdio, ...opts })

      if (emit) {
        child.stdout?.on('data', chunk => emit({ type: 'output', text: chunk.toString() }))
        child.stderr?.on('data', chunk => emit({ type: 'output', text: chunk.toString() }))
      }

      child.on('close', (code, signal) => {
        // Signal-based exit (Ctrl+C, kill) is not an error — user asked to stop.
        // Inside tty.aside the Ctrl-C was the child's to take, so the command
        // hears about it as a failure and carries on.
        if (signal === 'SIGINT' && ttyAside()) return _ownInterrupt(started, () => reject(new Error(`interrupted: ${command}`)))
        if (signal === 'SIGINT' || signal === 'SIGTERM') {
          const note = signal === 'SIGINT' ? 'aborted (Ctrl+C)' : 'terminated'
          if (emit) emit({ type: 'log', level: 'warn', text: note })
          else logger(note, 'warn')
          // Through _stop, so a tty.onExit gets its turn. The terminal sent
          // the same signal to this process, and exiting here would cut it off.
          _stop(signal === 'SIGINT' ? 130 : 143)
          return
        }
        if (code !== 0) reject(new Error(`Command failed (exit ${code}): ${command}`))
        else resolve()
      })
      child.on('error', reject)
    })
  }

  // ─── context.git — git utility helpers ────────────────────────────────────
  // Available in every command as `context.git.*`
  // All methods accept an optional `dir` — defaults to projectRoot
  config.git = buildGitUtils(config.paths.root)

  // ─── context.wsRoot — lazy workspace root resolver ────────────────────────
  // Order: the workspace cwd is standing in, then $WORKSPACE_DIR, then a prompt
  // on a TTY only — readline over a stdin at EOF (every agent shell's
  // /dev/null) never answers and spins a core (FJS-4002), and a Ctrl-D at the
  // prompt is that same EOF, so 'close' resolves too.
  //
  // Detection comes first because where you are standing is a fact about this
  // run, while WORKSPACE_DIR is a machine-wide default — a stale one in a
  // global .env used to point every ws:* command at another monorepo from
  // inside this one, silently. The env var stays as the escape hatch for
  // running a workspace command from outside any workspace.
  //
  // Usage in any command: const wsRoot = await context.wsRoot()
  config.wsRoot = (() => {
    let cached = null
    return async () => {
      if (cached) return cached
      let root = findWorkspaceRoot(process.cwd()) || process.env.WORKSPACE_DIR || null
      if (!root && !process.stdin.isTTY) {
        process.stderr.write(`no workspace above ${process.cwd()} — cd into one, or set WORKSPACE_DIR=<path> in the environment or .env\n`)
        return null
      }
      if (!root) {
        const { createInterface } = await import('readline')
        const answer = await new Promise(resolve => {
          const rl = createInterface({ input: process.stdin, output: process.stdout })
          rl.on('close', () => resolve(''))
          rl.question('Workspace root path (or set WORKSPACE_DIR in .env): ', ans => {
            resolve(ans)
            rl.close()
          })
        })
        root = answer.trim().replace(/^~/, process.env.HOME || '')
      }
      if (root) cached = root
      return root || null
    }
  })()

  // ─── context.wsPackages — the workspace member list ───────────────────────
  // Resolves wsRoot itself, so a command is one await:
  //   const { wsRoot, packages } = await context.wsPackages()
  //
  // Each entry is { dir, folder, path, pkg } -- `path` is the wsRoot-relative
  // one, which is what git needs to answer a question about a single package
  // inside a single-repo monorepo. Membership is `workspace-members.js`'s, so a
  // package two levels down (`packages/conduits/conduit-x`) is here with its
  // real `path`; the apps and examples the root `workspaces` list also names
  // are not releasable members and stay out, and neither are the held-out
  // connectors (`releasableMembers`).
  config.wsPackages = async () => {
    const wsRoot = await config.wsRoot()
    if (!wsRoot) return { wsRoot: null, packages: [] }
    const packages = releasableMembers(wsRoot).map(m => ({ dir: m.dir, folder: m.folder, path: m.path, pkg: m.manifest }))
    return { wsRoot, packages }
  }

  // ─── context.wsRepo — one git repo, or many? ──────────────────────────────
  // Returns the shared repo root when every member lives in the SAME git repo
  // (the single-repo monorepo), null when they each have their own.
  //
  // The whole of release differs between the two. In one repo a per-package
  // `npm version` writes a commit and a `vX.Y.Z` tag into the shared history,
  // so sixteen members produce sixteen commits and collide on the first two
  // that share a version — and sixteen `git push`es of the same branch.
  config.wsRepo = (packages) => {
    const roots = new Set(packages.map(p => config.git.repoRoot(p.dir)).filter(Boolean))
    return roots.size === 1 ? [...roots][0] : null
  }

  // ─── context.vars + context.printPlan — prose interpolation ────────────────
  // Commands populate context.vars with runtime values, then call
  // context.printPlan() on --dry to render the prose section interpolated.
  config.vars       = {}
  config.filePath   = file

  // Per-run scratch, shared with any steps. Initialized for EVERY command, not
  // only ones that have steps: it used to be set inside the steps runner, and
  // every command in `commands/deploy/` got it only because a bare `_steps/`
  // attached itself to all of them. Narrowing that (FJS-250) left `deploy:doctor`
  // throwing `undefined is not an object` on `context.config.abort = true`.
  // A command reading its own scratch object should not have to be a pipeline.
  config.config     = {}
  config.printPlan  = () => printPlanFromFile(file, {
    ...config.vars,
    ...config.arg,
    ...config.flag,
  })

  // ─── _steps/ discovery ────────────────────────────────────────────────────
  // A command with a `_steps/` folder runs its steps in sequence after its own
  // run() body, which is where it populates context.config from flags. The
  // orchestrator may then set context.config.stepsDir to redirect to a different
  // folder (e.g. '_steps-docker'); discovery is deferred until after it runs so
  // that override takes effect before any step is loaded.
  //
  // **Only the directory's index is the orchestrator.** `_steps/` used to attach
  // to every `.md` beside it, which meant `commands/deploy/`'s legacy CapRover
  // steps ran at the end of `deploy:local`, `deploy:status` and `deploy:logs` —
  // so the command whose whole purpose is a safe local rehearsal finished with
  // `ssh undefined` and printed `✓ Deployed to undefined in NaNs` (FJS-250).
  // Every other steps folder in the tree sits beside nothing but an index, so
  // the narrower rule is what they already relied on.
  //
  // A non-index command that genuinely wants steps says so:
  //   ---
  //   steps: _steps-docker
  //   ---
  const ownSteps = file.endsWith('.md')
    ? extractFrontmatter(readFileSync(file, 'utf8'), file)?.steps
    : null

  const defaultStepsDir = !file.endsWith('.md')
    ? null
    : ownSteps
      ? resolve(dirname(file), ownSteps)
      : basename(file) === 'index.md'
        ? resolve(dirname(file), '_steps')
        : null

  if (ownSteps && !existsSync(defaultStepsDir)) {
    throw new Error(`Steps folder not found: ${ownSteps} (declared by ${basename(file)}, resolved to ${defaultStepsDir})`)
  }

  if (defaultStepsDir && existsSync(defaultStepsDir)) {
    // Return a function that runs the orchestrator then all steps
    const runSteps = async () => {
      await dryBanner(config, emit, 'start')
      try { return await runStepsOnce() } catch (err) {
        if (err?.interrupt) await _stop(err.interrupt)
        throw err
      } finally {
        await config.tty.close()
        await dryBanner(config, emit, 'end')
      }
    }
    const runStepsOnce = async () => {
      // config.config is already there — see the initialization above.
      // Run the orchestrator's own body first (sets up context.config from flags)
      await config.run(config)

      // Re-resolve stepsDir — orchestrator may have set context.config.stepsDir
      // to redirect to a different folder (e.g. '_steps-docker').
      // Falls back to _steps/ if not set.
      const stepsDir = config.config?.stepsDir
        ? resolve(dirname(file), config.config.stepsDir)
        : defaultStepsDir

      if (!existsSync(stepsDir)) {
        const msg = `Steps folder not found: ${config.config.stepsDir} (resolved to ${stepsDir})`
        if (emit) await emit({ type: 'log', level: 'error', text: msg })
        else logger(msg, 'error')
        throw new Error(msg)
      }

      const allStepFiles = readdirSync(stepsDir)
        .filter(f => f.endsWith('.md') && /^\d/.test(f))
        .sort()
        .map(f => resolve(stepsDir, f))

      if (allStepFiles.length === 0) return

      // ── Step ordering validation ────────────────────────────────────────────
      // Warn if two step files would sort by luck — their relative order is
      // lexicographic and could be surprising if names are not careful.
      //
      // The prefix is `\d+[a-z]*`, not `\d+`. A LETTERED step is the deliberate
      // way to insert one between two others without renumbering the rest, and
      // `01b-env-check` sorting after `01-preflight` is the whole point of
      // spelling it that way — matching on digits alone warned about every one
      // of those, which is how a warning teaches everyone to ignore it.
      const prefixCounts = new Map()
      for (const f of allStepFiles) {
        const prefix = basename(f).match(/^(\d+[a-z]*)/)?.[1]
        if (prefix) prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1)
      }
      for (const [prefix, count] of prefixCounts) {
        if (count > 1) {
          config.log.warn(`  Warning: ${count} step files share numeric prefix "${prefix}" — ordering is lexicographic, verify it is correct`)
        }
      }

      // --step N selects a single step (1-based)
      const stepFilter = config.flag.step
      const stepFiles  = stepFilter
        ? allStepFiles.filter((_, i) => i + 1 === stepFilter)
        : allStepFiles

      if (stepFilter && stepFiles.length === 0) {
        const msg = `Step ${stepFilter} not found — this command has ${allStepFiles.length} step(s)`
        if (emit) await emit({ type: 'log', level: 'error', text: msg })
        else logger(msg, 'error')
        throw new Error(msg)
      }

      // ── Step execution ──────────────────────────────────────────────────────
      // Steps with parallel: true in their frontmatter run concurrently with
      // adjacent parallel steps. A non-parallel step is a serial checkpoint —
      // all previous parallel steps must complete before it starts.
      //
      // Parallel steps share the same context.config object. They should write
      // to distinct keys; concurrent writes to the same key are a race condition.

      // Helper: compile and run a single step file, returns a Promise.
      // stepTemplate is passed in — the caller already has it from the group
      // builder, so we avoid reading the file twice.
      const runOneStep = async (stepFile, stepTemplate) => {
        const stepNum    = allStepFiles.indexOf(stepFile) + 1
        const totalSteps = allStepFiles.length
        const stepName   = basename(stepFile, '.md')

        const stepMeta = extractFrontmatter(stepTemplate, stepFile)

        // Honor an early stop signaled by the orchestrator or a previous step.
        // This is the only guard: a step body does not open with its own
        // `if ($.config.abort) return`, and checking before the header keeps a
        // stuck "[1/N] step-name" line from printing below an error message.
        // Cleanup steps that intentionally run on abort can opt in via
        // `runOnAbort: true` in their frontmatter (e.g. deploy's 09-cleanup).
        //
        // Both flags stop the pipeline and they differ in the OUTCOME, which is
        // the whole of `FJS-589`: `abort` is a REFUSAL and fails the command,
        // `stop` is a deliberate early exit that succeeded.
        //
        // `runOnAbort` means what it says — run on a REFUSAL. A cleanup step
        // exists to undo a half-done run, and a deliberate stop did not start
        // one: `fli deploy --plan` printed a plan and then reached 09-cleanup,
        // which opens a connection to the target to release a lock nothing took.
        if (config.config?.stop) return
        if (config.config?.abort && !stepMeta.runOnAbort) {
          return
        }

        // Evaluate skip predicate if defined
        if (stepMeta.skip) {
          try {
            const shouldSkip = new Function('flag', '$', `return ${stepMeta.skip}`)(config.flag, config)
            if (shouldSkip) {
              config.log.info(`  [${stepNum}/${totalSteps}] ${stepName} — skipped`)
              await config.config?.journal?.afterStep?.(stepName, stepNum, { status: 'skipped' })
              return
            }
          } catch (err) {
            // skip predicate threw — warn loudly so users notice typos.
            // Falling through to run the step is the safer default; a typo
            // shouldn't silently disable a step.
            config.log.warn(`  [${stepNum}/${totalSteps}] ${stepName} — skip predicate error: ${err.message} (running step anyway)`)
          }
        }

        // ── The journal, where a command installed one ────────────────────────
        // Generic on purpose: the runner knows a step ran and how it ended, and
        // nothing about deploys. `fli deploy` puts a recorder on config.journal
        // (`_module.md`), which is what makes the existing `_steps-docker` list
        // into journal rows without eleven step files each learning to write one.
        //
        // A `beforeStep` answering `run: false` is a step a previous attempt
        // already finished — the replay-into-a-no-op that the whole
        // occurrence-key scheme exists for.
        const claim = await config.config?.journal?.beforeStep?.(stepName, stepNum)
        if (claim && claim.run === false) {
          config.log.info(`  [${stepNum}/${totalSteps}] ${stepName} — ${claim.note ?? 'already done'}`)
          return
        }
        if (claim?.note) config.log.info(`  ${claim.note}`)

        config.log.info(`  [${stepNum}/${totalSteps}] ${stepName}`)
        if (emit) await emit({ type: 'step:start', id: stepName, index: stepNum, total: totalSteps })
        const stepStartMs = Date.now()

        try {
          // Load and run the step — check cache first, same as Command()
          let stepRun
          const stepCacheKey = _cacheKey(stepFile, stepTemplate, mod?.script || '')
          const cached       = _cacheGet(stepCacheKey)
          if (cached) ({ run: stepRun } = cached)

          if (!stepRun) {
            // Steps get the namespace module too. They used to be compiled with
            // an empty one, so a `_module.md` helper was reachable from the
            // orchestrator and `litestreamStatus is not defined` from the step
            // beside it — which pushed shared logic into whichever step needed
            // it first and left the next one to copy. A step is the deepest part
            // of a namespace, not a stranger to it.
            const { code: stepSource, sourceLineOffset: stepOffset } =
              compileCliWithMap(stepTemplate, mod?.script || '', stepFile)
            const tmpStep = _tmpFile(stepFile)
            registerShim(tmpStep, stepFile, stepOffset)
            try {
              writeFileSync(tmpStep, stepSource)
              ;({ run: stepRun } = await import(pathToFileURL(tmpStep)))
            } catch (err) {
              const wrapped = new Error(`${stepFile}:\n  ${err.message}`)
              wrapped.cause = err
              wrapped.signal = err.signal
              throw wrapped
            }
            _cacheSet(stepCacheKey, { run: stepRun, metadata: stepMeta })
          }

          // Build step context — inherits parent flags + shared config.
          //
          // `filePath` and `printPlan` are REBOUND to the step. Spread from the
          // orchestrator they name `index.md`, so a step asking to render its
          // own prose silently rendered the orchestrator's and reported success
          // — the wrong answer rather than a missing feature, and the reason a
          // step's prose could not be its narration (`FJS-725`).
          // Its own `$`: the shell tag has to be a function, and a spread
          // copies fields, not callability.
          const stepContext = commandContext({
            ...config,
            config:   config.config,  // shared mutable state
            arg:      {},
            flag:     config.flag,
            filePath: stepFile,
            printPlan: () => printPlanFromFile(stepFile, {
              ...config.vars,
              ...config.arg,
              ...config.flag,
            }),
          })
          stepContext.run  = stepRun.bind(stepContext)
          stepContext.echo = config.echo

          // Announced BEFORE the step, which is the only useful moment: the one
          // reader is the deploy lock, whose whole job is to say what a run is
          // inside right now. `journal.afterStep` below is the other half and
          // cannot serve it — the journal opens after the build, which is the
          // longest step there is.
          await config.config?.beforeStep?.(stepName, stepNum)

          await stepContext.run(stepContext)

          // Read by a closing step that reports where the time went; the journal
          // has the same figure only where a command installed one, and only
          // from the step that opened it.
          const durationMs = Date.now() - stepStartMs
          if (config.config) (config.config.stepTimes ??= []).push({ step: stepName, ms: durationMs })

          await config.config?.journal?.afterStep?.(stepName, stepNum, {
            status: 'succeeded', durationMs,
          })
          if (emit) await emit({ type: 'step:done', id: stepName, status: 'success', elapsed_ms: Date.now() - stepStartMs })
        } catch (err) {
          // An OPTIONAL step that failed is recorded as failed and the run goes
          // on: a journal saying `succeeded` because the pipeline forgave it is
          // a journal that cannot be read afterwards.
          await config.config?.journal?.afterStep?.(stepName, stepNum, {
            status: 'failed', durationMs: Date.now() - stepStartMs, output: err.message,
          })

          if (stepMeta.optional) {
            config.log.warn(`  [${stepNum}/${totalSteps}] ${stepName} — failed (optional, continuing)`)
            config.log.warn(`  ${err.message}`)
            if (emit) await emit({ type: 'step:done', id: stepName, status: 'warn', elapsed_ms: Date.now() - stepStartMs, error: err.message })
          } else {
            if (emit) await emit({ type: 'step:done', id: stepName, status: 'failed', elapsed_ms: Date.now() - stepStartMs, error: err.message })
            throw err
          }
        }
      }

      // Build execution groups — consecutive parallel steps form a group,
      // serial steps each stand alone. Each group runs atomically.
      // Pre-read templates here so runOneStep doesn't need to read them again.
      const groups = []
      let parallelBatch = []

      for (const stepFile of stepFiles) {
        const template = readFileSync(stepFile, 'utf8')
        const meta = extractFrontmatter(template, stepFile)
        const entry = { file: stepFile, template }
        if (meta.parallel) {
          parallelBatch.push(entry)
        } else {
          if (parallelBatch.length > 0) {
            groups.push({ type: 'parallel', entries: parallelBatch })
            parallelBatch = []
          }
          groups.push({ type: 'serial', entries: [entry] })
        }
      }
      if (parallelBatch.length > 0) {
        groups.push({ type: 'parallel', entries: parallelBatch })
      }

      // Execute groups in order — parallel groups use Promise.all.
      //
      // A step that throws does NOT end the run: it sets the abort flag and the
      // loop keeps going, so every remaining step self-skips except the ones
      // that declared `runOnAbort: true`. The original error is re-thrown after
      // the loop, so the exit code and the message are unchanged.
      //
      // Without this, `runOnAbort` only covered a step that set the flag and
      // returned — and deploy's 06-swap sets the flag and then throws, which
      // skipped 09-cleanup and left `.deploy.lock` on the server. The next
      // deploy then refused, naming a deploy that had finished minutes earlier.
      let stepError = null
      // Which step refused. A refusal prints its own reason, so the failure at
      // the end names the step rather than restating it.
      // The command's OWN body can refuse before any step has run, in which
      // case no step is to blame and naming the first one is a lie.
      let refusedBy = config.config?.abort && !config.config?.stop ? 'the command' : null
      const notice = (name) => {
        if (!refusedBy && config.config?.abort && !config.config?.stop) refusedBy = name
      }

      for (const group of groups) {
        if (group.type === 'serial') {
          const { file, template } = group.entries[0]
          try {
            await runOneStep(file, template)
            notice(basename(file, '.md'))
          } catch (err) {
            if (!stepError) stepError = err
            config.config.abort = true
          }
        } else {
          const names = group.entries.map(e => basename(e.file, '.md')).join(', ')
          config.log.info(`  [parallel] ${names}`)

          // Wrap config.config in a Proxy that tracks how many times each key
          // is written during this parallel group. If a key is written more
          // than once, two steps probably collided — warn so the user notices
          // the race condition. (Tracking which step did the writing requires
          // AsyncLocalStorage which we don't yet plumb through; this is the
          // best-effort signal.)
          const realConfig = config.config
          const writeCount = new Map()
          const proxied = new Proxy(realConfig, {
            set(target, key, value, receiver) {
              writeCount.set(key, (writeCount.get(key) || 0) + 1)
              return Reflect.set(target, key, value, receiver)
            }
          })
          config.config = proxied

          try {
            await Promise.all(group.entries.map(({ file, template }) => runOneStep(file, template)))
            notice(names)
          } catch (err) {
            if (!stepError) stepError = err
            realConfig.abort = true
          } finally {
            config.config = realConfig
            // Report any keys written more than once
            for (const [key, n] of writeCount) {
              if (n > 1) {
                config.log.warn(`  [parallel] race: context.config.${String(key)} written ${n} times — use serial steps for shared state`)
              }
            }
          }
        }
      }

      // Cleanup has now had its turn; fail the command with the original error.
      if (stepError) throw stepError

      // ── A refusal that did not throw ────────────────────────────────────
      //
      // A step refuses by setting `context.config.abort` and returning. That
      // made every later step self-skip and the command then exited **0**, so
      // seven of the deploy pipeline's nine refusal sites reported success —
      // including all six of `deploy:revert`'s, which are the whole safety
      // argument of the Release realm (`FJS-589`).
      //
      // Fail CLOSED: an abort is a refusal unless the step says otherwise, so
      // the next refusal somebody writes is loud without being told to be.
      // `stop` is the other outcome — `--plan` prints a plan and stops, and
      // that IS success — and it is the flag a deliberate early exit sets.
      //
      // `quiet` because the step already printed the reason and the ways out.
      // A generic message under it, and an invitation to re-run with --debug
      // for a stack that does not exist, would bury what the step said.
      assertNotRefused(config, refusedBy)
    }

    runSteps._stepRunner = true
    return runSteps
  }

  // A command with no steps refuses the same way one with steps does — half
  // the deploy commands are this shape (`deploy:logs`, `:status`, `:run`,
  // `:unlock`), and every one of their refusals exited 0 (`FJS-589`).
  return async () => {
    await dryBanner(config, emit, 'start')
    try {
      const out = await config.run(config)
      assertNotRefused(config, null)
      return out
    } catch (err) {
      if (err?.interrupt) await _stop(err.interrupt)
      throw err
    } finally {
      await config.tty.close()
      await dryBanner(config, emit, 'end')
    }
  }
}

// ─── A refusal that did not throw ─────────────────────────────────────────────
//
// A command or a step refuses by setting `context.config.abort` and returning.
// That made every later step self-skip and the command then exited **0**, so
// seven of the deploy pipeline's nine refusal sites reported success —
// including all six of `deploy:revert`'s, which are the whole safety argument
// of the Release realm (`FJS-589`).
//
// Fail CLOSED: an abort is a refusal unless the author says otherwise, so the
// next refusal somebody writes is loud without being told to be. `stop` is the
// other outcome — `--plan` prints a plan and stops, and that IS success — and
// it is what a deliberate early exit sets instead.
//
// `quiet` because the refusal has already printed its reason and the ways out.
// A generic message under it, and an invitation to re-run with `--debug` for a
// stack that does not exist, would bury what was actually said.
function assertNotRefused(config, refusedBy) {
  if (!config.config?.abort || config.config?.stop) return
  const err = new Error(
    refusedBy ? `${refusedBy} refused — nothing after it ran` : 'refused')
  err.quiet   = true
  err.refusal = true
  throw err
}

// `--dry` is every command's flag, and a long report or a question asked part
// way through reads the same under it as in a real run. The mark says which,
// at both ends. It claims no more than that: a dry run touching nothing is the
// command's promise (`core/effects.js`). On stderr, so `--as json` still parses.
// A command that hands off to another (`deploy` spawns `basecamp:deploy`)
// passes it the environment, and the env mark keeps the mark to the outermost
// run. A terminal's only: `fli gui` runs unrelated commands in one process, so
// a mark in its environment would hide one run's behind another's.
const DRY_MARK = {
  start: 'shows what this run would do',
  end:   'the above is what a run would do',
}
const DRY_MARKED = 'FLI_DRY_MARKED'
function dryBanner(config, emit, at) {
  if (config.flag.dry !== true || emit) return
  if (at === 'start') {
    if (process.env[DRY_MARKED]) return
    process.env[DRY_MARKED] = '1'
    config.dryMarked = true
  } else {
    if (!config.dryMarked) return
    delete process.env[DRY_MARKED]
  }
  // Not console.error: Bun paints its whole line red.
  process.stderr.write(colorChalk`{bold.cyan.inverse  DRY RUN } {dim ${DRY_MARK[at]}}` + '\n')
}

// The options `execSync` understands, plus nothing. An unrecognized key used
// to be spread through and silently ignored, and `capture: true` is what that
// cost: four auth commands asked for the child's output, got `null` from a
// default `stdio: 'inherit'`, parsed `''`, and printed *Failed — check
// output above* directly beneath the output they were meant to read
// (`FJS-537`). The data was on screen and the command said it had failed.
//
// Refusing by name rather than forwarding, the way `createClient` refuses an
// unknown option (`FJS-579`) — a typo in an options bag is a statement the
// author just made, and forwarding it makes the mistake indistinguishable
// from the default. A Node release that adds an option adds it here.
export const EXEC_OPTIONS = new Set([
  'cwd', 'input', 'stdio', 'env', 'shell', 'uid', 'gid',
  'timeout', 'killSignal', 'maxBuffer', 'encoding', 'windowsHide',
])

// fli's own flags are answered before the target runs — `--dry` by not running
// it — so they are not the target's to receive. A leading `--` has done its
// job by now: it is how `fli ci -- --help` gets past bootstrap's `--help`.
const OWN_FLAGS = new Set(['--dry', '-d'])

/** The argv after the command name, minus what fli answered itself. */
export function forwardedArgs(argv) {
  const words = argv.slice(2)
  // Global flags may come before the command name: `fli --verbose ci`.
  const at = words.findIndex(w => !w.startsWith('-'))
  const tail = at === -1 ? [] : words.slice(at + 1).filter(w => !OWN_FLAGS.has(w) && !w.startsWith('--dry='))
  return tail[0] === '--' ? tail.slice(1) : tail
}

export function refuseUnknownExecOptions(opts) {
  const unknown = Object.keys(opts).filter(k => !EXEC_OPTIONS.has(k))
  if (unknown.length === 0) return
  const hint = unknown.includes('capture')
    ? ` To read the child's output, ask for a pipe: stdio: ['ignore', 'pipe', 'inherit'].`
    : ''
  throw new Error(
    `context.exec does not take ${unknown.map(k => `\`${k}\``).join(', ')}. ` +
    `It takes command, args, dry, describe and allowFailure, plus what execSync understands ` +
    `(${[...EXEC_OPTIONS].join(', ')}).${hint}`
  )
}


export function getConfig(metadata, rawArg, flag) {
  // Deep-clone metadata so repeated calls (registry lookups, help display)
  // don't see .value properties written by previous runs on the same cached module.
  // Crucially, DEFAULT_FLAGS is also cloned per-entry — without this, setting
  // .value on (e.g.) DEFAULT_FLAGS.step during one call leaks into all
  // subsequent calls across the entire process. That bit us in zz-steps.test
  // where scenario 7 sets --step 99, and scenario 8 inherits the leftover
  // step:99 even though it passed flag:{}.
  //
  // Flag merge order: defaults first, then command-defined flags overlaid
  // PER FIELD (not per object). This means a command can re-declare `dry`
  // to add its own description without losing the inherited `char: 'd'`
  // from DEFAULT_FLAGS. Without per-field merge, `flags.dry: { type: 'boolean' }`
  // in a command file would shadow the default's char and break short-flag
  // resolution.
  const cmdFlags = metadata.flags || {}
  const mergedFlags = {}
  for (const [k, v] of Object.entries(DEFAULT_FLAGS)) mergedFlags[k] = { ...v }
  if (metadata.confirm === 'human' && !('approved' in cmdFlags)) mergedFlags.approved = { ...APPROVED }
  for (const [k, v] of Object.entries(cmdFlags)) {
    mergedFlags[k] = { ...(mergedFlags[k] || {}), ...v }
  }
  const meta = {
    ...metadata,
    args: (metadata.args || []).map(a => ({ ...a })),
    flags: mergedFlags,
  }

  // Clone the flag object so we don't mutate the caller's input — bootstrap
  // and tests both pass in objects that survive the call and could carry
  // surprising mutations otherwise.
  flag = { ...flag }

  const rawArgArray = rawArg
  let arg = rawArgArray.reduce((acc, value, index) => {
    const def = meta.args[index]
    if (!def) return acc
    if (def.variadic) value = rawArgArray.slice(index).join(' ')
    def.value = value
    acc[def.name] = def.value || def.defaultValue
    return acc
  }, {})
  // Apply defaultValues for args not supplied at all
  meta.args.forEach((def) => {
    if (arg[def.name] === undefined && def.defaultValue !== undefined) {
      arg[def.name] = def.defaultValue
    }
  })

  // A declaration is graded before any value is, so a broken one is a message
  // on every run rather than only on the run that happens to pass that flag.
  for (const problem of [
    effectsProblem(metadata),
    ...Object.entries(cmdFlags).map(([n, d]) => declarationProblem(n, d)),
    ...meta.args.map((d) => declarationProblem(d.name, d)),
  ]) {
    if (problem) {
      logger(problem, 'error')
      throw new Error('Cancelling action.')
    }
  }

  for (const def of meta.args) {
    if (def.value === undefined) continue
    const values = def.variadic ? rawArgArray.slice(meta.args.indexOf(def)) : [def.value]
    const problem = values.map(v => valueProblem(def.name, def, v)).find(Boolean)
    if (problem) {
      logger(problem, 'error')
      throw new Error('Cancelling action.')
    }
  }

  Object.entries(flag).forEach(([key, value]) => {
    if (key.length === 1) {
      const found = Object.entries(meta.flags).find(([, { char }]) => char === key)
      if (!found) {
        // A passthrough command does not own its flags — a shortcut re-types
        // the tail of the argv at another command, so "unrecognized" here names
        // a flag that is recognized by the thing actually being run.
        if (meta.mode !== 'passthrough') logger(`[-${key}] unrecognized short flag, ignoring`, 'warn')
        delete flag[key]
        return
      }
      delete flag[key]
      // Only promote short char if the full-name flag isn't already explicitly set
      if (flag[found[0]] === undefined) {
        key = found[0]
        flag[key] = value
      } else {
        return // full-name flag takes precedence
      }
    }

    const flagData = meta.flags[key]

    if (!flagData) {
      if (meta.mode === 'strict') {
        logger(`[${key}] flag not defined [strict mode]`, 'error')
        throw new Error('Cancelling action.')
      }
      if (meta.mode !== 'passthrough') logger(`[${key}] flag not defined — ignoring`, 'warn')
      return
    }

    // A flag given twice arrives as an ARRAY. Seven commands are written to
    // take one (`--filter a --filter b`, and their own examples say so), and
    // the type check refused every one of them: typeof [] is 'object', which is
    // never the declared 'string'. Repeatability is DECLARED — `multiple: true`
    // — rather than inferred from the value, because inferring it would turn
    // `--tag beta --tag latest` into an array that every `tag !== 'latest'`
    // comparison reads as true.
    if (Array.isArray(value) && !flagData.multiple) {
      logger(`[${key}] given more than once, and it is not a repeatable flag`, 'error')
      throw new Error('Cancelling action.')
    }

    // The argv parser decides a value's type from how it LOOKS, before the
    // command's declaration is consulted — so `--tail 200` arrived as the number
    // 200 at a flag declared `type: string` and was refused as "must be type
    // string". That is `deploy:logs`'s own documented example, and it took
    // `deploy:local --port` and `cloudflare:dns` with it. The declaration is
    // what the command asked for, so coerce toward it and then check.
    const toDeclared = (v) => {
      if (flagData.type === 'string' && (typeof v === 'number' || typeof v === 'boolean')) return String(v)
      if (flagData.type === 'number' && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v)
      return v
    }
    value = Array.isArray(value) ? value.map(toDeclared) : toDeclared(value)
    flag[key] = value

    if (flagData.type && [value].flat().some(v => typeof v !== flagData.type)) {
      logger(`[${key}] must be type ${flagData.type}`, 'error')
      throw new Error('Cancelling action.')
    }

    const problem = [value].flat().map(v => valueProblem(key, flagData, v, meta.flags)).find(Boolean)
    if (problem) {
      logger(problem, 'error')
      throw new Error('Cancelling action.')
    }
    flagData.value = value ?? flagData.defaultValue
  })

  Object.entries(meta.flags).forEach(([key, v]) => {
    const setValue = v.value ?? v.defaultValue
    if (setValue !== undefined) flag[key] = setValue
  })

  return commandContext({ ...meta, flag, arg })
}

// ─── Git utilities ────────────────────────────────────────────────────────────
// `$.git`, scoped to the project root; every method takes an optional `dir`.
// A failed question answers '' (or 0, or null for `user`), so a command outside
// a checkout reads as clean rather than throwing.
function buildGitUtils(defaultDir) {
  const run   = (argv, dir) => (gitOut(dir || defaultDir, argv) ?? '').trim()
  const list  = (argv, dir) => run(argv, dir).split('\n').filter(Boolean)

  return {
    // Current branch name — empty string if not in a git repo
    branch: (dir) => run(['branch', '--show-current'], dir),

    // Porcelain status — returns array of changed file lines
    status: (dir) => list(['status', '--porcelain'], dir),

    isDirty: (dir) => run(['status', '--porcelain'], dir).length > 0,

    // Absolute path of the git repo containing `dir` — empty if not in one.
    // Workspace commands compare this across members: one distinct root means
    // a single-repo monorepo, where a per-package commit/tag/push is wrong.
    repoRoot: (dir) => run(['rev-parse', '--show-toplevel'], dir),

    // ── pkgState — release state of ONE package ─────────────────────────────
    // The one definition of "has this package changed since its last release".
    //
    // Asking git per DIRECTORY answers repo-wide in a single-repo monorepo:
    // `git status --porcelain` and `git describe --tags` run from packages/mesa
    // describe the whole repo, so every member reported the same tag and the
    // same dirty flag. Both questions are therefore asked with a pathspec, and
    // the tag is looked up by the `<name>@<version>` scheme ws:version writes
    // rather than by `git describe`, which finds whichever tag is nearest
    // regardless of who it belongs to.
    //
    // `name` is the package name and `dir` its own directory. The pathspec is
    // `.` rather than the package path because a pathspec is resolved against
    // the CWD, not the repo root — `-- packages/mesa` run from inside
    // packages/mesa matches nothing, git exits non-zero, and every package
    // reads as clean. `.` is also right in a multi-repo workspace, where the
    // package dir IS the repo root.
    //
    // No tag yet means never released, so every commit touching the path counts.
    // `paths` narrows the commits to those pathspecs, relative to `dir`.
    // `until` asks the question as of that commit: the newest tag it contains,
    // and the commits up to it. A release in flight packs its tag's commit, and
    // counting to HEAD read commits it never packs as movement (FJS-4310). A
    // sha from another repo of a multi-repo workspace names nothing here, and
    // there the package is packed from its own tree, so HEAD answers.
    pkgState: (name, dir, paths = ['.'], { until = '' } = {}) => {
      const at      = until && run(['rev-parse', '--verify', '-q', `${until}^{commit}`], dir) ? until : ''
      const lastTag = list(['tag', '--list', `${name}@*`, ...(at ? ['--merged', at] : []), '--sort=-v:refname'], dir)[0] || ''
      const tip     = at || 'HEAD'
      const commits = list(['log', lastTag ? `${lastTag}..${tip}` : tip, '--format=%h|%s|%an', '--no-merges', '--', ...paths], dir)
        .map(line => {
          const [hash, subject, author] = line.split('|')
          return { hash, subject, author }
        })
      const files = list(['status', '--porcelain', '--', '.'], dir)
      return {
        lastTag,
        commits,
        files,
        affected: commits.length > 0,
        dirty:    files.length > 0,
      }
    },

    // Remote URL for origin
    remote: (dir) => run(['remote', 'get-url', 'origin'], dir),

    // Who is running this — the journal's actor and a release's createdBy.
    // null, not '', when unset: callers write `user() ?? null`.
    user: (dir) => run(['config', 'user.name'], dir) || null,

    // Commits ahead/behind the upstream tracking branch
    ahead:  (dir) => parseInt(run(['rev-list', '--count', '@{u}..HEAD'], dir), 10) || 0,
    behind: (dir) => parseInt(run(['rev-list', '--count', 'HEAD..@{u}'], dir), 10) || 0,
  }
}

function buildPaths() {
  const r = global.projectRoot
  const d = dirs
  return {
    root:          resolve(r),
    wiki:          resolve(r, d.wiki),
    tests:         resolve(r, d.tests),
    cli:           resolve(r, d.cli),
    api:           resolve(r, d.api),
    db:            resolve(r, d.db),
    web:           resolve(r, d.web),
    webPages:      resolve(r, d.web, 'src/routes'),
    webComponents: resolve(r, d.web, 'src/components'),
    webResources:  resolve(r, d.web, 'src/resources'),
    widgets:       resolve(r, d.widgets),
    widgetEmbeds:  resolve(r, d.widgets, 'src/embeds'),
    widgetTests:   resolve(r, d.widgets, 'test'),
    site:           resolve(r, d.site),
    sitePages:      resolve(r, d.site, 'src/routes'),
    siteIslands:    resolve(r, d.site, 'src/islands'),
    siteComponents: resolve(r, d.site, 'src/components'),
    siteResources:  resolve(r, d.site, 'src/resources'),
    mobile:        resolve(r, d.mobile),
    extension:     resolve(r, d.extension),
    desktop:       resolve(r, d.desktop),
  }
}

const terminalLog = {
  error:   (text) => logger(text, 'error'),
  warn:    (text) => logger(text, 'warn'),
  info:    (text) => logger(text, 'info'),
  success: (text) => logger(text, 'success'),
  done:    (text) => logger(text, 'done'),
  dry:     (text) => logger(text, 'dry'),
  detail:  (text) => logger(text, 'detail'),
}
