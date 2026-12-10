// src/domain/studio/studio-sessions.ts — the Studio sessions this hub holds,
// and the one place that asks a machine to open, relay to or close one
// (`IDEAS/basecamp-studio.md` Phase 3, Invariant 4). `apps.openStudio` and
// `apps.closeStudio` are the person's doors; `plugins/studio-relay.ts` is the
// document's.
//
// ─── The id is the whole credential ───────────────────────────────────────
//
// The Studio document runs sandboxed at an opaque origin (`FJS-D1821`), so it
// sends no cookie and holds no bearer: the 256-bit id in its path is all that
// admits it, as the signature is all that admits a `backup-archive.ts` link.
// `openStudio` answers it once; nothing logs it, and the audit line the call
// writes re-reads the App row rather than keeping this answer.
//
// Held in this process's memory (`FJS-D1822`): a restart voids every session,
// which costs a click to reopen. Outpost ends its half on its own idle limit
// and cap, so a hub that dies here leaves no Studio running.

import { randomBytes }                 from 'node:crypto'
import { BadRequest, BadGateway }      from '@frontierjs/junction'
import { replicaOf, replicaDatabases } from '../../jobs/replicate-sync.job.ts'
import type { App }                    from '@frontierjs/junction'
import type { Executor, StreamEvent }  from '../../providers/executor.ts'
import type { App as AppRow }          from '#db/schema.d.ts'

/** Opening stages the replica before Studio starts, and Outpost bounds a
 *  restore at an hour; a slow open reads as slow rather than as failed. */
export const STUDIO_OPEN_TIMEOUT_MS = 62 * 60_000

/** Ended ids remembered so a stale link says why; a restart forgets them all. */
const ENDED_KEPT = 64

const SESSION = /^[0-9a-f]{64}$/

export interface StudioSession {
  appId:     string
  serverId:  string
  studioId:  string
  expiresAt: string
  executor:  Executor
}

export interface StudioRequest {
  method: string
  path:   string
  query:  string | null
  body:   string | null
}

const held  = new Map<string, StudioSession>()
const ended = new Map<string, string>()

function end(id: string, why: string): void {
  held.delete(id)
  ended.set(id, why)
  if (ended.size > ENDED_KEPT) ended.delete(ended.keys().next().value!)
}

type Target = Pick<AppRow, 'id' | 'slug' | 'name' | 'workspaceId' | 'replicaDestinationId'>

/**
 * Open Studio over the App's replica on the executor's machine, run by the
 * newest successful release's image, and hold the session. Refuses before
 * asking the machine when there is no replica or no image.
 */
export async function openStudio(app: App, opts: { target: Target; executor: Executor }): Promise<{
  url: string; expiresAt: string; databases: string[]; serverId: string
}> {
  const { target, executor } = opts
  const sys = app.db!.asSystem() as any

  const replica = await replicaOf(app, { ...target, replicaDestinationId: target.replicaDestinationId ?? null })
    .catch((err: Error) => { throw new BadRequest(err.message) })
  if (!replica) throw new BadRequest(`App '${target.name}' names no replica destination — set a replica destination to open Studio`)
  const release = await sys.deployment.findFirst({
    where: { appId: target.id, status: 'success' }, orderBy: { finishedAt: 'desc' },
  })
  if (!release?.toImage) throw new BadRequest(`App '${target.name}' has no successful release, so there is no image to run Studio from`)
  const databases = await replicaDatabases(app, replica.dest, replica.entry.path)
    .catch((err: Error) => { throw new BadRequest(`The replica could not be listed: ${err.message}`) })
  if (!databases.length) throw new BadRequest(`The replica at ${replica.dest.bucket}/${replica.entry.path} holds no database yet`)

  const { app_id, ...entry } = replica.entry
  const reply = await executor.call('/studio/open', {
    app_id, replica: entry, databases,
    image: release.toImage, ...(release.builtImage ? { digest: release.builtImage } : {}),
  }, { timeoutMs: STUDIO_OPEN_TIMEOUT_MS })
  if (reply.error) throw new BadGateway(`Studio did not open: ${reply.error.message}`)
  if (executor.kind === 'stub') throw new BadGateway('stub executor — no Studio was opened')
  const { studio_id, expires_at, databases: opened } = (reply.data ?? {}) as Record<string, unknown>
  if (typeof studio_id !== 'string' || !studio_id || typeof expires_at !== 'string')
    throw new BadGateway('the outpost answered no Studio session')

  // Outpost keeps one Studio per App per machine and retires the last on a
  // reopen, so the link to it is dead from here on.
  for (const [id, s] of held)
    if (s.appId === target.id && s.serverId === executor.serverId) end(id, 'Studio was opened again for this App')

  const id = randomBytes(32).toString('hex')
  held.set(id, { appId: target.id, serverId: executor.serverId, studioId: studio_id, expiresAt: expires_at, executor })
  return {
    url: `/studio/${id}/`, expiresAt: expires_at, serverId: executor.serverId,
    databases: Array.isArray(opened) ? opened as string[] : databases,
  }
}

/**
 * End every session this hub holds for the App. The link is dead whatever
 * the machine says; a machine that could not be told ends its half at its
 * idle limit, and `unconfirmed` names it.
 */
export async function closeStudio(appId: string): Promise<{ closed: number; unconfirmed: string[] }> {
  const mine = [...held].filter(([, s]) => s.appId === appId)
  const unconfirmed: string[] = []
  for (const [id, s] of mine) {
    end(id, 'Studio was closed')
    const reply = await s.executor.call('/studio/close', { studio_id: s.studioId })
      .catch((err: Error) => ({ error: { message: err.message } }))
    if (reply.error) unconfirmed.push(`${s.serverId}: ${reply.error.message}`)
  }
  return { closed: mine.length, unconfirmed }
}

/** The session an id names, or why it is gone (null for one never held). */
export function studioSession(id: string, now = Date.now()): { session: StudioSession } | { ended: string | null } {
  if (!SESSION.test(id)) return { ended: null }
  const session = held.get(id)
  if (!session) return { ended: ended.get(id) ?? null }
  if (Date.parse(session.expiresAt) <= now) {
    end(id, 'Studio reached its time limit')
    return { ended: 'Studio reached its time limit' }
  }
  return { session }
}

/** One request relayed as Studio answered it — a refusal of Studio's included. */
export async function relayStudio(session: StudioSession, req: StudioRequest): Promise<{
  status: number; contentType: string | null; body: string
}> {
  const reply = await session.executor.call('/studio/relay', sent(session, req))
  if (reply.error) throw new BadGateway(reply.error.message)
  const { status, content_type, body } = (reply.data ?? {}) as Record<string, unknown>
  if (typeof status !== 'number' || typeof body !== 'string') throw new BadGateway('the outpost answered no Studio reply')
  return { status, contentType: typeof content_type === 'string' ? content_type : null, body }
}

/** The dump: a head event, then the body as it is read. */
export function relayStudioStream(session: StudioSession, req: StudioRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
  return session.executor.stream('/studio/relay/stream', sent(session, req), { signal })
}

function sent(session: StudioSession, req: StudioRequest): Record<string, unknown> {
  return {
    studio_id: session.studioId, method: req.method, path: req.path,
    ...(req.query != null ? { query: req.query } : {}),
    ...(req.body != null ? { body: req.body } : {}),
  }
}
