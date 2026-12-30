/*
 * build-checkout.test.js — a repository is a stranger's code: what its links
 * may reach during a build, and two builds of one app at once.
 */

import { test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSigningKeys, signRequest } from '@frontierjs/toolbelt/signature'
import { createDocker } from '../src/docker.js'
import { createOutpostServer } from '../src/server.js'
import { LIMITS } from '../src/static.js'
import { writeUnlinked } from '../src/dockerfile.js'

const DIGEST = 'sha256:' + 'ab'.repeat(32)
const COMMIT = 'c0ffee'.padEnd(40, '0')
const temp = () => mkdtempSync(join(tmpdir(), 'outpost-hunt-'))

// `hook` sees every argv first and may answer in the runner's place.
function machine(hook = () => undefined) {
  const workDir = temp()
  const calls = []
  const run = async (argv, opts) => {
    calls.push(argv)
    if (argv[0] === 'ssh-keygen') {
      const at = argv[argv.indexOf('-f') + 1]
      writeFileSync(at, 'fake', { mode: 0o600 })
      writeFileSync(`${at}.pub`, 'ssh-ed25519 AAAA fake\n')
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    const said = await hook(argv, opts, workDir)
    if (said) return { exitCode: 0, stdout: '', stderr: '', ...said }
    if (argv[0] === 'test') return { exitCode: 1, stdout: '', stderr: '' }
    if (argv.includes('rev-parse')) return { exitCode: 0, stdout: COMMIT + '\n', stderr: '' }
    if (argv[1] === 'image') return { exitCode: 0, stdout: DIGEST + '\n', stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  }
  const docker = createDocker({ appsDir: temp(), run, workDir, deployKeyDir: temp() })
  return { docker, run, calls, workDir, argv: () => calls.map(c => c.join(' ')) }
}

// ─── links a repository commits ──────────────────────────────────────────────

async function storedFileBuild(link) {
  const outside = join(temp(), 'outpost.env')
  writeFileSync(outside, 'SECRET=1\n')
  const m = machine((argv) => {
    if (argv[1] !== 'clone') return
    const dir = argv.at(-1)
    mkdirSync(dir, { recursive: true })
    if (link) symlinkSync(outside, `${dir}/Dockerfile.basecamp`)
  })
  const res = await m.docker.build({ appId: 'app-1', image: 'x', source: { kind: 'git', repo: 'r', dockerfile: 'FROM stored\n' } }).catch(e => e)
  return { res, outside: readFileSync(outside, 'utf8') }
}

test('a repository link at Dockerfile.basecamp is not written through', async () => {
  expect((await storedFileBuild(true)).outside).toBe('SECRET=1\n')
})
test('a stored Dockerfile is written into the clone', async () => {
  const { res, outside } = await storedFileBuild(false)
  expect(res.dockerfile).toBe('Dockerfile.basecamp')
  expect(outside).toBe('SECRET=1\n')
})

async function lockfileBuild(link) {
  const outside = join(temp(), 'outpost.env')
  writeFileSync(outside, 'SECRET=1\n')
  let inContext = null
  const m = machine((argv) => {
    if (argv[1] === 'clone') {
      const dir = argv.at(-1)
      mkdirSync(dir, { recursive: true })
      writeFileSync(`${dir}/Dockerfile`, 'FROM oven/bun\nCOPY deploy/generated/ ./deploy/generated/\n')
      writeFileSync(`${dir}/package.json`, '{}')
      if (link) symlinkSync(outside, `${dir}/bun.lock`)
      else writeFileSync(`${dir}/bun.lock`, '{}')
    }
    if (argv[1] === 'build') {
      const f = `${argv.at(-1)}/deploy/generated/bun.lock`
      inContext = existsSync(f) ? readFileSync(f, 'utf8') : ''
    }
  })
  await m.docker.build({ appId: 'app-1', image: 'x', source: { kind: 'git', repo: 'r' } }).catch(() => {})
  return inContext
}

test('a bun.lock symlink leaving the clone puts no host file in the build context', async () => {
  expect(await lockfileBuild(true) ?? '').not.toContain('SECRET')
})
test('a regular bun.lock is copied', async () => {
  expect(await lockfileBuild(false)).toBe('{}')
})

// ─── links a build leaves ────────────────────────────────────────────────────

// The fake vite run is the repository code: it leaves a link in its output.
async function leftLink(shape) {
  const host = temp()
  writeFileSync(`${host}/signing.key`, 'SECRET')
  const m = machine((argv, _, workDir) => {
    if (!argv.includes('vite')) return
    const out = `${workDir}/app-1.web/.web-release`
    if (shape === 'root') return void symlinkSync(host, out)
    mkdirSync(out, { recursive: true })
    writeFileSync(`${out}/index.html`, 'hi')
    if (shape === 'sub') symlinkSync(host, `${out}/k`)
  })
  const dir = `${m.workDir}/app-1.web`
  mkdirSync(`${dir}/web/config`, { recursive: true })
  writeFileSync(`${dir}/web/config/vite.config.js`, '')
  writeFileSync(`${dir}/package.json`, '{}')
  const res = await m.docker.webBuild({ appId: 'app-1', source: { kind: 'git', repo: 'r' }, commit: COMMIT }).catch(e => ({ files: [], error: e.message }))
  return res.files.map(f => [f.path, Buffer.from(f.content_base64, 'base64').toString()])
}
const leaked = (files) => files.filter(([, text]) => text === 'SECRET')

test('an output folder that is a symlink publishes no host file', async () => {
  expect(leaked(await leftLink('root'))).toEqual([])
})
test('a symlinked subfolder of the output publishes no host file', async () => {
  expect(leaked(await leftLink('sub'))).toEqual([])
})
test('a plain output answers its files', async () => {
  expect(await leftLink('none')).toEqual([['index.html', 'hi']])
})

// ─── the publish limits ──────────────────────────────────────────────────────

async function sizedBuild(size) {
  const m = machine((argv, _, workDir) => {
    if (!argv.includes('vite')) return
    mkdirSync(`${workDir}/app-1.web/.web-release`, { recursive: true })
    writeFileSync(`${workDir}/app-1.web/.web-release/video.mp4`, Buffer.alloc(size))
  })
  const dir = `${m.workDir}/app-1.web`
  mkdirSync(`${dir}/web/config`, { recursive: true })
  writeFileSync(`${dir}/web/config/vite.config.js`, '')
  writeFileSync(`${dir}/package.json`, '{}')
  return m.docker.webBuild({ appId: 'app-1', source: { kind: 'git', repo: 'r' }, commit: COMMIT })
    .then(r => `answered ${r.files.length}`, e => e.message)
}

test('a file over the static publish per-file limit is refused by name', async () => {
  expect(await sizedBuild(LIMITS.fileBytes + 1)).toContain('video.mp4')
})
test('a file at the limit is answered', async () => {
  expect(await sizedBuild(LIMITS.fileBytes)).toBe('answered 1')
})

// ─── two builds of one app ───────────────────────────────────────────────────

// git, rm and the upload act on real files, so two calls can trample each other.
function site() {
  const uploaded = {}
  let release
  const gate = new Promise(r => { release = r })
  const m = machine(async (argv) => {
    if (argv[0] === 'rm') { for (const p of argv.slice(2)) rmSync(p, { recursive: true, force: true }); return {} }
    if (argv.includes('fetch')) {
      const dir = argv[argv.indexOf('-C') + 1]
      mkdirSync(dir, { recursive: true })
      writeFileSync(`${dir}/BRANCH`, argv.at(-1).split(':')[0].replace('+refs/heads/', ''))
    }
    if (argv.includes('deploy')) {
      const alias = argv.at(-1)
      const dir = argv.find(a => a.endsWith('target=/src')).match(/source=([^,]+)/)[1]
      if (alias === 'one') await gate
      try { uploaded[alias] = readFileSync(`${dir}/BRANCH`, 'utf8') } catch { uploaded[alias] = 'checkout gone' }
      return { stdout: `https://${alias}-s.k.workers.dev\n` }
    }
  })
  const preview = (alias) => m.docker.sitePreview({ appId: 'app-1', source: { kind: 'git', repo: 'r' },
    branch: `draft/${alias}`, alias, token: 't', accountId: 'a' })
  return { preview, uploaded, release }
}

test('overlapping previews of one app each upload their own branch', async () => {
  const s = site()
  const one = s.preview('one')
  await Bun.sleep(50)
  const two = s.preview('two')
  await Bun.sleep(50)
  s.release()
  await Promise.all([one, two])
  expect(s.uploaded).toEqual({ one: 'draft/one', two: 'draft/two' })
})
test('previews one after the other upload their own branch', async () => {
  const s = site()
  s.release()
  await s.preview('one')
  await s.preview('two')
  expect(s.uploaded).toEqual({ one: 'draft/one', two: 'draft/two' })
})

const hub = await generateSigningKeys()
const me  = await generateSigningKeys()
let nonce = 0

async function race(second) {
  const log = []
  let release
  const gate = new Promise(r => { release = r })
  let builds = 0
  const m = machine(async (argv) => {
    if (argv[1] === 'clone' || argv.includes('reset')) log.push('tree written')
    if (argv[1] === 'build') {
      const n = ++builds
      log.push(`build ${n} start`)
      if (n === 1) await gate
      log.push(`build ${n} end`)
    }
    if (argv[0] === 'test') return { exitCode: 1 }
  })
  mkdirSync(`${m.workDir}/app-1`, { recursive: true })
  writeFileSync(`${m.workDir}/app-1/Dockerfile`, 'FROM x\n')
  const server = createOutpostServer({ serverId: 's', signingKey: me.privateKey, hubKey: hub.publicKey, basecampUrl: 'http://b.test',
    version: '0', workDir: m.workDir, caddyAdmin: 'http://127.0.0.1:1', deployKeyDir: temp(), appsDir: temp(), releasesDir: temp() },
    { docker: m.docker, log: { warn() {}, error() {} } })
  const post = async () => {
    const body = JSON.stringify({ app_id: 'app-1', source: { kind: 'git', repo: 'r' } })
    const headers = await signRequest({ privateKey: hub.privateKey, method: 'POST', path: '/build', body,
      timestamp: Math.floor(Date.now() / 1000), nonce: `n${++nonce}` })
    return server.handle(new Request('http://o.test/build', { method: 'POST', headers, body }))
  }
  const first = post()
  await Bun.sleep(100)
  const other = second === 'build' ? post() : first.then(post)
  await Bun.sleep(100)
  const during = [...log]
  release()
  const res = await first
  await other
  return { during, status: res.status }
}

test('a second /build does not touch the clone while the first is building', async () => {
  const { during, status } = await race('build')
  expect(status).toBe(200)
  expect(during).toEqual(['tree written', 'build 1 start'])
})
test('a second /build sent after the first finished runs after it', async () => {
  const { during, status } = await race('after')
  expect(status).toBe(200)
  expect(during).toEqual(['tree written', 'build 1 start'])
})

// ─── what stays inside the checkout ──────────────────────────────────────────

test('a generated file is never written through a link onto another file of the clone', () => {
  const root = temp()
  mkdirSync(`${root}/.git`)
  mkdirSync(`${root}/deploy/generated`, { recursive: true })
  writeFileSync(`${root}/.git/config`, 'mine')
  writeFileSync(`${root}/bun.lock`, 'theirs')
  symlinkSync('../../.git/config', `${root}/deploy/generated/bun.lock`)
  writeUnlinked(root, {})
  expect(readFileSync(`${root}/.git/config`, 'utf8')).toBe('mine')
  expect(readFileSync(`${root}/deploy/generated/bun.lock`, 'utf8')).toBe('theirs')
})

test('a source path that is a link out of the clone is refused by name', async () => {
  const outside = temp()
  const m = machine((argv) => {
    if (argv[1] !== 'clone') return
    mkdirSync(argv.at(-1), { recursive: true })
    symlinkSync(outside, `${argv.at(-1)}/sub`)
  })
  const said = await m.docker.build({ appId: 'app-1', image: 'x', source: { kind: 'git', repo: 'r', path: 'sub', dockerfile: 'FROM x\n' } })
    .catch(e => e.message)
  expect(said).toContain('sub is a link that leads outside')
  expect(existsSync(`${outside}/Dockerfile.basecamp`)).toBe(false)
})
