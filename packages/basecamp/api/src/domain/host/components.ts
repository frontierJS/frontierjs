// src/domain/host/components.ts — the stack's own components, and where each
// one's advisories are published (IDEAS/server-posture.md Phase 7).
//
// One row per component: which `versions` reading carries it, and the source
// that knows its advisories by some name. The name is the part that rots — a Go
// module moves (`docker/docker` froze at 28.x, `FJS-D1546`), a package turns out
// to be an installer (`FJS-D1548`) — and a stale name answers "no advisories"
// rather than failing. So every row is proved against a known-old version by
// `api/test/verify-advisories.mjs`, and a row that goes silent fails there.
//
// Pure: what a machine reported, the request a lookup sends and what an answer
// means. Sending it is `core/dependencies.ts`'s (`checkComponents`), and grading
// it is `posture.ts`'s (`patch.component-advisories`).

import type { Advisory } from '../../core/dependencies.ts'

// ─── The table ────────────────────────────────────────────────────────────

/** A key of the Outpost's `versions` reading. */
export type ComponentId = 'bun' | 'docker' | 'runc' | 'containerd' | 'caddy' | 'litestream' | 'sqlite'

export type Source =
  // OSV, asked about one module at one version. The module can depend on the
  // version: containerd 2 is a different Go module from containerd 1.
  | { kind: 'osv'; ecosystem: 'Go'; module: (version: string) => string }
  // A GitHub repository's own security advisories, graded here from each
  // advisory's rows. `rows` names the packages that mean the runtime: an
  // advisory with a row for the FIRST name is graded on those rows alone,
  // because the others are Go modules whose versions are not the runtime's.
  // `skip` names packages that are not the runtime at all. An advisory whose
  // rows are in neither is unread, so a relabeled runtime row grades `unknown`
  // instead of every new advisory being skipped.
  | { kind: 'github'; repo: string; rows: string[]; skip: string[] }

export interface Component {
  id:     ComponentId
  label:  string
  /** Null: shown on the Posture tab, never graded. */
  source: Source | null
  /** Proof for the drive: this version has this advisory. Null with `source`. */
  known:  { version: string; advisory: string } | null
  /** How a person moves the copy on the machine. */
  upgrade: string
  /** A machine may run without it, so a null reading is not a failure to read. */
  optional?: true
}

const APT = (pkg: string) => `on the machine, run apt-get update && apt-get install --only-upgrade ${pkg}`

export const COMPONENTS: Component[] = [
  { id: 'bun', label: 'Bun',
    // The npm `bun` package OSV tracks is the installer (`FJS-D1548`).
    source: { kind: 'github', repo: 'oven-sh/bun', rows: ['bun'], skip: [] },
    known:  { version: '1.4.0', advisory: 'GHSA-663w-cv8g-jj2p' },
    upgrade: 'for the machine\'s own Bun press Re-enroll this machine, which installs the version this Basecamp holds; for one in a container, move the image\'s Bun and redeploy the App' },
  { id: 'docker', label: 'Docker Engine',
    // The `github.com/docker/docker` module froze at 28.x, so on OSV every
    // advisory fixed only in `moby/moby/v2` reads as never fixed (`FJS-D1546`).
    // The names after the first label the engine on advisories filed before
    // moby wrote an Engine row, the blank one included; their order is free.
    source: { kind: 'github', repo: 'moby/moby',
              rows: ['Docker Engine', 'Moby (aka Docker CE, Docker Engine)', 'docker-ce', 'docker', '', 'github.com/docker/docker'],
              skip: ['docs.docker.com'] },
    known:  { version: '29.8.0', advisory: 'GHSA-7cfq-22r6-qp73' },
    upgrade: `${APT('docker-ce docker-ce-cli')} at a quiet hour, because every container restarts` },
  { id: 'runc', label: 'runc',
    source: { kind: 'osv', ecosystem: 'Go', module: () => 'github.com/opencontainers/runc' },
    known:  { version: '1.1.0', advisory: 'GHSA-9493-h29p-rfm2' },
    upgrade: `${APT('containerd.io')} (runc ships in it) at a quiet hour` },
  { id: 'containerd', label: 'containerd',
    source: { kind: 'osv', ecosystem: 'Go',
              module: v => major(v) >= 2 ? 'github.com/containerd/containerd/v2' : 'github.com/containerd/containerd' },
    known:  { version: '1.6.0', advisory: 'GHSA-259w-8hf6-59c2' },
    upgrade: `${APT('containerd.io')} at a quiet hour` },
  { id: 'caddy', label: 'Caddy',
    source: { kind: 'osv', ecosystem: 'Go', module: () => 'github.com/caddyserver/caddy/v2' },
    known:  { version: '2.6.0', advisory: 'GHSA-4xrr-hq4w-6vf4' },
    upgrade: APT('caddy') },
  { id: 'litestream', label: 'Litestream',
    // OSV holds no advisory against any version, so no row proves it. The
    // drive asks it at all and fails on an error rather than on a count.
    source: { kind: 'osv', ecosystem: 'Go', module: () => 'github.com/benbjohnson/litestream' },
    known:  null, optional: true,
    upgrade: 'press Re-enroll this machine, which installs the version this Basecamp holds' },
  { id: 'sqlite', label: 'SQLite (in Bun)',
    // Statically linked into Bun, so the remedy is a Bun upgrade (`FJS-D1545`).
    source: null, known: null, upgrade: 'upgrade the Bun that holds it' },
]

export const componentById = (id: string) => COMPONENTS.find(c => c.id === id)

// ─── Versions ─────────────────────────────────────────────────────────────

/**
 * The version in a component's own output: `v2.8.4 h1:…` from `caddy version`,
 * `v0.3.13` from litestream, `1.7.27` from docker. Null when there is none, and
 * a lookup of null is `unknown`.
 */
export function versionOf(raw: string | null | undefined): string | null {
  const m = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec((raw ?? '').trim())
  return m ? m[1] : null
}

// ─── What a machine reported ──────────────────────────────────────────────

/** The Outpost's `versions` reading. An Outpost released before a key existed
 *  leaves it out; one whose command failed, or whose machine has no such
 *  program, sends null. */
export type VersionsReading = { [K in ComponentId]?: string | null } & {
  /** The Bun inside each running container that has one. */
  bun_containers?: { name: string; bun: string | null; sqlite: string | null }[] | null
}

/** One component at one version, and every place on the machine that runs it. */
export interface Installed { component: Component; version: string; where: string[] }

export const MACHINE = 'this machine'

/**
 * What there is to look up, and the graded components with no version.
 *
 * `unread` is a null: the machine was asked and could not say, so a vulnerable
 * one may be there. `missing` is a key that never came, from an Outpost
 * released before it, or an optional program the machine does not have; the
 * control names those and grades the rest.
 */
export function installedOf(versions: VersionsReading | null | undefined): { installed: Installed[]; unread: string[]; missing: string[] } {
  const found = new Map<string, Installed>()
  const unread: string[] = []
  const missing: string[] = []
  const add = (component: Component, version: string, where: string) => {
    const key = `${component.id}@${version}`
    const at  = found.get(key) ?? { component, version, where: [] }
    at.where.push(where)
    found.set(key, at)
  }
  const said = (v: unknown): v is string => typeof v === 'string' && v !== ''

  for (const c of COMPONENTS) {
    const v = versions?.[c.id]
    if (said(v)) add(c, v, MACHINE)
    else if (c.source) (v === undefined || c.optional ? missing : unread).push(c.label)
  }
  const inside = versions?.bun_containers
  if (!Array.isArray(inside)) (inside === undefined ? missing : unread).push('Bun in containers')
  for (const c of Array.isArray(inside) ? inside : []) {
    if (said(c.bun)) add(componentById('bun')!, c.bun, c.name)
    else unread.push(`Bun in ${c.name}`)
    if (said(c.sqlite)) add(componentById('sqlite')!, c.sqlite, c.name)
  }
  return { installed: [...found.values()], unread, missing }
}

const major = (v: string) => Number(/^(\d+)/.exec(v)?.[1] ?? 0)

// ─── Requests ─────────────────────────────────────────────────────────────

export type Lookup =
  | { source: 'osv'; ecosystem: string; name: string; version: string }
  | { source: 'github'; repo: string }

/** What to ask about `component` at `version`; null when it is not graded. */
export function lookupFor(component: Component, version: string): Lookup | null {
  const s = component.source
  if (!s) return null
  if (s.kind === 'osv') return { source: 'osv', ecosystem: s.ecosystem, name: s.module(version), version }
  // Every advisory the repository has published, which is a handful: one
  // answer serves every version, so the caller asks once per repository.
  return { source: 'github', repo: s.repo }
}

// ─── Answers ──────────────────────────────────────────────────────────────

export interface Finding extends Advisory {
  /** The lowest release above the running version that fixes it, on its own line
   *  where there is one. Null when the source names none. */
  fixedIn: string | null
}

export interface Matched {
  advisories: Finding[]
  /** Advisories with a runtime row this file could not read. Any one makes the answer `unknown`. */
  unread:  string[]
}

/** What `answer` says about `component` at `version`, by its source's own reading. */
export function matchAnswer(component: Component, answer: any[], version: string): Matched {
  const s = component.source
  if (!s) return { advisories: [], unread: [] }
  return s.kind === 'osv' ? matchOsv(answer, s.module(version), version) : matchGithub(s, answer, version)
}

// OSV carries GitHub's severity words in capitals and calls the middle one MODERATE.
const severityOf = (raw: unknown) => {
  const s = typeof raw === 'string' ? raw.toLowerCase() : null
  return s === 'moderate' ? 'medium' : s
}

/**
 * The advisories in OSV's records for `name`. Go's own database files the same
 * flaw again as `GO-…` with no severity, so a record that aliases one already
 * taken is that one, and GitHub's is taken first.
 */
export function matchOsv(vulns: any[], name: string, version: string): Matched {
  const advisories: Finding[] = []
  const github = (v: any) => String(v.id).startsWith('GHSA-') ? 0 : 1
  for (const v of [...vulns].sort((a, b) => github(a) - github(b))) {
    if (v.withdrawn) continue
    const names = [String(v.id), ...(v.aliases ?? [])]
    if (advisories.some(a => [a.id, ...a.aliases].some(n => names.includes(n)))) continue
    const fixed = (v.affected ?? []).filter((a: any) => a?.package?.name === name)
      .flatMap((a: any) => a.ranges ?? []).flatMap((r: any) => r.events ?? [])
      .map((e: any) => versionOf(e.fixed)).filter((f: string | null): f is string => f !== null)
    advisories.push({ id: String(v.id), summary: v.summary ?? null, aliases: v.aliases ?? [],
      severity: severityOf(v.database_specific?.severity), fixedIn: fixedIn(version, fixed) })
  }
  return { advisories, unread: [] }
}

/**
 * The repository advisories that affect `version`.
 *
 * A row's range is hand-written and comma means either AND (`>= 1.3.14, < 1.4.4`)
 * or OR (`<= 25.0.18, 26.0.0 - 29.8.1`), so a lower bound followed by an upper
 * one is a pair and every other part an alternative. The range alone overstates:
 * moby's `>= 1.12` is fixed at `23.0.3` and `20.10.24`, so a version at or above a
 * patched release on its own line, or above every patched release, is fixed.
 */
export function matchGithub(source: Extract<Source, { kind: 'github' }>, advisories: any[], version: string): Matched {
  const out: Matched = { advisories: [], unread: [] }
  for (const a of advisories ?? []) {
    if (a?.state !== 'published' || a?.withdrawn_at) continue
    const all  = (a.vulnerabilities ?? []) as { package?: { name?: string | null }; vulnerable_version_range?: string; patched_versions?: string | null }[]
    const name = (r: typeof all[number]) => r.package?.name ?? ''
    const best = all.filter(r => name(r) === source.rows[0])
    const rows = best.length ? best : all.filter(r => source.rows.includes(name(r)))
    if (!rows.length) {
      if (!all.every(r => source.skip.includes(name(r)))) out.unread.push(a.ghsa_id)
      continue
    }

    const ranges  = rows.map(r => rangeOf(r.vulnerable_version_range, version))
    const patched = rows.flatMap(r => patchedOf(r.patched_versions))
    if (ranges.some(r => r === null)) { out.unread.push(a.ghsa_id); continue }
    let inRange: boolean
    try { inRange = ranges.some(r => Bun.semver.satisfies(version, r!)) }
    catch { out.unread.push(a.ghsa_id); continue }
    if (inRange && !fixedBy(version, patched)) out.advisories.push({
      id: a.ghsa_id, summary: a.summary ?? null, severity: severityOf(a.severity),
      aliases: a.cve_id ? [a.cve_id] : [], fixedIn: fixedIn(version, patched),
    })
  }
  return out
}

/**
 * A row's range as one `||` expression for `version`, or null when it names no
 * version. A list of upper bounds is one per release line (`<= 24.0.9, <= 25.0.5,
 * <= 26.0.2`), and read as a union 25.0.19 falls under `<= 26.0.2`, so the bound
 * on the version's own line is the only one that applies when there is one.
 */
export function rangeOf(raw: string | null | undefined, version?: string): string | null {
  const parts = (raw ?? '').split(',').map(p => p.trim().replace(/(^|[\s<>=])v(\d)/g, '$1$2')).filter(Boolean)
  if (!parts.length || parts.some(p => !/\d/.test(p))) return null
  if (version && parts.length > 1 && parts.every(p => /^<=?\s*\d/.test(p))) {
    const own = parts.find(p => line(p.replace(/^<=?\s*/, '')) === line(version))
    if (own) return own
  }
  const alts: string[] = []
  for (let i = 0; i < parts.length; i++) {
    if (/^>/.test(parts[i]) && /^</.test(parts[i + 1] ?? '')) { alts.push(`${parts[i]} ${parts[i + 1]}`); i++ }
    else alts.push(parts[i])
  }
  return alts.join(' || ')
}

function patchedOf(raw: string | null | undefined): string[] {
  return (raw ?? '').split(',').map(p => versionOf(p.replace(/^\s*>=?\s*/, ''))).filter((v): v is string => v !== null)
}

const line = (v: string) => /^(\d+\.\d+)/.exec(v)?.[1]

function fixedIn(version: string, patched: string[]): string | null {
  const above = patched.filter(p => { try { return Bun.semver.order(p, version) > 0 } catch { return false } }).sort(Bun.semver.order)
  return above.find(p => line(p) === line(version)) ?? above[0] ?? null
}

function fixedBy(version: string, patched: string[]): boolean {
  if (!patched.length) return false
  const at = (p: string) => { try { return Bun.semver.order(version, p) >= 0 } catch { return false } }
  if (patched.some(p => line(p) === line(version) && at(p))) return true
  return patched.every(at)
}
