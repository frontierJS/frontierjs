// Cost on each answer and the person's day row, against the connector's fake
// Messages API and a real Litestone client holding the five Lackey tables.
//
// Every expected cost is asked of the connector's own `costOf`, never written
// down: a price that moved must not turn these red, and a price restated here
// would be a second table.

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { createClient, parse, generateDDLForDatabase } from '@frontierjs/litestone'
import { splitStatements } from '@frontierjs/litestone/migrate'
import { createTestApp } from '@frontierjs/junction'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget, costOf, pricedUsage, type Tool } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { Database } from 'bun:sqlite'
import { createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { lackey, stateOf } from '../src/index.ts'
import { DEFAULT_MODEL } from '@frontierjs/conduit-anthropic'
import { startTurn } from '../src/loop.ts'
import { usageSummary } from '../src/usage.ts'
import type { LackeyTools } from '../src/state.ts'

const FRAGMENT  = readFileSync(join(import.meta.dir, '../db/lackey.lite'), 'utf8')
const HOST_USER = 'model User {\n  id String @id @default(uuid())\n  email String @unique\n  @@auth\n  @@gate(4)\n}\n'
const UNPRICED  = 'claude-unpriced-test'

const sink = startAnthropicSink()
afterAll(() => sink.stop())

async function freshDb() {
  const dir    = tempDir('fjs-lackey-usage-')
  const dbPath = join(dir, 'l.db')
  const parsed = parse(`database main { path "${dbPath}" }\n${HOST_USER}${FRAGMENT}`)
  if (!parsed.valid) throw new Error(parsed.errors.join(', '))
  const raw = new Database(dbPath)
  for (const stmt of splitStatements(generateDDLForDatabase(parsed.schema, 'main'))) if (!stmt.startsWith('PRAGMA')) raw.run(stmt)
  raw.close()
  return createClient({ parsed })
}

async function conduitWith(key: string) {
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: key }), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 2_000 } })
  return conduit
}

const weather: Tool = { name: 'get_weather', description: 'Weather for a city', input_schema: { type: 'object', properties: { location: { type: 'string' } } } }
const withWeather: LackeyTools = {
  async list() { return [weather] },
  async call() { return { content: 'sunny' } },
}
const noTools: LackeyTools = {
  async list() { return [] },
  async call(_user, use) { return { content: `No tool named ${use.name}.`, isError: true } },
}

async function appOn(db: unknown, { model, timeZone = 'UTC', tools = noTools }: { model?: string; timeZone?: string; tools?: LackeyTools } = {}) {
  const app: any = await createTestApp()
  app.configure(mcp({ name: 'lackey-usage' }))
  app.configure(lackey({ db, name: 'Scout', timeZone, ...(model ? { model } : {}) }))
  app.own('conduit', await conduitWith(sink.key))
  await app._startForTest()
  stateOf(app).tools = tools
  return app
}

const messagesOf = async (db: any, threadId: number) =>
  (await db.asSystem().lackeyMessage.findMany({ where: { threadId }, orderBy: { id: 'asc' } })).filter((r: any) => r.role === 'assistant')
const dayRows = (db: any, userId: string) => db.asSystem().lackeyUsage.findMany({ where: { userId }, orderBy: { day: 'asc' } })
const microsOf = (row: any) => Math.round(costOf(pricedUsage(row.model, {
  input_tokens: row.tokensIn, output_tokens: row.tokensOut, cache_read_input_tokens: row.cacheRead, cache_creation_input_tokens: row.cacheWrite,
}))! * 1e6)

let db: any
beforeAll(async () => { db = await freshDb() })

describe('cost and the day row', () => {
  test('1. a turn stores the cost the connector prices its usage at', async () => {
    const app  = await appOn(db)
    const turn = await startTurn(app, { user: { id: 'u1' }, text: 'hello' })
    expect((await turn.done).status).toBe('done')
    const [row] = await messagesOf(db, turn.threadId)
    expect(row.model).toBe(DEFAULT_MODEL)
    expect(row.tokensOut).toBeGreaterThan(0)
    expect(row.costMicros).toBe(microsOf(row))
    expect(row.costMicros).toBeGreaterThan(0)
  })

  test('2. a two-step tool turn adds both responses to one row for the person and day', async () => {
    const app  = await appOn(db, { tools: withWeather })
    const turn = await startTurn(app, { user: { id: 'u2' }, text: 'Lisbon' })
    expect((await turn.done).status).toBe('done')
    const msgs = await messagesOf(db, turn.threadId)
    expect(msgs.length).toBe(2)
    const rows = await dayRows(db, 'u2')
    expect(rows.length).toBe(1)
    const sum = (k: string) => msgs.reduce((n: number, m: any) => n + m[k], 0)
    expect(rows[0]).toMatchObject({
      tokensIn: sum('tokensIn'), tokensOut: sum('tokensOut'), cacheRead: sum('cacheRead'), cacheWrite: sum('cacheWrite'), costMicros: sum('costMicros'),
    })
    expect(rows[0].costMicros).toBe(msgs.reduce((n: number, m: any) => n + microsOf(m), 0))
  })

  test('3. an unpriced model stores null, adds tokens and no cost, and the summary counts it', async () => {
    const app  = await appOn(db, { model: UNPRICED })
    const turn = await startTurn(app, { user: { id: 'u3' }, text: 'hello' })
    expect((await turn.done).status).toBe('done')
    const [row] = await messagesOf(db, turn.threadId)
    expect(row.model).toBe(UNPRICED)
    expect(row.costMicros).toBeNull()
    const [day] = await dayRows(db, 'u3')
    expect(day.tokensOut).toBe(row.tokensOut)
    expect(day.tokensIn).toBe(row.tokensIn)
    expect(day.costMicros).toBe(0)

    const summary = await usageSummary(db, { userId: 'u3', timeZone: 'UTC', threadId: turn.threadId })
    expect(summary.thread).toMatchObject({ costMicros: 0, unpriced: 1, responses: 1 })
    expect(summary.answer).toMatchObject({ unpriced: 1, responses: 1 })
    expect(summary.today.unpriced).toBe(1)
    expect(summary.month.unpriced).toBe(1)
  })

  test('4. two people get two rows, and two concurrent turns for one lose nothing', async () => {
    const app = await appOn(db)
    const turns = await Promise.all([
      startTurn(app, { user: { id: 'u4a' }, text: 'one' }),
      startTurn(app, { user: { id: 'u4a' }, text: 'two' }),
      startTurn(app, { user: { id: 'u4a' }, text: 'three' }),
      startTurn(app, { user: { id: 'u4b' }, text: 'four' }),
    ])
    for (const t of turns) expect((await t.done).status).toBe('done')
    const a = await dayRows(db, 'u4a')
    const b = await dayRows(db, 'u4b')
    expect(a.length).toBe(1)
    expect(b.length).toBe(1)
    const own = (await Promise.all(turns.slice(0, 3).map(t => messagesOf(db, t.threadId)))).flat()
    expect(own.length).toBe(3)
    expect(a[0].tokensOut).toBe(own.reduce((n: number, m: any) => n + m.tokensOut, 0))
    expect(a[0].costMicros).toBe(own.reduce((n: number, m: any) => n + m.costMicros, 0))
    const [other] = await messagesOf(db, turns[3].threadId)
    expect(b[0].costMicros).toBe(other.costMicros)
  })

  test('5. the day is the app\'s day in its time zone, not the server\'s', async () => {
    // 03:30 UTC on the 10th is still the evening of the 9th in Los Angeles.
    setSystemTime(new Date('2026-03-10T03:30:00Z'))
    try {
      const la = await startTurn(await appOn(db, { timeZone: 'America/Los_Angeles' }), { user: { id: 'u5la' }, text: 'hi' })
      await la.done
      const utc = await startTurn(await appOn(db, { timeZone: 'UTC' }), { user: { id: 'u5utc' }, text: 'hi' })
      await utc.done
      expect((await dayRows(db, 'u5la')).map((r: any) => r.day)).toEqual(['2026-03-09'])
      expect((await dayRows(db, 'u5utc')).map((r: any) => r.day)).toEqual(['2026-03-10'])
    } finally {
      setSystemTime()
    }
  })
})

describe('usageSummary', () => {
  test('6. answers the answer, the thread, the day and the month', async () => {
    const user = { id: 'u6' }
    const app  = await appOn(db)
    const cheap = await appOn(db, { model: UNPRICED })
    try {
      setSystemTime(new Date('2026-05-02T12:00:00Z'))
      const first = await startTurn(app, { user, text: 'one' })
      await first.done
      setSystemTime(new Date('2026-05-20T12:00:00Z'))
      const second = await startTurn(app, { user, threadId: first.threadId, text: 'two' })
      await second.done
      const third = await startTurn(cheap, { user, threadId: first.threadId, text: 'three' })
      await third.done
      // Last month: in the thread, not in May.
      setSystemTime(new Date('2026-04-28T12:00:00Z'))
      const old = await startTurn(app, { user, threadId: first.threadId, text: 'old' })
      await old.done
      setSystemTime(new Date('2026-05-20T13:00:00Z'))

      const msgs = await messagesOf(db, first.threadId)
      expect(msgs.length).toBe(4)
      const priced = (m: any) => m.costMicros ?? 0
      const s = await usageSummary(db, { userId: user.id, timeZone: 'UTC', threadId: first.threadId })

      expect(s.day).toBe('2026-05-20')
      expect(s.thread).toMatchObject({ responses: 4, unpriced: 1, costMicros: msgs.reduce((n: number, m: any) => n + priced(m), 0) })
      // The latest turn is the old one, asked last: one priced response.
      expect(s.answer).toMatchObject({ responses: 1, unpriced: 0, costMicros: msgs[3].costMicros })
      expect(s.today).toMatchObject({ costMicros: priced(msgs[1]), unpriced: 1 })
      expect(s.month).toMatchObject({ costMicros: priced(msgs[0]) + priced(msgs[1]), unpriced: 1 })

      const named = await usageSummary(db, { userId: user.id, timeZone: 'UTC', threadId: first.threadId, afterMessageId: third.messageId })
      expect(named.answer).toMatchObject({ responses: 1, unpriced: 1, costMicros: 0 })

      // Someone else's thread is nobody's but its owner's.
      const other = await usageSummary(db, { userId: 'u6-other', timeZone: 'UTC', threadId: first.threadId })
      expect(other.thread).toMatchObject({ responses: 0, costMicros: 0 })
      expect(other.month.costMicros).toBe(0)
    } finally {
      setSystemTime()
    }
  })
})
