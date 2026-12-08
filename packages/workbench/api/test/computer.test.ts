/**
 * computer.test.ts -- the Disk screen's reads and its Clear verb, over a temp
 * home so the computer's own folders are never sized or touched. `home` pins the
 * four roots as `paths.js` takes it; Workbench's folder follows `WORKBENCH_DIR`.
 * Lane removal is not here: the lanes script is bound to this checkout's real
 * `~/.fli/lanes`, so only its refusals are tested (see `scripts/lanes.mjs`).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { disk, clear, removeLane } from '../src/domain/computer/computer.ts'
import { keys, fixMode } from '../src/domain/computer/keys.ts'
import { ping, setPing } from '../src/domain/computer/ping.ts'
import { globalEnv, setGlobalEnv, unsetGlobalEnv, commands, profiles, profileList, addProfile, setProfileEnv, unsetProfileEnv } from '../src/domain/computer/settings.ts'
import { running } from '../src/domain/computer/running.ts'
import { servicesList, probeService } from '../src/domain/computer/services.ts'
import { setup, stateOf } from '../src/domain/computer/setup.ts'
import { vitals } from '../src/domain/computer/vitals.ts'
import { builds, clearBuild } from '../src/domain/computer/builds.ts'
import { docker, clearDockerImages, clearDockerCache, clearDockerVolumes, size } from '../src/domain/computer/docker.ts'
import { nodeModules, clearNodeModules } from '../src/domain/computer/modules.ts'
import { scratch, clearScratch } from '../src/domain/computer/scratch.ts'
import { caches, clearCache } from '../src/domain/computer/caches.ts'
import { biggest } from '../src/domain/computer/biggest.ts'
import { DEV_ENCRYPTION_KEY, DEV_WORKBENCH_KEY } from '../src/core/env.ts'
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

const home   = mkdtempSync(join(tmpdir(), 'wb-computer-'))
const SECRET = 'sk_live_NEVER_IN_A_RESPONSE'
const saved  = process.env.WORKBENCH_DIR

const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const cached = join(home, '.cache', 'fli', 'registry-0bdb23e170.json')

beforeAll(() => {
  process.env.WORKBENCH_DIR = join(home, 'wb')
  put(cached, 'y'.repeat(300))
  put(join(home, '.cache', 'fli', 'stray.txt'), 'not fli\'s')
  put(join(home, '.config', 'fli', '.env'), `TOKEN=${SECRET}`)
  put(join(home, '.config', 'fli', 'basecamps.json'), `{"apiKey":"${SECRET}"}`)
  put(join(home, 'wb', 'peer.json'), `{"secret":"${SECRET}"}`)
  put(join(home, '.fli', 'frontier', 'key.json'), `{"privateKey":"${SECRET}"}`)
  put(join(home, '.fli', 'frontier', 'member.json'), `{"number":7,"nick":"ada","root":"${SECRET}","sig":"${SECRET}"}`)
  put(join(home, '.fli', 'frontier', 'peers.json'), `{"r1":{"nick":"vlad","seq":1,"since":5,"sealKey":"${SECRET}"}}`)
  put(join(home, '.fli', 'frontier', 'waiting.json'), `{"checked":9,"waiting":[{"from":"vlad","count":2}]}`)
  put(join(home, '.config', 'fli', 'config.json'), `{"frontier":{"nick":"ada","box":"PUBBOX","postKey":"${SECRET}"}}`)
  put(join(home, '.config', 'fli', 'commands', 'mine', 'hello.md'), '---\ntitle: mine:hello\ndescription: Says hello.\n---\n')
  put(join(home, '.config', 'fli', 'commands', 'mine', '_module.md'), '---\ntitle: mine\n---\n')
  chmodSync(join(home, '.config', 'fli', '.env'), 0o644)
  chmodSync(join(home, '.fli', 'frontier', 'key.json'), 0o600)
})

afterAll(() => {
  saved === undefined ? delete process.env.WORKBENCH_DIR : (process.env.WORKBENCH_DIR = saved)
  rmSync(home, { recursive: true, force: true })
})

describe('disk', () => {
  test('lists the five classes with sizes, and the seeded cache entry as reclaimable', async () => {
    const out = await disk({ home })
    expect(out.classes.map(c => c.root)).toEqual(['config', 'data', 'cache', 'state', 'workbench'])
    const cache = out.classes.find(c => c.root === 'cache')!
    const row   = cache.entries.find(e => e.name === 'registry-0bdb23e170.json')!
    expect(row).toMatchObject({ bytes: 300, reclaim: 'clear', known: true })
    expect(cache.reclaimable).toBe(300)
    expect(cache.bytes).toBe(300 + 'not fli\'s'.length)
    expect(cache.entries.find(e => e.name === 'stray.txt')).toMatchObject({ known: false, what: null })
    expect(out.classes.find(c => c.root === 'workbench')!.bytes).toBeGreaterThan(0)
    expect(typeof out.walkMs).toBe('number')
  })

  test('no response carries a value out of a secret file', async () => {
    expect(JSON.stringify(await disk({ home }))).not.toContain(SECRET)
  })
})

describe('clear', () => {
  test('refuses anything outside the cache root, an unknown name, and a name that is not a catalog row', () => {
    expect(clear('config', '.env', { home })).toHaveProperty('refused')
    expect(clear('cache', 'stray.txt', { home })).toHaveProperty('refused')
    expect(clear('cache', '../../.config/fli/.env', { home })).toHaveProperty('refused')
    expect(clear('cache', 'nothing-here', { home })).toHaveProperty('refused')
    expect(existsSync(join(home, '.config', 'fli', '.env'))).toBe(true)
    expect(existsSync(join(home, '.cache', 'fli', 'stray.txt'))).toBe(true)
  })

  test('removes a registry cache entry and says what it freed', () => {
    expect(clear('cache', 'registry-0bdb23e170.json', { home })).toEqual({ freed: 300 })
    expect(existsSync(cached)).toBe(false)
  })
})

describe('removeLane', () => {
  test('refuses a number that is not a lane and a lane that does not exist', async () => {
    expect(await removeLane(0)).toHaveProperty('refused')
    expect(await removeLane(1.5)).toHaveProperty('refused')
    expect(await removeLane(97)).toHaveProperty('refused')
  })
})

describe('keys', () => {
  test('flags a 644 .env, lists a secret directory\'s files and marks absent secrets as not there', () => {
    const out  = keys({ home })
    const env  = out.keys.find(k => k.label === 'config/.env')!
    expect(env).toMatchObject({ present: true, mode: '644', exposed: true, kind: 'file' })
    expect(env.owner).toBeTruthy()
    expect(out.keys.find(k => k.label === 'state/frontier/key.json')).toMatchObject({ mode: '600', exposed: false })
    expect(out.keys.find(k => k.label === 'workbench/peer.json')).toMatchObject({ present: true })
    expect(out.keys.find(k => k.label === 'workbench/push.json')).toMatchObject({ present: false, mode: null, exposed: false })
    expect(out.keys.find(k => k.label === 'config/basecamps.json')).toMatchObject({ present: true })
  })

  test('the Frontier identity carries names and ids, and the payload carries no secret value', () => {
    const out = keys({ home })
    expect(out.identity).toEqual({
      nick: 'ada', box: 'PUBBOX', member: { id: 7, name: 'ada' },
      peers: [{ nick: 'vlad', since: 5 }], waiting: { checked: 9, from: [{ from: 'vlad', count: 2 }] },
    })
    expect(JSON.stringify(out)).not.toContain(SECRET)
  })
})

describe('fixMode', () => {
  test('sets an exposed file to 600 and says so', () => {
    expect(fixMode('config/.env', { home })).toEqual({ label: 'config/.env', mode: '600' })
    expect((statSync(join(home, '.config', 'fli', '.env')).mode & 0o777).toString(8)).toBe('600')
    expect(keys({ home }).keys.find(k => k.label === 'config/.env')!.exposed).toBe(false)
  })

  test('refuses an unknown label, a path, and an absent file', () => {
    expect(fixMode('config/nothing', { home })).toHaveProperty('refused')
    expect(fixMode('../../etc/passwd', { home })).toHaveProperty('refused')
    expect(fixMode(join(home, '.config', 'fli', 'config.json'), { home })).toHaveProperty('refused')
    expect(fixMode('workbench/push.json', { home })).toHaveProperty('refused')
  })
})

describe('profiles', () => {
  const VALUE = 'acme-RAWVALUE-xy'
  const code  = join(home, 'code')

  test('a profile is made empty at 600, and making it twice or with a bad name is refused', () => {
    expect(addProfile('acme', { home })).toEqual({ name: 'acme' })
    expect(addProfile('acme', { home })).toHaveProperty('refused')
    expect(addProfile('../x', { home })).toHaveProperty('refused')
    expect(addProfile('Acme', { home })).toHaveProperty('refused')
    expect(profileList({ home })).toEqual({ names: ['acme'] })
    expect((statSync(join(home, '.config', 'fli', 'profiles', 'acme.env')).mode & 0o777).toString(8)).toBe('600')
  })

  test('set lists the key masked and the projects naming it; the value never leaves', () => {
    put(join(code, 'client', 'app', '.env'), 'FLI_PROFILE=acme\n')
    expect(setProfileEnv('acme', 'CLOUDFLARE_API_TOKEN', VALUE, { home })).toEqual({ name: 'acme', key: 'CLOUDFLARE_API_TOKEN' })
    const out = profiles({ home })
    const acme = out.profiles.find(p => p.name === 'acme')!
    expect(acme).toMatchObject({ mode: '600', open: false, projects: [join(code, 'client', 'app')] })
    expect(acme.keys.find(k => k.key === 'CLOUDFLARE_API_TOKEN')?.masked).toBe('••••xy')
    expect(JSON.stringify(out)).not.toContain(VALUE)
    expect(readFileSync(acme.path, 'utf8')).toContain(`CLOUDFLARE_API_TOKEN=${VALUE}`)
    // The global env is a different file and holds none of it.
    expect(readFileSync(globalEnv({ home }).path, 'utf8')).not.toContain(VALUE)
  })

  test('a file others can read is flagged open', () => {
    chmodSync(join(home, '.config', 'fli', 'profiles', 'acme.env'), 0o644)
    expect(profiles({ home }).profiles[0]).toMatchObject({ mode: '644', open: true })
    chmodSync(join(home, '.config', 'fli', 'profiles', 'acme.env'), 0o600)
  })

  test('refuses a key or value the global env would, and a profile that is not there', () => {
    expect(setProfileEnv('acme', 'lower', 'x', { home })).toHaveProperty('refused')
    expect(setProfileEnv('acme', 'OK_KEY', '', { home })).toHaveProperty('refused')
    expect(setProfileEnv('acme', 'OK_KEY', 'a\nEVIL=1', { home })).toHaveProperty('refused')
    expect(setProfileEnv('ghost', 'OK_KEY', 'x', { home })).toHaveProperty('refused')
    expect(setProfileEnv('../x', 'OK_KEY', 'x', { home })).toHaveProperty('refused')
  })

  test('unset removes the key and leaves the rest; unsetting twice is refused', () => {
    setProfileEnv('acme', 'KEEP_ME', 'abc', { home })
    expect(unsetProfileEnv('acme', 'CLOUDFLARE_API_TOKEN', { home })).toEqual({ name: 'acme', key: 'CLOUDFLARE_API_TOKEN' })
    expect(profiles({ home }).profiles[0].keys.map(k => k.key)).toEqual(['KEEP_ME'])
    expect(unsetProfileEnv('acme', 'CLOUDFLARE_API_TOKEN', { home })).toHaveProperty('refused')
    expect(unsetProfileEnv('ghost', 'KEEP_ME', { home })).toHaveProperty('refused')
  })
})

describe('global env', () => {
  const VALUE = 'abcdef-RAWVALUE-xy'
  test('set lists the key masked, never the value, and writes a 600 file', () => {
    expect(setGlobalEnv('WB_PROBE', VALUE, { home })).toEqual({ key: 'WB_PROBE' })
    expect(setGlobalEnv('WB_SHORT', 'abc', { home })).toEqual({ key: 'WB_SHORT' })
    const out = globalEnv({ home })
    expect(out.keys.find(k => k.key === 'WB_PROBE')).toEqual({ key: 'WB_PROBE', masked: '••••xy', usedBy: [] })
    expect(out.keys.find(k => k.key === 'WB_SHORT')).toEqual({ key: 'WB_SHORT', masked: '••••', usedBy: [] })
    expect(JSON.stringify(out)).not.toContain(VALUE)
    expect(readFileSync(out.path, 'utf8')).toContain(`WB_PROBE=${VALUE}`)
    expect((statSync(out.path).mode & 0o777).toString(8)).toBe('600')
  })

  test('unset removes the key and leaves the rest; unsetting twice is refused', () => {
    expect(unsetGlobalEnv('WB_PROBE', { home })).toEqual({ key: 'WB_PROBE' })
    expect(readFileSync(globalEnv({ home }).path, 'utf8')).not.toContain('\n\n\n')
    expect(globalEnv({ home }).keys.map(k => k.key)).not.toContain('WB_PROBE')
    expect(globalEnv({ home }).keys.map(k => k.key)).toContain('WB_SHORT')
    expect(unsetGlobalEnv('WB_PROBE', { home })).toHaveProperty('refused')
  })

  test('refuses a bad key, an empty value and a value with a newline', () => {
    expect(setGlobalEnv('lower', 'x', { home })).toHaveProperty('refused')
    expect(setGlobalEnv('A B', 'x', { home })).toHaveProperty('refused')
    expect(setGlobalEnv('1ABC', 'x', { home })).toHaveProperty('refused')
    expect(setGlobalEnv('OK_KEY', '', { home })).toHaveProperty('refused')
    expect(setGlobalEnv('OK_KEY', 'a\nEVIL=1', { home })).toHaveProperty('refused')
    expect(globalEnv({ home }).keys.map(k => k.key)).not.toContain('EVIL')
  })
})

describe('commands', () => {
  test('lists a user command with its description and path, and skips _module.md', () => {
    const out = commands({ home })
    expect(out).toEqual([{ name: 'mine:hello', description: 'Says hello.', alias: null, filePath: join(home, '.config', 'fli', 'commands', 'mine', 'hello.md') }])
  })
})

describe('running', () => {
  // A pid that existed and is gone: a child that has exited.
  const dead = spawnSync('true').pid!
  const live = join(home, 'proj-live')
  const gone = join(home, 'proj-gone')
  const keyOf = (p: string) => createHash('sha1').update(realpathSync(p)).digest('hex').slice(0, 12)

  beforeAll(() => {
    mkdirSync(live, { recursive: true })
    mkdirSync(gone, { recursive: true })
    put(join(home, '.fli', 'sessions.lock'), JSON.stringify({
      [live]: { name: 'live', root: live, env: 'dev', slot: 0, pid: process.pid, ports: { fe: [59871], be: [59872] }, startedAt: '2026-11-06T10:00:00.000Z' },
      [gone]: { name: 'gone', root: gone, env: 'dev', slot: 1, pid: dead,        ports: { fe: [59873] },            startedAt: '2026-11-05T10:00:00.000Z' },
    }))
    put(join(home, '.fli', 'holds', `${keyOf(live)}-ports.guard`), String(process.pid))
    put(join(home, '.fli', 'holds', `${keyOf(gone)}-db.guard`), String(dead))
  })

  test('lists a seeded session and says which ports answer', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    try {
      const lock = join(home, '.fli', 'sessions.lock')
      const seeded = JSON.parse(readFileSync(lock, 'utf8'))
      seeded[live].ports.fe = [server.port]
      writeFileSync(lock, JSON.stringify(seeded))
      const out = await running({ home })
      const row = out.sessions.find(s => s.name === 'live')!
      expect(row).toMatchObject({ root: live, alive: true, running: true, pid: process.pid })
      expect(row.ports.find(p => p.category === 'fe')).toEqual({ category: 'fe', port: server.port, answering: true })
      expect(row.ports.find(p => p.category === 'be')).toEqual({ category: 'be', port: 59872, answering: false })
    } finally { server.stop(true) }
  })

  test('a dead session sharing a live session\'s answering port is not running', async () => {
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const lock   = join(home, '.fli', 'sessions.lock')
    const before = readFileSync(lock, 'utf8')
    try {
      const seeded = JSON.parse(before)
      seeded[live].ports.fe = [server.port]
      seeded[gone].ports.fe = [server.port]
      writeFileSync(lock, JSON.stringify(seeded))
      const out = await running({ home })
      expect(out.sessions.find(s => s.name === 'live')).toMatchObject({ running: true })
      const row = out.sessions.find(s => s.name === 'gone')!
      expect(row).toMatchObject({ alive: false, running: false })
      expect(row.ports.every(p => !p.answering)).toBe(true)
    } finally { server.stop(true); writeFileSync(lock, before) }
  })

  test('a session whose pid is dead is alive: false and not running', async () => {
    const row = (await running({ home })).sessions.find(s => s.name === 'gone')!
    expect(row).toMatchObject({ alive: false, running: false })
    expect(row.ports.every(p => !p.answering)).toBe(true)
  })

  test('lists a hold with its tree, and a dead holder as alive: false', async () => {
    const { holds } = await running({ home })
    expect(holds.find(h => h.resource === 'ports')).toMatchObject({ tree: live, pid: process.pid, alive: true })
    expect(holds.find(h => h.resource === 'db')).toMatchObject({ tree: gone, pid: dead, alive: false, what: null })
    expect(holds.every(h => typeof h.since === 'string')).toBe(true)
  })

  test('an empty state root is nothing running, not an error', async () => {
    expect(await running({ home: join(home, 'nowhere') })).toEqual({ sessions: [], holds: [] })
  })
})

describe('services', () => {
  const svcHome = mkdtempSync(join(tmpdir(), 'wb-services-'))
  const TOKEN   = 'ghp_NEVER_IN_A_RESPONSE_0123456789abcdef'
  // A PATH of one directory of stub binaries, so a probe reads the stub and never this computer's login.
  const bin = join(svcHome, 'bin')
  const stub = (name: string, body: string) => {
    put(join(bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(bin, name), 0o755)
  }
  beforeAll(() => {
    put(join(svcHome, '.config', 'fli', '.env'), `GITHUB_TOKEN=${TOKEN}\n`)
    stub('gh', 'echo "github.com"; echo "  Logged in to github.com account alice (keyring)"; echo "  - Token: ghp_abcdefghijklmnopqrstuvwxyz0123456789"')
    stub('npm', 'echo "npm error code E401" >&2; exit 1')
  })
  afterAll(() => rmSync(svcHome, { recursive: true, force: true }))

  test('lists the 13 services, with the github row naming its commands and which key is held', async () => {
    const list   = await servicesList({ home: svcHome, env: { PATH: bin } })
    expect(list).toHaveLength(13)
    const github = list.find(s => s.id === 'github')!
    expect(github.commands.map(c => c.name)).toContain('github:create')
    expect(github.signIn).toMatchObject({ kind: 'env', keys: [{ key: 'GITHUB_TOKEN', present: true }] })
    expect(github.present).toBe(true)
    expect(list.find(s => s.id === 'github-cli')!.signIn).toMatchObject({ kind: 'cli', bin: 'gh', installed: true, login: 'gh auth login' })
    expect(list.find(s => s.id === 'hetzner')!.present).toBe(false)
  })

  test('no response carries a token value', async () => {
    const list = await servicesList({ home: svcHome, env: { PATH: bin } })
    expect(JSON.stringify(list)).not.toContain(TOKEN)
    expect(JSON.stringify(globalEnv({ home: svcHome }))).not.toContain(TOKEN)
  })

  test('globalEnv names the service that reads each key', () => {
    expect(globalEnv({ home: svcHome }).keys.find(k => k.key === 'GITHUB_TOKEN')!.usedBy).toEqual(['GitHub (REST)'])
    expect(globalEnv({ home }).keys.find(k => k.key === 'TOKEN')!.usedBy).toEqual([])
  })

  test('probeService answers only who, from a stub gh; a signed-out npm is not ok', () => {
    const out = probeService('github-cli', { env: { PATH: bin } })
    expect(out).toMatchObject({ ok: true, who: 'alice' })
    expect(Object.keys(out).sort()).toEqual(['ms', 'ok', 'who'])
    expect(JSON.stringify(out)).not.toContain('ghp_')
    expect(probeService('npm', { env: { PATH: bin } })).toMatchObject({ ok: false, who: null })
  })

  test('an unknown id, and a service with no login to check, are refused', () => {
    expect(() => probeService('nope')).toThrow(/No service/)
    expect(() => probeService('github')).toThrow(/no login to check/)
  })
})

describe('phone ping', () => {
  test('a topic round-trips through ~/.claude/ntfy-topic, and empty turns it off', () => {
    expect(ping({ home })).toMatchObject({ topic: null, url: null })
    expect(setPing(' fjs-test-ping ', { home })).toMatchObject({ topic: 'fjs-test-ping', url: 'https://ntfy.sh/fjs-test-ping' })
    expect(readFileSync(join(home, '.claude', 'ntfy-topic'), 'utf8')).toBe('fjs-test-ping\n')
    expect(setPing('', { home })).toMatchObject({ topic: null })
    expect(existsSync(join(home, '.claude', 'ntfy-topic'))).toBe(false)
  })

  test('a topic outside ntfy\'s alphabet is refused, so it cannot reshape the hook\'s URL', () => {
    expect(setPing('a/b', { home })).toHaveProperty('refused')
    expect(setPing('x?y=1', { home })).toHaveProperty('refused')
    expect(ping({ home }).topic).toBeNull()
  })
})

describe('setup', () => {
  const setupHome = mkdtempSync(join(tmpdir(), 'wb-setup-'))
  afterAll(() => rmSync(setupHome, { recursive: true, force: true }))

  const signedIn  = async () => ({ ok: true as const, value: { loggedIn: true, authMethod: 'claude.ai', apiProvider: null, email: 'a@b.c', orgId: null, orgName: null, subscriptionType: null } })
  const signedOut = async () => ({ ok: true as const, value: { loggedIn: false, authMethod: null, apiProvider: null, email: null, orgId: null, orgName: null, subscriptionType: null } })
  const fresh     = { WORKBENCH_KEY: 'a-real-pass-phrase', ENCRYPTION_KEY: 'f'.repeat(64) }
  const common    = { home: setupHome, versionOf: () => '99.0.0', gitOf: () => 'set', env: { PATH: '' } as Record<string, string>, keys: fresh, auth: signedIn }
  const goal = (out: Awaited<ReturnType<typeof setup>>, id: string) => out.goals.find(g => g.id === id)!

  test('answers the five goals in order, Run fli and Use Claude in Workbench required', async () => {
    const out = await setup({ ...common, has: () => true })
    expect(out.goals.map(g => g.id)).toEqual(['fli', 'claude', 'build', 'desktop', 'deploy'])
    expect(out.goals.filter(g => g.required).map(g => g.id)).toEqual(['fli', 'claude'])
  })

  test('a machine with every tool and a signed-in claude has Run fli and Claude ok', async () => {
    const out = await setup({ ...common, has: () => true })
    expect(goal(out, 'fli').state).toBe('ok')
    // The phone ping is off in a temp home, so the goal warns rather than errors.
    expect(goal(out, 'claude').state).toBe('warn')
    expect(goal(out, 'claude').rows.find(r => r.id === 'ping')).toMatchObject({ ok: false })
  })

  test('a key held only in fli\'s global env file reads as set, though this process never loaded it', async () => {
    const own = mkdtempSync(join(tmpdir(), 'wb-setup-global-'))
    try {
      const out = await setup({ ...common, home: own, has: () => true })
      const key = out.goals.flatMap(g => g.rows).find(r => r.id.startsWith('env:'))!
      expect(key.ok).toBe(false)
      setGlobalEnv(key.label, 'x', { home: own })
      const again = await setup({ ...common, home: own, has: () => true })
      expect(again.goals.flatMap(g => g.rows).find(r => r.id === key.id)).toMatchObject({ ok: true })
    } finally { rmSync(own, { recursive: true, force: true }) }
  })

  test('a missing git is an error on Run fli; a missing cargo only warns Desktop builds', async () => {
    const out = await setup({ ...common, has: (c) => c !== 'git' && c !== 'cargo' && c !== 'capture' })
    expect(goal(out, 'fli').state).toBe('error')
    expect(goal(out, 'fli').rows.find(r => r.id === 'bin:git')).toMatchObject({ ok: false, level: 'error', fix: { copy: 'sudo apt install git' } })
    expect(goal(out, 'desktop')).toMatchObject({ state: 'unset' })
    expect(goal(out, 'desktop').rows.find(r => r.id === 'bin:cargo')!.fix).toEqual({ url: 'https://rustup.rs', note: expect.any(String) })
  })

  test('a missing capture only warns Desktop builds, with the command to install it to copy', async () => {
    const out = await setup({ ...common, has: (c) => c !== 'capture' })
    expect(goal(out, 'desktop').state).toBe('warn')
    expect(goal(out, 'desktop').rows.find(r => r.id === 'bin:capture')).toMatchObject({
      ok: false, level: 'warn', fix: { copy: 'cargo install --path ~/code/FRONTIER/fjs-prototypes/capture/native --no-default-features' },
    })
    const here = await setup({ ...common, has: () => true })
    expect(goal(here, 'desktop').rows.find(r => r.id === 'bin:capture')).toMatchObject({ ok: true, level: 'ok', fix: null })
  })

  test('an optional goal with nothing present reads unset, not warn', async () => {
    const out = await setup({ ...common, has: (c) => ['bun', 'git', 'claude'].includes(c) })
    expect(goal(out, 'desktop').state).toBe('unset')
    expect(goal(out, 'deploy').state).toBe('unset')
    expect(goal(out, 'build').state).toBe('unset')
  })

  test('a signed-out claude is an error on Use Claude in Workbench, and the fix is a command to copy', async () => {
    const out = await setup({ ...common, has: () => true, auth: signedOut })
    expect(goal(out, 'claude').state).toBe('error')
    expect(goal(out, 'claude').rows.find(r => r.id === 'claude:login')).toMatchObject({ ok: false, fix: { copy: 'claude auth login' } })
  })

  test('the two dev default keys are flagged as a boolean, and the value never leaves', async () => {
    const out  = await setup({ ...common, has: () => true, keys: { WORKBENCH_KEY: DEV_WORKBENCH_KEY, ENCRYPTION_KEY: DEV_ENCRYPTION_KEY } })
    const rows = goal(out, 'claude').rows
    expect(rows.find(r => r.id === 'key:WORKBENCH_KEY')).toMatchObject({ ok: false, detail: 'still the dev default' })
    expect(rows.find(r => r.id === 'key:ENCRYPTION_KEY')).toMatchObject({ ok: false })
    // Advice only: a dev default is not what makes the goal fail.
    expect(rows.filter(r => r.level === 'error')).toEqual([])
    const text = JSON.stringify(out)
    expect(text).not.toContain(DEV_WORKBENCH_KEY)
    expect(text).not.toContain(DEV_ENCRYPTION_KEY)
    expect(JSON.stringify(await setup({ ...common, has: () => true }))).not.toContain(fresh.ENCRYPTION_KEY)
  })

  test('a set ping topic is ok', async () => {
    put(join(setupHome, '.claude', 'ntfy-topic'), 'my-topic\n')
    const out = await setup({ ...common, has: () => true })
    expect(goal(out, 'claude').rows.find(r => r.id === 'ping')).toMatchObject({ ok: true })
    expect(goal(out, 'claude').state).toBe('ok')
  })

  test('every row carries a why, and every fix is copy, url or go -- never a verb that runs a shell', async () => {
    // Q3 = A (FJS-D2162) enforced rather than remembered: a fix with any other key is a test failure.
    const bare = await setup({ ...common, has: () => false, gitOf: () => '', auth: signedOut, keys: { WORKBENCH_KEY: DEV_WORKBENCH_KEY, ENCRYPTION_KEY: DEV_ENCRYPTION_KEY } })
    const fixes = bare.goals.flatMap(g => g.rows).filter(r => !r.ok).map(r => r.fix)
    expect(fixes.length).toBeGreaterThan(10)
    for (const f of fixes) {
      expect(f).not.toBeNull()
      const keys = Object.keys(f!).sort().join(',')
      expect(['copy', 'go,label', 'note,url']).toContain(keys)
      for (const v of Object.values(f!)) expect(typeof v).toBe('string')
    }
    for (const r of bare.goals.flatMap(g => g.rows)) expect(r.why.length).toBeGreaterThan(0)
  })

  test('stateOf is derived from the rows alone', () => {
    const r = (ok: boolean, level: 'ok' | 'warn' | 'error') => ({ id: 'x', label: 'x', ok, level, detail: null, why: 'w', fix: null })
    expect(stateOf(true,  [r(false, 'error')])).toBe('error')
    expect(stateOf(true,  [r(false, 'warn'), r(true, 'ok')])).toBe('warn')
    expect(stateOf(false, [r(false, 'warn')])).toBe('unset')
    expect(stateOf(false, [r(false, 'warn'), r(true, 'ok')])).toBe('warn')
    expect(stateOf(false, [r(true, 'ok')])).toBe('ok')
  })
})

describe('vitals', () => {
  const GB = 1024 ** 3
  const files: Record<string, string> = {
    '/proc/mounts': [
      '/dev/nvme1n1p2 / ext4 rw 0 0',
      '/dev/nvme1n1p1 /boot/efi vfat rw 0 0',
      '/dev/loop3 /snap/core/1 squashfs ro 0 0',
      '/dev/nvme1n1p2 /var/snap/bind ext4 rw 0 0',
      '/dev/sdb1 /media/My\\040Drive ext4 rw 0 0',
      'tmpfs /run tmpfs rw 0 0',
    ].join('\n'),
    '/proc/meminfo': 'MemTotal:  1000 kB\nMemFree: 10 kB\nMemAvailable:   40 kB\nSwapTotal: 200 kB\nSwapFree: 0 kB\n',
    '/proc/loadavg': '3.5 2.0 1.0 2/300 99',
    '/sys/class/thermal/thermal_zone0/type': 'acpitz', '/sys/class/thermal/thermal_zone0/temp': '99000',
    '/sys/class/thermal/thermal_zone1/type': 'x86_pkg_temp', '/sys/class/thermal/thermal_zone1/temp': '71400',
    '/sys/class/power_supply/BAT0/capacity': '8', '/sys/class/power_supply/BAT0/status': 'Discharging',
    '/run/reboot-required': '*** System restart required ***',
    '/run/reboot-required.pkgs': 'linux-base\nlinux-base\n',
    '/var/lib/update-notifier/updates-available': '\n7 updates can be applied immediately.\n',
  }
  const dirs: Record<string, string[]> = {
    '/sys/class/thermal': ['cooling_device0', 'thermal_zone0', 'thermal_zone1'],
    '/sys/class/power_supply': ['AC', 'BAT0'],
  }
  // 100 GB drives: / has 3 GB available and 2 GB reserved for root, so df says 97%.
  const sizes: Record<string, { blocks: number, bfree: number, bavail: number }> = {
    '/':                { blocks: 100, bfree: 5, bavail: 3 },
    '/media/My Drive':  { blocks: 100, bfree: 60, bavail: 60 },
  }
  const deps = {
    readText: (p: string) => files[p] ?? null,
    listDir:  (p: string) => dirs[p] ?? [],
    statfs:   async (p: string) => { if (!sizes[p]) throw new Error('ENOENT'); return { bsize: GB, ...sizes[p] } },
    home:     '/home/ada',
  }

  test('one row per real drive, the home drive first, graded by what df would print', async () => {
    const v = await vitals(deps)
    expect(v.disks.map(d => d.mount)).toEqual(['/', '/media/My Drive'])
    expect(v.disks[0]).toMatchObject({ home: true, avail: 3 * GB, pct: 96.9, state: 'critical' })
    expect(v.disks[1]).toMatchObject({ home: false, pct: 40, state: 'ok' })
  })

  test('memory counts page cache as free, and swap is reported apart', async () => {
    const v = await vitals(deps)
    expect(v.memory).toMatchObject({ pct: 96, state: 'critical', swap: { total: 200 * 1024, used: 200 * 1024 } })
  })

  test('the CPU package sensor wins over a hotter zone; a draining battery at 8% is critical', async () => {
    const v = await vitals(deps)
    expect(v.temp).toEqual({ celsius: 71, sensor: 'x86_pkg_temp', state: 'ok' })
    expect(v.battery).toEqual({ percent: 8, status: 'Discharging', state: 'critical' })
    expect(v.load).toMatchObject({ one: 3.5, five: 2 })
  })

  test('a pending reboot names its packages once, and the update count is read', async () => {
    const v = await vitals(deps)
    expect(v.reboot).toEqual({ required: true, packages: ['linux-base'] })
    expect(v.updates).toBe(7)
  })

  test('a machine with none of these files answers null, not zero', async () => {
    const v = await vitals({ readText: () => null, listDir: () => [], statfs: deps.statfs, home: '/home/ada' })
    expect(v.battery).toBeNull()
    expect(v.temp).toBeNull()
    expect(v.reboot).toBeNull()
    expect(v.updates).toBeNull()
    expect(v.disks.map(d => d.mount)).toEqual(['/'])
  })
})

describe('builds', () => {
  const code = join(home, 'code')
  const none = () => []
  const proc = (cwd: string) => () => [{ pid: 4242, comm: 'cargo', cwd }]

  beforeAll(() => {
    put(join(code, 'a', 'Cargo.toml'), '[package]')
    put(join(code, 'a', 'target', 'debug', 'x'), 'z'.repeat(1000))
    put(join(code, 'b', 'target', 'x'), 'not a rust build')
    put(join(code, 'node_modules', 'c', 'Cargo.toml'), '[package]')
    put(join(code, 'node_modules', 'c', 'target', 'x'), 'skipped')
    put(join(code, 'd', 'Cargo.toml'), '[package]')
    mkdirSync(join(code, 'elsewhere'), { recursive: true })
    symlinkSync(join(code, 'elsewhere'), join(code, 'd', 'target'))
    put(join(code, 'e', 'Cargo.toml'), '[package]')
    put(join(code, 'e', 'target', 'release', 'y'), 'y'.repeat(50))
  })

  test('lists a target beside a Cargo.toml, and skips the rest', async () => {
    const out = await builds({ root: code, listProcs: none })
    expect(out.exists).toBe(true)
    expect(out.builds.map(b => b.id)).toEqual(['a/target', 'e/target'])
    expect(out.builds[0]).toMatchObject({ project: 'a', kind: 'rust', bytes: 1000, held: null })
    expect(out.builds[0].mtime).toMatch(/^\d{4}-\d\d-\d\dT/)
    expect(out.bytes).toBe(1050)
  })

  test('a cargo running in the project, or below it, holds the build', async () => {
    const held = await builds({ root: code, listProcs: proc(join(code, 'a', 'src')) })
    expect(held.builds.find(b => b.id === 'a/target')!.held).toBe(4242)
    expect(held.builds.find(b => b.id === 'e/target')!.held).toBeNull()
  })

  test('a root that is not there answers exists: false, not an error', async () => {
    const out = await builds({ root: join(home, 'no-code'), listProcs: none })
    expect(out).toMatchObject({ exists: false, builds: [], bytes: 0 })
  })

  test('clearBuild refuses what is not a listed build folder', () => {
    const d = { root: code, listProcs: none }
    expect(clearBuild('../x', d)).toHaveProperty('refused')
    expect(clearBuild('a/../../x/target', d)).toHaveProperty('refused')
    expect(clearBuild(join(code, 'a', 'target'), d)).toHaveProperty('refused')
    expect(clearBuild('', d)).toHaveProperty('refused')
    expect(clearBuild('a', d)).toHaveProperty('refused')
    expect(clearBuild('a/target/debug', d)).toHaveProperty('refused')
    expect(clearBuild('zz/target', d)).toHaveProperty('refused')
    expect(clearBuild('b/target', d)).toHaveProperty('refused')
    expect(clearBuild('d/target', d)).toHaveProperty('refused')
    expect(existsSync(join(code, 'elsewhere'))).toBe(true)
    expect(existsSync(join(code, 'a', 'target'))).toBe(true)
    expect(existsSync(join(code, 'b', 'target'))).toBe(true)
  })

  test('clearBuild refuses a project a cargo is working in, naming the pid', () => {
    const out = clearBuild('a/target', { root: code, listProcs: proc(join(code, 'a')) })
    expect(out).toHaveProperty('refused')
    expect((out as { refused: string }).refused).toContain('4242')
    expect(existsSync(join(code, 'a', 'target'))).toBe(true)
  })

  test('clearBuild removes the real one and answers its bytes', () => {
    expect(clearBuild('a/target', { root: code, listProcs: none })).toEqual({ freed: 1000 })
    expect(existsSync(join(code, 'a', 'target'))).toBe(false)
    expect(existsSync(join(code, 'a', 'Cargo.toml'))).toBe(true)
  })
})

describe('docker', () => {
  type Img = { ID: string, Repository: string, Tag: string, Size: string, Containers: string }
  const img = (ID: string, Repository: string, Tag: string, Size: string, Containers = '0'): Img => ({ ID, Repository, Tag, Size, Containers })

  type Vol = { Name: string, Labels: string }
  const anon = (c: string): Vol => ({ Name: c.repeat(64), Labels: 'com.docker.volume.anonymous=' })
  const stockVolumes = (): Vol[] => [anon('a'), anon('b'), anon('c'), { Name: 'api_vesselmysql', Labels: '' }, { Name: 'mailhog', Labels: '' }]
  // `c` and `mailhog` are mounted by a container; Docker's dangling filter leaves them out.
  const mounted = new Set(['c'.repeat(64), 'mailhog'])

  // A docker that answers only the list calls: `system` is a failure here, so a reader that
  // reaches for `docker system df` fails these tests, as it would time out on the owner's machine.
  function fake(images: Img[], cacheMB = 500, volumes: Vol[] = stockVolumes()) {
    const calls: string[][] = []
    const json = (rows: object[]) => rows.map(r => JSON.stringify(r)).join('\n')
    const run = async (args: string[]) => {
      calls.push(args)
      if (args[0] === 'image' && args[1] === 'ls') {
        return { ok: true, err: '', out: json(images.map(i => ({ ...i, CreatedAt: '2026-11-24 14:34:41 -0700 MST', UniqueSize: 'N/A' }))) }
      }
      if (args[0] === 'volume' && args[1] === 'ls') {
        const dangling = args.includes('dangling=true')
        return { ok: true, err: '', out: json(volumes.filter(v => !dangling || !mounted.has(v.Name)).map(v => ({ ...v, Links: 'N/A', Size: 'N/A' }))) }
      }
      if (args[0] === 'builder' && args[1] === 'du') {
        const rows = cacheMB ? Array.from({ length: 7 }, (_, i) => `id${i}   true   ${Math.round(cacheMB / 7)}MB   2 days ago`) : []
        return { ok: true, err: '', out: ['ID   RECLAIMABLE   SIZE   LAST ACCESSED', ...rows, `Reclaimable:\t${cacheMB}MB`, `Total:\t\t${cacheMB}MB`].join('\n') }
      }
      if (args[0] === 'image' && args[1] === 'rm') {
        for (const ref of args.slice(2)) {
          const at = images.findIndex(i => i.ID === ref || `${i.Repository}:${i.Tag}` === ref)
          if (at >= 0) images.splice(at, 1)
        }
        return { ok: true, out: '', err: '' }
      }
      if (args[0] === 'volume' && args[1] === 'prune') {
        // Without -a, Docker keeps every volume that has a name.
        const all = args.includes('-a') || args.includes('--all')
        for (let i = volumes.length - 1; i >= 0; i--) if (!mounted.has(volumes[i].Name) && (all || volumes[i].Labels)) volumes.splice(i, 1)
        return { ok: true, out: 'Total reclaimed space: 300MB', err: '' }
      }
      if (args[0] === 'builder') { cacheMB = 0; return { ok: true, out: 'Total reclaimed space: 500MB', err: '' } }
      return { ok: false, out: '', err: `unexpected: ${args.join(' ')}` }
    }
    return { run, calls }
  }

  const stock = () => [
    img('sha256:a1', 'fjs-app', 'old', '80MB'),
    img('sha256:a2', 'fjs-app', 'live', '90MB', '1'),
    img('sha256:a2', 'fjs-app', 'also-live', '90MB', '1'),
    img('sha256:b1', 'cypress/included', '7.2.0', '2.9GB'),
    img('sha256:c1', '<none>', '<none>', '10MB'),
  ]

  test('sizes are Docker\'s decimal units', () => {
    expect(size('995MB')).toBe(995_000_000)
    expect(size('76.86kB')).toBe(76_860)
    expect(size('25.78GB (82%)')).toBe(25_780_000_000)
    expect(size('1.5GiB')).toBe(1_610_612_736)
    expect(size('0B')).toBe(0)
    expect(size(undefined)).toBe(0)
  })

  test('images group by repository, a twice-tagged image counts once, and an image in use is not reclaimable', async () => {
    const out = await docker({ run: fake(stock()).run })
    expect(out.available).toBe(true)
    expect(out.images.groups.map(g => g.repo)).toEqual(['cypress/included', 'fjs-app', '<none>'])
    expect(out.images.groups[1]).toMatchObject({ app: true, images: 2, inUse: 1, bytes: 80_000_000 })
    expect(out.images.groups[1].newest).toBe('2026-11-24T21:34:41.000Z')
    expect(out.cache).toEqual({ bytes: 500_000_000, reclaimable: 500_000_000, records: 7 })
    expect(out.volumes).toEqual({
      count: 5, unnamed: { count: 2 },
      named: [{ name: 'api_vesselmysql', inUse: false }, { name: 'mailhog', inUse: true }],
    })
  })

  test('a docker that does not answer is not available, with its last line as the reason', async () => {
    const out = await docker({ run: async () => ({ ok: false, out: '', err: 'warn\nCannot connect to the Docker daemon\n' }) })
    expect(out).toMatchObject({ available: false, reason: 'Cannot connect to the Docker daemon' })
    expect(await clearDockerCache({ run: async () => ({ ok: false, out: '', err: 'docker is not installed' }) })).toEqual({ refused: 'docker is not installed' })
  })

  test('clearDockerImages removes one repository\'s unused images by tag and leaves the one a container uses', async () => {
    const d = fake(stock())
    expect(await clearDockerImages('fjs-app', { run: d.run })).toEqual({ freed: 80_000_000 })
    expect(d.calls.find(c => c[1] === 'rm')).toEqual(['image', 'rm', 'fjs-app:old'])
  })

  test('clearDockerImages refuses a repository Docker does not list and one with nothing unused', async () => {
    const d = fake(stock())
    expect(await clearDockerImages('fjs-app; rm -rf /', { run: d.run })).toHaveProperty('refused')
    expect(await clearDockerImages('', { run: d.run })).toHaveProperty('refused')
    await clearDockerImages('fjs-app', { run: d.run })
    expect(await clearDockerImages('fjs-app', { run: d.run })).toEqual({ refused: "every image in 'fjs-app' is in use by a container" })
    expect(d.calls.filter(c => c[1] === 'rm')).toHaveLength(1)
  })

  test('clearDockerImages with no repository removes every unused image, an untagged one by id', async () => {
    const d = fake(stock())
    expect(await clearDockerImages(null, { run: d.run })).toEqual({ freed: 2_990_000_000 })
    expect(d.calls.find(c => c[1] === 'rm')).toEqual(['image', 'rm', 'fjs-app:old', 'cypress/included:7.2.0', 'sha256:c1'])
    expect((await docker({ run: d.run })).images.groups.map(g => g.repo)).toEqual(['fjs-app'])
  })

  test('clearDockerCache answers what the cache gave back', async () => {
    const d = fake(stock())
    expect(await clearDockerCache({ run: d.run })).toEqual({ freed: 500_000_000 })
    expect(d.calls.find(c => c[1] === 'prune')).toEqual(['builder', 'prune', '--all', '--force'])
  })

  test('clearDockerVolumes prunes the unused unnamed volumes without -a and leaves a named one and a volume in use', async () => {
    const vols = stockVolumes()
    const d = fake(stock(), 500, vols)
    expect(await clearDockerVolumes({ run: d.run })).toEqual({ freed: 300_000_000 })
    expect(d.calls.find(c => c[1] === 'prune')).toEqual(['volume', 'prune', '-f'])
    expect(vols.map(v => v.Name.slice(0, 4))).toEqual(['cccc', 'api_', 'mail'])
    expect(await clearDockerVolumes({ run: d.run })).toEqual({ refused: 'no unused unnamed volumes' })
    expect(d.calls.filter(c => c[1] === 'prune')).toHaveLength(1)
  })

  test('nothing reads docker system df, which sizes every volume and took 51 s on the owner\'s machine', async () => {
    const d = fake(stock())
    await docker({ run: d.run })
    await clearDockerImages(null, { run: d.run })
    await clearDockerCache({ run: d.run })
    await clearDockerVolumes({ run: d.run })
    expect(d.calls.filter(c => c[0] === 'system')).toEqual([])
  })
})

describe('node_modules', () => {
  const code = join(home, 'nm-code')
  const none = () => []
  const job  = (comm: string, cwd: string) => () => [{ pid: 777, comm, cwd, open: [] }]

  beforeAll(() => {
    put(join(code, 'app', 'package.json'), '{}')
    put(join(code, 'app', 'node_modules', 'dep', 'index.js'), 'x'.repeat(20_000))
    put(join(code, 'app', 'node_modules', 'dep', 'node_modules', 'inner', 'i.js'), 'nested')
    put(join(code, 'ws', 'package.json'), '{}')
    put(join(code, 'ws', 'packages', 'a', 'package.json'), '{}')
    put(join(code, 'ws', 'packages', 'a', 'node_modules', 'x', 'x.js'), 'y'.repeat(5000))
    put(join(code, 'orphan', 'node_modules', 'z', 'z.js'), 'no package.json beside it')
    put(join(code, 'rs', 'package.json'), '{}')
    put(join(code, 'rs', 'target', 'node_modules', 'q', 'q.js'), 'under a rust target')
    put(join(code, '.hidden', 'package.json'), '{}')
    put(join(code, '.hidden', 'node_modules', 'h', 'h.js'), 'dot folder')
    mkdirSync(join(home, 'nm-elsewhere', 'node_modules'), { recursive: true })
    put(join(home, 'nm-elsewhere', 'package.json'), '{}')
    mkdirSync(join(code, 'link'), { recursive: true })
    put(join(code, 'link', 'package.json'), '{}')
    symlinkSync(join(home, 'nm-elsewhere', 'node_modules'), join(code, 'link', 'node_modules'))
  })

  test('lists a node_modules beside a package.json, never a nested, orphaned, hidden or symlinked one', async () => {
    const out = await nodeModules({ root: code, listProcs: none })
    expect(out.exists).toBe(true)
    expect(out.modules.map(m => m.id).sort()).toEqual(['app/node_modules', 'ws/packages/a/node_modules'])
    expect(out.modules[0]).toMatchObject({ id: 'app/node_modules', project: 'app', held: null })
    expect(out.modules[0].bytes).toBeGreaterThanOrEqual(20_000)
    expect(out.modules[0].mtime).toMatch(/^\d{4}-\d\d-\d\dT/)
  })

  test('a JavaScript runtime working in the project holds it; an editor does not', async () => {
    expect((await nodeModules({ root: code, listProcs: job('bun', join(code, 'app', 'src')) })).modules.find(m => m.id === 'app/node_modules')!.held).toBe(777)
    expect((await nodeModules({ root: code, listProcs: job('vim', join(code, 'app')) })).modules.find(m => m.id === 'app/node_modules')!.held).toBeNull()
  })

  test('clearNodeModules refuses everything the walk would not list', async () => {
    const d = { root: code, listProcs: none }
    for (const id of ['../x', '', 'app', 'app/node_modules/dep', 'app/node_modules/dep/node_modules', 'orphan/node_modules', 'rs/target/node_modules', '.hidden/node_modules', 'link/node_modules', 'zz/node_modules', join(code, 'app', 'node_modules')]) {
      expect(await clearNodeModules(id, d)).toHaveProperty('refused')
    }
    expect(await clearNodeModules(7 as unknown as string, d)).toHaveProperty('refused')
    expect(existsSync(join(home, 'nm-elsewhere', 'node_modules'))).toBe(true)
    expect(existsSync(join(code, 'orphan', 'node_modules'))).toBe(true)
    expect(existsSync(join(code, 'app', 'node_modules'))).toBe(true)
  })

  test('clearNodeModules refuses a project a runtime works in, and a machine whose processes cannot be read', async () => {
    const held = await clearNodeModules('app/node_modules', { root: code, listProcs: job('node', join(code, 'app')) })
    expect((held as { refused: string }).refused).toContain('777')
    expect(await clearNodeModules('app/node_modules', { root: code, listProcs: () => null })).toHaveProperty('refused')
    expect(existsSync(join(code, 'app', 'node_modules'))).toBe(true)
  })

  test('clearNodeModules removes the real one, answers its bytes and leaves the project', async () => {
    const out = await clearNodeModules('ws/packages/a/node_modules', { root: code, listProcs: none })
    expect((out as { freed: number }).freed).toBeGreaterThanOrEqual(5000)
    expect(existsSync(join(code, 'ws', 'packages', 'a', 'node_modules'))).toBe(false)
    expect(existsSync(join(code, 'ws', 'packages', 'a', 'package.json'))).toBe(true)
  })
})

describe('Claude scratch', () => {
  const root = join(home, 'claude-scratch')
  const sess = (id: string) => join(root, id)
  const procs = (...rows: Array<{ comm?: string, cwd?: string | null, open?: string[] | null }>) => () =>
    rows.map((r, i) => ({ pid: 900 + i, comm: r.comm ?? 'claude', cwd: r.cwd ?? null, open: r.open === undefined ? [] : r.open }))

  beforeAll(() => {
    put(join(sess('-home-j-code-app/s1'), 'tasks', 'out.txt'), 'a'.repeat(30_000))
    put(join(sess('-home-j-code-app/s2'), 'scratchpad', 'n.txt'), 'b'.repeat(10_000))
    put(join(sess('-home-j-code-app/s3'), 'f.txt'), 'c')
    put(join(sess('bash-edit-diff/d1'), 'f.txt'), 'tooling, not a session')
    put(join(root, 'loose.txt'), 'a file')
    mkdirSync(join(home, 'scratch-elsewhere', 's9'), { recursive: true })
    symlinkSync(join(home, 'scratch-elsewhere', 's9'), sess('-home-j-code-app/linked'))
  })

  test('lists the folders under a project folder, largest first, and nothing else', async () => {
    const out = await scratch({ root, listProcs: procs() })
    expect(out.sessions.map(s => s.id)).toEqual(['-home-j-code-app/s1', '-home-j-code-app/s2', '-home-j-code-app/s3'])
    expect(out).toMatchObject({ exists: true, canTell: true })
    expect(out.sessions[0]).toMatchObject({ project: '-home-j-code-app', held: null })
  })

  test('a process with an open file or a working directory inside a folder holds it', async () => {
    const out = await scratch({ root, listProcs: procs({ open: [join(sess('-home-j-code-app/s1'), 'tasks')] }, { comm: 'bash', cwd: join(sess('-home-j-code-app/s2'), 'scratchpad') }) })
    expect(out.sessions.map(s => s.held)).toEqual([900, 901, null])
  })

  test('no /proc, or a claude whose descriptors cannot be read, means none is idle', async () => {
    expect((await scratch({ root, listProcs: () => null })).canTell).toBe(false)
    expect((await scratch({ root, listProcs: procs({ open: null }) })).canTell).toBe(false)
    for (const lp of [() => null, procs({ open: null })]) {
      expect(await clearScratch('-home-j-code-app/s3', { root, listProcs: lp })).toHaveProperty('refused')
    }
    expect(existsSync(sess('-home-j-code-app/s3'))).toBe(true)
  })

  test('clearScratch refuses a held folder and anything that is not a listed session folder', async () => {
    const d = { root, listProcs: procs({ open: [join(sess('-home-j-code-app/s1'), 'tasks')] }) }
    expect((await clearScratch('-home-j-code-app/s1', d) as { refused: string }).refused).toContain('900')
    for (const id of ['../x', '', '-home-j-code-app', 'bash-edit-diff/d1', '-home-j-code-app/linked', '-home-j-code-app/s1/tasks', '-home-j-code-app/nope', sess('-home-j-code-app/s2')]) {
      expect(await clearScratch(id, d)).toHaveProperty('refused')
    }
    expect(existsSync(join(home, 'scratch-elsewhere', 's9'))).toBe(true)
    expect(existsSync(sess('-home-j-code-app/s1'))).toBe(true)
    expect(existsSync(sess('-home-j-code-app/s2'))).toBe(true)
    expect(existsSync(sess('bash-edit-diff/d1'))).toBe(true)
  })

  test('clearScratch removes an idle folder and answers its bytes', async () => {
    const out = await clearScratch('-home-j-code-app/s2', { root, listProcs: procs({ cwd: '/somewhere/else' }) })
    expect((out as { freed: number }).freed).toBeGreaterThanOrEqual(10_000)
    expect(existsSync(sess('-home-j-code-app/s2'))).toBe(false)
  })
})

describe('tool caches', () => {
  const h = join(home, 'cache-home')
  const run = (comm: string) => () => [{ pid: 55, comm, cwd: null, open: [] }]

  beforeAll(() => {
    put(join(h, '.cache', 'ms-playwright', 'chromium', 'chrome'), 'p'.repeat(40_000))
    put(join(h, '.npm', '_cacache', 'index', 'x'), 'n'.repeat(20_000))
    put(join(h, '.cache', 'google-chrome', 'Default', 'Cache', 'c'), 'c'.repeat(3000))
    put(join(h, '.cache', 'fli', 'registry.json'), 'fli owns this one')
    put(join(h, '.cache', 'unlisted', 'u'), 'not on the list')
  })

  test('lists the fixed entries that exist, largest first, and never fli\'s or an unlisted folder', async () => {
    const out = await caches({ home: h, listProcs: () => [] })
    expect(out.caches.map(c => c.id)).toEqual(['playwright', 'npm', 'chrome'])
    expect(out.caches[0]).toMatchObject({ path: '~/.cache/ms-playwright', held: null })
  })

  test('clearCache takes an id from the list and nothing else', async () => {
    for (const id of ['../.cache/fli', '.cache/fli', 'fli', '.cache/unlisted', '/etc', '', 'unlisted']) {
      expect(await clearCache(id, { home: h, listProcs: () => [] })).toHaveProperty('refused')
    }
    expect(existsSync(join(h, '.cache', 'fli', 'registry.json'))).toBe(true)
    expect(existsSync(join(h, '.cache', 'unlisted', 'u'))).toBe(true)
  })

  test('a cache its own program is using is refused', async () => {
    const out = await clearCache('chrome', { home: h, listProcs: run('chrome') })
    expect((out as { refused: string }).refused).toContain('chrome is running')
    expect(existsSync(join(h, '.cache', 'google-chrome'))).toBe(true)
  })

  test('a cache that is a symlink out of home is refused, not followed', async () => {
    const real = join(home, 'cache-outside')
    mkdirSync(real, { recursive: true })
    put(join(real, 'keep.txt'), 'outside home')
    mkdirSync(join(h, '.cargo'), { recursive: true })
    symlinkSync(real, join(h, '.cargo', 'registry'))
    expect((await caches({ home: h, listProcs: () => [] })).caches.map(c => c.id)).not.toContain('cargo-registry')
    expect(await clearCache('cargo-registry', { home: h, listProcs: () => [] })).toHaveProperty('refused')
    expect(existsSync(join(real, 'keep.txt'))).toBe(true)
  })

  test('clearCache removes the real one and answers its bytes', async () => {
    const out = await clearCache('playwright', { home: h, listProcs: () => [] })
    expect((out as { freed: number }).freed).toBeGreaterThanOrEqual(40_000)
    expect(existsSync(join(h, '.cache', 'ms-playwright'))).toBe(false)
    expect(existsSync(join(h, '.cache'))).toBe(true)
  })
})

describe('biggest folders', () => {
  const h = join(home, 'big-home')

  beforeAll(() => {
    put(join(h, '.cache', 'a'), 'x'.repeat(100_000))
    put(join(h, 'code', 'b'), 'x'.repeat(30_000))
    put(join(h, 'tiny', 'c'), 'x')
    put(join(h, 'disk.img'), 'x'.repeat(60_000))
  })

  test('the largest entries directly in home, dot-folders and files included, capped at the limit', async () => {
    const out = await biggest({ home: h, limit: 3 })
    expect(out.top.map(t => t.name)).toEqual(['.cache', 'disk.img', 'code'])
    expect(out.top.map(t => t.kind)).toEqual(['folder', 'file', 'folder'])
    expect(out.top[0].path).toBe(join(h, '.cache'))
    expect(out.top[0].bytes).toBeGreaterThanOrEqual(100_000)
  })

  test('removes nothing and has no verb that could', async () => {
    await biggest({ home: h })
    expect(existsSync(join(h, '.cache', 'a'))).toBe(true)
    expect(existsSync(join(h, 'disk.img'))).toBe(true)
  })
})
