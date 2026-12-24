// A thread past the model's limits, over the connector's fake Messages API,
// which counts a prompt, summarizes at the real trigger and refuses one past
// the real window (FJS-4891). What a cut history loses is silent, so each test
// reads the request off the wire and the row off the table.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createClient, parse, generateDDLForDatabase } from '@frontierjs/litestone'
import { splitStatements } from '@frontierjs/litestone/migrate'
import { createTestApp } from '@frontierjs/junction'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget, costOf, type Tool } from '@frontierjs/conduit-anthropic'
import { COMPACTION_TRIGGER, CONTEXT_WINDOW, startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { Database } from 'bun:sqlite'
import { createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { lackey, stateOf } from '../src/index.ts'
import { startTurn } from '../src/loop.ts'
import { renderRows } from '../src/render.ts'
import type { LackeyTools } from '../src/state.ts'

const FRAGMENT  = readFileSync(join(import.meta.dir, '../db/lackey.lite'), 'utf8')
const HOST_USER = 'model User {\n  id String @id @default(uuid())\n  email String @unique\n  @@auth\n  @@gate(4)\n}\n'
const ME        = 'user-1'
const OLD       = 'OLDEST-LINE'

const sink = startAnthropicSink()
afterAll(() => sink.stop())
const post  = (path: string, body: object = {}) => fetch(`${sink.url}/_sink/${path}`, { method: 'POST', body: JSON.stringify(body) })
const sent  = async (): Promise<{ messages: { role: string; content: any }[] }[]> =>
  ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as { requests: { body: string }[] }).requests.map(r => JSON.parse(r.body))
const last  = async () => (await sent()).at(-1)!

let db: any
let app: any
const weather: Tool = { name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { location: { type: 'string' } } } }
const noTools: LackeyTools   = { async list() { return [] }, async call() { return { content: 'none', isError: true } } }
const oneTool: LackeyTools   = { async list() { return [weather] }, async call() { return { content: 'sunny' } } }

beforeAll(async () => {
  const dbPath = join(tempDir('fjs-lackey-long-'), 'l.db')
  const parsed = parse(`database main { path "${dbPath}" }\n${HOST_USER}${FRAGMENT}`)
  if (!parsed.valid) throw new Error(parsed.errors.join(', '))
  const raw = new Database(dbPath)
  for (const stmt of splitStatements(generateDDLForDatabase(parsed.schema, 'main'))) if (!stmt.startsWith('PRAGMA')) raw.run(stmt)
  raw.close()
  db = await createClient({ parsed })
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }), timeout_ms: 5_000, retry_limit: 0, deadline_ms: 10_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 5_000 } })
  app = await createTestApp()
  app.configure(mcp({ name: 'lackey-long' }))
  app.configure(lackey({ db, name: 'Scout', timeZone: 'UTC' }))
  app.own('conduit', conduit)
  await app._startForTest()
})
beforeEach(async () => { stateOf(app).tools = noTools; await post('reset') })

const rowsIn = (threadId: number) => db.asSystem().lackeyMessage.findMany({ where: { threadId }, orderBy: { id: 'asc' } })
const say = async (threadId: number | null, text: string) => {
  const turn = await startTurn(app, { user: { id: ME }, threadId, text })
  return { threadId: turn.threadId, end: await turn.done }
}

/** A thread whose next request is about `tokens` long, by the fake's four characters a token. */
async function threadOf(tokens: number): Promise<number> {
  const { threadId } = await say(null, OLD)
  const size = tokens * 4 / 10
  for (let i = 0; i < 10; i++) {
    const role = i % 2 ? 'assistant' : 'user', text = 'x'.repeat(size)
    await db.asSystem().lackeyMessage.create({ data: { threadId, taskId: null, userId: ME, role, content: text, blocks: [{ type: 'text', text }] } })
  }
  await post('reset')
  return threadId
}

describe('a thread past the trigger', () => {
  test('1. it is summarized, answered, and the next request starts at the summary', async () => {
    const threadId = await threadOf(COMPACTION_TRIGGER)
    const first = await say(threadId, 'still there?')
    expect(first.end.status).toBe('done')
    expect(first.end.text).toContain('still there?')
    expect(JSON.stringify((await last()).messages)).toContain(OLD)

    const answer = (await rowsIn(threadId)).at(-1)
    expect(answer.blocks.map((b: any) => b.type)).toEqual(['compaction', 'text'])
    expect(answer.blocks[0].content).toStartWith('Summary of ')

    expect((await say(threadId, 'and now?')).end.status).toBe('done')
    const next = (await last()).messages
    expect(next.map(m => m.role)).toEqual(['assistant', 'user', 'system'])
    expect(next[0].content).toEqual(answer.blocks)
    expect(JSON.stringify(next)).not.toContain(OLD)
  })

  test('2. the person keeps every message, and the summary is on none of them', async () => {
    const threadId = await threadOf(COMPACTION_TRIGGER)
    await say(threadId, 'still there?')
    const shown = JSON.stringify(renderRows(await rowsIn(threadId), false))
    expect(shown).toContain(OLD)
    expect(shown).not.toContain('Summary of ')
  })

  test('3. the pass that wrote the summary is in the tokens and the cost', async () => {
    const threadId = await threadOf(COMPACTION_TRIGGER)
    await say(threadId, 'still there?')
    const row = (await rowsIn(threadId)).at(-1)
    expect(row.tokensIn).toBeGreaterThan(COMPACTION_TRIGGER)
    const summaryAlone = costOf({ model: row.model, input: COMPACTION_TRIGGER, cacheWrite: 0, cacheRead: 0, output: 0 })! * 1e6
    expect(row.costMicros).toBeGreaterThan(summaryAlone)
  })

  test('4. a summary written before a tool call keeps the call and its result', async () => {
    const threadId = await threadOf(COMPACTION_TRIGGER)
    stateOf(app).tools = oneTool
    expect((await say(threadId, 'Lisbon')).end.status).toBe('done')
    const requests = await sent()
    expect(requests.length).toBe(2)
    const [summarized, result] = requests[1].messages
    expect(requests[1].messages.length).toBe(2)
    expect(summarized.content.map((b: any) => b.type)).toEqual(['compaction', 'thinking', 'text', 'tool_use'])
    expect(result.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: summarized.content[3].id, content: 'sunny' })
  })

  test('5. when no summary was written, nothing is cut and the next request tries again', async () => {
    const threadId = await threadOf(COMPACTION_TRIGGER)
    await post('arm', { noSummary: 'tool' })
    expect((await say(threadId, 'still there?')).end.status).toBe('done')
    expect((await rowsIn(threadId)).at(-1).blocks[0]).toEqual({ type: 'compaction', content: null })

    expect((await say(threadId, 'and now?')).end.status).toBe('done')
    expect(JSON.stringify((await last()).messages)).toContain(OLD)
    expect((await rowsIn(threadId)).at(-1).blocks[0].content).toStartWith('Summary of ')
  })
})

describe('a thread that cannot go on', () => {
  const SENTENCE = 'This conversation is too long for Scout to continue. Start a new one.'

  test('6. one past the window says to start a new one', async () => {
    const threadId = await threadOf(CONTEXT_WINDOW)
    const { end } = await say(threadId, 'still there?')
    expect(end.error?.message).toBe(SENTENCE)
    expect((await rowsIn(threadId)).at(-1)).toMatchObject({ role: 'systemNote', content: `Scout couldn't answer: ${SENTENCE}` })
  })

  test('7. one whose summary was declined says the same, and stays readable', async () => {
    const threadId = await threadOf(COMPACTION_TRIGGER)
    await post('arm', { noSummary: 'refusal' })
    expect((await say(threadId, 'still there?')).end.error?.message).toBe(SENTENCE)
    // A turn holding only the empty block goes back as text: an assistant message with nothing in it is refused.
    await say(threadId, 'and now?')
    const sentBack = (await last()).messages
    expect(sentBack.some(m => m.role === 'assistant' && m.content.every((b: any) => b.type === 'compaction'))).toBe(false)
  })
})
