/*
 * inspector-readings.test.js — what createInspector answers when the box says
 * something awkward. A failed command is unknown or a throw, never a zero, an
 * empty list or a verdict, because Basecamp acts on what is reported.
 */

import { test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDocker, createInspector, spawnRun } from '../src/docker.js'
import { createReleaseCache } from '../src/release-cache.js'

const temp = () => mkdtempSync(join(tmpdir(), 'outpost-readings-'))
const ok   = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' })
const fail = (stderr = 'Cannot connect to the Docker daemon', exitCode = 1) => ({ exitCode, stdout: '', stderr })

/** Answers keyed by argv prefix, asked longest first; anything unnamed fails. */
const canned = answers => async argv => {
  const joined = argv.join(' ')
  const key = Object.keys(answers).sort((a, b) => b.length - a.length).find(k => joined.startsWith(k))
  return key ? answers[key] : fail('refused')
}

const inspector = (run, opts = {}) =>
  createInspector({ run, appsDir: temp(), releases: createReleaseCache({ dir: temp() }), ...opts })

const posture = async answers => (await inspector(canned(answers)).posture()).readings

// ─── automatic updates ────────────────────────────────────────────────────────

const autoUpdates = async value => (await posture({
  'apt-config':           ok(`APT::Periodic::Unattended-Upgrade "${value}";\n`),
  'systemctl is-enabled': ok('enabled\n'),
})).auto_updates

for (const v of ['1', 'always', '1d']) test(`"${v}" reads as automatic updates on`, async () => {
  expect((await autoUpdates(v))?.enabled).toBe(true)
})
test('"0" reads as off, and a value nothing parses as unknown', async () => {
  expect((await autoUpdates('0')).enabled).toBe(false)
  expect(await autoUpdates('weekly')).toBeNull()
})

// ─── listeners, keys, mounts ──────────────────────────────────────────────────

const listening = async local => (await posture({ 'ss ': ok(`LISTEN 0 128 ${local} [::]:* users:(("x",pid=1,fd=3))\n`) })).listening

for (const local of ['[fe80::1]%eth0:546', '[fe80::1%eth0]:546', '[fe80::1]:546']) test(`${local} has a bare address`, async () => {
  expect((await listening(local))[0].address).toBe('fe80::1')
})

const sshKeys = async answers => (await posture(answers)).ssh_keys
const noKey = fail('/root/.ssh/authorized_keys is not a public key file.\n', 255)

test('an authorized_keys of blank and comment lines reads as no keys', async () => {
  expect(await sshKeys({ 'ssh-keygen -lf': noKey, 'grep -vE': fail('', 1) })).toEqual([])
})
test('a garbled authorized_keys is unknown', async () => {
  expect(await sshKeys({ 'ssh-keygen -lf': noKey, 'grep -vE': ok('garbage\n') })).toBeNull()
})
test('a missing authorized_keys reads as no keys', async () => {
  expect(await sshKeys({ 'ssh-keygen -lf': fail('/root/.ssh/authorized_keys: No such file or directory\n', 255) })).toEqual([])
})

const sock = async path => (await posture({
  'docker ps':               ok(JSON.stringify({ ID: 'a1', Names: 'mon', Ports: '' }) + '\n'),
  'docker ps -q':            ok('a1\n'),
  'docker ps -aq':           ok('a1\n'),
  'docker inspect --format': ok(`"/mon" false [{"Type":"bind","Source":"${path}","Destination":"/host"}]\n`),
})).privileged?.[0]?.docker_sock

for (const p of ['/var/run', '/run', '/', '/var/run/docker.sock']) test(`a mount of ${p} holds the docker socket`, async () => {
  expect(await sock(p)).toBe(true)
})

// ─── the image sweep ──────────────────────────────────────────────────────────

const OLD = `sha256:${'a'.repeat(64)}`
const NEW = `sha256:${'b'.repeat(64)}`
const LISTING = `fjs-app-1\t1\t${OLD}\t2026-11-01 10:00:00 -0700 MST\nfjs-app-1\t2\t${NEW}\t2026-11-03 10:00:00 -0700 MST`

async function heldDuringSweep() {
  const images = new Set([OLD, NEW])
  const run = async argv => {
    const j = argv.join(' ')
    if (j.startsWith('docker image ls')) return ok(LISTING)
    if (j.startsWith('docker image rm')) { images.delete(OLD); return ok(`Deleted: ${OLD}\n`) }
    if (j.startsWith('docker image inspect')) return images.has(argv.at(-1)) ? ok('id\n') : fail('No such image')
    return ok('')
  }
  const docker = createDocker({ run, appsDir: temp() })
  let go
  const gate = new Promise(r => { go = r })
  // the shape of a rollback: checked, chain held, container not yet made
  const op = docker.exclusive('app-1', async () => { await gate; return docker.held({ digest: OLD }) })
  const sweep = inspector(run, { exclusive: docker.exclusive }).prune({ targets: ['unused_images'], keepImages: 1 })
  await Bun.sleep(50)
  go()
  const held = await op
  await sweep
  return held
}

test('a sweep waits for an in-flight app operation before removing its image', async () => {
  expect(await heldDuringSweep()).toBe(true)
})

async function recordsKept(inspectAnswer) {
  const releases = createReleaseCache({ dir: temp() })
  releases.record('app-1', { release_id: 'r1', digest: 'sha256:kept', image: 'i', config: {} })
  const run = async argv => {
    const j = argv.join(' ')
    if (j.startsWith('docker image prune')) return ok('deleted: sha256:other\n')
    if (j.startsWith('docker image inspect')) return inspectAnswer
    return ok('')
  }
  await inspector(run, { releases }).prune({ targets: ['dangling_images'] })
  return releases.read('app-1').length
}

test('an unreachable daemon drops no release record', async () => {
  expect(await recordsKept(fail())).toBe(1)
  expect(await recordsKept(ok('id\n'))).toBe(1)
  expect(await recordsKept(fail('Error: No such image: sha256:kept'))).toBe(0)
})

const cacheFreed = async out => (await inspector(async () => ok(out)).prune({ targets: ['build_cache'] })).removed.build_cache_bytes

test('buildx and classic builder totals both count as freed build cache', async () => {
  expect(await cacheFreed('ID\tRECLAIMABLE\tSIZE\tLAST ACCESSED\nabc\ttrue\t2GB\t1h\nTotal:\t2GB\n')).toBe(2e9)
  expect(await cacheFreed('Total reclaimed space: 2GB\n')).toBe(2e9)
})

// ─── volumes and disk ─────────────────────────────────────────────────────────

const VOLUME_ROW = ok(JSON.stringify({ Name: 'db' }) + '\n')

test('a failed volume ls, df or inspect throws rather than reporting fewer volumes', async () => {
  await expect(inspector(canned({ 'docker volume ls': fail(), 'docker system df': ok('') })).volumes()).rejects.toThrow(/volume ls/)
  await expect(inspector(canned({ 'docker volume ls': VOLUME_ROW })).volumes()).rejects.toThrow(/system df/)
  await expect(inspector(canned({ 'docker volume ls': VOLUME_ROW, 'docker system df': ok('') })).volumes()).rejects.toThrow(/inspect/)
})
test('a box with no volumes, and a volume removed since the ls, report none', async () => {
  expect(await inspector(async () => ok('')).volumes()).toEqual([])
  const gone = canned({ 'docker volume ls': VOLUME_ROW, 'docker system df': ok(''), 'docker volume inspect': fail('Error: No such volume: db') })
  expect(await inspector(gone).volumes()).toEqual([])
})

test('a failed system df is not an empty disk', async () => {
  await expect(inspector(async () => fail()).disk()).rejects.toThrow(/system df/)
})

// real du: an unreadable entry gives the same exit 1 with the total printed
async function bindSize(locked) {
  const apps = temp()
  mkdirSync(`${apps}/a/data/sub`, { recursive: true })
  writeFileSync(`${apps}/a/data/db`, 'x'.repeat(100_000))
  if (locked) chmodSync(`${apps}/a/data/sub`, 0)
  const run = async argv => argv[0] === 'du' ? spawnRun(argv) : ok('')
  const [row] = await inspector(run, { appsDir: apps }).volumes()
  if (locked) chmodSync(`${apps}/a/data/sub`, 0o700)
  return row.size_bytes
}

test('du exiting 1 with a total still reports the size', async () => {
  expect(await bindSize(true)).toBeGreaterThanOrEqual(100_000)
  expect(await bindSize(false)).toBeGreaterThanOrEqual(100_000)
})

// ─── the patch run ────────────────────────────────────────────────────────────

async function upgraded(name) {
  const run = async argv => {
    if (argv[0] === 'apt-get') return ok(`Inst ${name} [1.0] (2.0 Ubuntu:22.04/jammy [i386])\n`)
    // dpkg-query's ${Package} never carries the :arch it was asked by
    if (argv[0] === 'dpkg-query') return ok('libc6\t2.0\n')
    return ok('')
  }
  return (await inspector(run, { uid: () => 0, patching: true }).upgrade()).upgrades
}

for (const name of ['libc6', 'libc6:i386']) test(`an upgraded ${name} is listed`, async () => {
  expect((await upgraded(name)).map(u => u.to)).toEqual(['2.0'])
})

// ─── the patch run and the app chains ─────────────────────────────────────────

function patchBox({ upgradeFails = false } = {}) {
  const seen = []
  const run = async argv => {
    const joined = argv.join(' ')
    seen.push(joined)
    return upgradeFails && joined.includes('apt-get') ? fail('dpkg was interrupted') : ok('')
  }
  const docker = createDocker({ run, appsDir: temp() })
  const insp = inspector(run, { uid: () => 0, patching: true, exclusive: docker.exclusive, hold: docker.hold })
  return { seen, docker, insp }
}

for (const step of ['upgrade', 'reboot']) {
  test(`${step} is refused while an app's work runs, naming it, and nothing is queued`, async () => {
    const { seen, docker, insp } = patchBox()
    let go
    const gate = new Promise(r => { go = r })
    const op = docker.exclusive('app-1', () => gate)
    const err = await insp[step]().catch(e => e)
    expect(err.refusal).toBe(true)
    expect(err.message).toContain('app-1')
    go()
    await op
    expect(seen).toEqual([])
  })
}

test('new app work is refused after a reboot is accepted', async () => {
  const { docker, insp } = patchBox()
  await insp.reboot()
  const err = await docker.deploy({ appId: 'app-1' }).catch(e => e)
  expect(err.refusal).toBe(true)
  expect(err.message).toContain('this machine is restarting')
})

test('new app work is refused during an upgrade and let through after one that fails', async () => {
  const { docker, insp } = patchBox({ upgradeFails: true })
  const upgrade = insp.upgrade().catch(e => e)
  const during  = await docker.exclusive('app-1', () => 'ran').catch(e => e)
  expect(during.message).toContain('this machine is upgrading')
  expect((await upgrade).message).toContain('apt-get update failed')
  expect(await docker.exclusive('app-1', () => 'ran')).toBe('ran')
})
