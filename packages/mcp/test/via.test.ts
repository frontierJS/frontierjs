/*
 * test/via.test.ts — `app.mcp.answer(request, user, { via })` names the
 * in-process caller in the trail row (`FJS-D2439`).
 *
 * `via` is an argument and never a part of the request: a client that could
 * plant it in a header, in `_meta` or in the arguments could pass its own calls
 * off as another caller's in the operator's reading of the trail. And it is
 * informational only: the transport a hook branches on stays `'mcp'` whoever
 * relayed the call.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient }  from '@frontierjs/litestone'
import { createApp, createService } from '@frontierjs/junction'
import type { App } from '@frontierjs/junction'
import { createStubAuth } from '@frontierjs/junction/testing'
import { mcp } from '../src/plugin.ts'
import { auditDatabase } from './audit-trail-model.ts'

const dir = mkdtempSync(join(tmpdir(), 'mcp-via-'))
const SCHEMA =
  `database main  { path "${join(dir, 'main.db')}" }\n` +
  `${auditDatabase(dir)}\n` +
  readFileSync(new URL('./fixtures/shop.lite', import.meta.url), 'utf8')

let app:  App
let db:   { asSystem(): Record<string, { findMany(a: unknown): Promise<TrailRow[]>; create(a: unknown): Promise<unknown> }> }
let base: string
const seen: string[] = []
const ran:  string[] = []

type TrailRow = { actorId: string | null; meta: Record<string, unknown> }

beforeAll(async () => {
  db = await createClient({ schema: SCHEMA, encryptionKey: '0'.repeat(64) }) as never
  const auth = createStubAuth({ users: [{ id: 'shopper' }] })
  app = createApp({ db, auth, config: { port: 0 }, logLevel: 'silent' }) as never
  app.services.register(createService({
    name: 'orders', model: 'Order', methods: ['find', 'get'],
    hooks: { before: { find: [(c: { transport: string }) => { seen.push(c.transport) }] } },
  }))
  // A write the agent must not reach without the person, and a model above
  // the shopper's standing, for the tool-class half below.
  app.services.register(createService({
    name: 'notes', model: null,
    methods: [{ method: 'find', gate: 0 }, { method: 'stamp', gate: 0, ai: 'approve' }],
    find:  async () => [],
    stamp: async () => { ran.push('stamp'); return { ok: true } },
  }))
  app.services.register(createService({ name: 'ledger', model: 'Ledger', methods: ['find'] }))
  app.configure(mcp({ name: 'shop' }))
  await app.start()
  base = `http://localhost:${app.http.port}/mcp`
  await db.asSystem().order!.create({ data: { id: 1, reference: 'ORD-1', total: 2500 } })
})

afterAll(async () => {
  await app?.stop?.()
  rmSync(dir, { recursive: true, force: true })
})

const rpc = (args: unknown, _meta?: unknown) => JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name: 'orders_find', arguments: args, ...(_meta ? { _meta } : {}) },
})
const HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

/** The trail rows written since `n` rows were there. */
async function trailAfter(n: number): Promise<TrailRow[]> {
  const rows = await db.asSystem().auditTrail!.findMany({ orderBy: { id: 'asc' } })
  return rows.slice(n)
}
const trailSize = async () => (await trailAfter(0)).length

describe('answer(request, user, { via }) — who relayed a call', () => {

  test('an in-process call names its caller as meta.via, with the person as the actor', async () => {
    const before = await trailSize()
    seen.length = 0
    const request = new Request('http://in-process/mcp', { method: 'POST', headers: HEADERS, body: rpc({}) })
    const res = await app.mcp.answer(request, { id: 'shopper' }, { via: 'lackey' })
    expect(res.status).toBe(200)
    const [row] = await trailAfter(before)
    expect(row).toMatchObject({ actorId: 'shopper', meta: { tool: 'orders_find', outcome: 'done', via: 'lackey' } })
    expect(seen).toEqual(['mcp'])
  })

  test('without the argument, an in-process call writes no via', async () => {
    const before = await trailSize()
    const request = new Request('http://in-process/mcp', { method: 'POST', headers: HEADERS, body: rpc({}) })
    await app.mcp.answer(request, { id: 'shopper' })
    const [row] = await trailAfter(before)
    expect(row!.meta.tool).toBe('orders_find')
    expect('via' in row!.meta).toBe(false)
  })

  test('a via planted in a header, in _meta or in the arguments over HTTP is never written', async () => {
    const before = await trailSize()
    seen.length = 0
    const post = (body: string) => fetch(base, {
      method:  'POST',
      headers: { ...HEADERS, authorization: 'Bearer test-token-shopper', via: 'lackey', 'x-mcp-via': 'lackey' },
      body,
    }).then(r => r.text())
    await post(rpc({}, { via: 'lackey', 'frontierjs/via': 'lackey' }))
    // The SDK refuses an argument the tool's schema does not name before the
    // call runs, so this one may write no row at all; it must not write a via.
    await post(rpc({ via: 'lackey' }))
    const rows = await trailAfter(before)
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows[0]).toMatchObject({ actorId: 'shopper', meta: { tool: 'orders_find', outcome: 'done' } })
    expect(rows.filter(r => 'via' in r.meta)).toEqual([])
    expect(seen).toEqual(['mcp'])
  })
})

// ─── accept: the classes an in-process caller takes ───────────────────────────
//
// `accept` withholds; it never grants. So each assertion that a tool is gone is
// paired with the same tool still offered where nothing asked (`FJS-351`), and
// a refused call is proven not to have RUN, which is the half that matters.

const list = (_meta?: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: _meta ? { _meta } : {} })
const call = (name: string, args: unknown = {}, _meta?: unknown) => JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...(_meta ? { _meta } : {}) },
})
type Listed = { name: string; _meta?: Record<string, unknown> }
const bodyOf = async (res: Response) => JSON.parse(await res.text()) as { result?: { tools?: Listed[]; content?: Array<{ text: string }> } }
const inProcess = (body: string, how?: Parameters<App['mcp']['answer']>[2]) =>
  app.mcp.answer(new Request('http://in-process/mcp', { method: 'POST', headers: HEADERS, body }), { id: 'shopper' }, how)
const overHttp = (body: string, headers: Record<string, string> = {}) => fetch(base, {
  method: 'POST', headers: { ...HEADERS, authorization: 'Bearer test-token-shopper', ...headers }, body,
})

describe('answer(request, user, { accept }) — the tool classes a caller takes', () => {

  test('tools/list over HTTP carries each tool\'s class in _meta and withholds nothing for it', async () => {
    const tools = (await bodyOf(await overHttp(list()))).result!.tools!
    expect(tools.map(t => t.name).sort()).toEqual(['notes_find', 'notes_stamp', 'orders_find', 'orders_get'])
    expect(Object.fromEntries(tools.map(t => [t.name, t._meta?.['frontierjs/class']]))).toEqual({
      notes_find: 'read', notes_stamp: 'approve', orders_find: 'read', orders_get: 'read',
    })
  })

  test('accept: [read] lists only the read tools', async () => {
    const tools = (await bodyOf(await inProcess(list(), { accept: ['read'] }))).result!.tools!
    expect(tools.map(t => t.name).sort()).toEqual(['notes_find', 'orders_find', 'orders_get'])
  })

  test('a call outside accept is answered as an unknown tool, does not run, and leaves a refused row with via', async () => {
    const before = await trailSize()
    ran.length = 0
    const refused = await bodyOf(await inProcess(call('notes_stamp'), { via: 'lackey', accept: ['read'] }))
    const unknown = await bodyOf(await inProcess(call('notes_stomp'), { via: 'lackey', accept: ['read'] }))
    expect(ran).toEqual([])
    expect(JSON.stringify(refused)).toMatch(/notes_stamp/)
    expect(JSON.stringify(refused).replaceAll('notes_stamp', 'X')).toBe(JSON.stringify(unknown).replaceAll('notes_stomp', 'X'))
    const rows = await trailAfter(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actorId: 'shopper', meta: { tool: 'notes_stamp', outcome: 'refused', withheld: 'accept', via: 'lackey' } })

    // The pair: with the class accepted, the same call runs.
    await inProcess(call('notes_stamp'), { accept: ['read', 'approve'] })
    expect(ran).toEqual(['stamp'])
  })

  test('a call above the caller\'s level is answered as unknown and leaves a refused row, over HTTP too', async () => {
    const before = await trailSize()
    const refused = await bodyOf(await overHttp(call('ledger_find')))
    const unknown = await bodyOf(await overHttp(call('ledger_fund')))
    expect(JSON.stringify(refused).replaceAll('ledger_find', 'X')).toBe(JSON.stringify(unknown).replaceAll('ledger_fund', 'X'))
    const rows = await trailAfter(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actorId: 'shopper', meta: { tool: 'ledger_find', outcome: 'refused', withheld: 'level' } })
    expect('via' in rows[0]!.meta).toBe(false)
  })

  test('a name that exists nowhere leaves no row', async () => {
    const before = await trailSize()
    await inProcess(call('nothing_here'), { via: 'lackey', accept: ['read'] })
    await overHttp(call('nothing_here'))
    expect(await trailAfter(before)).toEqual([])
  })

  test('nothing on the wire sets or widens accept', async () => {
    const planted = { accept: ['read'], 'frontierjs/accept': ['read'], 'frontierjs/class': 'read' }
    // Over HTTP, a planted accept narrows nothing.
    const tools = (await bodyOf(await overHttp(list(planted), { 'x-mcp-accept': 'read', 'x-frontierjs-accept': 'read' }))).result!.tools!
    expect(tools.map(t => t.name)).toContain('notes_stamp')
    // In process, a planted accept widens nothing past the argument.
    ran.length = 0
    const widened = { accept: ['approve'], 'frontierjs/accept': ['approve'] }
    await inProcess(call('notes_stamp', {}, widened), { accept: ['read'] })
    const listed = (await bodyOf(await inProcess(list(widened), { accept: ['read'] }))).result!.tools!
    expect(ran).toEqual([])
    expect(listed.map(t => t.name)).not.toContain('notes_stamp')
  })

  test('a word that is no class is refused, not read as withholding it', async () => {
    await expect(inProcess(list(), { accept: ['reads' as never] })).rejects.toThrow(/accept is a list of tool classes \(read, draft, approve, never\)/)
  })
})

// ─── narrow: one caller's own guard (`FJS-4765`) ──────────────────────────────
//
// The app's `narrow` is app-wide; this one is `answer()`'s argument, so the
// route an outside client reaches is not narrowed with it. Each removal is
// paired with the same tool still offered over HTTP.

describe('answer(request, user, { narrow }) — a guard for this caller alone', () => {
  const onlyOrders = (t: { service: string }) => t.service === 'orders'

  test('a tool it removes is absent from tools/list; the outside route still lists it', async () => {
    const seenBy: unknown[] = []
    const tools = (await bodyOf(await inProcess(list(), { narrow: (t, p) => { seenBy.push(p); return onlyOrders(t) } }))).result!.tools!
    expect(tools.map(t => t.name).sort()).toEqual(['orders_find', 'orders_get'])
    expect(seenBy[0]).toEqual({ id: 'shopper' })
    const outside = (await bodyOf(await overHttp(list()))).result!.tools!
    expect(outside.map(t => t.name)).toContain('notes_find')
  })

  test('a call to a removed tool is unknown, does not run, and leaves a refused row withheld by the caller', async () => {
    const before = await trailSize()
    ran.length = 0
    const refused = await bodyOf(await inProcess(call('notes_stamp'), { via: 'lackey', narrow: onlyOrders }))
    const unknown = await bodyOf(await inProcess(call('notes_stomp'), { via: 'lackey', narrow: onlyOrders }))
    expect(ran).toEqual([])
    expect(JSON.stringify(refused).replaceAll('notes_stamp', 'X')).toBe(JSON.stringify(unknown).replaceAll('notes_stomp', 'X'))
    const rows = await trailAfter(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actorId: 'shopper', meta: { tool: 'notes_stamp', outcome: 'refused', withheld: 'caller', via: 'lackey' } })

    // The pair: over HTTP, and in process without the guard, the same call runs.
    await overHttp(call('notes_stamp'))
    await inProcess(call('notes_stamp'), { via: 'lackey' })
    expect(ran).toEqual(['stamp', 'stamp'])
  })

  test('it runs before accept, so a tool both remove is withheld by the caller', async () => {
    const before = await trailSize()
    await inProcess(call('notes_stamp'), { narrow: onlyOrders, accept: ['read'] })
    const [row] = await trailAfter(before)
    expect(row!.meta).toMatchObject({ tool: 'notes_stamp', outcome: 'refused', withheld: 'caller' })
  })

  test('an async guard is awaited, and a value that is no function is refused', async () => {
    const tools = (await bodyOf(await inProcess(list(), { narrow: async t => onlyOrders(t) }))).result!.tools!
    expect(tools.map(t => t.name).sort()).toEqual(['orders_find', 'orders_get'])
    await expect(inProcess(list(), { narrow: ['orders_find'] as never })).rejects.toThrow(/narrow is a function/)
  })
})

// ─── mask: what this caller is handed of an answer ───────────────────────────
//
// Paired each time with the same call over HTTP, which no caller's mask reaches.

describe('answer(request, user, { mask }) — a result this caller may not read whole', () => {
  const hide = (r: unknown) => JSON.parse(JSON.stringify(r).replaceAll('ORD-1', '[hidden]'))

  test('the text and the structured answer are both masked, and the outside route answers whole', async () => {
    const got: unknown[] = []
    const res = await inProcess(call('orders_get', { id: 1 }), { mask: (r, t, p) => { got.push([t.name, p]); return hide(r) } })
    const body = JSON.stringify(await bodyOf(res))
    expect(body).toContain('[hidden]')
    expect(body).not.toContain('ORD-1')
    expect(got).toEqual([['orders_get', { id: 'shopper' }]])
    expect(JSON.stringify(await bodyOf(await overHttp(call('orders_get', { id: 1 }))))).toContain('ORD-1')
  })

  test('a mask that throws withholds the answer of a call that ran, and the row says done', async () => {
    const before = await trailSize()
    ran.length = 0
    const body = JSON.stringify(await bodyOf(await inProcess(call('notes_stamp'), { mask: () => { throw new Error('bad ORD-1') } })))
    expect(body).toContain('The call ran')
    expect(body).not.toContain('ORD-1')
    expect(ran).toEqual(['stamp'])
    expect((await trailAfter(before)).map(r => r.meta.outcome)).toEqual(['done'])
  })

  test('a refusal is masked too', async () => {
    const seenBy: any[] = []
    const res = await bodyOf(await inProcess(call('orders_get', { id: 999 }), { mask: r => { seenBy.push(r); return { ...(r as object), detail: 'masked' } } })) as any
    expect(seenBy[0].status).toBe(404)
    expect(res.result.content[0].text).toBe('masked')
  })

  test('an async mask is awaited, and a value that is no function is refused', async () => {
    expect(JSON.stringify(await bodyOf(await inProcess(call('orders_find'), { mask: async r => hide(r) })))).not.toContain('ORD-1')
    await expect(inProcess(call('orders_find'), { mask: 'cards' as never })).rejects.toThrow(/mask is a function/)
  })
})

describe('answer(request, user, { probe }) — what a caller may read, asked by no agent', () => {
  const call = (name: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } })
  const ask = async (name: string, how: object) => (await app.mcp.answer(new Request('http://in-process/mcp', { method: 'POST', headers: HEADERS, body: call(name) }), { id: 'shopper' }, how)).json() as Promise<any>

  test('a read is answered and files no row; the same call without probe files one', async () => {
    const before = await trailSize()
    expect(JSON.stringify(await ask('orders_find', { probe: true }))).toContain('ORD-1')
    expect(await trailSize()).toBe(before)
    await ask('orders_find', {})
    expect(await trailSize()).toBe(before + 1)
  })

  test('no other class runs, whatever accept says, and only the argument itself is a probe', async () => {
    const before = ran.length
    expect((await ask('notes_stamp', { probe: true, accept: ['read', 'approve'] })).error).toBeTruthy()
    expect(ran.length).toBe(before)
    const rows = await trailSize()
    expect((await ask('notes_stamp', { probe: 'yes' })).error).toBeUndefined()
    expect(ran.length).toBe(before + 1)
    expect(await trailSize()).toBe(rows + 1)
  })
})

// ─── the list and the boundary agree on an undeclared method ──────────────────

describe('a custom method over no model that declares no gate', () => {

  test('is refused by junction to a signed-in caller, and is not in the list that caller is offered', async () => {
    const own = createApp({ db, auth: createStubAuth({ users: [{ id: 'shopper' }] }), config: { port: 0 }, logLevel: 'silent' }) as never as App
    const reached: string[] = []
    own.services.register(createService({
      name: 'memos', model: null, methods: ['seal', { method: 'open', gate: 0 }],
      seal: async () => { reached.push('seal'); return { ok: true } },
      open: async () => { reached.push('open'); return { ok: true } },
    }))
    own.configure(mcp({ name: 'memos' }))
    await own.start()
    try {
      const run = (method: string) => fetch(`http://localhost:${own.http.port}/memos`, {
        method:  'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer test-token-shopper', 'x-service-method': method },
        body:    '{}',
      })
      expect((await run('seal')).status).toBe(403)
      expect((await run('open')).ok).toBe(true)
      expect(reached).toEqual(['open'])

      const res = await own.mcp.answer(new Request('http://in-process/mcp', { method: 'POST', headers: HEADERS, body: list() }), { id: 'shopper' })
      expect((await bodyOf(res)).result!.tools!.map(t => t.name)).toEqual(['memos_open'])
    } finally { await own.stop?.() }
  })
})
