// test/server/checkout.test.ts — the git core of an owner's draft, over a real
// git remote (`FJS-D1227`, `FJS-D1229`, `FJS-D2108`). The remote is a bare
// repository in a temp directory and the clone is another, so every claim is
// git's answer rather than a stand-in's.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MergeConflict, StaleDraft, siteCheckout } from '../../server/checkout.ts'
import { remoteEnv, type GitSite } from '../../server/repository.ts'

const uniq = () => Math.random().toString(36).slice(2, 8)
const git = (dir: string, ...argv: string[]) => execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8' }).trim()

describe('the merge a publish ships', () => {
  const g: GitSite = { id: '', source: { repo: '' } }
  const who = { name: 'Kim', email: 'kim@x.co' }

  test('lines only one side changed are both kept, then main follows and the draft is removed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'site-merge-'))
    const w = join(dir, 'w'), r = join(dir, 'r.git')
    mkdirSync(join(w, 'content', 'routes'), { recursive: true })
    writeFileSync(join(w, 'content', 'routes', 'a.md'), 'one\ntwo\nthree\nfour\nfive\n')
    git(dir, 'init', '--quiet', '--initial-branch=main', w)
    git(w, 'add', '.')
    git(w, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-m', 'Init')
    git(dir, 'clone', '--quiet', '--bare', w, r)
    Object.assign(g, { id: `m-${uniq()}`, source: { repo: r } })
    const core = siteCheckout({ dir: join(dir, 'sites'), env: {} })

    await core.openDraft(g, 'Edits')
    const read = await core.readDraftFile(g, 'edits', 'content/routes/a.md')
    await core.saveDraftFile(g, 'edits', { path: 'content/routes/a.md', blob: read.blob, text: 'one\ntwo\nthree\nfour\nFIVE\n', message: 'Owner' }, who)
    writeFileSync(join(w, 'content', 'routes', 'a.md'), 'ONE\ntwo\nthree\nfour\nfive\n')
    git(w, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-am', 'Dev')
    git(w, 'push', '--quiet', r, 'HEAD:main')
    const main = git(r, 'rev-parse', 'main')

    // Checked at the head before the developer's push: refused, not merged over.
    const stale = await core.mergeDraft(g, 'edits', who, 'x', git(r, 'rev-parse', 'main^')).catch((err: Error) => err)
    expect((stale as Error).message).toMatch(/main moved to .* while the publish was checked/)

    const merged = await core.mergeDraft(g, 'edits', who, 'Publish edits', main)
    expect(merged.paths).toEqual(['content/routes/a.md'])
    expect(git(r, 'show', `${merged.commit}:content/routes/a.md`)).toBe('ONE\ntwo\nthree\nfour\nFIVE')
    expect(git(r, 'rev-parse', 'draft/edits')).toBe(merged.commit)
    expect(git(r, 'rev-parse', 'main')).toBe(main)

    expect(await core.advanceBase(g, merged)).toEqual({ draftKept: false })
    expect(git(r, 'rev-parse', 'main')).toBe(merged.commit)
    expect(git(r, 'branch', '--list', 'draft/*')).toBe('')

    // Revert undoes the draft's side only: the developer's ONE came through
    // main, the merge's first parent, so it stays.
    const undo = await core.revertDraft(g, merged.commit, 'Undo', who, 'Revert edits', () => null)
    expect(git(r, 'show', `${undo.head}:content/routes/a.md`)).toBe('ONE\ntwo\nthree\nfour\nfive')
    expect(((await core.revertDraft(g, merged.commit, 'Vetoed', who, 'x', p => `${p} is no`).catch((e: Error) => e)) as Error).message)
      .toBe(`undoing ${merged.commit.slice(0, 7)} would change content/routes/a.md: content/routes/a.md is no`)

    git(w, 'pull', '--quiet', r, 'main')
    writeFileSync(join(w, 'content', 'routes', 'a.md'), 'ONE\ntwo\nthree\nfour\nFive!\n')
    git(w, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-am', 'Again')
    git(w, 'push', '--quiet', r, 'HEAD:main')
    const again = await core.revertDraft(g, merged.commit, 'Late', who, 'x', () => null).catch((e: Error) => e)
    expect(again).toBeInstanceOf(MergeConflict)
    expect((again as Error).message).toMatch(/^content\/routes\/a\.md changed again since/)
    expect(git(r, 'branch', '--list', 'draft/late')).toBe('')
    rmSync(dir, { recursive: true, force: true })
  })
})

// FJS-D2108: a site's git calls carry the client's GitHub token in their
// environment, and only toward https://github.com. A recording `git` on PATH
// stands in for the network: it logs what it was started with and refuses.
describe('the git credential', () => {
  const TOKEN = 'ghp_recordedtoken0123456789'
  const CREDENTIAL = {
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.https://github.com.helper', GIT_CONFIG_VALUE_1: '!f() { :; }; f',
    FRONTIER_GIT_TOKEN: TOKEN,
  }
  let tmp: string, bin: string, log: string, oldPath: string | undefined, hostCount: string | undefined, said: string

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'site-checkout-'))
    bin = mkdtempSync(join(tmpdir(), 'site-gitshim-'))
    log = join(bin, 'calls.log')
    writeFileSync(join(bin, 'git'), [
      '#!/bin/sh',
      `{ echo "ARGV $*"; env | grep -E '^(FRONTIER_GIT_TOKEN|GIT_CONFIG_COUNT)=' | sed 's/^/ENV /'; } >> "${log}"`,
      `echo "fatal: Authentication failed for 'https://github.com/o/r.git/'" >&2`,
      'exit 128',
    ].join('\n'))
    chmodSync(join(bin, 'git'), 0o755)
    oldPath = process.env.PATH
    // git reads its config from these too, and a host that sets them reads as the token's.
    hostCount = process.env.GIT_CONFIG_COUNT
    delete process.env.GIT_CONFIG_COUNT
    process.env.PATH = `${bin}:${oldPath}`
  })
  afterAll(() => {
    process.env.PATH = oldPath
    if (hostCount !== undefined) process.env.GIT_CONFIG_COUNT = hostCount
    rmSync(bin, { recursive: true, force: true })
    rmSync(tmp, { recursive: true, force: true })
  })

  const run = async (repo: string, credential: Record<string, string> | null) => {
    writeFileSync(log, '')
    const err = await siteCheckout({ dir: join(tmp, 'shim-sites'), env: {} }).openDraft({ id: `shim-${uniq()}`, source: { repo }, credential }, 'x').catch((e: Error) => e)
    return { err: err as Error, calls: readFileSync(log, 'utf8') }
  }

  test('a credential minted for github.com is attached to no other remote', async () => {
    for (const repo of ['https://git.example.com/o/r.git', 'git@gitlab.com:o/r.git', 'https://github.com.evil.example/o/r.git', 'https://u@github.com/o/r.git']) {
      const { calls } = await run(repo, CREDENTIAL)
      expect(calls).toContain('ARGV')
      expect(calls).not.toContain('FRONTIER_GIT_TOKEN')
      expect(calls).not.toContain('GIT_CONFIG_COUNT')
    }
  })

  test('a github.com https remote gets the env entries, and the token is in no argv and no message', async () => {
    const repo = 'https://github.com/o/r.git'
    expect(remoteEnv({ id: 'a', source: { repo }, credential: CREDENTIAL })).toEqual(CREDENTIAL)
    expect(remoteEnv({ id: 'a', source: { repo }, credential: null })).toEqual({})

    const { err, calls } = await run(repo, CREDENTIAL)
    expect(calls).toContain(`ENV FRONTIER_GIT_TOKEN=${TOKEN}`)
    expect(calls).toContain('ENV GIT_CONFIG_COUNT=2')
    for (const line of calls.split('\n').filter(l => l.startsWith('ARGV'))) expect(line).not.toContain(TOKEN)
    expect(err.message).not.toContain(TOKEN)
    said = err.message
  })

  test('an ssh GitHub remote, the form a deploy key clones, is cloned over https with the token', async () => {
    for (const repo of ['git@github.com:o/r.git', 'ssh://git@github.com/o/r']) {
      expect(remoteEnv({ id: 'a', source: { repo }, credential: CREDENTIAL })).toEqual(CREDENTIAL)
      const { calls } = await run(repo, CREDENTIAL)
      expect(calls).toContain(`ENV FRONTIER_GIT_TOKEN=${TOKEN}`)
      expect(calls).toMatch(/ARGV .*clone .* https:\/\/github\.com\/o\/r\.git /)
      expect(calls).not.toContain('git@github.com')
    }
  })

  test('a token GitHub refuses is named as the cause, and with no account the message says that instead', async () => {
    expect(said).toContain("github.com refused the site's token")
    expect(said).toContain('lacks write access to https://github.com/o/r.git')
    const { err } = await run('https://github.com/o/r.git', null)
    expect(err.message).toContain('there is no login for github.com — connect the repository with a token that can write to https://github.com/o/r.git')
  })
})

// A site in a folder of its repository, with a component and a stylesheet
// beside its pages, and a preset vendored as a tarball at the root.
describe('a draft of a site in a sub-folder', () => {
  const who = { name: 'Kim', email: 'kim@x.co' }
  let tmp: string, site: GitSite, core: ReturnType<typeof siteCheckout>

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'site-folder-'))
    const w = join(tmp, 'w'), r = join(tmp, 'r.git'), kit = join(tmp, 'package')
    const put = (path: string, text: string) => { mkdirSync(join(w, path, '..'), { recursive: true }); writeFileSync(join(w, path), text) }
    put('fjs/content/routes/index.md', 'Hello\n')
    put('fjs/content/blocks/Hero.mesa', '<h1>Hi</h1>\n')
    put('fjs/content/settings/theme.css', ':root {}\n')
    put('fjs/content/settings/site.js', 'export default {}\n')
    put('README.md', 'outside the site\n')
    put('package.json', JSON.stringify({ dependencies: { '@x/preset': 'file:./vendor/preset.tgz' } }))
    mkdirSync(join(w, 'vendor'))
    mkdirSync(kit)
    writeFileSync(join(kit, 'GUIDE.md'), 'How a form is written')
    execFileSync('tar', ['-czf', join(w, 'vendor', 'preset.tgz'), '-C', tmp, 'package'])
    git(tmp, 'init', '--quiet', '--initial-branch=main', w)
    git(w, 'add', '.')
    git(w, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-m', 'Init')
    git(tmp, 'clone', '--quiet', '--bare', w, r)
    site = { id: 'folder', source: { repo: r, branch: 'main', path: 'fjs' } }
    core = siteCheckout({ dir: join(tmp, 'sites'), env: {} })
  })
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))

  test('a second save of a file read before the first is refused, and the first is kept', async () => {
    await core.openDraft(site, 'Race')
    const read = await core.readDraftFile(site, 'race', 'content/routes/index.md')
    const save = (text: string) => core.saveDraftFile(site, 'race', { path: 'content/routes/index.md', blob: read.blob, text, message: 'Edit' }, who)
    await save('First\n')
    expect(await save('Second\n').catch((e: Error) => e)).toBeInstanceOf(StaleDraft)
    expect((await core.readDraftFile(site, 'race', 'content/routes/index.md')).text).toBe('First\n')
  })

  test('an ask is handed components only where the app opens them, and never the site config', async () => {
    await core.openDraft(site, 'Ask')
    const closed = await core.exportDraftContent(site, 'ask', join(tmp, 'closed'))
    expect([...closed.blobs.keys()].sort()).toEqual(['content/routes/index.md', 'content/settings/theme.css'])
    const into = join(tmp, 'open')
    const open = await core.exportDraftContent(site, 'ask', into, { components: true })
    expect([...open.blobs.keys()].sort()).toEqual(['content/blocks/Hero.mesa', 'content/routes/index.md', 'content/settings/theme.css'])

    writeFileSync(join(into, 'content/routes/index.md'), 'Hello there\n')
    const { tree, files } = await core.treeFromExport(site, open.head, into, open.blobs)
    expect(files.map(f => f.path)).toEqual(['content/routes/index.md'])
    expect((await core.diffTree(site, open.head, tree))[0].hunks).toContain('+Hello there')
    const { commit } = await core.commitTree(site, 'ask', { tree, head: open.head, message: 'Ask' }, who)
    expect(git(site.source.repo, 'rev-parse', 'draft/ask')).toBe(commit)
  })

  test('a file out of a vendored preset, and null for one it does not hold', async () => {
    const { head } = await core.siteBranch(site)
    expect(await core.packedFile(site, head, { pkg: '@x/preset', path: 'GUIDE.md' })).toBe('How a form is written')
    expect(await core.packedFile(site, head, { pkg: '@x/preset', path: 'MISSING.md' })).toBeNull()
    expect(await core.packedFile(site, head, { pkg: '@x/other', path: 'GUIDE.md' })).toBeNull()
  })

  test('a build is handed the whole repository as plain files, with no git in it', async () => {
    const into = join(tmp, 'tree')
    await core.exportCommit(site, (await core.siteBranch(site)).head, into)
    expect(readFileSync(join(into, 'fjs/content/routes/index.md'), 'utf8')).toBe('Hello\n')
    expect(existsSync(join(into, 'README.md'))).toBe(true)
    expect(existsSync(join(into, '.git'))).toBe(false)
  })
})

describe("the app's own secrets", () => {
  test('a declared variable is not in the environment git is started with', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'site-env-'))
    const log = join(tmp, 'env.log'), path = process.env.PATH
    writeFileSync(join(tmp, 'git'), `#!/bin/sh\nenv > "${log}"\nexit 128\n`)
    chmodSync(join(tmp, 'git'), 0o755)
    process.env.PATH = `${tmp}:${path}`
    process.env.SITE_KIT_TEST_SECRET = 'sk_live_x'
    try {
      const open = (env: object) => siteCheckout({ dir: join(tmp, 'sites'), env }).openDraft({ id: 's', source: { repo: '/nowhere.git' } }, 'x').catch(() => null)
      await open({ SITE_KIT_TEST_SECRET: 'sk_live_x' })
      expect(readFileSync(log, 'utf8')).not.toContain('sk_live_x')
      // The control: undeclared, it is there, so the line above read a real environment.
      await open({})
      expect(readFileSync(log, 'utf8')).toContain('sk_live_x')
    } finally {
      process.env.PATH = path
      delete process.env.SITE_KIT_TEST_SECRET
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
