// The turn loop: request, store the answer, run its tools, repeat, until the
// model ends its turn or a limit ends it.
//
// The rows are the history and live events are progress only: each request
// is rebuilt from LackeyMessage rows, so whatever a socket missed, the next
// request and the next reload see the same thread. Every row is written
// through asSystem(), because no person may write one (db/lackey.lite).

import type { App } from '@frontierjs/junction'
import { ANTHROPIC_TARGET, BINDING_BETA, COMPACTION_BETA, FALLBACK_BETA, assemble, bindStream, streamMessage, type MessagesRequest, type StreamEvent, type TextBlock, type Tool, type ToolUseBlock } from '@frontierjs/conduit-anthropic'
import { answererFor, refuseBotCaller } from './bots.ts'
import { LackeyError, errorOf, notConfigured, stopped, tooLong } from './errors.ts'
import { buildMessages, rowsOf, toolUsesOf, type Block, type WireMessage } from './history.ts'
import { MAIN_ROLE, SUMMARY_INSTRUCTIONS, clean, corePrompt, placeOnly, sanitizeContext } from './prompt.ts'
import { addUsage, costMicrosOf, countsOf } from './usage.ts'
import { devDoor, devLoop, devRefusal, type DevThread } from './dev.ts'
import { PENDING_RESULT, approvalView, expireForNewMessage, recoverInterrupted, type ApprovalRow } from './approvals.ts'
import { cardSummary, describeCall } from './render.ts'
import { stateOf, type AgentConfig, type LackeyBot, type LackeyEvent, type LackeyListener, type LackeyState, type OfferedTool, type Principal, type ToolOutcome } from './state.ts'

type Stream = Parameters<typeof streamMessage>[0]
type Answer = ReturnType<typeof assemble> & { model: string | null }

export interface LoopCtx {
  app:      App
  st:       LackeyState
  /** Null on a dev turn, which runs through `claude` instead of a request. */
  stream:   Stream | null
  /** What every call in the turn runs as: the person, or the pair where a bot answers. */
  user:     Principal
  /** Who answers: the app's assistant, or the thread's bot. Never `st.agent`, which is the assistant alone. */
  agent:    AgentConfig
  bot:      LackeyBot | null
  userId:   string
  threadId: number
  signal:   AbortSignal
}

/** `waiting`: the turn parked an approve-class call and ends until the person decides. */
export type TurnStatus = 'done' | 'max_steps' | 'refused' | 'cut_off' | 'waiting' | 'stopped' | 'failed'
export type LoopEnd = { status: Exclude<TurnStatus, 'stopped' | 'failed'>; text: string }
export interface TurnEnd { status: TurnStatus; text: string; error?: LackeyError }

const sys = (st: LackeyState) => (st.db as { asSystem(): any }).asSystem()

// ─── events ──────────────────────────────────────────────────────────────────

/** Listen to every turn's progress in-process. An Observer: a throw in one is swallowed. */
export function onEvent(app: App, fn: LackeyListener): () => void {
  const { listeners } = stateOf(app)
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function emit(st: LackeyState, event: LackeyEvent): void {
  for (const l of st.listeners) {
    try { l(event) } catch { /* an observer cannot stop a turn */ }
  }
}

// ─── the request ─────────────────────────────────────────────────────────────

const BREAKPOINT = { type: 'ephemeral', ttl: '1h' } as const

function systemFor(agent: AgentConfig): TextBlock[] {
  return [
    { type: 'text', text: corePrompt(agent), cache_control: BREAKPOINT },
    { type: 'text', text: MAIN_ROLE,            cache_control: BREAKPOINT },
  ]
}

/** The system prompt as one string, for a door that takes no blocks. */
export const systemText = (agent: AgentConfig) => systemFor(agent).map(b => b.text).join('\n\n')

/** Sorted by name so the order a source answers in cannot move the cached prefix. */
function toolList(offered: OfferedTool[]): Tool[] {
  // The class is Lackey's, not the model's: a tool definition carries only what the API names.
  const tools  = offered.map(({ class: _class, ...tool }) => tool)
  const sorted = tools.sort((a, b) => a.name.localeCompare(b.name))
  if (sorted.length) sorted[sorted.length - 1] = { ...sorted[sorted.length - 1], cache_control: BREAKPOINT }
  return sorted
}

/** The whole body of one model call. */
export function requestBody(st: LackeyState, agent: AgentConfig, tools: Tool[], messages: WireMessage[]): MessagesRequest {
  return {
    model:         agent.model,
    max_tokens:    st.limits.maxTokens,
    system:        systemFor(agent),
    ...(tools.length ? { tools } : {}),
    messages,
    output_config: { effort: 'medium' },
    // The model's reasoning is tied to the system prompt and the tools it was
    // written under, and both may change under a stored thread: a rule taught to
    // a bot, a permission, a release. Without this the API refuses every later
    // message of that thread; with it, it drops the old reasoning and answers.
    thinking:      { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
    // A request the safety classifier declines is re-run on another model
    // instead of ending the person's turn; the API refuses `fallbacks` sent
    // without its beta.
    fallbacks:     'default',
    // Past the API's trigger it summarizes the thread inside this same request.
    // On every request, not only a long one: a history holding a summary is
    // refused without it.
    context_management: { edits: [{ type: 'compact_20260112', instructions: SUMMARY_INSTRUCTIONS }] },
    betas:         [FALLBACK_BETA, COMPACTION_BETA, BINDING_BETA],
  }
}

/**
 * The app's conduit, bound to the Anthropic target, or null where there is no
 * conduit or it holds no such target, and the dev door may run instead. Read
 * per turn: conduit may register after lackey, and a target after boot.
 */
export async function streamFor(app: App): Promise<Stream | null> {
  // An `app.<slot>` no plugin installed throws on read; `in` is the presence test.
  if (!('conduit' in app)) return null
  const conduit = (app as unknown as { conduit: Parameters<typeof bindStream>[0] & { resolve(target: string): Promise<unknown> } }).conduit
  // An app with conduit for its other vendors and no Anthropic target has no key either.
  if (!await conduit.resolve(ANTHROPIC_TARGET)) return null
  return bindStream(conduit)
}

/** One streamed request. The connector folds the events; this only relays text and reads failures. */
async function ask(c: LoopCtx, body: MessagesRequest): Promise<Answer> {
  const events: StreamEvent[] = []
  let model: string | null = null
  try {
    for await (const ev of streamMessage(c.stream as Stream, body, { signal: c.signal })) {
      if (ev.type === 'stream_error') throw errorOf(ev.failure, c.agent.name)
      if (ev.type === 'error') throw new LackeyError(`Claude stopped with an error (${clean(ev.error.type, 60)}). Try again in a moment.`, 'unavailable')
      if (ev.type === 'message_start') model = ev.message.model
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta')
        emit(c.st, { type: 'text.delta', userId: c.userId, threadId: c.threadId, text: ev.delta.text })
      events.push(ev)
    }
  } catch (e) {
    if (c.signal.aborted) throw stopped()
    if (e instanceof LackeyError) throw e
    throw new LackeyError('Claude could not be reached. Try again in a moment.', 'unavailable')
  }
  return { ...assemble(events), model }
}

// ─── rows ────────────────────────────────────────────────────────────────────

const announce = (c: LoopCtx, row: { id: number; role: string }) =>
  emit(c.st, { type: 'message.added', userId: c.userId, threadId: c.threadId, messageId: row.id, role: row.role })

export async function addRow(c: LoopCtx, data: Record<string, unknown>) {
  const row = await sys(c.st).lackeyMessage.create({ data: { threadId: c.threadId, taskId: null, userId: c.userId, ...data } })
  announce(c, row)
  return row
}

/**
 * The assistant row and the person's day row in ONE transaction: a crash
 * between two writes would leave an answer the day never counted, or a count
 * with no answer behind it.
 */
export async function addAnswer(c: LoopCtx, res: Pick<Answer, 'content' | 'usage'>, model: string, text: string, priced = true) {
  // A dev turn's answer was never billed per token, so the table's price would be a figure nobody paid.
  const costMicros = priced ? costMicrosOf(model, res.usage) : null
  const row = await sys(c.st).$transaction(async (tx: any) => {
    const made = await tx.lackeyMessage.create({
      data: {
        threadId: c.threadId, taskId: null, userId: c.userId,
        role: 'assistant', content: text, blocks: res.content, model, ...countsOf(res.usage), costMicros,
      },
    })
    await addUsage(tx, c.userId, c.agent.timeZone, countsOf(res.usage), costMicros)
    return made
  })
  announce(c, row)
  return row
}

/** A line the package writes into the thread: the model reads it in the next note, the panel shows it. */
export const note = (c: LoopCtx, text: string) => addRow(c, { role: 'systemNote', content: text })

// ─── tools ───────────────────────────────────────────────────────────────────

type Classes = ReadonlyMap<string, string | undefined>

/** What a call nobody waited for is answered with. It never says the call failed: a write told so is a write sent twice. */
export const STOPPED_RESULT = 'Stopped before this call answered; it may have run. Check before calling it again.'
export const TIMEOUT_RESULT = 'This call did not answer in time; it may have run, or still be running. Check before calling it again.'

/**
 * One tool call, bounded by the person's Stop and by `toolCallMs`. The signal
 * alone bounds nothing: a service method that ignores it would hold the thread,
 * its removal and the app's shutdown for as long as it hangs.
 */
export async function runCall(c: LoopCtx, use: ToolUseBlock, opts?: { approved?: boolean }): Promise<ToolOutcome> {
  const { limits, tools } = c.st
  const expired = new AbortController()
  const timers: ReturnType<typeof setTimeout>[] = []
  let onStop = () => {}
  const givenUp = new Promise<ToolOutcome>(resolve => {
    const giveUp = (content: string) => resolve({ content, isError: true, unknown: true })
    onStop = () => { timers.push(setTimeout(giveUp, limits.stopGraceMs, STOPPED_RESULT)) }
    timers.push(setTimeout(() => { giveUp(TIMEOUT_RESULT); expired.abort() }, limits.toolCallMs))
  })
  if (c.signal.aborted) onStop()
  else c.signal.addEventListener('abort', onStop, { once: true })
  // Caught here and not around the race: a call abandoned above may still
  // reject later, with nobody left to handle it.
  const answered = (async () => tools.call(c.user, use, AbortSignal.any([c.signal, expired.signal]), { ...opts, bot: c.bot }))()
    .catch((e): ToolOutcome => ({ content: clean((e as Error)?.message ?? 'The tool failed.', 2_000), isError: true }))
  try {
    return await Promise.race([answered, givenUp])
  } finally {
    timers.forEach(clearTimeout)
    c.signal.removeEventListener('abort', onStop)
  }
}

/**
 * Run every tool_use of one answer and store all the results as one row.
 * Answers how many calls it parked for the person's approval.
 */
async function runTools(c: LoopCtx, blocks: Block[], classes: Classes): Promise<number> {
  const results: Block[] = []
  const parked: ToolUseBlock[] = []
  for (const use of toolUsesOf(blocks)) {
    // A tool_use left without a result is a refused request on every later
    // turn, so a stop still answers each remaining call.
    if (c.signal.aborted) {
      results.push({ type: 'tool_result', tool_use_id: use.id, is_error: true, content: 'Stopped by the person before this ran.' })
      continue
    }
    // Only a name mcp offered as approve parks; anything else goes to mcp
    // with the narrow accept, which refuses it and writes the trail row.
    if (classes.get(use.name) === 'approve') {
      results.push({ type: 'tool_result', tool_use_id: use.id, content: PENDING_RESULT })
      parked.push(use)
      continue
    }
    emit(c.st, { type: 'tool.started', userId: c.userId, threadId: c.threadId, toolUseId: use.id, name: use.name, summary: describeCall(use.name, use.input) })
    const out = await runCall(c, use)
    results.push({ type: 'tool_result', tool_use_id: use.id, content: out.content, ...(out.isError ? { is_error: true } : {}) })
    emit(c.st, { type: 'tool.finished', userId: c.userId, threadId: c.threadId, toolUseId: use.id, name: use.name, ok: !out.isError })
  }
  if (!parked.length) {
    await addRow(c, { role: 'tool', content: '', blocks: results })
    return 0
  }
  // One transaction: a tool row holding a placeholder with no approval behind
  // it is a call nobody can ever answer, and the thread waits forever.
  const { row, approvals } = await sys(c.st).$transaction(async (tx: any) => {
    const row = await tx.lackeyMessage.create({ data: { threadId: c.threadId, taskId: null, userId: c.userId, role: 'tool', content: '', blocks: results } })
    const approvals: ApprovalRow[] = []
    for (const use of parked) {
      approvals.push(await tx.lackeyApproval.create({
        data: {
          threadId: c.threadId, taskId: null, userId: c.userId, messageId: row.id, toolUseId: use.id, toolName: use.name,
          args: use.input ?? {}, summary: cardSummary(use.name, use.input), costNote: null, status: 'pending',
        },
      }))
    }
    return { row, approvals }
  })
  announce(c, row)
  for (const a of approvals) emit(c.st, { type: 'approval.requested', userId: c.userId, threadId: c.threadId, approval: approvalView(a) })
  return parked.length
}

async function runToolsChecked(c: LoopCtx, res: Answer, classes: Classes): Promise<number> {
  // A tool input that did not parse as JSON is never run: the whole step is
  // answered with errors and the model sends its calls again.
  if (!Object.keys(res.invalidInput).length) return runTools(c, res.content as unknown as Block[], classes)
  const results = toolUsesOf(res.content as unknown as Block[]).map(u => ({
    type: 'tool_result', tool_use_id: u.id, is_error: true,
    content: res.invalidInput[u.id] !== undefined
      ? 'The tool input was not valid JSON; send the call again.'
      : 'Not run: another call in the same step had invalid input; send the calls again.',
  }))
  await addRow(c, { role: 'tool', content: '', blocks: results })
  return 0
}

// ─── the loop ────────────────────────────────────────────────────────────────

async function loop(c: LoopCtx): Promise<LoopEnd> {
  let lastText = ''
  const end = (status: LoopEnd['status']) => ({ status, text: lastText })
  // Listed once per turn: a list that moved between two requests of one turn
  // would miss the cache on the second.
  const offered = await c.st.tools.list(c.user, c.bot)
  const classes: Classes = new Map(offered.map(t => [t.name, t.class]))
  const tools   = toolList(offered)
  for (let n = 0; n < c.st.limits.turnIterations; n++) {
    const body = requestBody(c.st, c.agent, tools, buildMessages(await rowsOf(c.st.db, c.threadId), c.agent))
    const res  = await ask(c, body)
    if (res.text.trim()) lastText = res.text.trim()
    // Priced as the model that answered, which a server-side fallback may change.
    await addAnswer(c, res, res.model ?? body.model, res.text.trim())

    // The next message would reach the trigger and be refused the same way.
    if (res.stopReason === 'refusal' && res.content.some(b => b.type === 'compaction' && b.content === null)) throw tooLong(c.agent.name)
    if (res.stopReason === 'refusal')    return end('refused')
    if (res.stopReason === 'max_tokens' || res.stopReason === 'model_context_window_exceeded') return end('cut_off')
    if (res.stopReason === 'pause_turn') continue
    if (res.stopReason !== 'tool_use' || !res.toolUse.length) return end('done')

    const parked = await runToolsChecked(c, res, classes)
    if (c.signal.aborted) throw stopped()
    // Asking again now would send the placeholder as the call's answer.
    if (parked) return end('waiting')
  }
  return end('max_steps')
}

async function mainTurn(c: LoopCtx, messageId: number, run: () => Promise<LoopEnd>): Promise<TurnEnd> {
  const { st, userId, threadId } = c
  const name = c.agent.name
  emit(st, { type: 'turn.started', userId, threadId, messageId })
  try {
    const end = await run()
    if (end.status === 'max_steps') await note(c, `Stopped after ${st.limits.turnIterations} steps in one turn. Ask again to continue.`)
    if (end.status === 'refused')   await note(c, 'Claude declined to continue this request.')
    if (end.status === 'cut_off')   await note(c, 'The answer was cut off at its length limit.')
    emit(st, { type: 'turn.finished', userId, threadId, status: end.status })
    return end
  } catch (e) {
    if (e instanceof LackeyError && e.kind === 'aborted') {
      await note(c, 'Stopped.')
      emit(st, { type: 'turn.finished', userId, threadId, status: 'stopped' })
      return { status: 'stopped', text: '' }
    }
    const error = e instanceof LackeyError ? e : new LackeyError(`Something went wrong in ${name}. Try again in a moment.`, 'unavailable')
    if (!(e instanceof LackeyError)) console.error('[lackey] turn failed', e)
    await note(c, `${name} couldn't answer: ${error.message}`).catch(() => {})
    emit(st, { type: 'turn.error', userId, threadId, kind: error.kind, message: error.message })
    return { status: 'failed', text: '', error }
  }
}

// ─── starting and stopping a turn ────────────────────────────────────────────

export interface TurnInput {
  /** The principal the caller was handed (the service's `ctx.user`), passed whole to every tool call. */
  user:      Principal
  /** Absent or null starts a new thread. */
  threadId?: number | null
  text:      string
  /** The bot a NEW thread is held with; absent or null is the app's own assistant. On an existing thread it may only name the thread's own. */
  botId?:    string | null
  /** The page the message was sent from, as the panel sent it. */
  context?:  unknown
}

export interface TurnStarted {
  threadId:  number
  messageId: number
  /** Settles when the turn's last row is written. Never rejects: a failure is `status: 'failed'`. */
  done:      Promise<TurnEnd>
}

/** Is a turn running in this thread right now? */
export const isBusy = (app: App, threadId: number) => stateOf(app).turns.has(threadId)

/** Abort the turn running in a thread. False when none was. */
export function stop(app: App, threadId: number): boolean {
  const turn = stateOf(app).turns.get(threadId)
  if (!turn) return false
  turn.abort()
  return true
}

/** An event the service raises (a thread removed), to the same listeners a turn's go to. */
export const emitEvent = (app: App, event: LackeyEvent) => emit(stateOf(app), event)

/**
 * Resolves once no turn runs in the thread. A thread removed while its turn
 * still writes would have that turn's next row refused by the missing parent.
 */
export async function settled(app: App, threadId: number): Promise<void> {
  const st = stateOf(app)
  // `race`, not `allSettled`: another person's long turn is no reason to wait.
  while (st.turns.has(threadId) && st.inflight.size) await Promise.race([...st.inflight].map(p => p.catch(() => {})))
}

/** Resolves once no turn is in flight. */
export async function idle(app: App): Promise<void> {
  const { inflight } = stateOf(app)
  while (inflight.size) await Promise.allSettled([...inflight])
}

/**
 * Count one more running turn against the person, or refuse it. Taken before a
 * turn's first write, so many sends at once cannot all pass; answers the
 * release, which gives the slot back once however often it is called.
 */
export function takeSlot(st: LackeyState, userId: string, name: string): () => void {
  const running = st.slots.get(userId) ?? 0
  if (running >= st.limits.activeTurns)
    throw new LackeyError(`${name} is already working in ${running} of your conversations. Wait for one to finish or stop one.`, 'too_many')
  st.slots.set(userId, running + 1)
  let held = true
  return () => {
    if (!held) return
    held = false
    const left = (st.slots.get(userId) ?? 1) - 1
    if (left > 0) st.slots.set(userId, left)
    else st.slots.delete(userId)
  }
}

/**
 * Run `work` detached with the thread marked busy by `abort`, tracked so
 * shutdown waits for its rows. The mark and the person's slot are given back
 * however `work` ends.
 */
export function track<T>(st: LackeyState, threadId: number, abort: AbortController, release: () => void, work: () => Promise<T>): Promise<T> {
  const done = work().finally(() => {
    if (st.turns.get(threadId) === abort) st.turns.delete(threadId)
    release()
  })
  st.inflight.add(done)
  done.finally(() => st.inflight.delete(done)).catch(() => {})
  return done
}

/** The loop again from the rows, with no new user message: the model reads the decided results and answers. */
export const resumeTurn = (c: LoopCtx, messageId: number) => mainTurn(c, messageId, () => loop(c))

/**
 * Store the person's message and start the turn in the background. Refuses a
 * thread that is not theirs, a thread already busy, and an empty or oversized
 * message before any row is written.
 */
export async function startTurn(app: App, input: TurnInput): Promise<TurnStarted> {
  const st     = stateOf(app)
  const db     = sys(st)
  const user   = input.user
  if (!user || user.id == null || user.id === '') throw new LackeyError('Sign in to use the assistant.', 'bad_request')
  const userId = String(user.id)
  const text   = String(input.text ?? '').trim()
  if (!text) throw new LackeyError('Write a message.', 'bad_request')
  if (text.length > st.limits.messageChars) throw new LackeyError(`Keep a message under ${st.limits.messageChars} characters.`, 'bad_request')
  // A thread's bot is fixed when it is made: history is replayed to the model,
  // so a bot joining later would read results its own standing would refuse.
  let found: (DevThread & { title: string; botId?: string | null }) | null = null
  let botId = input.botId == null || input.botId === '' ? null : String(input.botId)
  refuseBotCaller(user)
  if (input.threadId !== undefined && input.threadId !== null) {
    // asSystem() reads every person's rows, so ownership is checked here.
    found = await db.lackeyThread.findFirst({ where: { id: Number(input.threadId), userId } })
    if (!found) throw new LackeyError('That conversation was not found.', 'bad_request')
    if (botId !== null && botId !== (found.botId ?? null)) throw new LackeyError('This conversation is held with somebody else. Start a new one to ask that bot.', 'bad_request')
    botId = found.botId ?? null
  }
  const who     = await answererFor(app, st, user, botId)
  const stream  = await streamFor(app)
  // Production, or no `@frontierjs/claude`: the same sentence a missing key always gave.
  const claude  = stream ? null : await devDoor()
  if (!stream && !claude) throw notConfigured(who.agent.name)
  const sent    = sanitizeContext(input.context)
  const context = who.bot ? placeOnly(sent) : sent

  const release = takeSlot(st, userId, who.agent.name)
  const abort   = new AbortController()
  let thread!: { id: number; title: string; claudeSessionId?: string | null }
  let c: LoopCtx
  let msg: { id: number }
  try {
    if (found) {
      await devRefusal(st, found, !!claude)
      thread = found
    } else {
      thread = await db.lackeyThread.create({ data: { userId, title: clean(text, 80), ...(botId === null ? {} : { botId }) } })
    }
    if (st.turns.has(thread.id)) throw new LackeyError(`${who.agent.name} is still working in this conversation. Stop it or wait for it to finish.`, 'busy')

    st.turns.set(thread.id, abort)
    c = { app, st, stream, ...who, userId, threadId: thread.id, signal: abort.signal }
    // Before the user row: a placeholder left standing would reach the model as the call's answer.
    await recoverInterrupted(st, thread.id, abort)
    await expireForNewMessage(st, thread.id)
    msg = await addRow(c, { role: 'user', content: text, blocks: [{ type: 'text', text }], context })
    await db.lackeyThread.update({
      where: { id: thread.id },
      data:  { lastMessageAt: new Date().toISOString(), archivedAt: null, ...(context ? { lastContext: context } : {}), ...(thread.title ? {} : { title: clean(text, 80) }) },
    })
  } catch (e) {
    // Unset when the lookup itself threw.
    if (thread && st.turns.get(thread.id) === abort) st.turns.delete(thread.id)
    release()
    throw e
  }

  const run = claude ? () => devLoop(c, claude, thread, text, context) : () => loop(c)
  const done = track(st, thread.id, abort, release, () => mainTurn(c, msg.id, run))
  return { threadId: thread.id, messageId: msg.id, done }
}
