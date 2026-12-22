/*
 * test/desktop-surface.test.js
 *
 * `core/desktop-surface.js` is the one owner of what a `desktop/` surface is.
 * Nothing in this suite can build a shell — that needs Rust and a webview — so
 * the proof is borrowed: `example/desktop/` is compared to the generator's
 * output byte for byte, and `verify:desktop` builds and runs that directory.
 * A generator change that the example does not take reds here; one the example
 * takes is proved by the drive.
 *
 * The rest is what a unit suite CAN ask: that both shapes pass the rules the
 * app is judged by, and that deploy/build.mjs refuses before it builds.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'

import {
  scaffoldDesktopSurface, desktopScripts, desktopDevDeps, desktopNames, desktopAppName, desktopSurfaceDirs,
  desktopBinary, desktopApiTarget, desktopLauncher, desktopMainRs, captureShortcut,
  ensureServer, movedShellBuild, surfaceRow, desktopApiEnv, desktopIcon, desktopIconIco,
} from '../core/desktop-surface.js'
import { apiModules, importSpecifiers, withRelativeImports, frontierSpecifiers, npmImports, bundledSource } from '../core/desktop-sidecar.js'
import * as nodeFs from 'fs'
import * as nodePath from 'path'
import { runChecks } from '../core/checks.js'
import { port, PROJECTS } from '../core/ports.js'

const EXAMPLE = resolve(import.meta.dir, '../../../example')

let ROOT

function appRoot(name, extra = {}) {
  const dir = join(ROOT, name)
  mkdirSync(join(dir, 'db'), { recursive: true })
  writeFileSync(join(dir, 'db', 'schema.lite'), 'model Product { id Int @id  name String  @@gate(0.4.4.5) }\n')
  for (const [path, body] of Object.entries(extra)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  return dir
}

const RULES = ['app-layout', 'surface-config', 'surface-src']
const findings = (root) => RULES.flatMap(id => runChecks({ root, only: [id] }).findings ?? [])

beforeAll(() => { ROOT = mkdtempSync(join(tmpdir(), 'fli-desktop-')) })
afterAll(() => { rmSync(ROOT, { recursive: true, force: true }) })

describe('example/desktop is this generator\'s output', () => {
  test('every file the generator writes, byte for byte', () => {
    const root = appRoot('example')
    const { written } = scaffoldDesktopSurface({
      root, appName: 'example', wraps: 'web',
      apiPort: port('be', { env: 'dev', projectId: PROJECTS.example }),
    })

    // The control: a comparison over nothing passes.
    expect(written.length).toBeGreaterThan(5)
    for (const rel of written) {
      const ours   = readFileSync(join(root, rel))
      const theirs = join(EXAMPLE, rel)
      expect(existsSync(theirs), `${rel} is generated and example/ has none`).toBe(true)
      expect(ours.equals(readFileSync(theirs)), `example/${rel} differs from what make:desktop writes`).toBe(true)
    }
  })
})

describe('the two shapes', () => {
  test('owning its screens: a config, a vite root, routes — and the rules pass', () => {
    const root = appRoot('owns', { 'api/index.ts': '', 'api/src/app.ts': '', 'api/config/default.ts': '' })
    scaffoldDesktopSurface({ root, appName: 'owns' })

    for (const d of desktopSurfaceDirs()) expect(existsSync(join(root, 'desktop', d))).toBe(true)
    for (const f of ['config/sierra.config.js', 'config/vite.config.js', 'index.html', 'src/routes/index.mesa'])
      expect(existsSync(join(root, 'desktop', f))).toBe(true)
    expect(existsSync(join(root, 'desktop', 'dist'))).toBe(false)
    expect(findings(root)).toEqual([])
  })

  test('wrapping: no src/, no screens config, and the rules still pass', () => {
    const root = appRoot('wraps')
    scaffoldDesktopSurface({ root, appName: 'wraps', wraps: 'web' })

    expect(existsSync(join(root, 'desktop', 'src'))).toBe(false)
    expect(existsSync(join(root, 'desktop', 'config', 'vite.config.js'))).toBe(false)
    expect(readFileSync(join(root, 'desktop', 'config', 'desktop.config.js'), 'utf8')).toContain("wraps: 'web'")
    expect(findings(root)).toEqual([])
  })

  test('a config file at the surface root is reported, as for every other surface', () => {
    const root = appRoot('stray', { 'desktop/src/main.js': '', 'desktop/desktop.config.js': '' })
    const out  = runChecks({ root, only: ['surface-config'] }).findings
    expect(out.map(f => f.message).join('\n')).toMatch(/desktop\/desktop\.config\.js sits at the surface root/)
  })

  test('with no API: api is null, and neither the client nor a proxy is written', () => {
    const root = appRoot('noapi')
    scaffoldDesktopSurface({ root, appName: 'noapi', hasApi: false })
    const read = f => readFileSync(join(root, 'desktop', 'config', f), 'utf8')

    expect(read('desktop.config.js')).toMatch(/api: null,/)
    expect(read('sierra.config.js')).not.toContain('junction')
    expect(read('vite.config.js')).not.toContain('proxy')
  })

  test('a scaffold never overwrites', () => {
    const root = appRoot('keep', { 'desktop/shell/Cargo.toml': 'mine\n' })
    const { skipped } = scaffoldDesktopSurface({ root, appName: 'keep' })
    expect(skipped).toContain('desktop/shell/Cargo.toml')
    expect(readFileSync(join(root, 'desktop', 'shell', 'Cargo.toml'), 'utf8')).toBe('mine\n')
  })

  test('every generated script parses', () => {
    const root = appRoot('parse')
    scaffoldDesktopSurface({ root, appName: 'parse' })
    for (const f of ['deploy/build.mjs', 'config/vite.config.js', 'config/sierra.config.js', 'config/desktop.config.js', 'src/main.js']) {
      const r = spawnSync('node', ['--check', join(root, 'desktop', f)], { encoding: 'utf8' })
      expect(r.status, `${f}: ${r.stderr}`).toBe(0)
    }
    expect(() => JSON.parse(readFileSync(join(root, 'desktop', 'shell', 'tauri.conf.json'), 'utf8'))).not.toThrow()
  })
})

describe('names, scripts and ports', () => {
  test('the crate, the product and the identifier come from the app\'s name', () => {
    expect(desktopNames('@acme/My Shop')).toEqual({
      slug: 'my-shop', crate: 'my-shop-desktop', productName: 'My Shop', identifier: 'dev.my-shop.desktop',
    })
  })

  test('the app\'s name is package.json\'s, not the directory\'s -- a git worktree is named for its branch', () => {
    const dir = join(ROOT, 'agent-a26dfaadf4ccc65c5')
    mkdirSync(dir, { recursive: true })
    expect(desktopAppName(dir)).toBe('agent-a26dfaadf4ccc65c5')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'vellum' }))
    expect(desktopAppName(dir)).toBe('vellum')
    expect(desktopNames(desktopAppName(dir)).identifier).toBe('dev.vellum.desktop')
  })

  test('a wrapped surface has no dev server of its own', () => {
    expect(Object.keys(desktopScripts({ wraps: 'web' }))).toEqual(['build:desktop'])
    expect(Object.keys(desktopScripts())).toEqual(['dev:desktop', 'build:desktop'])
  })

  // FJS-4185: an api-only app has no web/ to have brought vite and the UI realm.
  test('a surface that owns its screens names what builds them, in the app\'s own spec form', () => {
    const local = { dependencies: { '@frontierjs/junction': 'link:@frontierjs/junction' } }
    expect(desktopDevDeps(local)).toEqual({
      vite: expect.any(String),
      '@frontierjs/sierra': 'link:@frontierjs/sierra',
      '@frontierjs/mesa': 'link:@frontierjs/mesa',
      '@frontierjs/css': 'link:@frontierjs/css',
    })
    const npm = desktopDevDeps({ dependencies: { '@frontierjs/junction': '0.1.16' } })
    expect(npm['@frontierjs/sierra']).toMatch(/^\d+\.\d+\.\d+$/)
    expect(desktopDevDeps({ dependencies: { vite: '^8.0.0', '@frontierjs/mesa': 'link:@frontierjs/mesa' } }))
      .not.toHaveProperty('vite')
    expect(desktopDevDeps(local, { wraps: 'web' })).toEqual({})
  })

  test('desktopDev is its own category, never the SPA\'s row', () => {
    expect(port('desktopDev', { env: 'dev', projectId: PROJECTS.scaffold })).toBe(8800)
    expect(port('desktopDev', { env: 'dev', projectId: PROJECTS.example })).toBe(8810)
    expect(port('desktopDev', { env: 'dev', projectId: 1 })).not.toBe(port('fe', { env: 'dev', projectId: 1 }))
  })
})

describe('deploy/build.mjs refuses before it builds', () => {
  const build = (root) => spawnSync('bun', [join(root, 'desktop', 'deploy', 'build.mjs')], {
    cwd: root, encoding: 'utf8', env: { ...process.env, FRONTIER_PUBLIC_API_URL: '' },
  })

  test('wrapping a surface that has no vite config', () => {
    const root = appRoot('b-wraps')
    scaffoldDesktopSurface({ root, appName: 'b-wraps', wraps: 'web' })
    const r = build(root)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/refused — wraps: 'web' has no config\/vite\.config\.js/)
  })

  test('a config that names no api — paired with the same config naming null', () => {
    const root = appRoot('b-noapi')
    scaffoldDesktopSurface({ root, appName: 'b-noapi', hasApi: false })
    const cfg = join(root, 'desktop', 'config', 'desktop.config.js')

    // null gets past the refusal and on to the build, which fails here for
    // want of an installed vite — a different failure, and not a refusal.
    const withNull = build(root)
    expect(withNull.stderr).not.toMatch(/refused/)

    writeFileSync(cfg, 'export default {}\n')
    const without = build(root)
    expect(without.status).toBe(1)
    expect(without.stderr).toMatch(/refused — desktop\.config\.js names no api/)
  })
})

describe('what desktop:run reads', () => {
  test('the binary is named for the crate Cargo.toml declares, not for the app', () => {
    const root = appRoot('run-bin')
    scaffoldDesktopSurface({ root, appName: 'run-bin' })
    const surface = join(root, 'desktop')
    expect(desktopBinary(surface)).toBe(join(surface, 'shell', 'target', 'debug', 'run-bin-desktop'))
    expect(desktopBinary(surface, { release: true, platform: 'win32' }))
      .toBe(join(surface, 'shell', 'target', 'release', 'run-bin-desktop.exe'))

    writeFileSync(join(surface, 'shell', 'Cargo.toml'), '[package]\nname = "renamed"\n')
    expect(desktopBinary(surface)).toBe(join(surface, 'shell', 'target', 'debug', 'renamed'))
  })

  test('no crate is no binary', () => {
    expect(desktopBinary(join(ROOT, 'nowhere', 'desktop'))).toBeNull()
  })

  test('a build cache compiled somewhere else names where', () => {
    const root = appRoot('moved')
    scaffoldDesktopSurface({ root, appName: 'moved' })
    const surface = join(root, 'desktop')
    const target  = join(surface, 'shell', 'target')
    const output  = (crate, outDir) => {
      mkdirSync(join(target, 'debug', 'build', crate), { recursive: true })
      writeFileSync(join(target, 'debug', 'build', crate, 'root-output'), outDir)
    }
    expect(movedShellBuild(surface)).toBeNull()

    output('serde-1', join(target, 'debug', 'build', 'serde-1', 'out'))
    expect(movedShellBuild(surface)).toBeNull()

    output('tauri-2', '/old/app/desktop/shell/target/debug/build/tauri-2/out')
    expect(movedShellBuild(surface)).toBe('/old/app/desktop/shell')
  })

  test('only a loopback api is this machine\'s to start', () => {
    expect(desktopApiTarget('http://localhost:8120')).toEqual({ origin: 'http://localhost:8120', port: 8120, local: true })
    expect(desktopApiTarget('http://127.0.0.1:7120/')).toMatchObject({ port: 7120, local: true })
    expect(desktopApiTarget('https://api.example.com')).toEqual({ origin: 'https://api.example.com', port: 443, local: false })
    expect(desktopApiTarget(null)).toBeNull()
  })
})

describe('what dev:desktop reads', () => {
  test('the shell reads FRONTIER_DESKTOP_URL only behind the debug guard', () => {
    const fn = desktopMainRs().match(/fn dev_url\(\)[\s\S]*?\n}\n/)?.[0] ?? ''
    const guard = fn.indexOf('if !cfg!(debug_assertions)')
    expect(guard).toBeGreaterThan(-1)
    expect(fn.indexOf('FRONTIER_DESKTOP_URL')).toBeGreaterThan(guard)
  })

  // A webview with no new-window handler drops a target=_blank click silently,
  // which is every outward link on a page the shell wraps.
  test('the shell hands a new-window request to the system browser, http(s) only', () => {
    const rs = desktopMainRs()
    expect(rs).toMatch(/\.on_new_window\(\|url, _\| \{\s*open_in_browser\(&url\);\s*NewWindowResponse::Deny/)
    const fn = rs.match(/fn open_in_browser\([\s\S]*?\n}\n/)?.[0] ?? ''
    expect(fn).toContain('matches!(url.scheme(), "http" | "https")')
  })

  test('the screens\' dev server is the wrapped surface\'s row, script and port', () => {
    const root = appRoot('dev-row', {
      'web/config/vite.config.js': 'export default {}\n',
      'package.json': JSON.stringify({ name: 'dev-row', scripts: { web: 'vite' } }),
    })
    expect(surfaceRow(root, 'web')).toMatchObject({ script: 'web', env: 'FRONTIER_PORT_FE' })
    expect(surfaceRow(root, 'site')).toBeNull()
  })

  // The listener is this test process, so its cwd decides whose server it is.
  test('a server that answers is reused and named; none and no script is refused', async () => {
    const lines = []
    const log = { info: (l) => lines.push(l), dry: (l) => lines.push(l) }
    const server = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    try {
      expect(await ensureServer({ root: process.cwd(), runner: 'bun', script: 'web', port: server.port, label: 'web dev server', log })).toBeNull()
      expect(lines.join('\n')).toContain(`http://localhost:${server.port} already answers`)
    } finally { server.stop(true) }

    await expect(ensureServer({ root: ROOT, runner: 'bun', script: null, port: server.port, label: 'API', log }))
      .rejects.toThrow(/declares no script that starts the API/)
  })

  test('a server another app holds is refused with its pid, never reused', async () => {
    const lines = []
    const log = { info: (l) => lines.push(l), dry: (l) => lines.push(l) }
    const server = Bun.serve({ port: 0, fetch: () => new Response('ok') })
    try {
      const err = await ensureServer({ root: ROOT, runner: 'bun', script: 'web', port: server.port, label: 'web dev server', log })
        .then(() => null, (e) => e)
      expect(err?.message).toContain(`not from this app — pid ${process.pid} in ${process.cwd()}`)
      expect(err.holder.pid).toBe(String(process.pid))
      expect(lines).toEqual([])
    } finally { server.stop(true) }
  })
})

describe('what desktop:install writes', () => {
  const launcher = (root, extra = {}) => desktopLauncher({
    root, surface: join(root, 'desktop'),
    bun: '/opt/bun/bin/bun', fli: '/src/cli/bin/fli.js',
    path: '/opt/bun/bin:node_modules/.bin:/usr/bin:/opt/bun/bin', dataHome: '/home/u/.local/share', ...extra,
  })

  test('the entry opens through desktop:run, named and iconed from tauri.conf.json', () => {
    const root = appRoot('install-app')
    scaffoldDesktopSurface({ root, appName: 'install-app' })
    const { file, body } = launcher(root)
    expect(file).toBe('/home/u/.local/share/applications/dev.install-app.desktop.desktop')
    expect(body).toContain('Name=install-app\n')
    expect(body).toContain('Exec=env PATH=/opt/bun/bin:/usr/bin /opt/bun/bin/bun /src/cli/bin/fli.js desktop:run --no-build\n')
    expect(body).toContain(`Path=${root}\n`)
    expect(body).toContain(`Icon=${join(root, 'desktop', 'shell', 'icons', 'icon.png')}\n`)
    expect(body).toContain('StartupWMClass=install-app-desktop\n')
  })

  // FJS-3928 — the launcher has no env, so desktop.config.js would fall back to its scaffold port.
  test('the entry carries the API origin the config named, and none when the app has no API', () => {
    const root = appRoot('install-api')
    scaffoldDesktopSurface({ root, appName: 'install-api' })
    expect(launcher(root, { api: 'http://localhost:7430' }).body)
      .toContain('Exec=env PATH=/opt/bun/bin:/usr/bin FRONTIER_PUBLIC_API_URL=http://localhost:7430 /opt/bun/bin/bun ')
    expect(launcher(root, { api: null }).body).not.toContain('FRONTIER_PUBLIC_API_URL')
  })

  test('release: the entry opens the release shell, and the debug default is unchanged', () => {
    const root = appRoot('install-release')
    scaffoldDesktopSurface({ root, appName: 'install-release' })
    expect(launcher(root, { release: true }).body)
      .toContain('Exec=env PATH=/opt/bun/bin:/usr/bin /opt/bun/bin/bun /src/cli/bin/fli.js desktop:run --no-build --release\n')
    expect(launcher(root).body).not.toContain('--release')
  })

  test('an Exec argument is quoted for both of the parses it gets', () => {
    const root = appRoot('install-quote')
    scaffoldDesktopSurface({ root, appName: 'install-quote' })
    const { body } = launcher(root, { path: '/a b:/c$d', bun: '/x\\y/bun' })
    expect(body).toContain('"PATH=/a b:/c\\\\$d"')
    expect(body).toContain('"/x\\\\\\\\y/bun"')
  })

  test('no crate is no entry', () => {
    expect(launcher(join(ROOT, 'nowhere'))).toBeNull()
  })

  // The launcher entry is the install; the shortcut is a convenience that must not fail it.
  test('capture install-shortcut runs only when capture is on PATH, and a refusal is reported, not thrown', () => {
    const calls = []
    const run = status => (...args) => (calls.push(args), { status, stdout: 'bound\n', stderr: '' })
    expect(captureShortcut({ has: () => false, run: run(0) })).toEqual({ state: 'missing' })
    expect(calls).toEqual([])
    expect(captureShortcut({ has: c => c === 'capture', run: run(0) })).toEqual({ state: 'done', output: 'bound' })
    expect(calls[0].slice(0, 2)).toEqual(['capture', ['install-shortcut']])
    expect(captureShortcut({ has: () => true, run: run(1) }).state).toBe('failed')
    expect(captureShortcut({ has: () => true, run: () => ({ status: null, error: new Error('ENOENT') }) }))
      .toEqual({ state: 'failed', output: 'ENOENT' })
  })
})

// FJS-2068 — `tauri = "2"` with no lock resolves to whatever Tauri is newest, and
// a toolchain older than that release refuses before compiling anything.
describe('the shell builds on the toolchain the machine has', () => {
  test('Cargo.toml resolves dependencies against the installed rustc', () => {
    const root = appRoot('msrv')
    scaffoldDesktopSurface({ root, appName: 'msrv', wraps: 'web' })
    const toml = readFileSync(join(root, 'desktop/shell/Cargo.toml'), 'utf8')
    expect(toml).toMatch(/^resolver\s*=\s*"3"$/m)
  })
})

// FJS-3921 — the API a desktop window starts must name the shell's page origins,
// every OS's spelling, or its socket upgrade is refused under cors '*'.
describe('the env desktop:run and dev:desktop start the API with', () => {
  test('the port, and both Tauri spellings', () => {
    expect(desktopApiEnv(8100, { inherited: undefined })).toEqual({
      FRONTIER_PORT_BE:      '8100',
      FRONTIER_CORS_ORIGINS: 'tauri://localhost,http://tauri.localhost',
    })
  })

  test('an inherited list is kept first, and a page origin is added once', () => {
    const env = desktopApiEnv(8100, { inherited: 'https://app.example.com, tauri://localhost', pages: ['http://localhost:7300'] })
    expect(env.FRONTIER_CORS_ORIGINS).toBe('https://app.example.com,tauri://localhost,http://tauri.localhost,http://localhost:7300')
  })
})

// FJS-D1815: `--sidecar` is the same surface with the shell starting its own
// API. Off, nothing changes — the byte-for-byte example above is that proof.
describe('--sidecar: the shell starts its own API', () => {
  const API = {
    'api/index.ts': "import app from './src/app.ts'\nawait app.start()\n",
    'api/config/junction.config.js': "import { x } from '@frontierjs/caravan/config'\nexport default { app: { name: 'shop', apiPrefix: '/v1' } }\n",
    'api/src/app.ts': [
      "import { createApp,",
      "  channels } from '@frontierjs/junction'",
      "import type { Ctx } from '@frontierjs/junction/types'",
      "import '@frontierjs/notifications'",
      "export { thing } from '@frontierjs/litestone/storage'",
      "// import { gone } from '@frontierjs/commented'",
      "const lazy = () => import('@frontierjs/print-kit')",
      "import schema from '@frontierjs/auth/schema.lite'",
      "import jpeg from 'jpeg-js'",
    ].join('\n') + '\n',
    'api/src/services/a.service.ts': "import { $ } from '@frontierjs/junction'\n",
    'api/test/a.test.ts': "import { t } from '@frontierjs/test-only'\n",
    'api/src/b.test.ts': "import { t } from '@frontierjs/also-test'\n",
  }

  test('the compiled-in packages are derived from the API\'s own imports', () => {
    const root = appRoot('derive', API)
    expect(frontierSpecifiers(importSpecifiers(apiModules(root, nodeFs, nodePath)))).toEqual([
      '@frontierjs/caravan/config',
      '@frontierjs/junction',
      '@frontierjs/litestone/storage',
      '@frontierjs/notifications',
      '@frontierjs/print-kit',
    ])
  })

  test('off, no piece of it is written', () => {
    const root = appRoot('plain', API)
    const { written } = scaffoldDesktopSurface({ root, appName: 'shop', wraps: 'web' })
    expect(written.some(f => f.includes('sidecar') || f.endsWith('default.json'))).toBe(false)
    const main = readFileSync(join(root, 'desktop', 'shell', 'src', 'main.rs'), 'utf8')
    expect(main).not.toContain('TrayIconBuilder')
    expect(readFileSync(join(root, 'desktop', 'config', 'desktop.config.js'), 'utf8')).not.toContain('sidecar')
  })

  test('on, every piece is written, named for the app and never for vellum', () => {
    const root = appRoot('side', API)
    const { written } = scaffoldDesktopSurface({ root, appName: '@acme/shop', wraps: 'web', sidecar: true })
    for (const f of ['sidecar/launcher.ts', 'sidecar/make-sidecar.ts', 'sidecar/bundled.ts', 'shell/capabilities/default.json'])
      expect(written).toContain(`desktop/${f}`)
    const read = (f) => readFileSync(join(root, 'desktop', f), 'utf8')
    for (const f of written.filter(f => f.startsWith('desktop/') && !f.endsWith('.png')))
      expect(readFileSync(join(root, f), 'utf8'), f).not.toMatch(/vellum|immich|thod|__SLUG__|__PRODUCT__|__API_PREFIX__/)

    expect(read('config/desktop.config.js')).toMatch(/\n  sidecar: true,\n/)
    const conf = JSON.parse(read('shell/tauri.conf.json'))
    expect(conf.bundle.externalBin).toEqual(['sidecar/shop-api'])
    expect(conf.bundle.resources).toEqual({ 'sidecar/app/': 'app/' })
    expect(conf.app.withGlobalTauri).toBe(true)
    expect(JSON.parse(read('shell/capabilities/default.json')).permissions).toEqual(['dialog:allow-open'])
    const cargo = read('shell/Cargo.toml')
    for (const dep of ['features = ["tray-icon"]', 'tauri-plugin-autostart', 'tauri-plugin-dialog', 'tauri-plugin-single-instance'])
      expect(cargo).toContain(dep)
    expect(cargo).not.toContain('tauri-plugin-fs')
    expect(read('shell/.gitignore')).toContain('/sidecar/')

    const main = read('shell/src/main.rs')
    for (const piece of [
      'const SIDECAR: &str = "shop-api"',            // the binary Tauri copies beside the shell
      'globalThis.__sierraApiUrl',                    // the run-time origin
      '"FRONTIER_SIDECAR_LIFELINE", "1"',                  // stdin lifeline
      'fn supervise(', 'MAX_DEATHS',                  // restart on the same port, then give up
      'TrayIconBuilder', '"Start at login"', 'tauri_plugin_single_instance::init',
      'api.prevent_close()',                          // close to tray
      'GET /v1/health',                               // the app's apiPrefix
      'glib::set_application_name("shop")',           // FJS-3966: the tray's title
      '.title("shop")',
    ]) expect(main, piece).toContain(piece)
    // FJS-3961: the API's files get their own directory per profile, never the
    // identifier's directory itself, which the webview's storage shares.
    expect(main).toContain('fn api_data_dir(')
    expect(main).toMatch(/if cfg!\(debug_assertions\) \{ "api-debug" \} else \{ "api" \}/)
    expect(main).not.toMatch(/let data = app\.path\(\)\.app_data_dir\(\)/)
    // Lathe Q13: the webview delivers the browser's chords on Linux only.
    expect(main).toMatch(/#\[cfg\(target_os = "linux"\)\]\n\s+init\.push_str\("globalThis\.__frontierShell = \{ browserChords: true \};/)
    // Debug-only, as in the shell this was lifted from.
    expect(main).toMatch(/#\[cfg\(debug_assertions\)\]\n#\[tauri::command\]\nfn probe_close/)
    expect(main).toMatch(/fn break_restarts\(\) -> bool \{\n    cfg!\(debug_assertions\) &&/)

    const build = read('deploy/build.mjs')
    expect(build).toContain("join(DESKTOP, 'sidecar', 'make-sidecar.ts'), '--target', target]")
    expect(build).toContain("bundleNames(dist, '__sierraApiUrl')")
    for (const fn of [apiModules, importSpecifiers, withRelativeImports, frontierSpecifiers, npmImports]) expect(read('sidecar/sidecar-fns.ts')).toContain(fn.toString())
    expect(read('sidecar/bundled.ts')).toBe(bundledSource(frontierSpecifiers(importSpecifiers(apiModules(root, nodeFs, nodePath)))))
    expect(read('sidecar/launcher.ts')).toContain('shop-api: no API at')

    for (const f of ['deploy/build.mjs', 'config/desktop.config.js']) {
      const r = spawnSync('node', ['--check', join(root, 'desktop', f)], { encoding: 'utf8' })
      expect(r.status, `${f}: ${r.stderr}`).toBe(0)
    }
    for (const f of ['sidecar/make-sidecar.ts', 'sidecar/sidecar-fns.ts', 'sidecar/launcher.ts', 'sidecar/bundled.ts']) {
      const r = spawnSync('bun', ['build', '--no-bundle', join(root, 'desktop', f)], { encoding: 'utf8' })
      expect(r.status, `${f}: ${r.stderr}`).toBe(0)
    }
  })

  // FJS-4184: the inlined functions are Bun's transpiled JS, so a strict app tsconfig failed on them.
  test('make-sidecar.ts passes a strict typecheck', () => {
    const root = appRoot('side-tsc', API)
    scaffoldDesktopSurface({ root, appName: 'shop', wraps: 'web', sidecar: true })
    const tsc = join(EXAMPLE, '..', 'node_modules', '.bin', 'tsc')
    const r = spawnSync(tsc, ['--noEmit', '--strict', '--skipLibCheck', '--target', 'esnext', '--module', 'esnext',
      '--moduleResolution', 'bundler', '--allowImportingTsExtensions', '--types', 'bun-types', '--typeRoots', join(EXAMPLE, '..', 'node_modules'),
      join(root, 'desktop', 'sidecar', 'make-sidecar.ts')], { encoding: 'utf8', timeout: 120000 })
    expect(r.stdout + r.stderr).toBe('')
  }, 120_000)

  // FJS-4246: an API that states no prefix mounts /health, not /api/health.
  test('the shell polls where the API serves health, not at a guessed /api', () => {
    const noPrefix = appRoot('side-noprefix', { 'api/index.ts': '', 'api/src/app.ts': '', 'api/config/junction.config.js': "export default { app: { name: 'x' } }\n" })
    scaffoldDesktopSurface({ root: noPrefix, appName: 'shop', wraps: 'web', sidecar: true })
    const main = readFileSync(join(noPrefix, 'desktop', 'shell', 'src', 'main.rs'), 'utf8')
    expect(main).toContain('GET /health HTTP/1.0')
    expect(main).not.toContain('/api/health')
    expect(main).not.toContain('__API_PREFIX__')
    const inApp = appRoot('side-appts', { 'api/index.ts': '', 'api/src/app.ts': "createApp({ config: { apiPrefix: '/v2' } })\n" })
    scaffoldDesktopSurface({ root: inApp, appName: 'shop', wraps: 'web', sidecar: true })
    expect(readFileSync(join(inApp, 'desktop', 'shell', 'src', 'main.rs'), 'utf8')).toContain('GET /v2/health HTTP/1.0')
  })

  test('the npm packages are derived from imports, declared or not', () => {
    const root = appRoot('npm-derive', API)
    const specs = importSpecifiers(apiModules(root, nodeFs, nodePath))
    expect(npmImports(specs, ['jpeg-js', 'vite', '@scope/pkg'])).toEqual(['jpeg-js'])
    expect(npmImports(['@scope/pkg/sub', 'lodash/fp'], ['@scope/pkg', 'lodash'])).toEqual(['@scope/pkg', 'lodash'])
  })

  // FJS-3959: copying every declared dependency whole shipped the web-only ones
  // and none of an imported package's own dependencies.
  test('staging copies what the API imports and its dependencies, not the rest', () => {
    const root = appRoot('side-npm', {
      'api/index.ts': "import jpeg from 'jpeg-js'\nconsole.log(jpeg)\n",
      'package.json': JSON.stringify({ name: 'shop', dependencies: { 'jpeg-js': '^1', vite: '^5' } }),
      'node_modules/jpeg-js/package.json': JSON.stringify({ name: 'jpeg-js', dependencies: { 'inner-dep': '^1' }, optionalDependencies: { 'absent-opt': '^1' } }),
      'node_modules/jpeg-js/index.js': 'module.exports = {}\n',
      'node_modules/inner-dep/package.json': JSON.stringify({ name: 'inner-dep', dependencies: { '@sc/leaf': '^1' } }),
      'node_modules/inner-dep/index.js': 'module.exports = {}\n',
      'node_modules/@sc/leaf/package.json': JSON.stringify({ name: '@sc/leaf' }),
      'node_modules/vite/package.json': JSON.stringify({ name: 'vite' }),
    })
    scaffoldDesktopSurface({ root, appName: 'shop', wraps: 'web', sidecar: true })
    const r = spawnSync('bun', [join(root, 'desktop', 'sidecar', 'make-sidecar.ts')], { cwd: root, encoding: 'utf8', timeout: 120000 })
    expect(r.status, r.stderr).toBe(0)
    const nm = join(root, 'desktop', 'shell', 'sidecar', 'app', 'node_modules')
    for (const p of ['jpeg-js', 'inner-dep', '@sc/leaf']) expect(nodeFs.existsSync(join(nm, p, 'package.json')), p).toBe(true)
    expect(nodeFs.existsSync(join(nm, 'vite'))).toBe(false)
  }, 120_000)

  // FJS-3970: a fresh copy has no node_modules; the copy step named no cause.
  test('a dependency that is not installed is refused by name, saying to install', () => {
    const root = appRoot('side-noinstall', { ...API, 'package.json': JSON.stringify({ name: 'shop', dependencies: { 'jpeg-js': '^0.4.4' } }) })
    scaffoldDesktopSurface({ root, appName: 'shop', wraps: 'web', sidecar: true })
    const r = spawnSync('bun', [join(root, 'desktop', 'sidecar', 'make-sidecar.ts')], { cwd: root, encoding: 'utf8', timeout: 60000 })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("make-sidecar: 'jpeg-js' is not installed")
    expect(r.stderr).toContain('bun install')
    expect(r.stderr).not.toContain('ENOENT')
  }, 60_000)

  // FJS-4795: a compiled binary reads no package.json `imports` for the files it
  // loads from disk, and nothing under shared/ or db/ but the schema was staged.
  test('the built sidecar loads what the API imports through #shared/ and #db/, in a Worker too', () => {
    const root = appRoot('side-imports', {
      'package.json': JSON.stringify({ name: 'shop', type: 'module', imports: { '#db/*': './db/*', '#shared/*': './shared/*' }, dependencies: { 'only-shared': '^1' } }),
      'node_modules/only-shared/package.json': JSON.stringify({ name: 'only-shared', type: 'module', main: 'index.js' }),
      'node_modules/only-shared/index.js': "export const dep = 'dep'\n",
      'shared/word.ts': "import { dep } from 'only-shared'\nimport { tail } from './nested/tail.ts'\nexport const word: string = `word-${dep}-${tail}`\n",
      'shared/nested/tail.ts': "import { seed } from '#db/seed-word.ts'\nexport const tail = seed\n",
      'shared/lazy.ts': "export const lazy = 'lazy'\n",
      'shared/web-only.ts': "export const unused = 'unused'\n",
      'db/seed-word.ts': "import extra from './extra.json'\nexport const seed: string = extra.word\n",
      'db/extra.json': '{ "word": "json" }\n',
      'db/app.db': 'the rows of whoever built it',
      'api/index.ts': [
        "import type { Row } from '#db/schema.d.ts'",
        "import { word, // the app's own",
        "} from '#shared/word.ts'",
        "const { lazy } = await import('#shared/lazy.ts')",
        "const w = new Worker(new URL('./src/search.worker.ts', import.meta.url))",
        'w.onerror = (e) => { console.error(e.message); process.exit(1) }',
        "w.onmessage = (e: MessageEvent<Row>) => { console.log(`main ${word} ${lazy}, worker ${e.data}`); process.exit(0) }",
      ].join('\n') + '\n',
      'api/src/search.worker.ts': "import { word } from '#shared/word.ts'\npostMessage(word)\n",
    })
    scaffoldDesktopSurface({ root, appName: 'shop', wraps: 'web', sidecar: true })
    const host = `bun-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`
    const make = spawnSync('bun', [join(root, 'desktop', 'sidecar', 'make-sidecar.ts'), '--target', host], { cwd: root, encoding: 'utf8', timeout: 120000 })
    expect(make.status, make.stderr).toBe(0)
    // Away from the app, so nothing resolves through the app's own package.json.
    const out = join(ROOT, 'side-imports-installed')
    nodeFs.cpSync(join(root, 'desktop', 'shell', 'sidecar'), out, { recursive: true })
    const run = spawnSync(join(out, nodeFs.readdirSync(out).find((f) => f.startsWith('shop-api-'))), [], { cwd: out, encoding: 'utf8', timeout: 60000 })
    expect(run.stderr).toBe('')
    expect(run.stdout).toBe('main word-dep-json lazy, worker word-dep-json\n')
    // Only what the API reaches ships: db/ also holds the builder's own database.
    expect(existsSync(join(out, 'app', 'db', 'app.db'))).toBe(false)
    expect(existsSync(join(out, 'app', 'shared', 'web-only.ts'))).toBe(false)
  }, 120_000)

  test('a # import that names no file of the app is refused by name', () => {
    const root = appRoot('side-badimport', {
      'package.json': JSON.stringify({ name: 'shop', type: 'module', imports: { '#shared/*': './shared/*' } }),
      'api/index.ts': "import { word } from '#shared/gone.ts'\nconsole.log(word)\n",
    })
    scaffoldDesktopSurface({ root, appName: 'shop', wraps: 'web', sidecar: true })
    const r = spawnSync('bun', [join(root, 'desktop', 'sidecar', 'make-sidecar.ts')], { cwd: root, encoding: 'utf8', timeout: 60000 })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("make-sidecar: api/index.ts imports '#shared/gone.ts'")
  }, 60_000)
})

describe('the shell builds on Windows', () => {
  // tauri-build refuses a Windows build with no .ico to embed in the exe; a
  // Linux build never asks, so only this test notices it missing.
  test('icon.ico is one icon entry holding the PNG as it is', () => {
    const png = desktopIcon()
    const ico = desktopIconIco(png)
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 1])
    expect([ico[6], ico[7], ico.readUInt16LE(12)]).toEqual([32, 32, 32])
    expect(ico.readUInt32LE(14)).toBe(png.length)
    expect(ico.subarray(ico.readUInt32LE(18)).equals(png)).toBe(true)
  })

  test('both shapes write it and list it after the PNG', () => {
    for (const sidecar of [false, true]) {
      const root = mkdtempSync(join(tmpdir(), 'fjs-desktop-ico-'))
      mkdirSync(join(root, 'api'), { recursive: true })
      try {
        const { written } = scaffoldDesktopSurface({ root, appName: 'ico', wraps: 'web', sidecar })
        expect(written).toContain('desktop/shell/icons/icon.ico')
        const conf = JSON.parse(readFileSync(join(root, 'desktop', 'shell', 'tauri.conf.json'), 'utf8'))
        expect(conf.bundle.icon).toEqual(['icons/icon.png', 'icons/icon.ico'])
      } finally { rmSync(root, { recursive: true, force: true }) }
    }
  })
})
