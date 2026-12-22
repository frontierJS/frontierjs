// deploy-doctor.test.js — `fli deploy:doctor` answers a program, not only a person.
//
// FJS-2553: the summary counted failures and the command ended 0 anyway, and
// the only way to learn whether an app was ready was to scrape the colored
// ✓/✗ lines. Each case runs the real command over a real app directory.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs'
import { join, resolve, dirname } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { unexecdEntrypoint } from '../core/utils.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const doctor = (cwd, ...args) =>
  spawnSync(process.execPath, [resolve(ROOT, 'bin/fli.js'), 'deploy:doctor', ...args], {
    encoding: 'utf8', cwd, env: { ...process.env, NO_COLOR: '1' },
  })

let withConfig, noConfig

beforeAll(() => {
  // A deploy block that resolves and no Dockerfile: a failing check that needs no network.
  withConfig = mkdtempSync(join(tmpdir(), 'fli-doctor-app-'))
  writeFileSync(join(withConfig, 'package.json'), '{"name":"t","scripts":{}}')
  writeFileSync(join(withConfig, 'frontier.config.js'),
    "export default { deploy: { server: 'example.test', path: '/srv/t', app_id: 't' } }\n")
  noConfig = mkdtempSync(join(tmpdir(), 'fli-doctor-bare-'))
  writeFileSync(join(noConfig, 'package.json'), '{"name":"t"}')
  mkdirSync(join(noConfig, 'db'))
})

afterAll(() => {
  rmSync(withConfig, { recursive: true, force: true })
  rmSync(noConfig, { recursive: true, force: true })
})

describe('deploy:doctor as a program reads it', () => {

  test('a failed check exits non-zero', () => {
    const r = doctor(withConfig)
    expect(r.stdout + r.stderr).toContain('failure(s)')
    expect(r.status).not.toBe(0)
  })

  test('--json prints the rows renderCheck draws and nothing else', () => {
    const r = doctor(withConfig, '--json')
    const out = JSON.parse(r.stdout)
    expect(out.ok).toBe(false)
    expect(out.failed).toBeGreaterThan(0)
    const dockerfile = out.checks.find(c => c.name.startsWith('Dockerfile at'))
    expect(dockerfile.status).toBe('fail')
    expect(dockerfile.hint).toContain('fli make:deploy')
    expect(dockerfile.section).toBe('API container')
    expect(out.checks.find(c => c.name === 'deploy block defined').status).toBe('pass')
    expect(r.status).not.toBe(0)
  })

  test('--json with no config still prints the one failed row', () => {
    const r = doctor(noConfig, '--json')
    const out = JSON.parse(r.stdout)
    expect(out.ok).toBe(false)
    expect(out.checks[0]).toMatchObject({ name: 'frontier.config.js', status: 'fail' })
    expect(r.status).not.toBe(0)
  })

  // FJS-4756: three lines said the file was missing, one of them sent a run
  // already in the app's directory to the app's directory, and the closing line
  // was colored whatever NO_COLOR said.
  test('no config is said once, with the command that writes one, and no color codes', () => {
    const r = doctor(noConfig)
    const out = r.stdout + r.stderr
    expect(out.match(/frontier\.config\.js/g)).toHaveLength(1)
    expect(out.match(/fli make:deploy/g)).toHaveLength(1)
    expect(out).toContain(noConfig)
    expect(out).not.toContain("run this from the app's directory")
    expect(out).not.toContain('\x1b[')
    expect(r.status).not.toBe(0)
  })

  test('a config with no deploy block is said once', () => {
    const app = mkdtempSync(join(tmpdir(), 'fli-doctor-blockless-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"t"}')
      writeFileSync(join(app, 'frontier.config.js'), 'export default {}\n')
      const r = doctor(app)
      expect((r.stdout + r.stderr).match(/deploy block/g)).toHaveLength(1)
      expect(r.status).not.toBe(0)
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  test('another deploy command in an app names the scaffold, and elsewhere the directory too', () => {
    const app = mkdtempSync(join(tmpdir(), 'fli-doctor-status-'))
    const status = () => {
      const r = spawnSync(process.execPath, [resolve(ROOT, 'bin/fli.js'), 'deploy:status'], {
        encoding: 'utf8', cwd: app, env: { ...process.env, NO_COLOR: '1' },
      })
      return r.stdout + r.stderr
    }
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"t"}')
      expect(status()).toContain("run this from the app's directory")
      mkdirSync(join(app, 'db'))
      writeFileSync(join(app, 'db', 'schema.lite'), '')
      const inApp = status()
      expect(inApp).toContain('fli make:deploy --server <host> writes one')
      expect(inApp).not.toContain("run this from the app's directory")
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

})

// FJS-2433: the image make:deploy writes ran as root. The runtime stage names a
// non-root user and hands it /db, the one directory the container writes.
describe('the Dockerfile make:deploy writes', () => {
  test('the runtime stage runs as a non-root user that owns /db', () => {
    const app = mkdtempSync(join(tmpdir(), 'fli-mkdeploy-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"t","scripts":{}}')
      const r = spawnSync(process.execPath, [resolve(ROOT, 'bin/fli.js'), 'make:deploy'], {
        encoding: 'utf8', cwd: app, env: { ...process.env, NO_COLOR: '1' },
      })
      expect(r.status).toBe(0)
      const runtime = readFileSync(join(app, 'deploy', 'Dockerfile'), 'utf8').split(`FROM oven/bun:${Bun.version}-slim`)[1]
      expect(runtime).toMatch(/^USER bun$/m)
      expect(runtime).toMatch(/chown bun:bun \/db/)
      // the user line comes after every RUN, which needs root, and before CMD
      expect(runtime.indexOf('USER bun')).toBeGreaterThan(runtime.lastIndexOf('\nRUN '))
      expect(runtime.indexOf('USER bun')).toBeLessThan(runtime.indexOf('CMD '))
      // FJS-3943: the app, not sh, is PID 1, or it never hears SIGTERM
      expect(unexecdEntrypoint(runtime)).toBeNull()
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

// FJS-3212: `*.test.ts` matches at the context root only, so api/test/ shipped
// in every production image. Read through the same matcher `02b-build-check` uses.
describe('the .dockerignore make:deploy writes', () => {
  test('a test file or test directory under a surface is excluded', async () => {
    const { parseDockerignore, ignoreDecision } = await import('../core/build-check.js')
    const app = mkdtempSync(join(tmpdir(), 'fli-mkdeploy-ignore-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"t","scripts":{}}')
      const r = spawnSync(process.execPath, [resolve(ROOT, 'bin/fli.js'), 'make:deploy'], {
        encoding: 'utf8', cwd: app, env: { ...process.env, NO_COLOR: '1' },
      })
      expect(r.status).toBe(0)
      const pats = parseDockerignore(readFileSync(join(app, '.dockerignore'), 'utf8'))
      for (const p of ['api/test/app.test.ts', 'api/test/fixtures/seed.json', 'api/src/x.test.js', 'x.test.ts']) {
        expect([p, ignoreDecision(p, pats)]).toEqual([p, 'ignored'])
      }
      expect(ignoreDecision('api/src/app.ts', pats)).toBe('included')
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })

  // FJS-3524: a denylist let in every surface and every kind of file it did not
  // name. An allowlist is checked against the Dockerfile written beside it, so a
  // path one COPYs is never one the other drops.
  test('lets in what the Dockerfile copies and nothing else', async () => {
    const { parseDockerignore, ignoreDecision } = await import('../core/build-check.js')
    const app = mkdtempSync(join(tmpdir(), 'fli-mkdeploy-allow-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"t","scripts":{}}')
      const r = spawnSync(process.execPath, [resolve(ROOT, 'bin/fli.js'), 'make:deploy'], {
        encoding: 'utf8', cwd: app, env: { ...process.env, NO_COLOR: '1' },
      })
      expect(r.status).toBe(0)
      const ignore = readFileSync(join(app, '.dockerignore'), 'utf8')
      const pats = parseDockerignore(ignore)
      for (const p of ['api/src/app.ts', 'db/schema.lite', 'db/migrations/main/1_x.sql',
        'deploy/generated/app-manifest.json', 'tsconfig.json']) {
        expect([p, ignoreDecision(p, pats)]).toEqual([p, 'included'])
      }
      for (const p of ['desktop/shell/target/x', 'widgets/a.mesa', 'cli/x.js', 'web/src/x.mesa',
        '.env.production', '.git/HEAD', 'api/node_modules/x/index.js', 'db/audit/auditTrail.jsonl',
        'db/app.db-wal', 'db/backups/x.db', 'move-report.json']) {
        expect([p, ignoreDecision(p, pats)]).toEqual([p, 'ignored'])
      }
      const dockerfile = readFileSync(join(app, 'deploy', 'Dockerfile'), 'utf8')
      for (const [, from] of dockerfile.matchAll(/^COPY (?!--from)(\S+)/gm)) {
        expect(ignore).toContain(`!${from}`)
      }
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})

// FJS-3733: deploy ships `git archive HEAD` from the local tree and never pulls,
// so an app with no remote read "the server pulls from origin" as a blocker.
describe('deploy:doctor source-control checks match what ships', () => {
  test('no remote: no upstream check, and the dirty warning does not name origin', () => {
    const app = mkdtempSync(join(tmpdir(), 'fli-doctor-git-'))
    try {
      writeFileSync(join(app, 'package.json'), '{"name":"t","scripts":{}}')
      writeFileSync(join(app, 'frontier.config.js'),
        "export default { deploy: { server: 'example.test', path: '/srv/t', app_id: 't' } }\n")
      const git = (...a) => spawnSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' })
      git('init', '-q', '-b', 'main')
      git('add', '.')
      git('commit', '-q', '-m', 'init')
      writeFileSync(join(app, 'later.txt'), 'x')

      const out = JSON.parse(doctor(app, '--json').stdout)
      const names = out.checks.map(c => c.name)
      expect(names).not.toContain('upstream tracking')
      expect(names).not.toContain('commits pushed')
      const dirty = out.checks.find(c => c.name === 'uncommitted changes')
      expect(dirty.status).toBe('warn')
      expect(dirty.hint).not.toContain('origin')
      expect(dirty.hint).toContain('not in the shipped commit')
    } finally {
      rmSync(app, { recursive: true, force: true })
    }
  })
})
