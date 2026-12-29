// over a socket, an `id` in the body becomes ctx.id (bridge.fromFrame).
import { test, expect, afterEach } from 'bun:test'
import { join } from 'node:path'
import { TREE, J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
const { createJunctionClient } = await import(join(TREE, 'junction/src/client/index.ts'))
afterEach(stopAll)

const SCHEMA = `
  model Note {
    id     Int    @id @default(autoincrement())
    status String
    note   String @default("-")
    @@allow(all, true)
  }`

// Rows: 1,2 = 'new'; 3 = 'old'. A fresh app per transport, so the two calls start alike.
async function setup() {
  const createIds: any[] = []
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({
      name: 'notes', model: 'Note', allowBulk: true,
      methods: ['find', 'get', 'create', 'patch', 'remove', { method: 'ping', read: true }],
      async ping(ctx: any) { return { ctxId: ctx.id, body: ctx.data } },
      hooks: { before: { create: [(ctx: any) => { createIds.push(ctx.id) }] } },
    } as any)],
  })
  const sys = db.asSystem()
  for (const status of ['new', 'new', 'old']) await sys.note.create({ data: { status } })
  const rows = async () => (await sys.note.findMany({ orderBy: { id: 'asc' } })).map((r: any) => `${r.id}:${r.status}:${r.note}`)
  return { port, rows, createIds }
}

/** The same call on each transport, each on its own identical app: the rows left behind. */
async function both(verb: 'PATCH' | 'DELETE', query: Record<string, string>, body: any) {
  const h = await setup()
  const hr = await http(h.port, verb, `/notes?${new URLSearchParams(query)}`, { body })
  const w = await setup()
  const s = await ws(w.port)
  const wr = await s.call('notes', verb === 'PATCH' ? 'patch' : 'remove', body, { query })
  s.close()
  return { httpStatus: hr.status, http: await h.rows(), wsType: wr.type, wsStatus: wr.error?.status, ws: await w.rows() }
}

test('form a: an id in the body does not name the row: custom method and filtered remove', async () => {
  const { port } = await setup()
  const x = { 'x-service-method': 'ping' }
  // Control: an id that IS given reaches ctx.id alike.
  const s = await ws(port)
  expect((await http(port, 'POST', '/notes/2', { headers: x, body: {} })).json.ctxId).toBe('2')
  expect((await s.call('notes', 'ping', {}, { id: 2 })).result.ctxId).toBe('2')

  // Raw, then the browser client making one call with and without its socket up.
  const rawHttp = (await http(port, 'POST', '/notes', { headers: x, body: { id: 3 } })).json
  const rawWs = (await s.call('notes', 'ping', { id: 3 })).result
  const url = `http://127.0.0.1:${port}`
  const clientHttp: any = await createJunctionClient({ url }).service('notes').invoke('ping', null, { id: 3 })
  const live: any = createJunctionClient({ url, timeout: 3000 })
  const up = new Promise<void>(r => live.once('connect', () => r()))
  live.connect(); await up
  const clientWs: any = await live.service('notes').invoke('ping', null, { id: 3 })
  live.disconnect()

  // Control: with no id in the body both transports delete rows 1 and 2.
  const ok = await both('DELETE', { status: 'new' }, {})
  expect([ok.http, ok.ws]).toEqual([['3:old:-'], ['3:old:-']])
  const rm = await both('DELETE', { status: 'new' }, { id: 3 })

  const HTTP = { raw: rawHttp.ctxId, client: clientHttp.ctxId, left: rm.http }
  expect(HTTP).toEqual({ raw: null, client: null, left: ['3:old:-'] })
  // base: '3', '3', and row 3 deleted with rows 1 and 2 left
  expect({ raw: rawWs.ctxId, client: clientWs.ctxId, left: rm.ws }).toEqual(HTTP)
})

test('form b: a remove with neither id nor filter is refused, whatever its body holds', async () => {
  const r = await both('DELETE', {}, { id: 3 })
  expect({ status: r.httpStatus, left: r.http.length }).toEqual({ status: 400, left: 3 })
  expect({ status: r.wsStatus, left: r.ws.length }).toEqual({ status: 400, left: 3 })   // base: row 3 deleted, no error
})

test('form c: a filtered patch writes the rows its filter names, and a create has no ctx.id', async () => {
  // Control: with no id in the body both transports write rows 1 and 2.
  const want = ['1:new:W', '2:new:W', '3:old:-']
  const ok = await both('PATCH', { status: 'new' }, { note: 'W' })
  expect([ok.http, ok.ws]).toEqual([want, want])
  const r = await both('PATCH', { status: 'new' }, { id: 3, note: 'W' })

  const { port, createIds } = await setup()
  expect((await http(port, 'POST', '/notes', { body: { id: 10, status: 'x' } })).status).toBe(201)
  const s = await ws(port)
  expect((await s.call('notes', 'create', { id: 11, status: 'x' })).type).toBe('service_result')

  expect({ rows: r.http, hookId: createIds[0] }).toEqual({ rows: want, hookId: null })
  // base: row 3 (status 'old') written, 1 and 2 not; hook sees '11'
  expect({ rows: r.ws, hookId: createIds[1] }).toEqual({ rows: want, hookId: null })
})
