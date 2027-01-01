#!/usr/bin/env bun
// Splits a package for /bug-hunt: a worktree at HEAD, the shards each reader
// takes, and the args hunt.workflow.js runs on. Prints the args as JSON.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const DEFAULT_AGENTS = 20
const LINES_PER_READER = 2000
const READER_SHARE = 0.7
const PASSES = 2

// A fli command is a markdown file whose body runs.
const SOURCE = /\.(ts|js|mjs|cjs|mesa|lite)$|(^|\/)commands\/.+\.md$/
const NOT_SOURCE = /(^|\/)(tests?|bench|docs|examples?|dist|fixtures)\/|\.(test|spec|snapshot|config)\.|\.d\.ts$/

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { path: { type: 'string', multiple: true, default: [] }, agents: { type: 'string' } },
})

const root = git(process.cwd(), 'rev-parse', '--show-toplevel').trim()
const pkg = positionals[0]?.replace(/^packages\//, '').replace(/\/$/, '')
const cap = Number(values.agents ?? DEFAULT_AGENTS)

if (!pkg || !existsSync(join(root, 'packages', pkg, 'package.json'))) fail(`no package at packages/${pkg ?? '<package>'}`)
if (!Number.isInteger(cap) || cap < 3) fail('--agents takes a whole number of 3 or more: two readers and a prover')

const files = sourceFiles()
const spans = values.path.length ? values.path.flatMap(spansOf) : files.map(whole)
const lines = total(spans)
if (!lines) fail('no source lines to read')

const maxShards = Math.floor((cap * READER_SHARE) / PASSES)
const shards = Math.ceil(lines / LINES_PER_READER)
if (shards > maxShards) {
  console.error(`${lines} lines, and ${cap} agents cover ${maxShards * LINES_PER_READER}. Narrow it with --path, or raise --agents.\n`)
  for (const [path, count] of sizes()) console.error(`${String(count).padStart(7)}  ${path}`)
  process.exit(1)
}

const worktree = join(root, '.claude/worktrees', `hunt-${pkg.replaceAll('/', '-')}`)
if (existsSync(worktree)) fail(`${worktree} exists: another hunt is running, or an old one was not removed`)

const run = freshRun()
git(root, 'worktree', 'add', '--detach', worktree, 'HEAD')
execFileSync('bun', ['install', '--frozen-lockfile'], { cwd: worktree, stdio: ['ignore', 'ignore', 'inherit'] })

const planPath = join(run, 'plan.json')
const commit = git(root, 'rev-parse', 'HEAD').trim()
const passes = [split(spans, shards, 0), split(spans, shards, Math.floor(lines / shards / 2))]
writeFileSync(planPath, JSON.stringify({ pkg, commit, lines, passes }, null, 2))

const dirty = git(root, 'status', '--porcelain', '--', `packages/${pkg}`).trim()
if (dirty) console.error(`Not hunted: ${dirty.split('\n').length} uncommitted changes in packages/${pkg}. The hunt reads HEAD.`)
console.error(`${lines} lines, ${shards * PASSES} readers, up to ${cap - shards * PASSES} provers. Run directory: ${run}`)
console.log(JSON.stringify({ pkg, commit, worktree, planPath, shards, cap }))

// ─── reading the package ────────────────────────────────────

// Read from HEAD rather than from disk, since HEAD is what the worktree holds.
function sourceFiles() {
  const names = git(root, 'ls-tree', '-r', '--name-only', 'HEAD', `packages/${pkg}/`).split('\n').filter(Boolean)
  const found = []
  for (const name of names) {
    const file = name.slice(`packages/${pkg}/`.length)
    if (!SOURCE.test(file) || NOT_SOURCE.test(file)) continue
    found.push({ file, lines: git(root, 'show', `HEAD:${name}`).split('\n').length })
  }
  return found
}

function spansOf(path) {
  const [, name, from, to] = path.match(/^(.*?)(?::(\d+)-(\d+))?$/)
  const clean = name.replace(`packages/${pkg}/`, '').replace(/^\.\//, '').replace(/\/$/, '')
  const matched = files.filter(({ file }) => file === clean || file.startsWith(`${clean}/`))
  if (!matched.length) fail(`--path ${path} matches no source file in packages/${pkg}`)
  if (!from) return matched.map(whole)

  const end = Math.min(Number(to), matched[0].lines)
  if (matched[0].file !== clean || Number(from) < 1 || Number(from) > end) fail(`--path ${path} is not a line range of one file`)
  return [{ file: clean, from: Number(from), to: end }]
}

function sizes() {
  const counts = new Map()
  for (const { file, lines } of files) {
    const parts = file.split('/')
    const key = parts.length > 2 ? `${parts.slice(0, 2).join('/')}/` : file
    counts.set(key, (counts.get(key) ?? 0) + lines)
  }
  return [...counts].sort((a, b) => b[1] - a[1])
}

// ─── splitting it ───────────────────────────────────────────

// The source as one stream of lines, cut into equal shards. The second pass
// starts half a shard in and wraps, so a function cut by one pass is whole in
// the other.
function split(spans, count, offset) {
  const size = Math.ceil(total(spans) / count)
  const [head, tail] = cut(spans, offset)
  const shards = []
  let rest = [...tail, ...head]
  while (rest.length) {
    const [shard, after] = cut(rest, size)
    shards.push(shard)
    rest = after
  }
  return shards
}

function cut(spans, at) {
  const before = []
  const after = []
  let room = at
  for (const span of spans) {
    const length = span.to - span.from + 1
    if (length <= room) before.push(span)
    else if (room <= 0) after.push(span)
    else {
      before.push({ ...span, to: span.from + room - 1 })
      after.push({ ...span, from: span.from + room })
    }
    room = Math.max(0, room - length)
  }
  return [before, after]
}

function total(spans) {
  let sum = 0
  for (const { from, to } of spans) sum += to - from + 1
  return sum
}

function whole({ file, lines }) {
  return { file, from: 1, to: lines }
}

// ─── the run ────────────────────────────────────────────────

function freshRun() {
  const base = join(root, '.cache/bug-hunt', `${pkg.replaceAll('/', '-')}-${new Date().toLocaleDateString('sv')}`)
  let dir = base
  for (let n = 2; existsSync(dir); n++) dir = `${base}-${n}`
  mkdirSync(join(dir, 'tests'), { recursive: true })
  return dir
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
}

function fail(message) {
  console.error(message)
  process.exit(1)
}
