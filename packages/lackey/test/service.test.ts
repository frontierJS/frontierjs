// The service and the per-person channel over a real app: Junction with its
// channels plugin on a real port, real mcp, a Litestone client holding the five
// Lackey tables beside one app model, and the connector's sink. Every call is
// made the way a client makes it, over HTTP or the socket, with a bearer.
//
// A turn that must stay running (busy, stop, a restart mid-turn) calls a stub
// tool that waits for the turn's abort; every other turn runs mcp's real tools.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createClient } from '@frontierjs/litestone'
import { channels, createApp, createService } from '@frontierjs/junction'
import { createStubAuth } from '@frontierjs/junction/testing'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { LEVELS } from '@frontierjs/junction'
import { lackey, stateOf, type LackeyEvent } from '../src/index.ts'
import { idle, onEvent } from '../src/loop.ts'
import type { LackeyTools } from '../src/state.ts'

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
const sink = startAnthropicSink()
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
let schema: string
let db: any
let app: any
let port: number
let realTools: LackeyTools

async function makeApp(client: any, withChannels: boolean, gate?: number) {
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 2_000 } })
  const a: any = createApp({ db: client, auth: createStubAuth({ users: [{ id: 'alice', role: 'member' }, { id: 'bob', role: 'member' }, { id: 'vera', role: 'member', verifiedAt: null as never }] }), config: { port: 0 }, logLevel: 'silent' })
  a.services.register(createService({ name: 'notes', model: 'Note', methods: ['find', 'get'] }))
  if (withChannels) a.configure(channels())
  a.configure(mcp({ name: 'notes' }))
  a.configure(lackey({ db: client, name: 'Scout', ...(gate === undefined ? {} : { gate }) }))
  a.own('conduit', conduit)
  await a.start()
  return a
}

beforeAll(async () => {
  const dir = tempDir('fjs-lackey-service-')
  schema = `database main { path "${join(dir, 'main.db')}" }\n${APP_MODELS}${FRAGMENT}`
  db = await createClient({ schema })
  app = await makeApp(db, true)
  port = app.http.port
  realTools = stateOf(app).tools
  await db.asSystem().note.create({ data: { ownerId: 'alice', body: 'Alice buys milk' } })
})

afterAll(async () => {
  await app?.stop?.()
  sink.stop()
})

const ctl = {
  reset: () => fetch(`${sink.url}/_sink/reset`, { method: 'POST' }),
  arm:   (what: object) => fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify(what) }),
  sent:  async (): Promise<any[]> => ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as { requests: { path: string, body: string }[] })
    .requests.filter(r => r.path === '/v1/messages').map(r => JSON.parse(r.body)),
}

type Who = 'alice' | 'bob' | 'vera' | null
async function call(who: Who, method: string, path: string, body?: unknown, custom?: string, p = port) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (who) headers.authorization = `Bearer test-token-${who}`
  if (custom) headers['x-service-method'] = custom
  const res = await fetch(`http://localhost:${p}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: res.status, body: await res.json().catch(() => null) as any }
}
const send = (who: Who, body: object, p = port) => call(who, 'POST', '/lackey', body, 'send', p)

/** A tool that runs until the turn is stopped, so the turn stays busy. */
function blockingTools(): LackeyTools {
  return {
    list: async () => [{ name: 'wait_here', description: 'waits', input_schema: { type: 'object' } }],
    call: (_u, _use, signal) => new Promise(res => {
      if (signal.aborted) return res({ content: 'stopped', isError: true })
      signal.addEventListener('abort', () => res({ content: 'stopped', isError: true }), { once: true })
    }),
  }
}
async function blockedTurn(who: Who = 'alice') {
  stateOf(app).tools = blockingTools()
  await ctl.reset()
  await ctl.arm({ toolUse: { name: 'wait_here', input: {} } })
  const started = await send(who, { text: 'wait for me' })
  for (let i = 0; i < 200 && !(await call(who, 'GET', `/lackey/${started.body.thread.id}`)).body.messages.some((m: any) => m.steps?.length); i++) await sleep(10)
  return started.body.thread.id as number
}

async function socket(who: 'alice' | 'bob') {
  const ws = new WebSocket(`ws://localhost:${port}/ws`, ['fjs', `fjs.bearer.test-token-${who}`])
  const frames: any[] = []
  ws.onmessage = (e: any) => { try { frames.push(JSON.parse(String(e.data))) } catch {} }
  for (let i = 0; i < 200 && !frames.some(f => f.type === 'connected'); i++) await sleep(5)
  return { ws, events: () => frames.filter(f => f.type === 'event' && String(f.event).startsWith('lackey ')) }
}

let aliceThread = 0

describe('the lackey service', () => {
  test('1. send answers at once; the turn runs; get renders the tool step and the cost', async () => {
    stateOf(app).tools = realTools
    await ctl.reset()
    await ctl.arm({ toolUse: { name: 'notes_find', input: {} } })
    const res = await send('alice', { text: 'what notes do I have?', context: { path: '/notes/', title: 'Notes' } })
    expect(res.status).toBe(200)
    expect(res.body.thread).toMatchObject({ title: 'what notes do I have?', busy: true })
    expect(res.body.message).toMatchObject({ role: 'user', text: 'what notes do I have?', context: { path: '/notes/', title: 'Notes' } })
    aliceThread = res.body.thread.id
    await idle(app)

    const got = await call('alice', 'GET', `/lackey/${aliceThread}`)
    expect(got.status).toBe(200)
    expect(got.body.busy).toBe(false)
    expect(got.body.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(got.body.messages[1].steps).toEqual([expect.objectContaining({ name: 'notes_find', summary: 'Searching notes', status: 'ok' })])
    expect(got.body.messages[1].steps[0].result).toContain('Alice buys milk')
    expect(got.body.usage.thread.responses).toBe(2)
    expect(got.body.usage.answer.responses).toBe(2)
    expect(got.body.usage.today.responses).toBe(0)
    expect(got.body.usage.thread.costMicros).toBeGreaterThan(0)
  })

  test('2. the person\'s channel carries the turn\'s events in order; another person\'s socket hears none', async () => {
    stateOf(app).tools = realTools
    const alice = await socket('alice')
    const bob   = await socket('bob')
    const heard: LackeyEvent[] = []
    const off = onEvent(app, e => heard.push(e))
    await ctl.reset()
    await ctl.arm({ toolUse: { name: 'notes_find', input: {} } })
    await send('alice', { threadId: aliceThread, text: 'again' })
    await idle(app)
    await sleep(100)
    off()
    const types = alice.events().map(f => f.event)
    expect(types[0]).toBe('lackey message.added')
    expect(types).toContain('lackey tool.started')
    expect(types.at(-1)).toBe('lackey turn.finished')
    expect(types).toEqual(heard.map(e => `lackey ${e.type}`))
    expect(alice.events().every(f => f.data.userId === 'alice')).toBe(true)
    expect(bob.events()).toEqual([])
    alice.ws.close(); bob.ws.close()
  })

  test('3. a second person cannot read, stop, rename or remove the first person\'s thread, and lists only their own', async () => {
    stateOf(app).tools = realTools
    await ctl.reset()
    const own = await send('bob', { text: 'bob here' })
    await idle(app)
    expect((await call('bob', 'GET', `/lackey/${aliceThread}`)).status).toBe(404)
    expect((await call('bob', 'POST', '/lackey', { threadId: aliceThread }, 'stop')).status).toBe(404)
    expect((await call('bob', 'PATCH', `/lackey/${aliceThread}`, { title: 'mine now' })).status).toBe(404)
    expect((await call('bob', 'DELETE', `/lackey/${aliceThread}`)).status).toBe(404)
    expect((await send('bob', { threadId: aliceThread, text: 'into hers' })).status).toBe(404)
    const listed = await call('bob', 'GET', '/lackey')
    expect(listed.status).toBe(200)
    const ids = (listed.body.data ?? listed.body).map((t: any) => t.id)
    expect(ids).toEqual([own.body.thread.id])
    const thread = await call('alice', 'GET', `/lackey/${aliceThread}`)
    expect(thread.body.thread.title).toBe('what notes do I have?')
  })

  test('4. an anonymous caller is refused on every method', async () => {
    const answers = await Promise.all([
      call(null, 'GET', '/lackey'),
      call(null, 'GET', `/lackey/${aliceThread}`),
      call(null, 'PATCH', `/lackey/${aliceThread}`, { isPinned: true }),
      call(null, 'DELETE', `/lackey/${aliceThread}`),
      send(null, { text: 'hello' }),
      call(null, 'POST', '/lackey', { threadId: aliceThread }, 'stop'),
    ])
    expect(answers.map(a => a.status)).toEqual([401, 401, 401, 401, 401, 401])
  })

  test('5. send into a busy thread is a 409, and a message over the limit a 400', async () => {
    const id = await blockedTurn()
    const busy = await send('alice', { threadId: id, text: 'are you there?' })
    expect(busy.status).toBe(409)
    expect(busy.body.message).toContain('still working')
    stateOf(app).limits.messageChars = 20
    try {
      const long = await send('alice', { text: 'x'.repeat(30) })
      expect(long.status).toBe(400)
      expect(long.body.message).toContain('under 20 characters')
    } finally { stateOf(app).limits.messageChars = 8_000 }
    await call('alice', 'POST', '/lackey', { threadId: id }, 'stop')
    await idle(app)
  })

  test('6. stop ends a running turn and the thread takes the next message', async () => {
    const id = await blockedTurn()
    const stopped = await call('alice', 'POST', '/lackey', { threadId: id }, 'stop')
    expect(stopped.status).toBe(200)
    expect(stopped.body).toEqual({ threadId: id, stopped: true })
    await idle(app)
    const after = await call('alice', 'GET', `/lackey/${id}`)
    expect(after.body.busy).toBe(false)
    expect(after.body.messages.at(-1)).toMatchObject({ role: 'systemNote', text: 'Stopped.' })
    stateOf(app).tools = realTools
    await ctl.reset()
    const next = await send('alice', { threadId: id, text: 'carry on' })
    expect(next.status).toBe(200)
    await idle(app)
    expect((await call('alice', 'GET', `/lackey/${id}`)).body.messages.at(-1).role).toBe('assistant')
  })

  test('7. rename, pin, archive and un-archive with an explicit null, and remove takes the messages', async () => {
    const renamed = await call('alice', 'PATCH', `/lackey/${aliceThread}`, { title: 'Groceries', isPinned: true })
    expect(renamed.status).toBe(200)
    expect(renamed.body).toMatchObject({ title: 'Groceries', isPinned: true, archivedAt: null })
    const archived = await call('alice', 'PATCH', `/lackey/${aliceThread}`, { archivedAt: true })
    expect(archived.body.archivedAt).not.toBeNull()
    const list = async (q = '') => { const r = await call('alice', 'GET', `/lackey${q}`); return (r.body.data ?? r.body).map((t: any) => t.id) }
    expect(await list()).not.toContain(aliceThread)
    expect(await list('?archived=true')).toEqual([aliceThread])
    const back = await call('alice', 'PATCH', `/lackey/${aliceThread}`, { archivedAt: null })
    expect(back.body.archivedAt).toBeNull()
    expect((await list())[0]).toBe(aliceThread)
    expect((await call('alice', 'PATCH', `/lackey/${aliceThread}`, { userId: 'bob' })).status).toBe(400)

    expect((await db.asSystem().lackeyMessage.findMany({ where: { threadId: aliceThread } })).length).toBeGreaterThan(0)
    const removed = await call('alice', 'DELETE', `/lackey/${aliceThread}`)
    expect(removed.status).toBe(200)
    expect(removed.body).toEqual({ id: aliceThread, removed: true })
    expect((await call('alice', 'GET', `/lackey/${aliceThread}`)).status).toBe(404)
    expect(await db.asSystem().lackeyMessage.findMany({ where: { threadId: aliceThread } })).toEqual([])
  })

  test('8. the service is in no tools/list, for the model or over mcp\'s HTTP route', async () => {
    stateOf(app).tools = realTools
    await ctl.reset()
    await send('alice', { text: 'which tools?' })
    await idle(app)
    const offered = ((await ctl.sent())[0].tools ?? []).map((t: any) => t.name)
    expect(offered).toEqual(['notes_find', 'notes_get'])

    const rpc = (method: string, params: object) => fetch(`http://localhost:${port}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-token-alice', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }).then(r => r.json() as Promise<any>)
    const listed = (await rpc('tools/list', {})).result.tools.map((t: any) => t.name)
    expect(listed).toContain('notes_find')
    expect(listed.filter((n: string) => n.startsWith('lackey'))).toEqual([])
    const forged = await rpc('tools/call', { name: 'lackey_find', arguments: {} })
    expect(forged.result?.isError ?? !!forged.error).toBe(true)
  })

  test('9. after a restart mid-turn the thread is not busy, its step reads interrupted, and the next send works', async () => {
    const id = await blockedTurn()
    // A second process over the same file: the first one's turns map is not its.
    const reopened = await createClient({ schema })
    const restarted = await makeApp(reopened, false)
    try {
      const p = restarted.http.port
      const seen = await call('alice', 'GET', `/lackey/${id}`, undefined, undefined, p)
      expect(seen.body.busy).toBe(false)
      expect(seen.body.messages.at(-1).steps).toEqual([expect.objectContaining({ name: 'wait_here', status: 'interrupted' })])
      await ctl.reset()
      const next = await send('alice', { threadId: id, text: 'still there?' }, p)
      expect(next.status).toBe(200)
      await idle(restarted)
      const done = await call('alice', 'GET', `/lackey/${id}`, undefined, undefined, p)
      expect(done.body.messages.at(-1).role).toBe('assistant')
      // The rebuilt request answered the cut-off call, or the API would refuse it.
      const last = (await ctl.sent()).at(-1)
      expect(JSON.stringify(last.messages)).toContain('This call was interrupted')
    } finally {
      await restarted.stop()
      await call('alice', 'POST', '/lackey', { threadId: id }, 'stop')
      await idle(app)
    }
  })

  test('10. a person who never verified their address is refused send by default, and let in by gate: VISITOR', async () => {
    const refused = await send('vera', { text: 'hello' })
    expect(refused.status).toBe(403)
    // The pair: the same person, the same message, an app that lowered the gate.
    const lowered = await makeApp(await createClient({ schema }), false, LEVELS.VISITOR)
    try {
      await ctl.reset()
      const admitted = await send('vera', { text: 'hello' }, lowered.http.port)
      expect(admitted.status).toBe(200)
      await idle(lowered)
    } finally { await lowered.stop() }
  })
})
