// test/server/repository.test.ts — a repository's address, the login minted for
// it, and one look at a real authenticated host that is not GitHub.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { siteCheckout } from '../../server/checkout.ts'
import {
  checkRepository, defaultGitUsername, gitCredential, httpsRemote, remoteEnv, remoteOf, repoUrl, type GitSite,
} from '../../server/repository.ts'
import { startGitServer, type GitServer } from './git-http-server.ts'

// A non-default https port in an address: it is only text here, nothing listens on it.
const ALT = 0x20fb

describe('httpsRemote: the address git is given', () => {
  test('an scp or ssh address becomes its https twin on the same host', () => {
    expect(httpsRemote('git@bitbucket.org:kobami/alpinemaids.com.git')).toBe('https://bitbucket.org/kobami/alpinemaids.com.git')
    expect(httpsRemote('git@bitbucket.org:kobami/alpinemaids.com')).toBe('https://bitbucket.org/kobami/alpinemaids.com.git')
    expect(httpsRemote('ssh://git@gitlab.com/group/sub/project.git')).toBe('https://gitlab.com/group/sub/project.git')
    expect(httpsRemote('ssh://git@git.example.com:2222/o/r')).toBe('https://git.example.com/o/r.git')
    expect(httpsRemote('git@GitHub.com:o/r.git')).toBe('https://github.com/o/r.git')
  })

  test('an https URL passes through normalized, and keeps its port', () => {
    expect(httpsRemote('https://bitbucket.org/o/r')).toBe('https://bitbucket.org/o/r.git')
    expect(httpsRemote('https://bitbucket.org/o/r.git/')).toBe('https://bitbucket.org/o/r.git')
    expect(httpsRemote(`https://git.example.com:${ALT}/o/r.git`)).toBe(`https://git.example.com:${ALT}/o/r.git`)
    expect(remoteOf(`https://git.example.com:${ALT}/o/r.git`)).toMatchObject({ origin: `https://git.example.com:${ALT}`, host: 'git.example.com' })
  })

  test('a login in the URL, a plain-http remote and anything that is not a remote are null', () => {
    expect(httpsRemote('https://user:pw@bitbucket.org/o/r.git')).toBeNull()
    expect(httpsRemote('https://user@bitbucket.org/o/r.git')).toBeNull()
    expect(httpsRemote('http://git.example.com/o/r.git')).toBeNull()
    expect(remoteOf('http://git.example.com/o/r.git')).toBeNull()
    expect(httpsRemote('file:///tmp/r.git')).toBeNull()
    expect(httpsRemote('/tmp/some/remote.git')).toBeNull()
    expect(httpsRemote('--upload-pack=evil')).toBeNull()
    expect(httpsRemote('https://bitbucket.org/')).toBeNull()
  })

  test('plain http is a remote only on this machine, for a test server', () => {
    expect(remoteOf('http://127.0.0.1:4010/o/r.git')).toMatchObject({ url: 'http://127.0.0.1:4010/o/r.git', origin: 'http://127.0.0.1:4010', host: '127.0.0.1' })
    expect(remoteOf('http://localhost:4010/o/r')).toMatchObject({ origin: 'http://localhost:4010' })
    expect(remoteOf('http://[::1]:4010/o/r.git')).not.toBeNull()
    expect(httpsRemote('http://127.0.0.1:4010/o/r.git')).toBeNull()
    expect(remoteOf('http://127.0.0.1.evil.example/o/r.git')).toBeNull()
  })

  test('owner/name is GitHub, kept in repoUrl', () => {
    expect(repoUrl('kobamisites/alpinemaids.com')).toBe('https://github.com/kobamisites/alpinemaids.com.git')
    expect(repoUrl('git@bitbucket.org:o/r.git')).toBe('git@bitbucket.org:o/r.git')
  })
})

describe('the credential a site gets', () => {
  const ORG = 'ghp_orgtoken_0123456789'
  const OWN = 'bbat_owntoken_9876543210'
  const mint = (row: Omit<Parameters<typeof gitCredential>[0], 'githubToken'>) => gitCredential({ ...row, githubToken: ORG })
  const site = (row: Parameters<typeof mint>[0]): GitSite => ({ id: 'a', source: { repo: repoUrl(row.repository) }, credential: mint(row) })

  test("the organization's token goes to github.com and nowhere else", () => {
    const hub = mint({ repository: 'kobamisites/alpinemaids.com' })!
    expect(hub).toMatchObject({ FRONTIER_GIT_TOKEN: ORG, FRONTIER_GIT_USER: 'x-access-token' })
    expect(mint({ repository: 'git@github.com:o/r.git' })).toMatchObject({ FRONTIER_GIT_TOKEN: ORG })
    for (const repository of ['git@bitbucket.org:o/r.git', 'https://gitlab.com/o/r.git', 'https://git.example.com/o/r.git', 'https://github.com.evil.example/o/r.git', 'http://github.com/o/r.git', '/tmp/r.git'])
      expect(mint({ repository })).toBeNull()
  })

  test("the site's own token wins, on any host, and is bound to exactly that origin", () => {
    const bb = mint({ repository: 'git@bitbucket.org:o/r.git', token: OWN })!
    expect(bb).toMatchObject({ FRONTIER_GIT_TOKEN: OWN, FRONTIER_GIT_USER: 'x-token-auth' })
    expect(bb.GIT_CONFIG_KEY_0).toBe('credential.https://bitbucket.org.helper')
    expect(bb.GIT_CONFIG_VALUE_0).toBe('')
    expect(bb.GIT_CONFIG_KEY_1).toBe('credential.https://bitbucket.org.helper')
    expect(bb.GIT_CONFIG_VALUE_1).toContain('FRONTIER_GIT_TOKEN')
    // The token is in the environment of the call and in no config value.
    expect(Object.entries(bb).filter(([k, v]) => k !== 'FRONTIER_GIT_TOKEN' && v.includes(OWN))).toEqual([])
    const own = mint({ repository: 'kobamisites/x.com', token: OWN })!
    expect(own.FRONTIER_GIT_TOKEN).toBe(OWN)
    const ported = mint({ repository: `https://git.example.com:${ALT}/o/r.git`, token: OWN, username: 'deploy' })!
    expect(ported).toMatchObject({ FRONTIER_GIT_USER: 'deploy', GIT_CONFIG_KEY_1: `credential.https://git.example.com:${ALT}.helper` })
  })

  test('usernames: the host default, the one the site names, and an unknown host with neither', () => {
    expect(['github.com', 'bitbucket.org', 'gitlab.com', 'git.example.com'].map(defaultGitUsername)).toEqual(['x-access-token', 'x-token-auth', 'oauth2', null])
    expect(mint({ repository: 'https://gitlab.com/o/r.git', token: OWN })).toMatchObject({ FRONTIER_GIT_USER: 'oauth2' })
    expect(mint({ repository: 'https://gitlab.com/o/r.git', token: OWN, username: 'me' })).toMatchObject({ FRONTIER_GIT_USER: 'me' })
    expect(mint({ repository: 'https://git.example.com/o/r.git', token: OWN })).toBeNull()
  })

  test('no token over plain http, except to this machine', () => {
    expect(mint({ repository: 'http://git.example.com/o/r.git', token: OWN, username: 'u' })).toBeNull()
    expect(mint({ repository: 'http://bitbucket.org/o/r.git', token: OWN })).toBeNull()
    const loop = mint({ repository: 'http://127.0.0.1:4010/o/r.git', token: OWN, username: 'u' })!
    expect(loop.GIT_CONFIG_KEY_1).toBe('credential.http://127.0.0.1:4010.helper')
  })

  test('a call carries the credential only to the remote it was minted for', () => {
    const bb = site({ repository: 'git@bitbucket.org:o/r.git', token: OWN })
    expect(remoteEnv(bb)).toEqual(bb.credential!)
    // Same host, another port or scheme; another host; the repository edited after minting.
    for (const repo of [`https://bitbucket.org:${ALT}/o/r.git`, 'http://bitbucket.org/o/r.git', 'https://bitbucket.org.evil.example/o/r.git', 'https://github.com/o/r.git', '/tmp/r.git'])
      expect(remoteEnv({ ...bb, source: { repo } })).toEqual({})
    expect(remoteEnv({ id: 'a', source: { repo: 'https://github.com/o/r.git' }, credential: null })).toEqual({})
  })
})

describe('a host that is not GitHub', () => {
  const TOKEN = 'realtoken0123456789', WRONG = 'wrongtoken9876543210', username = 'x-token-auth'
  const git = (dir: string, ...argv: string[]) => execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8' }).trim()
  let tmp: string, hosted: string, server: GitServer, repository: string

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'site-host-'))
    const work = join(tmp, 'work')
    hosted = join(tmp, 'host', 'acme', 'site.git')
    mkdirSync(join(work, 'content', 'routes'), { recursive: true })
    writeFileSync(join(work, 'content', 'routes', 'index.md'), 'We open at nine.\n')
    git(tmp, 'init', '--quiet', '--initial-branch=main', work)
    git(work, 'add', '.')
    git(work, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-m', 'Site')
    mkdirSync(join(tmp, 'host', 'acme'), { recursive: true })
    git(tmp, 'clone', '--quiet', '--bare', work, hosted)
    server = startGitServer({ root: join(tmp, 'host'), user: username, token: TOKEN })
    repository = `${server.origin}/acme/site.git`
  })
  afterAll(() => { server?.stop(); rmSync(tmp, { recursive: true, force: true }) })

  const check = (token: string, branch = 'main') => checkRepository({ repo: repository, branch, credential: gitCredential({ repository, username, token }), env: {} })

  test('the connect step passes the right token, and refuses a wrong one and a missing branch without repeating it', async () => {
    expect(await check(TOKEN)).toEqual({ ok: true })
    const wrong = await check(WRONG)
    expect(wrong).toMatchObject({ ok: false, refused: expect.stringContaining("127.0.0.1 refused the site's token") })
    expect(JSON.stringify(wrong)).not.toContain(WRONG)
    expect(await check(TOKEN, 'trunk')).toMatchObject({ ok: false, refused: expect.stringContaining('has no branch trunk') })
  })

  test('a save reaches the host with the token, which is nowhere in the clone', async () => {
    const core = siteCheckout({ dir: join(tmp, 'sites'), env: {} })
    const site: GitSite = { id: 'acme', source: { repo: repository, branch: 'main' }, credential: gitCredential({ repository, username, token: TOKEN }) }
    await core.openDraft(site, 'Hours')
    const read = await core.readDraftFile(site, 'hours', 'content/routes/index.md')
    const { commit } = await core.saveDraftFile(site, 'hours', { path: 'content/routes/index.md', blob: read.blob, text: 'We open at ten.\n', message: 'Later' }, { name: 'Kim', email: 'kim@x.co' })
    expect(git(hosted, 'rev-parse', 'draft/hours')).toBe(commit)
    expect(readFileSync(join(tmp, 'sites', 'acme.git', 'config'), 'utf8')).not.toContain(TOKEN)

    const none = await core.openDraft({ ...site, id: 'none', credential: null }, 'x').catch((e: Error) => e)
    expect((none as Error).message).toContain('there is no login for 127.0.0.1')
  })
})
