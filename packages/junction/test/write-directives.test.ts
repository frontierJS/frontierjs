// a refused $ parameter on a write answers 400 with the write already made.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Customer {
    id     Int     @id @default(autoincrement())
    name   String
    orders Order[]
    @@gate(1.4.4.4)
  }
  model Order {
    id         Int       @id @default(autoincrement())
    note       String
    customerId Int?
    customer   Customer? @relation(fields: [customerId], references: [id])
    @@gate(1.4.4.4)
  }`

// The ordinary overrides: each writes through the caller's own client and answers the row.
const handWritten = {
  async create(c: any) { return J.$.db.order.create({ data: c.data }) },
  async patch(c: any)  { return J.$.db.order.update({ where: { id: Number(c.id) }, data: c.data }) },
  async remove(c: any) { return J.$.db.order.remove({ where: { id: Number(c.id) } }) },
}
const app = async (def: any) => {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', channel: 'orders', ...def })],
    join: (a, conn) => a.channel('orders').join(conn),
  })
  const sys = db.asSystem()
  await sys.order.create({ data: { note: 'one' } })
  await sys.order.create({ data: { note: 'two' } })
  const rows = async () => (await sys.order.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.note)
  return { port, rows }
}
/** The one rule: a refused call changed nothing, or says data.committed as FJS-688 does. The violation, or 'ok'. */
const verdict = (refused: boolean, before: string[], after: string[], error: any) =>
  refused && error?.data?.committed !== true && JSON.stringify(before) !== JSON.stringify(after)
    ? `refused, but the rows went ${JSON.stringify(before)} -> ${JSON.stringify(after)}` : 'ok'

test('form a: a hand-written write refused for an unread directive has not been made', async () => {
  const seen: Record<string, string> = {}
  const { port, rows } = await app(handWritten)

  // Control: the overrides work, and a replayed Idempotency-Key writes once.
  const key = { 'idempotency-key': 'ctl' }
  const c1 = await http(port, 'POST', '/orders', { token: 'u5', body: { note: 'ctl' }, headers: key })
  const c2 = await http(port, 'POST', '/orders', { token: 'u5', body: { note: 'ctl' }, headers: key })
  expect([c1.status, c2.status]).toEqual([201, 201])
  expect(c2.json.id).toBe(c1.json.id)
  expect(await rows()).toEqual(['one', 'two', 'ctl'])

  const tryHttp = async (name: string, method: string, path: string, o: any = {}) => {
    const before = await rows()
    const r = await http(port, method, path, { token: 'u5', ...o })
    seen[`http ${name}`] = verdict(r.status >= 400, before, await rows(), r.json)
  }
  await tryHttp('create $select', 'POST', '/orders?$select=id,note', { body: { note: 'a' } })
  await tryHttp('create $limit',  'POST', '/orders?$limit=5',        { body: { note: 'b' } })
  await tryHttp('patch $select',  'PATCH', '/orders/1?$select=id',   { body: { note: 'c' } })
  await tryHttp('remove $select', 'DELETE', '/orders/2?$select=id')

  const s = await ws(port, 'u5')
  const before = await rows()
  const f = await s.call('orders', 'create', { note: 'd' }, { query: { $select: 'id,note' } })
  expect(f.type).not.toBe('TIMEOUT')
  seen['ws create $select'] = verdict(!!f.error || f.type === 'service_error', before, await rows(), f.error)

  expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map(k => [k, 'ok'])))

  // The same key, twice: one request, so one row at most.
  for (let i = 0; i < 2; i++)
    await http(port, 'POST', '/orders?$select=id,note', { token: 'u5', body: { note: 'keyed' }, headers: { 'idempotency-key': 'k' } })
  expect((await rows()).filter((n: string) => n === 'keyed').length).toBeLessThanOrEqual(1)
}, 20000)

test('form b: a write refused for an unknown $populate relation has not been made', async () => {
  const seen: Record<string, string> = {}
  const { port, rows } = await app({})   // no override: the derived create/update/patch

  // Controls: a real relation is answered, and an unknown $select is refused before the write.
  const ok = await http(port, 'POST', '/orders?$populate=customer', { token: 'u5', body: { note: 'ok' } })
  expect(ok.status).toBe(201)
  expect(ok.json).toHaveProperty('customer')
  const sel = await http(port, 'POST', '/orders?$select=zzz', { token: 'u5', body: { note: 'sel' } })
  expect(sel.status).toBe(400)
  expect(await rows()).toEqual(['one', 'two', 'ok'])

  const tryHttp = async (name: string, method: string, path: string, note: string) => {
    const before = await rows()
    const r = await http(port, method, path, { token: 'u5', body: { note } })
    expect(r.status).toBe(400)
    expect(r.json.detail).toContain("Unknown relation 'zzz'")
    seen[`http ${name}`] = verdict(true, before, await rows(), r.json)
  }
  await tryHttp('create', 'POST',  '/orders?$populate=zzz',   'a')
  await tryHttp('patch',  'PATCH', '/orders/1?$populate=zzz', 'b')

  const s = await ws(port, 'u5')
  const before = await rows()
  const f = await s.call('orders', 'create', { note: 'c' }, { query: { $populate: 'zzz' } })
  expect(f.type).not.toBe('TIMEOUT')
  seen['ws create'] = verdict(!f.result, before, await rows(), f.error)

  expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map(k => [k, 'ok'])))
}, 20000)
