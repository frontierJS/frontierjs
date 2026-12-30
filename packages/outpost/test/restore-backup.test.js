/*
 * restore-backup.test.js — what a restore, a backup and a timed-out command
 * leave behind when they fail.
 *
 * The container scripts are run by the host's sh over temp directories, with
 * their mount paths rewritten, so a failing tar or cp is a stub on PATH. The
 * host's tar is GNU's, not the busybox one a box runs.
 */

import { test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnRun, checkVolumes, createDocker, RESTORE_SCRIPT, BACKUP_SCRIPT } from '../src/docker.js'
import { readConfig } from '../src/config.js'

const temp = () => mkdtempSync(join(tmpdir(), 'outpost-restore-'))
const stub = (bin, name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
const withPath = (bin, env) => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env })

// ─── spawnRun ────────────────────────────────────────────────────────────────

async function timed(script) {
  const started = Date.now()
  const result = await spawnRun(['sh', '-c', script], { timeoutMs: 200 })
  return { ms: Date.now() - started, ...result }
}

test('a child ignoring SIGTERM is killed, and does not read as success', async () => {
  const result = await timed('trap "" TERM; exec sleep 3')
  expect(result.ms).toBeLessThan(1500)
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr).toContain('timed out')
})

test('a grandchild holding the pipe does not outlast the timeout', async () => {
  const result = await timed('echo said; sleep 3; true')
  expect(result.ms).toBeLessThan(1500)
  expect(result.exitCode).not.toBe(0)
  expect(result.stdout).toBe('said\n')
})

test('a plain child is killed at the timeout', async () => {
  const result = await timed('exec sleep 3')
  expect(result.ms).toBeLessThan(1500)
  expect(result.exitCode).not.toBe(0)
})

test('a command inside its bound answers its own exit code and output', async () => {
  expect(await spawnRun(['sh', '-c', 'echo out; echo err >&2; exit 7'])).toEqual({ exitCode: 7, stdout: 'out\n', stderr: 'err\n' })
})

// ─── checkVolumes ────────────────────────────────────────────────────────────

for (const [path, volumePath] of [['//db', '/db'], ['/db/.', '/db'], ['/data/./x', '/data/x'], ['/db/', '/db']]) {
  test(`'${path}' beside volumePath '${volumePath}' is refused`, () => {
    expect(() => checkVolumes([{ name: 'up', path }], volumePath)).toThrow()
  })
}

// ─── overwrite restore ───────────────────────────────────────────────────────

function restoreArchive(make) {
  const root = temp(), data = temp()
  writeFileSync(join(data, 'app.db'), 'live')
  const archive = join(root, 'a.tar.gz')
  make(archive)
  const done = Bun.spawnSync(['sh', '-c', RESTORE_SCRIPT.replace(/\/restore\b/g, archive)], {
    env: { ...process.env, FRONTIER_DATA: data, FRONTIER_OVERWRITE: '1' },
  })
  return { done, data }
}

function goodArchive(archive) {
  const src = temp()
  writeFileSync(join(src, 'app.db'), 'x'.repeat(100_000))
  Bun.spawnSync(['tar', '-czf', archive, '-C', src, '.'])
}

const UNREADABLE = {
  'a file that is not a tar': (archive) => writeFileSync(archive, 'not a tar at all'),
  'a truncated archive': (archive) => {
    goodArchive(archive)
    const bytes = readFileSync(archive)
    writeFileSync(archive, bytes.subarray(0, Math.floor(bytes.length / 2)))
  },
  'a truncated uncompressed tar': (archive) => {
    const src = temp()
    writeFileSync(join(src, 'app.db'), 'x'.repeat(100_000))
    Bun.spawnSync(['tar', '-cf', archive, '-C', src, '.'])
    writeFileSync(archive, readFileSync(archive).subarray(0, 30_000))
  },
}

for (const [what, make] of Object.entries(UNREADABLE)) {
  test(`${what} leaves the data as it was`, () => {
    const { done, data } = restoreArchive(make)
    expect(done.exitCode).toBe(6)
    expect(readdirSync(data)).toEqual(['app.db'])
    expect(readFileSync(join(data, 'app.db'), 'utf8')).toBe('live')
  })
}

test('a readable archive replaces the data', () => {
  const { done, data } = restoreArchive(goodArchive)
  expect(done.exitCode).toBe(0)
  expect(readFileSync(join(data, 'app.db'), 'utf8').length).toBe(100_000)
})

test('an unreadable archive is not reported as having touched the volume', async () => {
  const restoreDir = temp(), appsDir = temp()
  writeFileSync(join(restoreDir, 'a.tar.gz'), 'x')
  const run = async (argv) => argv[1] === 'run'
    ? { exitCode: 6, stdout: '', stderr: 'the archive cannot be read -- nothing was restored\n' }
    : { exitCode: 0, stdout: '', stderr: '' }
  const err = await createDocker({ run, appsDir, restoreDir }).restore({ appId: 'app1', path: 'a.tar.gz', overwrite: true }).then(() => null, e => e)
  expect(err.message).toContain('nothing was restored')
  expect(err.volumeTouched).toBeUndefined()
})

// ─── restoreFiles ────────────────────────────────────────────────────────────

// The script restoreFiles hands to `docker run`, run by sh over temp dirs.
async function restoreFiles({ cpFails }) {
  const apps = temp(), stage = temp(), bin = temp()
  const data = join(apps, 'app1', 'data')
  mkdirSync(data, { recursive: true })
  writeFileSync(join(data, 'main.db'), 'live')
  writeFileSync(join(data, 'main.db-wal'), 'wal')
  writeFileSync(join(stage, 'main.db'), 'new')
  if (cpFails) stub(bin, 'cp', 'echo partial > "$2"\necho "cp: No space left on device" >&2\nexit 1')
  const run = async (argv) => {
    if (argv[1] !== 'run') return { exitCode: 0, stdout: '', stderr: '' }
    const script = argv.at(-1).replace(/\/(data|restore)\b/g, (_, d) => d === 'data' ? data : stage)
    const done = Bun.spawnSync(['sh', '-c', script], { env: withPath(bin, { FRONTIER_OVERWRITE: '1' }) })
    return { exitCode: done.exitCode, stdout: done.stdout.toString(), stderr: done.stderr.toString() }
  }
  const err = await createDocker({ appsDir: apps, run }).restoreFiles({ appId: 'app1', dir: stage, overwrite: true }).then(() => null, e => e)
  return { err, data }
}

test('a failed copy leaves the old database and its wal, and no partial', async () => {
  const { err, data } = await restoreFiles({ cpFails: true })
  expect(err).not.toBe(null)
  expect(readdirSync(data).sort()).toEqual(['main.db', 'main.db-wal'])
  expect(readFileSync(join(data, 'main.db'), 'utf8')).toBe('live')
})

test('a copy that works replaces the database and drops its wal', async () => {
  const { err, data } = await restoreFiles({ cpFails: false })
  expect(err).toBe(null)
  expect(readdirSync(data)).toEqual(['main.db'])
  expect(readFileSync(join(data, 'main.db'), 'utf8')).toBe('new')
})

// ─── backup ──────────────────────────────────────────────────────────────────

// `fail` is how many tar calls write a half archive and exit 1.
function backup(fail) {
  const data = temp(), out = temp(), bin = temp()
  writeFileSync(join(data, 'app.db'), 'db')
  stub(bin, 'tar', `n=$(cat "${bin}/n" 2>/dev/null || echo 0); echo $((n + 1)) > "${bin}/n"
if [ "$n" -lt ${fail} ]; then echo half > "$2"; echo "tar: No space left on device" >&2; exit 1; fi
exec "${Bun.which('tar')}" "$@"`)
  const script = BACKUP_SCRIPT.replace(/\/(data|out)\b/g, (_, d) => d === 'data' ? data : out)
  const done = Bun.spawnSync(['sh', '-c', script], { env: withPath(bin, { FRONTIER_NAME: 'a.tar.gz' }) })
  return { done, out }
}

test('a tar that keeps failing leaves no partial behind and says why', () => {
  const { done, out } = backup(99)
  expect(done.exitCode).not.toBe(0)
  expect(done.stderr.toString()).toContain('No space left')
  expect(readdirSync(out)).toEqual([])
})

test('a tar that works leaves the archive alone in the directory', () => {
  const { done, out } = backup(0)
  expect(done.exitCode).toBe(0)
  expect(readdirSync(out)).toEqual(['a.tar.gz'])
})

test('a tar that fails once is taken again', () => {
  const { done, out } = backup(1)
  expect(done.exitCode).toBe(0)
  expect(readdirSync(out)).toEqual(['a.tar.gz'])
})

// ─── restore marker ──────────────────────────────────────────────────────────

test('a restore with a run_id marks it under the configured state directory', async () => {
  const state = temp()
  const config = readConfig({ STATE_DIRECTORY: state, OUTPOST_SERVER_ID: 's', OUTPOST_SIGNING_KEY: 'k', OUTPOST_HUB_KEY: 'h', BASECAMP_URL: 'http://x', OUTPOST_TLS_CERT: 'c', OUTPOST_TLS_KEY: 'k' })
  mkdirSync(config.restoreDir, { recursive: true })
  writeFileSync(join(config.restoreDir, 'a.tar.gz'), 'x')
  const run = async () => ({ exitCode: 0, stdout: '', stderr: '' })
  const docker = createDocker({ run, appsDir: config.appsDir, restoreDir: config.restoreDir, restoreBeganDir: config.restoreBeganDir })
  await docker.restore({ appId: 'app1', path: 'a.tar.gz', runId: 'run1' })
  expect(existsSync(join(state, 'restore-began', 'app1.json'))).toBe(true)
  expect(await docker.restoreBegan({ appId: 'app1', runId: 'run1' })).toEqual({ began: true })
})
