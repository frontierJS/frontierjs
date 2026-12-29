/*
 * test/install-host.test.js — the front door: `install.sh`, the installer inside
 * the cli tarball, and the two scaffolds a newcomer runs first.
 */
import { test, expect, afterAll } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'

import { APP_DEV_DEPS, FJS_PACKAGES, FJS_TRANSITIVE } from '../core/app-config.js'
import { installFli, installManifest, isHostInstall } from '../core/install-host.js'
import { packageHostUrl } from '../core/package-host.js'

const CLI   = resolve(import.meta.dir, '..')
const roots = []
const temp  = () => { const d = mkdtempSync(join(tmpdir(), 'fjs-install-')); roots.push(d); return d }
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })

test('the installer resolves with no node_modules in reach', () => {
  const built = spawnSync(process.execPath, ['-e', `
    const seen = new Set(), todo = [process.argv[1]]
    const t = new Bun.Transpiler({ loader: 'js' })
    while (todo.length) {
      const f = todo.pop(); if (seen.has(f)) continue; seen.add(f)
      for (const { path } of t.scanImports(await Bun.file(f).text())) {
        if (path.startsWith('.')) todo.push(require('path').resolve(f, '..', path))
        else if (!require('module').isBuiltin(path) && path !== 'bun') { console.log(f, path); process.exitCode = 1 }
      }
    }`, join(CLI, 'core/install-host.js')], { encoding: 'utf8' })
  expect(built.stdout + built.stderr).toBe('')
  expect(built.status).toBe(0)
})

test('every framework package fli can reach comes off the release host', () => {
  const { dependencies, overrides } = installManifest('9.9.9')
  expect(dependencies).toEqual({ '@frontierjs/cli': packageHostUrl('@frontierjs/cli', '9.9.9') })
  const pins = { ...FJS_PACKAGES, ...APP_DEV_DEPS, ...FJS_TRANSITIVE }
  const own  = JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8')).dependencies
  for (const name of Object.keys(own)) expect(overrides[name]).toBe(packageHostUrl(name, pins[name]))
  // An override of the cli would hold the install at the pin, not the version asked for.
  expect(overrides['@frontierjs/cli']).toBeUndefined()
})

test('a linked checkout is refused, and its link is left alone', () => {
  const home = temp(), binDir = join(home, 'bin'), src = join(home, 'packages/cli/bin/fli.js')
  mkdirSync(join(src, '..'), { recursive: true }); mkdirSync(binDir)
  writeFileSync(src, ''); symlinkSync(src, join(binDir, 'fli'))
  expect(() => installFli({ version: '9.9.9', dir: join(home, 'cli'), binDir })).toThrow(/runs a checkout/)
  expect(readlinkSync(join(binDir, 'fli'))).toBe(src)
})

test('a failed install leaves the fli that was there', () => {
  const home = temp(), dir = join(home, 'cli')
  mkdirSync(dir); writeFileSync(join(dir, 'marker'), 'old')
  // A version with a slash is a URL no release answers at.
  expect(() => installFli({ version: '0.0.0-none', dir, binDir: join(home, 'bin'), stdio: 'ignore' })).toThrow(/untouched/)
  expect(readFileSync(join(dir, 'marker'), 'utf8')).toBe('old')
  expect(existsSync(`${dir}.next`)).toBe(false)
}, 60_000)

test('isHostInstall knows its own directory and no other', () => {
  const dir = temp()
  expect(isHostInstall(join(dir, 'node_modules/@frontierjs/cli'), dir)).toBe(true)
  expect(isHostInstall('/somewhere/packages/cli', dir)).toBe(false)
})

test('install.sh runs the installer in the release main names', () => {
  const home = temp(), bin = join(home, 'bin'), pkg = join(home, 'package/core')
  mkdirSync(bin); mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'install-host.js'), `console.log('installer ran')`)
  spawnSync('tar', ['-czf', join(home, 'cli.tgz'), '-C', home, 'package'])
  // curl, answering the two addresses the script asks and logging each.
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
echo "$2" >> "${home}/asked"
case "$2" in
  *package.json) cat "${join(CLI, 'package.json')}" ;;
  *) cp "${home}/cli.tgz" "$4" ;;
esac
`)
  chmodSync(join(bin, 'curl'), 0o755)
  const r = spawnSync('sh', [resolve(CLI, '../../website/site/content/public/install.sh')], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  })
  const { version } = JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8'))
  expect(r.stderr).toBe('')
  expect(r.stdout).toContain('installer ran')
  expect(readFileSync(join(home, 'asked'), 'utf8')).toContain(packageHostUrl('@frontierjs/cli', version))
})

// A proxy that refused the host read as "a release may be in progress", so the
// person waited for a release that was already out (`FJS-5045`).
test('install.sh blames the release only for a 404', () => {
  const refused = (status) => {
    const home = temp(), bin = join(home, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'curl'), `#!/bin/sh
case "$2" in
  *package.json) cat "${join(CLI, 'package.json')}" ;;
  *) printf ${status}; exit 22 ;;
esac
`)
    chmodSync(join(bin, 'curl'), 0o755)
    const r = spawnSync('sh', [resolve(CLI, '../../website/site/content/public/install.sh')], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    })
    expect(r.status).toBe(1)
    return r.stderr
  }
  expect(refused('404')).toContain('is not up yet')
  for (const status of ['403', '000']) {
    expect(refused(status)).toContain(`HTTP status ${status}`)
    expect(refused(status)).toContain('has to allow packages.frontierjs.com')
    expect(refused(status)).not.toContain('is not up yet')
  }
})

const appWith = () => {
  const root = temp()
  mkdirSync(join(root, 'db')); writeFileSync(join(root, 'db/schema.lite'), '')
  writeFileSync(join(root, 'package.json'), '{"name":"x"}')
  return root
}

test('a scaffolded field of any length keeps a space before its type', () => {
  const root = appWith()
  spawnSync(process.execPath, [join(CLI, 'bin/fli.js'), 'make:scaffold', 'Book', '--fields', 'title:string isFinished:boolean aMuchLongerName:text', '--project', root], { cwd: root, encoding: 'utf8' })
  const schema = readFileSync(join(root, 'db/schema.lite'), 'utf8')
  expect(schema).toMatch(/^  isFinished +Boolean$/m)
  expect(schema).toMatch(/^  aMuchLongerName +\S+$/m)
})

test('fli new with no terminal and no --auth takes the prompt\'s own default', () => {
  const root = temp()
  const r = spawnSync(process.execPath, [join(CLI, 'bin/fli.js'), 'new', 'my-app', '--no-install', '--no-git', '--source', 'url', '--project', root],
    { cwd: root, encoding: 'utf8', input: '' })
  expect(r.stdout + r.stderr).not.toContain('needs a person at a terminal')
  expect(readFileSync(join(root, 'my-app/package.json'), 'utf8')).toContain('"@frontierjs/auth": "https://packages.frontierjs.com/')
}, 60_000)
