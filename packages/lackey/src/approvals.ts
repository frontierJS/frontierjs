// An approve-class call waits for the person (step 2.2). The loop parks it: a
// placeholder `tool_result` in the tool row and a pending LackeyApproval, and
// the turn ends `waiting`. Approve runs it with the stored args as the person
// who decided; decline answers it as declined; a new message or 24 hours
// expires it. Once no placeholder stands in that tool row, the loop resumes
// from the rows.
//
// No request is ever built while a placeholder stands: the turn ends at the
// park, a decision resumes only when none is left, a new message expires them
// first, and a busy thread refuses the decision. So the model never reads the
// placeholder, and filling it later moves no cached prefix.
//
// The dev door (`src/dev.ts`) parks nothing: `claude` asks before an
// approve-class call, and the card is held open in `st.dev.held` while the
// person decides. Its approval has no placeholder (`messageId` null), a
// decision answers the card, and `claude` makes the call itself.

import type { App } from '@frontierjs/junction'
import type { ToolUseBlock } from '@frontierjs/conduit-anthropic'
import { answererFor, type Answerer } from './bots.ts'
import { LackeyError, notConfigured } from './errors.ts'
import type { Block } from './history.ts'
import { emit, resumeTurn, runCall, streamFor, takeSlot, track, type LoopCtx } from './loop.ts'
import { clean } from './prompt.ts'
import { describeCall } from './render.ts'
import { stateOf, type HeldCard, type LackeyState, type Principal } from './state.ts'

/** The `tool_result` a parked call holds until the person decides. */
export const PENDING_RESULT = 'Waiting for the person to approve or decline this call.'
export const EXPIRED_RESULT  = 'Not run: the approval expired.'
export const MOVED_ON_RESULT = 'Not run: the person sent a new message instead of approving it.'
export const DECLINED_RESULT = 'The person declined this. It did not run; do not retry it unless they ask again.'
export const LOST_RESULT     = 'Not run: the turn that asked for it ended.'

/** The process died, or a write failed, while an approved call ran: nobody knows how far it got. */
export const INTERRUPTED_RESULT = 'Interrupted while it ran; it may have taken effect. Check before calling it again.'

export type ApprovalStatus = 'pending' | 'approved' | 'declined' | 'expired' | 'failed'

export interface ApprovalRow {
  id: number; threadId: number; taskId: number | null; userId: string; messageId: number | null
  toolUseId: string; toolName: string; args: unknown; summary: string; costNote: string | null
  status: ApprovalStatus; outcome: string | null; decidedAt: string | null; createdAt: string
}

/** The one shape an approval leaves the package in: the service, `get` and both events. */
export const approvalView = (a: ApprovalRow) => ({
  id: a.id, threadId: a.threadId, toolUseId: a.toolUseId, toolName: a.toolName, args: a.args ?? null,
  summary: a.summary, costNote: a.costNote ?? null, status: a.status, outcome: a.outcome ?? null,
  createdAt: a.createdAt, decidedAt: a.decidedAt ?? null,
})
export type ApprovalView = ReturnType<typeof approvalView>

const sys = (st: LackeyState) => (st.db as { asSystem(): any }).asSystem()

export const resolved = (st: LackeyState, a: ApprovalRow) =>
  emit(st, { type: 'approval.resolved', userId: a.userId, threadId: a.threadId, approval: approvalView(a) })

/** Put a decided call's answer where its placeholder stands. */
async function fillResult(db: any, a: ApprovalRow, content: string, isError: boolean): Promise<void> {
  if (a.messageId == null) return
  const msg = await db.lackeyMessage.findFirst({ where: { id: a.messageId } })
  if (!msg) return
  const blocks = ((msg.blocks ?? []) as Block[]).map(b => b.type === 'tool_result' && b.tool_use_id === a.toolUseId
    ? { type: 'tool_result', tool_use_id: a.toolUseId, content, ...(isError ? { is_error: true } : {}) }
    : b)
  await db.lackeyMessage.update({ where: { id: msg.id }, data: { blocks } })
}

async function stillPending(st: LackeyState, messageId: number | null): Promise<boolean> {
  if (messageId == null) return false
  const msg = await sys(st).lackeyMessage.findFirst({ where: { id: messageId } })
  return ((msg?.blocks ?? []) as Block[]).some(b => b.type === 'tool_result' && b.content === PENDING_RESULT)
}

async function expire(st: LackeyState, a: ApprovalRow, content: string): Promise<ApprovalRow> {
  await fillResult(sys(st), a, content, true)
  const done = await sys(st).lackeyApproval.update({ where: { id: a.id }, data: { status: 'expired', decidedAt: new Date().toISOString() } }) as ApprovalRow
  resolved(st, done)
  return done
}

const stale = (st: LackeyState, a: ApprovalRow) => Date.now() - Date.parse(a.createdAt) > st.limits.approvalTtlMs

/** A dev turn's card, expired when the turn that held it ends; one a decision already took is left alone. */
export async function expireHeld(st: LackeyState, id: number): Promise<void> {
  const a = await sys(st).lackeyApproval.findFirst({ where: { id } }) as ApprovalRow | null
  if (a?.status === 'pending') await expire(st, a, LOST_RESULT)
}

/**
 * A pending dev approval with no card held for it: the dev server restarted,
 * or its turn ended, and nothing can answer `claude` any more. Approving it
 * would mark a call approved that never runs.
 */
async function orphaned(st: LackeyState, a: ApprovalRow): Promise<boolean> {
  if (a.taskId != null || st.dev.held.has(a.id)) return false
  const thread = await sys(st).lackeyThread.findFirst({ where: { id: a.threadId } }) as { claudeSessionId?: string | null } | null
  return !!thread?.claudeSessionId
}

/**
 * An approved call with no outcome and no turn behind it: the process died, or
 * a write failed, while it ran. Left alone, its placeholder tells the model the
 * person has not decided, and the card says it is running forever. `own` is the
 * mark of a caller that has already taken the thread.
 */
export async function recoverInterrupted(st: LackeyState, threadId: number, own?: AbortController): Promise<void> {
  const cut = { threadId, taskId: null, status: 'approved', outcome: null }
  if (!await sys(st).lackeyApproval.findFirst({ where: cut })) return
  const failed = await sys(st).$transaction(async (tx: any) => {
    const rows = await tx.lackeyApproval.findMany({ where: cut, orderBy: { id: 'asc' } }) as ApprovalRow[]
    // Read again in here, then the mark: a run writes its outcome before it
    // gives the thread back, so a row still without one and no mark has no run.
    const turn = st.turns.get(threadId)
    if (turn && turn !== own) return []
    const done: ApprovalRow[] = []
    for (const a of rows) {
      await fillResult(tx, a, INTERRUPTED_RESULT, true)
      done.push(await tx.lackeyApproval.update({ where: { id: a.id }, data: { status: 'failed', outcome: INTERRUPTED_RESULT } }))
    }
    return done
  }) as ApprovalRow[]
  for (const a of failed) resolved(st, a)
}

/** The person moved on: every pending main-turn approval in the thread is answered as not run. */
export async function expireForNewMessage(st: LackeyState, threadId: number): Promise<void> {
  const open = await sys(st).lackeyApproval.findMany({ where: { threadId, taskId: null, status: 'pending' }, orderBy: { id: 'asc' } }) as ApprovalRow[]
  for (const a of open) await expire(st, a, MOVED_ON_RESULT)
}

/** What a read must not show as live: a call cut off mid-run, and pending approvals past their time. */
export async function expireStale(st: LackeyState, threadId: number): Promise<void> {
  await recoverInterrupted(st, threadId)
  const open = await sys(st).lackeyApproval.findMany({ where: { threadId, taskId: null, status: 'pending' }, orderBy: { id: 'asc' } }) as ApprovalRow[]
  for (const a of open) {
    if (stale(st, a)) await expire(st, a, EXPIRED_RESULT)
    else if (await orphaned(st, a)) await expire(st, a, LOST_RESULT)
  }
}

/** A thread's main-turn approvals, pending first, then oldest first. */
export function approvalsOf(rows: ApprovalRow[]): ApprovalView[] {
  const order = (a: ApprovalRow) => a.status === 'pending' ? 0 : 1
  return [...rows].sort((a, b) => order(a) - order(b) || a.id - b.id).map(approvalView)
}

/**
 * Approve or decline. `found` is the row the CALLER's client read, so the row
 * policy has already made another person's approval not found; `user` is the
 * deciding request's whole principal, the one the approved call runs as.
 * Answers the decided view at once; the run and the resume go on detached with
 * the thread busy, so a new message cannot race the result into the history.
 */
export async function decide(app: App, user: Principal, found: ApprovalRow, approve: boolean): Promise<ApprovalView> {
  const st = stateOf(app)
  if (found.status !== 'pending') throw new LackeyError(`This was already ${found.status}.`, 'conflict')
  // Read once here: the thread's bot, and who a stale card's sentence names.
  const thread = await sys(st).lackeyThread.findFirst({ where: { id: found.threadId } }) as { botId?: string | null } | null
  if (!thread) throw new LackeyError('That conversation was not found.', 'conflict')
  // Before anything changes, and before the marks below, which allow no await after them. The approved call runs as both (`FJS-D2592`).
  const who  = await answererFor(app, st, user, thread.botId ?? null)
  const name = who.agent.name
  const held = st.dev.held.get(found.id)
  if (stale(st, found)) {
    if (held) {
      st.dev.held.delete(found.id)
      try { held.answer('deny') } catch { /* the CLI already dropped the request */ }
    }
    await expire(st, found, EXPIRED_RESULT)
    throw new LackeyError(`This approval expired. Ask ${name} again if it is still needed.`, 'conflict')
  }
  // The held turn is what keeps the thread busy, and `claude` asks the model itself, so neither check below applies.
  if (held) return decideHeld(st, found, held, approve, who)
  if (await orphaned(st, found)) {
    await expire(st, found, LOST_RESULT)
    throw new LackeyError(`This card was lost when the dev server restarted or its turn ended, so it can no longer run. Ask ${name} again if it is still needed.`, 'conflict')
  }
  if (st.turns.has(found.threadId)) throw new LackeyError(`${name} is still working in this conversation. Wait for it to finish, then decide.`, 'busy')
  // The loop resumes after either decision, so a thread with no way to ask the model is refused before anything changes.
  const stream = await streamFor(app)
  if (!stream) throw notConfigured(name)

  // The check above and this set have no await between them, so two decisions
  // cannot both take the thread; the re-read catches one that finished between.
  if (st.turns.has(found.threadId)) throw new LackeyError(`${name} is still working in this conversation. Wait for it to finish, then decide.`, 'busy')
  const release = takeSlot(st, found.userId, name)
  const abort = new AbortController()
  st.turns.set(found.threadId, abort)
  let decided: ApprovalRow
  try {
    // Another card of this message cut off by a crash would hold the resume below forever.
    await recoverInterrupted(st, found.threadId, abort)
    const a = await sys(st).lackeyApproval.findFirst({ where: { id: found.id } }) as ApprovalRow | null
    if (!a || a.status !== 'pending') throw new LackeyError(`This was already ${a?.status ?? 'removed'}.`, 'conflict')
    // A decline's answer lands with it: a crash between the two would leave the placeholder standing with nothing to say so.
    decided = await sys(st).$transaction(async (tx: any) => {
      if (!approve) await fillResult(tx, a, DECLINED_RESULT, true)
      return tx.lackeyApproval.update({
        where: { id: a.id }, data: { status: approve ? 'approved' : 'declined', decidedAt: new Date().toISOString() },
      })
    }) as ApprovalRow
  } catch (e) {
    if (st.turns.get(found.threadId) === abort) st.turns.delete(found.threadId)
    release()
    throw e
  }
  resolved(st, decided)

  const c: LoopCtx = { app, st, stream, ...who, userId: decided.userId, threadId: decided.threadId, signal: abort.signal }
  track(st, decided.threadId, abort, release, async () => {
    try {
      if (approve) await runApproved(c, decided)
    } catch (e) {
      // Nobody awaits this run: a write that failed here would otherwise leave a placeholder and no word of why.
      console.error('[lackey] approval run failed', e)
      return
    }
    if (abort.signal.aborted || await stillPending(st, decided.messageId)) return
    await resumeTurn(c, decided.messageId ?? 0)
  }).catch(e => console.error('[lackey] approval resume failed', e))
  return approvalView(decided)
}

/**
 * A dev card: the row is decided, then the card answered. An allow sends the
 * card's own input back, and the dev route lets exactly that call through once.
 * Never Always: a rule would let every later call of the tool skip its card.
 */
async function decideHeld(st: LackeyState, found: ApprovalRow, held: HeldCard, approve: boolean, who: Answerer): Promise<ApprovalView> {
  const name = who.agent.name
  if (held.deciding || held.status !== 'pending') throw new LackeyError('This was already decided.', 'conflict')
  held.deciding = true
  let decided: ApprovalRow
  try {
    const a = await sys(st).lackeyApproval.findFirst({ where: { id: found.id } }) as ApprovalRow | null
    if (!a || a.status !== 'pending') throw new LackeyError(`This was already ${a?.status ?? 'removed'}.`, 'conflict')
    decided = await sys(st).lackeyApproval.update({
      where: { id: a.id }, data: { status: approve ? 'approved' : 'declined', decidedAt: new Date().toISOString() },
    }) as ApprovalRow
  } catch (e) {
    held.deciding = false
    throw e
  }
  // Before the answer: the call `claude` makes on an allow can reach the route before `answer` returns.
  // The turn's bearer answers as who was resolved for THIS decision, not at the turn's start.
  if (approve && who.bot && st.dev.tokens.has(held.key)) st.dev.tokens.set(held.key, { user: who.user, bot: who.bot })
  held.status = approve ? 'approved' : 'declined'
  if (!approve) st.dev.held.delete(found.id)
  resolved(st, decided)
  try {
    held.answer(approve ? 'allow' : 'deny')
  } catch {
    // The CLI dropped the request (its turn ended between the read and here): nothing will run.
    st.dev.held.delete(found.id)
    held.status = 'declined'
    await expire(st, decided, LOST_RESULT)
    throw new LackeyError(`This card was lost when its turn ended, so it can no longer run. Ask ${name} again if it is still needed.`, 'conflict')
  }
  return approvalView(decided)
}

/** The approved call, with the args the person saw on the card, exactly. */
async function runApproved(c: LoopCtx, a: ApprovalRow): Promise<void> {
  const base = { userId: c.userId, threadId: c.threadId, toolUseId: a.toolUseId, name: a.toolName }
  emit(c.st, { type: 'tool.started', ...base, summary: describeCall(a.toolName, a.args) })
  const use = { type: 'tool_use', id: a.toolUseId, name: a.toolName, input: (a.args ?? {}) as Record<string, unknown> } as ToolUseBlock
  const out = await runCall(c, use, { approved: true })
  const outcome = out.unknown ? out.content : `${out.isError ? 'Failed' : 'Done'}: ${out.content}`
  // One transaction: a result with no outcome beside it reads as a call cut off mid-run.
  const done = await sys(c.st).$transaction(async (tx: any) => {
    await fillResult(tx, a, out.content, !!out.isError)
    return tx.lackeyApproval.update({ where: { id: a.id }, data: { status: out.isError ? 'failed' : 'approved', outcome: clean(outcome, 300) } })
  }) as ApprovalRow
  resolved(c.st, done)
  emit(c.st, { type: 'tool.finished', ...base, ok: !out.isError })
}
