// The panel's door: one service over the five tables, acting for `ctx.user`
// and nobody else.
//
//   find               the person's threads, pinned first, newest next     (`threads`)
//   get    id          one thread rendered from rows, with its cost        (`thread`)
//   patch  id          title, isPinned, archivedAt; an explicit null clears  (rename · pin · archive)
//   remove id          stops its turn, deletes it and its rows
//   bots                                  the bots this person may ask: id, name, about
//   send   { threadId?, botId?, text, context? }  answers with the thread and the user message; the turn runs detached
//   stop   { threadId }                   { stopped }
//   approve { approvalId }                runs a parked call as the caller; answers the view, the loop resumes detached
//   decline { approvalId }                answers a parked call as declined; same
//
// Reads go through the caller's own client, so the schema's own-rows policy
// decides what is found (Invariant 6) and another person's thread is a 404.
// A write goes through asSystem() only after that read found the row, because
// every Lackey gate keeps writes at SYSTEM.
//
// No method is offered over mcp: the model's tools are mcp's projection of the
// app's services, and a model that could call this one could start its own
// turns or read the threads another surface keeps.

import { $, Conflict, Forbidden, NotFound, TooManyRequests, Unauthorized, Unavailable, createService, fieldError } from '@frontierjs/junction'
import type { App, ServiceContext, ServiceDefinition } from '@frontierjs/junction'
import { botView, botsFor, refuseBotCaller } from './bots.ts'
import { LackeyError } from './errors.ts'
import { emitEvent, isBusy, settled, startTurn, stop } from './loop.ts'
import { approvalsOf, decide, expireStale, type ApprovalRow } from './approvals.ts'
import { clean } from './prompt.ts'
import { renderRows, type StoredRow } from './render.ts'
import { stateOf, type Principal } from './state.ts'
import { usageSummary } from './usage.ts'

export const DEFAULT_SERVICE_NAMES = { lackey: 'lackey' } as const

// Every wire but mcp (`FJS-D2237`): mcp's projection and its call both read
// `isMethodAllowed(svc, method, 'mcp')`, so the methods are neither listed nor run.
const TRANSPORTS = ['http', 'websocket', 'internal'] as const

const PATCHABLE = ['title', 'isPinned', 'archivedAt'] as const

type Thread = { id: number; userId: string; title: string; isPinned: boolean; archivedAt: string | null; lastContext: unknown; lastMessageAt: string | null; createdAt: string; updatedAt: string; botId?: string | null }

type Bots = Awaited<ReturnType<typeof botsFor>>

/** `bot` names who the thread is held with, null for the app's own assistant; its `name` is null where the person may no longer ask it. */
const threadView = (app: App, t: Thread, bots: Bots) => ({
  id: t.id, title: t.title, isPinned: !!t.isPinned, archivedAt: t.archivedAt ?? null, lastContext: t.lastContext ?? null,
  lastMessageAt: t.lastMessageAt ?? null, createdAt: t.createdAt, updatedAt: t.updatedAt, busy: isBusy(app, t.id),
  bot: t.botId ? bots.filter(b => b.id === t.botId).map(botView)[0] ?? { id: t.botId, name: null, about: null } : null,
})

/** A turn's refusal as Junction's own error, so its one mapper sets the status (Invariant 4). */
function refusal(e: unknown): unknown {
  if (!(e instanceof LackeyError)) return e
  switch (e.kind) {
    case 'busy':
    case 'conflict':       return new Conflict(e.message)
    case 'refused':        return new Forbidden(e.message)
    case 'too_many':       return new TooManyRequests(e.message)
    case 'bad_request':    return fieldError([{ path: ['text'], message: e.message }], e.message)
    case 'not_configured': return new Unavailable(e.message)
    default:               return e
  }
}

export function createLackeyService(app: App, name: string, gate: number): ServiceDefinition {
  const me = (ctx: ServiceContext): Principal => {
    const user = ctx.user as Principal | null
    if (!user || user.id == null || user.id === '') throw new Unauthorized('Sign in to use the assistant.')
    // A bot reading its person's conversations would read what the assistant was answered with their whole reach.
    try { refuseBotCaller(user) } catch (e) { throw refusal(e) }
    return user
  }
  const sys  = () => (stateOf(app).db as { asSystem(): any }).asSystem()
  // The call's own client: the caller's principal, so the own-rows policy reads as them.
  const mine = (_ctx: ServiceContext) => ($ as unknown as { db: any }).db

  const idOf = (raw: unknown, field = 'id'): number => {
    const n = Number(raw)
    if (!Number.isInteger(n) || n < 1) throw fieldError([{ path: [field], message: 'A positive integer' }], `Name the conversation by its ${field}.`)
    return n
  }

  /** The caller's own thread, read through their client: another person's is not found. */
  async function ownThread(ctx: ServiceContext, id: number): Promise<Thread> {
    const t = await mine(ctx).lackeyThread.findFirst({ where: { id } })
    if (!t) throw new NotFound('That conversation was not found.')
    return t as Thread
  }

  /** The bots a view names. Read only where a thread has one, and an old thread stays readable whatever the app's function does. */
  const botsOf = async (user: Principal, threads: Thread[]): Promise<Bots> => {
    if (!threads.some(t => t.botId)) return []
    try { return await botsFor(stateOf(app), user) } catch (e) { console.error('[lackey] bots could not be read', e); return [] }
  }
  const view = async (user: Principal, t: Thread) => threadView(app, t, await botsOf(user, [t]))

  const method = (m: string) => ({ method: m, gate, transports: [...TRANSPORTS] })

  async function decision(ctx: ServiceContext, approve: boolean) {
    const user = me(ctx)
    const body = (ctx.data ?? {}) as Record<string, unknown>
    const id   = Number(body.approvalId)
    if (!Number.isInteger(id) || id < 1) throw fieldError([{ path: ['approvalId'], message: 'A positive integer' }], 'Name the approval by its approvalId.')
    // The caller's client: the row policy makes another person's approval not found.
    const found = await mine(ctx).lackeyApproval.findFirst({ where: { id } }) as ApprovalRow | null
    if (!found) throw new NotFound('That approval was not found.')
    try {
      // The principal whole, the one the approved call runs as.
      return await decide(app, user, found, approve)
    } catch (e) {
      throw refusal(e)
    }
  }

  return createService({
    name,
    model:   null,
    // Progress goes to the person's own channel from the loop; a write here
    // announced on a service channel would reach whoever joined it.
    channel: false,
    methods: ['find', 'get', 'patch', 'remove', 'send', 'stop', 'approve', 'decline', 'bots'].map(method),

    async find(ctx: ServiceContext) {
      const user = me(ctx)
      const q = (ctx.query ?? {}) as Record<string, unknown>
      const archived = q.archived === true || q.archived === 'true'
      const rows = await mine(ctx).lackeyThread.findMany({
        where:   archived ? { archivedAt: { not: null } } : { archivedAt: null },
        orderBy: [{ isPinned: 'desc' }, { lastMessageAt: 'desc' }, { id: 'desc' }],
        limit:   100,
      }) as Thread[]
      const bots = await botsOf(user, rows)
      return rows.map(t => threadView(app, t, bots))
    },

    async get(ctx: ServiceContext) {
      const user = me(ctx)
      const id   = idOf(ctx.id)
      const t    = await ownThread(ctx, id)
      // Before the rows are read, so a call past its time renders as expired, not waiting.
      await expireStale(stateOf(app), id)
      const rows = await mine(ctx).lackeyMessage.findMany({ where: { threadId: id, taskId: null }, orderBy: { id: 'asc' } }) as StoredRow[]
      const busy = isBusy(app, id)
      // The id is the caller's, never one the request names: usageSummary reads as the system.
      const usage = await usageSummary(stateOf(app).db, { userId: String(user.id), timeZone: stateOf(app).agent.timeZone, threadId: id })
      const approvals = await mine(ctx).lackeyApproval.findMany({ where: { threadId: id, taskId: null }, orderBy: { id: 'asc' } }) as ApprovalRow[]
      const held = new Set(approvals.filter(a => a.status === 'pending').map(a => a.toolUseId))
      return { thread: await view(user, t), messages: renderRows(rows, busy, held), approvals: approvalsOf(approvals), busy, usage }
    },

    async patch(ctx: ServiceContext) {
      const user = me(ctx)
      const id   = idOf(ctx.id)
      const body = (ctx.data ?? {}) as Record<string, unknown>
      const unknown = Object.keys(body).filter(k => !(PATCHABLE as readonly string[]).includes(k))
      if (unknown.length) throw fieldError(unknown.map(field => ({ path: [field], message: 'Not a field a person can change' })), `A conversation changes only ${PATCHABLE.join(', ')}.`)
      await ownThread(ctx, id)
      const data: Record<string, unknown> = {}
      // Key presence, not `??`: an explicit null clears (Invariant 9).
      if ('title' in body) {
        if (body.title !== null && typeof body.title !== 'string') throw fieldError([{ path: ['title'], message: 'Text or null' }], 'A title is text.')
        data.title = body.title === null ? '' : clean(body.title, 200)
      }
      if ('isPinned' in body) {
        if (body.isPinned !== null && typeof body.isPinned !== 'boolean') throw fieldError([{ path: ['isPinned'], message: 'A boolean or null' }], 'isPinned is true or false.')
        data.isPinned = body.isPinned === true
      }
      // The server's clock: any non-null value archives now.
      if ('archivedAt' in body) data.archivedAt = body.archivedAt === null ? null : new Date().toISOString()
      if (!Object.keys(data).length) return view(user, await ownThread(ctx, id))
      return view(user, await sys().lackeyThread.update({ where: { id }, data }) as Thread)
    },

    async remove(ctx: ServiceContext) {
      const user = me(ctx)
      const id   = idOf(ctx.id)
      await ownThread(ctx, id)
      stop(app, id)
      await settled(app, id)
      await sys().lackeyThread.delete({ where: { id } })
      emitEvent(app, { type: 'thread.removed', userId: String(user.id), threadId: id })
      return { id, removed: true }
    },

    async send(ctx: ServiceContext) {
      const user = me(ctx)
      const body = (ctx.data ?? {}) as Record<string, unknown>
      const given = body.threadId === undefined || body.threadId === null || body.threadId === '' ? null : idOf(body.threadId, 'threadId')
      if (given !== null) await ownThread(ctx, given)
      if (body.botId != null && typeof body.botId !== 'string') throw fieldError([{ path: ['botId'], message: 'Text or null' }], 'Name the bot by its id.')
      const botId = body.botId as string | null | undefined
      let started
      try {
        // The principal whole: one rebuilt from its id loses the claims the gate reads.
        started = await startTurn(app, { user, threadId: given, botId, text: String(body.text ?? ''), context: body.context })
      } catch (e) {
        throw refusal(e)
      }
      const [t, msg] = await Promise.all([
        ownThread(ctx, started.threadId),
        mine(ctx).lackeyMessage.findFirst({ where: { id: started.messageId } }),
      ])
      return { thread: await view(user, t), message: renderRows([msg as StoredRow], true)[0] }
    },

    async bots(ctx: ServiceContext) {
      return (await botsFor(stateOf(app), me(ctx))).map(botView)
    },

    approve: (ctx: ServiceContext) => decision(ctx, true),
    decline: (ctx: ServiceContext) => decision(ctx, false),

    async stop(ctx: ServiceContext) {
      me(ctx)
      const body = (ctx.data ?? {}) as Record<string, unknown>
      const id   = idOf(body.threadId ?? ctx.id, 'threadId')
      await ownThread(ctx, id)
      return { threadId: id, stopped: stop(app, id) }
    },
  } as never) as ServiceDefinition
}
