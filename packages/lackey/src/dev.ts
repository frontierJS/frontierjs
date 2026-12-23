// The dev door (step 1.7, `FJS-D2435`): with no Anthropic connection and not in
// production, a turn runs through the developer's own `claude -p`. The model's
// memory is Claude Code's transcript (`--resume`), the tool calls come back in
// over Lackey's own route as the person, and the rows are written in the
// deployed loop's shape (`FJS-D2441`) for the panel. Those rows never rebuild a
// request: their blocks carry no signatures and their names were stripped.

import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { App, ToolClass } from '@frontierjs/junction'
import { normalizePrefix } from '@frontierjs/junction'
import { DECLINED_RESULT, approvalView, expireHeld, resolved, type ApprovalRow } from './approvals.ts'
import { narrowOf } from './bots.ts'
import { LackeyError, stopped } from './errors.ts'
import { rowsOf, type Block } from './history.ts'
import { addAnswer, addRow, emit, systemText, type LoopCtx, type LoopEnd } from './loop.ts'
import { clean, dayIn, turnNote, type PageContext } from './prompt.ts'
import { LACKEY_ACCEPT, LACKEY_OFFER, VIA, answerForBot, capResult, mcpOf, type RpcAnswer } from './tools.ts'
import { stateOf, type HeldCard, type LackeyBot, type LackeyState, type Principal } from './state.ts'
import { cardSummary, contentText, describeCall } from './render.ts'

type ClaudeModule = typeof import('@frontierjs/claude')
type Session      = InstanceType<ClaudeModule['Session']>
export type DevThread =  { id: number; claudeSessionId?: string | null }

/**
 * Lackey's MCP route, under the app's API prefix. Hyphenated because a service
 * answers to its camelCase name only: `/lackey/mcp` is the `lackey` service's
 * `get('mcp')`, and Junction refuses the boot over the shadow.
 */
export const DEV_PATH = '/lackey-dev/mcp'

/** The server name `claude` is told; every tool reaches it as `mcp__app__<name>`. */
const SERVER = 'app'
const PREFIX = `mcp__${SERVER}__`

/** Junction's own reading of the environment (`src/config`): unset is development. */
export const isProduction = () => process.env.NODE_ENV === 'production'

/**
 * `@frontierjs/claude`, or null in production or where it is not installed. It
 * is an optional peer, so a top-level import would break every app without it.
 */
export async function devDoor(): Promise<ClaudeModule | null> {
  if (isProduction()) return null
  const mod = await import('@frontierjs/claude').catch(() => null)
  return mod && typeof mod.Session === 'function' ? mod : null
}

const sys = (st: LackeyState) => (st.db as { asSystem(): any }).asSystem()

/**
 * Each door refuses the other's thread. A dev thread's rows sent as a Messages
 * API request would be refused (no signatures, stripped names), and `claude`
 * has no transcript of a deployed thread, so it would answer with no memory.
 */
export async function devRefusal(st: LackeyState, thread: DevThread, dev: boolean): Promise<void> {
  if (!dev && thread.claudeSessionId)
    throw new LackeyError('This conversation ran on the local Claude Code in development, so it cannot continue here. Start a new conversation.', 'bad_request')
  if (dev && !thread.claudeSessionId && await sys(st).lackeyMessage.findFirst({ where: { threadId: thread.id, role: 'assistant' } }))
    throw new LackeyError(`This conversation ran on the Anthropic key, and the local Claude Code has no memory of it. Start a new conversation.`, 'bad_request')
}

// ─── the route ───────────────────────────────────────────────────────────────

const digest = (token: string) => createHash('sha256').update(token).digest('hex')

/**
 * The live turn a bearer belongs to. A Map lookup on the token's hash, so no
 * string compare can leak how much of a guess was right.
 */
function bearerOf(st: LackeyState, authorization: unknown): { key: string; user: Principal; bot: LackeyBot | null } | null {
  const m = typeof authorization === 'string' ? /^Bearer\s+(\S+)$/i.exec(authorization) : null
  if (!m) return null
  const key  = digest(m[1])
  const who  = st.dev.tokens.get(key)
  return who ? { key, ...who } : null
}

/** Key order is not meaning: the card's input and the call's arguments compare as values. */
const canonical = (v: unknown) => JSON.stringify(v ?? {}, (_k, x) => x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b)))
  : x)

/**
 * The classes mcp may run for this request. The CLI is not the boundary: a
 * bearer is a live turn's whole authority, and anything holding it can POST
 * here. So an approve-class call runs only when it is the call the person
 * approved, in this turn, with the args on the card, and only once; the list
 * offers the approve class so `claude` can ask. Everything else, a batch
 * included, gets the narrow list, and mcp refuses the rest with the trail row.
 */
function classesFor(st: LackeyState, key: string, body: string | undefined): readonly ToolClass[] {
  let rpc: { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null = null
  try { rpc = body ? JSON.parse(body) : null } catch { return LACKEY_ACCEPT }
  if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc)) return LACKEY_ACCEPT
  if (rpc.method === 'tools/list') return LACKEY_OFFER
  if (rpc.method !== 'tools/call') return LACKEY_ACCEPT
  const name = rpc.params?.name
  const args = canonical(rpc.params?.arguments)
  for (const card of st.dev.held.values()) {
    if (card.key !== key || card.status !== 'approved' || card.name !== name || canonical(card.args) !== args) continue
    card.status = 'used'
    return LACKEY_OFFER
  }
  return LACKEY_ACCEPT
}

/** A bot's `tools/call`, with the `_meta` that asks for a streamed answer taken off; null for any other request. */
function calledIn(body: string | undefined): { name: string; args: Record<string, unknown>; body: string } | 'unreadable' | null {
  if (!body) return null
  try {
    const rpc = JSON.parse(body)
    if (!rpc || typeof rpc !== 'object' || Array.isArray(rpc)) return 'unreadable'
    if (rpc.method !== 'tools/call') return null
    const { name, arguments: args = {} } = rpc.params ?? {}
    return { name: String(name), args, body: JSON.stringify({ ...rpc, params: { name, arguments: args } }) }
  } catch { return 'unreadable' }
}

/**
 * The route `claude` calls the app's tools on. It answers only a live dev
 * turn's token, as that turn's whole principal, with the same `answer` call
 * and `accept` the deployed loop makes, so gates, classes, `via` and the app's
 * `narrow` hold in dev: a forged call to a narrowed tool is refused by mcp.
 */
export function mountDevRoute(app: App): void {
  const handler = async (ctx: { headers: Record<string, unknown>; rawBody?: string; $raw: unknown }) => {
    const st     = stateOf(app)
    const bearer = bearerOf(st, ctx.headers.authorization)
    if (!bearer) return new Response(null, { status: 401 })
    const req     = (ctx.$raw as { $req: Request }).$req
    const headers = new Headers(req.headers)
    // The token is this route's alone; nothing mcp records should hold it.
    headers.delete('authorization')
    headers.delete('cookie')
    let body = req.method === 'POST' ? ctx.rawBody ?? '' : undefined
    const { user, bot } = bearer
    const narrow  = narrowOf(st.narrow, bot)
    const call    = bot ? calledIn(body) : null
    // One call a request, answered whole: a batch or a streamed answer would carry a result past the marks below.
    if (bot && call === 'unreadable') return new Response(null, { status: 400 })
    if (call && call !== 'unreadable') body = call.body
    const res = await mcpOf(app).answer(new Request(req.url, { method: req.method, headers, body }), user, { via: VIA, accept: classesFor(st, bearer.key, body), ...(narrow ? { narrow } : {}), ...(st.mask ? { mask: st.mask } : {}) })
    if (!bot || !call || call === 'unreadable') return res
    const answer = await res.json().catch(() => null) as RpcAnswer | null
    if (!answer) return new Response(null, { status: 502 })
    return Response.json(await answerForBot(app, { user, bot, narrow: st.narrow, mask: st.mask }, call, answer))
  }
  app.post(DEV_PATH, handler as never)
  app.get(DEV_PATH, handler as never)
  app.delete(DEV_PATH, handler as never)
}

/**
 * Where `claude` runs: one folder per app, outside its source tree. Claude Code
 * files a transcript under its cwd, so a folder that moved between turns would
 * leave `--resume` finding nothing.
 */
export function devCwd(st: LackeyState): string {
  const dir = st.dev.cwd ?? join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'frontierjs', 'lackey', digest(process.cwd()).slice(0, 16))
  mkdirSync(dir, { recursive: true })
  return dir
}

// ─── the turn ────────────────────────────────────────────────────────────────

const strip = (name: unknown) => typeof name === 'string' && name.startsWith(PREFIX) ? name.slice(PREFIX.length) : String(name)

/** The note the deployed loop sends as a `system` message: the page, the day, the notes since the last turn. */
async function noteFor(c: LoopCtx, context: PageContext | null): Promise<string> {
  const rows  = await rowsOf(c.st.db, c.threadId)
  const notes: string[] = []
  for (let i = rows.length - 2; i >= 0 && rows[i].role === 'systemNote'; i--) notes.unshift(rows[i].content)
  return turnNote(context, dayIn(c.agent.timeZone, new Date()), c.agent, notes)
}

function failureOf(text: string | null, name: string): LackeyError {
  if (text && /not installed or not on PATH/.test(text))
    return new LackeyError(`${name} runs on Claude Code in development, and \`claude\` is not installed on this machine. Install Claude Code, or add the Anthropic key.`, 'not_configured')
  return new LackeyError('Claude Code stopped with an error. Try again in a moment.', 'unavailable')
}

/**
 * One turn through `claude`: one process, resumed from the thread's Claude
 * session, ended when the turn ends. The rows are written from the raw frames
 * in the order they arrive.
 */
export async function devLoop(c: LoopCtx, claude: ClaudeModule, thread: DevThread, text: string, context: PageContext | null): Promise<LoopEnd> {
  const { st, app } = c
  // The list is the deployed offer. `claude` is allowed only what the route's
  // narrow accept runs; an approve-class call is asked for, and its card held.
  const listed  = await st.tools.list(c.user, c.bot)
  const offered = listed.filter(t => t.class !== undefined && LACKEY_ACCEPT.includes(t.class))
  const asks    = new Set(listed.filter(t => t.class === 'approve').map(t => t.name))
  const token   = randomBytes(32).toString('base64url')
  const key     = digest(token)
  st.dev.tokens.set(key, { user: c.user, bot: c.bot })

  let session: Session | null = null
  let sessionId = thread.claudeSessionId ?? null
  let result: { ok: boolean; stop: string | null } | null = null
  let failure: string | null = null
  let closed  = false
  let lastText = ''
  /** `rowId`/`wrote`: the row a held card made write early, and how many blocks it holds. */
  type Pending = { id: string | null; blocks: Block[]; model: string | null; usage: Record<string, unknown>; rowId?: number; wrote?: number }
  let pending: Pending | null = null
  let results: Block[] = []
  /** tool_use id -> its stripped name, for the finished event and the calls a stop leaves unanswered. */
  const unanswered = new Map<string, string>()
  /** This turn's cards, by approval id, kept after a decision for the outcome; and tool_use id -> approval id. */
  const cards  = new Map<number, HeldCard>()
  const byCall = new Map<string, number>()
  /** The card's control request id -> approval id, for one the CLI withdraws. */
  const requests = new Map<string, number>()
  /** Approval ids whose call's result wrote an outcome. */
  const answered = new Set<number>()

  // The Observer is synchronous and the writes are not: one chain keeps the rows in frame order.
  let writes: Promise<unknown> = Promise.resolve()
  let writeError: unknown = null
  const queue = (fn: () => Promise<unknown>) => { writes = writes.then(fn).catch(e => { writeError ??= e }) }

  const writeAnswer = (p: Pending) => {
    const blocks = [...p.blocks]
    const said = blocks.flatMap(b => b.type === 'text' ? [String(b.text ?? '')] : []).join('').trim()
    if (said) lastText = said
    const first = p.wrote === undefined
    p.wrote = blocks.length
    // The day row counted this answer when the row was made; a later frame of it changes only its blocks.
    if (first) queue(async () => { p.rowId = (await addAnswer(c, { content: blocks as never, usage: p.usage as never }, p.model ?? c.agent.model, said, false)).id })
    else queue(() => sys(st).lackeyMessage.update({ where: { id: p.rowId }, data: { content: said, blocks } }))
  }
  const flushAnswer = () => {
    if (!pending) return
    const p = pending
    pending = null
    if (p.wrote !== p.blocks.length) writeAnswer(p)
  }
  const flushResults = () => {
    if (!results.length) return
    const blocks = results
    results = []
    queue(() => addRow(c, { role: 'tool', content: '', blocks }))
  }

  const onMessage = (m: { role: 'assistant' | 'user'; content: unknown[]; id: string | null; model?: string; usage?: Record<string, unknown>; agent?: string }) => {
    // Lackey offers no Agent tool; a subagent's frames are not this thread's messages.
    if (closed || m.agent) return
    if (m.role === 'assistant') {
      if (!pending || pending.id === null || pending.id !== m.id) {
        flushAnswer()
        flushResults()
        pending = { id: m.id, blocks: [], model: m.model ?? null, usage: {} }
      }
      if (m.model) pending.model = m.model
      if (m.usage) pending.usage = m.usage
      for (const raw of m.content as Block[]) {
        if (raw?.type !== 'tool_use') { pending.blocks.push(raw); continue }
        const use: Block = { ...raw, name: strip(raw.name) }
        pending.blocks.push(use)
        unanswered.set(String(use.id), String(use.name))
        emit(st, { type: 'tool.started', userId: c.userId, threadId: c.threadId, toolUseId: use.id, name: use.name, summary: describeCall(String(use.name), use.input) })
      }
      return
    }
    const got = (m.content as Block[]).filter(b => b?.type === 'tool_result')
    if (!got.length) return
    flushAnswer()
    for (const r of got) {
      const id = String(r.tool_use_id)
      const isError = r.is_error === true
      results.push({ type: 'tool_result', tool_use_id: id, content: capResult(contentText(r.content), st.limits.toolResultChars), ...(isError ? { is_error: true } : {}) })
      emit(st, { type: 'tool.finished', userId: c.userId, threadId: c.threadId, toolUseId: id, name: unanswered.get(id) ?? null, ok: !isError })
      unanswered.delete(id)
      const approvalId = byCall.get(id)
      const card = approvalId === undefined ? undefined : cards.get(approvalId)
      if (approvalId !== undefined && card && (card.status === 'approved' || card.status === 'used')) {
        st.dev.held.delete(approvalId)
        const outcome = clean(`${isError ? 'Failed' : 'Done'}: ${contentText(r.content)}`, 300)
        answered.add(approvalId)
        queue(async () => resolved(st, await sys(st).lackeyApproval.update({ where: { id: approvalId }, data: { status: isError ? 'failed' : 'approved', outcome } }) as ApprovalRow))
      }
    }
  }

  /** An approve-class card: an approval row the panel shows as the deployed door's, and the card held open until the person decides. */
  const hold = (request: string, name: string, toolUse: unknown, input: unknown) => {
    // The column needs an id; the CLI's card carried one in every probe.
    const toolUseId = typeof toolUse === 'string' && toolUse ? toolUse : request
    const args = input ?? {}
    // The answer holding the tool_use is still buffered while the card waits, so
    // without it `get` would show the card and no step. Later frames of the same
    // message fold into this row.
    if (pending) writeAnswer(pending)
    queue(async () => {
      if (closed) return
      const row = await sys(st).lackeyApproval.create({
        data: {
          threadId: c.threadId, taskId: null, userId: c.userId, messageId: null, toolUseId, toolName: name,
          args, summary: cardSummary(name, args), costNote: null, status: 'pending',
        },
      }) as ApprovalRow
      const card: HeldCard = {
        key, threadId: c.threadId, toolUseId, name, args, status: 'pending', deciding: false,
        answer: behavior => { if (!session) throw new Error('no session'); session.answer(request, behavior) },
      }
      cards.set(row.id, card)
      byCall.set(toolUseId, row.id)
      requests.set(request, row.id)
      if (!closed) st.dev.held.set(row.id, card)
      emit(st, { type: 'approval.requested', userId: c.userId, threadId: c.threadId, approval: approvalView(row) })
    })
  }

  let ended!: (stopped: boolean) => void
  const end = new Promise<boolean>(r => { ended = r })

  const onEvent = (e: { type: string; [k: string]: unknown }) => {
    if (e.type === 'end') return ended(e.stopped === true)
    if (closed) return
    if (e.type === 'session' && typeof e.id === 'string' && e.id !== sessionId) {
      sessionId = e.id
      const id = e.id
      // Kept the moment it is known: a turn that fails later still leaves a thread the next turn resumes.
      queue(() => sys(st).lackeyThread.update({ where: { id: c.threadId }, data: { claudeSessionId: id } }))
    }
    if (e.type === 'delta' && typeof e.text === 'string')
      emit(st, { type: 'text.delta', userId: c.userId, threadId: c.threadId, text: e.text })
    if (e.type === 'result') result = { ok: e.ok === true, stop: typeof e.stop === 'string' ? e.stop : null }
    if (e.type === 'error' && typeof e.text === 'string') failure ??= e.text
    if (e.type === 'permission' && typeof e.request === 'string') {
      const name = strip(e.tool)
      if (asks.has(name)) return hold(e.request, name, e.toolUse, (e.card as { input?: unknown } | undefined)?.input)
      // Only an approve-class tool is listed and not allowed, so no other card should come.
      try { session?.answer(e.request, 'deny') } catch { /* the request already went */ }
    }
    // The CLI dropped a card the person had not decided: nothing can answer it now.
    if (e.type === 'answered' && e.behavior === 'withdrawn') {
      const id = requests.get(String(e.request))
      const card = id === undefined ? undefined : cards.get(id)
      if (id !== undefined && card?.status === 'pending' && !card.deciding) {
        st.dev.held.delete(id)
        queue(() => expireHeld(st, id))
      }
    }
  }

  const abort = () => session?.end('stopped by the person')
  try {
    try {
      session = new claude.Session({
        cwd:     devCwd(st),
        command: st.dev.command,
        session: sessionId,
        model:   c.agent.model,
        host:    c.agent.name,
        agent:   {
          server:  SERVER,
          url:     `http://127.0.0.1:${app.http.port}${normalizePrefix(app.config.apiPrefix)}${DEV_PATH}`,
          headers: { authorization: `Bearer ${token}` },
          allow:   offered.map(t => t.name),
          system:  systemText(c.agent),
        },
        // A decline reads to the model as the deployed door's decline does.
        deny:      DECLINED_RESULT,
        // The permission event carries a summary line; the approval stores the args themselves.
        card:      ((a: { input?: unknown }) => ({ input: a.input })) as never,
        onEvent:   onEvent as never,
        onMessage,
      })
    } catch (e) {
      console.error('[lackey] the dev door could not start claude', e)
      throw failureOf(null, c.agent.name)
    }
    c.signal.addEventListener('abort', abort, { once: true })
    if (c.signal.aborted) abort()
    else session.send([{ type: 'text', text }, { type: 'text', text: await noteFor(c, context) }])
    await end
  } finally {
    closed = true
    // The token dies with the turn, however it ended, before any row is awaited,
    // and so does every card: a decision after this finds none and is refused.
    st.dev.tokens.delete(key)
    for (const id of cards.keys()) st.dev.held.delete(id)
    c.signal.removeEventListener('abort', abort)
    session?.end()
  }

  flushAnswer()
  // A tool_use left without a result is answered, as the deployed loop's stop does.
  for (const id of unanswered.keys()) results.push({ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Stopped before this call answered; it may have run.' })
  flushResults()
  await writes
  // A card the person never decided, or one whose create was still in flight: the turn that could run it is gone.
  for (const id of cards.keys()) st.dev.held.delete(id)
  for (const [id, card] of cards) if (card.status === 'pending') await expireHeld(st, id).catch(e => { writeError ??= e })
  // Approved, and the turn ended before `claude` made the call: left `approved`, it reads as a call that ran.
  const never = c.signal.aborted ? 'Failed: stopped before it ran.' : 'Failed: the turn ended before it ran.'
  for (const [id, card] of cards) {
    if (card.status !== 'approved' || answered.has(id)) continue
    await sys(st).lackeyApproval.update({ where: { id }, data: { status: 'failed', outcome: never } })
      .then((a: ApprovalRow) => resolved(st, a), (e: unknown) => { writeError ??= e })
  }
  if (writeError) throw writeError

  if (c.signal.aborted) throw stopped()
  const done = result as { ok: boolean; stop: string | null } | null
  if (!done) throw failureOf(failure, c.agent.name)
  if (done.stop === 'error_max_turns') return { status: 'max_steps', text: lastText }
  if (!done.ok) throw failureOf(null, c.agent.name)
  return { status: 'done', text: lastText }
}
