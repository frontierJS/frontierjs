// ─── workspace-members.js — who is in the workspace, one owner ───────────────
//
// The root package.json `workspaces` list is the only statement of what a
// member IS. A walker that lists `packages/` one level deep answers a different
// question, and the day a member lives two levels down (`packages/conduits/
// conduit-stripe`) it silently stops seeing it: no error, a shorter list.
//
// The list stays explicit (`FJS-D1911`) and this reads exactly the two forms
// it uses -- a literal path and a one-level `X/*`. Anything else (`**`, a
// negation, a mid-path star) is refused by name rather than dropped, because a
// pattern this does not understand would otherwise shrink the member list in
// silence. No glob engine on purpose.
//
// A leaf: node:fs, node:path and ./fs.js only, so `checks.js` and the scripts
// that run before install can import it.

import { join, resolve } from 'node:path'
import { SKIP, safeRead, isDir, readJson } from './fs.js'

/**
 * One workspace member (`FJS-D1910`).
 *
 * @typedef {object} WorkspaceMember
 * @property {string} name     package.json `name` (the folder when it has none)
 * @property {string} folder   the directory's basename -- display, and the typecheck-baseline key
 * @property {string} path     root-relative with forward slashes, e.g. `packages/conduits/conduit-stripe`
 * @property {string} dir      absolute
 * @property {object} manifest the parsed package.json
 */

/**
 * Every workspace member under `root`, in the order the `workspaces` list gives
 * and alphabetical within one `X/*`. A directory a glob matches that has no
 * package.json is NOT a member -- that is what keeps a bare grouping folder out
 * -- and neither is a missing literal, a dot-directory or a SKIP directory.
 * `[]` when `root` has no package.json or no `workspaces` list.
 *
 * Not cached: it is ~30 small reads and a fixture that writes a package
 * between two calls must see it.
 *
 * @param {string} root the workspace root
 * @returns {WorkspaceMember[]}
 */
export function workspaceMembers(root) {
  const out  = []
  const seen = new Set()
  for (const entry of workspaceGlobs(root)) {
    const paths = entry.endsWith('/*')
      ? childFolders(root, entry.slice(0, -2)).map(f => `${entry.slice(0, -2)}/${f}`)
      : [entry]
    for (const path of paths) {
      if (seen.has(path)) continue
      const dir      = resolve(root, path)
      const manifest = isDir(dir) ? readJson(join(dir, 'package.json')) : null
      if (!manifest) continue
      seen.add(path)
      const folder = path.slice(path.lastIndexOf('/') + 1)
      out.push({ name: manifest.name ?? folder, folder, path, dir, manifest })
    }
  }
  return out
}

/** The member named `name` (package name), or undefined. */
export function memberByName(root, name) { return workspaceMembers(root).find(m => m.name === name) }

/** The member at root-relative `path` (`packages/cli`), or undefined. */
export function memberByPath(root, path)  { return workspaceMembers(root).find(m => m.path === path) }

/**
 * The members that live under `packages/` and are not nested inside another
 * member -- every package, without the apps (`example`, `website`) and the
 * examples a package carries (`packages/sierra/example`) that the root
 * `workspaces` list also names.
 */
export function packageMembers(root) {
  const all = workspaceMembers(root)
  return all.filter(m => m.path.startsWith('packages/') && !all.some(o => o !== m && m.path.startsWith(`${o.path}/`)))
}

// The connectors are set apart (`FJS-D1913`): their own CI lane and atlas ring,
// and not released with the framework until a ruling admits one. They carry no
// `private` flag -- `private` would also hide them from `fli ws:exports`.
const CONNECTORS = 'packages/conduits/'

// A connector admitted to releases (`FJS-D2365`) keeps its lane and ring; only
// the hold lifts. A name here that is not a connector member fails
// workspace-members.test.js, so a typo cannot leave one silently held.
export const ADMITTED = ['conduit-37signals', 'conduit-ahrefs', 'conduit-anthropic', 'conduit-cloudflare', 'conduit-esri', 'conduit-github', 'conduit-google', 'conduit-plausible', 'conduit-stripe', 'conduit-telnyx']

/** True for a member under `packages/conduits/` -- the CI lane and ring test, which admission never changes. */
export function isConnector(member) { return member.path.startsWith(CONNECTORS) }

/** True for a member held out of every release list. */
export function isHeldOut(member) { return isConnector(member) && !ADMITTED.includes(member.path.slice(CONNECTORS.length)) }

/**
 * The members a release names: `packageMembers` less the held-out ones. The
 * publishable predicate lives here and nowhere else -- a release caller reads
 * this, a caller that wants every package (a register, a doc audit) reads
 * `packageMembers`.
 */
export function releasableMembers(root) { return packageMembers(root).filter(m => !isHeldOut(m)) }

/**
 * The member a root-relative file belongs to: the one whose `path` is the
 * longest prefix of `file`, or undefined. `parts[1]` of `packages/conduits/
 * conduit-x/src/a.js` names the grouping folder, not the package, so a walker
 * that attributes a file reads this against a member list it fetched once.
 *
 * @template {{ path: string }} M
 * @param {M[]} members
 * @param {string} file root-relative, forward slashes
 * @returns {M | undefined}
 */
export function memberOfFile(members, file) {
  let best
  for (const m of members) {
    if (file.startsWith(`${m.path}/`) && (!best || m.path.length > best.path.length)) best = m
  }
  return best
}

// The array form, or yarn's `{ packages: [...] }`. Trailing slashes and a
// leading `./` are spelling, not meaning.
function workspaceGlobs(root) {
  const raw  = readJson(join(root, 'package.json'))?.workspaces
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.packages) ? raw.packages : []
  return list.map(e => String(e).replace(/^\.\//, '').replace(/\/+$/, '')).map(entry => {
    const stars = entry.replace(/\/\*$/, '')
    if (entry.startsWith('!') || stars.includes('*')) {
      throw new Error(`workspaces entry "${entry}": only a literal path and a one-level "X/*" are read (FJS-D1911)`)
    }
    return entry
  })
}

function childFolders(root, parent) {
  const dir = resolve(root, parent)
  return safeRead(dir).filter(n => !SKIP.has(n) && !n.startsWith('.') && isDir(join(dir, n)))
}
