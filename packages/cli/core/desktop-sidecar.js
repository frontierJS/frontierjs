/**
 * core/desktop-sidecar.js — what `fli make:desktop --sidecar` adds to a desktop
 * surface: the shell starts its OWN API (FJS-D1815).
 *
 * The API is compiled to one bun binary with the @frontierjs packages inside
 * (desktop/sidecar/), the app's own files ship beside it as the bundle's
 * resources, and the shell supervises it: a free 127.0.0.1 port, data in the
 * OS app-data directory, `globalThis.__sierraApiUrl` handed to the page, a
 * restart on the same port, a tray, a single instance. Lifted from vellum's
 * hand-built shell (fjs-prototypes/vellum PLAN 1b.1–1b.2); the long files are
 * templates under ./desktop-sidecar/, filled with the app's names here.
 *
 * Without --sidecar nothing here is called and make:desktop writes what it
 * always has: example/desktop/ is held byte for byte as that output.
 */

import { readFileSync } from 'fs'
import * as fs from 'fs'
import * as path from 'path'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { resolveHealthPath } from './health-target.js'

const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), 'desktop-sidecar')

/** Where the shell expects the sidecar binary, triple suffix stripped. */
export const sidecarName = (slug) => `${slug}-api`

/**
 * Every file of the app its API loads, and what each imports: api/index.*,
 * api/src and api/config whole (a Worker's entry is named by no import), then
 * whatever those reach by a relative or `#` import, db/ and shared/ included.
 * Skips test files, and type-only imports, which Bun erases.
 *
 * Answers `{ file, imports }` per file, paths relative to the app root, where
 * `imports` is `[{ spec, file }]` and `file` is the app file a relative or `#`
 * specifier resolves to, or undefined for a bare one and for one naming no file here.
 *
 * Self-contained on purpose: sidecar-fns.ts carries these functions' source
 * (`Function#toString`), so the build derives the lists the same way the
 * scaffold does. Take `fs` and `path` as arguments and close over nothing but
 * each other.
 */
export function apiModules(root, fs, path) {
  // Bun resolves to real paths, so a root reached through a symlink would read as outside itself.
  const real = fs.realpathSync(root)
  const isCode = (name) => /\.[mc]?[jt]sx?$/.test(name) && !/\.(test|spec)\.[mc]?[jt]sx?$/.test(name) && !name.endsWith('.d.ts')
  const queue = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { if (e.name !== 'test' && e.name !== 'node_modules') walk(p) }
      else if (isCode(e.name)) queue.push(p)
    }
  }
  for (const f of ['index.ts', 'index.js']) if (fs.existsSync(path.join(real, 'api', f))) queue.push(path.join(real, 'api', f))
  walk(path.join(real, 'api', 'src'))
  walk(path.join(real, 'api', 'config'))

  const own = (spec, from) => {
    if (!/^[.#]/.test(spec)) return undefined
    let hit
    try { hit = Bun.resolveSync(spec, path.dirname(from)) } catch { return undefined }
    const rel = path.relative(real, hit)
    return rel.startsWith('..') || path.isAbsolute(rel) || /(^|[\\/])node_modules[\\/]/.test(rel) ? undefined : rel
  }
  const seen = new Map()
  for (const file of queue) {
    const rel = path.relative(real, file)
    if (seen.has(rel)) continue
    const imports = []
    seen.set(rel, { file: rel, imports })
    if (!isCode(path.basename(file))) continue
    const loader = path.extname(file).slice(1).replace(/^[mc]/, '')
    let found
    try { found = new Bun.Transpiler({ loader }).scanImports(fs.readFileSync(file, 'utf8')) }
    catch (err) { throw new Error(`${rel} does not parse: ${err.message}`) }
    for (const { path: spec } of found) {
      const target = own(spec, file)
      imports.push({ spec, file: target })
      if (target) queue.push(path.join(real, target))
    }
  }
  return [...seen.values()]
}

/**
 * Every bare specifier those files import, sorted: what the sidecar compiles in
 * (the `@frontierjs/*` ones, `frontierSpecifiers`) or copies (the app's npm
 * dependencies, `npmImports`; portable-install Phase 2.2). Self-contained.
 */
export function importSpecifiers(modules) {
  const specs = modules.flatMap((m) => m.imports.map((i) => i.spec))
  return [...new Set(specs)].filter((s) => !/^([./#]|node:|bun:)/.test(s)).sort()
}

/**
 * One file's source with each `#` specifier as a relative path. A compiled
 * binary reads no package.json `imports` for the files it loads from disk
 * (bun 1.4.5), and a resolver plugin in the launcher is not inherited by a
 * Worker, so the staged copy is what changes (FJS-4795). Every string equal to
 * a specifier this file imports is replaced, whichever form imports it.
 * Self-contained.
 */
export function withRelativeImports(source, { file, imports }, path) {
  let out = source
  for (const { spec, file: target } of imports) {
    if (!spec.startsWith('#') || !target) continue
    const rel = path.relative(path.dirname(file), target).replaceAll('\\', '/')
    const to = rel.startsWith('../') ? rel : `./${rel}`
    for (const q of ["'", '"', '`']) out = out.replaceAll(q + spec + q, () => q + to + q)
  }
  return out
}

/** The `@frontierjs/*` specifiers among `specs`: a `.lite` or `.css` is copied, not compiled. Self-contained. */
export function frontierSpecifiers(specs) {
  return specs.filter((s) => s.startsWith('@frontierjs/') && !/\.(lite|css|json|md)$/.test(s))
}

/**
 * The package names among `specs` that the app declares in `dependencies`, sorted:
 * the npm packages the sidecar copies. A declared dependency no API file imports
 * (a web-only one) ships nowhere. Self-contained.
 */
export function npmImports(specs, declared) {
  const names = new Set()
  for (const s of specs) {
    if (s.startsWith('@frontierjs/')) continue
    const parts = s.split('/')
    const name = s.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    if (declared.includes(name)) names.add(name)
  }
  return [...names].sort()
}

/** desktop/sidecar/bundled.ts for these specifiers. Self-contained, like the above. */
export function bundledSource(specs) {
  const lines = [
    '// desktop/sidecar/bundled.ts — GENERATED by make-sidecar.ts on every build from',
    "// the API's own imports of @frontierjs/*; an edit here is overwritten.",
    '//',
    '// Every package compiled into the sidecar. The app\'s files stay on disk and',
    '// import these through stubs under app/node_modules that re-export the module',
    '// objects below: one instance of each, since `$` context and the registries',
    '// are module state (IDEAS/portable-install.md, walls 1–2).',
    ...specs.map((s, i) => `import * as m${i} from '${s}'`),
    '',
    'export const bundled: Record<string, object> = {',
    ...specs.map((s, i) => `  '${s}': m${i},`),
    '}',
    '',
    ';(globalThis as Record<string, unknown>).__fjsBundled = bundled',
    '',
  ]
  return lines.join('\n')
}

/**
 * The app's API prefix, read where health-target.js reads it (app.ts wins over
 * junction.config.js) and `''` when neither states one, as Junction's default
 * is. A guess of `/api` made the shell poll /api/health on an API-only app,
 * which serves /health, and quit behind an error dialog after 30 s (FJS-4246).
 */
export function apiPrefixOf(root) {
  return resolveHealthPath(root).prefix
}

function fill(template, { slug, productName, apiPrefix = '' }) {
  return readFileSync(join(TEMPLATES, template), 'utf8')
    .replaceAll('__SLUG__', slug)
    .replaceAll('__PRODUCT__', productName)
    .replaceAll('__API_PREFIX__', apiPrefix)
}

// ─── the sidecar's own files ─────────────────────────────────────────────────

export function sidecarLauncher(names) { return fill('launcher.ts', names) }

export function sidecarMake(names) { return fill('make-sidecar.ts', names) }

/**
 * sidecar-fns.ts: the self-contained functions above as Bun transpiled them,
 * untyped, so the file is `@ts-nocheck` and only the declared signatures reach
 * make-sidecar.ts (FJS-4184).
 */
export function sidecarFns() {
  return readFileSync(join(TEMPLATES, 'sidecar-fns.ts'), 'utf8')
    // A function replacer: the sources hold `$` sequences a string replacement reads.
    .replace('/*__MODULES_FN__*/', () =>
      `type ApiModule = { file: string; imports: { spec: string; file?: string }[] }\n` +
      `const apiModules: (root: string, fs: any, path: any) => ApiModule[] = ${apiModules.toString()}`)
    .replace('/*__IMPORTS_FN__*/', () =>
      `const importSpecifiers: (modules: ApiModule[]) => string[] = ${importSpecifiers.toString()}`)
    .replace('/*__RELATIVE_FN__*/', () =>
      `const withRelativeImports: (source: string, module: ApiModule, path: any) => string = ${withRelativeImports.toString()}`)
    .replace('/*__SPECIFIERS_FN__*/', () =>
      `const frontierSpecifiers: (specs: string[]) => string[] = ${frontierSpecifiers.toString()}`)
    .replace('/*__NPM_FN__*/', () =>
      `const npmImports: (specs: string[], declared: string[]) => string[] = ${npmImports.toString()}`)
    .replace('/*__BUNDLED_FN__*/', () =>
      `const bundledSource: (specs: string[]) => string = ${bundledSource.toString()}`)
}

/** bundled.ts as the scaffold first writes it; make-sidecar.ts rewrites it per build. */
export function sidecarBundled(root) {
  return bundledSource(frontierSpecifiers(importSpecifiers(apiModules(root, fs, path))))
}

// ─── the shell, sidecar shape ─────────────────────────────────────────────────

export function sidecarMainRs(names) { return fill('main.rs', names) }

export function sidecarCargoToml({ crate = 'app-desktop' } = {}) {
  return `[package]
name     = "${crate}"
version  = "0.0.0"
edition  = "2021"
resolver = "3"

[build-dependencies]
tauri-build = { version = "2", features = [] }

# The tray, the folder dialog, Start at login and one instance per data
# directory (FJS-D1815). No fs plugin: the API reads the drives, not the page.
[dependencies]
tauri = { version = "2", features = ["tray-icon"] }
tauri-plugin-autostart = "2"
tauri-plugin-dialog = "2"
tauri-plugin-single-instance = "2"

# GLib's application name is the tray's title on Linux (FJS-3966).
[target.'cfg(target_os = "linux")'.dependencies]
glib = "0.18"
`
}

export function sidecarTauriConf({ slug = 'app', productName = 'app', identifier = 'dev.app.desktop' } = {}) {
  return `${JSON.stringify({
    productName,
    version:    '0.0.0',
    identifier,
    build:      { frontendDist: '../dist' },
    app:        { windows: [], withGlobalTauri: true, security: { csp: null } },
    bundle:     {
      active:      false,
      icon:        ['icons/icon.png', 'icons/icon.ico'],
      externalBin: [`sidecar/${sidecarName(slug)}`],
      resources:   { 'sidecar/app/': 'app/' },
    },
  }, null, 2)}
`
}

export function sidecarCapabilities() {
  return `${JSON.stringify({
    $schema:     '../gen/schemas/desktop-schema.json',
    identifier:  'default',
    description: 'The main window\'s page may open the native folder picker and nothing else. Start at login is ' +
      'driven from the tray in Rust, so the page is granted no autostart command; no fs, because the API ' +
      'reads the drives, not the page (FJS-D1815).',
    windows:     ['main'],
    permissions: ['dialog:allow-open'],
  }, null, 2)}
`
}

export function sidecarShellGitignore() {
  return `# cargo's output, and the schemas tauri-build writes on every build.
/target/
/gen/
# the staged API sidecar: desktop/sidecar/make-sidecar.ts writes it on every build.
/sidecar/
`
}

/**
 * deploy/build.mjs, sidecar shape: the default script with the sidecar's
 * refusal and its staging step. Edits are exact replacements so the default
 * shape stays the one source; a replacement that stops matching throws here,
 * in the generator's tests, rather than writing a script that forgot a step.
 */
export function sidecarBuildScript(base) {
  const edits = [
    [/(\/\/   bun run build:desktop -- --release\n)/,
      '$1//   bun run build:desktop -- --release --target bun-windows-x64   the sidecar\'s bun target\n' +
      '//   bun run build:desktop -- --target bun-windows-x64 --no-shell  stage screens and sidecar only,\n' +
      '//                                     for a shell compiled on the target OS (tauri-build copies them)\n'],
    [/(const release = process\.argv\.includes\('--release'\)\n)/,
      "$1const ti      = process.argv.indexOf('--target')\nconst target  = ti > 0 ? process.argv[ti + 1] : 'bun-linux-x64'\n"],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholders belong to the template literal in the script this writes, not to this string
    [/(\nrun\('cargo', )/, "\nif (process.argv.includes('--no-shell')) {\n  console.log(`\\n  staged for a shell built elsewhere: ${dist} and ${join(SHELL, 'sidecar')}`)\n  process.exit(0)\n}\n$1"],
    [/if \(config\.api === undefined\) refuse\(/, 'if (config.api === undefined && !config.sidecar) refuse('],
    [/env: \{ \.\.\.process\.env, \.\.\.\(config\.api \? /, 'env: { ...process.env, ...(config.api && !config.sidecar ? '],
    [/\nif \(config\.api && !bundleNames\(dist, config\.api\)\) refuse\(/,
      `
// With a sidecar the shell starts its own API on a port picked at launch
// (FJS-D1815), so no build can inline it and none is: the page reads
// globalThis.__sierraApiUrl, which the shell sets. A bundle that does not read
// it is an app pointed at tauri://localhost — the same failure the api refusal
// below guards. The sidecar is staged before the shell compiles, which copies it.
if (config.sidecar) {
  if (!bundleNames(dist, '__sierraApiUrl')) refuse(
    \`the build finished and no file under \${dist} reads __sierraApiUrl. The shell starts its own \` +
    'API on a port picked at launch and hands the page that origin through it; a sierra older than ' +
    'FJS-D1815, or a sierra.config.js with no junction.url, sends every call to tauri://localhost.')
  run('bun', [join(DESKTOP, 'sidecar', 'make-sidecar.ts'), '--target', target], { cwd: APP })
} else if (config.api && !bundleNames(dist, config.api)) refuse(`],
  ]
  let out = base
  for (const [re, to] of edits) {
    if (!re.test(out)) throw new Error(`sidecarBuildScript: the default build.mjs no longer matches ${re}`)
    out = out.replace(re, to)
  }
  return out
}

/** desktop.config.js, sidecar shape: the default with `sidecar: true` and why. */
export function sidecarConfig(base) {
  const re = /\nexport default \{\n/
  if (!re.test(base)) throw new Error('sidecarConfig: the default desktop.config.js no longer matches')
  return base.replace(re, `//
// \`sidecar: true\` is the installed app running its OWN API (FJS-D1815): the
// shell starts desktop/sidecar's compiled binary on a free 127.0.0.1 port and
// hands the page that origin at run time, so \`api\` is then only what
// \`fli desktop:run\` and a dev URL use, and the bundle inlines none.

export default {
  sidecar: true,
`)
}
