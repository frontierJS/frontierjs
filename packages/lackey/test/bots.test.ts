// A bot answers a thread for a person, and a call it makes goes through only
// where both may make it (`FJS-D2589`). Over a real app, real mcp and the sink.
//
// Alice is an admin; Penny is a bot at a member's standing, so Secret (5) and
// an office note are the bot's limits and not hers. Boss stands where Alice
// does. Bob is a member, so with Boss the limit is his. `asked` records every
// principal mcp was handed, which is how "never the person alone" is read.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { createClient } from '@frontierjs/litestone'
import { Forbidden, createApp, createService, delegateOf } from '@frontierjs/junction'
import { createStubAuth } from '@frontierjs/junction/testing'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { createConduit, createStaticResolver } from '../../conduit/src/index.ts'
import { tempDir } from '../../litestone/src/tmp-dirs.js'
import { auditDatabase } from '../../mcp/test/audit-trail-model.ts'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { lackey, stateOf, type LackeyBot } from '../src/index.ts'
import { idle, startTurn } from '../src/loop.ts'
import { decide } from '../src/approvals.ts'
import { BOT_GONE, PARTIAL_NOTE, SIDE_UNKNOWN, UNSURE_NOTE, botMayNot, hidesRecords } from '../src/bots.ts'
import { corePrompt, placeOnly } from '../src/prompt.ts'

const FRAGMENT = readFileSync(join(import.meta.dir, '../db/lackey.lite'), 'utf8')
const APP_MODELS = `
model User { id String @id @default(uuid())  email String @unique  role String?  @@auth  @@gate(4) }
model Note {
  id       Int     @id @default(autoincrement())
  ownerId  String
  body     String
  isOffice Boolean @default(false)
  @@gate(4.4.4.8)
  @@allow(read, ownerId == auth().id && (isOffice == false || auth().isAdmin == true))
}
model Secret { id Int @id @default(autoincrement())  body String  @@gate(5.5.5.8) }
`
const ALICE = { id: 'alice', role: 'member', isAdmin: true }
const BOB   = { id: 'bob',   role: 'member' }
const PENNY: LackeyBot = { id: 'bot-penny', name: 'Penny', about: 'You keep the notes.' }
const BOSS:  LackeyBot = { id: 'bot-boss',  name: 'Boss' }

const sink = startAnthropicSink()
let app: any, db: any
let offered: LackeyBot[] = []
let throws = false
const ran: Array<{ method: string; user: string; bot: unknown }> = []
const asked: Array<{ method: string; bot: unknown; probe: boolean; accept: unknown }> = []

beforeAll(async () => {
  const dir = tempDir('fjs-lackey-bots-')
  db = await createClient({ schema: `database main { path "${join(dir, 'main.db')}" }\n${auditDatabase(dir)}\n${APP_MODELS}${FRAGMENT}`, encryptionKey: '0'.repeat(64) })
  const conduit = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }), timeout_ms: 2_000, retry_limit: 0, deadline_ms: 6_000 })
  await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 2_000 } })
  const users = [ALICE, BOB, { id: 'bot-penny', kind: 'bot', role: 'member' }, { id: 'bot-boss', kind: 'bot', role: 'member', isAdmin: true }]
  app = createApp({ db, auth: createStubAuth({ users: users as never }), config: { port: 0 }, logLevel: 'silent' })
  app.services.register(createService({ name: 'notes', model: 'Note', methods: ['find', 'get'] }))
  app.services.register(createService({ name: 'secrets', model: 'Secret', methods: ['find', 'get'] }))
  const did = (method: string) => async (ctx: any) => {
    ran.push({ method, user: ctx.user.id, bot: delegateOf(ctx.user)?.id ?? null })
    if (method === 'compose' && delegateOf(ctx.user)) throw new Forbidden('Not for this caller.')
    return { ok: true }
  }
  app.services.register(createService({
    name: 'drafts', model: null,
    methods: [{ method: 'compose', gate: 4, ai: 'draft' }, { method: 'stamp', gate: 4, ai: 'approve' }],
    compose: did('compose'), stamp: did('stamp'),
  }))
  app.configure(mcp({ name: 'notes' }))
  app.configure(lackey({ db, name: 'Scout', about: 'the desk', bots: () => { if (throws) throw new Error('the list is down'); return offered } }))
  app.own('conduit', conduit)
  await app.start()
  const real = app.mcp.answer.bind(app.mcp)
  app.mcp.answer = (request: Request, user: unknown, how: any = {}) => {
    const at = { method: '', bot: delegateOf(user)?.id ?? null, probe: how.probe === true, accept: how.accept }
    asked.push(at)
    return request.clone().json().then((b: any) => { at.method = b.method; return real(request, user, how) })
  }
  const sys = db.asSystem()
  await sys.note.create({ data: { ownerId: 'alice', body: 'Alice buys milk' } })
  await sys.note.create({ data: { ownerId: 'alice', body: 'The office rent', isOffice: true } })
  await sys.note.create({ data: { ownerId: 'bob', body: 'Bob office plan', isOffice: true } })
  await sys.secret.create({ data: { body: 'the vault code' } })
})
afterAll(async () => { await app?.stop?.(); sink.stop() })
beforeEach(() => { offered = [PENNY, BOSS]; throws = false; ran.length = 0; asked.length = 0 })

const ctl = {
  reset: () => fetch(`${sink.url}/_sink/reset`, { method: 'POST' }),
  arm:   (what: object) => fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify(what) }),
  sent:  async (): Promise<any[]> => ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as any).requests.filter((r: any) => r.path === '/v1/messages').map((r: any) => JSON.parse(r.body)),
}
const trail  = async () => (await db.asSystem().auditTrail.findMany({ orderBy: { id: 'asc' } })) as Array<{ actorId: string, subjectId: string | null, meta: any }>
const rowsIn = (threadId: number): Promise<any[]> => db.asSystem().lackeyMessage.findMany({ where: { threadId }, orderBy: { id: 'asc' } })
/** One turn in which the model calls `name`; the stored result, the trail rows it left, and the requests. */
async function turn(input: object, name?: string, args: object = {}) {
  await ctl.reset()
  if (name) await ctl.arm({ toolUse: { name, input: args } })
  const before = (await trail()).length
  const started = await startTurn(app, { user: ALICE, text: 'go', ...input } as never)
  const end  = await started.done
  const rows = await rowsIn(started.threadId)
  const tool = rows.filter(r => r.role === 'tool').at(-1)
  return { threadId: started.threadId, end, rows, result: tool?.blocks[0] as any, trail: (await trail()).slice(before), sent: await ctl.sent() }
}
const post = async (who: string, method: string, body: object) => {
  const res = await fetch(`http://localhost:${app.http.port}/lackey`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer test-token-${who}`, 'x-service-method': method }, body: JSON.stringify(body) })
  return { status: res.status, body: await res.json().catch(() => null) as any }
}
const read = async (who: string, id: number) => (await fetch(`http://localhost:${app.http.port}/lackey/${id}`, { headers: { authorization: `Bearer test-token-${who}` } })).json() as any
/** Every call and list a bot's thread made, but the read-only probes and lists the refusal wording asks. */
const asPersonAlone = () => asked.filter(a => a.bot === null && a.method === 'tools/call' && !a.probe)

describe('a thread is held with one bot', () => {
  test('1. the bot is stored on the new thread, the pair makes the call, and the trail names both', async () => {
    const t = await turn({ botId: PENNY.id }, 'notes_get', { id: 1 })
    expect(t.end.status).toBe('done')
    expect((await db.asSystem().lackeyThread.findFirst({ where: { id: t.threadId } })).botId).toBe('bot-penny')
    expect(t.result.content).toContain('Alice buys milk')
    expect(t.trail).toEqual([expect.objectContaining({ actorId: 'bot-penny', subjectId: 'alice', meta: expect.objectContaining({ tool: 'notes_get', outcome: 'done', via: 'lackey' }) })])
    expect(asPersonAlone()).toEqual([])
  })

  test('2. a later message keeps the bot unnamed, and one naming another bot, or a bot in the assistant\'s thread, is refused', async () => {
    const t = await turn({ botId: PENNY.id })
    asked.length = 0
    await turn({ threadId: t.threadId }, 'notes_find')
    expect(asPersonAlone()).toEqual([])
    expect(asked.some(a => a.bot === 'bot-penny')).toBe(true)
    await turn({ threadId: t.threadId, botId: PENNY.id })
    await expect(startTurn(app, { user: ALICE, threadId: t.threadId, botId: BOSS.id, text: 'x' })).rejects.toThrow(/held with somebody else/)
    const own = await turn({})
    await expect(startTurn(app, { user: ALICE, threadId: own.threadId, botId: PENNY.id, text: 'x' })).rejects.toThrow(/held with somebody else/)
  })

  test('3. a bot not offered to this person is refused as one that does not exist, and so is one offered with no such User', async () => {
    offered = [BOSS]
    const before = await db.asSystem().lackeyThread.count()
    const messages: string[] = []
    for (const botId of ['bot-penny', 'nobody']) await startTurn(app, { user: ALICE, botId, text: 'x' }).catch(e => messages.push(e.message))
    offered = [{ id: 'nobody', name: 'Ghost' }, { id: 'bob', name: 'A person' }]
    for (const botId of ['nobody', 'bob']) await startTurn(app, { user: ALICE, botId, text: 'x' }).catch(e => messages.push(e.message))
    expect(messages).toEqual([BOT_GONE, BOT_GONE, BOT_GONE, BOT_GONE])
    expect(await db.asSystem().lackeyThread.count()).toBe(before)
    expect((await post('alice', 'send', { text: 'x', botId: 'bot-penny' })).status).toBe(403)
  })

  test('4. a thread whose bot is gone takes no message, runs nothing, and stays readable', async () => {
    const t = await turn({ botId: PENNY.id }, 'notes_get', { id: 1 })
    asked.length = 0
    offered = []
    await expect(startTurn(app, { user: ALICE, threadId: t.threadId, text: 'again' })).rejects.toThrow(BOT_GONE)
    throws = true
    await expect(startTurn(app, { user: ALICE, threadId: t.threadId, text: 'again' })).rejects.toThrow(BOT_GONE)
    expect(asked).toEqual([])
    const got = await read('alice', t.threadId)
    expect(got.thread.bot).toEqual({ id: 'bot-penny', name: null, about: null })
    expect(got.messages.length).toBeGreaterThan(1)
    // The assistant's own thread asks for no bot, so a list that throws is nothing to it.
    expect((await turn({}, 'notes_find')).end.status).toBe('done')
  })

  test('5. a caller who is already a pair is refused at every door, and the person beside it is not', async () => {
    const pair = await app.withDelegate({ id: 'alice', userType: 'user', authMethod: 'session', role: 'member', isAdmin: true }, 'bot-penny')
    await expect(startTurn(app, { user: pair, text: 'x' })).rejects.toThrow(/bot cannot use the assistant/)
    await expect(startTurn(app, { user: pair, botId: BOSS.id, text: 'x' })).rejects.toThrow(/bot cannot use the assistant/)
    const lackeyOf = app.service('lackey')
    for (const [method, data] of [['send', { text: 'x' }], ['approve', { approvalId: 1 }], ['decline', { approvalId: 1 }]] as const)
      await expect(lackeyOf.call(method, null, data, { user: pair })).rejects.toThrow(/bot cannot use the assistant/)
    await expect(lackeyOf.find({}, { user: pair })).rejects.toThrow(/bot cannot use the assistant/)
    // A background run opened as the person names a bot in the send.
    const sent: any = await app.runAs('alice', () => app.service('lackey').call('send', null, { text: 'run', botId: PENNY.id }))
    await idle(app)
    expect(sent.thread.bot).toEqual({ id: 'bot-penny', name: 'Penny', about: 'You keep the notes.' })
  })
})

describe('a refusal says whose limit it is', () => {
  test('6. a tool the person has and the bot has not', async () => {
    const t = await turn({ botId: PENNY.id }, 'secrets_find')
    expect(t.result).toMatchObject({ is_error: true, content: botMayNot('secrets_find') })
    expect(JSON.stringify(t.rows)).not.toContain('vault')
    expect(t.trail.map(r => [r.actorId, r.meta.outcome])).toEqual([['bot-penny', 'refused']])
    // Boss runs the call Penny refused.
    expect((await turn({ botId: BOSS.id }, 'secrets_find')).result.content).toContain('the vault code')
  })

  test('7. refused to the person too: today\'s sentence, through a bot and without one', async () => {
    const through = await turn({ user: BOB, botId: BOSS.id }, 'secrets_find')
    const alone   = await turn({ user: BOB }, 'secrets_find')
    expect(through.result.content).toBe('No tool named secrets_find is available to you here.')
    expect(alone.result.content).toBe(through.result.content)
  })

  test('8. a record hidden from the bot is its limit, one nobody has is not found, and the content never travels', async () => {
    const t = await turn({ botId: PENNY.id }, 'notes_get', { id: 2 })
    expect(t.result).toMatchObject({ is_error: true, content: botMayNot('notes_get') })
    expect(JSON.stringify([t.rows, t.sent, t.trail])).not.toContain('office rent')
    expect(t.trail.length).toBe(1)
    const missing = await turn({ botId: PENNY.id }, 'notes_get', { id: 999 })
    expect(missing.result.is_error).toBe(true)
    expect(missing.result.content).not.toContain('bot')
    expect(missing.result.content).toBe((await turn({}, 'notes_get', { id: 999 })).result.content)
  })

  test('9. a refused write runs once, as the pair, and names no side', async () => {
    const t = await turn({ botId: PENNY.id }, 'drafts_compose')
    expect(ran).toEqual([{ method: 'compose', user: 'alice', bot: 'bot-penny' }])
    expect(t.result.content).toEndWith(SIDE_UNKNOWN)
    expect(asked.filter(a => a.probe).every(a => JSON.stringify(a.accept) === '["read"]')).toBe(true)
    ran.length = 0
    expect((await turn({}, 'drafts_compose')).result.is_error).toBeUndefined()
    expect(ran).toEqual([{ method: 'compose', user: 'alice', bot: null }])
  })
})

describe('a partial view is marked', () => {
  test('10. rows the person sees and the bot does not put the note first, with no number, and no second trail row', async () => {
    const t = await turn({ botId: PENNY.id }, 'notes_find')
    expect(t.result.content).toStartWith(PARTIAL_NOTE)
    expect(PARTIAL_NOTE).not.toMatch(/\d/)
    expect(t.result.content).toContain('Alice buys milk')
    expect(JSON.stringify([t.rows, t.sent])).not.toContain('office rent')
    expect(t.trail.map(r => [r.actorId, r.meta.count])).toEqual([['bot-penny', 1]])
  })

  test('11. a bot that sees what the person sees is not marked, nor one whose person sees less', async () => {
    const boss = await turn({ botId: BOSS.id }, 'notes_find')
    expect(boss.result.content).toContain('office rent')
    expect(boss.result.content).not.toContain('hidden')
    expect((await turn({ user: BOB, botId: BOSS.id }, 'notes_find')).result.content).not.toContain('hidden')
  })

  test('12. the note survives the length cap, and a probe that fails says it could not be checked', async () => {
    const { limits } = stateOf(app)
    const was = limits.toolResultChars
    limits.toolResultChars = PARTIAL_NOTE.length + 10
    try { expect((await turn({ botId: PENNY.id }, 'notes_find')).result.content).toStartWith(PARTIAL_NOTE) } finally { limits.toolResultChars = was }
    const answer = app.mcp.answer
    app.mcp.answer = (r: Request, u: unknown, how: any) => how?.probe ? Promise.reject(new Error('office rent')) : answer(r, u, how)
    try { expect((await turn({ botId: PENNY.id }, 'notes_find')).result.content).toStartWith(UNSURE_NOTE) } finally { app.mcp.answer = answer }
  })

  test('13. the assistant asks nothing twice', async () => {
    await turn({}, 'notes_find')
    expect(asked.filter(a => a.method === 'tools/call').length).toBe(1)
  })

  test('14. hidesRecords: totals, a page with none, an include, a hidden parent and a sum; never a field the bot is not shown', () => {
    const env = (total: number | null, data: object[]) => ({ kind: 'list', total, data })
    const cases: Array<[unknown, unknown, boolean]> = [
      [env(3, [{ id: 1 }]), env(4, [{ id: 1 }]), true],
      [env(3, [{ id: 1 }]), env(3, [{ id: 1 }]), false],
      [env(null, [{ id: 1 }, { id: 3 }]), env(null, [{ id: 1 }, { id: 2 }]), true],
      [env(1, [{ id: 1, lines: [{ id: 5 }] }]), env(1, [{ id: 1, lines: [{ id: 5 }, { id: 6 }] }]), true],
      [{ id: 1, owner: null }, { id: 1, owner: { id: 9 } }, true],
      [{ _sum: { total: 10 } }, { _sum: { total: 30 } }, true],
      [env(1, [{ id: 1 }]), env(1, [{ id: 1, salary: 900, note: 'x' }]), false],
      [{ id: 1, at: 'a' }, { id: 1, at: 'b' }, false],
    ]
    for (const [bot, person, want] of cases) expect(hidesRecords(bot, person), JSON.stringify([bot, person])).toBe(want)
  })
})

describe('narrow, the prompt and the page', () => {
  test('15. a bot\'s narrow removes from it alone, and widens nothing', async () => {
    offered = [{ ...PENNY, narrow: t => t.service !== 'notes' }, { ...BOSS, narrow: () => true }]
    const t = await turn({ botId: PENNY.id }, 'notes_find')
    expect(t.sent[0].tools.map((x: any) => x.name)).not.toContain('notes_find')
    expect(t.result.content).toBe(botMayNot('notes_find'))
    expect((await turn({ botId: BOSS.id }, 'notes_find')).sent[0].tools.map((x: any) => x.name)).toContain('notes_find')
    expect((await turn({}, 'notes_find')).result.content).toContain('office rent')
    // Narrow lifted: no list from the narrowed turn is served to this one.
    offered = [PENNY]
    expect((await turn({ botId: PENNY.id })).sent[0].tools.map((x: any) => x.name)).toContain('notes_find')
  })

  test('16. the person\'s cached tool list is not the bot\'s', async () => {
    expect((await turn({})).sent[0].tools.map((x: any) => x.name)).toContain('secrets_find')
    expect((await turn({ botId: PENNY.id })).sent[0].tools.map((x: any) => x.name)).not.toContain('secrets_find')
    expect((await turn({})).sent[0].tools.map((x: any) => x.name)).toContain('secrets_find')
  })

  test('17. the prompt is the bot\'s, the same bytes on each of its turns, and the assistant\'s is unchanged', async () => {
    const one = await turn({ botId: PENNY.id })
    const two = await turn({ threadId: one.threadId })
    expect(one.sent[0].system[0].text).toStartWith('You are Penny, an assistant inside this app: You keep the notes.')
    expect(one.sent[0].system[0].text).toContain('records are hidden from you')
    expect(two.sent[0].system).toEqual(one.sent[0].system)
    expect(two.sent[0].tools).toEqual(one.sent[0].tools)
    const own = (await turn({})).sent[0].system[0].text
    expect(own).toBe(corePrompt(stateOf(app).agent))
    expect(own).toContain('with exactly their access')
    expect(own).not.toContain('bot')
  })

  test('18. a bot is told where the person is and nothing their screen shows', async () => {
    const context = { path: '/notes/2?q=rent', title: 'The office rent', entity: { type: 'note', id: 2, name: 'The office rent' }, query: { q: 'rent' } }
    const t = await turn({ botId: PENNY.id, context })
    const place = { path: '/notes/2', entity: { type: 'note', id: 2 } }
    expect(t.rows[0].context).toEqual(place)
    expect((await db.asSystem().lackeyThread.findFirst({ where: { id: t.threadId } })).lastContext).toEqual(place)
    expect(JSON.stringify(t.sent[0].messages)).not.toMatch(/office rent|=rent/)
    expect(JSON.stringify((await turn({ context })).sent[0].messages)).toContain('The office rent')
    expect(placeOnly(null)).toBeNull()
  })
})

describe('a card', () => {
  const parked = async (input: object) => {
    const t = await turn(input, 'drafts_stamp', { data: { n: 1 } })
    expect(t.end.status).toBe('waiting')
    return { ...t, approval: await db.asSystem().lackeyApproval.findFirst({ where: { threadId: t.threadId, status: 'pending' } }) }
  }

  test('19. Approve runs as both and the turn resumes as both; in the assistant\'s thread, as the person', async () => {
    const t = await parked({ botId: PENNY.id })
    asked.length = 0
    expect((await post('alice', 'approve', { approvalId: t.approval.id })).status).toBe(200)
    await idle(app)
    expect(ran).toEqual([{ method: 'stamp', user: 'alice', bot: 'bot-penny' }])
    expect(asPersonAlone()).toEqual([])
    expect(asked.some(a => a.method === 'tools/list' && a.bot === 'bot-penny')).toBe(true)
    expect((await rowsIn(t.threadId)).at(-1).role).toBe('assistant')
    ran.length = 0
    const own = await parked({})
    await post('alice', 'approve', { approvalId: own.approval.id })
    await idle(app)
    expect(ran).toEqual([{ method: 'stamp', user: 'alice', bot: null }])
  })

  test('20. a bot gone since is refused at Approve, nothing runs, and the card stands; a bot decides none', async () => {
    const t = await parked({ botId: PENNY.id })
    offered = [BOSS]
    const res = await post('alice', 'approve', { approvalId: t.approval.id })
    expect([res.status, JSON.stringify(res.body).includes(BOT_GONE)]).toEqual([403, true])
    offered = [PENNY, BOSS]
    const pair = await app.withDelegate({ id: 'alice', userType: 'user', authMethod: 'session', role: 'member' }, 'bot-penny')
    await expect(decide(app, pair, t.approval, true)).rejects.toThrow(/bot cannot use the assistant/)
    expect(ran).toEqual([])
    expect((await db.asSystem().lackeyApproval.findFirst({ where: { id: t.approval.id } })).status).toBe('pending')
    // A narrow put on since holds at Approve.
    offered = [{ ...PENNY, narrow: x => x.service !== 'drafts' }]
    await post('alice', 'approve', { approvalId: t.approval.id })
    await idle(app)
    expect(ran).toEqual([])
  })
})

describe('the list the panel reads', () => {
  test('21. id, name and about, never narrow; a malformed list throws', async () => {
    offered = [{ ...PENNY, narrow: () => true }, BOSS]
    expect((await post('alice', 'bots', {})).body).toEqual([{ id: 'bot-penny', name: 'Penny', about: 'You keep the notes.' }, { id: 'bot-boss', name: 'Boss', about: null }])
    offered = [PENNY, PENNY]
    expect((await post('alice', 'bots', {})).status).toBe(500)
    expect(() => lackey({ db, bots: [PENNY] as never })).toThrow(/bots is a function/)
  })
})
