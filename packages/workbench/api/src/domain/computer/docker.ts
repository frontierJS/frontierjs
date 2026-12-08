// api/src/domain/computer/docker.ts
// What Docker keeps on this computer: the images by repository, the build cache
// and the volumes. A local deploy tags a new image per build and never removes
// the one before it, and no step trims the build cache, so both grow until the
// disk is full. Disk's Docker group lists them; its verbs remove unused images,
// the build cache and unused unnamed volumes.
//
// Only Docker's list calls are read here (`image ls`, `volume ls`, `builder
// du`), each answering in well under a second. `docker system df` is never
// called: it sizes every volume and took 51 s with 229 of them, past the web
// client's 30 s (`FJS-D2489`). So a volume has no size here, and an image's
// size is its whole size: a layer two images share is counted in both.
//
// Every call shells out to `docker`, so the page asks on a press and never
// with the Disk tab. Arguments go as an array and never through a shell.
//
// The client names a repository and `clearDockerImages` re-derives what to
// remove from Docker's own list: a forged name can only miss. An image a
// container uses, running or stopped, is never removed, and `docker image rm`
// goes without `-f`, so Docker refuses one too. A volume is removed only by
// `docker volume prune` without `-a`, which takes the unused ones Docker made
// with no name (`FJS-D2487`). A named volume holds a project's database, so it
// is listed and no verb here reaches it.

import { spawn } from 'node:child_process'

export type Ran  = { ok: boolean, out: string, err: string }
export type Run  = (args: string[]) => Promise<Ran>
export type Deps = { run?: Run }

export type ImageGroup = {
  repo: string, app: boolean, images: number, inUse: number,
  /** The whole size of this repository's unused images; a layer shared with another image is counted in both. */
  bytes: number, newest: string | null,
}
export type VolumeRow = { name: string, inUse: boolean }
export type Docker = {
  available: boolean, reason: string | null,
  images:  { bytes: number, reclaimable: number, count: number, groups: ImageGroup[] },
  cache:   { bytes: number, reclaimable: number, records: number },
  volumes: {
    count: number,
    /** Unused volumes Docker made with no name: what Clear removes. A count, because sizing a volume is what made `docker system df` slow. */
    unnamed: { count: number },
    /** Every volume with a name; listed and never removed. */
    named: VolumeRow[],
  },
  ms: number,
}

const UNTAGGED = '<none>'
const TIMEOUT  = 120_000

function run(args: string[]): Promise<Ran> {
  return new Promise(done => {
    let out = '', err = ''
    let child
    try { child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT }) }
    catch (e) { return done({ ok: false, out, err: (e as Error).message }) }
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', e => done({ ok: false, out, err: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'docker is not installed' : e.message }))
    child.on('close', code => done({ ok: code === 0, out, err }))
  })
}

// ─── Reading Docker's figures ───────────────────────────────────────────────

const UNITS: Record<string, number> = {
  B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12,
  KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4,
}

/** `995MB`, `76.86kB`, `1.5GiB`, `25.78GB (82%)` as bytes; Docker prints units and no byte count. */
export function size(text: unknown): number {
  const m = /^\s*([\d.]+)\s*([kKMGT]i?B|B)/.exec(String(text ?? ''))
  return m ? Math.round(Number(m[1]) * UNITS[m[2]]) : 0
}

type ImageRow = { id: string, repo: string, tag: string, size: number, used: boolean, created: string | null }
type VolRow   = { name: string, inUse: boolean, anonymous: boolean }
type Cache    = { bytes: number, reclaimable: number, records: number }
type Read     = { rows: ImageRow[], vols: VolRow[], cache: Cache }

function created(text: unknown): string | null {
  // `2026-11-24 14:34:41 -0700 MST`: the zone name is the part Date cannot read.
  const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)/.exec(String(text ?? ''))
  if (!m) return null
  const d = new Date(`${m[1]}T${m[2]}${m[3]}:${m[4]}`)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

const lines = (text: string) => text.split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as Record<string, string>)

/** `docker builder du`: one table row per cache record, then `Reclaimable:` and `Total:` lines. */
function readCache(out: string): Cache {
  const field = (name: string) => size(new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(out)?.[1])
  const table = out.split('\n')
  const end   = table.findIndex(l => /^Reclaimable:/.test(l))
  const records = table.slice(1, end < 0 ? table.length : end).filter(l => l.trim()).length
  return { bytes: field('Total'), reclaimable: field('Reclaimable'), records }
}

async function read(exec: Run): Promise<Read | { reason: string }> {
  const [images, volumes, dangling, builder] = await Promise.all([
    exec(['image', 'ls', '--format', '{{json .}}']),
    exec(['volume', 'ls', '--format', '{{json .}}']),
    exec(['volume', 'ls', '--filter', 'dangling=true', '--format', '{{json .}}']),
    exec(['builder', 'du']),
  ])
  const failed = [images, volumes, dangling].find(r => !r.ok)
  if (failed) return { reason: (failed.err.trim().split('\n').pop() || 'docker did not answer').trim() }

  try {
    // `Containers` counts the containers using an image; anything but 0 is treated as in use, so an answer this reader cannot parse never offers a removal.
    const rows = lines(images.out).map(i => ({
      id: i.ID, repo: i.Repository || UNTAGGED, tag: i.Tag || UNTAGGED,
      size: size(i.Size), used: i.Containers !== '0', created: created(i.CreatedAt),
    }))
    // `dangling=true` is the set `docker volume prune` works on: no container, running or stopped, mounts it.
    const idle = new Set(lines(dangling.out).map(v => v.Name))
    // Docker labels a volume it made for a bare `VOLUME` line or `-v /path` as anonymous; a 64-hex name is the same thing on a daemon that does not label.
    const vols = lines(volumes.out).map(v => ({
      name: v.Name, inUse: !idle.has(v.Name),
      anonymous: /com\.docker\.volume\.anonymous/.test(v.Labels ?? '') || /^[0-9a-f]{64}$/.test(v.Name ?? ''),
    }))
    // A buildx that is not there reads as an empty cache, not as no Docker.
    return { rows, vols, cache: builder.ok ? readCache(builder.out) : { bytes: 0, reclaimable: 0, records: 0 } }
  } catch { return { reason: 'docker answered something that is not JSON' } }
}

/** What a set of rows holds, each image counted once however many tags it has. */
function totals(rows: ImageRow[]) {
  const ids = new Map<string, ImageRow>()
  for (const r of rows) if (!ids.has(r.id)) ids.set(r.id, r)
  const list = [...ids.values()]
  return { count: list.length, bytes: list.reduce((t, r) => t + r.size, 0), reclaimable: list.filter(r => !r.used).reduce((t, r) => t + r.size, 0) }
}

/** A repository's rows as one line: an image tagged twice counts once. */
function group(repo: string, rows: ImageRow[]): ImageGroup {
  const ids = new Map<string, ImageRow>()
  for (const r of rows) if (!ids.has(r.id)) ids.set(r.id, r)
  const list = [...ids.values()]
  return {
    repo, app: repo.startsWith('fjs-'), images: list.length, inUse: list.filter(r => r.used).length,
    bytes: list.filter(r => !r.used).reduce((t, r) => t + r.size, 0),
    newest: list.map(r => r.created).filter(Boolean).sort().pop() ?? null,
  }
}

const unnamed = (vols: VolRow[]) => ({ count: vols.filter(v => v.anonymous && !v.inUse).length })

/** Docker's images by repository, its build cache and its volumes; `available: false` with the reason where Docker does not answer. */
export async function docker(deps: Deps = {}): Promise<Docker> {
  const t0   = performance.now()
  const got  = await read(deps.run ?? run)
  const ms   = () => Math.round(performance.now() - t0)
  if ('reason' in got) {
    return { available: false, reason: got.reason, images: { bytes: 0, reclaimable: 0, count: 0, groups: [] }, cache: { bytes: 0, reclaimable: 0, records: 0 }, volumes: { count: 0, unnamed: { count: 0 }, named: [] }, ms: ms() }
  }

  const byRepo = new Map<string, ImageRow[]>()
  for (const r of got.rows) byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r])
  const groups = [...byRepo].map(([repo, rows]) => group(repo, rows)).sort((a, b) => b.bytes - a.bytes || a.repo.localeCompare(b.repo))

  return {
    available: true, reason: null,
    images:  { ...totals(got.rows), groups },
    cache:   got.cache,
    volumes: {
      count:   got.vols.length,
      unnamed: unnamed(got.vols),
      named:   got.vols.filter(v => !v.anonymous).map(({ name, inUse }) => ({ name, inUse })).sort((a, b) => a.name.localeCompare(b.name)),
    },
    ms: ms(),
  }
}

// ─── Clear ──────────────────────────────────────────────────────────────────

type Cleared = { freed: number } | { refused: string }

const lastLine = (text: string) => text.trim().split('\n').pop()?.trim() ?? ''

/**
 * Remove the unused images of one repository, or with `repo` null of every
 * repository. A tagged image goes by `repo:tag` so an id tagged elsewhere
 * keeps its other name; an untagged one goes by id.
 */
export async function clearDockerImages(repo: string | null, deps: Deps = {}): Promise<Cleared> {
  if (repo !== null && (typeof repo !== 'string' || !repo)) return { refused: 'name a repository' }
  const exec   = deps.run ?? run
  const before = await read(exec)
  if ('reason' in before) return { refused: before.reason }

  const mine = before.rows.filter(r => repo === null || r.repo === repo)
  if (repo !== null && !mine.length) return { refused: `no images in '${repo}'` }

  const used = new Set(before.rows.filter(r => r.used).map(r => r.id))
  const idle = mine.filter(r => !used.has(r.id))
  if (!idle.length) return { refused: repo === null ? 'every image is in use by a container' : `every image in '${repo}' is in use by a container` }

  const refs = [...new Set(idle.map(r => r.repo === UNTAGGED || r.tag === UNTAGGED ? r.id : `${r.repo}:${r.tag}`))]
  const out  = await exec(['image', 'rm', ...refs])

  const after = await read(exec)
  const diff  = 'reason' in after ? 0 : Math.max(0, totals(before.rows).bytes - totals(after.rows).bytes)
  const gone  = 'reason' in after ? new Set<string>() : new Set(after.rows.map(r => r.id))
  const seen  = new Set<string>()
  let unique  = 0
  for (const r of idle) {
    if (seen.has(r.id) || gone.has(r.id)) continue
    seen.add(r.id)
    unique += r.size
  }
  const freed = Math.max(diff, 'reason' in after ? 0 : unique)
  if (!out.ok && !seen.size) return { refused: lastLine(out.err) || 'docker removed nothing' }
  return { freed }
}

/** Remove the whole build cache; the next build of each image starts cold. */
export async function clearDockerCache(deps: Deps = {}): Promise<Cleared> {
  const exec   = deps.run ?? run
  const before = await read(exec)
  if ('reason' in before) return { refused: before.reason }

  const out = await exec(['builder', 'prune', '--all', '--force'])
  if (!out.ok) return { refused: lastLine(out.err) || 'docker cleared nothing' }

  const after = await read(exec)
  if ('reason' in after) return { freed: size(/Total reclaimed space:\s*(.+)/i.exec(out.out)?.[1]) }
  return { freed: Math.max(0, before.cache.bytes - after.cache.bytes) }
}

/** Remove every unused volume Docker made with no name; a named volume is never reached. */
export async function clearDockerVolumes(deps: Deps = {}): Promise<Cleared> {
  const exec   = deps.run ?? run
  const before = await read(exec)
  if ('reason' in before) return { refused: before.reason }
  if (!unnamed(before.vols).count) return { refused: 'no unused unnamed volumes' }

  // No `-a`: that flag adds the named volumes.
  const out = await exec(['volume', 'prune', '-f'])
  if (!out.ok) return { refused: lastLine(out.err) || 'docker removed nothing' }

  // A volume has no size here; Docker's own tally of what it removed is the figure.
  return { freed: size(/Total reclaimed space:\s*(.+)/i.exec(out.out)?.[1]) }
}
