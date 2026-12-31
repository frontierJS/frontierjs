// server/previews.ts — a draft's review link: its head built as a preview and
// uploaded as a version of the site's Worker, aliased by the draft's name
// (`FJS-D1221`, `FJS-D1222`).
//
// A preview's state is a file beside the clones, `<dir>/<site>.previews.json`:
// what was last built, its link, and why the last attempt failed. Losing it
// loses only the link, which the next save makes again.
//
// A recorded preview's origin is one the editor may write from (`FJS-D1357`):
// the app's CORS asks `isPreviewOrigin` on every request, so the set is read
// once per folder and kept by `markPreview`, its one writer.

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { draftBranch } from './checkout.ts'
import { buildCommit, logTail, observe, type Engine } from './engine.ts'

export interface PreviewStatus {
  /** `queued` and `building` name the commit on its way; `ready` and `failed` the last one tried. */
  state: 'queued' | 'building' | 'ready' | 'failed'
  commit: string
  at: string
  /** The aliased link, from the last build that uploaded, kept while the next one builds. */
  url: string | null
  /** The commit `url` shows. */
  built: string | null
  error: string | null
}

// A draft saved faster than it builds is not a loop: past this the next save's own dispatch takes over.
const ROUNDS = 3

const SUFFIX = '.previews.json'

/** A JSON file of statuses by draft; a missing or unreadable one is none. */
export function readStatuses<T>(file: string): Record<string, T> {
  if (!existsSync(file)) return {}
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} }
}

/** Written whole and renamed, so a reader never sees half. */
export function writeStatuses(dir: string, file: string, all: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2))
  renameSync(`${file}.tmp`, file)
}

/** Each draft's last preview, by the draft's name. */
export const previewStatuses = (dir: string, site: string): Record<string, PreviewStatus> => readStatuses(join(dir, site + SUFFIX))

export const originOf = (url: string | null): string | null => {
  try { return url ? new URL(url).origin : null } catch { return null }
}

const known = new Map<string, Set<string>>()

function originsUnder(dir: string): Set<string> {
  let set = known.get(dir)
  if (set) return set
  set = new Set()
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (!f.endsWith(SUFFIX)) continue
    for (const p of Object.values(previewStatuses(dir, f.slice(0, -SUFFIX.length)))) {
      const o = originOf(p.url)
      if (o) set.add(o)
    }
  }
  known.set(dir, set)
  return set
}

/** Whether some site's preview was recorded at this origin: the editor's CORS. */
export const isPreviewOrigin = (dir: string, origin: string): boolean => originsUnder(dir).has(origin)

/** Whether this site's own preview was recorded at this origin: where a handoff may return. */
export const isSitePreviewOrigin = (dir: string, site: string, origin: string): boolean =>
  Object.values(previewStatuses(dir, site)).some((p) => originOf(p.url) === origin)

/** One draft's status changed, the rest kept. */
export function markPreview(dir: string, site: string, draft: string, patch: Partial<PreviewStatus> & { state: PreviewStatus['state'] }): PreviewStatus {
  const all  = previewStatuses(dir, site)
  const prev = all[draft]
  const next: PreviewStatus = {
    commit: prev?.commit ?? '',
    url:    prev?.url ?? null,
    built:  prev?.built ?? null,
    ...patch,
    at:    new Date().toISOString(),
    error: patch.error ?? null,
  }
  writeStatuses(dir, join(dir, site + SUFFIX), { ...all, [draft]: next })
  const origin = originOf(next.url)
  if (origin) originsUnder(dir).add(origin)
  return next
}

/** A preview build whose process died: caravan marks its job dead and runs no more of it. */
export interface CutOff { draft: string, at: number }

/**
 * Each draft's last preview, with one whose build was cut off read as failed.
 * Settled as it is read, since the run that would have written its end is gone.
 * `cutOff` is asked only while a build is on its way.
 */
export function settledPreviews(dir: string, site: string, cutOff: () => CutOff[]): Record<string, PreviewStatus> {
  const all = previewStatuses(dir, site)
  const onItsWay = Object.values(all).some((p) => p.state === 'queued' || p.state === 'building')
  if (!onItsWay) return all
  for (const { draft, at } of cutOff()) {
    const p = all[draft]
    if (p?.state !== 'queued' && p?.state !== 'building') continue
    // A save since then queued a build of its own, and that one is not dead.
    if (Date.parse(p.at) > at) continue
    all[draft] = markPreview(dir, site, draft, { state: 'failed', error: 'interrupted — the app stopped before this build finished. Build it again' })
  }
  return all
}

/** The app's page a preview's Edit button goes back to (`FJS-D1357`): the site, and its draft. */
export const editorUrl = (publicUrl: string, site: string, draft: string): string =>
  `${publicUrl.replace(/\/+$/, '')}/sites/${site}/?draft=${encodeURIComponent(draft)}`

/**
 * Build the draft's head as a preview, and again while a save moves it, after
 * a failure too, since the save may be the fix. Every failure is written to the
 * status in the words that refused it; none throws, because a retry of the
 * same commit would only repeat it.
 */
export async function buildDraftPreview(engine: Engine, siteId: string, draft: string, by: string): Promise<PreviewStatus | null> {
  const named = draftBranch(draft)
  if ('refused' in named) return null
  const { branch, slug } = named
  let tried: string | null = null
  let status: PreviewStatus | null = null
  for (let round = 0; round < ROUNDS; round++) {
    // Read again each round: a token connected during a failed build is the fix.
    const site = await engine.sites.system(siteId)
    if (!site) return status
    const head = (await engine.core.listDrafts(site).catch(() => [])).find((d) => d.branch === branch)?.head
    if (!head || head === tried) return status
    tried = head
    markPreview(engine.dir, site.id, slug, { state: 'building', commit: head })
    const startedAt = new Date().toISOString()
    const result = await buildCommit(engine, site, {
      commit: head, branch, preview: { alias: slug, editor: editorUrl(engine.publicUrl, site.id, slug) },
    })
    await observe(engine, 'previewed', { site: { id: site.id, name: site.name }, draft: slug, branch, commit: head, by, startedAt, result })
    status = result.outcome === 'succeeded' && result.url
      ? markPreview(engine.dir, site.id, slug, { state: 'ready', commit: head, built: head, url: result.url })
      : markPreview(engine.dir, site.id, slug, {
          state: 'failed', commit: head,
          error: result.outcome === 'succeeded' ? 'the builder answered no preview link' : logTail(result.log, 12),
        })
  }
  return status
}
