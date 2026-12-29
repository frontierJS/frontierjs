#!/usr/bin/env node
// ============================================================
// Scaffold an app from the WORKING TREE, install it, build it.
//
//   node scripts/scaffold-build.mjs            # full-stack + auth
//   node scripts/scaffold-build.mjs --keep     # leave the app on disk to poke at
//   node scripts/scaffold-build.mjs --verbose  # stream every command
//   node scripts/scaffold-build.mjs --build --floor [--update|--adopt]
//                                              # weigh the vanilla app, ratcheted
//
// Run by `scripts/ci.mjs` as the `scaffold` phase, and standalone by a person.
//
// ─── why this exists ─────────────────────────────────────────
//
// FJS-251: the Mesa plugin's node_modules allowance tested `/node_modules/sierra/`
// for a package named `@frontierjs/sierra`, so every app installed from npm died
// at `bun run build` on untransformed `.mesa`. Sierra had 836 passing tests and
// none of them could see it, because an app IN THIS REPO resolves sierra to
// `packages/sierra/` — never a node_modules path — so the branch never ran.
//
// That is the shape this phase is aimed at: **a defect that only exists once the
// framework is packaged.** The suites cannot reach it by construction, and
// `example/`'s drives cannot either.
//
// ─── why tarballs, and not `link:` or npm ────────────────────
//
// The test only works if the app resolves the framework through a REAL directory
// under its own node_modules.
//
//   link:      → a symlink, and Vite follows it to packages/sierra/… — the same
//                path the workspace already produces. Reproduces nothing.
//   npm        → a real copy, but of the PUBLISHED package. It would have caught
//                FJS-251 only after it shipped, which is too late to be CI.
//   pm pack    → a real copy of the WORKING TREE, byte for byte what
//                `npm publish` would upload.
//
// The third also grades every package's `files:` field for free: a source file
// missing from `files` is invisible in the workspace and fatal once installed,
// which is the same class of bug one level down.
//
// ─── who does the packing ────────────────────────────────────
//
// `fli`'s own `core/vendor.js`, the module `fli deploy:vendor` runs over a
// client app. It packs INTO the app — deploy/generated/vendor — rather than into
// a sibling directory, which is what closed FJS-241: a Docker build cannot see a
// `file:` tarball outside its own context, so an app packed the old way was
// installable on this machine and nowhere else. One packer, so the app this
// phase installs and the app `scaffoldAndDeploy` containerizes are made the same
// way — the two used to answer the packaging question separately.
// ============================================================

import { spawnSync }                                  from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync,
         copyFileSync, rmSync, mkdtempSync, readdirSync, cpSync } from 'node:fs'
import { join, dirname, resolve }                      from 'node:path'
import { fileURLToPath }                               from 'node:url'
import { tmpdir }                                      from 'node:os'
import { randomBytes }                                 from 'node:crypto'

import { vendorWorkspacePackages }                     from '../packages/cli/core/vendor.js'
import { pickWorkBase, daemonCanRead, workBaseCandidates } from '../packages/cli/core/docker-context.js'
import { apiContainerName }                            from '../packages/cli/core/ports.js'
import { pointAtLocalServer, makeContainerDir, removeContainerWritten } from '../packages/cli/core/tutor.js'
import { DEFAULT_PAGE, guardProbeScript, queueScript, queueVerdict, queueStateLine, jobsVolumeVerdict } from '../packages/cli/core/pause.js'
import { edgeRoutes, applyEdge, readConfigScript, parseConfigRead, writeConfigScript, parseConfigWrite, INGRESS_SERVER,
         releaseFilesScript, parseReleaseFiles } from '../packages/cli/core/edge.js'
import { ENTRY, cacheFor }                             from '../packages/sierra/src/postbuild/widget-headers.js'
import { reapTempDirs }                                from '../packages/litestone/src/tmp-dirs.js'
import { fenceThisProcess }                            from '../packages/cli/core/bun-fence.js'
import { scaffoldVerificationToken }                   from '../packages/cli/core/probe.js'
import { measureSurface, measureDisk, measureDbGrowth, gatedMetrics, readBaseline, writeBaseline, ratchet, formatBench } from '../packages/cli/core/bench.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// ─── the vanilla floor ───────────────────────────────────────

// A row with a fixed-size body and no randomness: the file size is a function of
// the count alone.
const DB_ROW_COUNTS = [0, 1000, 10000]
const NOTE_ROW      = i => ({ id: i, title: `note ${i}`, body: 'x'.repeat(200) })

// Sync like the rest of this file, and measureBoot is async -- so the measuring
// runs in a child and prints one JSON line. The port is asked of the OS, which
// is what keeps the already-answering refusal from ever having to fire here.
// A boot that fails comes back as { error } and reads as n/a: RSS is reported,
// and a floor with no boot figure must say so instead of printing zeros.
function bootFloor(app) {
  const script = `
    import { measureBoot } from ${JSON.stringify(join(ROOT, 'packages/cli/core/bench.js'))}
    import { runCases, scaffoldCases } from ${JSON.stringify(join(ROOT, 'packages/cli/core/latency.js'))}
    import { createServer } from 'node:net'
    const port = await new Promise(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
    try {
      const b = await measureBoot({ cmd: 'bun run api/index.ts', cwd: ${JSON.stringify(app)}, url: 'http://127.0.0.1:' + port + '/api/health', env: { FRONTIER_PORT_BE: String(port) },
        whileUp: async (url, { output }) => runCases(await scaffoldCases({ base: url.replace(/\\/health$/, ''), output })) })
      console.log('BENCH_BOOT ' + JSON.stringify(b))
    } catch (err) { console.log('BENCH_BOOT ' + JSON.stringify({ error: err.message })) }
  `
  const r = spawnSync('bun', ['-e', script], { encoding: 'utf8', timeout: 120_000 })
  const line = (r.stdout ?? '').split('\n').find(l => l.startsWith('BENCH_BOOT '))
  return line ? JSON.parse(line.slice('BENCH_BOOT '.length)) : { error: `boot measured nothing (exit ${r.status}): ${(r.stderr || '').slice(-300)}` }
}

// Async like the boot above, so it is a child for the same reason.
function devPage(app) {
  const r = spawnSync('node', [join(HERE, 'dev-page.mjs'), app], { encoding: 'utf8', timeout: 150_000 })
  const line = (r.stdout ?? '').split('\n').find(l => l.startsWith('DEV_PAGE '))
  if (line) return JSON.parse(line.slice('DEV_PAGE '.length))
  return { error: `the check answered nothing (exit ${r.status})`, output: (r.stderr || '').slice(-3000) }
}

// ─── the work directory, on the paths a `finally` does not cover ──────
//
// Both phases below scaffold a whole app — ~300MB — and remove it in a
// `finally`. A `finally` does not run on a Ctrl-C, and `bun run ci` is a
// three-minute command people interrupt: 1.6GB of scaffolds and deploy
// contexts had accumulated by the time anyone measured (FJS-361). The signal
// handler covers that; the reap covers the SIGKILL it cannot see, past an age
// floor so a concurrent run is never touched.

const WORK_PREFIXES = ['fjs-scaffold-', 'fjs-deploy-', 'fjs-journal-', 'fjs-pause-', 'fjs-queues-']
const active = new Set()
let trapped = false

function trapSignals() {
  if (trapped) return
  trapped = true
  const sweep = () => { for (const d of active) { try { rmSync(d, { recursive: true, force: true }) } catch {} } active.clear() }
  process.on('exit', sweep)
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]])
    process.on(sig, () => { sweep(); process.exit(code) })
}

// ─── the daemon cannot see our work directory ────────────────────────────────
// A build context that is plainly on disk and that the daemon reports as absent
// is not a deploy defect, and reading it as one costs an hour: it means this
// shell has a private /tmp, which is the case $FRONTIER_CI_WORKDIR exists for.
//
// Two shapes, because the two builders word it differently — the classic builder
// says `unable to prepare context: path … not found`, BuildKit says
// `resolve : lstat <name>: no such file or directory`. Only the first was ever
// matched, so the same environment failed the journal cycle looking exactly like
// a broken Dockerfile. Detected rather than guessed: unreachable-for-them is only
// interesting where it is present for us.
const CONTEXT_BLIND = [
  /unable to prepare context: path .* not found/,
  /failed to build: resolve .*lstat .*: no such file or directory/,
]

/** Exported because the `tutor` phase's deploy lesson builds in the same kind of
 *  directory and fails the same way: two sentences saying *the daemon cannot see
 *  your /tmp* is how the second one ends up not mentioning `FRONTIER_CI_WORKDIR`. */
export const daemonBlindHint = (output, dir) => {
  if (!dir || !existsSync(dir)) return ''
  if (!CONTEXT_BLIND.some(re => re.test(String(output)))) return ''
  return `\n\nThe build context exists at ${dir} and the Docker daemon cannot see it — ` +
    `this shell's /tmp is private to it. Re-run with FRONTIER_CI_WORKDIR set to a ` +
    `directory the daemon shares, e.g. FRONTIER_CI_WORKDIR=$HOME/fjs-ci-work.`
}

// ─── where the work goes ─────────────────────────────────────────────────────
// One owner for a default that was restated at six call sites, and MEASURED
// rather than remembered: an explicit $FRONTIER_CI_WORKDIR still wins, and otherwise
// the daemon is asked whether it can read a context under tmpdir() before one is
// built there. Probed once per process — the answer cannot change mid-run, and
// the probe costs a `FROM scratch` build.
let _workBase = null
export function ciWorkBase(log = () => {}) {
  if (_workBase) return _workBase
  if (process.env.FRONTIER_CI_WORKDIR) return (_workBase = process.env.FRONTIER_CI_WORKDIR)

  const picked   = pickWorkBase(workBaseCandidates(),
    (dir) => {
      try { mkdirSync(dir, { recursive: true }) } catch { return false }
      return daemonCanRead(dir, { mkdtempSync, writeFileSync, rmSync, spawnSync, join })
    })

  if (picked.tried.length)
    log(`  the Docker daemon cannot read a build context under ${picked.tried.join(', ')} — using ${picked.base}`)

  return (_workBase = picked.base ?? tmpdir())
}

// ─── is anything on this port ────────────────────────────────────────────────
// Asked BEFORE a phase builds an image it cannot then run. Docker answers a busy
// port with `Bind for 127.0.0.1:<p> failed: port is already allocated`, three
// minutes and one image build after the point where the answer was already
// knowable — and it reads as a deploy defect rather than as a machine with
// something else on it.
//
// Sync, because this file is synchronous end to end. `core/probe.js` has an
// async one for the shipped CLI; they are not merged because unifying them
// means making one of the two callers change shape, which is more than the
// question is worth.
export function portFree(port) {
  const probe = `const s=require('net').createServer();s.once('error',()=>process.exit(1));s.listen(${port},'127.0.0.1',()=>s.close(()=>process.exit(0)))`
  return spawnSync(process.execPath, ['-e', probe], { stdio: 'ignore' }).status === 0
}

/** A scaffold/deploy work directory: previous runs' swept, this one registered
 *  so an interrupt takes it with it. `base` is honored for the reason
 *  $FRONTIER_CI_WORKDIR exists — the Docker daemon must be able to read it. */
function workDir(prefix, base) {
  trapSignals()
  reapTempDirs(WORK_PREFIXES, { root: base })
  const d = mkdtempSync(join(base, prefix))
  active.add(d)
  return d
}

/** Remove a work directory a container has written into — `core/tutor.js`'s
 *  `removeContainerWritten`, which the tutor's teardown runs too. */
function removeWork(work, log = () => {}) {
  active.delete(work)
  if (!removeContainerWritten(work))
    log(`  · could not remove ${work} — the next run's reap will retry`)
}


const ROOT = resolve(HERE, '..')

const MAX_BUFFER = 64 * 1024 * 1024

// ─── the app under test ──────────────────────────────────────
// Full-stack with auth: the shape `fli new` produces when it is not told
// otherwise, and the one that pulls in sierra, mesa and css — the three
// packages whose build-time behavior only differs once installed.
//
// `--source local` although step 2 swaps every spec for a tarball anyway:
// `--auth` runs `auth:install` inside `fli new`, and that installs whatever the
// manifest names, reads `user.lite` out of it and pushes the schema with its
// litestone. Under `--source npm` that is the REGISTRY's auth and litestone
// grading a schema this tree's `fli new` wrote, so the phase failed on any
// spelling the tree had changed and nobody had published yet.
const SCAFFOLD_ARGS = ['new', 'demo', '--yes', '--auth', '--source', 'local', '--no-install', '--no-git']

// Synchronous throughout — spawnSync and the sync fs calls — so ci.mjs can run
// it as an ordinary phase without becoming async.
// `floor`, when passed, is filled with what the app weighs right after its first
// build -- before `fli scaffold Note` grows it -- so the number is the vanilla
// one and not a vanilla one plus whatever a later step added.
export function scaffoldAndBuild({ keep = false, verbose = false, log = console.log, floor = null } = {}) {
  const findings = []
  const fail     = (message, output) => { findings.push({ message, output }); return findings }

  // $FRONTIER_CI_WORKDIR for the same reason scaffoldAndDeploy honors it: step 8
  // hands this directory to the Docker daemon as a build context, and a shell
  // with a private /tmp gets `unable to prepare context` about a path that is
  // plainly there.
  const base = ciWorkBase(log)
  const work = workDir('fjs-scaffold-', base)

  try {
    // ── 1 · scaffold ─────────────────────────────────────────
    const fli = join(ROOT, 'packages', 'cli', 'bin', 'fli.js')
    const s   = run('bun', [fli, ...SCAFFOLD_ARGS], { cwd: work })
    if (s.status !== 0) return fail('fli new failed', s.output)

    const app = join(work, 'demo')
    if (!existsSync(app)) return fail(`fli new reported success but wrote no ${app}`, s.output)
    log('  ✓ scaffolded')

    // ── 2 · pack the tree into the app, and install THAT ─────
    // `include` names every @frontierjs dependency, so the swap does not hang
    // on which spelling the scaffold's specs happen to use.
    //
    // `overrides` comes with it, and is not a detail: a tarball's OWN
    // @frontierjs deps are ordinary ranges and resolve from the registry, so
    // without them the app builds sierra-from-here against mesa-from-npm.
    const manifestPath = join(app, 'package.json')
    const manifest     = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const fjsDeps      = ['dependencies', 'devDependencies']
      .flatMap(f => Object.keys(manifest[f] ?? {}))
      .filter(name => name.startsWith('@frontierjs/'))

    if (!fjsDeps.length) return fail('the scaffold declared no @frontierjs dependency to swap')

    let vendored
    try {
      // packagesDir stated: the app sits in a temp directory under no workspace
      // and has not been installed, so neither of the ways this is normally
      // found — the walk up, the node_modules symlinks — can answer here.
      vendored = vendorWorkspacePackages({
        appRoot: app, include: fjsDeps, packagesDir: join(ROOT, 'packages'),
      })
    } catch (err) {
      return fail('vendoring the working tree into the app failed', err.message)
    }

    // The app installs what the IMAGE installs — the same manifest, byte for
    // byte. Anything else and this phase proves a tree the Dockerfile does not
    // build.
    copyFileSync(vendored.manifestPath, manifestPath)
    log(`  ✓ packed ${vendored.packed.length} package(s), ${vendored.vendored.length} dependency swapped to the working tree`)

    // ── 3 · install ──────────────────────────────────────────
    // --cache-dir is load-bearing. Bun caches a tarball by name AND version, so
    // a second run against the same version serves the FIRST run's bytes: this
    // phase passed against a deliberately broken working tree until the cache
    // was moved per run. A stale hit here is worse than no phase at all, since
    // it reads as coverage.
    const cacheDir = join(work, '.bun-cache')
    const i = run('bun', ['install', '--cache-dir', cacheDir], { cwd: app })
    if (i.status !== 0) return fail('bun install failed for the scaffolded app', i.output)

    // The install has to have produced a real directory, not a symlink back into
    // the workspace — that is the whole property this phase depends on.
    const installed = join(app, 'node_modules', '@frontierjs', 'sierra')
    if (!existsSync(installed)) return fail(`installed no ${installed}`, i.output)
    log('  ✓ installed from tarballs')

    // ── 3b · the initial migration ───────────────────────────
    // `fli new` writes it itself, but only when it installed: `migrate create`
    // is `bunx litestone`, which needs node_modules. This phase scaffolds with
    // `--no-install` and installs itself, so the step `fli new` would have run
    // has to run here — which is also exactly what its own warning tells a user
    // who declined the install to do.
    //
    // Without it the app has a Dockerfile whose entrypoint replays migrations
    // and no migration to replay: it builds, deploys, answers /health and 500s
    // on the first write (`FJS-345`). `fli check`'s `migration-history` rule
    // catches that now, which is how this gap was found — the `check` below
    // went red on a freshly scaffolded app.
    const mig = run('bunx', ['litestone', 'migrate', 'create', 'initial', '--schema', 'db/schema.lite'], { cwd: app })
    if (mig.status !== 0) return fail('could not write the initial migration for the scaffolded app', mig.output)
    log('  ✓ initial migration written')

    // ── 4 · build ────────────────────────────────────────────
    const b = run('bun', ['run', 'build'], { cwd: app })
    if (b.status !== 0) return fail('bun run build failed for the scaffolded app', b.output)

    // ── 5 · assert the build produced something usable ───────
    // A zero exit is not the assertion. Vite injects the built <script> at the
    // first textual match for the body tag and does not skip comments, so a
    // build can succeed and ship a page that loads no JavaScript at all
    // (FJS-198). Ask the output, not the exit code.
    const indexPath = join(app, 'web', 'dist', 'client', 'index.html')
    if (!existsSync(indexPath)) return fail(`build exited 0 and wrote no ${indexPath}`, b.output)

    const html = readFileSync(indexPath, 'utf8')
    if (!/<script[^>]+src=["'][^"']+\.js["']/.test(html))
      return fail('dist/client/index.html loads no built script — the page would be blank', html.slice(0, 2000))

    log('  ✓ built, and the page loads its script')

    if (floor) {
      floor.surfaces = { web: measureSurface(join(app, 'web', 'dist')) }
      floor.disk     = measureDisk(app)
    }

    // The scaffold gives web/ a manifest, and the build's grade is a warning
    // rather than a failure, so a template change that stops a browser offering
    // to install the app exits 0. The line is the assertion.
    if (!b.output.includes('manifest.webmanifest — installable'))
      return fail('the scaffolded app built without its manifest graded installable', b.output)

    log('  ✓ a browser would offer to install it')

    // ── 5b · run the gate the app was given ──────────────────
    // The generated package.json IS the framework's opinion about tooling, and
    // an opinion that is red on a freshly scaffolded app is worse than none:
    // the first thing anyone does is run it. Three things only reachable here —
    // `fli check` from an INSTALLED cli rather than this repo's bin (it had
    // never run at all, missing an import that the parse sweep cannot see),
    // `biome check` against a config resolved out of node_modules, and
    // `fli typecheck` against framework packages that ship TypeScript source.
    const check = run('bun', ['run', 'check'], { cwd: app })
    if (check.status !== 0)
      return fail('`bun run check` failed on a freshly scaffolded app', check.output)

    log('  ✓ its own check gate is green')

    // ── 5b2 · open it the way its author will ────────────────
    // Every step here builds, and `fli dev` is what a person runs first. The two
    // resolve an installed package differently, so a new app was a blank page in
    // dev while this phase was green (`FJS-5029`).
    const page = devPage(app)
    if (page.error) return fail(`a fresh app does not draw under \`fli dev\`: ${page.error}`, page.output)
    if (page.skipped && process.env.FRONTIER_CI_REQUIRE_CHROME === '1')
      return fail(`the dev page was not opened and FRONTIER_CI_REQUIRE_CHROME=1 — ${page.skipped}`)
    log(page.skipped ? `  · dev page NOT opened — ${page.skipped}` : '  ✓ it draws a page under fli dev, in a browser')

    // ── 5c · the agent guidance points at files that are there ─
    // AGENTS.md sends a reader into node_modules, and the unit test grades those
    // pointers against exports.snapshot.md. This is the installed half: the
    // tarballs these packed, resolved the way the app resolves them. The count
    // is asserted first, because a file naming no paths passes every lookup.
    const agents   = readFileSync(join(app, 'AGENTS.md'), 'utf8')
    const pointers = [...agents.matchAll(/`(node_modules\/@frontierjs\/[^`<>]+)`/g)].map(m => m[1])
    if (pointers.length === 0)
      return fail('the scaffolded AGENTS.md points at no shipped reference', agents)
    const absent = pointers.filter(p => !existsSync(join(app, p)))
    if (absent.length)
      return fail(`AGENTS.md points at files the installed packages do not carry: ${absent.join(', ')}`, agents)
    if (!readFileSync(join(app, 'CLAUDE.md'), 'utf8').split('\n').includes('@AGENTS.md'))
      return fail('the scaffolded CLAUDE.md does not import AGENTS.md', '')
    if (!agents.split('\n').includes('@AGENTS.project.md') || !existsSync(join(app, 'AGENTS.project.md')))
      return fail('the scaffolded AGENTS.md does not import an AGENTS.project.md that exists', agents)

    log(`  ✓ AGENTS.md's ${pointers.length} pointers resolve in the installed app`)

    // ── 6 · grow the app, then build it again ────────────────
    // FJS-036: the scaffold templates had been updated twice and never run
    // through `fli scaffold <Model>`, which is the first thing anyone does to a
    // new app. Adding a model is four generated files across all three realms —
    // a schema stanza, a service, a Resource and its routes — and every one of
    // them is a template that can go stale against the package it is written
    // for. Building afterwards is what makes them more than files on disk.
    const g = run('bun', [fli, 'scaffold', 'Note', '--fields', 'title:string body:text'], { cwd: app })
    if (g.status !== 0) return fail('fli scaffold Note failed on a freshly scaffolded app', g.output)

    // Named individually: `fli scaffold` reports success per file, so a step
    // that silently wrote nothing would otherwise pass on its exit code alone.
    // Invariant 19 decides two of these — a Resource is PascalCase singular and
    // named for its model, while the service is the plural accessor.
    const grown = {
      'db/schema.lite':                        t => /model\s+Note\s*\{/.test(t),
      'api/src/services/notes.service.ts':     () => true,
      'web/src/resources/Note.mesa':           () => true,
      'web/src/routes/notes/index.mesa':       () => true,
    }
    for (const [rel, holds] of Object.entries(grown)) {
      const p = join(app, rel)
      if (!existsSync(p))              return fail(`fli scaffold Note exited 0 and wrote no ${rel}`, g.output)
      if (!holds(readFileSync(p, 'utf8'))) return fail(`${rel} does not describe the model that was asked for`, g.output)
    }

    const b2 = run('bun', ['run', 'build'], { cwd: app })
    if (b2.status !== 0) return fail('bun run build failed after `fli scaffold Note`', b2.output)
    log('  ✓ a model scaffolded into it, and it still builds')

    if (floor) floor.db = measureDbGrowth({ appRoot: app, accessor: 'note', counts: DB_ROW_COUNTS, row: NOTE_ROW })

    // ── 6b · the app names every framework package it imports ────
    //
    // A green build here is NOT that claim, and the difference is why this step
    // exists. `vendorWorkspacePackages` writes an `overrides` entry for every
    // package it packed — it has to, or the packages' dependencies on EACH
    // OTHER resolve from npm — and bun installs and hoists all of them. So an
    // app that imports a package it never declared resolves it anyway, here and
    // only here.
    //
    // That is not hypothetical. Every generated CRUD list page imported
    // `@frontierjs/toolbelt`, which `fli new` did not put in the manifest;
    // this phase built it green while `fli new` on a real machine exited 1 on
    // an unresolvable import, and the only thing in the repo that could see it
    // was one tutorial lesson (`FJS-1045`).
    //
    // Read off the app that was actually WRITTEN rather than off the templates,
    // which is the other end of the same rule: `fli scaffold Note` has just run,
    // so the source scanned here includes the four files it generated, and the
    // unit guard in `packages/cli/test/app-config.test.js` cannot reach those.
    const imports = undeclaredFrameworkImports(app)

    // The control first. A walk that reached no source at all reports a clean
    // app, so the count is what separates *nothing is wrong* from *nothing was
    // read* — the two are the same answer otherwise, and this step gave the
    // wrong one for its first run.
    if (imports.seen < 3)
      return fail(
        `the framework-import scan saw only ${imports.seen} package(s) across the app's source — ` +
        'a scaffolded full-stack app imports litestone, junction, sierra, mesa and more, so the ' +
        'walk read nothing and its clean answer means nothing',
        JSON.stringify(imports, null, 2))

    if (imports.undeclared.length)
      return fail(
        'the scaffolded app imports a framework package its own package.json does not declare — ' +
        'it resolves here because the packed overrides hoist every package, and fails on a real ' +
        '`fli new`. Add it to FJS_PACKAGES and to the surface block in packages/cli/core/scaffold/app.js',
        imports.undeclared.join('\n'))

    log(`  ✓ every framework package it imports is one it declares (${imports.seen} seen)`)

    // ── 7 · the OTHER surface ────────────────────────────────
    // `bun run build` is `web/`, and for the life of `fli make:site` that was
    // the only generated surface anything executed — so every file it wrote was
    // broken, four separate ways, and nothing here could see it (`FJS-758`).
    // The generated `site/` is a second Vite root with its own config, its own
    // entry and its own prerender pass; none of that is reachable from the SPA
    // build, and three of the four defects only appear under `bun --bun` with
    // the app's own `.env`, which is what `fli site:build` arranges.
    const mkSite = run('bun', [fli, 'make:site'], { cwd: app })
    if (mkSite.status !== 0) return fail('fli make:site failed on a freshly scaffolded app', mkSite.output)

    for (const rel of ['site/config/sierra.config.js', 'site/config/vite.config.js', 'site/src/main.js', 'site/src/routes/index.mesa']) {
      if (!existsSync(join(app, rel))) return fail(`fli make:site exited 0 and wrote no ${rel}`, mkSite.output)
    }

    // `make:site` adds the prerender's devDependencies and tells the user to
    // install; skipping that here builds with whatever the first install left.
    const si = run('bun', ['install', '--cache-dir', cacheDir], { cwd: app })
    if (si.status !== 0) return fail('bun install failed after fli make:site', si.output)

    const sb = run('bun', [fli, 'site:build'], { cwd: app })
    if (sb.status !== 0) return fail('fli site:build failed on a freshly scaffolded app', sb.output)

    // A zero exit is not the assertion here either, and for a sharper reason
    // than the SPA's: a static build whose loader opened the WRONG database
    // prerenders every page with no rows in it and exits 0 (`FJS-449`). Ask for
    // the file.
    const siteIndex = join(app, 'site', 'dist', 'index.html')
    if (!existsSync(siteIndex)) return fail(`fli site:build exited 0 and wrote no ${siteIndex}`, sb.output)
    log('  ✓ the site surface builds, and wrote a page')

    // Last, on a fresh database: the first boot of a scaffold writes db/app.db from
    // the schema it has, and one written before `fli scaffold Note` has no note
    // table -- every write then 500s and the latency below would time the errors.
    if (floor) {
      for (const f of ['app.db', 'app.db-shm', 'app.db-wal']) rmSync(join(app, 'db', f), { force: true })
      floor.boot = bootFloor(app)
    }

    return findings

  } finally {
    active.delete(work)
    if (keep) log(`  · kept: ${work}`)
    else rmSync(work, { recursive: true, force: true })
  }

  function run(cmd, argv, opts) { return exec(cmd, argv, { ...opts, verbose }) }
}

// ─── scaffoldAndDeploy ───────────────────────────────────────
// `fli new` → `fli make:deploy` → `fli deploy:local`: build the API image and
// prove the container comes up and answers its health endpoint.
//
// **It runs for both package sources, and they answer different questions.**
//
//   npm    the PUBLISHED framework, and the only thing in this repo that tests
//          it. Every id in the register is a statement about the working tree,
//          and a user's experience is a function of the tree AND the registry
//          (FJS-252). Losing this would leave the registry untested.
//   local  the WORKING TREE, containerized. `fli new --source local` writes
//          `link:` specs, which a Docker build cannot resolve — that was FJS-241,
//          and it made this path unrunnable for anyone working in the workspace
//          for as long as it stood. `fli deploy:local` now packs the tree into
//          the build context first, and what this asserts is that it does.
//
// Every pipeline defect it was originally aimed at (FJS-232, FJS-237, FJS-238)
// was in the pipeline rather than in a framework package, and both sources still
// exercise all of it.
//
// Returns { findings, skipped } — `skipped` is a reason string when Docker is
// not available, which the caller turns into a note or a failure.

export function scaffoldAndDeploy({ source = 'npm', keep = false, verbose = false, log = console.log } = {}) {
  const findings = []
  const fail     = (message, output) => { findings.push({ message, output }); return { findings, skipped: null } }

  const docker = exec('docker', ['version', '--format', '{{.Server.Version}}'], { verbose: false })
  if (docker.status !== 0) {
    return { findings, skipped: 'no Docker daemon — `docker version` failed' }
  }

  // Unique per run AND per source: the container is named for the app, a fixed
  // name would let CI `docker rm -f` a container a developer is using, and the
  // two sources must not collide with each other either.
  const appName   = `fjsci${source}${process.pid}`
  const container = `${appName}-local`
  const tag       = `${appName}:local`

  // The scheme in packages/cli/core/ports.js: env 7 = test, category 1 = be,
  // project 0 = whatever `fli new` scaffolds. deploy:local defaults to 3001,
  // which belongs to nothing. The two sources take adjacent service slots so
  // they could run at once.
  const PORT = source === 'local' ? 7101 : 7100

  // $FRONTIER_CI_WORKDIR overrides the base directory. The Docker DAEMON has to be
  // able to read the build context, and it does not necessarily share the
  // caller's /tmp — a sandboxed or containerized shell with a private tmpfs
  // gets `unable to prepare context: path not found` for a directory that is
  // plainly there. On an ordinary machine and on a CI runner, tmpdir is right.
  const base = ciWorkBase(log)
  const work = workDir('fjs-deploy-', base)
  const app  = join(work, appName)

  try {
    const fli = join(ROOT, 'packages', 'cli', 'bin', 'fli.js')

    // --no-deploy, then make:deploy by hand: `fli new` would run it for us, but
    // then a make:deploy failure would surface as a scaffold failure.
    const s = exec('bun', [fli, 'new', appName, '--yes', '--auth', '--source', source, '--no-git', '--no-deploy'], { cwd: work, verbose })
    if (s.status !== 0) return fail(`fli new --source ${source} failed`, s.output)
    if (!existsSync(app)) return fail(`fli new reported success but wrote no ${app}`, s.output)

    // The claim under test on the local path is that these specs, which resolve
    // to a workspace the image has never seen, reach the container anyway.
    // Asserted rather than assumed: if `fli new` stopped writing them the run
    // would pass while proving the npm path twice.
    if (source === 'local') {
      const specs = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).dependencies ?? {}
      const linked = Object.values(specs).filter(v => typeof v === 'string' && v.startsWith('link:'))
      if (!linked.length)
        return fail('fli new --source local wrote no link: spec — this run would not test FJS-241', s.output)
    }
    log(`  ✓ scaffolded from ${source}`)

    // ── .env ─────────────────────────────────────────────────
    // The container needs a real key: `encryptionKey` is parsed as HEX, so 64
    // characters is not necessarily 32 bytes and a non-hex filler decodes short
    // and is rejected by name. DATABASE_URL and AUDIT_PATH point at /db, the
    // volume the deploy mounts and the one directory the non-root image user
    // may write — the scaffold's `./db/...` defaults are unwritable there.
    const key = randomBytes(32).toString('hex')
    writeFileSync(join(app, '.env'), [
      `ENCRYPTION_KEY=${key}`,
      'DATABASE_URL=/db/app.db',
      'AUDIT_PATH=/db/audit.db',
      'NODE_ENV=production',
      '',
    ].join('\n'))

    const m = exec('bun', [fli, 'make:deploy', '--server', 'ci.invalid', '--domain', 'ci.invalid'], { cwd: app, verbose })
    if (m.status !== 0) return fail('fli make:deploy failed', m.output)

    const dockerfile = join(app, 'deploy', 'Dockerfile')
    if (!existsSync(dockerfile)) return fail(`make:deploy exited 0 and wrote no ${dockerfile}`, m.output)
    log('  ✓ make:deploy wrote a Dockerfile')

    // ── build, run, health ───────────────────────────────────
    // deploy:local throws on every failure path including the health check, so
    // the exit code is the assertion. It did not always: `log.error` writes a
    // line and nothing more, so each path used to report a problem and exit 0.
    const d = exec('bun', [fli, 'deploy:local', '--port', String(PORT), '--clean'], { cwd: app, verbose })
    if (d.status !== 0)
      return fail('fli deploy:local failed' + daemonBlindHint(d.output, app),
                  d.output + dockerLogs(container))

    log(`  ✓ container built from ${source}, started and answered health on :${PORT}`)

    const smoke = smokeAuth(app, PORT, container)
    if (smoke) return fail(smoke.message, smoke.output + dockerLogs(container))
    log(`  ✓ register, the mailed link and login answered at the prefix the app's own web config names`)


    return { findings, skipped: null }

  } finally {
    // Always, including on the failure paths above — a phase that leaves a
    // container bound to 7100 breaks its own next run.
    exec('docker', ['rm', '-f', container], { verbose: false })
    exec('docker', ['rmi', '-f', tag],      { verbose: false })
    active.delete(work)
    if (keep) log(`  · kept: ${work}`)
    else rmSync(work, { recursive: true, force: true })
  }
}

// ─── deployJournalCycle ──────────────────────────────────
// The proof phase 1 owed: deploy → deploy → revert → crash → resume, run for
// real against a machine, with a journal on it and a container serving from it.
//
// **It is the only thing here that executes `fli deploy`.** `scaffoldAndDeploy`
// above runs `fli deploy:local`, which is a different command — it builds and
// runs a container and never touches `_steps-docker/`, the journal, the swap,
// the health poll or the revert. So for as long as this file has existed, the
// pipeline an app actually deploys with had run zero times, and that showed:
// nine of its ten multi-line shell commands were syntax errors on the target
// (`packages/cli/core/machine.js`), the nginx config it wrote had every `$var`
// stripped by the local shell, and `fli deploy:revert` restored the bytes it was
// reverting FROM and reported success.
//
// What makes it runnable at all is that a deploy machine can be `localhost`:
// `core/machine.js` pipes the same script to `sh -s` with or without an ssh
// prefix, so this is the real pipeline against the real Docker daemon rather
// than a simulation of it. Nothing is stubbed. The only thing not exercised is
// ssh itself.
//
// The app is the developer's checkout, and `02-ship` archives its HEAD into the
// "server" directory — the same ship a remote machine gets.
//
// Returns { findings, skipped } like its siblings.

export function deployJournalCycle({ keep = false, verbose = false, log = console.log } = {}) {
  const findings = []
  const fail     = (message, output) => { findings.push({ message, output }); return { findings, skipped: null } }

  const docker = exec('docker', ['version', '--format', '{{.Server.Version}}'], { verbose: false })
  if (docker.status !== 0) return { findings, skipped: 'no Docker daemon — `docker version` failed' }
  if (exec('git', ['--version'], { verbose: false }).status !== 0)
    return { findings, skipped: 'no git — a deploy ships a commit' }

  const appName   = `fjsjrn${process.pid}`
  // ports.js: env 7 test · category 1 be · project 0 (what `fli new` scaffolds).
  // 7100 and 7101 are the two sources of scaffoldAndDeploy; this takes the next.
  const PORT = 7102

  // A held port is a SKIP and never a finding — the same verdict the tutor phase
  // gives, and for the same reason: this phase refuses a busy port rather than
  // moving to a free one, so a collision is a fact about the machine. Named,
  // because *port is already allocated* three minutes later names docker.
  if (!portFree(PORT))
    return { findings: [], skipped: `port ${PORT} is already in use — something else is on this machine's test tier` }
  // Asked of the pipeline's own owner rather than spelled again — and the port
  // has to be read first, because the name is a function of its TIER. Written by
  // hand this was `${appName}-api`, so once the pipeline started naming a
  // test-tier container `<app>-api-test`, every assertion here looked for a
  // container that no longer existed.
  const container = apiContainerName(appName, PORT)

  const base = ciWorkBase(log)
  const work = workDir('fjs-journal-', base)
  const app  = join(work, appName)
  const srv  = join(work, 'server')
  const fli  = join(ROOT, 'packages', 'cli', 'bin', 'fli.js')

  const inApp = (argv, opts = {}) => exec('bun', [fli, ...argv], { cwd: app, verbose, ...opts })
  const git   = (cwd, argv) => exec('git', ['-c', 'user.email=ci@fjs.invalid', '-c', 'user.name=fjs-ci', ...argv], { cwd })

  /** The image the container is actually on. The ground truth every assertion here compares. */
  const running = () => {
    const r = exec('docker', ['inspect', container, '--format', '{{.Image}}'], { verbose: false })
    return r.status === 0 ? r.output.trim() : ''
  }
  const health = () => {
    const r = exec('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}',
                            `http://127.0.0.1:${PORT}/api/health`], { verbose: false })
    return r.output.trim()
  }
  const lockBody = () => {
    try { return readFileSync(join(srv, '.deploy.lock'), 'utf8') } catch { return '' }
  }

  try {
    // ── the app, and a "server" that is a clone of it ──────
    const s = exec('bun', [fli, 'new', appName, '--yes', '--auth', '--source', 'local', '--no-git', '--no-deploy'],
                   { cwd: work, verbose })
    if (s.status !== 0) return fail('fli new failed', s.output)

    const key = randomBytes(32).toString('hex')
    writeFileSync(join(app, '.env'), `ENCRYPTION_KEY=${key}\nDATABASE_URL=/db/app.db\nAUDIT_PATH=/db/audit.db\nNODE_ENV=production\n`)

    const m = inApp(['make:deploy', '--server', 'localhost', '--domain', 'ci.invalid'])
    if (m.status !== 0) return fail('fli make:deploy failed', m.output)

    // Point the generated block at this machine and this directory. The rewrite
    // is `core/tutor.js`'s, because `fli tutor:deploy` needs the identical
    // recipe and two copies of it would drift with only this pipeline able to
    // notice.
    const confPath = join(app, 'frontier.config.js')
    const { text: conf, ok: pointed } = pointAtLocalServer(readFileSync(confPath, 'utf8'), { serverDir: srv, port: PORT })
    writeFileSync(confPath, conf)
    if (!pointed) return fail('could not point the deploy block at the local server directory', conf)

    // A release baseline, so the pivot classifies rather than answering unknown
    // — which counts as a contract and would refuse every revert below.
    const rc = inApp(['release:check'])
    if (!existsSync(join(app, 'db', 'release.snapshot.md')))
      return fail('fli release:check wrote no db/release.snapshot.md', rc.output)

    git(app, ['init', '-q', '.'])
    git(app, ['add', '-A'])
    git(app, ['commit', '-qm', 'scaffold'])

    // What `deploy:setup` would have done, which this cycle does not run.
    if (!makeContainerDir(join(srv, 'db')))
      return fail(`could not hand ${join(srv, 'db')} to the image's user — docker run refused`)
    copyFileSync(join(app, '.env'), join(srv, '.env.production'))
    // `01b-env-check` compares this file against the app's own `.env.example`,
    // and the check stays on: a deploy that skips it is not this pipeline. What
    // does NOT stay is a hand-written copy of the key list — it drifted the
    // moment the scaffold gained `AUDIT_PATH`, the tutor's copy of the same
    // recipe was updated and this one was not, and the cycle refused at step 2
    // for a week without reaching the resume it exists to test. So the keys are
    // READ from `.env.example`; only the ones whose value has to be real are
    // written by hand, and a key already set above keeps the value it has.
    const already = new Map(
      readFileSync(join(srv, '.env.production'), 'utf8')
        .split('\n').filter((l) => l.includes('=') && !l.trimStart().startsWith('#'))
        .map((l) => [l.slice(0, l.indexOf('=')).trim(), l]))
    const declared = existsSync(join(app, '.env.example'))
      ? readFileSync(join(app, '.env.example'), 'utf8')
        .split('\n').filter((l) => l.includes('=') && !l.trimStart().startsWith('#'))
        .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.trim()])
      : []
    const fill = declared.filter(([k]) => !already.has(k) && k !== 'FRONTIER_APP_URL')
    appendFileSync(join(srv, '.env.production'),
      `FRONTIER_APP_URL=http://127.0.0.1:${PORT}\n` +
      (fill.length ? fill.map(([, line]) => line).join('\n') + '\n' : ''))
    log('  ✓ scaffolded, and cloned into a server directory on this machine')

    // ── 1 · deploy ────────────────────────────────────────
    const d1 = inApp(['deploy', '--api'])
    if (d1.status !== 0)
      return fail('the first fli deploy failed' + daemonBlindHint(d1.output, srv),
                  d1.output + dockerLogs(container))
    const A = running()
    if (!A) return fail('the first deploy finished and no container is on an image', d1.output)
    if (health() !== '200') return fail(`the deployed app answers ${health()} at /api/health`, dockerLogs(container))

    // ── the build a browser compares against ──────────────────────
    //
    // `03-build-web` stamps FRONTIER_PUBLIC_BUILD into the bundle and `06-swap` passes
    // FRONTIER_BUILD into the container, and the claim is that those are the same
    // value — one deploy is one build on both sides of the wire (`FJS-D160`).
    // Two packages have to agree for that to hold and neither can be asked
    // alone: the cli decides the value, junction states it, and only a deployed
    // container answers with it.
    const stated = headerOf(`http://127.0.0.1:${PORT}/api/health`, 'x-frontier-build')
    if (!stated)
      return fail('the deployed app states no build — a browser cannot tell it is behind', dockerLogs(container))
    if (stated !== shortCommit(app))
      return fail(`the app states build ${stated}, which is not the commit this deploy built (${shortCommit(app)})`,
                  d1.output)
    log('  ✓ the deployed app states the build a browser compares against')
    log(`  ✓ deploy ran the real pipeline — journal, build, swap, health`)

    const j1 = inApp(['deploy:journal'])
    if (!/succeeded/.test(j1.output) || !/serving/.test(j1.output))
      return fail('the deploy wrote no serving transition to the journal on the machine', j1.output)
    log('  ✓ the journal on the machine records it as serving')

    // ── a pause this target cannot honor ──────────────────
    // The scaffolded target has no Caddy route in front of it, so there is nothing
    // that would read the guard file — and a pause that wrote one anyway would
    // report success while the app went on answering, which is the failure the
    // whole phase is about, one layer along.
    //
    // It is the accepting half that cannot be asked here (that is
    // `pauseEdgeCycle`, which has a Caddy and no app). What this can ask, and
    // nothing else can, is the refusal against a REAL journal on a real machine:
    // `openPauseJournal` opens it, reads what is serving, grades the edge, and
    // settles nothing.
    const p1 = inApp(['deploy:pause'])
    if (p1.status === 0)
      return fail('deploy:pause succeeded against a target with no guard at its edge', p1.output)
    if (!/no-guard/.test(p1.output))
      return fail('deploy:pause refused for some reason other than the missing guard', p1.output)
    if (!/deploy:setup/.test(p1.output))
      return fail('the pause refusal does not name the command that would fix it', p1.output)

    const j1b = inApp(['deploy:journal'])
    if (/pause/.test(j1b.output))
      return fail('a refused pause wrote a transition — it is graded before one is opened', j1b.output)
    log('  ✓ a pause refuses a target whose edge has no guard, and records nothing')

    // ── 2 · deploy again, unchanged ───────────────────────
    // Not asserted as producing the same bytes, and that is a measurement rather
    // than a caution: `04-build-api` re-vendors the workspace on every run, and
    // `bun pm pack` writes a fresh tarball each time, so under `--source local` a
    // redeploy of unchanged source is never byte-identical. The `same-bytes`
    // refusal is therefore graded in `packages/cli/test/revert.test.js`, where
    // two identical digests can be stated.
    //
    // What IS asserted here is that the second deploy is an ordinary one — a
    // journal that already holds a serving transition must not change how the
    // next deploy behaves.
    const d2 = inApp(['deploy', '--api'])
    if (d2.status !== 0) return fail('the second fli deploy failed', d2.output + dockerLogs(container))
    if (health() !== '200') return fail('the second deploy does not answer health', dockerLogs(container))

    // The property 2.3f exists for: the Release id names the ARTEFACT, so an
    // unchanged redeploy is the same Release. Before the digest was a term this
    // held trivially (every Release was identical); it means something now, and
    // it is what the resume below depends on — a transition id carries the
    // Release id, so an id that moves on a rebuild cannot be resumed.
    if (releaseOf(d1.output) && releaseOf(d1.output) !== releaseOf(d2.output))
      return fail(
        `an unchanged redeploy minted a different Release — ${releaseOf(d1.output)} then ${releaseOf(d2.output)}`,
        d1.output + '\n=== second ===\n' + d2.output)

    // The plan asks the MACHINE what is running rather than the journal, which
    // is what the `same-bytes` refusal reads. After a revert the serving
    // transition has no build step, so a journal-only answer would be blank.
    const plan = inApp(['deploy:revert', '--plan'])
    if (!/running\s+sha256:/.test(plan.output))
      return fail('the revert plan does not report the bytes actually running', plan.output)
    log('  ✓ a second deploy is ordinary, and the revert plan can see what is running')

    // ── 3 · deploy something different ────────────────────
    appendFileSync(join(app, 'api', 'index.ts'), `\n// ci ${process.pid}\n`)
    git(app, ['add', '-A'])
    git(app, ['commit', '-qm', 'change'])

    const d3 = inApp(['deploy', '--api'])
    if (d3.status !== 0) return fail('the third fli deploy failed', d3.output + dockerLogs(container))
    const B = running()
    if (B === A) return fail('a changed source deployed the same bytes', d3.output)
    log('  ✓ a changed source deploys different bytes')

    // ── 4 · crash mid-deploy, then resume ─────────────────
    appendFileSync(join(app, 'api', 'index.ts'), `\n// ci crash ${process.pid}\n`)
    git(app, ['add', '-A'])
    git(app, ['commit', '-qm', 'crash'])

    const killed = killAtJournal(['bun', fli, 'deploy', '--api'], app)
    if (killed.finished)
      return fail('the deploy meant to be interrupted finished before the journal opened', killed.output)
    if (killed.timedOut)
      return fail('the deploy never reported opening a journal', killed.output)

    const j2 = inApp(['deploy:journal'])
    if (!/running/.test(j2.output))
      return fail('a killed deploy left no unfinished transition in the journal', j2.output)
    const before = countTransitions(j2.output)

    // The bytes the killed run built, which its transition recorded. The resume
    // rebuilds before the journal opens, and a rebuild that is not a full cache
    // hit is a different image — so the source moves here, by a commit the
    // resume ships, and the resume must still start the recorded one. Left to chance it moved
    // only when another session was editing the workspace mid-run, and the
    // container served bytes the journal did not name until a revert-of-revert
    // restored the recorded ones (`FJS-937`).
    const recorded = exec('docker', ['image', 'inspect', `${appName}:${shortCommit(app)}`, '--format', '{{.Id}}'],
                          { verbose: false }).output.trim()
    if (!recorded) return fail('the killed deploy left no image under its tag', killed.output)
    writeFileSync(join(app, 'api', 'fjs-ci-drift.ts'), `// ${process.pid}\n`)
    git(app, ['add', '-A'])
    git(app, ['commit', '-qm', 'drift'])

    // A crashed deploy leaves its lock behind, and the refusal has to be worth
    // reading: whether that run is still alive is a fact about a process on the
    // operator's machine, which the target cannot see, so what the lock owes is
    // who holds it and how far they got — not the pid it used to invent
    // (`FJS-573`).
    const blocked = inApp(['deploy', '--api'])
    if (!/already in progress/i.test(blocked.output))
      return fail('a crashed deploy left no lock — the next run was not refused', blocked.output)
    const heldStep = /step=(\S+)/.exec(lockBody())?.[1]
    if (!heldStep)
      return fail('the lock records no step, so its age says nothing', lockBody())
    if (!blocked.output.includes(heldStep))
      return fail(`the refusal does not name the step the lock is holding (${heldStep})`, blocked.output)
    if (!/--resume/.test(blocked.output))
      return fail('the refusal does not say how to continue the run it is refusing for', blocked.output)
    log(`  ✓ a crashed deploy leaves an unfinished transition and a lock naming ${heldStep}`)

    // `--resume` takes the lock over — the whole of what makes deleting the file
    // by hand unnecessary, and the case the resume exists for.
    const resumed = inApp(['deploy', '--api', '--resume'])
    if (resumed.status !== 0) return fail('the resumed deploy failed', resumed.output + dockerLogs(container))
    if (!/RESUMING/.test(resumed.output)) {
      // A resume is keyed on the transition id, which carries the Release id,
      // which carries the digest — so *started over* usually means the rebuild
      // produced different bytes. The journal is the only thing that can say
      // which, so it goes in the finding rather than being asked for afterwards.
      const j = inApp(['deploy:journal'])
      return fail('the rerun after a crash started over instead of resuming',
        `${resumed.output}\n--- journal ---\n${j.output}`)
    }
    // The property a resume IS: one transition continued, not a second opened.
    // Asserted on the count rather than on a replayed step, because since
    // `04c-journal` the journal opens after the build — the steps ahead of it are
    // marked done when it opens and are never claimed, so *replayed into a no-op*
    // is a line only the tail of the pipeline can produce, and where a run died
    // depends on where it died.
    const j3 = inApp(['deploy:journal'])
    if (countTransitions(j3.output) !== before)
      return fail(
        `the resume opened a second transition — ${before} before, ${countTransitions(j3.output)} after`,
        `${resumed.output}\n--- journal ---\n${j3.output}`)
    if (health() !== '200') return fail('the resumed deploy does not answer health', dockerLogs(container))
    const C = running()
    if (C !== recorded)
      return fail(`the resume started ${short(C)}, not the image its adopted transition recorded (${short(recorded)})`,
                  resumed.output)
    log('  ✓ the rerun continued the same transition rather than opening a second, and landed healthy')

    // ── 5 · revert ────────────────────────────────────────
    const rev = inApp(['deploy:revert'])
    if (rev.status !== 0) return fail('fli deploy:revert failed', rev.output + dockerLogs(container))
    const D = running()
    if (D === C) return fail('the revert did not move the bytes', rev.output)
    if (D !== B) return fail(`the revert restored ${short(D)}, not the release before it (${short(B)})`, rev.output)
    if (health() !== '200') return fail('the reverted app does not answer health', dockerLogs(container))
    log('  ✓ revert restored the previous release, and it answers health')

    // A revert must itself be a revert target, or the way back is one-way: a
    // revert has no build step, so nothing recorded its image until 03-swap did.
    const rev2 = inApp(['deploy:revert'])
    if (rev2.status !== 0) return fail('a second revert failed — a revert is not a revert target', rev2.output)
    if (running() !== C) return fail('reverting the revert did not return to the release it replaced', rev2.output)
    log('  ✓ a revert can itself be reverted')

    const steps = inApp(['deploy:journal', '--steps'])
    if (!/revert/.test(steps.output)) return fail('the journal does not record the revert', steps.output)

    // ── 6 · an attached service the environment does not bind ──
    //
    // Phase 2's whole claim is that this is a REFUSAL somebody reads, not a
    // mystery at 3am. Two halves have to hold at once and neither is provable
    // alone: the app must refuse to start naming the service, and the operator
    // running the deploy must SEE that refusal — until `showContainerTail` they
    // got "health check failed", a rollback, and a hint about apiPrefix that is
    // wrong whenever the app never came up.
    //
    // Last, because it deliberately fails a deploy. The rollback is asserted
    // too: a refusal that takes the running release down with it would be worse
    // than the mystery.
    const cfgPath = join(app, 'api', 'config', 'junction.config.js')
    writeFileSync(cfgPath, readFileSync(cfgPath, 'utf8').replace(
      'export default {',
      `export default {\n  attachments: {\n    n8n: {\n      describe: 'workflow automation',\n` +
      `      env: {\n        N8N_URL:     { required: true, type: 'url' },\n` +
      `        N8N_API_KEY: { required: true },\n      },\n    },\n  },\n`))
    git(app, ['add', '-A'])
    git(app, ['commit', '-qm', 'declare an attachment nothing binds'])

    const serving = running()
    const d6 = inApp(['deploy', '--api'])
    if (d6.status === 0)
      return fail('a deploy succeeded with a declared attachment the environment does not bind',
                  d6.output)
    if (!/n8n/.test(d6.output))
      return fail('the deploy failed without naming the attachment the app refused over',
                  d6.output)
    if (!/not bound here/.test(d6.output))
      return fail("the app's own refusal did not reach the operator — the container's output is not shown",
                  d6.output)
    if (running() !== serving)
      return fail('the refused deploy did not roll back to the release that was serving', d6.output)
    if (health() !== '200')
      return fail('the refused deploy left the target without a working release', dockerLogs(container))
    log('  ✓ an unbound attachment refuses the deploy, names the service, and rolls back')

    // ── 7 · a declared configuration key the target does not carry ──
    //
    // `deploy.configuration` and `deploy.secrets` feed the Release hash. A configuration
    // VALUE is applied by `06-swap` and so is never required; a secret KEY is graded for
    // presence, which is the half asserted here. Secret VALUES are applied by nothing — a deploy writes no `.env` on a target. So the
    // keys are graded for presence instead (`FJS-585`), and this is the
    // assertion that they are graded at all: a declaration nothing checks is the
    // vacuous state being fixed.
    //
    // Cheap, because `01b-env-check` runs before the build — this costs a
    // handful of ssh round trips rather than an image.
    writeFileSync(confPath, readFileSync(confPath, 'utf8').replace(
      /app_id: '([^']*)',/, `app_id: '$1',\n    secrets: { FJS_DECLARED_ONLY: 'declared-only@1' },`))
    git(app, ['add', '-A'])
    git(app, ['commit', '-qm', 'declare a configuration key the server does not carry'])

    const wasServing = running()
    const d7 = inApp(['deploy', '--api'])

    // The EXIT CODE is asserted FIRST, and it is the half this used to be unable
    // to ask: a step that refuses by setting `context.config.abort` and
    // returning skipped every later step and then exited 0, so seven of the
    // pipeline's nine refusal sites reported success — `deploy:revert`'s six
    // named refusals among them (`FJS-589`). A refusal fails the command now,
    // and this is the only thing here that runs one end to end.
    if (d7.status === 0)
      return fail('the env check refused and `fli deploy` exited 0', d7.output)
    if (!/FJS_DECLARED_ONLY/.test(d7.output))
      return fail('the env check did not name the missing declared key', d7.output)
    if (!/deploy\.secrets/.test(d7.output))
      return fail('the env check named the key without saying deploy.secrets declared it', d7.output)
    if (/build-api|02-pull/.test(d7.output.split('Env check')[1] ?? ''))
      return fail('the env check refused and the pipeline kept going', d7.output)
    if (running() !== wasServing)
      return fail('a refused env check swapped the container anyway', d7.output)
    if (health() !== '200')
      return fail('a refused env check took the running release down', dockerLogs(container))
    log('  ✓ a declared configuration key the target does not carry stops the deploy before it builds')

    return { findings, skipped: null }

  } finally {
    exec('docker', ['rm', '-f', container, `${container}_replaced`], { verbose: false })
    exec('docker', ['image', 'prune', '-f', '--filter', `label=app=${appName}`], { verbose: false })
    for (const t of imagesNamed(appName)) exec('docker', ['rmi', '-f', t], { verbose: false })
    if (keep) { active.delete(work); log(`  · kept: ${work}`) }
    else removeWork(work, log)
  }
}

const short = (id) => String(id).slice(0, 19)

/** How many transitions the journal holds — a resume must not add one. */
const countTransitions = (out) => (String(out).match(/^\s*[✓✗…]\s+(deploy|revert)\s/gm) ?? []).length

/** The Release id a deploy reported opening, off its own output. */
const releaseOf = (out) => (String(out).match(/release\s+([0-9a-f]{12})/) ?? [])[1] ?? null

/** Every image tag this run built — the tag carries the commit, so there are several. */
function imagesNamed(appName) {
  const r = exec('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { verbose: false })
  return r.output.split('\n').map(l => l.trim()).filter(l => l.startsWith(`${appName}:`))
}

/**
 * Start a deploy and SIGKILL it the moment the journal has opened.
 *
 * A deploy interrupted mid-transition is the state the resume exists for, and it
 * is not reachable any other way: a step that FAILS settles the transition as
 * `failed`, so only a killed process leaves a `running` row behind.
 *
 * Killed on a MARKER rather than a timer, because since `04c-journal` the
 * journal opens after the build — and a build takes as long as a build takes.
 * A fixed delay lands before the transition exists on a slow machine and after
 * the whole deploy on a warm cache, so the test would be about the clock.
 *
 * Answers `{ finished }` — true means it completed before the marker, which is
 * a failed setup rather than a passed assertion.
 */
function killAtJournal(argv, cwd, { timeoutS = 240 } = {}) {
  const log = join(cwd, '.fli-crash.log')
  const script = `
"$@" > ${JSON.stringify(log)} 2>&1 &
PID=$!
for i in $(seq 1 ${timeoutS * 2}); do
  if grep -q "Journal opened" ${JSON.stringify(log)} 2>/dev/null; then
    sleep 0.3
    kill -9 $PID 2>/dev/null
    wait $PID 2>/dev/null
    exit 0
  fi
  kill -0 $PID 2>/dev/null || exit 1
  sleep 0.5
done
kill -9 $PID 2>/dev/null
exit 2
`
  // The argv goes past `-s` as positional parameters — `$1` onward, not `$0`, so
  // there is no name to pad with.
  const r = spawnSync('sh', ['-s', ...argv], {
    cwd, input: script, encoding: 'utf8', maxBuffer: MAX_BUFFER,
  })
  const output = existsSync(log) ? readFileSync(log, 'utf8') : ''
  return { finished: r.status === 1, timedOut: r.status === 2, output }
}

/** One response header, or '' — curl, because this file is synchronous end to end. */
function headerOf(url, name) {
  const r = exec('curl', ['-s', '-o', '/dev/null', '-D', '-', '--max-time', '10', url], { verbose: false })
  const line = String(r.output ?? '').split('\n').find(l => l.toLowerCase().startsWith(`${name}:`))
  return line ? line.slice(line.indexOf(':') + 1).trim() : ''
}

/** The commit the server directory is on — what the deploy stamped. */
function shortCommit(dir) {
  const r = exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: dir, verbose: false })
  return r.status === 0 ? r.output.trim() : ''
}

// The container is gone by the time a caller reads the finding, so its logs
// have to be captured while it still exists.
function dockerLogs(container) {
  const r = exec('docker', ['logs', '--tail', '40', container], { verbose: false })
  return r.output ? `\n--- ${container} logs ---\n${r.output}` : ''
}

// ─── smoke: can a scaffolded app sign someone in? ──────────
//
// Everything above this grades whether the framework INSTALLS and whether the
// container answers health. Neither can see the class FJS-252 was filed for: a
// scaffold template written against behavior only the working tree has, which
// installs cleanly and fails at runtime.
//
// It was measured. The scaffold points its browser client at `apiPrefix` and the
// auth plugin mounts through `app.post`, which is the one owner of that prefix
// — so against a published auth that answered at a bare `/auth/*`, the first
// thing anyone does was a 404 reading `Service 'auth' not found`. That app
// installed, built and answered health, and nobody could log in.
//
// The prefix is read from the app's OWN web config rather than written here: the
// claim under test is that the client and the server agree about it, and a
// literal on this side would only ever agree with itself.
//
// `/manifest` is not asked. manifest is devOnly and the container runs
// NODE_ENV=production, so the duplicate derived hooks of FJS-231 stay a
// working-tree question that no deployed app can answer.
//
// Returns a finding, or null.

// The scaffold wires `onEmailVerificationRequested`, so register answers 202
// for every address and the account is made at the mailed link (`FJS-D1310`).
// It has no mailer and prints the link, so the link is read from the
// container's output; following it signs in, and the login after proves the
// password landed on the account the click made.
function smokeAuth(app, port, container) {
  const prefix = clientApiPrefix(app)
  if (prefix instanceof Error) return {
    message: `could not read apiPrefix from ${join(app, 'web', 'config', 'sierra.config.js')}`,
    output:  prefix.message,
  }
  const base   = `http://127.0.0.1:${port}${prefix}`
  const email  = `smoke-${process.pid}@ci.invalid`
  const pass   = 'Sm0ke!Test-Passw0rd'

  const reg = httpJson('POST', `${base}/auth/register`, { email, password: pass, name: 'CI Smoke' })
  if (reg.status !== 202) return {
    message: `POST ${prefix}/auth/register answered ${reg.status ?? 'nothing'}, expected 202` + prefixHint(reg.status, prefix),
    output:  reg.body,
  }

  const token = mailedToken(container, email)
  if (!token) return {
    message: `POST ${prefix}/auth/register answered 202 and the container printed no verification link for ${email}`,
    output:  reg.body,
  }

  const verified = httpJson('POST', `${base}/auth/email/verify`, { token })
  let session
  try { session = JSON.parse(verified.body)?.token } catch { /* the finding below carries the body */ }
  if (verified.status !== 200 || !session) return {
    message: `POST ${prefix}/auth/email/verify answered ${verified.status ?? 'nothing'}, expected 200 with a session token`,
    output:  verified.body,
  }

  const login = httpJson('POST', `${base}/auth/login`, { email, password: pass })
  if (login.status !== 200) return {
    message: `POST ${prefix}/auth/login answered ${login.status ?? 'nothing'}, expected 200` + prefixHint(login.status, prefix),
    output:  login.body,
  }

  // The scaffold sets `cookieAuth: false`, so the token is in the body. A 200
  // carrying none is a session the app has no way to use.
  let signedIn
  try { signedIn = JSON.parse(login.body)?.token } catch { /* the finding below carries the body */ }
  if (!signedIn) return {
    message: `POST ${prefix}/auth/login answered 200 with no token in the body`,
    output:  login.body,
  }

  return null
}

// A 404 from an app that installed and built is almost never a sick app, and
// neither is a 405 naming only OPTIONS -- the CORS preflight route matched a
// path nothing else is mounted at. Reading either as one costs an afternoon.
function prefixHint(status, prefix) {
  if (status !== 404 && status !== 405) return ''
  return `\n      The app and the framework disagree about where auth is mounted. The scaffold's` +
         `\n      web config points the browser client at '${prefix}' and app.post() is the one owner` +
         `\n      of apiPrefix, so an @frontierjs/auth that mounts at a bare /auth/* leaves every` +
         `\n      scaffolded app unable to log in (FJS-252). This is the only check that sees it.`
}

// The prefix the app's own browser client is configured with. A web-less
// scaffold has no config and no prefix, which is what its API serves at.
// Imported rather than matched as text: the scaffold's config reads the value
// from the API's own config, and a pattern that found no literal answered ''
// and sent the smoke to a bare /auth/register.
function clientApiPrefix(app) {
  const config = join(app, 'web', 'config', 'sierra.config.js')
  if (!existsSync(config)) return ''
  const r = spawnSync('bun', ['-e',
    `const m = await import(${JSON.stringify(config)}); console.log(JSON.stringify(m.default?.junction?.apiPrefix ?? ''))`,
  ], { cwd: app, encoding: 'utf8' })
  try { return JSON.parse(r.stdout.trim()) } catch { return new Error(`${r.stdout ?? ''}${r.stderr ?? ''}`) }
}

// The container's output is where the scaffold prints the link.
function mailedToken(container, email) {
  for (let i = 0; i < 20; i++) {
    const token = scaffoldVerificationToken(exec('docker', ['logs', container]).output, email)
    if (token) return token
    spawnSync('sleep', ['0.25'])
  }
  return null
}

// curl rather than fetch: this file is synchronous end to end so ci.mjs can run
// it as an ordinary phase, and there is no synchronous fetch.
function httpJson(method, url, body) {
  const r = exec('curl', [
    '-s', '-X', method,
    '-H', 'Content-Type: application/json',
    '-d', JSON.stringify(body),
    '-w', '\n%{http_code}',
    '--max-time', '20',
    url,
  ])
  const text = r.output ?? ''
  const cut  = text.lastIndexOf('\n')
  const code = cut === -1 ? NaN : Number(text.slice(cut + 1).trim())
  return { status: Number.isFinite(code) && code ? code : null, body: cut === -1 ? text : text.slice(0, cut) }
}

// Verbose echoes AFTER the command finishes rather than inheriting stdio: an
// inherited stream returns output '' and every assertion over a command's
// output (FJS-3826) read an empty string, and `input` is dropped with it.
function exec(cmd, argv, { verbose = false, ...opts } = {}) {
  const r = spawnSync(cmd, argv, {
    encoding:  'utf8',
    maxBuffer: MAX_BUFFER,
    stdio:     'pipe',
    ...opts,
  })
  if (verbose) {
    if (r.stdout) process.stdout.write(r.stdout)
    if (r.stderr) process.stderr.write(r.stderr)
  }
  return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}` }
}

// ─── which packages get packed ───────────────────────────────
// Every publishable workspace package, not only the ones the scaffold names.
// Overrides bite only for what is actually depended on, and packing the rest
// costs a second while proving each one still packs at all.

/**
 * Framework packages the app's own source imports and its manifest does not name.
 *
 * The manifest is BOTH dependency fields: `@frontierjs/cli` and
 * `@frontierjs/config` are dev dependencies an app legitimately imports from a
 * config file, and reporting those would be a finding nobody can act on.
 *
 * A subpath is not a package — `@frontierjs/toolbelt/query` is installed by the
 * name before the second slash, and that is what a manifest can declare.
 */
function undeclaredFrameworkImports(app) {
  let manifest
  try { manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) } catch { return [] }
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ])

  const SOURCE = /\.(?:ts|tsx|js|mjs|mesa)$/
  const out = []
  // Every framework import the walk actually saw, declared or not. The COUNT is
  // the control and it is not decoration: `walk` swallows a directory it cannot
  // read, so a scan that reaches nothing returns an empty list — which is the
  // same answer as a clean app. This step passed against a deliberately broken
  // manifest exactly once, because `readdirSync` was not imported and the
  // catch turned the ReferenceError into silence.
  const seen = new Set()

  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name.startsWith('.')) continue
      const full = join(dir, e.name)
      if (e.isDirectory()) { walk(full); continue }
      if (!SOURCE.test(e.name)) continue
      const src = readFileSync(full, 'utf8')
      for (const m of src.matchAll(/from\s+['"](@frontierjs\/[^'"]+)['"]/g)) {
        const pkg = m[1].split('/').slice(0, 2).join('/')
        seen.add(pkg)
        if (declared.has(pkg)) continue
        const at = `${full.slice(app.length + 1)} → ${m[1]}`
        if (!out.includes(at)) out.push(at)
      }
    }
  }

  for (const surface of ['api', 'web', 'site', 'widgets', 'extension', 'db'])
    walk(join(app, surface))

  return { undeclared: out, seen: seen.size }
}

function _publishablePackages() {
  const dir = join(ROOT, 'packages')
  const out = []

  for (const entry of readdirSync(dir)) {
    const manifestPath = join(dir, entry, 'package.json')
    if (!existsSync(manifestPath)) continue
    let manifest
    try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch { continue }
    if (manifest.private) continue
    if (!manifest.name?.startsWith('@frontierjs/')) continue
    out.push({ name: manifest.name, dir: join(dir, entry) })
  }

  return out
}

// ─── standalone ──────────────────────────────────────────────

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  // The deploy half links this tree's packages; see FJS-1364 in bun-fence.js.
  fenceThisProcess()
  const keep     = process.argv.includes('--keep')
  const verbose  = process.argv.includes('--verbose')
  const onlyBuild  = process.argv.includes('--build')
  const onlyDeploy = process.argv.includes('--deploy')
  const both     = !onlyBuild && !onlyDeploy
  const wantFloor = process.argv.includes('--floor')
  const floor     = wantFloor ? {} : null

  const problems = []

  if (both || onlyBuild) {
    console.log('\n─── scaffold + build ───────────────────────────────')
    const findings = scaffoldAndBuild({ keep, verbose, floor })
    if (!findings.length) console.log('  ✓ installs from the working tree and builds')
    problems.push(...findings)
    if (floor && !findings.length) problems.push(...reportFloor(floor))
  }

  if (both || onlyDeploy) {
    for (const source of ['npm', 'local']) {
      console.log(`\n─── scaffold + deploy (--source ${source}) ──────────`)
      const { findings, skipped } = scaffoldAndDeploy({ source, keep, verbose })
      if (skipped) console.log(`  ! skipped — ${skipped}`)
      else if (!findings.length) console.log('  ✓ containerizes and answers health')
      problems.push(...findings)
    }
  }

  if (!problems.length) {
    console.log('\n✓ done\n')
    process.exit(0)
  }

  for (const f of problems) {
    console.log(`\n✗ ${f.message}`)
    if (f.output) console.log(indent(f.output))
  }
  console.log()
  process.exit(1)
}

// The vanilla floor, ratcheted down only in scripts/bench.baseline.json. A floor
// that measured nothing is a finding: a missing dist reads as a clean run.
function reportFloor(floor) {
  if (!floor.surfaces?.web) return [{ message: '--floor measured no web/dist in the scaffolded app', output: '' }]
  const dir      = join(ROOT, 'scripts')
  if (!floor.db) return [{ message: '--floor measured no database growth', output: '' }]
  const dbBytes  = Object.fromEntries(Object.entries(floor.db).map(([n, b]) => [`db.note${n}Rows`, b]))
  const current  = { ...gatedMetrics(floor.surfaces), ...dbBytes }
  const verdict  = ratchet(current, readBaseline(dir))
  console.log('\n─── vanilla floor ──────────────────────────────────')
  console.log(formatBench({
    surfaces: floor.surfaces, disk: floor.disk, db: floor.db, verdict,
    boot: floor.boot?.error ? null : floor.boot, bootError: floor.boot?.error ?? null,
  }))
  const adopt = process.argv.includes('--adopt')
  if (adopt) writeBaseline(dir, verdict.adopted)
  else if (process.argv.includes('--update')) writeBaseline(dir, verdict.next)
  if (verdict.regressions.length && !adopt)
    return [{ message: `${verdict.regressions.length} vanilla-floor metric(s) above scripts/bench.baseline.json`, output: '' }]
  return []
}

function indent(text) {
  return text.split('\n').map(l => `    ${l}`).join('\n')
}

// ─── pauseEdgeCycle ──────────────────────────────────────
// Phase 3b's other half: the routes `_steps-setup/05-caddy` writes, in a real
// Caddy, through the admin API, by the same scripts the step runs.
//
// **A route built from JSON is a claim about Caddy, and only Caddy can answer
// it.** Every assertion here passes against a route Caddy refuses or serves
// differently if it is made against the object: `file_server` answers 200 for a
// file it found unless told otherwise, and a config written over a stale read
// would drop a route Outpost had just added.
//
// The routes are `core/edge.js`'s output VERBATIM, in both shapes, one origin
// and two, merged into a config that already holds a route of Outpost's —
// against an upstream that answers with the path it received (`FJS-1089`,
// `FJS-1100`). Automatic HTTPS is off, since no certificate can be had here, so
// the http→https redirect — Caddy's own, ahead of every route — is not asked.
//
// No app and no deploy. One app's API is a port nothing is on, so *serving*
// answers 502 through the proxy and *paused* answers 503. A guard that refused
// everything would be indistinguishable from a working one otherwise.
//
// The split app also has a widget origin (`deploy.widgets`), whose file list is
// read off the target by the script `widgetsFor` runs, since each file's cache
// is chosen per name and a list read some other way proves a different route.
//
// Returns { findings, skipped } like its siblings.

export function pauseEdgeCycle({ keep = false, verbose = false, log = console.log } = {}) {
  const findings = []
  const fail     = (message, output) => { findings.push({ message, output }); return { findings, skipped: null } }

  if (exec('docker', ['version', '--format', '{{.Server.Version}}'], { verbose: false }).status !== 0)
    return { findings, skipped: 'no Docker daemon — the edge half needs a real Caddy' }

  // ports.js: env 7 test · category 1 be · project 0. 7102 is the journal cycle.
  const PORT = 7103
  if (!portFree(PORT))
    return { findings: [], skipped: `port ${PORT} is already in use — something else is on this machine's test tier` }

  const base = ciWorkBase(log)
  const work = workDir('fjs-pause-', base)
  const name = `fjspause${process.pid}`

  // The path INSIDE the container, which is what the routes are written for.
  const SERVER_PATH = '/srv/app'
  const srv  = join(work, 'srv', 'app')

  const WIDGETS = `${SERVER_PATH}/widgets`
  const shelf   = join(srv, 'widgets', 'current')
  // Vite's name for a lazy chunk, hyphen in the hash included (hashed-asset.js).
  const CHUNK   = 'assets/form-C_TQPJ-f.js'

  const curl = (host, path, extra = []) => exec('curl',
    ['-s', ...extra, '--max-time', '10', '-H', `Host: ${host}`, `http://127.0.0.1:${PORT}${path}`], { verbose: false }).output
  const code    = (host, path) => curl(host, path, ['-o', '/dev/null', '-w', '%{http_code}']).trim()
  const headers = (host, path) => curl(host, path, ['-D-', '-o', '/dev/null'])

  // The step's own scripts, run on the "target" — inside the container, which
  // is where 127.0.0.1:2019 is Caddy's admin API.
  const onTarget = (script) => exec('docker', ['exec', '-i', name, 'sh', '-s'], { verbose: false, input: script })
  const stop = () => exec('docker', ['rm', '-f', name], { verbose: false })

  const UPSTREAM = 8080
  const DEAD     = 9
  const outpostRoute = {
    '@id': 'fjs-blog', match: [{ host: ['blog.test'] }], terminal: true,
    handle: [{ handler: 'static_response', body: 'outpost', status_code: 200 }],
  }

  try {
    mkdirSync(join(srv, '.fli'),    { recursive: true })
    mkdirSync(join(srv, 'current'), { recursive: true })
    writeFileSync(join(srv, 'current', 'index.html'), '<h1>the app</h1>\n')
    writeFileSync(join(srv, '.fli', 'maintenance.html'), DEFAULT_PAGE)
    mkdirSync(join(shelf, 'assets'), { recursive: true })
    writeFileSync(join(shelf, 'LeadForm.js'), 'import("./assets/form-C_TQPJ-f.js")\n')
    writeFileSync(join(shelf, CHUNK), 'export const form = 1\n')
    writeFileSync(join(shelf, 'index.html'), '<ul><li>LeadForm.js</li></ul>\n')
    // The server Outpost would have made, with one of its routes already in it.
    writeFileSync(join(work, 'caddy.json'), JSON.stringify({
      apps: { http: { servers: {
        [INGRESS_SERVER]: { listen: [':80'], automatic_https: { disable: true }, routes: [outpostRoute] },
        upstream: { listen: [`:${UPSTREAM}`], routes: [{ handle: [{ handler: 'static_response', body: 'upstream:{http.request.uri}' }] }] },
      } } },
    }))

    stop()
    const up = exec('docker', ['run', '-d', '--name', name,
                               '-p', `127.0.0.1:${PORT}:80`,
                               '-v', `${join(work, 'srv')}:/srv:rw`,
                               '-v', `${join(work, 'caddy.json')}:/etc/caddy/base.json:ro`,
                               'caddy:2', 'caddy', 'run', '--config', '/etc/caddy/base.json'], { verbose })
    if (up.status !== 0) return fail('could not start Caddy', up.output)
    for (let i = 0; i < 40 && code('blog.test', '/') !== '200'; i++) exec('sleep', ['0.25'], { verbose: false })
    if (code('blog.test', '/') !== '200') return fail('Caddy never answered for the Outpost route', exec('docker', ['logs', name], { verbose: false }).output)

    // ── write the routes the way 05-caddy does ────────────
    const push = (appId, web, api, apiPort = UPSTREAM, widgets = null) => {
      const routes = edgeRoutes({ appId, serverPath: SERVER_PATH, apiPort, web: { domain: web }, api: { domain: api }, widgets })
      const read   = parseConfigRead(onTarget(readConfigScript()).output)
      return { read, routes, result: parseConfigWrite(onTarget(writeConfigScript(applyEdge(read.config, { appId, routes }), read.etag)).output) }
    }
    const files = parseReleaseFiles(onTarget(releaseFilesScript(`${WIDGETS}/current`)).output)
    if (!files.includes(CHUNK) || !files.includes('LeadForm.js'))
      return fail(`the release's files read off the target as ${JSON.stringify(files)}`, '')
    const widgets = { domain: 'widgets.test', path: WIDGETS, files }
    for (const [appId, web, api, port, w] of [['one', 'one.test', null], ['two', 'app.test', 'api.test', UPSTREAM, widgets], ['dead', 'dead.test', null, DEAD]]) {
      const { result } = push(appId, web, api, port, w)
      if (!result.ok) return fail(`Caddy refused the routes for ${appId}`, result.error ?? 'a 412 with nothing else writing')
    }
    if (code('blog.test', '/') !== '200')
      return fail('writing the routes dropped the route Outpost had made', headers('blog.test', '/'))
    if (onTarget(guardProbeScript('one')).output.trim() !== '200' || onTarget(guardProbeScript('nobody')).output.trim() === '200')
      return fail('the guard probe does not tell an app with a guard from one without', '')
    log('  ✓ the routes load beside Outpost\'s, and the guard is found by id')

    // ── the read is compared, not trusted ─────────────────
    const stale = parseConfigRead(onTarget(readConfigScript()).output)
    push('one', 'one.test', null)
    const late = parseConfigWrite(onTarget(writeConfigScript(stale.config, stale.etag)).output)
    if (!late.stale)
      return fail(`a write over a read another write had moved was not refused — it answered ${JSON.stringify(late)}`, '')
    try {
      applyEdge(parseConfigRead(onTarget(readConfigScript()).output).config,
        { appId: 'thief', routes: edgeRoutes({ appId: 'thief', serverPath: SERVER_PATH, apiPort: UPSTREAM, web: { domain: 'blog.test' }, api: {} }) })
      return fail('a route claiming Outpost\'s hostname was merged', '')
    } catch (e) {
      if (!/already routed to fjs-blog/.test(e.message)) return fail('the claim was refused for the wrong reason', e.message)
    }
    log('  ✓ a stale write is a 412, and another route\'s hostname is refused')

    // ── serving ───────────────────────────────────────────
    if (code('one.test', '/') !== '200')
      return fail(`with no guard file the site answers ${code('one.test', '/')} and not 200`, headers('one.test', '/'))
    // The negative control for every 503 below.
    if (code('dead.test', '/api/health') !== '502')
      return fail(`with no guard file the dead upstream answers ${code('dead.test', '/api/health')} and not 502`, headers('dead.test', '/api/health'))
    log('  ✓ with no guard file the edge serves, and the proxy reaches for the upstream')

    // ── one origin ────────────────────────────────────────
    if (curl('one.test', '/api/orders?page=2') !== 'upstream:/api/orders?page=2')
      return fail(`under one origin the app receives ${JSON.stringify(curl('one.test', '/api/orders?page=2'))} for /api/orders?page=2 — its routes are registered under apiPrefix /api`, '')
    if (curl('one.test', '/ws') !== 'upstream:/ws')
      return fail(`under one origin /ws reaches the app as ${JSON.stringify(curl('one.test', '/ws'))}`, '')
    if (!/the app/.test(curl('one.test', '/orders/7')))
      return fail('under one origin a deep URL is not the SPA', curl('one.test', '/orders/7'))
    log('  ✓ one origin: the SPA, and /api/ and /ws reach the app with the path unchanged')

    // ── two origins ───────────────────────────────────────
    if (!/the app/.test(curl('app.test', '/api/orders')))
      return fail(`under two origins the web name proxies /api/orders — it answered ${JSON.stringify(curl('app.test', '/api/orders'))}`, '')
    if (curl('api.test', '/api/orders') !== 'upstream:/api/orders')
      return fail(`under two origins the API name answers ${JSON.stringify(curl('api.test', '/api/orders'))} for /api/orders`, '')
    if (curl('api.test', '/ws') !== 'upstream:/ws')
      return fail(`under two origins /ws on the API name reaches ${JSON.stringify(curl('api.test', '/ws'))}`, '')
    log('  ✓ two origins: the web name serves the SPA and proxies nothing, the API name proxies every path')

    // ── the widget origin ─────────────────────────────────
    // Each row is asked of the web name too: the SPA's route answering the same
    // request with CORS, or with no CSP, would mean the pair proves nothing.
    const from    = ['-H', 'Origin: https://customer.test']
    const entry   = curl('widgets.test', '/LeadForm.js', ['-D-', ...from])
    const header  = (h, name) => h.match(new RegExp(`^${name}:\\s*(.*?)\\s*$`, 'mi'))?.[1] ?? null
    if (!/^HTTP\/\S+ 200/.test(entry) || !/import\("\.\/assets/.test(entry))
      return fail('the widget origin does not serve the entry script', entry)
    if (header(entry, 'Access-Control-Allow-Origin') !== '*' || header(entry, 'X-Content-Type-Options') !== 'nosniff')
      return fail('the entry script carries no CORS — a lazy import() fails on the customer\'s page', entry)
    if (!/javascript/.test(header(entry, 'Content-Type') ?? ''))
      return fail(`the entry script is served as ${header(entry, 'Content-Type')} — a nosniff script with another type is refused`, entry)
    if (header(entry, 'Content-Security-Policy') !== null)
      return fail('the widget origin sends a CSP — it governs nothing but its own index', entry)
    const page = headers('app.test', '/')
    if (header(page, 'Content-Security-Policy') === null || header(page, 'Access-Control-Allow-Origin') !== null)
      return fail('the web name answers with no CSP or with CORS, so the widget rows above are not told apart from it', page)
    log('  ✓ the widget origin serves a script with CORS, nosniff and no CSP, beside a web name with a CSP and no CORS')

    if (header(entry, 'Cache-Control') !== ENTRY)
      return fail(`the entry script is cached as ${JSON.stringify(header(entry, 'Cache-Control'))}, not ${ENTRY} — a host page's <script src> is never updated`, entry)
    const chunk = headers('widgets.test', `/${CHUNK}`)
    if (cacheFor(CHUNK) === ENTRY || header(chunk, 'Cache-Control') !== cacheFor(CHUNK))
      return fail(`the hashed chunk is cached as ${JSON.stringify(header(chunk, 'Cache-Control'))}, not ${cacheFor(CHUNK)}`, chunk)
    if (header(chunk, 'Access-Control-Allow-Origin') !== '*')
      return fail('the hashed chunk carries no CORS — the entry\'s import() of it fails cross-origin', chunk)
    log('  ✓ the entry revalidates every five minutes and the hashed chunk is immutable, both with CORS')

    const pre = curl('widgets.test', '/LeadForm.js', ['-X', 'OPTIONS', '-D-', '-o', '/dev/null', ...from, '-H', 'Access-Control-Request-Method: GET'])
    if (!/^HTTP\/\S+ 204/.test(pre) || header(pre, 'Access-Control-Allow-Methods') === null)
      return fail('a preflight to the widget origin is not a 204 carrying the allowed methods', pre)
    if (code('widgets.test', '/Missing.js') !== '404')
      return fail(`a missing widget script answers ${code('widgets.test', '/Missing.js')} and not 404 — a 200 of HTML fails as a MIME error on someone else's site`, headers('widgets.test', '/Missing.js'))
    if (!/the app/.test(curl('app.test', '/Missing.js')))
      return fail('the web name does not fall back to the SPA, so the 404 above is not told apart from it', curl('app.test', '/Missing.js'))
    log('  ✓ a preflight is a 204, and a missing script is a 404 where the web name falls back to the SPA')

    // ── paused ────────────────────────────────────────────
    writeFileSync(join(srv, '.fli', 'paused'), '')

    if (code('one.test', '/') !== '503')
      return fail(`a paused app answers ${code('one.test', '/')} at the root and not 503`, headers('one.test', '/'))
    if (code('one.test', '/orders/123') !== '503')
      return fail(`a paused app answers ${code('one.test', '/orders/123')} on a deep URL and not 503`, headers('one.test', '/orders/123'))
    // 502 became 503, so the guard short-circuits before the proxy rather than beside it.
    if (code('dead.test', '/api/health') !== '503')
      return fail(`a paused app answers ${code('dead.test', '/api/health')} through the proxy and not 503`, headers('dead.test', '/api/health'))
    if (code('app.test', '/') !== '503' || code('api.test', '/api/orders') !== '503')
      return fail(`under two origins a paused app answers ${code('app.test', '/')} on the web name and ${code('api.test', '/api/orders')} on the API name, not 503 on both`, '')
    if (code('blog.test', '/') !== '200')
      return fail('pausing an fli app paused the Outpost app beside it', headers('blog.test', '/'))
    log('  ✓ a paused app refuses the site, a deep URL and the API — on both names of a split app, and nothing else on the machine')

    // ── what the refusal carries ──────────────────────────
    const h = headers('one.test', '/')
    if (!/^Retry-After:/mi.test(h))
      return fail('the refusal carries no Retry-After — a 503 without one takes the app out of a search index', h)
    if (!/^Cache-Control:\s*no-store/mi.test(h))
      return fail('the refusal is cacheable — a client can be stuck on it after the app is back', h)
    if (!/Back shortly/.test(curl('one.test', '/')))
      return fail('the refusal does not serve the maintenance page', curl('one.test', '/').slice(0, 400))
    log('  ✓ the refusal is a 503 carrying Retry-After, no-store, and the page the app owns')

    // ── unpaused ──────────────────────────────────────────
    rmSync(join(srv, '.fli', 'paused'))
    if (code('one.test', '/') !== '200')
      return fail(`after the guard file is gone the site answers ${code('one.test', '/')} and not 200`, headers('one.test', '/'))
    if (code('dead.test', '/api/health') !== '502')
      return fail(`after the guard file is gone the proxy answers ${code('dead.test', '/api/health')} and not 502`, headers('dead.test', '/api/health'))
    if (curl('api.test', '/api/orders') !== 'upstream:/api/orders')
      return fail(`after the guard file is gone the API name answers ${JSON.stringify(curl('api.test', '/api/orders'))}`, '')
    log('  ✓ removing the file serves again, with no reload')

    // ── per-app access logs ───────────────────────────────
    const logs = exec('docker', ['exec', name, 'ls', '/var/log/caddy'], { verbose: false }).output.split('\n')
    const want = ['fli-one.access.log', 'fli-two.access.log', 'fli-two-api.access.log', 'fli-two-widgets.access.log']
    if (!want.every(f => logs.includes(f)))
      return fail(`the routes do not each write an access log of their own — found ${JSON.stringify(logs.filter(Boolean))}`, '')
    log('  ✓ each app logs to a file of its own')

    return { findings, skipped: null }
  } finally {
    stop()
    if (!keep) removeWork(work, log)
  }
}

// ─── pauseQueueCycle ─────────────────────────────────────
// FJS-D262's crossing: the script `_steps-pause/03b-queues-pause` sends, against
// a real container with a real Caravan worker claiming inside it.
//
// **Every unit test on either side passes with the crossing broken.** Caravan's
// bin is tested by spawning it on a developer's machine with `--pid` narrowing
// the search, and the cli's verdict by feeding it JSON somebody typed. Neither
// can say that `docker exec -w /app` finds the bin at the path the script names,
// that the /proc search inside a container finds the ONE database the app has
// open with no `--pid` at all, or that what comes back through two shells still
// parses. The worker opens `/data/jobs.db` — not Caravan's default path — because
// a default that happened to match is the answer a guessed path would give too.
//
// No image build and no app: `oven/bun` with Caravan's and toolbelt's source
// mounted where an installed app has them. The worker writes a file per job, and
// every pending assertion is paired with a job that DID run, since a worker that
// never claimed would satisfy the pause on its own.
//
// Returns { findings, skipped } like its siblings.

export function pauseQueueCycle({ keep = false, verbose = false, log = console.log } = {}) {
  const findings = []
  const fail     = (message, output) => { findings.push({ message, output }); return { findings, skipped: null } }

  if (exec('docker', ['version', '--format', '{{.Server.Version}}'], { verbose: false }).status !== 0)
    return { findings, skipped: 'no Docker daemon — the queue half needs a real container' }

  const base  = ciWorkBase(log)
  const work  = workDir('fjs-queues-', base)
  const name  = `fjsqueues${process.pid}`
  const data  = join(work, 'data')
  const IMAGE = 'oven/bun:1-slim'

  const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const until = (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; wait(50) } return fn() }
  const ran   = (n) => existsSync(join(data, `ran-${n}`))
  const sh    = (script) => exec('sh', ['-s'], { input: script, verbose: false }).output
  const stop  = () => exec('docker', ['rm', '-f', name], { verbose: false })

  const dispatch = (n) => exec('docker', ['exec', '-w', '/app', name, 'bun', '/app/dispatch.ts', String(n)], { verbose: false })

  try {
    mkdirSync(join(work, 'app'), { recursive: true })
    mkdirSync(data, { recursive: true })
    writeFileSync(join(work, 'app', 'worker.ts'), `import { caravan } from '@frontierjs/caravan'
const jobs = caravan({ db: '/data/jobs.db', pollInterval: 50, cleanupAfter: 0, queues: { mail: { concurrency: 1 } } })
jobs.handle('send', async ({ data }: { data: { n: number } }) => { await Bun.write('/data/ran-' + data.n, 'x') }, { queue: 'mail' })
await jobs.start()
await Bun.write('/data/ready', 'x')
setInterval(() => {}, 1 << 30)
`)
    writeFileSync(join(work, 'app', 'dispatch.ts'), `import { caravan } from '@frontierjs/caravan'
const jobs = caravan({ db: '/data/jobs.db' })
await jobs.dispatch('send', { n: Number(process.argv[2]) }, { queue: 'mail' })
await jobs.stop()
`)

    // Copied into the work dir rather than mounted from ROOT: ciWorkBase picked
    // a base the daemon can read, and a checkout it cannot (snap Docker, a clone
    // in /tmp) mounts as empty directories, so the worker died on a missing
    // module reported as never ready (`FJS-1365`).
    const staged = join(work, 'packages')
    for (const p of ['caravan/src', 'caravan/bin', 'caravan/package.json', 'toolbelt/src', 'toolbelt/package.json'])
      cpSync(join(ROOT, 'packages', p), join(staged, p), { recursive: true })
    const pkg = (p) => join(staged, p)
    const mounts = [
      [pkg('caravan/src'),           '/app/node_modules/@frontierjs/caravan/src'],
      [pkg('caravan/bin'),           '/app/node_modules/@frontierjs/caravan/bin'],
      [pkg('caravan/package.json'),  '/app/node_modules/@frontierjs/caravan/package.json'],
      [pkg('toolbelt/src'),          '/app/node_modules/@frontierjs/toolbelt/src'],
      [pkg('toolbelt/package.json'), '/app/node_modules/@frontierjs/toolbelt/package.json'],
      [join(work, 'app', 'worker.ts'),   '/app/worker.ts'],
      [join(work, 'app', 'dispatch.ts'), '/app/dispatch.ts'],
    ].flatMap(([from, to]) => ['-v', `${from}:${to}:ro`])

    stop()
    const started = exec('docker', ['run', '-d', '--name', name, '-w', '/app', ...mounts, '-v', `${data}:/data`, IMAGE, 'bun', '/app/worker.ts'], { verbose })
    if (started.status !== 0) return fail('the worker container did not start', started.output)
    if (!until(() => existsSync(join(data, 'ready')), 60_000))
      return fail('the Caravan worker never reported ready', exec('docker', ['logs', name], { verbose: false }).output)

    // ── the control: a job runs before anything is paused ─
    const first = dispatch(0)
    if (first.status !== 0) return fail('dispatching a job inside the container failed', first.output)
    if (!until(() => ran(0), 10_000))
      return fail('a job dispatched before the pause never ran — the worker claims nothing, so nothing below means anything',
                  exec('docker', ['logs', name], { verbose: false }).output)
    log('  ✓ the worker claims a job with nothing paused')

    // ── the pause, sent the way the step sends it ─────────
    const pauseOut = sh(queueScript({ container: name, verb: 'drain', actor: 'ci', reason: 'fli deploy:pause ci' }))
    const paused   = queueVerdict({ kind: 'pause', output: pauseOut })
    if (paused.level !== 'ok')
      return fail(`the drain answered ${paused.level}: ${paused.lines.join(' · ')}`, pauseOut)
    const answer = JSON.parse(pauseOut.trim().split('\n').reverse().find(l => l.startsWith('{')))
    if (answer.source !== 'open' || answer.db !== '/data/jobs.db')
      return fail(`the bin chose ${answer.db} (${answer.source}) rather than the database the worker has open`, pauseOut)
    if (answer.liveInstances < 1)
      return fail('the bin found the worker\'s database and counted nobody heartbeating on it', pauseOut)
    log('  ✓ the bin finds the database the app opened at its own path, with no --db')

    dispatch(1)
    wait(1_000)
    if (ran(1)) return fail('a job dispatched while every queue was paused ran anyway', pauseOut)

    const edgeView = queueStateLine({ output: sh(queueScript({ container: name, verb: 'state' })), edgePaused: true })
    if (edgeView.drift || !/every queue paused/.test(edgeView.text))
      return fail(`deploy:status would print "${edgeView.text}" for a drained app`, edgeView.text)
    log('  ✓ a job dispatched while paused waits, and the status line says why')

    // ── what a swap would throw away (FJS-1095) ───────────
    // The worker's database is mounted at /data. Graded as if the deploy's volume
    // were /db it is a paused queue inside the container, which 05b refuses; graded
    // against /data it is on the volume and silent. The pair, on one real answer.
    const stateOut = sh(queueScript({ container: name, verb: 'state' }))
    const offVol   = jobsVolumeVerdict({ output: stateOut, volume: '/db' })
    const onVol    = jobsVolumeVerdict({ output: stateOut, volume: '/data' })
    if (offVol.level !== 'fail')
      return fail(`a paused jobs database outside the volume reads as ${offVol.level}, not a refusal`, stateOut)
    if (onVol.level !== 'ok')
      return fail(`a paused jobs database ON the volume reads as ${onVol.level}: ${onVol.lines.join(' · ')}`, stateOut)
    log('  ✓ a pause on a jobs database outside the volume refuses the swap; on the volume it does not')

    // ── the unpause ───────────────────────────────────────
    const resumeOut = sh(queueScript({ container: name, verb: 'resume', actor: 'ci' }))
    const resumed   = queueVerdict({ kind: 'unpause', output: resumeOut })
    if (resumed.level !== 'ok' || !resumed.lines.some(l => /resumed/.test(l)))
      return fail(`the resume answered ${resumed.level}: ${resumed.lines.join(' · ')}`, resumeOut)
    if (!until(() => ran(1), 10_000))
      return fail('the job held by the pause did not run after the resume', resumeOut)
    log('  ✓ resuming runs the job the pause held')

    // ── nothing to ask ────────────────────────────────────
    const gone = queueVerdict({ kind: 'pause', output: sh(queueScript({ container: `${name}-absent`, verb: 'drain', actor: 'ci' })) })
    if (gone.level !== 'warn' || !/no container/.test(gone.lines.join()))
      return fail(`a container that does not exist reads as ${gone.level}: ${gone.lines.join(' · ')}`)
    log('  ✓ a container that is not running is said so, not failed')

    return { findings, skipped: null }
  } finally {
    stop()
    if (!keep) removeWork(work, log)
  }
}
