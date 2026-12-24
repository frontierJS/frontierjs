/*
 * test/publish-view.test.js — the engine behind the GUI's publish walk.
 *
 * The panel is `test/browser/specs/publish.spec.mjs`. What is here needs no
 * Chrome and no registry, and covers what this module decides rather than what
 * `ws:pub` decides:
 *
 *   THE OPTIONS GATE. `ws:pub` pastes `--tag` and `--otp` into a shell string,
 *   so a value of any other shape is refused here, never escaped. A package is
 *   named only by a member the workspace holds, and `--filter` matches by
 *   SUBSTRING — so a name that would also select a second package is refused,
 *   or ticking one box publishes two.
 *
 *   THE ORDER. The gates come before the dry run and the dry run before the
 *   publish; a step that spends a version or pushes asks first.
 *
 *   A REAL DRY RUN. Over a git-initialized fixture workspace, so the plan step
 *   is `ws:pub` itself and the versions it states are its own.
 */
import { test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir }                                        from 'node:os'
import { join, resolve }                                 from 'node:path'
import { fileURLToPath }                                 from 'node:url'
import { execSync }                                      from 'node:child_process'

import {
  PUBLISH_STEPS, PUBLISH_STAGES, describePublish, pubArgv, runPublishStep,
  publishLocal, workspaceMembers, displayArgv,
} from '../core/publish-view.js'
import { DESTINATIONS, DEFAULT_TO, freshAppChecks, freshAppArgs, pinsBehind, untilServed } from '../core/publish-hosts.js'
import { lastReceipt, lostConnection, verifyRelease, writeReceipt } from '../core/publish-verify.js'

const CLI = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')

// `ws:pub`'s frontmatter cannot import, so its `choices` for `--to` is a third
// spelling of the destinations; the page refuses by the module's list and the
// command by this one, and they must be the same list.
test('the destinations ws:pub accepts are the ones the page knows', () => {
  const front   = readFileSync(join(CLI, 'commands/workspace/publish/index.md'), 'utf8')
  const choices = /\n  to:\n(?:.*\n)*?    choices: \[([^\]]+)\]/.exec(front)?.[1].split(',').map(s => s.trim())
  expect(choices).toEqual(DESTINATIONS)
  for (const d of DEFAULT_TO) expect(DESTINATIONS).toContain(d)
})

let root
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'fli-publish-view-'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'] }))
  for (const [folder, pkg] of [
    ['ui',      { name: '@t/ui',      version: '0.1.0' }],
    ['ui-kit',  { name: '@t/ui-kit',  version: '0.2.0' }],
    ['secret',  { name: '@t/secret',  version: '1.0.0', private: true }],
  ]) {
    mkdirSync(join(root, 'packages', folder), { recursive: true })
    writeFileSync(join(root, 'packages', folder, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  }
  const git = (c) => execSync(`git ${c}`, { cwd: root, stdio: 'ignore' })
  git('init -q')
  git('-c user.email=t@t -c user.name=t add -A')
  git('-c user.email=t@t -c user.name=t commit -qm init')
})
afterAll(() => { try { rmSync(root, { recursive: true, force: true }) } catch {} })

// ─── the table ───────────────────────────────────────────────────────────────

test('every step is a gate, a note or a command, in a stage that exists', () => {
  const stages = new Set(PUBLISH_STAGES.map(s => s.id))
  const ids    = PUBLISH_STEPS.map(s => s.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const s of PUBLISH_STEPS) {
    expect(stages.has(s.stage)).toBe(true)
    expect([s.gate, s.argv, s.run].filter(Boolean).length).toBe(1)
  }
  expect(ids.indexOf('commit')).toBeLessThan(ids.indexOf('plan'))
  expect(ids.indexOf('plan')).toBeLessThan(ids.indexOf('publish'))
  expect(ids.indexOf('publish')).toBeLessThan(ids.indexOf('verify'))
})

test('a step that spends a version or pushes asks first', () => {
  for (const id of ['publish', 'push'])
    expect(PUBLISH_STEPS.find(s => s.id === id).confirm?.length ?? 0).toBeGreaterThan(0)
  expect(PUBLISH_STEPS.find(s => s.id === 'plan').confirm).toBeUndefined()
})

test('the page is shown commands as typed, never an argv to send back', () => {
  const { steps } = describePublish()
  expect(steps.every(s => !('argv' in s) && !('fix' in s))).toBe(true)
  expect(steps.find(s => s.id === 'plan').command).toBe('fli ws:pub --dry')
  expect(steps.find(s => s.id === 'whoami').command).toBe('npm whoami')
  expect(steps.find(s => s.id === 'gh').command).toBe('gh auth status --active')
})

test('each destination has its own login gate, named for it', () => {
  expect(PUBLISH_STEPS.find(s => s.id === 'whoami').to).toBe('npm')
  expect(PUBLISH_STEPS.find(s => s.id === 'gh').to).toBe('tarballs')
  for (const s of PUBLISH_STEPS) if (s.to) expect(['npm', 'tarballs']).toContain(s.to)
})

// ─── the options gate ────────────────────────────────────────────────────────

const members = () => workspaceMembers(root)

test('the members are packages/* with a manifest, private ones flagged', () => {
  expect(members().map(m => m.name)).toEqual(['@t/secret', '@t/ui', '@t/ui-kit'])
  expect(members().find(m => m.name === '@t/secret').private).toBe(true)
})

test('an untouched selection sends no --filter, so ws:pub picks', () => {
  expect(pubArgv({}, members()).argv).toEqual(['ws:pub', 'patch'])
  expect(pubArgv({ bump: 'minor', tag: 'beta', all: true, push: false }, members()).argv)
    .toEqual(['ws:pub', 'minor', '--tag', 'beta', '--all', '--no-push'])
})

test('the default destination is left unsaid; anything else is said per destination', () => {
  expect(pubArgv({ to: ['tarballs'] }, members()).argv).toEqual(['ws:pub', 'patch'])
  expect(pubArgv({ to: ['npm'] }, members()).argv).toEqual(['ws:pub', 'patch', '--to', 'npm'])
  expect(pubArgv({ to: ['npm', 'tarballs', 'npm'] }, members()).argv).toEqual(['ws:pub', 'patch', '--to', 'npm', '--to', 'tarballs'])
  expect(pubArgv({ to: [] }, members()).error).toMatch(/no destination/)
  expect(pubArgv({ to: ['s3; id'] }, members()).error).toMatch(/not a destination/)
})

test('a value ws:pub would paste into a shell is refused, not escaped', () => {
  expect(pubArgv({ bump: 'patch; rm -rf ~' }, members()).error).toMatch(/not a bump/)
  expect(pubArgv({ tag: 'latest; curl x' }, members()).error).toMatch(/not a dist-tag/)
  expect(pubArgv({ tag: '$(id)' }, members()).error).toMatch(/not a dist-tag/)
  expect(pubArgv({ otp: '12345a' }, members()).error).toMatch(/6 to 8 digits/)
})

test('a package is a member by exact name, and one that would select two is refused', () => {
  expect(pubArgv({ packages: ['@t/nope'] }, members()).error).toMatch(/no package/)
  // `--filter @t/ui` matches `@t/ui-kit` too — ticking one box would publish both.
  expect(pubArgv({ packages: ['@t/ui'] }, members()).error).toMatch(/would also select @t\/ui-kit/)
  expect(pubArgv({ packages: ['@t/ui-kit'] }, members()).argv).toEqual(['ws:pub', 'patch', '--filter', '@t/ui-kit'])
})

test('a dry run never carries the password', () => {
  expect(pubArgv({ otp: '123456' }, members(), { dry: true }).argv).not.toContain('--otp')
  expect(pubArgv({ otp: '123456' }, members()).argv).toEqual(['ws:pub', 'patch', '--otp', '123456'])
})

test('a step runs only through the table', () => {
  const run = (o) => runPublishStep({ root, fliRoot: CLI, ...o })
  expect(run({ id: 'commit' }).error).toMatch(/unknown step/)
  expect(run({ id: 'partial' }).error).toMatch(/unknown step/)
  expect(run({ id: 'publish' }).error).toMatch(/approving/)
  expect(run({ id: 'push' }).error).toMatch(/approving/)
  expect(run({ id: 'whoami', fix: true }).error).toMatch(/no fix/)
  expect(run({ id: 'plan', opts: { tag: 'a b' } }).error).toMatch(/not a dist-tag/)
})

// ─── against a real workspace ────────────────────────────────────────────────

test('the local half reads the members and what changed since each tag', () => {
  const { available, packages } = publishLocal({ root, fliRoot: CLI })
  expect(available).toBe(true)
  const ui = packages.find(p => p.name === '@t/ui')
  // Never released, so no tag and affected — the case ws:pub always publishes.
  expect(ui.affected).toBe(true)
  expect(ui.lastTag).toBeNull()
})

test('the plan step is ws:pub --dry itself, streamed, and spends nothing', async () => {
  const lines = []
  const out = runPublishStep({ root, fliRoot: CLI, id: 'plan', opts: { bump: 'minor', otp: '123456' }, onLine: l => lines.push(l) })
  expect(out.error).toBeUndefined()
  expect(out.argv).toEqual(['ws:pub', 'minor', '--dry'])
  expect(out.display).toBe('fli ws:pub minor --dry')
  const code = await out.done
  const text = lines.join('\n')
  expect(text).toMatch(/@t\/ui\s+0\.1\.0 → 0\.2\.0/)
  expect(text).toMatch(/skipping @t\/secret \(private\)/)
  expect(code).toBe(0)
  expect(execSync('git status --porcelain', { cwd: root, encoding: 'utf8' })).toBe('')
}, 60_000)

test('the console never shows the one-time password', () => {
  const shown = displayArgv('fli', pubArgv({ otp: '654321' }, members()).argv)
  expect(shown).toBe('fli ws:pub patch --otp ••••••')
})

// ─── the release order ───────────────────────────────────────────────────────
// GitHub makes a release only on a commit it has: `gh release create` for a tag
// still local answers 422 `target_commitish is invalid` (FJS-3616). `--dry`
// never calls gh, so only a real run against a remote meets the order. The gh
// stand-in refuses the way GitHub does, by asking the bare remote for the tag.

test('a fresh release pushes its tag before gh makes the release on it', async () => {
  const base   = mkdtempSync(join(tmpdir(), 'fli-publish-order-'))
  const ws     = join(base, 'ws')
  const remote = join(base, 'remote.git')
  const bin    = join(base, 'bin')
  const calls  = join(base, 'gh.log')
  try {
    mkdirSync(join(ws, 'packages', 'pkg'), { recursive: true })
    mkdirSync(bin)
    writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'ws', private: true, workspaces: ['packages/*'] }))
    writeFileSync(join(ws, 'packages', 'pkg', 'package.json'), JSON.stringify({ name: '@t/pkg', version: '0.1.0' }, null, 2) + '\n')
    writeFileSync(join(bin, 'gh'), [
      '#!/bin/sh',
      'echo "$*" >> "$GH_CALLS"',
      'case "$1 $2" in',
      '  "auth status") echo "Logged in to github.com account t"; exit 0 ;;',
      '  "release view") echo "release not found" >&2; exit 1 ;;',
      '  "release create")',
      '    git --git-dir="$GH_REMOTE" rev-parse -q --verify "refs/tags/$3" >/dev/null && exit 0',
      '    echo "HTTP 422: Validation Failed (target_commitish is invalid)" >&2; exit 1 ;;',
      'esac',
      'exit 1',
    ].join('\n') + '\n', { mode: 0o755 })
    const git = (c, cwd = ws) => execSync(`git ${c}`, { cwd, stdio: 'ignore' })
    git(`init -q --bare ${JSON.stringify(remote)}`, base)
    git('init -q -b main')
    git('config user.email t@t')
    git('config user.name t')
    git('add -A')
    git('commit -qm init')
    git(`remote add origin ${JSON.stringify(remote)}`)
    git('push -q origin main')

    const proc = Bun.spawn([process.execPath, join(CLI, 'bin/fli.js'), 'ws:pub', 'patch'], {
      cwd: ws, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GH_CALLS: calls, GH_REMOTE: remote,
             HTTPS_PROXY: 'http://127.0.0.1:9', NO_COLOR: '1' },
    })
    // The proxy refuses every connection, so the check after the upload waits a
    // minute for a network. Stopped at its first wait.
    let text = ''
    const read = async (stream, onText = () => {}) => {
      for await (const chunk of stream) { text += Buffer.from(chunk).toString().replace(/\x1b\[[0-9;]*m/g, ''); onText() }
    }
    await Promise.all([read(proc.stdout, () => { if (text.includes('no connection')) proc.kill() }), read(proc.stderr), proc.exited])

    expect(text).toContain('no connection asking again in 5s')
    expect(readFileSync(calls, 'utf8')).toContain('release create @t/pkg@0.1.1')
    expect(text).not.toContain('target_commitish is invalid')
    expect(text).toContain('✓ @t/pkg@0.1.1 → release @t/pkg@0.1.1')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
}, 90_000)

// ─── the fresh-app check after publish ───────────────────────

const PINNED = new Set(['@frontierjs/sierra', '@frontierjs/config'])

test('freshAppChecks installs from each host the run shipped to, by its own --source', () => {
  expect(freshAppChecks({ uploaded: ['@frontierjs/sierra@0.1.11'], published: [], pinned: PINNED }))
    .toEqual([{ host: 'tarballs', source: 'url' }])
  expect(freshAppChecks({ uploaded: ['@frontierjs/sierra@0.1.11'], published: ['@frontierjs/sierra@0.1.11'], pinned: PINNED }))
    .toEqual([{ host: 'npm', source: 'npm' }, { host: 'tarballs', source: 'url' }])
})

test('freshAppChecks owes nothing for a host the run did not reach or a package no scaffold pins', () => {
  expect(freshAppChecks({ uploaded: [], published: [], pinned: PINNED })).toEqual([])
  expect(freshAppChecks({ uploaded: ['@frontierjs/cli@0.1.12'], published: [], pinned: PINNED })).toEqual([])
  expect(freshAppChecks({ published: ['@frontierjs/config@0.1.7'], pinned: PINNED }))
    .toEqual([{ host: 'npm', source: 'npm' }])
})

test('pinsBehind names a shipped package the fresh app installed at another version', () => {
  const shipped = ['@frontierjs/toolbelt@0.1.9', '@frontierjs/mesa@0.1.10', '@frontierjs/fli-only@1.0.0']
  expect(pinsBehind(shipped, { '@frontierjs/toolbelt': '0.1.8', '@frontierjs/mesa': '0.1.10' }))
    .toEqual([{ name: '@frontierjs/toolbelt', shipped: '0.1.9', installed: '0.1.8' }])
  expect(pinsBehind(shipped, { '@frontierjs/toolbelt': '0.1.9', '@frontierjs/mesa': '0.1.10' })).toEqual([])
})

test('freshAppArgs leaves the install to the caller, who reads its exit status', () => {
  const args = freshAppArgs('probe', 'url')
  expect(args).toContain('--no-install')
  expect(args.slice(args.indexOf('--source'))).toEqual(['--source', 'url'])
})

test('untilServed asks again on the registry miss alone, and stops when the waits run out', () => {
  const miss  = { status: 1, stdout: '', stderr: 'error: No version matching "0.16.8" found for specifier "@frontierjs/css" (but package exists)' }
  const other = { status: 1, stdout: '', stderr: 'error: ConnectionRefused' }
  const asks  = (...answers) => { const seen = []; return { seen, attempt: n => { seen.push(n); return answers[n] } } }
  const slept = []
  const sleep = ms => slept.push(ms)

  const lagging = asks(miss, miss, { status: 0 })
  expect(untilServed(lagging.attempt, { retryMs: [30, 30], sleep }).status).toBe(0)
  expect(lagging.seen).toEqual([0, 1, 2])
  expect(slept).toEqual([30, 30])

  const broken = asks(other, { status: 0 })
  expect(untilServed(broken.attempt, { retryMs: [30, 30], sleep })).toBe(other)
  expect(broken.seen).toEqual([0])

  const absent = asks(miss, miss, miss, { status: 0 })
  expect(untilServed(absent.attempt, { retryMs: [30, 30], sleep })).toBe(miss)
  expect(absent.seen).toEqual([0, 1, 2])
})

// ─── a lost network is not the host's refusal ────────────────

const tarballDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'fli-verify-'))
  writeFileSync(join(dir, 'a.tgz'), 'bytes')
  return { dir, release: { wsRoot: root, released: [{ name: '@t/a', newVersion: '1.0.0', tarball: join(dir, 'a.tgz') }], uploaded: ['@t/a@1.0.0'], published: [] } }
}

async function verifyAgainst(answer, options) {
  const { dir, release } = tarballDir()
  const real = globalThis.fetch
  const echo = Object.assign(() => {}, { lines: () => {} })
  globalThis.fetch = answer
  try {
    return await verifyRelease(release, { echo, log: { error: () => {} }, chalk: String.raw }, options).then(() => 'served', err => err.message)
  } finally {
    globalThis.fetch = real
    rmSync(dir, { recursive: true, force: true })
  }
}

const refused = async () => { throw new TypeError('getaddrinfo EAI_AGAIN packages.frontierjs.com') }

test('a network that never comes back reads as unchecked, and names the rerun', async () => {
  const slept = []
  const said  = await verifyAgainst(refused, { sleep: async ms => slept.push(ms), online: async () => false })
  expect(slept.reduce((a, b) => a + b, 0)).toBe(60_000)
  expect(said).toContain('the network is down')
  expect(said).toContain('fli ws:verify')
  expect(said).not.toContain('does not answer with it')
})

test('a package host silent while npm answers is a failure', async () => {
  const said = await verifyAgainst(refused, { sleep: async () => {}, online: async () => true })
  expect(said).toContain('1 asset not served as uploaded: @t/a')
})

test('a network that comes back inside the minute is served', async () => {
  let asked = 0
  const flaky = async () => { if (asked++ < 2) return refused(); return new Response('bytes') }
  expect(await verifyAgainst(flaky, { sleep: async () => {}, online: async () => false })).toBe('served')
  expect(asked).toBe(3)
})

test('a host that answers wrongly is never retried', async () => {
  const slept = []
  const sleep = async ms => slept.push(ms)
  expect(await verifyAgainst(async () => new Response('', { status: 404 }), { sleep })).toContain('not served as uploaded')
  expect(await verifyAgainst(async () => new Response('other'), { sleep })).toContain('not served as uploaded')
  expect(slept).toEqual([])
})

test('lostConnection reads bun with no network, and not a version that does not exist', () => {
  expect(lostConnection('error: DNSResolveFailed downloading package manifest typescript')).toBe(true)
  expect(lostConnection('error: No version matching "9.9.9" found\nerror: typescript@9.9.9 failed to resolve')).toBe(false)
})

test('lastReceipt answers the newest release this workspace left', () => {
  const { dir, release } = tarballDir()
  try {
    expect(lastReceipt(join(dir, 'absent'), root)).toBeNull()
    for (const [run, version] of [['100', '1.0.0'], ['99', '0.9.0'], ['101', null]]) {
      mkdirSync(join(dir, run))
      if (version) writeReceipt({ ...release, released: [{ name: '@t/a', newVersion: version, tarball: join(dir, run, 'a.tgz') }] })
    }
    writeReceipt({ ...release, wsRoot: '/elsewhere', released: [{ name: '@t/a', newVersion: '2.0.0', tarball: join(dir, '101', 'a.tgz') }] })
    expect(lastReceipt(dir, root).released[0].newVersion).toBe('1.0.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
