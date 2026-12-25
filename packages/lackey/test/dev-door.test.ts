// The dev door over a real app: Junction, mcp and a Litestone client, NO
// Anthropic conduit, and a FAKE `claude` the state's `dev.command` points at.
// The fake reads its --mcp-config, POSTs a real JSON-RPC `tools/call` to the
// URL there with the header there, and prints stream-json frames the way the
// CLI does: one frame per content block, frames of a message sharing its id.
//
// A second app over the same db HAS the sink conduit, so the same conversation
// through the deployed loop gives the rows and events the dev turn is held to,
// and a dev thread can be sent down the deployed path. A third is configured
// under NODE_ENV=production. The real `claude` is never run.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createClient } from '@frontierjs/litestone'
import { createApp, createService, delegateOf, normalizePrefix } from '@frontierjs/junction'
import { createStubAuth } from '@frontierjs/junction/testing'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { auditDatabase } from '../../mcp/test/audit-trail-model.ts'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lackey, stateOf } from '../src/index.ts'
import { isBusy, onEvent, startTurn, stop } from '../src/loop.ts'
import { DECLINED_RESULT } from '../src/approvals.ts'
import { cardSummary, describeCall, renderRows } from '../src/render.ts'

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
  body    String
  @@gate(4.4.4.8)
  @@allow(read, ownerId == auth().id)
}
`
const ALICE = { id: 'alice', role: 'member' }
const BOB   = { id: 'bob', role: 'member' }

const dir   = tempDir('fjs-lackey-dev-')
const fake  = join(dir, 'claude')
const calls = join(dir, 'calls.jsonl')
const seen  = join(dir, 'config.json')
// A Claude session id is a UUID; sessionArgv drops anything else from --resume.
const SID   = '0b9c2f6e-4d1a-4c3b-9f8e-7a6d5c4b3a21'

// CALL <tool> <json> calls a tool and answers; SLOW waits before calling; anything else just answers.
// ASK first sends a can_use_tool for the call, the way the CLI does for a tool
// not in --allowedTools, and calls only on an allow; LATE then waits before the
// call and again after its result, so a test can act on the live bearer.
writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const argv = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + '\\n')
const cfg = JSON.parse(fs.readFileSync(argv[argv.indexOf('--mcp-config') + 1], 'utf8'))
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(cfg))
const server = cfg.mcpServers.app
const resumed = argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : ${JSON.stringify(SID)}
const usage = { input_tokens: 20, output_tokens: 6 }
const say = (id, text) => {
  out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } })
  out({ type: 'assistant', parent_tool_use_id: null, message: { id, model: 'claude-dev', usage, content: [{ type: 'text', text }] } })
}
const answers = new Map()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
require('readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_response') return answers.get(m.response.request_id)?.(m.response.response)
  if (m.type === 'control_request') return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
  if (m.type !== 'user') return
  const text = m.message.content.map((b) => b.text).join('\\n')
  out({ type: 'system', subtype: 'init', session_id: resumed, model: 'claude-dev', permissionMode: 'default', slash_commands: [] })
  const call = /^CALL (\\S+) (\\{.*\\})/m.exec(text)
  if (call) {
    say('msg-1', 'Looking.')
    const use = { type: 'tool_use', id: 'toolu-1', name: 'mcp__app__' + call[1], input: JSON.parse(call[2]) }
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-1', model: 'claude-dev', usage, content: [use] } })
    if (text.includes('SLOW')) await new Promise((r) => setTimeout(r, 3000))
    if (text.includes('ASK')) {
      out({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: use.name, input: use.input, tool_use_id: use.id, permission_suggestions: [] } })
      const d = await new Promise((r) => answers.set('perm-1', r))
      if (d.behavior !== 'allow') {
        out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-1', is_error: true, content: d.message }] } })
        say('msg-2', 'I did not stamp it.')
        return out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 })
      }
      if (text.includes('LATE')) await sleep(800)
    }
    const res = await fetch(server.url, {
      method: 'POST',
      headers: { ...server.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: call[1], arguments: use.input } }),
    })
    const body = await res.json().catch(() => null)
    const failed = !body || !!body.error || !!body.result?.isError
    const said = body?.error?.message ?? (body?.result?.content ?? []).map((b) => b.text).join('\\n') ?? ''
    out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-1', ...(failed ? { is_error: true } : {}), content: [{ type: 'text', text: said || String(res.status) }] }] } })
    if (text.includes('LATE')) await sleep(800)
  }
  say('msg-2', 'Done.')
  out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2, total_cost_usd: 0.0123 })
})
`)
chmodSync(fake, 0o755)

const sink = startAnthropicSink()
let db: any, dev: any, keyed: any, prod: any, narrowed: any, masking: any, botty: any
let bots: Array<{ id: string; name: string; narrow?: (t: { service: string }) => boolean }> = []
const as: unknown[] = []
const ran: string[] = []
const devTypes = new Set<string>()
const keyedTypes = new Set<string>()

function build(conduit: unknown, narrow?: (tool: { service: string }) => boolean, mask?: (result: unknown) => unknown, withBots = false) {
  const app: any = createApp({ db, auth: createStubAuth({ users: [ALICE, BOB, { id: 'bot-penny', kind: 'bot', role: 'member' }, { id: 'bot-rook', kind: 'bot', verifiedAt: null }] as never }), config: { port: 0 }, logLevel: 'silent' })
  app.services.register(createService({ name: 'notes', model: 'Note', methods: ['find', 'get'] }))
  app.services.register(createService({
    name: 'drafts', model: null,
    methods: [{ method: 'stamp', gate: 4, ai: 'approve' }],
    stamp: async (ctx: any) => { ran.push('stamp'); as.push(delegateOf(ctx.user)?.id ?? null); return { ok: true } },
  }))
  app.configure(mcp({ name: 'notes' }))
  app.configure(lackey({ db, name: 'Scout', ...(narrow ? { narrow } : {}), ...(mask ? { mask } : {}), ...(withBots ? { bots: () => bots } : {}) }))
  if (conduit) app.own('conduit', conduit)
  return app
}

beforeAll(async () => {
  const schema = `database main { path "${join(dir, 'main.db')}" }\n${auditDatabase(dir)}\n${APP_MODELS}${FRAGMENT}`
  db = await createClient({ schema, encryptionKey: '0'.repeat(64) })
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 2_000 } })

  dev   = build(null)
  // Lackey offers no notes here (`FJS-4765`); the app's /mcp route still does.
  narrowed = build(null, t => t.service !== 'notes')
  masking = build(null, undefined, r => JSON.parse(JSON.stringify(r).replaceAll('milk', '[masked]')))
  botty = build(null, undefined, undefined, true)
  keyed = build(conduit)
  const was = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try { prod = build(null) } finally { process.env.NODE_ENV = was }
  for (const app of [dev, keyed, prod, narrowed, masking, botty]) {
    await app.start()
    Object.assign(stateOf(app).dev, { command: fake, cwd: dir })
  }
  onEvent(dev,   e => { devTypes.add(e.type) })
  onEvent(keyed, e => { keyedTypes.add(e.type) })
  await db.asSystem().note.create({ data: { ownerId: 'alice', body: 'Alice buys milk' } })
  await db.asSystem().note.create({ data: { ownerId: 'bob',   body: 'Bob keeps a secret plan' } })
})

afterAll(async () => {
  for (const app of [dev, keyed, prod, narrowed, masking, botty]) await app?.stop?.()
  sink.stop()
})

const rowsIn  = (threadId: number): Promise<any[]> => db.asSystem().lackeyMessage.findMany({ where: { threadId }, orderBy: { id: 'asc' } })
const threadOf = (id: number) => db.asSystem().lackeyThread.findFirst({ where: { id } })
const trail   = async () => (await db.asSystem().auditTrail.findMany({ orderBy: { id: 'asc' } })) as Array<{ actorId: string | null, meta: Record<string, any> }>
const argvs   = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]) : []
const routeOf = (app: any) => `http://127.0.0.1:${app.http.port}${normalizePrefix(app.config.apiPrefix)}/lackey-dev/mcp`
const lastBearer = () => (JSON.parse(readFileSync(seen, 'utf8')).mcpServers.app.headers.authorization as string)
const probe = (url: string, authorization?: string) => fetch(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization ? { authorization } : {}) },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
})
/** The columns a row sets, which is its shape here: the values differ between the doors. */
const shape = (r: Record<string, unknown>) => ({
  role:    r.role,
  blocks:  (r.blocks as Array<{ type: string }> | null)?.map(b => b.type) ?? null,
  columns: Object.keys(r).filter(k => r[k] !== null && !['id', 'createdAt', 'updatedAt', 'costMicros'].includes(k)).sort(),
})

let devThread = 0

describe('the dev door', () => {
  test('1. a turn with no key runs through claude, calls the tool as the person, and writes the deployed rows', async () => {
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL notes_find {}' })
    const end  = await turn.done
    devThread  = turn.threadId
    expect(end).toEqual({ status: 'done', text: 'Done.' })

    const rows = await rowsIn(turn.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    // Two frames of msg-1 are one row, the tool's name without the mcp__app__ prefix.
    expect(rows[1].blocks.map((b: any) => b.type)).toEqual(['text', 'tool_use'])
    expect(rows[1].blocks[1]).toMatchObject({ type: 'tool_use', id: 'toolu-1', name: 'notes_find' })
    expect(rows[1]).toMatchObject({ model: 'claude-dev', tokensIn: 20, tokensOut: 6, costMicros: null })
    expect(rows[2].blocks).toHaveLength(1)
    expect(rows[2].blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu-1' })
    expect(rows[2].blocks[0].is_error).toBeUndefined()
    expect(rows[2].blocks[0].content).toContain('Alice buys milk')
    expect(rows[2].blocks[0].content).not.toContain('Bob')
    expect(rows[3]).toMatchObject({ role: 'assistant', content: 'Done.' })

    expect((await trail()).filter(r => r.meta.tool === 'notes_find').at(-1)).toMatchObject({ actorId: 'alice', meta: { via: 'lackey', outcome: 'done' } })
    expect((await threadOf(turn.threadId)).claudeSessionId).toBe(SID)

    const argv = argvs().at(-1)!
    expect(argv).not.toContain('--resume')
    expect(argv[argv.indexOf('--allowedTools') + 1]).toContain('mcp__app__notes_find')
    expect(argv.join(' ')).not.toContain('drafts_stamp')
  })

  test('2. the same conversation through the deployed loop has the same row shapes and event types', async () => {
    await fetch(`${sink.url}/_sink/reset`, { method: 'POST' })
    await fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify({ toolUse: { name: 'notes_find', input: {} } }) })
    const turn = await startTurn(keyed, { user: ALICE, text: 'call notes_find' })
    expect((await turn.done).status).toBe('done')
    const deployed = (await rowsIn(turn.threadId)).map(shape)
    const viaDev   = (await rowsIn(devThread)).map(shape)
    expect(viaDev.map(r => r.role)).toEqual(deployed.map(r => r.role))
    expect(viaDev.map(r => r.columns)).toEqual(deployed.map(r => r.columns))
    expect(viaDev[2].blocks).toEqual(deployed[2].blocks)
    expect(viaDev[1].blocks).toContain('tool_use')
    expect([...devTypes].sort()).toEqual([...keyedTypes].sort())
  })

  test('3. renderRows renders the dev thread with no special case', async () => {
    const out = renderRows(await rowsIn(devThread), false)
    expect(out.map(r => r.role)).toEqual(['user', 'assistant', 'assistant'])
    const first = out[1] as Extract<typeof out[number], { role: 'assistant' }>
    expect(first.steps).toEqual([expect.objectContaining({ toolUseId: 'toolu-1', name: 'notes_find', status: 'ok', summary: 'Searching notes' })])
  })

  test('4. the next turn resumes the Claude session kept on the thread', async () => {
    const end = await (await startTurn(dev, { user: ALICE, threadId: devThread, text: 'thanks' })).done
    expect(end.status).toBe('done')
    const argv = argvs().at(-1)!
    expect(argv[argv.indexOf('--resume') + 1]).toBe(SID)
  })

  test('5. the route answers only a live turn\'s bearer, and its token dies with the turn', async () => {
    expect((await probe(routeOf(dev))).status).toBe(401)
    expect((await probe(routeOf(dev), 'Bearer not-a-token')).status).toBe(401)
    expect((await probe(routeOf(dev), lastBearer())).status).toBe(401)
    expect(stateOf(dev).dev.tokens.size).toBe(0)
  })

  test('6. a forged call to an approve-class tool on the live bearer is refused and leaves the refused row', async () => {
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL drafts_stamp {}' })
    expect((await turn.done).status).toBe('done')
    expect(ran).not.toContain('stamp')
    expect((await rowsIn(turn.threadId))[2].blocks[0].is_error).toBe(true)
    expect((await trail()).filter(r => r.meta.tool === 'drafts_stamp').at(-1)).toMatchObject({ actorId: 'alice', meta: { outcome: 'refused', withheld: 'accept', via: 'lackey' } })
  })

  test('7. in production the turn is not_configured, nothing is spawned, and the route is not mounted', async () => {
    expect((await probe(routeOf(prod), lastBearer())).status).toBe(404)
    const before = argvs().length
    const was = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    try {
      await expect(startTurn(prod, { user: ALICE, text: 'CALL notes_find {}' })).rejects.toMatchObject({ kind: 'not_configured' })
      await expect(startTurn(dev,  { user: ALICE, text: 'CALL notes_find {}' })).rejects.toMatchObject({ kind: 'not_configured' })
    } finally { process.env.NODE_ENV = was }
    expect(argvs().length).toBe(before)
  })

  test('8. each door refuses the other\'s thread before a request or a process', async () => {
    await fetch(`${sink.url}/_sink/reset`, { method: 'POST' })
    const before = (await rowsIn(devThread)).length
    await expect(startTurn(keyed, { user: ALICE, threadId: devThread, text: 'hello' })).rejects.toMatchObject({ kind: 'bad_request' })
    const sent = ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as { requests: unknown[] }).requests
    expect(sent).toHaveLength(0)
    expect((await rowsIn(devThread)).length).toBe(before)

    const deployed = await db.asSystem().lackeyThread.findFirst({ where: { userId: 'alice', claudeSessionId: null }, orderBy: { id: 'desc' } })
    const spawned = argvs().length
    await expect(startTurn(dev, { user: ALICE, threadId: deployed.id, text: 'hello' })).rejects.toMatchObject({ kind: 'bad_request' })
    expect(argvs().length).toBe(spawned)
  })

  test('9. a stop during a tool call answers the call, writes the note, and kills the token', async () => {
    let started!: () => void
    const running = new Promise<void>(r => { started = r })
    const off  = onEvent(dev, e => { if (e.type === 'tool.started') started() })
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL notes_find {} SLOW' })
    await running
    off()
    expect(stateOf(dev).dev.tokens.size).toBe(1)
    stop(dev, turn.threadId)
    expect((await turn.done).status).toBe('stopped')
    expect(stateOf(dev).dev.tokens.size).toBe(0)
    expect((await probe(routeOf(dev), lastBearer())).status).toBe(401)

    const rows = await rowsIn(turn.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'systemNote'])
    expect(rows[2].blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'toolu-1', is_error: true })
    expect(renderRows(rows, false)[1]).toMatchObject({ steps: [{ status: 'error' }] })
  })

  test('10. claude missing from PATH is a sentence for the person, not a crash', async () => {
    stateOf(dev).dev.command = join(dir, 'no-such-claude')
    try {
      const end = await (await startTurn(dev, { user: ALICE, text: 'hello' })).done
      expect(end.status).toBe('failed')
      expect(end.error?.message).toContain('not installed')
    } finally { stateOf(dev).dev.command = fake }
  })

  test('11. an app whose conduit holds no Anthropic target still takes the dev door', async () => {
    const other = build(createConduit({ credentials: createStaticResolver({}), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 }))
    await other.start()
    try {
      Object.assign(stateOf(other).dev, { command: fake, cwd: dir })
      const turn = await startTurn(other, { user: ALICE, text: 'hello' })
      expect((await turn.done).status).toBe('done')
      expect((await threadOf(turn.threadId)).claudeSessionId).toBe(SID)
    } finally { await other.stop() }
  })
})

const next = (app: any, type: string, match: (e: any) => boolean = () => true) => new Promise<any>(resolve => {
  const off = onEvent(app, e => { if (e.type === type && match(e)) { off(); resolve(e) } })
})
async function http(who: 'alice' | 'bob', method: string, path: string, body?: unknown, custom?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer test-token-${who}` }
  if (custom) headers['x-service-method'] = custom
  const res = await fetch(`http://localhost:${dev.http.port}${normalizePrefix(dev.config.apiPrefix)}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, body: await res.json().catch(() => null) as any }
}
const decideAs = (who: 'alice' | 'bob', verb: 'approve' | 'decline', approvalId: number) => http(who, 'POST', '/lackey', { approvalId }, verb)
const approvalRow = (id: number) => db.asSystem().lackeyApproval.findFirst({ where: { id } })
const stamps  = () => ran.filter(r => r === 'stamp').length
const refused = async () => (await trail()).filter(r => r.meta.tool === 'drafts_stamp' && r.meta.outcome === 'refused').length
const forge = (authorization: string, args: object) => fetch(routeOf(dev), {
  method: 'POST',
  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization },
  body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'drafts_stamp', arguments: args } }),
})

describe('approvals through the dev door', () => {
  let held: { threadId: number; done: Promise<any>; approval: any }

  test('12. an approve-class call is held as the deployed card: nothing ran, the thread busy', async () => {
    const ranBefore = stamps()
    const requested = next(dev, 'approval.requested')
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL drafts_stamp {"data":{"n":1}} ASK' })
    const { approval } = await requested
    held = { threadId: turn.threadId, done: turn.done, approval }
    expect(approval).toMatchObject({ threadId: turn.threadId, toolUseId: 'toolu-1', toolName: 'drafts_stamp', args: { data: { n: 1 } }, summary: 'drafts: stamp', costNote: null, status: 'pending', outcome: null })
    expect(await approvalRow(approval.id)).toMatchObject({ userId: 'alice', messageId: null, taskId: null })
    expect(stamps()).toBe(ranBefore)
    expect(isBusy(dev, turn.threadId)).toBe(true)
    expect(stateOf(dev).dev.held.size).toBe(1)
    const argv = argvs().at(-1)!
    expect(argv[argv.indexOf('--allowedTools') + 1]).not.toContain('drafts_stamp')
    // The panel's read has the same view the event carried.
    const got = await http('alice', 'GET', `/lackey/${turn.threadId}`)
    expect(got.body.approvals).toEqual([approval])
    expect(got.body.busy).toBe(true)
    // The answer asking for the call is written while the card waits, so the panel draws the step it is about.
    expect(got.body.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'Looking.', steps: [{ toolUseId: 'toolu-1', status: 'waiting' }] })
  })

  test('13. approve: the call runs once as the person, the approval ends approved with its outcome, the rows have the deployed shape', async () => {
    const ranBefore = stamps()
    const resolvedFor = (status: string) => next(dev, 'approval.resolved', e => e.approval.id === held.approval.id && e.approval.status === status && e.approval.outcome !== null)
    const outcome = resolvedFor('approved')
    const res = await decideAs('alice', 'approve', held.approval.id)
    expect(res.status).toBeLessThan(300)
    expect(res.body).toMatchObject({ id: held.approval.id, status: 'approved' })
    expect(await held.done).toEqual({ status: 'done', text: 'Done.' })
    expect((await outcome).approval.outcome).toStartWith('Done:')
    expect(stamps() - ranBefore).toBe(1)
    expect((await trail()).filter(r => r.meta.tool === 'drafts_stamp').at(-1)).toMatchObject({ actorId: 'alice', meta: { via: 'lackey', outcome: 'done' } })
    expect(await approvalRow(held.approval.id)).toMatchObject({ status: 'approved' })
    expect(stateOf(dev).dev.held.size).toBe(0)
    expect(stateOf(dev).dev.tokens.size).toBe(0)
    const rows = (await rowsIn(held.threadId)).map(shape)
    // The first turn of test 1's thread: user, the call, its result, the answer.
    expect(rows.map(r => r.columns)).toEqual((await rowsIn(devThread)).slice(0, 4).map(shape).map(r => r.columns))
    expect((await rowsIn(held.threadId))[2].blocks[0].is_error).toBeUndefined()
  })

  test('14. a second decision is a Conflict, and another person\'s is not found', async () => {
    expect((await decideAs('alice', 'decline', held.approval.id)).status).toBe(409)
    expect((await decideAs('bob', 'approve', held.approval.id)).status).toBe(404)
  })

  test('15. decline: nothing ran, the approval is declined, the turn finishes with the model\'s text', async () => {
    const ranBefore = stamps()
    const requested = next(dev, 'approval.requested')
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL drafts_stamp {"data":{"n":2}} ASK' })
    const { approval } = await requested
    const res = await decideAs('alice', 'decline', approval.id)
    expect(res.body).toMatchObject({ status: 'declined' })
    expect(await turn.done).toEqual({ status: 'done', text: 'I did not stamp it.' })
    expect(stamps()).toBe(ranBefore)
    expect(await approvalRow(approval.id)).toMatchObject({ status: 'declined', outcome: null })
    const rows = await rowsIn(turn.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(rows[2].blocks[0]).toMatchObject({ tool_use_id: 'toolu-1', is_error: true, content: DECLINED_RESULT })
  })

  // The call with no approval at all on a live bearer is test 6.
  test('16. the route is the boundary: a pending, a different-args and a replayed call are each refused; only the approved one ran', async () => {
    const ranBefore = stamps()
    const refusedBefore = await refused()
    const requested = next(dev, 'approval.requested')
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL drafts_stamp {"data":{"n":3}} ASK LATE' })
    const { approval } = await requested
    const bearer = lastBearer()
    await forge(bearer, { data: { n: 3 } })
    expect(stamps()).toBe(ranBefore)
    const finished = next(dev, 'tool.finished', e => e.threadId === turn.threadId)
    expect((await decideAs('alice', 'approve', approval.id)).status).toBeLessThan(300)
    // The fake waits before its own call: this one is approved in name, not in args.
    await forge(bearer, { data: { n: 4 } })
    expect((await finished).ok).toBe(true)
    await forge(bearer, { data: { n: 3 } })
    expect((await turn.done).status).toBe('done')
    expect(stamps() - ranBefore).toBe(1)
    expect((await refused()) - refusedBefore).toBe(3)
    expect((await approvalRow(approval.id)).outcome).toStartWith('Done:')
  })

  test('16b. lackey({ narrow }) holds at the route: claude is not offered the tool, and its call on the live bearer is refused with the row', async () => {
    const before = (await trail()).length
    const turn = await startTurn(narrowed, { user: ALICE, text: 'CALL notes_find {}' })
    expect((await turn.done).status).toBe('done')
    const argv = argvs().at(-1)!
    expect(argv[argv.indexOf('--allowedTools') + 1]).not.toContain('notes_find')
    expect((await rowsIn(turn.threadId))[2].blocks[0].is_error).toBe(true)
    expect((await trail()).slice(before)).toEqual([expect.objectContaining({ actorId: 'alice', meta: expect.objectContaining({ tool: 'notes_find', outcome: 'refused', withheld: 'caller', via: 'lackey' }) })])
    // The pair: the app's own /mcp route is not narrowed with it.
    const res = await fetch(`http://127.0.0.1:${narrowed.http.port}${normalizePrefix(narrowed.config.apiPrefix)}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer test-token-alice' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    expect((await res.json() as any).result.tools.map((t: { name: string }) => t.name)).toContain('notes_find')
  })

  test('16c. lackey({ mask }) holds at the route: what claude is answered, and the row the thread keeps, are masked', async () => {
    const turn = await startTurn(masking, { user: ALICE, text: 'CALL notes_find {}' })
    expect((await turn.done).status).toBe('done')
    const rows = JSON.stringify(await rowsIn(turn.threadId))
    expect(rows).toContain('Alice buys [masked]')
    expect(rows).not.toContain('milk')
  })

  test('17. a stop while the card is held expires it, kills the bearer, and leaves consistent rows', async () => {
    const requested = next(dev, 'approval.requested')
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL drafts_stamp {"data":{"n":5}} ASK' })
    const { approval } = await requested
    const bearer = lastBearer()
    const expired = next(dev, 'approval.resolved', e => e.approval.id === approval.id)
    stop(dev, turn.threadId)
    expect((await turn.done).status).toBe('stopped')
    expect((await expired).approval.status).toBe('expired')
    expect(await approvalRow(approval.id)).toMatchObject({ status: 'expired' })
    expect(stateOf(dev).dev.held.size).toBe(0)
    expect(stateOf(dev).dev.tokens.size).toBe(0)
    expect((await probe(routeOf(dev), bearer)).status).toBe(401)
    const rows = await rowsIn(turn.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'systemNote'])
    expect(rows[2].blocks[0]).toMatchObject({ tool_use_id: 'toolu-1', is_error: true })
    expect(renderRows(rows, false)[1]).toMatchObject({ steps: [{ status: 'error' }] })
    expect((await decideAs('alice', 'approve', approval.id)).status).toBe(409)
  })

  test('17b. approved, then stopped before the call ran: the approval is failed, never approved', async () => {
    const requested = next(dev, 'approval.requested')
    const turn = await startTurn(dev, { user: ALICE, text: 'CALL drafts_stamp {"data":{"n":6}} ASK LATE' })
    const { approval } = await requested
    const ranBefore = stamps()
    expect((await decideAs('alice', 'approve', approval.id)).status).toBeLessThan(300)
    const failed = next(dev, 'approval.resolved', e => e.approval.id === approval.id && e.approval.status === 'failed')
    stop(dev, turn.threadId)
    expect((await turn.done).status).toBe('stopped')
    expect((await failed).approval.outcome).toBe('Failed: stopped before it ran.')
    expect(await approvalRow(approval.id)).toMatchObject({ status: 'failed', outcome: 'Failed: stopped before it ran.' })
    expect(stamps()).toBe(ranBefore)
    // One assistant row: the early write took the later frames of the same message.
    expect((await rowsIn(turn.threadId)).map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'systemNote'])
  })

  test('18. a pending dev approval with no held card (a restart) is expired by a decision and by the read', async () => {
    const orphan = () => db.asSystem().lackeyApproval.create({ data: {
      threadId: devThread, taskId: null, userId: 'alice', messageId: null, toolUseId: 'toolu-lost', toolName: 'drafts_stamp',
      args: {}, summary: 'drafts: stamp', costNote: null, status: 'pending',
    } })
    const a = await orphan()
    const res = await decideAs('alice', 'approve', a.id)
    expect(res.status).toBe(409)
    expect(JSON.stringify(res.body)).toContain('restarted')
    expect(await approvalRow(a.id)).toMatchObject({ status: 'expired' })
    const b = await orphan()
    const got = await http('alice', 'GET', `/lackey/${devThread}`)
    expect(got.body.approvals.find((x: any) => x.id === b.id)).toMatchObject({ status: 'expired' })
  })

  test('19. the card reads as an order, in both doors', () => {
    expect(cardSummary('notes_create', { data: { body: 'x' } })).toBe('Create a note')
    expect(cardSummary('notes_patch', { id: 12, data: {} })).toBe('Update note #12')
    expect(cardSummary('notes_publish', { id: 12 })).toBe('notes: publish #12')
    expect(describeCall('taskGroups_get', { id: 5 })).toBe('Reading task groups #5')
    expect(describeCall('oldNotes_tables', {})).toBe('Using old notes')
    expect(cardSummary('productVariants_remove', { id: 3 })).toBe('Remove product variant #3')
    expect(cardSummary('addresses_create', {})).toBe('Create an address')
    expect(cardSummary('orderStatuses_patch', { id: 4 })).toBe('Update order status #4')
    expect(cardSummary('movies_create', {})).toBe('Create a movie')
  })
})

describe('a bot through the dev door', () => {
  const PENNY = { id: 'bot-penny', name: 'Penny' }, ROOK = { id: 'bot-rook', name: 'Rook' }
  const decideIn = (verb: string, approvalId: number) => fetch(`http://127.0.0.1:${botty.http.port}/lackey`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer test-token-alice', 'x-service-method': verb }, body: JSON.stringify({ approvalId }),
  })

  test('20. the route answers as the pair: Penny runs the read, Rook is refused it as its own limit, and the prompt is the bot\'s', async () => {
    bots = [PENNY, ROOK]
    const before = (await trail()).length
    const ok = await startTurn(botty, { user: ALICE, text: 'CALL notes_find {}', botId: PENNY.id })
    expect((await ok.done).status).toBe('done')
    expect(JSON.stringify((await rowsIn(ok.threadId))[2].blocks)).toContain('Alice buys milk')
    expect(JSON.stringify(argvs().at(-1))).toContain('You are Penny')
    const no = await startTurn(botty, { user: ALICE, text: 'CALL notes_find {}', botId: ROOK.id })
    await no.done
    expect((await rowsIn(no.threadId))[2].blocks[0]).toMatchObject({ is_error: true, content: expect.stringContaining('This bot may not use notes_find') })
    expect((await trail()).slice(before).map(r => [r.actorId, r.meta.outcome])).toEqual([['bot-penny', 'done'], ['bot-rook', 'refused']])
  })

  test('21. an approved card runs as both, a gone bot\'s does not run, and the next message is refused too', async () => {
    bots = [PENNY]
    as.length = 0
    const asks = async () => {
      const requested = next(botty, 'approval.requested')
      const turn = await startTurn(botty, { user: ALICE, text: 'CALL drafts_stamp {"data":{"n":1}} ASK', botId: PENNY.id })
      return { turn, approval: (await requested).approval }
    }
    const one = await asks()
    expect((await decideIn('approve', one.approval.id)).status).toBe(200)
    await one.turn.done
    expect(as).toEqual(['bot-penny'])
    const two = await asks()
    bots = []
    expect((await decideIn('approve', two.approval.id)).status).toBe(403)
    stop(botty, two.turn.threadId)
    await two.turn.done
    expect(as).toEqual(['bot-penny'])
    await expect(startTurn(botty, { user: ALICE, threadId: two.turn.threadId, text: 'again' })).rejects.toThrow(/not available to you/)
  })

  test('22. on a bot\'s bearer a batch is refused, and a narrowed name is the bot\'s own limit', async () => {
    bots = [{ ...PENNY, narrow: t => t.service !== 'notes' }]
    const turn = await startTurn(botty, { user: ALICE, text: 'CALL notes_find {} SLOW', botId: PENNY.id })
    for (let i = 0; i < 300 && !(await rowsIn(turn.threadId)).length; i++) await new Promise(r => setTimeout(r, 5))
    await next(botty, 'tool.started')
    const batch = await fetch(routeOf(botty), { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: lastBearer() }, body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'notes_find', arguments: {} } }]) })
    expect(batch.status).toBe(400)
    await turn.done
    expect((await rowsIn(turn.threadId))[2].blocks[0].content).toContain('This bot may not use notes_find')
  })
})
