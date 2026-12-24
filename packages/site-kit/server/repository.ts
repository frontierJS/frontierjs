// server/repository.ts — a site's repository address and the login its git calls
// use.
//
// Any git host works (GitHub, Bitbucket, GitLab, self-hosted), over https only:
// an app holds no ssh key, so an ssh address is read as its https twin and the
// host's token does the signing in.
//
// A credential is a git credential helper bound to exactly one remote origin,
// which reads the token off the environment of the one git call, so the token
// is never on a command line or in a config file (`FJS-D2108`). The address is
// an admin's to type, so a token sent wherever it points would leave with
// whoever typed it: `remoteEnv` attaches one only to the origin it was minted
// for.

import { execFile } from 'node:child_process'
import { childEnv } from '@frontierjs/junction'

const REPO_PATH = '[A-Za-z0-9][A-Za-z0-9._~-]*?(?:/[A-Za-z0-9][A-Za-z0-9._~-]*?)*?'
const HOST      = '[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?'
const SCP_REPO  = new RegExp(`^[A-Za-z0-9._-]+@(${HOST}):/?(${REPO_PATH})(?:\\.git)?/?$`)
const SSH_REPO  = new RegExp(`^ssh://[A-Za-z0-9._-]+@(${HOST})(?::\\d+)?/(${REPO_PATH})(?:\\.git)?/?$`)
const URL_PATH  = new RegExp(`^/(${REPO_PATH})(?:\\.git)?/?$`)
const LOOPBACK  = new Set(['127.0.0.1', 'localhost', '[::1]'])

export interface Remote {
  /** The address handed to git. */
  url: string
  /** `https://host[:port]`, or `http://host:port` for a loopback test server: what `credential.<origin>.helper` names. */
  origin: string
  /** The host without its port, lower case. */
  host: string
}

/** Environment entries that let one git call authenticate to the one remote it was minted for. */
export type GitCredential = Record<string, string>

export interface GitSite {
  /** Names the clone's folder, so it is unique across the app's sites. */
  id: string
  /** `path` is the site's folder in the repository; absent is its root. */
  source: { repo: string, branch?: string, path?: string }
  /** What `gitCredential` answered for this site's repository; null or absent is none. */
  credential?: GitCredential | null
}

/**
 * The remote a repository address names, or null for anything an app does not
 * reach with a credential: a local path, `file:`, plain `http:` away from this
 * machine, an address with a login in it, one with no owner and name.
 */
export function remoteOf(repo: string): Remote | null {
  const r = repo.trim()
  const scp = SCP_REPO.exec(r) ?? SSH_REPO.exec(r)
  if (scp) {
    const host = scp[1].toLowerCase()
    return { url: `https://${host}/${scp[2]}.git`, origin: `https://${host}`, host }
  }
  let url: URL
  try { url = new URL(r) } catch { return null }
  if (url.username || url.password || url.search || url.hash) return null
  // `http:` only to this machine, so a test can run a real authenticated server; a token never crosses a network in the clear.
  const secure = url.protocol === 'https:'
  if (!secure && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) return null
  const named = URL_PATH.exec(url.pathname)
  if (!named) return null
  const origin = `${url.protocol}//${url.host}`
  return { url: `${origin}/${named[1]}.git`, origin, host: url.hostname.toLowerCase() }
}

/** A repository as the https address git is given, or null when it is not one reached over https. */
export function httpsRemote(repo: string): string | null {
  const remote = remoteOf(repo)
  return remote && remote.origin.startsWith('https:') ? remote.url : null
}

/** An address as a person types it, as the remote git is handed: `owner/name` is GitHub, anything else is passed as it is. */
export function repoUrl(repository: string): string {
  const r = repository.trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(r) ? `https://github.com/${r}.git` : r
}

/** The https username a host expects of a token, when the site names none; null for a host that has no default. */
export function defaultGitUsername(host: string): string | null {
  return { 'github.com': 'x-access-token', 'bitbucket.org': 'x-token-auth', 'gitlab.com': 'oauth2' }[host.toLowerCase()] ?? null
}

const HELPER = '!f() { test "$1" = get || exit 0; echo "username=$FRONTIER_GIT_USER"; echo "password=$FRONTIER_GIT_TOKEN"; }; f'

export interface GitLogin {
  repository: string
  /** The https username the host expects; null is the host's default. */
  username?: string | null
  /** The repository's own token. */
  token?: string | null
  /** An organization's GitHub token, used where the site has none of its own and only on https github.com. */
  githubToken?: string | null
}

/** The credential for one site's git calls, bound to its remote's origin, or null when there is no login for it. */
export function gitCredential({ repository, username, token, githubToken }: GitLogin): GitCredential | null {
  const remote = remoteOf(repoUrl(repository))
  if (!remote) return null
  const shared = remote.origin === 'https://github.com' ? githubToken || null : null
  const secret = token || shared
  const user   = token ? username || defaultGitUsername(remote.host) : 'x-access-token'
  if (!secret || !user) return null
  const key = `credential.${remote.origin}.helper`
  return {
    GIT_CONFIG_COUNT:   '2',
    // An empty helper first drops any the machine's own config names.
    GIT_CONFIG_KEY_0:   key,
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1:   key,
    GIT_CONFIG_VALUE_1: HELPER,
    FRONTIER_GIT_USER:  user,
    FRONTIER_GIT_TOKEN: secret,
  }
}

/** The credential for a call that reaches the remote: the site's, and only when the remote is the origin it was minted for. */
export function remoteEnv(site: GitSite): GitCredential {
  const remote = site.credential && remoteOf(site.source.repo)
  return remote && site.credential?.GIT_CONFIG_KEY_1 === `credential.${remote.origin}.helper` ? site.credential : {}
}

/** A token never reaches a message: a remote that echoed one back would put it in a response and a log. */
export function scrub(message: string, env: Record<string, string> = {}): string {
  const token = env.FRONTIER_GIT_TOKEN
  return token ? message.split(token).join('[redacted]') : message
}

const AUTH_REFUSED = /Authentication failed|Invalid username or password|Permission to .+ denied|could not read (Username|Password)|returned error: 40[134]|Access denied|Authentication required/i

/** What a refused fetch or push means: the login, not git's own words about a prompt it may not show. Any other message is answered as it came. */
export function refusedLogin(site: GitSite, message: string): string {
  const remote = remoteOf(site.source.repo)
  if (!remote || !AUTH_REFUSED.test(message)) return message
  return site.credential
    ? `${remote.host} refused the site's token — it was revoked or has expired, or it lacks write access to ${site.source.repo}`
    : `there is no login for ${remote.host} — connect the repository with a token that can write to ${site.source.repo}`
}

export type RepositoryCheck = { ok: true } | { ok: false, refused: string }

/**
 * A connect step's one look at a repository: whether `credential` reads it and
 * `branch` is there, otherwise why not, in words. Read access is all it can
 * prove; write access shows at the first save. `env` is the app's declared
 * environment, which git is not given.
 */
export function checkRepository({ repo, branch, credential, env }: { repo: string, branch: string, credential: GitCredential | null, env: object }): Promise<RepositoryCheck> {
  const remote = remoteOf(repo)
  if (!remote) return Promise.resolve({ ok: false, refused: `${repo} is not an address reached over https` })
  const site: GitSite = { id: 'check', source: { repo }, credential }
  const login = remoteEnv(site)
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.fsmonitor=false', 'ls-remote', '--heads', '--', remote.url], {
      encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...childEnv(env), GIT_TERMINAL_PROMPT: '0', ...login },
    }, (err, stdout, stderr) => {
      if (err?.killed) return resolve({ ok: false, refused: `${remote.host} did not answer within 30 seconds` })
      if (err) return resolve({ ok: false, refused: refusedLogin(site, scrub(String(stderr || err.message).trim(), login)) })
      const heads = stdout.split('\n').map(l => l.split('\t')[1])
      resolve(heads.includes(`refs/heads/${branch}`) ? { ok: true } : { ok: false, refused: `${repo} has no branch ${branch}` })
    })
  })
}
