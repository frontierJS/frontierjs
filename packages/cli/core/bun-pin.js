// bun-pin.js — the one Bun version this repo runs, and every copy of it.
//
// `.bun-version` at the root is the only place it is chosen. A workflow reads
// that file; a Dockerfile and Basecamp's install script are shipped without the
// repo root, so each carries a copy, and one left behind runs half a fleet on
// another Bun (`FJS-3443`). `fli ws:bun` writes the copies and CI's hygiene
// phase fails one that differs.
//
// Copies are FOUND by how they are spelled and never listed: a list misses the
// next Dockerfile. Markdown is left out, since prose there names the Bun
// something was measured on.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PIN_FILE = '.bun-version'

const EXACT = /^\d+\.\d+\.\d+$/
const V     = String.raw`\d+\.\d+\.\d+`

// Each match is (before)(version)(after). An image's `after` is its variant and digest.
const IMAGE  = new RegExp(String.raw`(oven/bun:)(${V})((?:-[a-z]+)?(?:@sha256:[0-9a-f]{64})?)`, 'g')
const COPIES = [
  IMAGE,
  new RegExp(String.raw`(\bbun-version:\s*['"]?)(${V})()`, 'g'),
  new RegExp(String.raw`(\bBUN_VERSION\s*=\s*['"]?)(${V})()`, 'g'),
  new RegExp(String.raw`(\bbun-v)(${V})()`, 'g'),
]

export const isExact = version => EXACT.test(version)

/** The version `.bun-version` names. Throws where it is missing or not exact. */
export function readPin(root) {
  const file    = join(root, PIN_FILE)
  const version = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  if (!isExact(version)) throw new Error(`${PIN_FILE} must hold one exact version, such as 1.2.3 — it holds "${version}"`)
  return version
}

/** Every copy in one file's text: `[{ line, version }]`. */
export function copiesIn(text) {
  return COPIES.flatMap(re => [...text.matchAll(re)].map(m => ({
    line:    text.slice(0, m.index).split('\n').length,
    version: m[2],
  }))).sort((a, b) => a.line - b.line)
}

/** Every copy in the repo: `[{ path, line, version }]`. */
export function findCopies(root) {
  const listed = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
  const paths = [...new Set(listed.split('\n'))].filter(p => p && !p.endsWith('.md') && !p.endsWith('bun.lock'))
  return paths.flatMap(path => {
    let text
    // A tracked file deleted in the working tree, or a symlink to a directory.
    try { text = readFileSync(join(root, path), 'utf8') } catch { return [] }
    return copiesIn(text).map(copy => ({ path, ...copy }))
  })
}

/** The image tags in this text that carry a digest, at `version`. */
export const digestTags = (text, version) => [...new Set(
  [...text.matchAll(IMAGE)].filter(m => m[3].includes('@')).map(m => version + m[3].split('@')[0]))]

/**
 * The text with every copy at `version`. A digest wins over its tag in Docker,
 * so moving the tag alone would go on building the old Bun: `digests` maps each
 * of `digestTags` to its own, and one it lacks is refused.
 */
export function writeCopies(text, version, digests = {}) {
  return COPIES.reduce((out, re) => out.replace(re, (_, before, _was, after) => {
    const [variant, digest] = after.split('@')
    if (!digest) return before + version + after
    const now = digests[version + variant]
    if (!now) throw new Error(`no digest for oven/bun:${version}${variant}`)
    return `${before}${version}${variant}@${now}`
  }), text)
}

/** The digest Docker Hub serves for one `oven/bun` tag. Throws where it has none. */
export async function imageDigest(tag) {
  const res    = await fetch(`https://hub.docker.com/v2/repositories/oven/bun/tags/${tag}`, { signal: AbortSignal.timeout(20_000) })
  const digest = res.ok ? (await res.json()).digest : null
  if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) throw new Error(`Docker Hub has no oven/bun:${tag} (${res.status})`)
  return digest
}
