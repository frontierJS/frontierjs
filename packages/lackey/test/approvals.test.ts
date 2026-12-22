// Approvals (step 2.2) over a real app: Junction, mcp, the Lackey tables
// beside a Note model, and the connector's sink. Every decision goes over HTTP
// as the person, so the row policy, the gate and the principal are the real ones.
//
// The sink answers one scripted call per request. Two calls in one assistant
// message are made by `scripted` below, which wraps the conduit's `stream`: the
// request still reaches the sink (so `/_sink/seen` counts it), and the answer
// is the scripted message instead.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createClient } from '@frontierjs/litestone'
import { createApp, createService } from '@frontierjs/junction'
import { createStubAuth } from '@frontierjs/junction/testing'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { auditDatabase } from '../../mcp/test/audit-trail-model.ts'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { lackey, stateOf } from '../src/index.ts'
import { STOPPED_RESULT, TIMEOUT_RESULT, idle, onEvent } from '../src/loop.ts'
import { DECLINED_RESULT, INTERRUPTED_RESULT, MOVED_ON_RESULT, PENDING_RESULT } from '../src/approvals.ts'

const FRAGMENT = readFileSync(join(import.meta.dir, '../db/lackey.lite'), 'utf8')
const APP_MODELS = `
model User {
  id    String  @id @default(uuid())
  email String  @unique
  role  String?
  @@auth
  @@gate(4)
}
model Note {
  id      Int    @id @default(autoincrement())
  ownerId String
  body    String @length(1, 200)
  @@gate(4.4.4.8)
  @@allow(read, ownerId == auth().id)
  @@allow(create, auth() != null)
}
`

const sink = startAnthropicSink()
let app: any
let db:  any
let port: number
const ran: string[] = []
const events: any[] = []
let script: Array<{ name: string; input: object }> | null = null

beforeAll(async () => {
  const dir = tempDir('fjs-lackey-approvals-')
  const schema = `database main { path "${join(dir, 'main.db')}" }\n${auditDatabase(dir)}\n${APP_MODELS}${FRAGMENT}`
  db = await createClient({ schema, encryptionKey: '0'.repeat(64) })
  const conduit: any = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 2_000 } })
  const real = conduit.stream.bind(conduit)
  conduit.stream = (req: any) => script ? scripted(real, req) : real(req)

  app = createApp({ db, auth: createStubAuth({ users: [{ id: 'alice', role: 'member' }, { id: 'bob', role: 'member' }] }), config: { port: 0 }, logLevel: 'silent' })
  app.services.register(createService({ name: 'notes', model: 'Note', methods: ['find', 'get', 'create'] }))
  app.services.register(createService({
    name: 'drafts', model: null,
    methods: [{ method: 'stamp', gate: 4, ai: 'approve' }, { method: 'hang', gate: 4, ai: 'draft' }, { method: 'freeze', gate: 4, ai: 'approve' }],
    // Neither settles, nor reads the signal: the app's own code that a Stop cannot reach.
    hang:   () => new Promise(() => {}),
    freeze: () => new Promise(() => {}),
    stamp: async (ctx: any) => { ran.push(`stamp:${ctx.user?.id}`); return { stamped: true } },
  }))
  app.configure(mcp({ name: 'notes' }))
  app.configure(lackey({ db, name: 'Scout' }))
  app.own('conduit', conduit)
  await app.start()
  port = app.http.port
  onEvent(app, e => { events.push(e) })
  await db.asSystem().note.create({ data: { ownerId: 'alice', body: 'Alice buys milk' } })
})

afterAll(async () => {
  await app?.stop?.()
  sink.stop()
})

/** The scripted assistant message: every call in `script`, in one message. */
async function* scripted(real: (req: any) => AsyncIterable<any>, req: any) {
  const plan = script!
  script = null
  for await (const _ of real(req)) { /* the sink records the request; its answer is replaced */ }
  let sequence = 0
  const chunk = (data: object) => ({ data: { data }, sequence: sequence++, timestamp: Date.now() })
  yield chunk({ type: 'message_start', message: { id: 'msg_scripted', type: 'message', role: 'assistant', model: req.body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
  for (const [index, use] of plan.entries()) {
    yield chunk({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: `toolu_s${Date.now()}_${index}`, name: use.name, input: {} } })
    yield chunk({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(use.input) } })
    yield chunk({ type: 'content_block_stop', index })
  }
  yield chunk({ type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } })
  yield chunk({ type: 'message_stop' })
}

const ctl = {
  reset: () => fetch(`${sink.url}/_sink/reset`, { method: 'POST' }),
  arm:   (what: object) => fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify(what) }),
  sent:  async (): Promise<any[]> => ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as { requests: { path: string, body: string }[] })
    .requests.filter(r => r.path === '/v1/messages').map(r => JSON.parse(r.body)),
}
type Who = 'alice' | 'bob'
async function call(who: Who, method: string, path: string, body?: unknown, custom?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer test-token-${who}` }
  if (custom) headers['x-service-method'] = custom
  const res = await fetch(`http://localhost:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, body: await res.json().catch(() => null) as any }
}
const decide = async (who: Who, verb: 'approve' | 'decline', approvalId: number) => {
  const res = await call(who, 'POST', '/lackey', { approvalId }, verb)
  await idle(app)
  return res
}
const sys = () => db.asSystem()
const approvalsIn = (threadId: number) => sys().lackeyApproval.findMany({ where: { threadId }, orderBy: { id: 'asc' } })
const rowsIn = (threadId: number) => sys().lackeyMessage.findMany({ where: { threadId }, orderBy: { id: 'asc' } })
const trail = async () => (await sys().auditTrail.findMany({ orderBy: { id: 'asc' } })) as Array<{ actorId: string | null, meta: Record<string, any> }>
const resultsOf = (body: any) => body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []).filter((b: any) => b.type === 'tool_result')

/** A turn whose first answer is the given calls; answers once it settles. */
async function park(calls: Array<{ name: string; input?: object }>, threadId?: number) {
  await ctl.reset()
  events.length = 0
  if (calls.length === 1) await ctl.arm({ toolUse: { name: calls[0].name, input: calls[0].input ?? {} } })
  else script = calls.map(c => ({ name: c.name, input: c.input ?? {} }))
  const res = await call('alice', 'POST', '/lackey', { text: 'do it', ...(threadId ? { threadId } : {}) }, 'send')
  expect(res.status).toBe(200)
  await idle(app)
  const id = res.body.thread.id as number
  return { threadId: id, approvals: await approvalsIn(id), rows: await rowsIn(id), sent: await ctl.sent() }
}

const noteCount = async () => (await sys().note.findMany({})).length

describe('approvals', () => {
  test('1. an approve-class call parks: nothing runs, a pending approval, the placeholder, the event, and the turn waits', async () => {
    const notes = await noteCount()
    const before = (await trail()).length
    const { approvals, rows, sent } = await park([{ name: 'notes_create', input: { ownerId: 'alice', body: 'approved note' } }])
    expect(await noteCount()).toBe(notes)
    expect((await trail()).slice(before).filter(r => r.meta.outcome === 'done')).toEqual([])
    expect(approvals).toHaveLength(1)
    expect(approvals[0]).toMatchObject({ status: 'pending', toolName: 'notes_create', args: { ownerId: 'alice', body: 'approved note' }, userId: 'alice', costNote: null, summary: 'Create a note' })
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool'])
    expect(approvals[0].messageId).toBe(rows[2].id)
    expect(rows[2].blocks).toEqual([{ type: 'tool_result', tool_use_id: approvals[0].toolUseId, content: PENDING_RESULT }])
    expect(events.find(e => e.type === 'approval.requested')).toMatchObject({ userId: 'alice', approval: { id: approvals[0].id, status: 'pending' } })
    expect(events.find(e => e.type === 'turn.finished')).toMatchObject({ status: 'waiting' })
    expect(sent).toHaveLength(1)
  })

  test('2. approve runs the stored args as the person, fills the result, and the loop resumes once', async () => {
    const { threadId, approvals } = await park([{ name: 'notes_create', input: { ownerId: 'alice', body: 'approved note' } }])
    const notes = await noteCount()
    const before = (await trail()).length
    const res = await decide('alice', 'approve', approvals[0].id)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ id: approvals[0].id, status: 'approved', toolName: 'notes_create' })
    expect(await noteCount()).toBe(notes + 1)
    const done = (await trail()).slice(before).filter(r => r.meta.tool === 'notes_create')
    expect(done).toEqual([expect.objectContaining({ actorId: 'alice', meta: expect.objectContaining({ via: 'lackey', outcome: 'done' }) })])
    const [a] = await approvalsIn(threadId)
    expect(a.status).toBe('approved')
    expect(a.outcome).toStartWith('Done: ')
    const rows = await rowsIn(threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(rows[2].blocks[0].content).toContain('approved note')
    expect(rows[2].blocks[0].is_error).toBeUndefined()
    const sent = await ctl.sent()
    expect(sent).toHaveLength(2)
    expect(resultsOf(sent[1]).map((b: any) => b.content)).toEqual([rows[2].blocks[0].content])
    expect(events.filter(e => e.type === 'tool.finished').at(-1)).toMatchObject({ ok: true, name: 'notes_create' })
  })

  test('3. an approved call that fails ends failed, with an error result, and the loop resumes', async () => {
    const { threadId, approvals } = await park([{ name: 'notes_create', input: { ownerId: 'alice', body: 'x'.repeat(500) } }])
    const res = await decide('alice', 'approve', approvals[0].id)
    expect(res.status).toBe(200)
    const [a] = await approvalsIn(threadId)
    expect(a.status).toBe('failed')
    expect(a.outcome).toStartWith('Failed: ')
    const rows = await rowsIn(threadId)
    expect(rows[2].blocks[0].is_error).toBe(true)
    expect(rows.at(-1).role).toBe('assistant')
    expect(await ctl.sent()).toHaveLength(2)
  })

  test('4. decline runs nothing, answers with the decline sentence, and the loop resumes', async () => {
    ran.length = 0
    const { threadId, approvals } = await park([{ name: 'drafts_stamp' }])
    const res = await decide('alice', 'decline', approvals[0].id)
    expect(res.body).toMatchObject({ status: 'declined' })
    expect(ran).toEqual([])
    const rows = await rowsIn(threadId)
    expect(rows[2].blocks[0]).toMatchObject({ content: DECLINED_RESULT, is_error: true })
    const sent = await ctl.sent()
    expect(sent).toHaveLength(2)
    expect(resultsOf(sent[1])[0]).toMatchObject({ content: DECLINED_RESULT, is_error: true })
  })

  test('5. two approve-class calls in one message: the loop resumes only after the second decision', async () => {
    ran.length = 0
    const { threadId, approvals, sent } = await park([{ name: 'drafts_stamp' }, { name: 'notes_create', input: { ownerId: 'alice', body: 'second' } }])
    expect(sent).toHaveLength(1)
    expect(approvals.map((a: any) => a.status)).toEqual(['pending', 'pending'])
    await decide('alice', 'approve', approvals[0].id)
    expect(ran).toEqual(['stamp:alice'])
    expect(await ctl.sent()).toHaveLength(1)
    const mid = await call('alice', 'GET', `/lackey/${threadId}`)
    expect(mid.body.messages[1].steps.map((s: any) => s.status)).toEqual(['ok', 'waiting'])
    await decide('alice', 'decline', approvals[1].id)
    const after = await ctl.sent()
    expect(after).toHaveLength(2)
    expect(resultsOf(after[1]).map((b: any) => !!b.is_error)).toEqual([false, true])
  })

  test('6. another person\'s approval is not found, a second decision is a Conflict, and a stale one expires without running', async () => {
    ran.length = 0
    const { threadId, approvals } = await park([{ name: 'drafts_stamp' }])
    expect((await decide('bob', 'approve', approvals[0].id)).status).toBe(404)
    expect((await decide('alice', 'decline', approvals[0].id)).status).toBe(200)
    const again = await decide('alice', 'approve', approvals[0].id)
    expect(again.status).toBe(409)
    expect(again.body.detail ?? JSON.stringify(again.body)).toContain('declined')

    const stale = await park([{ name: 'drafts_stamp' }])
    stateOf(app).limits.approvalTtlMs = -1
    try {
      const res = await decide('alice', 'approve', stale.approvals[0].id)
      expect(res.status).toBe(409)
    } finally {
      stateOf(app).limits.approvalTtlMs = 24 * 60 * 60 * 1000
    }
    expect(ran).toEqual([])
    expect((await approvalsIn(stale.threadId))[0].status).toBe('expired')
    expect((await rowsIn(stale.threadId))[2].blocks[0]).toMatchObject({ content: 'Not run: the approval expired.', is_error: true })
    expect(threadId).not.toBe(stale.threadId)
  })

  test('7. a new message expires the pending approval, and the next request carries the moved-on result', async () => {
    const { threadId, approvals } = await park([{ name: 'drafts_stamp' }])
    await ctl.reset()
    const res = await call('alice', 'POST', '/lackey', { threadId, text: 'never mind' }, 'send')
    expect(res.status).toBe(200)
    await idle(app)
    expect((await approvalsIn(threadId))[0]).toMatchObject({ id: approvals[0].id, status: 'expired' })
    const [next] = await ctl.sent()
    expect(resultsOf(next)[0]).toMatchObject({ content: MOVED_ON_RESULT, is_error: true })
  })

  test('8. a mixed message: the read runs, the approve-class call parks', async () => {
    ran.length = 0
    const { approvals, rows, sent } = await park([{ name: 'notes_find' }, { name: 'drafts_stamp' }])
    expect(sent).toHaveLength(1)
    expect(ran).toEqual([])
    expect(approvals.map((a: any) => a.toolName)).toEqual(['drafts_stamp'])
    expect(rows[2].blocks[0].content).toContain('Alice buys milk')
    expect(rows[2].blocks[1].content).toBe(PENDING_RESULT)
  })

  test('9. get returns the approvals, pending first, and the waiting step', async () => {
    const { threadId, approvals } = await park([{ name: 'drafts_stamp' }])
    const res = await call('alice', 'GET', `/lackey/${threadId}`)
    expect(res.status).toBe(200)
    expect(res.body.approvals).toEqual([{
      id: approvals[0].id, threadId, toolUseId: approvals[0].toolUseId, toolName: 'drafts_stamp', args: {},
      summary: 'drafts: stamp', costNote: null, status: 'pending', outcome: null, createdAt: approvals[0].createdAt, decidedAt: null,
    }])
    const step = res.body.messages[1].steps[0]
    expect(step.status).toBe('waiting')
    expect(step.result).toBeUndefined()
    expect((await call('bob', 'GET', `/lackey/${threadId}`)).status).toBe(404)
  })

  test('10. no request built in this file ever carried the placeholder', async () => {
    // Every earlier test reset the sink; this one reruns the longest path and reads all of it.
    const { approvals } = await park([{ name: 'drafts_stamp' }, { name: 'drafts_stamp' }])
    await decide('alice', 'approve', approvals[0].id)
    await decide('alice', 'approve', approvals[1].id)
    const sent = await ctl.sent()
    expect(sent).toHaveLength(2)
    expect(JSON.stringify(sent)).not.toContain(PENDING_RESULT)
  })
})

/** Poll until true, or fail naming what never came. */
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 3_000) {
  const end = Date.now() + ms
  while (!await ok()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

/** Shrunk limits for one test, put back however it ends. */
async function withLimits(over: Record<string, number>, run: () => Promise<void>) {
  const { limits } = stateOf(app)
  const was = { ...limits }
  Object.assign(limits, over)
  try { await run() } finally { Object.assign(limits, was) }
}

const sendAs = (who: Who, body: object) => call(who, 'POST', '/lackey', body, 'send')

/** Start a turn that sits in `drafts.hang`; answers its thread. */
async function hung(who: Who = 'alice') {
  await ctl.reset()
  await ctl.arm({ toolUse: { name: 'drafts_hang', input: {} } })
  events.length = 0
  const res = await sendAs(who, { text: 'hang' })
  expect(res.status).toBe(200)
  await until('the hung call starts', () => events.some(e => e.type === 'tool.started' && e.threadId === res.body.thread.id))
  return res.body.thread.id as number
}

describe('a call that never answers', () => {
  test('11. Stop frees the thread, the call is answered as maybe run, and the next message works', () => withLimits({ stopGraceMs: 50 }, async () => {
    const id = await hung()
    await call('alice', 'POST', '/lackey', { threadId: id }, 'stop')
    await until('the thread is free', () => !stateOf(app).turns.has(id))
    const rows = await rowsIn(id)
    expect(rows[2].blocks[0]).toMatchObject({ content: STOPPED_RESULT, is_error: true })
    expect(rows.at(-1)).toMatchObject({ role: 'systemNote', content: 'Stopped.' })
    await ctl.reset()
    expect((await sendAs('alice', { threadId: id, text: 'still there?' })).status).toBe(200)
    await idle(app)
    expect((await rowsIn(id)).at(-1).role).toBe('assistant')
  }))

  test('12. with nobody pressing Stop, the time limit answers it and the turn goes on', () => withLimits({ toolCallMs: 50 }, async () => {
    const id = await hung()
    await until('the turn ends', () => !stateOf(app).turns.has(id))
    const rows = await rowsIn(id)
    expect(rows[2].blocks[0]).toMatchObject({ content: TIMEOUT_RESULT, is_error: true })
    expect(rows.at(-1).role).toBe('assistant')
  }))

  test('13. an approved one that is stopped never says it failed', () => withLimits({ stopGraceMs: 50 }, async () => {
    const { threadId, approvals } = await park([{ name: 'drafts_freeze' }])
    expect((await call('alice', 'POST', '/lackey', { approvalId: approvals[0].id }, 'approve')).status).toBe(200)
    await call('alice', 'POST', '/lackey', { threadId }, 'stop')
    await idle(app)
    expect((await approvalsIn(threadId))[0]).toMatchObject({ status: 'failed', outcome: STOPPED_RESULT })
    expect((await rowsIn(threadId))[2].blocks[0].content).toBe(STOPPED_RESULT)
  }))

  test('14. removing a thread waits for its own turn, not for another person\'s', () => withLimits({ stopGraceMs: 50 }, async () => {
    const other = await hung('bob')
    const id = await hung()
    expect((await call('alice', 'DELETE', `/lackey/${id}`)).status).toBe(200)
    expect(stateOf(app).turns.has(other)).toBe(true)
    await call('bob', 'POST', '/lackey', { threadId: other }, 'stop')
    await idle(app)
  }))
})

describe('an approved call the process died in', () => {
  /** The rows a crash leaves: approved, no outcome, the placeholder standing. */
  const crash = (id: number) => sys().lackeyApproval.update({ where: { id }, data: { status: 'approved', decidedAt: new Date().toISOString() } })

  test('15. the next message tells the model it may have run, never the placeholder', async () => {
    const { threadId, approvals } = await park([{ name: 'drafts_stamp' }])
    await crash(approvals[0].id)
    await ctl.reset()
    expect((await sendAs('alice', { threadId, text: 'well?' })).status).toBe(200)
    await idle(app)
    expect((await approvalsIn(threadId))[0]).toMatchObject({ status: 'failed', outcome: INTERRUPTED_RESULT })
    const [next] = await ctl.sent()
    expect(resultsOf(next)[0]).toMatchObject({ content: INTERRUPTED_RESULT, is_error: true })
    expect(JSON.stringify(next)).not.toContain(PENDING_RESULT)
  })

  test('16. get answers it, and leaves one still running alone', () => withLimits({ stopGraceMs: 50 }, async () => {
    const dead = await park([{ name: 'drafts_stamp' }])
    await crash(dead.approvals[0].id)
    const seen = await call('alice', 'GET', `/lackey/${dead.threadId}`)
    expect(seen.body.approvals[0]).toMatchObject({ status: 'failed', outcome: INTERRUPTED_RESULT })
    expect(seen.body.messages[1].steps[0].status).toBe('error')

    const live = await park([{ name: 'drafts_freeze' }])
    await call('alice', 'POST', '/lackey', { approvalId: live.approvals[0].id }, 'approve')
    expect((await call('alice', 'GET', `/lackey/${live.threadId}`)).body.approvals[0]).toMatchObject({ status: 'approved', outcome: null })
    await call('alice', 'POST', '/lackey', { threadId: live.threadId }, 'stop')
    await idle(app)
  }))

  test('17. deciding the other card of the message still resumes the loop', async () => {
    const { approvals } = await park([{ name: 'drafts_stamp' }, { name: 'drafts_stamp' }])
    await crash(approvals[0].id)
    await decide('alice', 'approve', approvals[1].id)
    const sent = await ctl.sent()
    expect(sent).toHaveLength(2)
    expect(resultsOf(sent[1]).map((b: any) => !!b.is_error)).toEqual([true, false])
  })
})

describe('turns one person runs at once', () => {
  test('18. sends past the limit are a 429 that writes no thread, another person is not held up, and the slots come back', () => withLimits({ activeTurns: 2, stopGraceMs: 50 }, async () => {
    // Every turn hangs, so none finishes and frees a slot while the rest arrive.
    const real = stateOf(app).tools.list
    stateOf(app).tools.list = () => new Promise(() => {})
    const threads = async (userId: string) => (await sys().lackeyThread.findMany({ where: { userId } })).length
    const before = await threads('alice')
    const { slots, turns, inflight } = stateOf(app)
    try {
      const sent = await Promise.all(Array.from({ length: 12 }, () => sendAs('alice', { text: 'go' })))
      expect(sent.filter(r => r.status === 200)).toHaveLength(2)
      expect(sent.filter(r => r.status === 429)).toHaveLength(10)
      expect(await threads('alice')).toBe(before + 2)
      expect((await sendAs('bob', { text: 'go' })).status).toBe(200)
    } finally {
      stateOf(app).tools.list = real
      // A list that never answers is the test's own device, so its turns are dropped by hand.
      slots.clear(); turns.clear(); inflight.clear()
    }
  }))

  test('19. an approval is refused at the limit and stays pending, and a refused or finished turn gives its slot back', () => withLimits({ activeTurns: 1, stopGraceMs: 50 }, async () => {
    const { threadId, approvals } = await park([{ name: 'drafts_stamp' }])
    const busy = await hung()
    expect((await call('alice', 'POST', '/lackey', { approvalId: approvals[0].id }, 'approve')).status).toBe(429)
    expect((await approvalsIn(threadId))[0].status).toBe('pending')
    await call('alice', 'POST', '/lackey', { threadId: busy }, 'stop')
    await idle(app)
    expect(stateOf(app).slots.size).toBe(0)
    expect((await decide('alice', 'approve', approvals[0].id)).status).toBe(200)
    expect(stateOf(app).slots.size).toBe(0)
  }))
})
