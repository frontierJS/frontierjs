#!/usr/bin/env node
// ============================================================
// Workspace CI runner — the whole of FJS-009 that is not a YAML file
//
//   node scripts/ci.mjs              # everything: hygiene, snapshots, coverage, typecheck, tests
//   node scripts/ci.mjs --fast       # everything except the test suites (the pre-push tier)
//   node scripts/ci.mjs --tests-only # just the suites
//   node scripts/ci.mjs --update     # write ratchet improvements back to ci-allowances.json
//
// Provider-independent on purpose. A GitHub workflow, a git hook and a person
// at a terminal all run this same file, so moving off GitHub costs a delete.
//
// It does four things that `bun run --filter '*' test` cannot:
//
//   1. A package with no `test` script is a FAILURE, not a silent pass. Three
//      packages were invisible to the aggregate scripts and nothing said so;
//      a skipped package and a green one printed the same thing.
//   2. A source file that .gitignore hides is a FAILURE. `build/` in .gitignore
//      hid 20 files of Sierra's build pipeline — every suite green, a fresh
//      clone with no prerenderer.
//   3. A RAISED typecheck baseline is a failure (Invariant 14). The ratchet was
//      honor-system; nothing enforced the direction.
//   4. A known-failing suite is named, so a NEW failure is loud. One package
//      failing today makes the aggregate exit 1 forever, which trains everyone
//      to ignore the exit code.
//   5. A committed snapshot that no longer matches its source is a FAILURE.
//      Gates and row policies are enforced below the API, so a gate that moved
//      is invisible to every suite until production refuses someone; emitted
//      column names are what an app's hand-written SQL binds to. Each snapshot
//      names its own generator, so the phase never carries a list.
//   6. An app scaffolded against the PACKED working tree must install and
//      build. No suite can ask this: an app in this repo resolves sierra to
//      packages/sierra/, never a node_modules path, so the code that only runs
//      for an installed app runs nowhere here. FJS-251 shipped that way.
//   7. What this branch did to WHO MAY DO WHAT is printed. The only phase that
//      reports rather than judges, and the only one a person is meant to read
//      every time: access is declared in the seed, so the difference between two
//      branches is computable — which is not true of a framework whose
//      authorization lives in handlers.
//
// Every allowance lives in scripts/ci-allowances.json, keyed by name with a
// reason, so widening the net is a diff and narrowing it is automatic.
// ============================================================

import { spawn, spawnSync }                from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdtempSync, mkdirSync } from 'node:fs'
import { join, dirname, relative, basename, resolve } from 'node:path'
import { fileURLToPath }                   from 'node:url'
import { tmpdir, availableParallelism }    from 'node:os'
import { stripVTControlCharacters }        from 'node:util'

// The SAME module `fli check` runs against a client app. Imported by relative
// path rather than reimplemented, because a framework that breaks its own stated
// rules is worse than one that never stated them — and the way that happens is
// two copies where only one of them is ever re-derived.
import { runChecks, blindSkips, findApps, formatFindings, readBaseline, gradeBaseline } from '../packages/cli/core/checks.js'
import { checkSnapshots }                      from '../packages/cli/core/snapshots.js'
import { catchFindings, catchCounts, CATCH_RULE } from '../packages/cli/core/catches.js'
import { runRegisterCheck, RULES as REGISTER_RULES } from '../packages/cli/core/register-check.js'
import { FJS_PACKAGES, APP_DEV_DEPS, FJS_TRANSITIVE } from '../packages/cli/core/app-config.js'
import { openRunLog, parseCounts, failureExcerpt } from '../packages/cli/core/ci-log.js'
import { membersTouched, parseShard, shardOf } from '../packages/cli/core/ci-plan.js'
import { runtimeClosure, gradeAdvisories }     from '../packages/cli/core/advisories.js'
import { findChrome }                          from '../packages/mesa/src/drive.js'
import { compare as benchCompare, format as benchFormat } from './bench-ab.mjs'

// Packs the working tree and builds a scaffolded app against it. Its own file
// because the mechanism needs more explaining than the phase does.
import { scaffoldAndBuild, scaffoldAndDeploy, deployJournalCycle, pauseEdgeCycle, pauseQueueCycle, daemonBlindHint, ciWorkBase, portFree } from './scaffold-build.mjs'
import { fenceThisProcess }                  from '../packages/cli/core/bun-fence.js'
import { workspaceMembers, isConnector as isConnectorMember } from '../packages/cli/core/workspace-members.js'
import { readPin, findCopies }                from '../packages/cli/core/bun-pin.js'
import { sourceBytes, kb }                   from './package-size.mjs'

// The deploy and tutor phases scaffold with `--source local`, which `bun link`s
// this tree's packages; unfenced, a run in any clone re-points the machine's
// global `fli` and every `@frontierjs/*` link into that clone (FJS-1364).
fenceThisProcess()

const ROOT       = resolveRoot()
const ALLOWANCES = join(ROOT, 'scripts', 'ci-allowances.json')
const LAST_FILE  = join(ROOT, '.cache', 'ci-last.txt')
// A narrowed run writes its own file: written over ci-last.txt, a one-phase
// rerun erased the full run's notes, which were the only list of them.
const PARTIAL_FILE = join(ROOT, '.cache', 'ci-last-partial.txt')

const args      = process.argv.slice(2)
const fast      = args.includes('--fast')
const testsOnly = args.includes('--tests-only')
const changedOnly = args.includes('--changed')
const update    = args.includes('--update')
const verbose   = args.includes('--verbose')
const baseRef   = readFlag(args, '--base-ref') ?? process.env.FRONTIER_CI_BASE_REF ?? 'origin/main'
// Narrows the typecheck and test phases to the packages named. Coverage and
// hygiene are repo-wide questions and ignore it. Repeatable: a release retry
// reruns every suite that failed in one run (`retryPlan` in core/ci-log.js).
const only      = args.reduce((out, a, i) =>
  a === '--only' && args[i + 1] ? [...out, args[i + 1]] : out, [])
// Repeatable: `--phase deploy --phase tutor`.
const wantedPhases = args.reduce((out, a, i) =>
  a === '--phase' && args[i + 1] ? [...out, args[i + 1]] : out, [])
const skippedPhases = args.reduce((out, a, i) =>
  a === '--skip' && args[i + 1] ? [...out, args[i + 1]] : out, [])
const shardText = readFlag(args, '--shard')
const shard     = parseShard(shardText)

// ─── the argv contract ──────────────────────────────────────
// Every flag this file reads, and the only list of them. A flag takes a value
// or it does not, which is the half `readFlag` cannot state: without it the
// refusal below reads `origin/main` as an unknown flag.
const FLAGS = {
  '--fast':       false,
  '--tests-only': false,
  '--changed':    false,
  '--update':     false,
  '--verbose':    false,
  '--help':       false,
  '-h':           false,
  '--base-ref':   true,
  '--only':       true,
  '--phase':      true,
  '--skip':       true,
  '--shard':      true,
}

// An unrecognized flag used to be ignored, and `--help` was one of them: asking
// this file what it does started a fifteen-minute run that touches Docker. A
// typo in `--phase` is the same shape one step further on, where the run is
// green and graded nothing.
for (let i = 0; i < args.length; i++) {
  const a = args[i]
  if (!a.startsWith('-')) continue
  if (!(a in FLAGS)) {
    console.error(`[ci] ${a} — no such flag. One of: ${Object.keys(FLAGS).join(' ')}`)
    process.exit(2)
  }
  if (FLAGS[a]) i++   // its value, which is not a flag
}
if (args.includes('--shard') && !shard) {
  console.error(`[ci] --shard ${shardText ?? ''} — it is one share of how many, such as 2/4`)
  process.exit(2)
}


// The phase list is read off the table rather than written out, so a phase
// added to the run is a phase this prints. What each one FAILS ON is
// `docs/CI.md`, and is not restated here.
function usage() {
  const tier = n => FULL_ONLY.has(n) ? 'full' : 'fast'
  const width = Math.max(...Object.keys(PHASES).map(n => n.length))
  console.log(`
The whole of CI, and not a GitHub feature — .github/workflows/ci.yml calls this
file and nothing else, so it runs identically on a laptop.

  bun run ci                      every phase
  bun run ci:fast                 the fast tier — the pre-push gate
  bun run ci -- --changed         the quick run — the fast tier, and the suites of changed packages
  bun run ci -- --only litestone  narrow typecheck and tests to one package
  bun run ci -- --phase snapshots one phase, named

  fli ci ...                      the same thing, from anywhere in the workspace

Flags
  --fast              skip the full tier
  --tests-only        the suites alone
  --changed           the fast tier, then the suites of the packages that changed
                      against --base-ref; what GitHub runs on a push
  --skip <name>       every phase but this one, repeatable
  --shard <i/n>       one share of the suites, so several machines split them
  --phase <name>      one phase, repeatable; run in the table's order, never
                      the order typed — scaffold packs what deploy installs
  --only <pkg>        narrow typecheck and tests, repeatable; hygiene and
                      coverage are repo-wide questions and ignore it
  --base-ref <ref>    what access, snapshots and perf compare against (origin/main)
  --update            write ratchet improvements back to ci-allowances.json
  --verbose           full child output
  --help, -h          this

Phases, in the order a full run does them
${Object.keys(PHASES).map(n => `  ${n.padEnd(width)}  ${tier(n)}`).join('\n')}

What fails each one: docs/CI.md.
The last run's summary, failures and their output: .cache/ci-last.txt;
a run narrowed by --phase, --skip, --only, --changed or --tests-only writes .cache/ci-last-partial.txt.
Every run, live, phase by phase: .cache/ci-runs/ — the ci panel in fli gui.
Every allowance is a named entry with a reason in scripts/ci-allowances.json.
`.trim())
}

// A suite that hangs is the one failure mode that costs more than the bug.
// css drives a real Chrome and litestone applies migrations, so the ceiling is
// generous; it exists to end a hang, not to police a slow suite.
const TIMEOUT_MS = Number(process.env.FRONTIER_CI_TIMEOUT_MS ?? 15 * 60 * 1000)

// `git ls-files --others --ignored` lists every file under node_modules —
// 8090 lines here, well past spawnSync's 1MB default, where it fails with
// ENOBUFS and a null status. A helper that treated that as "no output" reported
// a clean hygiene phase over a repo it had never read.
const MAX_BUFFER = 64 * 1024 * 1024

// How many packages typecheck and tests run at once. A suite is often several
// processes of its own (vitest workers, a Chrome, a server), so a third of the
// cores rather than all of them; `FRONTIER_CI_LANES=1` is the serial run.
const LANES = Number(process.env.FRONTIER_CI_LANES ?? Math.max(1, Math.floor(availableParallelism() / 3)))

const allowances = loadAllowances()
const problems   = []   // fatal — sets the exit code
const notes      = []   // worth saying, does not fail the run
const outcomes   = []   // one per phase run, for the closing summary

let _dirs = null        // workspaceDirs() memo — declared here so the phases,
                        // which run at module top level, are not in its TDZ

const started = Date.now()

// `.cache/ci-runs/` — what `fli gui` reads to show the run while it happens.
// Opened in main() so `--help` writes nothing.
let runLog       = { emit() {} }
let currentPhase = null
let lastFile     = LAST_FILE

// Called from the very bottom of the file. Function declarations hoist and
// `const` does not, so running the phases from up here puts every helper
// constant below them in its temporal dead zone — which throws at the first
// one that is not a function.
// Every phase by name, in the order a full run does them. Declared as a table
// rather than only as a call sequence so `--phase` can name one: chasing a red
// deploy through a twenty-minute run to reach a three-minute phase is how people
// learn to stop running CI at all.
const PHASES = {
  hygiene, lint, structure, registers, snapshots, access, coverage,
  registry, advisories, scaffold, typecheck, deploy, mutate, tutor, perf, tests, conduits,
}

// Which tier a phase belongs to, and the ONLY statement of it. The order above
// and the tier here are what `main()` and `--help` both read, so a phase cannot
// be added to the run and left out of the printed list, or described in help as
// something the tier it is in does not do.
const FULL_ONLY = new Set(['deploy', 'mutate', 'tutor', 'perf', 'tests', 'conduits'])

async function main() {
  if (args.includes('--help') || args.includes('-h')) { usage(); return }

  // Refused by name rather than silently running nothing — a typo that
  // reports a green build is worse than no flag at all.
  const unknown = [...wantedPhases, ...skippedPhases].filter(p => !(p in PHASES))
  if (unknown.length) {
    console.error(`[ci] ${unknown.join(', ')} — no such phase. One of: ${Object.keys(PHASES).join(' ')}`)
    process.exit(2)
  }

  if (wantedPhases.length) {
    // Run in the table's order, never the order they were typed: the phases are
    // not independent — `scaffold` packs what `deploy` then installs.
    const planned = Object.keys(PHASES).filter(name => wantedPhases.includes(name))
    startRunLog(planned, 'partial')
    for (const name of planned) await runPhase(name)
    report()
    return
  }

  const planned = Object.keys(PHASES).filter(name =>
    !skippedPhases.includes(name) &&
    !(testsOnly && name !== 'tests' && name !== 'conduits') &&
    !(fast && FULL_ONLY.has(name)) &&
    !(changedOnly && FULL_ONLY.has(name) && name !== 'tests' && name !== 'conduits'))
  // A release reads `full` as every suite green, so anything narrower says partial.
  const isPartial = only.length || changedOnly || shard || skippedPhases.length
  startRunLog(planned, isPartial ? 'partial' : testsOnly ? 'tests-only' : fast ? 'fast' : 'full')
  for (const name of planned) await runPhase(name)
  report()
}

function startRunLog(phases, scope) {
  if (scope === 'partial' || scope === 'tests-only') lastFile = PARTIAL_FILE
  const commit = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim() || null
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: ROOT, encoding: 'utf8', maxBuffer: MAX_BUFFER })
  runLog = openRunLog(ROOT, {
    commit, dirty: status.status === 0 ? status.stdout.trim() !== '' : null,
    argv: args, scope, only: only.length ? only.join(' ') : null, phases,
  })
}

async function runPhase(name) {
  const t0   = Date.now()
  const from = problems.length
  currentPhase = name
  runLog.emit('phase', { name })
  const warned = warnings
  await PHASES[name]()
  runLog.emit('phase-end', { name, ms: Date.now() - t0, ok: problems.length === from })
  outcomes.push({ name, ms: Date.now() - t0, failed: problems.slice(from), warned: warnings - warned })
}

// Something long is about to start. The step that answers it carries the same
// key, which is how the page knows it is no longer running.
function begin(key) {
  runLog.emit('begin', { phase: currentPhase, key })
}

// ─── phase 1 · hygiene ──────────────────────────────────────
// Everything here is about the difference between THIS working copy and a
// fresh clone. Both incidents this catches were invisible on the machine that
// created them and total on every other one.

function hygiene() {
  phase('hygiene')

  const ignoredSource = git(['ls-files', '--others', '--ignored', '--exclude-standard'])
    .split('\n')
    .filter(Boolean)
    .filter(isSourcePath)

  // Allowed by the RULE that hides a file, not by the file. One `routes.build.js`
  // line covers every app a build runs in, and a file-keyed list failed once per
  // new app for a rule somebody had already judged. What went wrong with
  // `build/` was a rule broader than its author meant, so the rule is the thing
  // a reviewer has to name.
  const allowed = allowances.generatedIgnored ?? {}
  const byRule  = new Map()
  for (const [path, rule] of ignoringRules(ignoredSource)) {
    if (rule in allowed) continue
    byRule.set(rule, [...(byRule.get(rule) ?? []), path])
  }

  for (const [rule, paths] of byRule) {
    fail(
      `.gitignore hides a source file: ${paths.slice(0, 3).join(', ')}${paths.length > 3 ? `, +${paths.length - 3} more` : ''}\n` +
      `      Hidden by the rule ${rule}. A fresh clone will not have it. If everything that rule\n` +
      `      matches is GENERATED, add "${rule}" to generatedIgnored in scripts/ci-allowances.json\n` +
      `      with the reason. If it is source, narrow the rule — \`build/\` once hid 20 files of\n` +
      `      Sierra's build pipeline with every suite green.`
    )
  }

  // Stale means the rule is gone from its file. Matching files are no test:
  // they are generated, so a fresh clone has none and would call every entry
  // stale the moment before a dev server writes them.
  for (const rule of Object.keys(allowed)) {
    const at      = rule.lastIndexOf(':')
    const source  = join(ROOT, rule.slice(0, at))
    const pattern = rule.slice(at + 1)
    const lines   = existsSync(source) ? readFileSync(source, 'utf8').split('\n').map(l => l.trim()) : []
    if (!lines.includes(pattern)) {
      note(`generatedIgnored allowance is stale — ${rule.slice(0, at)} no longer has the rule ${pattern}. Remove it.`)
    }
  }

  // Untracked-but-not-ignored files are absent from a fresh clone too, but
  // mid-edit scratch is normal on a developer's machine, so this only speaks up.
  const untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  if (untracked.length) {
    note(`${untracked.length} untracked file(s) — absent from a fresh clone: ${untracked.slice(0, 5).join(', ')}${untracked.length > 5 ? ', …' : ''}`)
  }

  if (!byRule.size) ok(`${ignoredSource.length} ignored source file(s), all accounted for`)

  searchableSource()
  substratePurity()
  strangerApps()
  oneBun()
}

// A copy left behind ships: the image and the fleet then run different Buns.
function oneBun() {
  const pin    = readPin(ROOT)
  const copies = findCopies(ROOT)
  const stale  = copies.filter(c => c.version !== pin)
  for (const c of stale) fail(`${c.path}:${c.line} names Bun ${c.version} and .bun-version says ${pin}. Run \`fli ws:bun ${pin}\`.`)
  if (!stale.length) ok(`${copies.length} copies of the Bun version match .bun-version (${pin})`)
}

// ─── phase 1a · searchable source ───────────────────────────
// The other way a source file goes missing, and the quieter one: a NUL byte
// anywhere in it makes grep, ripgrep and every tool that sniffs for binary skip
// the file entirely, without saying so. It compiles, it runs, its tests pass —
// and it answers no repo-wide search, so every audit and every survey of the
// tree is silently short by one file.
//
// Found by a survey that counted nine files importing `bun:sqlite` and missed
// the tenth: `litestone/src/testdb.js` held a literal NUL as a template-key
// separator. `packages/cli/core/proofs.js` held two more. Both wanted `'\\x00'`,
// which is the same byte at runtime and ordinary text on disk.
function searchableSource() {
  const tracked = git(['ls-files']).split('\n').filter(Boolean).filter(isSourcePath)
  const blind = []
  for (const path of tracked) {
    let buf
    try { buf = readFileSync(join(ROOT, path)) } catch { continue }
    if (buf.includes(0)) blind.push(path)
  }
  for (const path of blind) {
    fail(
      `a NUL byte makes this file invisible to search: ${path}\n` +
      `      grep and ripgrep treat it as binary and skip it with no message, so the file answers\n` +
      `      no repo-wide search. Write the byte as the escape '\\x00' — same value, ordinary text.`
    )
  }
  if (!blind.length) ok(`${tracked.length} source file(s) are searchable`)
  rgSeesSubPaths(tracked)
}

// ripgrep 13 matches `.gitignore`'s anchored `!packages/*/src/build/` against the
// path relative to where it WALKS, so `rg x packages/sierra/src` finds nothing in
// Sierra's build pipeline while `rg x .` from the root finds all of it. The root
// `.ignore` re-includes it for rg alone; a tracked file rg cannot list from its
// own `src/` is that file going missing again.
function rgSeesSubPaths(tracked) {
  const srcDirs = new Set(tracked.filter(p => /^packages\/[^/]+\/src\/build\//.test(p)).map(p => p.split('/').slice(0, 3).join('/')))
  if (!srcDirs.size) return
  const probe = spawnSync('rg', ['--version'], { encoding: 'utf8' })
  if (probe.error) return
  const missing = []
  for (const dir of srcDirs) {
    const listed = new Set(spawnSync('rg', ['--files', dir], { cwd: ROOT, encoding: 'utf8', maxBuffer: MAX_BUFFER }).stdout.split('\n'))
    for (const path of tracked) if (path.startsWith(`${dir}/`) && !listed.has(path)) missing.push(path)
  }
  if (missing.length) {
    fail(
      `rg walking a sub-path does not list a tracked source file: ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? `, +${missing.length - 3} more` : ''}\n` +
      `      \`rg x packages/sierra/src\` would skip it with no message. The root .ignore re-includes\n` +
      `      src/build/ for ripgrep; a new .gitignore rule hiding a src/ directory needs the same line there.`
    )
  } else ok(`rg lists every tracked file of ${srcDirs.size} src/ dir(s) with a build/ pipeline`)
}

// ─── phase 1b · substrate purity ────────────────────────────
// `FJS-D26` admits @frontierjs/toolbelt BELOW the dependency graph — litestone
// and mesa may import it, which Invariant 1 would otherwise forbid — and the
// whole of that argument is that the package depends on nothing and computes
// nothing it is not given. A dependency, a clock or a filesystem read makes the
// exemption unsafe, and no consumer's suite would fail: the import still works.
//
// So the rule is stated where it can break a build. It is deliberately blunt —
// a substrate file may import RELATIVELY and nowhere else, which catches a node
// builtin, a workspace sibling and a registry package in one test rather than
// three lists that go stale.

const SUBSTRATE = ['packages/toolbelt']

const AMBIENT = [
  [/\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)|\bperformance\.now\s*\(/, 'reads a clock'],
  [/\bMath\.random\s*\(|\bcrypto\.randomUUID\s*\(/,                    'is nondeterministic'],
  [/\bprocess\.[a-zA-Z]/,                                                'reads the environment'],
  [/\bfetch\s*\(|\bXMLHttpRequest\b/,                                   'talks to the network'],
  [/\brequire\s*\(|\bimport\s*\(/,                                     'loads a module at runtime'],
  [/\bglobalThis\.[a-zA-Z]|\bwindow\.[a-zA-Z]|\bdocument\.[a-zA-Z]/,      'reaches for a global'],
]

function substratePurity() {
  const ambientAllowed = []
  for (const pkg of SUBSTRATE) {
    const from = problems.length
    const manifestPath = join(ROOT, pkg, 'package.json')
    if (!existsSync(manifestPath)) {
      note(`substrate package ${pkg} is named in scripts/ci.mjs and does not exist. Remove it from SUBSTRATE.`)
      continue
    }

    const manifest = readJson(manifestPath)
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const names = Object.keys(manifest[field] ?? {})
      if (names.length) fail(
        `${pkg} declares ${field}: ${names.join(', ')}\n` +
        `      Substrate depends on nothing — that is what lets litestone and mesa import it\n` +
        `      without routing around Litestone ← Junction ← Sierra (FJS-D26). Either the\n` +
        `      dependency goes, or the ruling does.`
      )
    }

    const files = sourceFilesUnder(join(ROOT, pkg, 'src'))
    for (const file of files) {
      const rel  = relative(ROOT, file)
      const raw  = readFileSync(file, 'utf8')
      const code = stripStrings(stripComments(raw))

      // A declaration runs nothing, and a type-position import('./x.js') would
      // read as a runtime load. Its specifiers are still checked below.
      const declaration = file.endsWith('.d.ts')
      const allowed = (allowances.substrateAmbient ?? {})[rel] ?? {}
      for (const [pattern, why] of AMBIENT) {
        if (declaration || !pattern.test(code)) continue
        // Keyed by CAPABILITY, not by file. A kit allowed its entropy is not
        // thereby allowed a clock, a network call or a runtime import, which is
        // the version of this list that stops meaning anything.
        if (allowed[why]) { ambientAllowed.push(`${rel} ${why}`); continue }
        fail(
          `${rel} ${why}\n` +
          `      Every export in a substrate package computes from its arguments: same input, same\n` +
          `      output. Where that is the wrong shape — an id generator's job is a different answer\n` +
          `      each call — name the file and the capability under substrateAmbient in\n` +
          `      scripts/ci-allowances.json, with the reason (FJS-D306). The DEPENDENCY half of this\n` +
          `      rule has no allowance: depending on nothing is the license itself.`
        )
      }

      for (const spec of importSpecifiers(stripComments(raw))) {
        if (spec.startsWith('.')) continue
        fail(
          `${rel} imports '${spec}'\n` +
          `      A substrate file may only import relatively. A node builtin is I/O, a sibling is a\n` +
          `      workspace dependency, and either one costs the standing FJS-D26 granted.`
        )
      }
    }

    // An allowance that no longer describes the file is the way this list rots:
    // it reads as a standing exception for a capability nobody uses any more,
    // and the next person to add one copies it. Same rule generatedIgnored has.
    for (const [rel, caps] of Object.entries(allowances.substrateAmbient ?? {})) {
      if (!rel.startsWith(pkg + '/')) continue
      for (const why of Object.keys(caps)) {
        if (!ambientAllowed.includes(`${rel} ${why}`)) note(
          `substrateAmbient allowance is stale — ${rel} no longer ${why}. Remove the entry.`)
      }
    }

    // Only when the package IS clean: a summary that says so under three
    // failures reads as though the failures belong to something else.
    if (clean(from)) ok(
      `${pkg} — ${files.length} source file(s), no dependency` +
      (ambientAllowed.length ? `, ${ambientAllowed.length} named ambient allowance(s)` : ' and no ambient capability'))
  }
}

// Comments say what the code must NOT do ("no clock, no filesystem") and a
// string may hold an example, so the patterns run over neither — otherwise the
// rule fails on the paragraph explaining it. The import scan keeps the strings,
// because the specifier IS one; it only drops comments, where a doc block
// showing an example import is not an import.
// ─── phase 1c · stranger apps ───────────────────────────────
// Basecamp is the fleet's control plane and Workbench is one developer's
// machine (`IDEAS/workbench-package.md`). The split was adjudicated as a battery
// severable with one owner and one seam, and the seam is a signed call over the
// wire — never an import. An import either way would quietly rebuild the wing
// the shipped image used to carry, and no suite would fail: the path resolves.
// So the rule is stated where it can break a build, both directions, by path
// and by package name.

const STRANGERS = [['packages/basecamp', 'packages/workbench']]

function strangerApps() {
  for (const [a, b] of STRANGERS) {
    const from = problems.length
    const missing = [a, b].filter(pkg => !existsSync(join(ROOT, pkg, 'package.json')))
    if (missing.length) {
      note(`stranger app ${missing.join(' and ')} named in scripts/ci.mjs does not exist. Fix STRANGERS.`)
      continue
    }
    let scanned = 0
    for (const [me, other] of [[a, b], [b, a]]) {
      const otherName = readJson(join(ROOT, other, 'package.json')).name
      const otherDir  = basename(other)
      for (const file of appSourceFiles(join(ROOT, me))) {
        scanned++
        const rel = relative(ROOT, file)
        for (const spec of importSpecifiers(stripComments(readFileSync(file, 'utf8')))) {
          const byName = spec === otherName || spec.startsWith(otherName + '/')
          // Resolved, not matched by word: basecamp's own domain/workbench/ is not the other app.
          const byPath = spec.startsWith('.') && !relative(join(ROOT, other), resolve(dirname(file), spec)).startsWith('..')
          if (!byName && !byPath) continue
          fail(
            `${rel} imports '${spec}'\n` +
            `      ${basename(me)} and ${otherDir} are strangers: what crosses between them crosses as a\n` +
            `      signed call (FJS-D1188), never an import. Move the code to the side that owns it,\n` +
            `      or add the endpoint (IDEAS/workbench-package.md § Derived).`
          )
        }
      }
    }
    if (clean(from)) ok(`${basename(a)} and ${basename(b)} are strangers — ${scanned} source file(s), no import either way`)
  }
}

/** Every source file of an app, surfaces and db alike — never node_modules, never a build. */
function appSourceFiles(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...appSourceFiles(full))
    else if (/\.(js|mjs|ts|mesa)$/.test(entry.name)) out.push(full)
  }
  return out
}

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

function stripStrings(code) {
  return code
    .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``')
}

function importSpecifiers(code) {
  const out = []
  const re  = /\b(?:import|export)\b[^;\n]*?\bfrom\s*['"`]([^'"`]+)['"`]/g
  let m
  while ((m = re.exec(code))) out.push(m[1])
  return out
}

function sourceFilesUnder(dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFilesUnder(full))
    else if (/\.(js|mjs|ts)$/.test(entry.name)) out.push(full)
  }
  return out
}

// ─── phase 8 · advisories ───────────────────────────────────────────────────
// Dependency posture, decided the way everything else here is decided: a phase,
// not a bot (`IDEAS/tooling-decisions.md` 5). `fli npm:audit` has existed as a
// command for months and nothing ran it on any schedule; an external bot would
// have been this project's first check that cannot run on a laptop.
//
// **It is a comparison rather than a scan, which is the whole of its value.**
// `bun audit` answers what is ADVISED against, and almost all of it is dev
// tooling — a vitest advisory is not something an app installing this framework
// can be hurt by. What matters is whether an advised package is reachable from a
// PUBLISHED package's runtime `dependencies`, because that is the set every app
// installs. So the closure is walked from each publishable package's own
// directory, resolving the way node resolves — bun installs into `.bun/` with
// symlinks, so a path guess finds nothing and would report every advisory as
// dev-only.
//
// Its first run found `packages/mesa` declaring `happy-dom` as a runtime
// dependency, which carries two CRITICAL advisories, so every app installing
// mesa installs it. That is the class this exists for and no scan would have
// separated it from the eleven that do not ship.
//
// A shipping advisory FAILS; a dev-only one is a note. `bun audit` needs the
// network, so no answer is a named skip and `FRONTIER_CI_REQUIRE_AUDIT=1` makes that
// skip fatal — a check that quietly stops running is worse than one nobody
// wrote. An advisory that is known and accepted is a named entry with a reason
// under `knownAdvisories`, like every other allowance here.

function advisories() {
  const from = phase('advisories')

  const r = spawnSync('bun', ['audit', '--json'], {
    cwd: ROOT, encoding: 'utf8', shell: false, timeout: 120_000, maxBuffer: MAX_BUFFER,
  })

  let report = null
  try { report = JSON.parse((r.stdout ?? '').slice((r.stdout ?? '').indexOf('{'))) } catch { /* not JSON */ }

  if (!report || typeof report !== 'object') {
    const why = r.error ? `bun audit did not run — ${r.error.message}` : 'no answer from the advisory database'
    if (process.env.FRONTIER_CI_REQUIRE_AUDIT === '1') fail(`advisories phase skipped and FRONTIER_CI_REQUIRE_AUDIT=1 — ${why}`)
    else {
      note(`advisories phase SKIPPED — ${why}. Set FRONTIER_CI_REQUIRE_AUDIT=1 to make this a failure.`)
      warn(`skipped — ${why}`)
    }
    return
  }

  if (!Object.keys(report).length) { ok('nothing advised against'); return }

  const known  = allowances.knownAdvisories ?? {}
  const worst  = list => list.map(a => a.severity).sort(bySeverity)[0] ?? 'unknown'
  const graded = gradeAdvisories(report, runtimeClosure(ROOT, workspaceDirs()), known)

  for (const { name, at } of graded.known) {
    note(`${name}@${at} advised and shipping — known: ${known[name]}`)
    warn(`${name} (known)`)
  }

  for (const { name, at, list } of graded.shipping) {
    // The advisory names a PACKAGE; the closure resolved a VERSION. Both are
    // printed and neither is compared, because a range parser written here
    // would be a security judgement made by a regex. A name installed twice (a
    // current copy at runtime, an old one for a dev tool) needs a person.
    fail(
      `${name}@${at ?? '?'} — ${list.length} advisory(ies), worst ${worst(list)}: ${list[0].title}\n` +
      `      Vulnerable per the advisory: ${list.map(a => a.vulnerable_versions).join(' · ')}\n` +
      `      The runtime copy resolves to ${at}, and it is reachable from a PUBLISHED package's\n` +
      `      dependencies, so every app that installs this framework installs it. Upgrade it, move\n` +
      `      it to devDependencies if nothing at runtime needs it, or name it under knownAdvisories\n` +
      `      in scripts/ci-allowances.json with the reason. ${list[0].url}`
    )
  }

  // An entry is keyed by package name, so one left behind would excuse the
  // next advisory against that package with nobody looking.
  for (const name of graded.stale) fail(
    `knownAdvisories names ${name} and this run excused nothing by it — no advisory against it\n` +
    `      reaches a published runtime dependency. Remove the entry.`
  )

  if (graded.devOnly.length) {
    const counts = {}
    for (const { list } of graded.devOnly) for (const a of list) counts[a.severity] = (counts[a.severity] ?? 0) + 1
    const summary = Object.entries(counts).sort((a, b) => bySeverity(a[0], b[0]))
      .map(([sev, n]) => `${n} ${sev}`).join(', ')
    note(`${graded.devOnly.length} advised package(s) reach no published runtime dependency (${summary}): ` +
         graded.devOnly.map(a => a.name).join(', '))
  }

  // The count that matters is how many SHIP, and a known one still ships — a
  // summary that says "none" over three allowances is the phase lying about the
  // thing it exists to report.
  if (clean(from)) {
    const ships = graded.known.length
    ok(`${Object.keys(report).length} advised · ${ships} reach a published runtime dependency` +
       `${ships ? ' (all known)' : ''} · ${graded.devOnly.length} dev-only`)
  }
}

const SEVERITY = ['critical', 'high', 'moderate', 'low', 'info']
const bySeverity = (a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b)

// ─── phase 2 · structure ────────────────────────────────────
// The architecture rules, run over this repo's own apps and packages with the
// same engine `fli check` gives a client app. Nothing here is stylistic: every
// rule is silent when broken, which is the membership test.
//
// It found three things on its first run — a resource file named `leads.mesa`
// with three Resources in it, and an `index.html` whose comment mentioned the
// body tag, so the sierra example's production build shipped no JavaScript at
// all and had been doing so unnoticed.

function structure() {
  const from = phase('structure')

  const allow = allowances.structure ?? {}
  const apps  = findApps(ROOT)
  let  checked = 0
  let  blind   = 0

  // Errors carry their own detail rather than going to `notes`, which print at
  // the very bottom — a failure that says "see above" for lines that appear
  // below is how a run gets read as a mystery.
  const report = (label, result, base, baseline = null) => {
    checked += result.ran.length

    // An app's check-baseline.json is its ratchet and `fli check` exits 1 on a
    // rule above its ceiling; a CI that only counts errors passes the same tree.
    if (baseline?.present) {
      const grade = gradeBaseline(result, baseline)
      if (grade.regressions.length) fail(
        `${label} — ${grade.regressions.length} rule(s) above check-baseline.json\n` +
        grade.regressions.map(r => `    ${r.rule}: ${r.count} finding(s), baseline is ${r.ceiling}`).join('\n') + '\n' +
        `      Run \`fli check\` in ${label} for the findings; \`fli check --update\` only lowers a ceiling.`
      )
    }

    // An error-severity rule that could not run is not a rule with nothing to
    // grade; both leave zero findings, so only this line tells them apart.
    for (const s of blindSkips(result)) {
      blind++
      note(`${label} — rule \`${s.rule}\` (error) did NOT run: ${s.why}`)
    }

    const errors = result.findings.filter(f => f.severity === 'error')
    const warns  = result.findings.filter(f => f.severity !== 'error')

    if (errors.length) fail(
      `${label} — ${errors.length} architecture error(s)\n` +
      formatFindings(errors, base).map(l => `    ${l}`).join('\n') + '\n' +
      `      \`fli check\` runs these same rules against a client app; \`--list\` prints the table.\n` +
      `      A genuine exception is a named entry under "structure" in scripts/ci-allowances.json.`
    )
    // One line per rule: forty findings of one rule printed one per line is the
    // wall that hides the failures above it. The findings go to the file.
    // A rule within its check-baseline.json ceiling already has a written reason,
    // and printing it every run beside fresh findings made the two unreadable
    // apart — so the covered ones fold into a single line.
    const byRule = {}
    for (const f of warns) (byRule[f.rule] ??= []).push(f)
    const ceiling = (rule) => baseline?.present ? (baseline.counts[rule] ?? 0) : 0
    const covered = Object.entries(byRule).filter(([rule, list]) => list.length <= ceiling(rule))
    if (covered.length)
      note(`${label} · ${covered.reduce((n, [, list]) => n + list.length, 0)} baselined finding(s) across ` +
           `${covered.length} rule(s) · \`fli check\` in ${label} lists them`)
    for (const [rule, list] of Object.entries(byRule).filter(([rule, list]) => list.length > ceiling(rule)))
      note(`${label} ⚠ ${rule} — ${list.length} finding(s) · ${label === 'packages' ? `listed in ${relative(ROOT, lastFile)}` : `\`fli check\` in ${label} lists them`}`,
           formatFindings(list, base))
    for (const key of result.stale) {
      note(`structure allowance is stale — nothing under ${label} matches ${key}. Remove it.`)
    }
  }

  for (const app of apps) {
    const label = relative(ROOT, app) || '.'
    // The app's own `check-baseline.json` allowances (`FJS-D508`) count here as
    // they do under `fli check`; a CI run that read only this file's would fail
    // an app on what the app already answered.
    const baseline = readBaseline(app)
    report(label, runChecks({ root: app, allow: { ...baseline.allow, ...allow[label] } }), app, baseline)
  }

  // The catch rule is graded per package by catchCeilings, not as a warning
  // printed every run beside the findings that are new.
  const repo = runChecks({ root: ROOT, scope: 'repo', allow: allow['.'] ?? {} })
  report('packages', { ...repo, findings: repo.findings.filter(f => f.rule !== CATCH_RULE) }, ROOT)

  catchCeilings()
  sizeLimits()

  if (clean(from)) ok(`${apps.length} app(s), ${checked} rule run(s), no architecture errors` +
    (blind ? ` — ${blind} error rule(s) could not run, see notes` : ''))
}

// FJS-D2131: a package with more loose catches on its request or Data path than
// scripts/catch-baselines.json allows fails; one with fewer is a note until
// `--update` writes the new low, and `--update` never raises.
function catchCeilings() {
  const file     = join(ROOT, 'scripts', 'catch-baselines.json')
  const ceilings = readJson(file)
  const findings = catchFindings(ROOT)
  const counts   = catchCounts(findings)
  let lowered = false

  for (const [pkg, count] of Object.entries(counts)) {
    const ceiling = ceilings[pkg] ?? 0
    if (count > ceiling) {
      const sites = findings.filter(f => f.pkg === pkg).map(f => `    ${relative(ROOT, f.file)}:${f.line}  ${f.text.slice(0, 100)}`)
      fail(`${pkg} — ${count} catch(es) that name nothing and say nothing, above its ceiling of ${ceiling} in scripts/catch-baselines.json\n` +
        `      Test what was caught (instanceof, .name, a code) and rethrow the rest, or say in a comment why it is best-effort (FJS-D2131).\n` +
        '      `fli check --only catch-names-its-error` at the root lists every site.', sites.join('\n'))
    } else if (count < ceiling) {
      if (update) { ceilings[pkg] = count; lowered = true }
      else note(`${pkg} has ${count} loose catch(es), below its ceiling of ${ceiling} — \`node scripts/ci.mjs --phase structure --update\` writes the new low.`)
    }
  }
  if (lowered) writeFileSync(file, `${JSON.stringify(ceilings, null, 2)}\n`)
}

// A package nearing its limit in scripts/size-limits.json is a note, never a
// failure: the file exists so growth gets a pause and a diff, not a red run.
function sizeLimits() {
  const file = join(ROOT, 'scripts', 'size-limits.json')
  if (!existsSync(file)) return
  for (const [name, limit] of Object.entries(readJson(file)).filter(([k]) => !k.startsWith('//'))) {
    const dir = `packages/${name}`
    if (!existsSync(join(ROOT, dir))) {
      note(`size-limits.json names ${name} and ${dir} does not exist. Remove it.`)
      continue
    }
    const size = kb(sourceBytes(dir).bytes)
    if (size > limit) note(`${name} is ${size} KB of source, over its ${limit} KB limit in scripts/size-limits.json.`)
    else if (size >= limit * 0.9) note(`${name} is ${size} KB of source, within 10% of its ${limit} KB limit in scripts/size-limits.json.`)
  }
}

// ─── phase 3 · registers ────────────────────────────────────
// The three registers, graded against the rules they state about themselves.
// `ISSUES.md` says an id is never reused and that one resolves in exactly one
// place; `DECISIONS.md` says a ruling is cited by id. Every one of those was
// held up by attention alone, and the first run found three ids each naming two
// different defects — under a section heading that states the rule.
//
// The engine is `packages/cli/core/register-check.js`, the same module
// `fli register:check` gives a client app, for the same reason `checks.js` is
// shared: two implementations of one rule is how the halves drift.
//
// Errors fail. Warnings are counted per rule rather than listed, because 72
// unnamed rulings printed one per line is a wall that teaches everyone to skip
// the phase — and being thin is a legitimate place to be on the way somewhere.

function registers() {
  const from = phase('registers')

  // The engine refuses a root holding no register rather than grading it clean.
  // Reported as a phase failure and not a stack, because the thing to say is
  // which directory was read.
  let result
  try {
    result = runRegisterCheck({ root: ROOT })
  } catch (err) {
    fail(String(err.message))
    return
  }

  // A warning counts here too, now that every one of them is zero: `72 unnamed
  // rulings` was a backlog and a NEW one is a regression. A `noted` rule is the
  // exception and is reported instead — CI must not go red overnight on a
  // branch that changed nothing, nor on a backlog no edit can clear yet.
  const notedRules = new Set(REGISTER_RULES.filter(r => r.noted).map(r => r.id))
  const graded     = result.findings.filter(f => !notedRules.has(f.rule))

  if (graded.length) fail(
    `${graded.length} register finding(s)\n` +
    graded.map(f =>
      `    ${f.rule}  ${f.id ?? '—'}  ${f.message}\n` +
      `      ${f.file}${f.line ? `:${f.line}` : ''}${f.detail ? `  · ${f.detail}` : ''}`
    ).join('\n') + '\n' +
    `      \`fli register:check\` runs these same rules against a client app; \`--rules\` prints the table.`
  )

  for (const rule of REGISTER_RULES.filter(r => r.noted)) {
    const n = result.byRule[rule.id] ?? 0
    if (n) note(`registers ${rule.id} × ${n} — ${rule.what}. \`fli register:check\` lists them.`)
  }

  const { open, decisions, namedRulings, ideas } = result.counts
  if (clean(from)) ok(`${open} open · ${decisions} rulings (${namedRulings} named) · ${ideas} ideas, every register agrees with itself`)
}

// ─── phase 4 · snapshots ────────────────────────────────────
// A snapshot is a generated artefact committed beside its source, so a change
// nothing else in the repo can see arrives as a diff: the access rules enforced
// below the API, the DDL every hand-written statement binds to, the JSON Schema
// three packages validate against, a route table a rename moves, what a thrown
// value becomes. Each names the command that wrote it in its own header, and
// that command is rerun with `--check` from the file's own directory.
//
// The walk, the header parse, the argv restriction and the rerun all live in
// `packages/cli/core/snapshots.js` — the SAME module `fli test:snapshots` gives
// a client app, for the same reason `checks.js` is shared: a framework that
// publishes the generators and keeps the gate to itself has shipped half a
// feature, and two implementations of one rule is how the halves drift.
//
// What stays here is the half that is about THIS repo's history: a snapshot may
// be absent because an app never adopted one, and that is not a failure — but
// one that existed at the base ref and is gone now is.

async function snapshots() {
  const from = phase('snapshots')

  const { results, checked } = await checkSnapshots({ root: ROOT, timeoutMs: TIMEOUT_MS, maxBuffer: MAX_BUFFER })

  if (!checked) {
    note('no snapshot anywhere — `litestone access` and `litestone ddl` write one beside a schema')
  }

  for (const r of results) {
    if (r.ok) continue
    fail(
      `${r.file} ${r.error}` +
      (r.argv
        ? `\n      Run \`cd ${r.dir} && bunx ${r.argv.join(' ')}\` and read the diff before\n` +
          `      committing — a line that moved without a change you meant to make is a bug\n` +
          `      that ships.`
        : ''),
      { stdout: r.stdout, stderr: r.stderr },
      // Only a stale file: a generator that could not run fails the same way
      // after a regenerate, so a button would answer nothing.
      r.argv && !r.seeded && r.error === 'no longer matches its source'
        ? { fix: { kind: 'snapshot', file: r.file } }
        : {}
    )
  }

  checkSnapshotsRemoved(results.map(r => r.file))

  // Guarded on the whole phase — a green summary printed beside a red line is
  // how a failure gets read as noise.
  if (clean(from)) ok(`${checked} snapshot(s) current`)
}

// ─── a snapshot that stopped existing ───────────────────────
// Discovery is what keeps this phase free of a list, and it fails OPEN: delete a
// committed snapshot and the phase reports one fewer, in green. That is the same
// shape as a package with no `test` script — a skipped check and a passing one
// printing the same thing — which is the first thing this runner exists to
// refuse.
//
// So the expectation comes from the BASE REF rather than from a hand-kept
// registry: a snapshot tracked where this branch left main and absent now has to
// say so. Adding a kind still costs nothing; removing one costs a named entry in
// ci-allowances.json, which is where a deliberate removal belongs anyway.

function checkSnapshotsRemoved(present) {
  const ref = resolveRef(baseRef)
  if (!ref) {
    note(`snapshot removals not checked — \`${baseRef}\` does not resolve here. Pass --base-ref, or set FRONTIER_CI_BASE_REF.`)
    return
  }

  const before = git(['ls-tree', '-r', '--name-only', ref])
    .split('\n')
    .filter(p => /\.snapshot\.[^/]+$/.test(p))

  const now     = new Set(present)
  const allowed = allowances.removedSnapshots ?? {}

  // A `.snapshot.d.ts` is hand-written types for the generated `.snapshot.js` it
  // must be named beside, so no generator claims it; its sibling being checked
  // and the file still on disk is what present means for it.
  const typesOf = (path) => {
    const js = path.replace(/\.d\.ts$/, '.js')
    return js !== path && now.has(js) && existsSync(join(ROOT, path))
  }

  for (const path of before) {
    if (now.has(path) || typesOf(path)) continue
    if (path in allowed) continue
    fail(
      `${path} was a committed snapshot at ${ref} and is gone\n` +
      `      A generated artefact that stops existing takes its check with it, silently.\n` +
      `      Restore it, or add it to removedSnapshots in scripts/ci-allowances.json with\n` +
      `      the reason it is no longer generated.`
    )
  }

  // A stale allowance is an unenforced rule nobody knows is unenforced — the
  // same treatment `structure` gives its own exceptions.
  for (const path of Object.keys(allowed)) {
    if (now.has(path)) note(`removedSnapshots allowance is stale — ${path} exists again. Remove the entry.`)
  }
}

// ─── phase 5 · access ───────────────────────────────────────
// What did this branch do to who may do what.
//
// Every other phase here answers is-this-broken. This one answers a question a
// person has to read, because the framework can derive the answer and no
// reviewer can: `@@gate`, `@@allow`, `@guarded`, a field-level `@allow` and a
// transition gate are declared in the seed, so the difference between two
// branches is computable — where a framework whose authorization lives in
// handlers can only diff the handlers.
//
// It reports and does not fail, and that is the one deliberate exception to this
// runner's rule that a check either passes or fails. A branch that widens access
// is usually a branch doing its job — a new screen for a new role widens. Making
// it red would train everyone to ignore the phase, which is exactly the failure
// mode `knownTestFailures` exists to prevent one line up. The gate is
// `fli test:access --from <ref> --strict`, which belongs on the branch that
// deploys rather than on every push.
//
// It runs the SAME command a client app runs, through bunx, for the reason the
// snapshots phase does: a framework that publishes the generator and keeps the
// gate to itself has shipped half a feature.

function access() {
  const from = phase('access')

  const ref = resolveRef(baseRef)
  if (!ref) {
    note(`access not compared — \`${baseRef}\` does not resolve here. Pass --base-ref, or set FRONTIER_CI_BASE_REF.`)
    console.log(`  ${yellow(`⚠ no baseline — \`${baseRef}\` does not resolve here`)}`)
    return
  }

  const apps = findApps(ROOT).filter(app => existsSync(join(app, 'db', 'schema.lite')))
  let compared = 0

  for (const app of apps) {
    const label = relative(ROOT, app) || '.'
    const run   = spawnSync('bunx', ['litestone', 'access', '--schema', 'db/schema.lite', '--from', ref, '--json'], {
      cwd: app, encoding: 'utf8', shell: false, maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS,
      env: { ...process.env, CI: '1', FORCE_COLOR: '0' },
    })

    const result = parseJsonOr(run.stdout ?? '', null)
    if (!result) {
      // A phase that cannot run is not a phase that passed — the same rule the
      // snapshots phase applies to a snapshot naming no generator.
      fail(`${label} — could not compare the access surface against ${ref}\n` +
           `      Run \`cd ${label} && bunx litestone access --schema db/schema.lite --from ${ref}\`.`,
           { stdout: run.stdout ?? '', stderr: run.stderr ?? '' })
      continue
    }

    compared++

    if (!result.baseline.resolved) {
      note(`${label} access not compared — ${result.baseline.note}`)
      continue
    }
    if (result.verdict === 'unchanged') continue

    const mark = result.verdict === 'narrows' || result.verdict === 'new' ? ok : warn
    mark(`${label} — access ${result.verdict}: ` +
         `${result.counts.widens} widen · ${result.counts.unknown} undecidable · ${result.counts.narrows} narrow` +
         (result.counts.new ? ` · ${result.counts.new} new` : ''))

    // The access wording where the finding carries one: a new model's deploy
    // sentence is `N-1 never reads it`, and what it declares about access is
    // the half this phase exists to print.
    for (const f of result.findings)
      console.log(`      ${f.access.padEnd(8)} ${f.subject} — ${f.accessDetail ?? f.detail}`)
  }

  // Said out loud rather than inferred from silence: zero apps compared and zero
  // changes found print the same nothing otherwise.
  if (clean(from)) ok(`${compared} app(s) compared against ${ref.slice(0, 8)}`)
}

// ─── phase 6 · coverage ─────────────────────────────────────
// Skipped is not passed. The aggregate `--filter '*'` walks straight past a
// package with no `test` script and prints nothing at all about it.

function coverage() {
  const from = phase('coverage')

  const exempt  = allowances.exemptPackages ?? {}
  const missing = []

  for (const dir of workspaceDirs()) {
    const pkgPath = join(ROOT, dir, 'package.json')
    const pkg     = existsSync(pkgPath) ? readJson(pkgPath) : null
    const hasTest = Boolean(pkg?.scripts?.test)

    if (hasTest && dir in exempt) {
      fail(
        `${dir} is exempt in scripts/ci-allowances.json and now HAS a test script. ` +
        `Remove the exemption — an exemption that is not needed hides the next one that is.`
      )
      continue
    }
    if (!hasTest && !(dir in exempt)) {
      missing.push(dir)
      continue
    }
    // FJS-2762: a suite writes under $TMPDIR and much of it is never removed;
    // outside tmp-run.mjs that lands in /tmp, where nothing reaps it.
    if (hasTest && !/^node (\.\.\/)+scripts\/tmp-run\.mjs '/.test(pkg.scripts.test)) {
      fail(`${dir}'s \`test\` script does not run inside scripts/tmp-run.mjs — write it as node <path to>/scripts/tmp-run.mjs '<command>'.`)
    }
    if (pkg && !pkg.scripts?.typecheck && !(dir in exempt)) {
      note(`${dir} has no \`typecheck\` script — Invariant 14's ratchet cannot see it.`)
    }
  }

  for (const dir of missing) {
    fail(
      `${dir} has no \`test\` script and is not exempt.\n` +
      `      Give it one, or add it to exemptPackages in scripts/ci-allowances.json with the reason.`
    )
  }

  // FJS-026: the workspace glob is one level deep, so a package nested inside
  // another is uninstalled, untested and unrunnable — and says nothing.
  const members    = new Set(workspaceDirs())
  const nonMembers = allowances.nonMembers ?? {}
  for (const dir of nestedPackageDirs()) {
    if (members.has(dir) || dir in nonMembers) continue
    note(`${dir} has a package.json and is not a workspace member — uninstalled and untested (FJS-026).`)
  }
  for (const dir of Object.keys(nonMembers)) {
    if (members.has(dir)) {
      fail(`${dir} is listed in nonMembers and IS a workspace member now. Remove the entry.`)
    } else if (!existsSync(join(ROOT, dir, 'package.json'))) {
      note(`nonMembers allowance is stale — ${dir} has no package.json. Remove it.`)
    }
  }

  // Guarded on the whole phase, not just `missing` — a stale exemption is a
  // failure of this phase too, and a green summary printed beside a red line
  // reads as though the red one did not count.
  if (clean(from)) ok(`${workspaceDirs().length} workspace member(s), ${Object.keys(exempt).length} exempt by name`)
}

// ─── phase 1b · lint ────────────────────────────────────────
// Biome over the whole tree with the rule set apps extend (biome.json at the
// root extends @frontierjs/config), warnings failing too: a warning this phase
// tolerated is a count that grows until someone raises the bar.

function lint() {
  phase('lint')

  const bin = join(ROOT, 'node_modules', '.bin', 'biome')
  if (!existsSync(bin)) {
    fail('biome is not installed — run `bun install` at the root')
    return
  }

  const at  = Date.now()
  const run = spawnSync(bin, ['lint', '--error-on-warnings', '--max-diagnostics=25'], { cwd: ROOT, encoding: 'utf8', maxBuffer: MAX_BUFFER })
  if (run.status !== 0) {
    fail(`biome lint exited ${run.status}`, { stdout: run.stdout, stderr: run.stderr })
    return
  }
  ok('biome lint', Date.now() - at)
}

// ─── phase 7 · typecheck ────────────────────────────────────
// Two halves: the direction of the ratchet (a git question) and the count
// itself (each package's own script already answers that, and exits 1 above
// its ceiling).

async function typecheck() {
  phase('typecheck')

  checkBaselineDirection()

  const dirs = selectedDirs().filter(dir => readPackage(dir)?.scripts?.typecheck)
  await inLanes(dirs, LANES, dir => runScriptAsync(dir, 'typecheck'), (dir, run) => {
    if (run.code !== 0) {
      fail(`${dir} typecheck exited ${run.code}`, run.output, { key: dir, ms: run.ms })
      return
    }
    // scripts/typecheck.mjs prints this when a package has improved and nobody
    // locked the improvement in. Not a failure — an unclaimed one.
    const improved = /below the baseline of (\d+)/.exec(`${run.output.stdout}${run.output.stderr}`)
    if (improved) note(`${dir} is below its baseline of ${improved[1]} — run \`bun run typecheck -- --update\` in it.`)
    ok(`${dir}`, run.ms, { key: dir, ms: run.ms })
  })
}

// A baseline can only be lowered. Comparing the working tree against the base
// ref is the only way to see a RAISE — the per-package script cannot, since a
// raised ceiling makes its own count legal.
function checkBaselineDirection() {
  const file = 'scripts/typecheck-baselines.json'
  const ref  = resolveRef(baseRef)

  if (!ref) {
    note(`baseline direction not checked — \`${baseRef}\` does not resolve here. Pass --base-ref, or set FRONTIER_CI_BASE_REF.`)
    return
  }

  const beforeRaw = gitShow(`${ref}:${file}`)
  if (beforeRaw === null) {
    note(`baseline direction not checked — ${file} does not exist at ${ref}.`)
    return
  }

  const before = parseJsonOr(beforeRaw, {})
  const after  = readJson(join(ROOT, file))
  let raised   = false

  for (const [pkg, count] of Object.entries(after)) {
    if (pkg.startsWith('//')) continue
    const was = Number.isFinite(before[pkg]) ? before[pkg] : 0
    if (count > was) {
      raised = true
      fail(
        `typecheck baseline for ${pkg} was RAISED ${was} → ${count} against ${ref} (Invariant 14).\n` +
        `      Fix the regression instead. A deliberate raise needs a ruling in DECISIONS.md.`
      )
    }
  }

  if (!raised) ok(`baselines never raised against ${ref}`)
}

// ─── phase 6b · scaffold ────────────────────────────────────
// Scaffolds an app, packs the working tree into it, installs and builds it. In
// the fast tier because it costs seconds and answers a pre-push question: would
// this change break every app that installs the framework?
//
// The suites cannot ask it. An app in this repo resolves sierra to
// `packages/sierra/`, never a node_modules path, so a whole branch of the Mesa
// plugin never runs here — which is how FJS-251 shipped past 836 green tests.
// scripts/scaffold-build.mjs carries the rest of the reasoning.

// ─── phase 5b · registry ────────────────────────────────────
// Does npm hold what the scaffold tells an app to install?
//
// Every id in `ISSUES.md` is a statement about the WORKING TREE, and a user's
// experience is a function of the tree AND the registry, which move
// independently (FJS-252). So the tree can be green while `fli new` writes a
// package.json that cannot be installed — which is not hypothetical: the
// scaffold started giving every app `@frontierjs/config`, a package that has
// never been published, and the only thing that noticed was the `deploy`
// phase's npm branch failing on an image build minutes later (FJS-267).
//
// This asks the cheap question first and names the package. It is not a
// substitute for the deploy branch — an install that resolves can still fail —
// it is the half that needs no Docker and no minutes.
//
// **A skip is named, never silent**, the same shape the deploy phase uses: with
// no registry reachable this reports a note and passes, and
// FRONTIER_CI_REQUIRE_REGISTRY=1 turns that skip into a failure.

async function registry() {
  const from = phase('registry')

  // What `fli new` writes, read from the module that decides it rather than
  // parsed out of the command — a second implementation of "which packages does
  // an app get" is how the two answers drift (FJS-254 was exactly that).
  const scaffolded = [
    ...Object.keys(FJS_PACKAGES),
    ...Object.keys(APP_DEV_DEPS).filter(n => n.startsWith('@frontierjs/')),
  ].sort()

  const t0    = Date.now()
  await prefetchNpm(scaffolded.flatMap(name => [['view', name, 'version'], ['view', name, '--json']]))
  const state = scaffolded.map(name => [name, npmVersion(name)])

  // Distinguish "the registry said no" from "nobody answered". Every name
  // failing at once is a network story, not fourteen unpublished packages.
  const unreachable = state.filter(([, v]) => v === 'unreachable')
  if (unreachable.length === state.length) {
    const why = 'no answer from the npm registry'
    if (process.env.FRONTIER_CI_REQUIRE_REGISTRY === '1') {
      fail(`registry phase skipped and FRONTIER_CI_REQUIRE_REGISTRY=1 — ${why}`)
    } else {
      note(`registry phase SKIPPED — ${why}. Set FRONTIER_CI_REQUIRE_REGISTRY=1 to make this a failure.`)
      warn(`skipped — ${why}`)
    }
    return
  }

  const known = allowances.knownUnpublished ?? {}

  for (const [name, version] of state) {
    if (version === 'unpublished') {
      if (name in known) {
        note(`${name} is unpublished — known: ${known[name]}`)
        warn(`${name} unpublished (known)`)
      } else fail(
        `the scaffold installs ${name} and npm has never heard of it\n` +
        `      \`fli new --source npm\` writes it into an app's package.json, so the install fails\n` +
        `      and the app never starts. Publish it, take it out of FJS_PACKAGES / APP_DEV_DEPS in\n` +
        `      packages/cli/core/app-config.js, or name it under knownUnpublished in\n` +
        `      scripts/ci-allowances.json with the reason.`
      )
      continue
    }
    // The ratchet: an allowance that is no longer true is a failure, so the
    // entry disappears on the release that publishes the package rather than
    // outliving it silently.
    if (name in known && version !== 'unreachable') fail(
      `${name} is published (${version}) and still listed under knownUnpublished — remove the entry.`
    )
  }

  // Everything above asks whether a NAME resolves. A published manifest can
  // also name a sibling VERSION that does not exist, and then the install fails
  // for a package the registry is perfectly happy to serve. `bun publish`
  // rewrites a `workspace:*` spec out of bun.lock rather than out of the
  // sibling's manifest, so a release that bumps a sibling without refreshing
  // the lock pins every dependent to the version it just bumped away — five
  // packages shipped that way, each an install that could not resolve
  // (FJS-314). Nothing but the `deploy` phase's npm branch would notice, and
  // that costs Docker and minutes.
  //
  // npm is asked to resolve each spec rather than semver being reimplemented
  // here: it answers a version for anything satisfiable, exact pin and range
  // alike, and E404s when nothing is. A range resolving to something OLD is not
  // a failure — it installs, which is the question being asked.
  const live = state.filter(([, v]) => v !== 'unpublished' && v !== 'unreachable')
  await prefetchNpm(live.flatMap(([name]) => publishedSiblingRanges(name).map(([s, r]) => ['view', `${s}@${r}`, 'version'])))

  let pins = 0
  for (const [name, version] of state) {
    if (version === 'unpublished' || version === 'unreachable') continue
    for (const [sibling, range] of publishedSiblingRanges(name)) {
      pins++
      if (npmSatisfiable(`${sibling}@${range}`)) continue
      fail(
        `${name}@${version} names ${sibling}@${range}, which npm cannot resolve\n` +
        `      Every install of ${name} fails on it, and no check above this one can see that —\n` +
        `      they ask whether a NAME resolves. A release that bumps a sibling without refreshing\n` +
        `      bun.lock pins its dependents to the version it bumped away (FJS-314). Publish the\n` +
        `      missing version, or republish ${name} against one that exists.`
      )
    }
  }

  // Every check above asks whether a package RESOLVES. This one asks whether
  // what it ships still WORKS, for the one artefact that is executed at boot
  // (FJS-921). Only packages whose published exports offer a `.lite` are
  // fetched, so on a normal run this is one tarball or none.
  const knownSchemas = allowances.knownPublishedSchemas ?? {}
  const excused      = new Set()

  let schemas = 0
  for (const [name, version] of state) {
    if (version === 'unpublished' || version === 'unreachable') continue
    const targets = publishedLiteTargets(name)
    if (!targets.length) continue

    const faults = await publishedLiteFaults(name, version, targets)
    if (faults === null) {
      note(`${name}@${version} ships ${targets.length} schema(s) and the tarball could not be read — not graded.`)
      continue
    }
    schemas += targets.length

    // Keyed by name AND version, so the entry goes stale the moment a corrected
    // copy is published rather than outliving the fault it excused — the same
    // ratchet `knownUnpublished` carries one check up.
    const spec = `${name}@${version}`
    if (spec in knownSchemas) excused.add(spec)
    if (faults.length && spec in knownSchemas) {
      for (const [target, _why] of faults) note(`${spec} ships ${target} and it does not parse — known: ${knownSchemas[spec]}`)
      warn(`${spec} ships a schema that does not parse (known)`)
      continue
    }

    for (const [target, why] of faults) fail(
      `${name}@${version} ships ${target} and the current parser refuses it\n` +
      `      ${why}\n` +
      `      An app installing ${name} from npm imports this file and cannot boot, while the tree\n` +
      `      stays green — an app in this workspace resolves ${name} to its own directory and never\n` +
      `      reads the published bytes. If the tree's copy is already correct, this is registry drift\n` +
      `      and the fix is to publish; if it is not, fix the tree first.`
    )
  }

  // An allowance that no longer describes anything is a failure, so it
  // disappears on the release that fixes the schema rather than being carried
  // forward as a statement nobody re-derives.
  for (const spec of Object.keys(knownSchemas)) {
    if (excused.has(spec)) continue
    fail(
      `knownPublishedSchemas names ${spec} and this run did not grade it — either that version is no\n` +
      `      longer what npm serves, or the package stopped exporting a schema. Remove the entry.`
    )
  }

  // The version gap is NOT a failure — a package ahead of the registry is the
  // normal state between releases. It is reported because it is the thing the
  // register cannot see: a scaffold template written against behavior only the
  // tree has, installed from a registry that does not have it yet.
  const ahead = state
    .filter(([, v]) => v !== 'unpublished' && v !== 'unreachable')
    .map(([name, published]) => [name, published, localVersion(name)])
    .filter(([, published, local]) => local && published !== local)
  if (ahead.length) {
    note(
      `${ahead.length} scaffolded package(s) differ between tree and registry: ` +
      ahead.map(([n, p, l]) => `${n} ${l}≠${p}`).join(', ') +
      ` — a template written against the tree is installed against the registry.`
    )
  }

  if (clean(from)) ok(
    `${state.length} scaffolded package(s), every one of them installable, ` +
    `${pins} published sibling pin(s) resolve, ${schemas} published schema(s) parse`, Date.now() - t0)
}

// `npm view` is the same question `fli ws:npm` asks; this is a plain-node
// caller of it rather than a copy of that command, because ci.mjs cannot run a
// markdown command. Answers three things and never throws: the published
// version, `unpublished` (E404 — an answer), or `unreachable` (no answer).
function npmVersion(name) {
  const r = npm(['view', name, 'version'])
  if (r.status === 0) return (r.stdout ?? '').trim()
  const text = `${r.stderr ?? ''}${r.stdout ?? ''}`
  return /E404|is not in this registry|404 Not Found/.test(text) ? 'unpublished' : 'unreachable'
}

// ─── the schemas a published package offers ──────────────────────────────────
//
// Everything above asks whether a package RESOLVES. Nothing asked whether what
// it ships still works — and `@frontierjs/auth@1.0.3` shipped a `db/auth.lite`
// carrying `@guarded(all)`, an argument the language deleted, so an app that
// installed auth from npm could not boot while the tree was green all along
// (FJS-921). The tree and the registry move independently and this phase exists
// for the half the tree cannot answer for; a schema is the sharpest case,
// because it is executed at boot rather than at some later call.
//
// **Read off the published EXPORTS map, not off the tree.** A `.lite` a package
// ships but does not export cannot be reached by an app — `fli auth:install`
// resolves these through the package's own exports — so what is graded is
// exactly what a consumer can import, and the candidate list comes from the
// registry rather than from a local directory the registry may disagree with.
// It costs no extra request: the manifest is already in hand for the pins.

function publishedLiteTargets(name) {
  const map = publishedManifest(name)?.exports
  if (!map || typeof map !== 'object') return []

  // An export target is a string or a conditions object; only the leaves matter.
  const leaves = (v) => typeof v === 'string' ? [v]
                : v && typeof v === 'object'  ? Object.values(v).flatMap(leaves)
                : []

  return [...new Set(Object.values(map).flatMap(leaves).filter(t => t.endsWith('.lite')))]
}

// A fragment is not a whole schema: both of auth's say in their own headers
// that they parse standalone against a host declaring `main` and `audit`, and
// `Session` carries `@@trail(audit)`. So the host is supplied here rather than
// the fragment being parsed bare, which would refuse a correct file.
const LITE_HOST = 'database main {\n  path "./ci.db"\n}\n\ndatabase audit {\n  path "./ci-audit/"\n  driver trail\n}\n\n'
// The parser counts lines in what it was HANDED, so every position it reports
// is the host's lines further down than the file a reader will open — and a
// line number that is confidently wrong sends somebody to the wrong line rather
// than to no line at all.
//
// The offset is MEASURED rather than derived from the host's own line count:
// counting newlines models how the parser numbers lines, and the first attempt
// here was one off because of exactly that guess. A fault is planted on a known
// line instead and the answer is read back, so this stays right if the parser's
// numbering ever changes.
// An error from this parser is sometimes a string and sometimes an object.
function liteMessage(err) {
  return typeof err === 'string' ? err : (err?.message ?? 'refused, with no message')
}

let _liteOffset = null

function liteLineOffset(parse) {
  if (_liteOffset !== null) return _liteOffset
  // Line 2 of the fragment, and nothing else in it is refusable.
  const probe = parse(LITE_HOST + 'model CiProbe {\n  id String @id @guarded(all)\n}\n')
  // An error is a string here and an object elsewhere in this parser, so both
  // are read — the first version of this asked only for `.message`, measured
  // nothing, and silently answered an offset of zero.
  const at    = String(liteMessage(probe.errors?.[0])).match(/\(line (\d+)/)
  _liteOffset = at ? Number(at[1]) - 2 : 0
  return _liteOffset
}

function atFileLine(message, offset) {
  return String(message).replace(/\(line (\d+), col (\d+)\)/g, (whole, line, col) => {
    const n = Number(line) - offset
    // At or below zero means the fault is in the host above, which would be
    // this script's bug and not the package's — say nothing rather than a
    // number that points into a file the reader cannot open.
    return n > 0 ? `(line ${n}, col ${col})` : whole
  })
}

// Unpacks the published tarball and parses each exported `.lite` with the
// tree's own parser — the same one an installed app runs, which is the only
// thing that can answer whether the published bytes still parse.
//
// Answers `null` when the tarball could not be fetched or unpacked, which the
// caller reports the way it reports every other no-answer here: a named skip,
// never a pass in disguise.
async function publishedLiteFaults(name, version, targets) {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-ci-lite-'))
  try {
    const packed = spawnSync('npm', ['pack', `${name}@${version}`, '--silent'], {
      cwd: dir, encoding: 'utf8', shell: false, timeout: 120_000,
    })
    if (packed.status !== 0) return null

    const tgz = readdirSync(dir).find(f => f.endsWith('.tgz'))
    if (!tgz) return null

    const untar = spawnSync('tar', ['xzf', tgz, '-C', dir], {
      cwd: dir, encoding: 'utf8', shell: false, timeout: 120_000,
    })
    if (untar.status !== 0) return null

    const { parse } = await import('../packages/litestone/src/core/parser.js')
    const offset = liteLineOffset(parse)
    const faults = []

    for (const target of targets) {
      // Every tarball roots at `package/`, and a target is relative to the
      // package root the way an exports map is written.
      const file = join(dir, 'package', target.replace(/^\.\//, ''))
      if (!existsSync(file)) {
        faults.push([target, `the exports map offers it and the tarball does not carry it`])
        continue
      }
      const result = parse(LITE_HOST + readFileSync(file, 'utf8'))
      if (result.valid) continue
      const first = result.errors?.[0]
      faults.push([target, atFileLine(liteMessage(first), offset)])
    }
    return faults
  } catch {
    return null
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

// The PUBLISHED manifest, once per package per run. Two readers want it — the
// sibling pins and the shipped schemas — and asking npm twice for one document
// is a second network round trip for an answer already in hand.
const _manifests = new Map()

function publishedManifest(name) {
  if (_manifests.has(name)) return _manifests.get(name)
  const r = npm(['view', name, '--json'])
  let doc = null
  if (r.status === 0) {
    try { doc = JSON.parse(r.stdout) } catch { doc = null }
    if (Array.isArray(doc)) doc = doc[doc.length - 1]   // more than one dist-tag on a version
  }
  _manifests.set(name, doc)
  return doc
}

// The sibling dependencies of a package's PUBLISHED latest — what an install
// actually tries to resolve, which is not what the tree's manifest says. An
// OPTIONAL peer is left out: it is allowed to go unmet, so an unresolvable one
// is not a broken install. Answers `[]` for anything it could not read, since
// the reachability story is told once, above.
function publishedSiblingRanges(name) {
  const doc = publishedManifest(name)
  if (!doc) return []
  const optional = doc?.peerDependenciesMeta ?? {}
  const peers    = Object.entries(doc?.peerDependencies ?? {}).filter(([n]) => !optional[n]?.optional)
  return [...Object.entries(doc?.dependencies ?? {}), ...peers]
    .filter(([dep]) => dep.startsWith('@frontierjs/') || dep === 'create-frontier')
}

// Can npm resolve this spec? Exact pin and range alike — npm does the semver so
// this does not. **Unreachable counts as resolvable**: a network failure is
// already reported once, above, and a second reading of it as a broken manifest
// would be a false accusation against a package that is fine.
function npmSatisfiable(spec) {
  const r = npm(['view', spec, 'version'])
  if (r.status === 0) return true
  const text = `${r.stderr ?? ''}${r.stdout ?? ''}`
  return !/E404|No match found for version|is not in this registry|404 Not Found/.test(text)
}

// Every registry question is an `npm view` of about a second, and there are
// fifty; asked one at a time they were most of the fast tier. `prefetchNpm`
// asks a batch at once and `npm` answers from what it fetched, falling back to
// asking itself, so a call nobody prefetched is slower and never wrong.
const _npm = new Map()

function npm(argv) {
  const key = argv.join('\0')
  if (!_npm.has(key)) _npm.set(key, spawnSync('npm', argv, { cwd: ROOT, encoding: 'utf8', shell: false, timeout: 30_000 }))
  return _npm.get(key)
}

async function prefetchNpm(argvs) {
  const todo = argvs.filter(argv => !_npm.has(argv.join('\0')))
  await inLanes(todo, 8, argv => spawnAsync('npm', argv, { cwd: ROOT, timeout: 30_000, env: process.env }),
    (argv, r) => _npm.set(argv.join('\0'), r))
}

function localVersion(name) {
  const dir = name.replace('@frontierjs/', '')
  const manifest = join(ROOT, 'packages', dir, 'package.json')
  return existsSync(manifest) ? (readJson(manifest).version ?? null) : null
}

function scaffold() {
  const from = phase('scaffold')

  const t0       = Date.now()
  const findings = scaffoldAndBuild({ verbose })

  for (const f of findings) fail(f.message, f.output)
  if (clean(from)) ok('a scaffolded app installs from the working tree and builds', Date.now() - t0)
}

// ─── phase 6c · deploy ──────────────────────────────────────
// `fli new` → `fli make:deploy` → `fli deploy:local`: does the deploy pipeline
// containerize a real app? ~30s and it needs a Docker daemon, so it sits in the
// full tier rather than the pre-push one.
//
// Three defects lived on this path and all three were found by reading, because
// nothing ever ran it: a Dockerfile written against a layout the scaffold does
// not produce (FJS-232), a health check pointed at a path the app does not serve
// so a working deploy was rolled back (FJS-238), and a leaked deploy lock
// (FJS-237).
//
// **Both package sources, because they answer different questions.** `npm` is
// the only thing in this repo that tests the PUBLISHED framework — every id in
// the register is a statement about the working tree, and the two drift
// independently (FJS-252). `local` is the working tree containerized, which was
// impossible until the build started packing the tree into its own context
// (FJS-241) and is therefore the half most likely to break again.
//
// **The container is then asked to sign someone in.** A health answer says the
// process is up; it does not say the app WORKS. `scaffoldAndDeploy`'s smoke
// registers and logs in at the prefix the scaffold's own web config names, which
// is the one thing that can see a template written against behavior only the
// tree has — an app that installs, builds, answers health and cannot log in
// (FJS-252, closed by this). On the `npm` branch it is the published framework
// answering.
//
// **A skip is named, never silent.** Without a daemon this reports a note and
// passes, because requiring Docker to run `bun run ci` on a laptop is too much —
// but FRONTIER_CI_REQUIRE_DOCKER=1 turns the skip into a failure, and the workflow
// sets it. A phase that quietly stops running is the failure mode this whole
// file exists to prevent.

// **A source can be a named known failure**, in `knownDeployFailures`, and the
// case it exists for is publish order: the scaffold gives an app a package this
// repo has written and nobody has published, so the `npm` branch cannot resolve
// it and says so by name. That is the branch working — it is the only thing here
// that grades the registry — but it is not a defect anyone can fix in the tree.
// The entry ratchets like every other: the day the package is published, the
// branch passes and a stale allowance fails CI.

// **The `npm` branch installs the pins the scaffold writes, and `ws:pub` ships
// to the GitHub Release alone unless told `--to npm` (FJS-D1613).** After a
// tarball-only release those pins are not on npm, so the branch fails on a
// version nobody can fix in the tree (FJS-3774). That is the branch finding
// nothing to grade, not the framework breaking: it is skipped by name, with the
// pins that are missing. `04-verify-assets` grades the published framework
// from each host a release shipped to (FJS-D1726).
async function unpublishedScaffoldPins() {
  const pins = Object.entries({
    ...FJS_PACKAGES,
    ...Object.fromEntries(Object.entries(APP_DEV_DEPS).filter(([n]) => n.startsWith('@frontierjs/'))),
    ...FJS_TRANSITIVE,
  }).map(([name, version]) => `${name}@${version}`)

  await prefetchNpm(pins.map(spec => ['view', spec, 'version']))
  return pins.filter(spec => !npmSatisfiable(spec))
}

async function deploy() {
  const from = phase('deploy')

  const t0     = Date.now()
  const known  = allowances.knownDeployFailures ?? {}
  const fixed  = []

  for (const source of ['npm', 'local']) {
    if (source === 'npm') {
      const missing = await unpublishedScaffoldPins()
      if (missing.length) {
        const shown = missing.slice(0, 3).join(', ') + (missing.length > 3 ? ` and ${missing.length - 3} more` : '')
        note(`--source npm SKIPPED — npm does not hold ${shown}. The last release shipped to the tarball host alone; \`fli ws:pub --to npm\` publishes them.`)
        warn(`--source npm skipped (${missing.length} pin${missing.length === 1 ? '' : 's'} not on npm)`)
        continue
      }
    }

    const { findings, skipped } = scaffoldAndDeploy({ source, verbose })

    if (skipped) {
      if (process.env.FRONTIER_CI_REQUIRE_DOCKER === '1') {
        fail(`deploy phase skipped and FRONTIER_CI_REQUIRE_DOCKER=1 — ${skipped}`)
      } else {
        note(`deploy phase SKIPPED — ${skipped}. It did not run; set FRONTIER_CI_REQUIRE_DOCKER=1 to make this a failure.`)
        warn(`skipped — ${skipped}`)
      }
      return
    }

    if (!findings.length) {
      if (source in known) fixed.push(source)
      continue
    }

    if (source in known) {
      note(`--source ${source} failed — known: ${known[source]}`)
      warn(`--source ${source} (known failure)`)
      continue
    }

    for (const f of findings) fail(`--source ${source}: ${f.message}`, f.output)
  }

  for (const source of fixed) {
    if (update) {
      delete allowances.knownDeployFailures[source]
      note(`--source ${source} now passes — removed from knownDeployFailures.`)
    } else {
      fail(
        `--source ${source} is listed in knownDeployFailures and now PASSES.\n` +
        `      Remove the entry, or run with --update. A stale allowance stops CI seeing the next real failure.`
      )
    }
  }

  if (update && fixed.length) saveAllowances()

  if (clean(from)) ok('a scaffolded app containerizes and answers health, from npm and from the tree', Date.now() - t0)

  // ── the transition cycle ─────────────────────────────────
  // Everything above runs `fli deploy:local`, which is a different command from
  // `fli deploy`: it builds an image and runs it, and never touches
  // `_steps-docker/`, the journal, the swap, the health poll or the revert. So
  // the pipeline an app actually deploys with had run ZERO times, and every
  // defect that implies was sitting in it — nine of its ten multi-line shell
  // commands were syntax errors on the target, `fli deploy:revert` restored the
  // bytes it was reverting from, and a resumed deploy started `undefined`.
  //
  // It is a separate phase rather than a fourth source above because it asks a
  // different question: not *does the framework install and containerize* but
  // *can serving state be moved and put back*. ~4 minutes and six real image
  // builds, so it is in the full tier only.
  const c0 = Date.now()
  const cycle = deployJournalCycle({ verbose })

  if (cycle.skipped) {
    if (process.env.FRONTIER_CI_REQUIRE_DOCKER === '1')
      fail(`deploy cycle skipped and FRONTIER_CI_REQUIRE_DOCKER=1 — ${cycle.skipped}`)
    else {
      note(`deploy transition cycle SKIPPED — ${cycle.skipped}. Set FRONTIER_CI_REQUIRE_DOCKER=1 to make this a failure.`)
      warn(`cycle skipped — ${cycle.skipped}`)
    }
    return
  }

  for (const f of cycle.findings) fail(`deploy cycle: ${f.message}`, f.output)

  if (!cycle.findings.length)
    ok('deploy → deploy → crash → resume → revert, against a real machine', Date.now() - c0)

  // ── the edge ──────────────────────────────────────────────
  // Phase 3b. The cycle above proves serving state can be moved; this proves it
  // can be SUSPENDED, which happens at Caddy and nowhere the cycle above looks —
  // that app answers on its own port with no route in front of it at all.
  //
  // Seconds rather than minutes: one `caddy:2` and no image build. It is here
  // rather than in the cli suite because the claim is about Caddy, and a test
  // that asserted on the route JSON would pass against a config Caddy serves
  // differently.
  const e0 = Date.now()
  const edge = pauseEdgeCycle({ verbose })

  if (edge.skipped) {
    if (process.env.FRONTIER_CI_REQUIRE_DOCKER === '1')
      fail(`pause edge cycle skipped and FRONTIER_CI_REQUIRE_DOCKER=1 — ${edge.skipped}`)
    else
      note(`pause edge cycle SKIPPED — ${edge.skipped}. Set FRONTIER_CI_REQUIRE_DOCKER=1 to make this a failure.`)
    return
  }

  for (const f of edge.findings) fail(`pause edge: ${f.message}`, f.output)

  if (!edge.findings.length)
    ok('a paused app refuses at the edge and serves again, against a real Caddy', Date.now() - e0)

  // ── the queues ────────────────────────────────────────────
  // The other half of a pause (FJS-D262): the script the pause step sends,
  // against a real Caravan worker in a real container. The only place the
  // bin's /proc search runs with no --pid, and the only place its answer has
  // crossed two shells before the verdict reads it.
  const q0 = Date.now()
  const queues = pauseQueueCycle({ verbose })

  if (queues.skipped) {
    if (process.env.FRONTIER_CI_REQUIRE_DOCKER === '1')
      fail(`pause queue cycle skipped and FRONTIER_CI_REQUIRE_DOCKER=1 — ${queues.skipped}`)
    else
      note(`pause queue cycle SKIPPED — ${queues.skipped}. Set FRONTIER_CI_REQUIRE_DOCKER=1 to make this a failure.`)
    return
  }

  for (const f of queues.findings) fail(`pause queues: ${f.message}`, f.output)

  if (!queues.findings.length)
    ok('a pause drains every queue in a running container and the unpause runs what it held', Date.now() - q0)
}

// ─── phase · perf ───────────────────────────────────────────
// What did this branch do to how long a request takes, against the base ref.
//
// Reports and does not fail on a time, for the reason `access` does not fail on
// a widening: a timing red on a shared runner fires on noise, and a phase that
// fires on noise is a phase everyone learns to skip. A case over its declared
// ceiling, or slower than the base outside both spreads, is a `!` line a person
// reads. It FAILS on what is not noise — a case that threw, a case declaring no
// ceiling, fewer cases run than declared — because a case that stops running
// reads as a quiet run. scripts/bench-ab.mjs is the runner; this prints it.

function perf() {
  const from = phase('perf')
  // bench-ab names a package by its directory alone: `--only packages/cli` is `cli` there.
  const benchOnly = only.map(name => name.split('/').pop())

  const ref = resolveRef(baseRef)
  if (!ref) note(`perf compared against nothing — \`${baseRef}\` does not resolve here. Pass --base-ref, or set FRONTIER_CI_BASE_REF.`)

  // A deleted case file leaves nothing to run, and nothing run reads as a pass.
  if (ref) {
    const listed = spawnSync('git', ['ls-tree', '--name-only', '-r', ref, '--', 'packages'], { cwd: ROOT, encoding: 'utf8', maxBuffer: MAX_BUFFER })
    for (const file of (listed.stdout ?? '').split('\n').filter(f => /^packages\/[^/]+\/bench\/cases\.mjs$/.test(f)))
      if ((!only.length || benchOnly.includes(file.split('/')[1])) && !existsSync(join(ROOT, file)))
        fail(`${file} — at ${ref.slice(0, 8)} and gone here; its cases no longer run`)
  }

  begin('perf')
  const t0    = Date.now()
  const model = benchCompare({ root: ROOT, ref, only: only.length ? benchOnly : null })
  console.log(benchFormat(model).replace(/^/gm, '    ').replace(/OVER CEILING \S+/g, yellow))

  for (const p of model.packages) {
    for (const f of p.failures) fail(`${p.pkg} — ${f}\n      Run \`node scripts/bench-ab.mjs --only ${p.pkg}\`.`, '', { key: `perf:${p.pkg}` })
    if (p.baseNote) note(`perf ${p.pkg}: base not compared — ${p.baseNote}`)
    for (const c of p.cases) {
      if (c.toFloor > c.ceiling) warn(`${p.pkg} ${c.name} — ${c.toFloor.toFixed(2)}x its floor, ceiling ${c.ceiling}x`)
      if (c.ratio > 1 && !c.noise) warn(`${p.pkg} ${c.name} — ${c.ratio.toFixed(3)}x the base, outside both spreads`)
    }
  }
  if (clean(from)) ok(`${model.packages.length} package(s) timed against ${ref ? ref.slice(0, 8) : 'nothing'}`, Date.now() - t0, { key: 'perf' })
}

// ─── phase 8 · tests ────────────────────────────────────────
// Suites run `LANES` at once, each one's output captured whole, so a failure
// still reads as one runner's. Ports do not collide because every package
// tests on its own slot (docs/PORTS.md). A suite that cannot share the machine
// — a timing assertion, a port outside its slot — is named here with the reason
// and runs alone after the rest.
const SOLO_SUITES = {
  'packages/sierra':  'resource-tethered counts reads inside a real 80ms window, and it and attachment-lazy failed in lanes and pass alone',
  'packages/outpost': 'its inspector compares a disk report to the Docker daemon\'s own totals, which any suite running a container moves',
}

async function tests() {
  phase('tests')

  const known  = allowances.knownTestFailures ?? {}
  const passed = []
  const fixed  = []

  const settle = (dir, run) => {
    const meta = { key: dir, ms: run.ms, counts: run.counts }

    if (run.code === 0) {
      if (dir in known) fixed.push(dir)
      else passed.push(dir)
      ok(`${dir}`, run.ms, meta)
      return
    }

    if (dir in known) {
      note(`${dir} failed — known: ${known[dir]}`)
      warn(`${dir} (known failure)`, run.ms, meta)
      return
    }

    fail(`${dir} test exited ${run.code}`, run.output, meta)
  }

  const all    = selectedDirs().filter(dir => !isConnector(dir) && readPackage(dir)?.scripts?.test)
  const wanted = changedOnly ? changedSuites(all) : all
  const dirs   = shard ? shardOf(wanted, shard) : wanted
  await inLanes(dirs.filter(dir => !(dir in SOLO_SUITES)), LANES, dir => runScriptAsync(dir, 'test'), settle)
  await inLanes(dirs.filter(dir => dir in SOLO_SUITES), 1, dir => runScriptAsync(dir, 'test'), settle)

  for (const dir of fixed) {
    if (update) {
      delete allowances.knownTestFailures[dir]
      note(`${dir} now passes — removed from knownTestFailures.`)
    } else {
      fail(
        `${dir} is listed in knownTestFailures and now PASSES.\n` +
        `      Remove the entry, or run with --update. A stale allowance stops CI seeing the next real failure.`
      )
    }
  }

  if (update && fixed.length) saveAllowances()
  ok(`${passed.length} suite(s) green`)
}

// The suites of the packages a change touched. What depends on them waits for
// the full run: litestone's dependents are nearly the whole tree.
function changedSuites(dirs) {
  const ref = resolveRef(baseRef)
  if (!ref) {
    note(`every suite run — \`${baseRef}\` does not resolve here, so what changed is not known.`)
    return dirs
  }
  const { dirs: touched, outside } = membersTouched(changedPaths(ref), workspaceDirs())
  const mine = dirs.filter(dir => touched.includes(dir))
  note(`suites of changed packages only, against ${ref.slice(0, 8)}: ${mine.join(', ') || 'none changed'}. The rest wait for the full run.`, outside)
  return mine
}

// ─── phase 8a · conduits ────────────────────────────────────
// The connectors are set apart (FJS-D1913): their own
// lane. A connector's suite IS its drive (`bun run drive`) -- no credential, no
// network -- so this runs each one, and only when a path under the connector
// group or the engine they sit on changed against the base ref. The `tests`
// phase leaves the group out, so a change nowhere near them does not pay for
// 26 drives, and a change to `packages/conduit/` cannot ship without them.
const CONDUIT_PATHS = [/^packages\/conduits?\//]

const isConnector = (dir) => isConnectorMember({ path: dir })

async function conduits() {
  phase('conduits')

  const skip = conduitsSkip()
  if (skip) {
    note(`conduits skipped -- ${skip}. \`fli ci --phase conduits\` runs it anyway.`)
    ok(`skipped: ${skip}`)
    return
  }

  const dirs = selectedDirs().filter(dir => isConnector(dir) && readPackage(dir)?.scripts?.drive)
  const settle = (dir, run) => run.code === 0
    ? ok(dir, run.ms, { key: dir, ms: run.ms, counts: run.counts })
    : fail(`${dir} drive exited ${run.code}`, run.output, { key: dir, ms: run.ms, counts: run.counts })

  await inLanes(dirs, LANES, dir => runScriptAsync(dir, 'drive'), settle)
  ok(`${dirs.length} connector drive(s) run`)
}

function conduitsSkip() {
  if (wantedPhases.includes('conduits')) return null
  const ref = resolveRef(baseRef)
  if (!ref) return null
  return changedPaths(ref).some(path => CONDUIT_PATHS.some(re => re.test(path)))
    ? null
    : `no path under packages/conduits/ or packages/conduit/ changed against ${ref.slice(0, 8)}`
}

// ─── phase 8b · mutate ──────────────────────────────────────
// `litestone mutate` over each app named in scripts/mutate-baselines.json, its
// score held to that file's floor (FJS-D476). A survivor is a rule no check can
// see; a phase failing on any survivor would fail on the first schema anybody
// adds, and one printing a percentage nobody reads is no ratchet. So the floor
// fails a DROP and a rise is a note asking for the file to be raised.
//
// Full tier, each app under the `kinds` its entry names: a mutant costs ~30s,
// and example alone is ~490 of them, so neither whole run fits any tier.
// One `litestone mutate` per (app, kind), `LANES` at once: the gate ladder each
// mutant pays is synchronous SQLite, so one process grades one mutant at a time
// and basecamp's run alone was ten minutes. Each process repeats the control
// (the original schema built and checked) — the price of not adding a shard
// flag to litestone. The per-kind answers are summed back into one per app.
async function mutate() {
  const from   = phase('mutate')
  const file   = 'scripts/mutate-baselines.json'
  const floors = Object.entries(readJson(join(ROOT, file))).filter(([app]) => !app.startsWith('//'))

  const skip = mutateSkip()
  if (skip) {
    note(`mutate skipped — ${skip}. \`fli ci --phase mutate\` runs it anyway.`)
    ok(`skipped: ${skip}`)
    return
  }

  const jobs = floors.flatMap(([app, floor]) =>
    (floor.kinds?.length ? floor.kinds : [null]).map(kind => ({ app, kind })))

  const one = async ({ app, kind }) => {
    const args = ['litestone', 'mutate', '--schema', 'db/schema.lite', '--json']
    if (kind) args.push(`--kinds=${kind}`)
    begin(app)
    return spawnAsync('bunx', args, {
      cwd: join(ROOT, app),
      timeout: Math.max(TIMEOUT_MS, 45 * 60 * 1000),
      // The mutants are built in memory, so any key opens them; basecamp
      // declares `@secret` and cannot be built without one (FJS-597).
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', ENCRYPTION_KEY: process.env.ENCRYPTION_KEY ?? 'a'.repeat(64) },
    })
  }

  const started = Date.now()
  const byApp   = new Map(floors.map(([app]) => [app, { killed: 0, graded: 0, errored: [], survived: [], broken: [] }]))
  await inLanes(jobs, LANES, one, ({ app, kind }, run) => {
    const sum    = byApp.get(app)
    const result = parseJsonOr(run.stdout ?? '', null)
    // A kind this app's schema has nothing for is refused by the CLI, and is
    // an empty answer rather than a broken one.
    if (!result && /No mutants for/.test(run.stderr ?? '')) return
    if (!result) {
      // A run killed by a signal or the timeout prints nothing on either stream,
      // and the exit is then the only thing that says which.
      const exit = run.error ? `spawn failed: ${run.error.message}`
                 : run.signal ? `killed by ${run.signal}` : `exited ${run.status}`
      sum.broken.push({ kind, exit, stdout: run.stdout ?? '', stderr: run.stderr ?? '' })
      return
    }
    sum.killed += result.killed
    sum.graded += result.graded
    sum.errored.push(...result.errored)
    sum.survived.push(...result.survived)
  })
  const ms = Date.now() - started

  for (const [app, floor] of floors) {
    const sum = byApp.get(app)
    if (sum.broken.length) {
      const b = sum.broken[0]
      fail(`${app} — litestone mutate did not report (${b.exit})\n      Run \`cd ${app} && bunx litestone mutate --schema db/schema.lite${b.kind ? ` --kinds=${b.kind}` : ''}\`.`,
           { stdout: b.stdout, stderr: b.stderr, ci: b.exit }, { key: app, ms })
      continue
    }
    const score = sum.graded ? Math.round(sum.killed / sum.graded * 100) : 100
    const where = m => `${m.kind} ${m.file}:${m.line}: ${m.describe}`
    const line  = `${app} — ${score}% killed, ${sum.killed}/${sum.graded} graded` +
                  (floor.kinds?.length ? ` (${floor.kinds.length} kinds)` : '')
    if (sum.errored.length)
      fail(`${line}: ${sum.errored.length} mutant(s) the checks fell over on`,
           { stdout: sum.errored.map(e => `${where(e)} — ${e.thrown}`).join('\n'), stderr: '' }, { key: app, ms })
    else if (score < floor.score)
      fail(`${line}, below the floor of ${floor.score} in ${file}\n      A surviving mutant is a rule nothing grades — add the check, never lower the floor.`,
           { stdout: sum.survived.map(where).join('\n'), stderr: '' }, { key: app, ms })
    else {
      if (score > floor.score) note(`${app} mutation score ${score} is above its floor of ${floor.score} — raise it in ${file}.`)
      ok(line, ms, { key: app })
    }
  }

  if (clean(from)) ok(`mutation floors held`)
}

// The score moves only when a check or a schema does: the checks live in
// litestone (and the toolbelt under it) and the rules they grade in a `.lite`
// (FJS-D476 as amended), and this file is how they are graded. Any
// other diff re-proves the same floor for minutes, so it is skipped with a
// reason. Every doubt runs it — a base ref that does not resolve, the phase
// named by `--phase`, scripts/mutate-baselines.json itself changed.
const MUTATE_PATHS = [/^packages\/(litestone|toolbelt)\/src\//, /\.lite$/, /^scripts\/(mutate-baselines\.json|ci\.mjs)$/]

function mutateSkip() {
  if (wantedPhases.includes('mutate')) return null
  const ref = resolveRef(baseRef)
  if (!ref) return null
  return changedPaths(ref).some(path => MUTATE_PATHS.some(re => re.test(path)))
    ? null
    : `no litestone or toolbelt source, .lite or mutate harness changed against ${ref.slice(0, 8)}`
}

// ─── phase 9 · tutor ────────────────────────────────────────
// The tutorial, executed. `docs/QUICKSTART.md` §7 exited 0 on every command it
// named and had never once put an app on a server — a document with no compiler
// behind it, which is the failure every other phase here exists to prevent one
// realm at a time. A lesson is a command with steps, and each step ends in a
// probe against the running world: a port that answers, a table that exists, a
// row in the file the app wrote.
//
// What this phase catches that nothing else can: a command renamed out from
// under a step, a scaffold whose default gate moved, an answer the framework
// changed. The parse sweep sees a lesson's JavaScript and the drives do not run
// one, so without this the tutorial rots exactly the way the document did.
//
// Test-tier ports (`packages/cli/core/ports.js`: env 7, project 0), so a lesson
// in CI cannot collide with a dev server on 8000. They are REFUSED rather than
// moved — that is the lesson's own rule — so a port already held here is an
// environment fact and reported as a skip, the way a missing Docker daemon is.
// No daemon, no network: `--source local` resolves the tree beside it.

function tutor() {
  const from  = phase('tutor')
  const known = allowances.knownTutorFailures ?? {}
  const fixed = []

  const fli     = join(ROOT, 'packages', 'cli', 'bin', 'fli.js')
  const API     = 7100
  const WEB     = 7000
  const LESSONS = [
    { id: 'tutor:app',    args: ['--api-port', String(API), '--web-port', String(WEB)] },
    // The four tools, on test/tooling/project 0 rather than their global
    // 5500-5509, so the lesson never meets a GUI somebody has open. The
    // lesson runs the API off its assigned port on purpose, which is the case
    // its liveness assertion is written to survive.
    { id: 'tutor:tools',  args: ['--api-port', String(API), '--gui-port', '7500',
                                 '--studio-port', '7502', '--devtools-port', '7503'] },
    // A real browser, and the only lesson that needs one. Chrome is present for
    // the css and ui suites, so this is the same requirement the `tests` phase
    // already has rather than a new one.
    { id: 'tutor:ui',     args: ['--api-port', String(API), '--web-port', String(WEB)], needsChrome: true },
    { id: 'tutor:access', args: ['--api-port', String(API)] },
    // Two sockets against one broadcast, a job that outlives its request, and a
    // public site built from the database. All three reuse the API slot: each
    // lesson stops what it started, and the phase runs them in order.
    { id: 'tutor:live',   args: ['--api-port', String(API)] },
    { id: 'tutor:jobs',   args: ['--api-port', String(API)] },
    // Two transports off one send, and what a refusal leaves behind. Mail goes
    // to a file the lesson reads back, so there is no mail server here.
    { id: 'tutor:notify', args: ['--api-port', String(API)] },
    { id: 'tutor:site',   args: ['--api-port', String(API)] },
    // A real deploy to this machine: a container, a journal on disk, a revert.
    // 7103 is the next test-tier backend slot after the two `scaffoldAndDeploy`
    // sources (7100, 7101) and the transition cycle (7102).
    { id: 'tutor:deploy', args: ['--port', '7103'], needsDocker: true },
    // No port at all — it is schema and verdicts, with nothing listening.
    { id: 'tutor:change', args: [] },
    // Also portless: every assertion is a database built from the schema, and
    // the last step mutates that schema and grades the checks against it.
    { id: 'tutor:test',   args: [] },
    // The control plane and a machine reporting in to it. Basecamp is
    // `private: true`, so this lesson stops with a sentence and exits 0 for
    // anybody who installed from npm — here it runs, because there is a
    // checkout. 7120/7180 are basecamp's and outpost's own test-tier slots
    // (project 2 and project 8).
    // Its second half BUILDS — a release, on this machine, through the same
    // Outpost. No `needsDocker` here on purpose: the lesson stops with a
    // sentence and exits 0 where there is no daemon, the way it already does
    // for a missing basecamp, so the half that needs nothing still runs.
    { id: 'tutor:fleet',  args: ['--api-port', '7120', '--outpost-port', '7180'] },
    // The other door: an existing SQLite database read into a schema, and an
    // app serving a row that predates it. Back on the API slot, last because
    // every lesson before it stops what it started.
    { id: 'tutor:adopt',  args: ['--api-port', String(API)] },
  ]

  const daemon = spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' }).status === 0

  // Asked the way the lesson asks it, so the phase and the lesson cannot
  // disagree about whether this machine has a browser.
  const chrome = findChrome()

  const held = [API, WEB, 7120, 7180, 7500, 7501, 7502, 7503, ...(daemon ? [7103] : [])].filter(p => !portFree(p))
  if (held.length) {
    note(`tutor phase SKIPPED — port ${held.join(' and ')} already in use. The lessons refuse a busy port rather than moving to the next one, so this is an environment fact rather than a finding.`)
    warn(`skipped — port ${held.join(', ')} in use`)
    return
  }

  for (const lesson of LESSONS) {
    // The lesson refuses on its own when there is no daemon and exits 0 saying
    // why — a `stop`, not a failure. Skipping it here as well is what makes
    // `FRONTIER_CI_REQUIRE_DOCKER=1` mean the same thing in this phase as in the
    // deploy one: a check that quietly stops running is worse than one nobody
    // wrote.
    if (lesson.needsDocker && !daemon) {
      if (process.env.FRONTIER_CI_REQUIRE_DOCKER === '1') {
        fail(`${lesson.id} needs a Docker daemon and FRONTIER_CI_REQUIRE_DOCKER=1`)
      } else {
        note(`${lesson.id} SKIPPED — no Docker daemon. Set FRONTIER_CI_REQUIRE_DOCKER=1 to make this a failure.`)
        warn(`${lesson.id} skipped — no Docker daemon`)
      }
      continue
    }

    // The same shape one requirement over. `FRONTIER_CI_REQUIRE_CHROME=1` is what the
    // workflow sets: a UI lesson that quietly stops running is exactly the hole
    // it was written to close.
    if (lesson.needsChrome && !chrome) {
      if (process.env.FRONTIER_CI_REQUIRE_CHROME === '1') {
        fail(`${lesson.id} needs Chrome and FRONTIER_CI_REQUIRE_CHROME=1`)
      } else {
        note(`${lesson.id} SKIPPED — no Chrome. Set FRONTIER_CI_REQUIRE_CHROME=1 to make this a failure.`)
        warn(`${lesson.id} skipped — no Chrome`)
      }
      continue
    }

    const t0  = Date.now()
    const key = lesson.id
    begin(key)
    const run = spawnSync('bun', [fli, lesson.id, '--tmp', '--yes', ...lesson.args], {
      cwd:        ROOT,
      encoding:   'utf8',
      stdio:      verbose ? 'inherit' : 'pipe',
      timeout:    TIMEOUT_MS,
      maxBuffer:  MAX_BUFFER,
    })
    const output = verbose ? '' : `${run.stdout ?? ''}${run.stderr ?? ''}`

    if (run.status === 0) {
      if (lesson.id in known) fixed.push(lesson.id)
      ok(lesson.id, Date.now() - t0, { key })
      continue
    }

    if (lesson.id in known) {
      note(`${lesson.id} failed — known: ${known[lesson.id]}`)
      warn(`${lesson.id} (known failure)`, Date.now() - t0, { key })
      continue
    }

    // A lesson that builds an image builds it inside its own throwaway
    // workspace, and this shell's /tmp may be private to it — the same
    // environment fact the deploy phase names, so it is named with the same
    // sentence rather than a second one.
    fail(`${lesson.id} exited ${run.status}${daemonBlindHint(output, ciWorkBase())}`, output, { key, ms: Date.now() - t0 })
  }

  // ── the course, taken as a course ──────────────────────────────────────────
  //
  // Every lesson above ran in a workspace of its own, and that is not how
  // anybody takes a course: the documented way is `--workspace ~/somewhere`,
  // kept, thirteen lessons in order — which until this ran nowhere.
  //
  // The two runs answer different questions and both are real. Alone, a lesson
  // is asked whether it works from a clean start. Here it is asked whether it
  // works after the eleven before it, and that is where the failures actually
  // were: three assertions keyed on a gate, a length rule and a field policy
  // that a LATER lesson edits, each fine in isolation and each wrong the moment
  // the lessons share an app. Every one of those was found by hand.
  //
  // The tail is the other half of the same question. A lesson re-run must replay
  // into no-ops, and `--restart` must rebuild against a schema three lessons
  // have since moved — which is the shape the before-and-after in `tutor:ui` had
  // to be made idempotent for.
  if (clean(from)) course(LESSONS, { fli, daemon, chrome, verbose })

  for (const id of fixed) {
    if (update) {
      delete allowances.knownTutorFailures[id]
      note(`${id} now passes — removed from knownTutorFailures.`)
    } else {
      fail(
        `${id} is listed in knownTutorFailures and now PASSES.\n` +
        `      Remove the entry, or run with --update. A stale allowance stops CI seeing the next real failure.`
      )
    }
  }

  if (update && fixed.length) saveAllowances()
  if (clean(from)) ok('the tutorial runs in order, in one workspace, and every step proved itself')
}

/** Every lesson the machine can run, in the index's order, in ONE workspace —
 *  then a replay and a `--restart` over the app they all left behind. */
function course(LESSONS, { fli, daemon, chrome, verbose }) {
  const dir = join(ciWorkBase(), `fjs-tutor-course-${process.pid}`)

  const runLesson = (id, args, label) => {
    const t0  = Date.now()
    begin(label)
    const run = spawnSync('bun', [fli, id, '--workspace', dir, '--yes', ...args], {
      cwd: ROOT, encoding: 'utf8', stdio: verbose ? 'inherit' : 'pipe',
      timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER,
    })
    const output = verbose ? '' : `${run.stdout ?? ''}${run.stderr ?? ''}`
    if (run.status === 0) { ok(label, Date.now() - t0, { key: label }); return true }
    fail(`${label} exited ${run.status}${daemonBlindHint(output, ciWorkBase())}`, output, { key: label, ms: Date.now() - t0 })
    return false
  }

  // A lesson the machine cannot run is skipped here in silence: the per-lesson
  // loop above has already said why, and saying it twice reads as two problems.
  const runnable = LESSONS.filter(l => !(l.needsDocker && !daemon) && !(l.needsChrome && !chrome))

  try {
    for (const lesson of runnable)
      if (!runLesson(lesson.id, lesson.args, `course · ${lesson.id}`)) return

    // Second in the order, so what it is re-run against is eleven lessons of
    // changes rather than its own.
    const second = runnable[1]
    if (second) runLesson(second.id, second.args, `course · ${second.id} again — replays into no-ops`)

    // `--restart` is the harder one: it forgets what it finished and asks the
    // same questions of an app that has moved underneath them.
    const redo = runnable.find(l => l.id === 'tutor:ui') ?? runnable.find(l => l.id === 'tutor:access')
    if (redo) runLesson(redo.id, [...redo.args, '--restart'], `course · ${redo.id} --restart on a schema that moved`)
  } finally {
    // A named workspace is never swept by a lesson — that is the contract for
    // `--workspace`, and it is why this one has to be removed here.
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

// Is this port bindable RIGHT NOW. A child process rather than `net` here
// because every phase in this file is synchronous, and a listen is not.
// ─── running a package's own script ─────────────────────────

// A package's own script, run without blocking, for a phase that runs its packages in lanes.
// No progress line: several are running at once and a \r can erase only one.
async function runScriptAsync(dir, script) {
  const at = Date.now()
  begin(dir)
  const result = await spawnAsync(packageManagerFor(dir), ['run', script], {
    cwd:     join(ROOT, dir),
    timeout: TIMEOUT_MS,
    env:     { ...process.env, CI: '1', FORCE_COLOR: '0' },
  })
  return scriptResult(dir, script, result, at)
}

function scriptResult(dir, script, result, at) {
  // Kept apart, not concatenated. A runner writes its assertions to stdout and
  // its warnings to stderr, so a tail of the two glued together is a tail of
  // whichever came second — jetty's failing assertion sat 20 lines above the
  // end of stdout and every line shown was a mesa warning.
  const output = { stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  const ms     = Date.now() - at
  const counts = parseCounts(readPackage(dir)?.scripts?.[script], `${output.stdout}\n${output.stderr}`)

  if (verbose) console.log(`${output.stdout}${output.stderr}`)

  if (result.error) return { code: 2, output: { ...output, ci: result.error.message }, ms, counts }
  // spawnSync reports a timeout as a null status plus the signal it used.
  if (result.signal) return { code: 2, output: { ...output, ci: `killed by ${result.signal} after ${TIMEOUT_MS}ms` }, ms, counts }

  return { code: result.status ?? 2, output, ms, counts }
}

// spawnSync's answer shape — { status, signal, stdout, stderr, error } — so a
// caller reads either the same way. A timeout is SIGKILL, as there: a hung
// suite that traps SIGTERM would otherwise hold its lane forever.
function spawnAsync(cmd, argv, { cwd, timeout, env } = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, argv, { cwd, env, shell: false })
    const out = [], err = []
    let error = null
    child.stdout.on('data', d => out.push(d))
    child.stderr.on('data', d => err.push(d))
    child.on('error', e => { error = e })
    const timer = timeout ? setTimeout(() => child.kill('SIGKILL'), timeout) : null
    child.on('close', (status, signal) => {
      clearTimeout(timer)
      resolve({ status, signal, error, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
    })
  })
}

// Runs `run` over `items`, `width` at a time, and hands each result to
// `settle` in the ITEMS' order as soon as every earlier one has landed — the
// printed run reads the same whichever lane finished first, and still moves.
// `settle` is synchronous: an await inside the flush lets a second lane settle
// the same item twice.
async function inLanes(items, width, run, settle) {
  const results = new Array(items.length)
  let next = 0
  let flushed = 0
  const lane = async () => {
    while (next < items.length) {
      const i = next++
      results[i] = await run(items[i])
      while (flushed < items.length && flushed in results) settle(items[flushed], results[flushed++])
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(width, items.length)) }, lane))
}

// Everything here runs under bun except the extension, whose own scripts shell
// out to `npm run build` and whose toolchain (tsc, vsce) is npm's. Running it
// under bun works by accident today; naming it keeps the accident from being
// load-bearing. docs/TESTING.md states the same split.
function packageManagerFor(dir) {
  return dir === 'packages/frontierjs-vscode' ? 'npm' : 'bun'
}

// ─── the workspace ──────────────────────────────────────────

// Every workspace member, root-relative, as `workspace-members.js` reads the
// root `workspaces` list. A directory a glob matches that has no package.json
// (the bare `packages/conduits` grouping folder) is not a member.
function workspaceDirs() {
  if (!_dirs) _dirs = workspaceMembers(ROOT).map(m => m.path).sort()
  return _dirs
}

function selectedDirs() {
  if (!only.length) return workspaceDirs()
  const names   = name => d => d === name || d.endsWith(`/${name}`)
  const missing = only.filter(name => !workspaceDirs().some(names(name)))
  if (missing.length) {
    console.error(`[ci] --only ${missing.join(', ')} matches no workspace member`)
    process.exit(2)
  }
  return workspaceDirs().filter(d => only.some(name => names(name)(d)))
}

// A package.json under any directory a workspace pattern starts in, that no
// pattern names: bun reads workspaces only from the root manifest, so a
// package under a member's own directory is uninstalled, and a walk of
// packages/ alone never sees it.
function nestedPackageDirs() {
  const found = []
  const walk  = (dir, depth) => {
    if (depth > 3) return
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') continue
      const child = `${dir}/${entry.name}`
      if (existsSync(join(ROOT, child, 'package.json'))) found.push(child)
      walk(child, depth + 1)
    }
  }
  const roots = new Set((readJson(join(ROOT, 'package.json')).workspaces ?? []).map(p => p.split('/')[0]))
  for (const root of roots) walk(root, 1)
  return found
}

function readPackage(dir) {
  const path = join(ROOT, dir, 'package.json')
  return existsSync(path) ? readJson(path) : null
}

// ─── git ────────────────────────────────────────────────────

// A git helper that answers '' on failure makes an empty repo and a broken
// invocation the same answer, and the hygiene phase then passes by reporting
// nothing. Only the callers that expect a miss (resolveRef, gitShow) are
// allowed to swallow one.
// Each ignored path with the rule that hides it, as `<ignore file>:<pattern>`.
// No line number in the key — an unrelated edit above the rule would turn every
// allowance stale. A rule from a global excludes file keys by its absolute path,
// which no allowance names, so it fails as it should: it hides source on one
// machine only.
function ignoringRules(paths) {
  if (!paths.length) return []
  const r = spawnSync('git', ['check-ignore', '-v', '-z', '--no-index', '--stdin'], {
    cwd: ROOT, encoding: 'utf8', input: paths.join('\0'), maxBuffer: MAX_BUFFER,
  })
  if (r.error || r.status > 1) {
    console.error(`[ci] git check-ignore failed: ${r.error?.message ?? r.stderr}`)
    process.exit(2)
  }
  const f = r.stdout.split('\0')
  const out = []
  for (let i = 0; i + 3 < f.length; i += 4) out.push([f[i + 3], `${f[i]}:${f[i + 2]}`])
  return out
}

function git(argv) {
  const r = spawnSync('git', argv, { cwd: ROOT, encoding: 'utf8', shell: false, maxBuffer: MAX_BUFFER })
  if (r.error || r.status !== 0) {
    console.error(`[ci] git ${argv.join(' ')} failed: ${r.error?.message ?? r.stderr ?? `exit ${r.status}`}`)
    process.exit(2)
  }
  return (r.stdout ?? '').trim()
}

function resolveRef(ref) {
  const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: ROOT, encoding: 'utf8', shell: false })
  if (r.status !== 0) return null
  // Compare against the point the branch left the base, not the base's tip —
  // otherwise every commit landed on main since branching reads as this
  // branch's change.
  const base = spawnSync('git', ['merge-base', 'HEAD', ref], { cwd: ROOT, encoding: 'utf8', shell: false })
  return base.status === 0 ? (base.stdout ?? '').trim() : (r.stdout ?? '').trim()
}

// Committed since `ref`, edited, or not yet added.
function changedPaths(ref) {
  return [
    ...git(['diff', '--name-only', ref]).split('\n'),
    ...git(['ls-files', '--others', '--exclude-standard']).split('\n'),
  ].filter(Boolean)
}

function gitShow(spec) {
  const r = spawnSync('git', ['show', spec], { cwd: ROOT, encoding: 'utf8', shell: false })
  return r.status === 0 ? (r.stdout ?? '') : null
}

// ─── reporting ──────────────────────────────────────────────

// Color reaches a terminal only: .cache/ci-last.txt is parsed by its marks
// (workbench atlas.ts), so report() strips what it writes there.
const COLOR  = process.env.NO_COLOR ? false
  : process.env.FORCE_COLOR ? process.env.FORCE_COLOR !== '0'
  : !!process.stdout.isTTY
const paint  = (code) => (s) => COLOR ? `\x1b[${code}m${s}\x1b[0m` : s
const green  = paint('32')
const yellow = paint('33')
const red    = paint('31')
const bold   = paint('1')
const dim    = paint('2')
const plain  = stripVTControlCharacters
const took   = (ms) => ms ? dim(` (${(ms / 1000).toFixed(1)}s)`) : ''

// Returns the failure count at the start of the phase, so a phase can ask
// whether it is still clean before printing a summary that says so.
function phase(name) {
  console.log(`\n${dim('───')} ${bold(name)} ${dim('─'.repeat(Math.max(0, 50 - name.length)))}`)
  return problems.length
}

function clean(from) {
  return problems.length === from
}

// `meta.key` names the thing a step is about — a suite's directory, a lesson's
// id — so its result can be found across runs; the message is prose and moves.
function ok(message, ms, meta = {}) {
  console.log(`  ${green('✓')} ${message}${took(ms)}`)
  step('ok', message, { ms, ...meta })
}

let warnings = 0

function warn(message, ms, meta = {}) {
  warnings++
  console.log(`  ${yellow(`⚠ ${message}`)}${took(ms)}`)
  step('warn', message, { ms, ...meta })
}

// The log carries the whole finding, not just its first line: the page is read
// by someone who never saw the terminal, and a label alone ("no longer matches
// its source") is the symptom without the remedy. `meta.fix` names a remedy the
// page can run itself — by kind, never as argv, so the server decides what runs.
function fail(message, output, meta = {}) {
  problems.push({ message, output })
  console.log(`  ${red(`✗ ${message}`)}`)
  const [label, ...rest] = message.split('\n')
  const detail = rest.map(l => l.trim()).filter(Boolean).join(' ') || undefined
  const text   = outputText(output)
  step('fail', label, { ...meta, detail, output: text ? clip(text, 4000) : undefined })
}

function step(status, label, { key, ms, counts, detail, output, fix } = {}) {
  runLog.emit('step', { phase: currentPhase, status, label, key, ms, counts, detail, output, fix })
}

// `detail` lines reach .cache/ci-last.txt and a runner's log, not the terminal.
function note(message, detail = []) {
  notes.push({ message, detail })
  runLog.emit('note', { text: message })
}

// ─── GitHub annotations ─────────────────────────────────────
//
// What a failing run says to someone who cannot read its logs — which is
// everyone but a repository admin, because the Actions logs endpoint answers
// `Must have admin rights to Repository` even for a public repo. Check-run
// annotations are public, and until this existed the whole of what a ci.mjs
// failure told a reader was `Process completed with exit code 1` (FJS-009).
//
// vitest already annotates its own failures — that is how the mesa fixture bug
// was read off a runner with no credentials — and every phase that is not a
// suite had nothing at all.
//
// Runner only: the escaping is noise in a terminal.

function annotate(level, message) {
  if (!process.env.GITHUB_ACTIONS) return
  const title = String(message).split('\n')[0].slice(0, 120)
  console.log(`::${level} title=${escapeProp(title)}::${escapeData(message)}`)
}

// The workflow-command grammar: a raw newline ends the command and a bare `%`
// reads as the start of one of these escapes, so both have to go first.
function escapeData(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

function escapeProp(value) {
  return escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C')
}

function report() {
  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  const inline  = !!process.env.GITHUB_ACTIONS
  const lines = []
  const say = line => { console.log(line); lines.push(plain(line)) }
  const rule = (name, width) => `\n${dim('───')} ${bold(name)} ${dim('─'.repeat(width))}`

  if (notes.length) {
    say(rule('notes', 45))
    for (const n of notes) {
      say(`  ${dim('·')} ${n.message}`)
      for (const d of n.detail) { lines.push(`      ${d}`); if (inline) console.log(`      ${d}`) }
      annotate('notice', [n.message, ...n.detail].join('\n'))
    }
  }

  runLog.emit('end', { ok: !problems.length, ms: Date.now() - started })

  // A reader pasting stdout into an agent pays per line: fixture JSON and
  // snapshot diffs outweigh the headers ten to one. The detail goes to the
  // file only; a runner has no file to read back, so it prints in full.
  if (problems.length) {
    lines.push(`\n─── ${problems.length} failure(s) in full ${'─'.repeat(27)}`)
    for (const p of problems) {
      const output = outputText(p.output)
      lines.push(`\n✗ ${p.message}`)
      if (inline) console.log(`\n✗ ${p.message}`)
      if (output) {
        lines.push(output)
        if (inline) console.log(output)
      }
      annotate('error', output ? `${p.message}\n\n${clip(output, 4000)}` : p.message)
    }
  }

  // The last thing on screen is what to do: every phase's verdict, and each
  // failure's first line under the phase that raised it.
  say(rule('summary', 43))
  const passed = outcomes.filter(o => !o.failed.length && !o.warned)
  if (passed.length) say(`  ${green('✓')} ${passed.map(o => o.name).join(' · ')}`)
  for (const o of outcomes) {
    if (!o.failed.length && !o.warned) continue
    const tint  = o.failed.length ? red : yellow
    const mark  = o.failed.length ? '✗' : '⚠'
    const tally = [o.failed.length && `${o.failed.length} failure(s)`, o.warned && `${o.warned} warning(s)`].filter(Boolean).join(', ')
    say(`  ${tint(`${mark} ${o.name.padEnd(11)}`)} ${tally}`)
    for (const p of o.failed) say(`      ${p.message.split('\n')[0]}`)
  }
  if (notes.length) say(`  ${dim('·')} ${notes.length} note(s) — advisory, do not fail the run`)

  if (!problems.length) {
    say(`\n${bold(green(`✓ CI passed in ${seconds}s`))}${narrowed()}\n`)
    saveLast(lines)
    exitAfterOutput(0)
    return
  }

  say(`\n${bold(red(`✗ CI failed in ${seconds}s`))} — ${problems.length} failure(s)\n`)
  if (!inline) console.log(`  detail: ${relative(ROOT, lastFile)} (failures and notes in full)\n`)
  saveLast(lines)
  exitAfterOutput(1)
}

function narrowed() {
  if (fast) return ' (fast tier — suites not run)'
  if (changedOnly) return ' (quick run — suites of changed packages only)'
  return shard ? ` (share ${shardText} of the suites)` : ''
}

// A runner's pipe can be non-blocking, and then `process.exit` drops what it has
// not taken: a red run's log stopped 64KB in, before the failures and the summary.
function exitAfterOutput(code) {
  process.stdout.write('', () => process.exit(code))
}

// The pre-push hook runs this and the terminal it printed to is gone by the
// time anyone asks what failed, so the summary is kept where it can be read
// back instead of pasted.
function saveLast(lines) {
  const file = lastFile
  const head = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).stdout?.trim()
  const header = `# ${new Date().toISOString()} · ${head ?? '?'} · ci ${process.argv.slice(2).join(' ')}`.trimEnd()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${header}\n${lines.join('\n')}\n`)
  } catch (e) {
    console.error(`[ci] could not write ${relative(ROOT, file)}: ${e.message}`)
  }
}

// ─── helpers ────────────────────────────────────────────────

function loadAllowances() {
  const raw = parseJsonOr(readFileSync(ALLOWANCES, 'utf8'), null)
  if (!raw) {
    console.error(`[ci] scripts/ci-allowances.json is missing or not valid JSON`)
    process.exit(2)
  }
  return raw
}

function saveAllowances() {
  writeFileSync(ALLOWANCES, `${JSON.stringify(allowances, null, 2)}\n`)
}

function readJson(path) {
  return parseJsonOr(readFileSync(path, 'utf8'), {})
}

function parseJsonOr(text, fallback) {
  try { return JSON.parse(text) } catch { return fallback }
}

function readFlag(argv, name) {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}

const SOURCE_EXT = /\.(js|mjs|cjs|ts|tsx|mesa|lite|sql|css)$/
const OUTPUT_DIR = /(^|\/)(dist|out|build|coverage|\.cache|tmp|temp|\.fli-tmp|\.preview|\.vscode|\.idea)\//
const VENDOR     = /(^|\/)node_modules\//

// `build/` is on the output list AND is a real source directory here — Sierra's
// and jetty's pipelines live at src/build/, which is the exact pair .gitignore
// got wrong. So anything under a src/ is source wherever it sits, and the
// output-directory names only decide the rest. Vendor is tested FIRST: a
// dependency ships its own src/ and would otherwise walk straight through that
// override — 30 files of tldts did.
function isSourcePath(path) {
  if (VENDOR.test(path))      return false
  if (!SOURCE_EXT.test(path)) return false
  if (path.includes('/src/')) return true
  return !OUTPUT_DIR.test(path)
}

// Both streams get their own tail, labeled, because either one alone can be
// the whole story and neither is reliably the one that carries it.
// A phase reports its output in one of two shapes and both reach here: a spawned
// suite carries `{stdout, stderr}`, and a phase that ran something itself — the
// deploy pipeline, the scaffold — carries the text it captured. Destructuring a
// string yields three undefineds, so the second shape printed NOTHING under its
// finding and annotated as `[object Object]`.
function outputText(output) {
  if (!output) return ''
  return typeof output === 'string' ? output : renderOutput(output)
}

function renderOutput({ stdout, stderr, ci }) {
  const parts = []
  // A phase that reports its own `ci` note carries neither stream, and the
  // reporter runs last — a throw here loses the whole run's summary.
  if (stdout?.trim()) parts.push(indent(`── stdout ──\n${failureExcerpt(stdout)}`))
  if (stderr?.trim()) parts.push(indent(`── stderr ──\n${failureExcerpt(stderr)}`))
  if (ci)            parts.push(indent(`── ci ──\n${ci}`))
  return parts.join('\n')
}

// Cut the middle: a failure excerpt opens with the assertion and closes with the
// counts, and a cut at the end would drop the counts.
function clip(text, max) {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n…\n${text.slice(-half)}`
}

function indent(text) {
  return text.split('\n').map(l => `    ${l}`).join('\n')
}

// The script must work from any cwd — a git hook runs it from the repo root, a
// person runs it from wherever they are.
function resolveRoot() {
  const here = dirname(fileURLToPath(import.meta.url))
  return dirname(here)
}

await main()
