// What a WRITE does with a `$` parameter its body never reads. One that shapes the
// answer is ignored; one that names fewer rows is refused, and a filtered bulk
// write is refused before its body runs: found unread afterwards, the 400 is
// about rows already gone.
import { test, expect, afterEach } from 'bun:test'
import { paginate } from '../src/core/hooks-builtin.ts'
import { J, mkApp, http, ws, sessionFor, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id   Int    @id @default(autoincrement())
    note String
    @@gate(1.4.4.4)
  }`

/** Ordinary overrides that never look at $.directives. */
const own = {
  async create(c: any) { return J.$.db.order.create({ data: c.data }) },
  async patch(c: any) {
    if (c.id != null) return J.$.db.order.update({ where: { id: Number(c.id) }, data: c.data })
    const rows = await J.$.db.order.findMany({ where: { note: c.query.note } })
    for (const r of rows) await J.$.db.order.update({ where: { id: r.id }, data: c.data })
    return rows
  },
  async remove(c: any) {
    if (c.id != null) return J.$.db.order.remove({ where: { id: Number(c.id) } })
    const rows = await J.$.db.order.findMany({ where: { note: c.query.note } })
    for (const r of rows) await J.$.db.order.remove({ where: { id: r.id } })
    return rows
  },
}

async function app(def: any = own) {
  const { db, port, app } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', allowBulk: true, ...def })],
  })
  const sys = db.asSystem().order
  for (const note of ['one', 'two', 'two', 'two']) await sys.create({ data: { note } })
  const rows = async () => (await sys.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.note)
  return { app, port, rows }
}
const token = 'u5'
const START = ['one', 'two', 'two', 'two']
const committed = (e: any) => e?.data?.committed ?? e?.committed ?? false

test('a parameter that only shapes the answer is ignored, on HTTP and WebSocket', async () => {
  const { port, rows } = await app()
  const made = await http(port, 'POST', '/orders?$select=id&$limit=5', { token, body: { note: 'new' } })
  expect([made.status, made.json.note]).toEqual([201, 'new'])
  expect((await http(port, 'PATCH', '/orders/1?$select=id&$limit=1', { token, body: { note: 'uno' } })).status).toBe(200)
  const s = await ws(port, token)
  const f = await s.call('orders', 'create', { note: 'ws' }, { query: { $select: 'id' } })
  expect(f.result.note).toBe('ws')
  expect(await rows()).toEqual(['uno', 'two', 'two', 'two', 'new', 'ws'])
})

test('a hand-written bulk write is refused before it touches a row, on HTTP and WebSocket', async () => {
  const { port, rows } = await app()
  for (const q of ['$limit=1', '$offset=2', '$search=x', '$onlyDeleted=true']) {
    const r = await http(port, 'DELETE', `/orders?note=two&${q}`, { token })
    expect([q, r.status, committed(r.json)]).toEqual([q, 400, false])
    expect(r.json.errors[0].parameter).toBe(q.split('=')[0])
  }
  expect((await http(port, 'PATCH', '/orders?note=two&$limit=1', { token, body: { note: 'x' } })).status).toBe(400)
  const s = await ws(port, token)
  const f = await s.call('orders', 'remove', null, { query: { note: 'two', $limit: 1 } })
  expect(f.error.status).toBe(400)
  expect(await rows()).toEqual(START)

  // Control: the same write with nothing narrowed runs.
  expect((await http(port, 'DELETE', '/orders?note=two', { token })).status).toBe(200)
  expect(await rows()).toEqual(['one'])
})

test('an internal caller is refused the same way, past the hooks too', async () => {
  const { app: a, rows } = await app({})
  const opts = { directives: { limit: 1 }, user: sessionFor(token) }
  for (const method of ['remove', '_remove']) {
    const err = await a.service('orders')[method]({ note: 'two' }, opts).catch((e: any) => e)
    expect([method, err.status, err.message]).toEqual([method, 400, expect.stringContaining("does not apply '$limit'")])
  }
  expect(await rows()).toEqual(START)
})

test("under paginate(), the caller's $limit is refused and the hook's own is not", async () => {
  const hooks = { before: { all: [paginate(20, 100)] } }
  for (const def of [{ hooks }, { ...own, hooks }]) {
    const { port, rows } = await app(def)
    expect((await http(port, 'DELETE', '/orders?note=two&$limit=1', { token })).status).toBe(400)
    expect(await rows()).toEqual(START)
    expect((await http(port, 'DELETE', '/orders?note=two', { token })).status).toBe(200)
    expect(await rows()).toEqual(['one'])
  }
})

test("a $limit a hook took off is the hook's to apply", async () => {
  const { port, rows } = await app({ ...own, hooks: { before: { remove: [(c: any) => { delete c.directives.limit }] } } })
  expect((await http(port, 'DELETE', '/orders?note=two&$limit=1', { token })).status).toBe(200)
  expect(await rows()).toEqual(['one'])
})

test('a write by id that leaves a row-narrowing flag unread is a 400 that says it was made', async () => {
  const { port, rows } = await app()
  const r = await http(port, 'PATCH', '/orders/1?$onlyDeleted=true', { token, body: { note: 'uno' } })
  expect([r.status, committed(r.json)]).toEqual([400, true])
  expect((await rows())[0]).toBe('uno')
})
