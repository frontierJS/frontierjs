/*
 * src/client/target.ts — which app one command line acts on.
 *
 * A person may be signed in to several copies of an app, one profile each. The
 * wrong one is a deploy somewhere nobody was looking, so with two or more a run
 * names its profile or is refused; there is no remembered default to forget.
 *
 * An address and the key sent to it come from ONE source. A `.env` in a folder
 * somebody cloned can set `FRONTIER_MCP_URL`, and taking the key from the
 * profile beside it sent that key to whoever wrote the file (`FJS-5115`).
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ProfileFile } from './profiles.ts'

/** What a run connected to, for a command that says where it acts. */
export interface Target {
  /** The profile, or null where the environment stated the whole connection. */
  profile: string | null
  url:     string
  tenant:  string | null
}

export interface Endpoint extends Target {
  token?: string
}

export interface TargetOptions {
  url?:         string
  token?:       string
  tenant?:      string
  /** The profile this folder or shell names, unless `--profile` does. */
  profile?:     string
  /** The variable `profile` came from, for a message that says where to look. */
  profileVar?:  string
  defaultUrl?:  string
}

export interface Asked { profile?: string; workspace?: string }

export class TargetError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TargetError'
  }
}

const listed = (file: ProfileFile) =>
  Object.entries(file.profiles).map(([n, p]) => `  ${n}  ${p.url}`).join('\n')

/** The profile named by `--profile`, else by the folder, else the only one; null where there is none. */
export function profileNamed(file: ProfileFile, asked: Asked, opts: TargetOptions): string | null {
  const stated = asked.profile ?? opts.profile
  if (stated) return stated
  const names = Object.keys(file.profiles)
  if (names.length > 1)
    throw new TargetError(`signed in to ${names.length} places, so name one with --profile <name>:\n${listed(file)}` +
      (opts.profileVar ? `\nor set ${opts.profileVar}=<name> in this folder's .env` : ''))
  return names[0] ?? null
}

export function targetOf(file: ProfileFile, asked: Asked, opts: TargetOptions): Endpoint {
  if (!asked.profile && (opts.url || opts.token)) {
    if (!opts.url) throw new TargetError('FRONTIER_MCP_TOKEN is set and FRONTIER_MCP_URL is not — a key is sent only to the address stated with it')
    return { profile: null, url: opts.url, token: opts.token, tenant: asked.workspace ?? opts.tenant ?? null }
  }

  // A released binary names its endpoint, and its user could not supply one.
  const where = opts.defaultUrl ? '' : " --url <the app's /mcp>"
  const name  = profileNamed(file, asked, opts)
  if (!name) throw new TargetError(`not signed in — run: login --api-key -${where}`)

  const saved = Object.hasOwn(file.profiles, name) ? file.profiles[name] : null
  if (!saved) {
    const from  = asked.profile || !opts.profileVar ? '' : `, which ${opts.profileVar} names`
    const known = Object.keys(file.profiles).length ? `. Signed in to:\n${listed(file)}` : ''
    throw new TargetError(`no profile named '${name}'${from} — run: login --api-key -${where} --profile ${name}${known}`)
  }
  return { profile: name, url: saved.url, token: saved.token, tenant: asked.workspace ?? saved.tenant ?? null }
}

/** Where a command acted, on one line. */
export const targetText = (t: Target) =>
  `${t.profile ? `${t.profile} (${t.url})` : t.url}${t.tenant ? `, workspace ${t.tenant}` : ''}`

/** The variable a folder names its profile with, one per program: two CLIs do not share profile names. */
export const profileVarOf = (name: string) =>
  `FRONTIER_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_PROFILE`

/**
 * The profile the nearest `.env` names, from `dir` up to the repository's root.
 * Read by name: nothing else in the file is taken, so a cloned one can pick among
 * the profiles already signed in to and can state no address or key.
 */
export function folderProfile(variable: string, dir: string): string | undefined {
  for (let at = dir; ; at = dirname(at)) {
    for (const file of ['.env.local', '.env']) {
      let text: string
      try { text = readFileSync(join(at, file), 'utf8') } catch { continue }
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(["']?)([^"'#]*)\2\s*(?:#.*)?$/)
        if (m?.[1] === variable && m[3].trim()) return m[3].trim()
      }
    }
    if (existsSync(join(at, '.git')) || dirname(at) === at) return undefined
  }
}
