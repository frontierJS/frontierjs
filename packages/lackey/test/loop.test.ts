// The turn loop against the connector's fake Messages API and a real Litestone
// client holding the five Lackey tables.
//
// What the rows hold is what the next request sends, so most of these read the
// request off the sink rather than the loop's own answer. The sink offers a
// `tool_use` only when a tool named get_weather is offered and no tool_result is
// in the history yet, which is why the stub tool is that one and why a tool
// test starts a fresh thread.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createClient, parse, generateDDLForDatabase } from '@frontierjs/litestone'
import { splitStatements } from '@frontierjs/litestone/migrate'
import { createTestApp } from '@frontierjs/junction'
import { mcp } from '@frontierjs/mcp'
import { BINDING_BETA, COMPACTION_BETA, FALLBACK_BETA, anthropicTarget, type Tool } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { Database } from 'bun:sqlite'
// Relative: the same module conduit-anthropic resolves, so its instanceof
// check on a stream error holds.
import { conduit as conduitPlugin, createCallerResolver, createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { lackey, stateOf } from '../src/index.ts'
import { idle, startTurn, stop } from '../src/loop.ts'
import { decide } from '../src/approvals.ts'
import type { LackeyTools } from '../src/state.ts'

const FRAGMENT  = readFileSync(join(import.meta.dir, '../db/lackey.lite'), 'utf8')
const HOST_USER = 'model User {\n  id String @id @default(uuid())\n  email String @unique\n  @@auth\n  @@gate(4)\n}\n'
const ME        = 'user-1'
const PAGE      = { path: '/invoices/7/', title: 'Invoice 7', entity: { type: 'invoice', id: 7, name: 'March' } }

const sink = startAnthropicSink({ otherKeys: ['sk-ant-acme', 'sk-ant-bolt'] })
afterAll(() => sink.stop())

async function freshDb() {
  const dir    = tempDir('fjs-lackey-loop-')
  const dbPath = join(dir, 'l.db')
  const parsed = parse(`database main { path "${dbPath}" }\n${HOST_USER}${FRAGMENT}`)
  if (!parsed.valid) throw new Error(parsed.errors.join(', '))
  const raw = new Database(dbPath)
  for (const stmt of splitStatements(generateDDLForDatabase(parsed.schema, 'main'))) if (!stmt.startsWith('PRAGMA')) raw.run(stmt)
  raw.close()
  return { dbPath, open: () => createClient({ parsed }) }
}

async function conduitWith(key: string) {
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: key }), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 2_000 } })
  return conduit
}

const weather: Tool = { name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { location: { type: 'string' } } } }
const calls: string[] = []
const stubTools = (onCall?: () => void): LackeyTools => ({
  async list() { return [weather] },
  async call(user, use) { calls.push(`${user.id}:${use.name}`); onCall?.(); return { content: 'sunny' } },
})
// The loop alone: this app has no Litestone client on `app.db`, so mcp's
// surface is never ready. test/tools.test.ts runs the tools over a real one.
const noTools: LackeyTools = {
  async list() { return [] },
  async call(_user, use) { return { content: `No tool named ${use.name}.`, isError: true } },
}

async function appOn(db: unknown, { key = sink.key, tools }: { key?: string; tools?: LackeyTools } = {}) {
  const app: any = await createTestApp()
  app.configure(mcp({ name: 'lackey-loop' }))
  app.configure(lackey({ db, name: 'Scout', timeZone: 'UTC', routes: { invoice: '/invoices/{id}/' } }))
  app.own('conduit', await conduitWith(key))
  await app._startForTest()
  stateOf(app).tools = tools ?? noTools
  return app
}

type Sent = { model: string, fallbacks?: string, system: unknown, tools?: unknown, messages: Array<{ role: string, content: any }> }
const ctl = {
  reset: () => fetch(`${sink.url}/_sink/reset`, { method: 'POST' }),
  arm:   (what: object) => fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify(what) }),
  seenHeaders: async (): Promise<Record<string, string>[]> => ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as { requests: { path: string, headers: Record<string, string> }[] })
    .requests.filter(r => r.path === '/v1/messages').map(r => r.headers),
  sent:  async (): Promise<Sent[]> => ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as { requests: { path: string, body: string }[] })
    .requests.filter(r => r.path === '/v1/messages').map(r => JSON.parse(r.body)),
}
// A breakpoint marks where the cache reads up to and moves each turn; the
// vendor's prefix match is over the content, so the comparison drops it.
const unmarked = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x) => k === 'cache_control' ? undefined : x))
const rowsIn = (db: any, threadId: number) => db.asSystem().lackeyMessage.findMany({ where: { threadId }, orderBy: { id: 'asc' } })

let db: any
let dbFile: Awaited<ReturnType<typeof freshDb>>
beforeAll(async () => { dbFile = await freshDb(); db = await dbFile.open() })

describe('the turn loop', () => {
  let threadId = 0
  let firstSent: Sent
  let secondSent: Sent

  test('1. a turn stores the user message and the assistant blocks exactly as received', async () => {
    await ctl.reset()
    const app = await appOn(db)
    const events: string[] = []
    stateOf(app).listeners.add(e => events.push(e.type))
    const turn = await startTurn(app, { user: { id: ME }, text: 'hello there', context: PAGE })
    const end  = await turn.done
    threadId = turn.threadId
    expect(end.status).toBe('done')

    const rows = await rowsIn(db, threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant'])
    expect(rows[0].blocks).toEqual([{ type: 'text', text: 'hello there' }])
    expect(rows[0].context).toEqual(PAGE)

    const sent = await ctl.sent()
    expect(sent.length).toBe(1)
    firstSent = sent[0]
    expect(rows[1].content).toBe('You said: hello there')
    expect(rows[1].blocks).toEqual([{ type: 'text', text: rows[1].content }])
    expect(rows[1].model).toBe(firstSent.model)
    // The sink refuses `fallbacks` without its beta header and any `betas` field in the body.
    expect(firstSent.fallbacks).toBe('default')
    expect(firstSent).not.toHaveProperty('betas')
    expect((await ctl.seenHeaders())[0]['anthropic-beta']).toBe(`${FALLBACK_BETA},${COMPACTION_BETA},${BINDING_BETA}`)
    expect(rows[1].tokensOut).toBeGreaterThan(0)
    expect(rows[1].cacheWrite).toBeGreaterThan(0)
    expect(events).toContain('text.delta')
    expect(events.at(-1)).toBe('turn.finished')
  })

  test('2. a tool call stores the tool_use and the tool_result rows and loops to an answer', async () => {
    await ctl.reset()
    calls.length = 0
    const app  = await appOn(db, { tools: stubTools() })
    const turn = await startTurn(app, { user: { id: ME }, text: 'Lisbon', context: PAGE })
    expect((await turn.done).status).toBe('done')
    const rows = await rowsIn(db, turn.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    const use = rows[1].blocks.find((b: any) => b.type === 'tool_use')
    expect(use.name).toBe('get_weather')
    expect(rows[2].blocks).toEqual([{ type: 'tool_result', tool_use_id: use.id, content: 'sunny' }])
    expect(rows[3].content).toBe('The weather is sunny.')
    expect(calls).toEqual([`${ME}:get_weather`])
    const sent = await ctl.sent()
    expect(sent.length).toBe(2)
    expect((sent[0].tools as Tool[]).map(t => t.name)).toEqual(['get_weather'])
  })

  // A rule taught to a bot between two messages, or a release that changes a tool (FJS-4961).
  test('2b. a thread goes on after the system prompt and the tools change under it', async () => {
    await ctl.reset()
    const app  = await appOn(db, { tools: stubTools() })
    const turn = await startTurn(app, { user: { id: ME }, text: 'Lisbon', context: PAGE })
    expect((await turn.done).status).toBe('done')
    expect((await rowsIn(db, turn.threadId))[1].blocks[0].type).toBe('thinking')

    stateOf(app).agent.about = 'taught something new'
    stateOf(app).tools = noTools
    const next = await startTurn(app, { user: { id: ME }, threadId: turn.threadId, text: 'and Porto?', context: PAGE })
    expect((await next.done).status).toBe('done')

    // The sink refuses the same history without the setting, as the API does.
    const body = (await ctl.sent()).at(-1) as any
    const bare = await fetch(`${sink.url}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': sink.key, 'anthropic-version': '2023-06-01', 'anthropic-beta': `${FALLBACK_BETA},${COMPACTION_BETA}` },
      body: JSON.stringify({ ...body, thinking: { type: 'adaptive' }, stream: false }),
    })
    expect(bare.status).toBe(400)
    expect(((await bare.json()) as any).error.message).toContain('bound to a different conversation')
  })

  test('3. a second turn is rebuilt from rows, with the page note after the latest user message', async () => {
    await ctl.reset()
    const app  = await appOn(db)
    const turn = await startTurn(app, { user: { id: ME }, threadId, text: 'and again', context: { path: '/settings/', title: 'Settings' } })
    expect((await turn.done).status).toBe('done')
    secondSent = (await ctl.sent())[0]
    const rows = await rowsIn(db, threadId)

    // The first turn's request, then the answer as received, then the new turn.
    const prefix = [...firstSent.messages, { role: 'assistant', content: rows[1].blocks }]
    expect(JSON.stringify(unmarked(secondSent.messages.slice(0, prefix.length)))).toBe(JSON.stringify(unmarked(prefix)))
    expect(JSON.stringify(secondSent.system)).toBe(JSON.stringify(firstSent.system))

    const tail = secondSent.messages.slice(prefix.length)
    expect(tail.map(m => m.role)).toEqual(['user', 'system'])
    expect(tail[1].content).toContain('"Settings" (/settings/)')
    // The breakpoint is on the user message, so the note is outside the cached prefix.
    expect(tail[0].content.at(-1).cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
    expect(JSON.stringify(secondSent.messages.slice(0, -1))).not.toContain('/settings/')
    // The first turn's note is rebuilt from its own row, link and all.
    expect(firstSent.messages[1]).toEqual({ role: 'system', content: expect.stringContaining('invoice #7 "March" (/invoices/7/)') })
  })

  test('4. a fresh loop over the same database rebuilds the same request', async () => {
    await ctl.reset()
    const restarted = await dbFile.open()
    const app  = await appOn(restarted)
    const rows = await rowsIn(restarted, threadId)
    const turn = await startTurn(app, { user: { id: ME }, threadId, text: 'once more', context: { path: '/settings/', title: 'Settings' } })
    expect((await turn.done).status).toBe('done')
    const third = (await ctl.sent())[0]
    const prefix = [...secondSent.messages, { role: 'assistant', content: rows.at(-1).blocks }]
    expect(JSON.stringify(unmarked(third.messages.slice(0, prefix.length)))).toBe(JSON.stringify(unmarked(prefix)))
    expect(JSON.stringify(third.system)).toBe(JSON.stringify(secondSent.system))
  })

  test('5. the step limit ends a turn that keeps asking for tools, says so, and sends nothing more', async () => {
    await ctl.reset()
    const app = await appOn(db, { tools: stubTools() })
    stateOf(app).limits.turnIterations = 1
    const events: any[] = []
    stateOf(app).listeners.add(e => events.push(e))
    const turn = await startTurn(app, { user: { id: ME }, text: 'Porto' })
    expect((await turn.done).status).toBe('max_steps')
    expect((await ctl.sent()).length).toBe(1)
    const rows = await rowsIn(db, turn.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'systemNote'])
    expect(rows[3].content).toContain('Stopped after 1 steps')
    expect(events.at(-1)).toMatchObject({ type: 'turn.finished', status: 'max_steps' })
  })

  test('6. an abort ends the turn and leaves no tool_use without a tool_result', async () => {
    await ctl.reset()
    let app: any
    let id = 0
    app = await appOn(db, { tools: stubTools(() => stop(app, id)) })
    const turn = await startTurn(app, { user: { id: ME }, text: 'Faro' })
    id = turn.threadId
    expect((await turn.done).status).toBe('stopped')
    expect((await ctl.sent()).length).toBe(1)
    const rows = await rowsIn(db, id)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'assistant', 'tool', 'systemNote'])
    const use = rows[1].blocks.find((b: any) => b.type === 'tool_use')
    expect(rows[2].blocks[0].tool_use_id).toBe(use.id)
    expect(rows[3].content).toBe('Stopped.')

    // A later turn rebuilds from those rows and the API accepts them.
    await ctl.reset()
    const next = await startTurn(app, { user: { id: ME }, threadId: id, text: 'go on' })
    expect((await next.done).status).toBe('done')
    const sent = (await ctl.sent())[0]
    expect(sent.messages.at(-1)!.content).toContain('Since the last message:\n- Stopped.')
  })

  test('7. a 401 and a 500 reach the caller as their kinds and leave the thread rebuildable', async () => {
    await ctl.reset()
    const wrong = await appOn(db, { key: 'sk-ant-nope' })
    const events: any[] = []
    stateOf(wrong).listeners.add(e => events.push(e))
    const denied = await startTurn(wrong, { user: { id: ME }, text: 'hi' })
    const end    = await denied.done
    expect(end.status).toBe('failed')
    expect(end.error?.kind).toBe('auth')
    expect(end.error?.message).toContain("Scout couldn't sign in to Claude")
    expect(events.at(-1)).toMatchObject({ type: 'turn.error', kind: 'auth' })

    const app = await appOn(db)
    await ctl.arm({ failNext: true })
    const broken = await startTurn(app, { user: { id: ME }, threadId: denied.threadId, text: 'hi again' })
    const failed = await broken.done
    expect(failed.error?.kind).toBe('unavailable')

    const rows = await rowsIn(db, denied.threadId)
    expect(rows.map((r: any) => r.role)).toEqual(['user', 'systemNote', 'user', 'systemNote'])
    await ctl.reset()
    const after = await startTurn(app, { user: { id: ME }, threadId: denied.threadId, text: 'third time' })
    expect((await after.done).status).toBe('done')
    const sent = (await ctl.sent())[0]
    expect(sent.messages.map(m => m.role)).toEqual(['user', 'user', 'user', 'system'])
  })

  test('a thread that is not the caller\'s is refused before a row is written', async () => {
    const app = await appOn(db)
    const err = await startTurn(app, { user: { id: 'someone-else' }, threadId, text: 'hi' }).then(() => null, e => e)
    expect(err?.kind).toBe('bad_request')
  })
})

// A turn runs on after its request has ended, so whose key it spends is whatever
// tenant the detached work still sees. The conduit is the plugin's: a bare one
// is told no caller.
describe('a customer\'s own Anthropic key', () => {
  const OWN: Record<string, string> = { acme: 'sk-ant-acme', bolt: 'sk-ant-bolt', gone: 'sk-ant-gone' }

  async function keyedApp(tools: LackeyTools) {
    const app: any = await createTestApp()
    app.configure(conduitPlugin({
      credentials: createCallerResolver({
        find:   async (_ref, who) => OWN[who.tenant] ?? null,
        appKey: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }),
      }),
      targets:     [{ ...anthropicTarget({ address: sink.url, perCaller: true }), resilience: { timeout_ms: 2_000 } }],
      retry_limit: 0,
    }))
    app.configure(mcp({ name: 'lackey-keys' }))
    app.configure(lackey({ db, name: 'Scout', timeZone: 'UTC' }))
    await app._startForTest()
    stateOf(app).tools = tools
    return app
  }
  // Wrapped, since runAs awaits what its callback returns: the turn is awaited out here, after its request has ended.
  const startAs = (app: any, tenant: string, text: string) =>
    app.runAs(null, { tenant }, async () => ({ turn: await startTurn(app, { user: { id: `${tenant}-user` }, text }) }))
  /** The key of every request, under the customer whose words opened its conversation. */
  async function keysByCustomer() {
    const [sent, headers] = [await ctl.sent(), await ctl.seenHeaders()]
    const keys: Record<string, string[]> = {}
    for (const [i, req] of sent.entries()) {
      const customer = JSON.stringify(req.messages[0].content).match(/from (\w+)/)![1]
      ;(keys[customer] ??= []).push(headers[i]['x-api-key'])
    }
    return keys
  }

  test('three customers\' turns at once each spend one key throughout, tool rounds included', async () => {
    await ctl.reset()
    const slow: LackeyTools = {
      async list() { return [weather] },
      async call() { await Bun.sleep(20); return { content: 'sunny' } },
    }
    const app   = await keyedApp(slow)
    const turns = await Promise.all(['acme', 'bolt', 'keyless'].map(t => startAs(app, t, `Lisbon, from ${t}`)))
    for (const { turn } of turns) expect((await turn.done).status).toBe('done')
    expect(await keysByCustomer()).toEqual({
      acme:    ['sk-ant-acme', 'sk-ant-acme'],
      bolt:    ['sk-ant-bolt', 'sk-ant-bolt'],
      keyless: [sink.key, sink.key],
    })
  })

  test('the resume after an Approve spends the same customer\'s key', async () => {
    await ctl.reset()
    const app = await keyedApp({
      async list() { return [{ ...weather, class: 'approve' }] },
      async call() { await Bun.sleep(20); return { content: 'sunny' } },
    })
    const parked = await Promise.all(['acme', 'bolt'].map(async t => ({ t, ...(await startAs(app, t, `Lisbon, from ${t}`)) })))
    for (const { turn } of parked) expect((await turn.done).status).toBe('waiting')
    await Promise.all(parked.map(async ({ t, turn }) => {
      const card = await db.asSystem().lackeyApproval.findFirst({ where: { threadId: turn.threadId } })
      await app.runAs(null, { tenant: t }, () => decide(app, { id: `${t}-user` }, card, true))
    }))
    await idle(app)
    expect(await keysByCustomer()).toEqual({
      acme: ['sk-ant-acme', 'sk-ant-acme'],
      bolt: ['sk-ant-bolt', 'sk-ant-bolt'],
    })
  })

  test('a refused key ends the turn saying so, and the app\'s is never tried', async () => {
    await ctl.reset()
    const app = await keyedApp(noTools)
    const { turn } = await startAs(app, 'gone', 'hello, from gone')
    const end = await turn.done
    expect(end.error).toMatchObject({ kind: 'auth', message: "Scout couldn't sign in to Claude. Ask an admin to check the Anthropic key (HTTP 401)." })
    expect(await keysByCustomer()).toEqual({ gone: ['sk-ant-gone'] })
  })
})
