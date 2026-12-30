// dockerfile.js — which Dockerfile a build uses, whether it installs from
// `deploy/generated/`, and that folder for an app that links nothing.
//
// One lookup order for both doors. The Outpost's `build` (`docker.js`) and the
// laptop's (`fli basecamp:deploy`) ask here, so the image a push builds and the
// image a laptop ships are chosen the same way (`FJS-D1560`); a second default
// held beside this one is how the laptop came to refuse a plain repository
// (`IDEAS/git-deploy.md` Phase 0.3).

import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, relative } from 'node:path'

export const GENERATED_DIR = 'deploy/generated'
export const VENDOR_DIR    = 'deploy/generated/vendor'
export const MANIFEST_FILE = 'deploy/generated/app-manifest.json'

/** `path`, refused by name when what the kernel would open for it is outside
 *  `checkout`. A repository commits any symlink it likes, and following one
 *  reads or writes a file of this machine's. A laptop building its own tree
 *  names no checkout and nothing is refused. */
export function inCheckout(checkout, path) {
  if (!checkout || !existsSync(checkout)) return path
  const root = realpathSync(checkout)
  let at = path
  while (!lstatSync(at, { throwIfNoEntry: false })) at = dirname(at)
  let real = null
  try { real = realpathSync(at) } catch {}
  if (real !== root && !real?.startsWith(`${root}/`))
    throw new Error(`${relative(checkout, at)} is a link that leads outside the checkout`)
  return path
}

/** `path` cleared to be written. A link left standing is written through, and
 *  one pointing at `.git/config` would hand the repository this process. */
function writable(checkout, path) {
  inCheckout(checkout, path)
  rmSync(path, { force: true })
  return path
}

/** Which Dockerfile a build uses, relative to the context. The App's stored
 *  copy wins (`FJS-D1555`) and is written into the context as
 *  `Dockerfile.basecamp`; without one, `deploy/Dockerfile`, else the root's. */
export function chooseDockerfile(context, stored, { checkout = null } = {}) {
  if (typeof stored === 'string' && stored.trim()) {
    const file = writable(checkout, `${context}/Dockerfile.basecamp`)
    try { writeFileSync(file, stored) } catch (err) {
      throw new Error(`could not write the App's Dockerfile into ${context}: ${err.message}`)
    }
    return 'Dockerfile.basecamp'
  }
  return existsSync(`${context}/deploy/Dockerfile`) ? 'deploy/Dockerfile' : 'Dockerfile'
}

/** Whether a Dockerfile installs from `deploy/generated/`, the context
 *  `fli deploy:vendor` writes and git ignores. The text is the authority: the
 *  folder's presence beside it was the old test, and it refused a plain
 *  repository's own file for the directory it sat in. A comment does not count. */
export function needsGenerated(text) {
  return String(text ?? '').split('\n').some(l => !/^\s*#/.test(l) && l.includes('deploy/generated'))
}

const LINKED = /^(link:|workspace:)/

/** The dependency names no registry can install: `link:` and `workspace:`,
 *  and a tarball already pointing into the generated directory, which is
 *  output wiped on every vendor run. Both fields, because an app's own
 *  `build:web` needs its devDependencies. */
export function linkedDeps(manifest) {
  const out = []
  for (const field of ['dependencies', 'devDependencies'])
    for (const [name, spec] of Object.entries(manifest?.[field] ?? {}))
      if (typeof spec === 'string' && (LINKED.test(spec) || spec.startsWith(`file:./${VENDOR_DIR}/`))) out.push(name)
  return [...new Set(out)]
}

/** The local tarballs under `root` whose bytes are not the ones `bun.lock`
 *  recorded, as paths relative to it. Bun keys a tarball's cache entry by the
 *  lockfile's integrity and never rewrites that integrity when a file is
 *  repacked under the same name, so a warm install cache installs the old copy
 *  where a cold one refuses (`FJS-4267`). A binary `bun.lockb` is not read. */
export function staleTarballs(root) {
  let lock
  try { lock = JSON.parse(readFileSync(`${root}/bun.lock`, 'utf8').replace(/,(\s*[}\]])/g, '$1')) } catch { return [] }
  const out = []
  for (const entry of Object.values(lock?.packages ?? {})) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue
    const path = entry[0].slice(entry[0].indexOf('@', 1) + 1).replace(/^file:/, '')
    const integrity = entry.find(v => typeof v === 'string' && v.startsWith('sha512-'))
    if (!integrity || !/\.(tgz|tar\.gz)$/.test(path) || /^[a-z][a-z0-9+.-]*:/i.test(path)) continue
    let bytes
    try { bytes = readFileSync(`${root}/${path}`) } catch { continue }
    if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== integrity) out.push(path.replace(/^\.\//, ''))
  }
  return out
}

/** `deploy/generated/` for an app that links nothing:the manifest, and the
 *  lockfile beside it, which the template's install freezes on. One Dockerfile
 *  serves both source modes because this half needs no workspace, so a machine
 *  building a clone writes it as a laptop does (`FJS-4066`). Answers the
 *  lockfile copied, or null. */
export function writeUnlinked(root, manifest, { checkout = null } = {}) {
  mkdirSync(inCheckout(checkout, `${root}/${GENERATED_DIR}`), { recursive: true })
  writeFileSync(writable(checkout, `${root}/${MANIFEST_FILE}`), JSON.stringify(manifest, null, 2) + '\n')
  for (const lock of ['bun.lock', 'bun.lockb']) {
    if (!existsSync(`${root}/${lock}`)) continue
    copyFileSync(inCheckout(checkout, `${root}/${lock}`), writable(checkout, `${root}/${GENERATED_DIR}/${lock}`))
    return lock
  }
  return null
}

/** The port the image listens on, read off its last `EXPOSE` — the first
 *  number when the line names several, `8080/tcp` read as 8080 — or null when
 *  no `EXPOSE` says, or the last one is a variable docker would expand. EXPOSE
 *  binds nothing; the number is what `-p` is pointed at when the App stores
 *  none, so a wrong read fails the health check and not silently. */
export function exposedPort(text) {
  let port = null
  for (const raw of String(text ?? '').split('\n')) {
    const m = /^\s*EXPOSE\s+(\S+)/i.exec(raw)
    if (!m) continue
    const n = Number(m[1].split('/')[0])
    port = Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null
  }
  return port
}
