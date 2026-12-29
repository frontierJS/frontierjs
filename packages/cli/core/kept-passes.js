// ─── kept-passes.js — which drives already passed on this tree ───────────────
//
// `fli prove` asked again with nothing edited between runs the same drives over
// the same code. A pass is kept under the git dir and answers the next ask while
// HEAD and the tree are as they were when the drive started (`treeKey`, shared
// with `fli done`'s kept report).
//
// ── Why the key is the whole tree (`FJS-D2617`) ─────────────────────────────
//
// A narrower key lets one package's edit leave another's passes standing, and
// the package graph is the wrong one: litestone's studio drive opens files in
// example, junction and mesa, and litestone declares none of them. A key that
// misses an input answers a broken change with a pass.
//
// ── What the key cannot see ─────────────────────────────────────────────────
//
// The dev database, the browser, the network, the shell's exports and every
// file git ignores but the app's `.env`. So a pass expires, and `--fresh` runs
// the drive regardless. A failure is never kept, and it drops the pass before
// it: a drive that passed and then failed on one tree is not proved.
//
// One file per drive, so two proves in one tree never rewrite each other's.
//
// Zero dependencies beyond its neighbors, plain ESM, node or bun.

import { createHash }                                                          from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync }           from 'node:fs'
import { join, resolve }                                                       from 'node:path'
import { gitOut }                                                              from './git.js'
import { safeRead }                                                            from './fs.js'
import { treeKey }                                                             from './done.js'

export const KEEP_PASS_MS = 30 * 60 * 1000

/**
 * The passes kept for one checkout.
 *
 * `of(target)` answers `{ at, ms }` for a pass that still stands, else null.
 * `begin(target)` is called as the drive starts and answers the function that
 * takes its result: a pass is written only when the tree is as it was at the
 * start, since a drive that ran across an edit proved neither tree.
 *
 * `fresh` answers no pass and still keeps the new ones.
 */
export function keptPasses(root, { fresh = false, now = Date.now } = {}) {
  root = resolve(root)
  const git = gitOut(root, ['rev-parse', '--git-dir'])?.trim()
  const dir = git ? join(resolve(root, git), 'fli-prove') : null

  return {
    of(target) {
      if (fresh || !dir) return null
      const pass = readPass(fileOf(dir, target))
      if (!pass || now() - Date.parse(pass.at) >= KEEP_PASS_MS) return null
      return pass.key === keyOf(root, target) ? { at: pass.at, ms: pass.ms } : null
    },

    begin(target) {
      const at  = new Date(now()).toISOString()
      const key = dir ? keyOf(root, target) : null
      return ({ ok, ms }) => {
        if (!key) return
        const file = fileOf(dir, target)
        if (!ok) { rmSync(file, { force: true }); return }
        if (keyOf(root, target) === key) writePass(dir, file, { drive: `${target.dir}: ${target.command}`, key, at, ms })
      }
    },
  }
}

// The runtime is in the key because a drive runs on it and no file says which
// one is installed.
function keyOf(root, target) {
  const tree = treeKey(root)
  if (!tree) return null
  const dir  = join(root, target.dir)
  const envs = safeRead(dir).filter(f => /^\.env(\.|$)/.test(f)).sort()
  const hash = createHash('sha256').update(JSON.stringify([tree, process.version, process.versions.bun ?? null]))
  for (const f of envs) hash.update(JSON.stringify([f, readText(join(dir, f))]))
  return hash.digest('hex')
}

function fileOf(dir, target) {
  return join(dir, `${createHash('sha256').update(JSON.stringify([target.dir, target.command])).digest('hex').slice(0, 24)}.json`)
}

function readText(file) { try { return readFileSync(file, 'utf8') } catch { return null } }

function readPass(file) { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }

function writePass(dir, file, pass) {
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(`${file}.${process.pid}`, JSON.stringify(pass))
    renameSync(`${file}.${process.pid}`, file)
  } catch { /* unkept costs the next caller a run */ }
}
