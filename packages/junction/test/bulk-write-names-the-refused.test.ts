import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

// Everyone signed in reads every order; only the owner changes or removes one.
const SCHEMA = `
  model Order {
    id      Int    @id @default(autoincrement())
    ownerId Int
    batch   String @default("b")
    note    String @default("")
    @@gate(4.4.4.4)
    @@allow(create, true)
    @@allow(read, true)
    @@allow(update, ownerId == auth().id)
    @@allow(delete, ownerId == auth().id)
  }`

async function setup(extra: any = {}) {
  const a = await mkApp({ schema: SCHEMA, services: [
    J.createService({ name: 'orders', model: 'Order', allowBulk: true, ...extra })] })
  // ids 1 (u5's), 2 and 3 (someone else's)
  for (const ownerId of [5, 9, 9]) await a.db.asSystem().order.create({ data: { ownerId } })
  return { ...a, rows: () => a.db.asSystem().order.findMany({ orderBy: { id: 'asc' } }) }
}
const ids = (errors: any) => (errors ?? []).map((e: any) => [e.data.id, e.error.status])

test('form a: a filtered bulk patch/remove reports the rows the write policy refused', async () => {
  const { port, rows } = await setup()
  const s = await ws(port, 'u5')

  // Controls: the caller reads row 2, may not write it by id (403), may write their own.
  expect((await http(port, 'GET', '/orders/2', { token: 'u5' })).status).toBe(200)
  expect((await http(port, 'PATCH', '/orders/2', { token: 'u5', body: { note: 'm' } })).status).toBe(403)
  expect((await http(port, 'DELETE', '/orders/2', { token: 'u5' })).status).toBe(403)
  const own = await http(port, 'PATCH', '/orders?ownerId=5', { token: 'u5', body: { note: 'mine' } })
  expect([own.status, own.json.data.length, own.json.errors]).toEqual([200, 1, []])
  // Control: a filter that matches nothing is an honest empty answer.
  const none = await http(port, 'PATCH', '/orders?ownerId=77', { token: 'u5', body: { note: 'm' } })
  expect([none.status, none.json.data, none.json.errors]).toEqual([200, [], []])

  const got: any = {}
  // Some written, some refused: 200, and the refused ones are named in errors.
  const mixed = await http(port, 'PATCH', '/orders?batch=b', { token: 'u5', body: { note: 'm' } })
  got.mixed = [mixed.status, mixed.json.data?.map((r: any) => r.id), ids(mixed.json.errors)]
  // Every matched row refused: 422 carrying the rows (FJS-D2535), over both transports.
  const all = await http(port, 'PATCH', '/orders?ownerId=9', { token: 'u5', body: { note: 'm' } })
  got.patch = all.status
  got.remove = (await http(port, 'DELETE', '/orders?ownerId=9', { token: 'u5' })).status
  const w = await s.call('orders', 'patch', { note: 'm' }, { query: { ownerId: 9 } })
  got.ws = w.error?.status ?? w.error?.code ?? w.type
  s.close()
  expect((await rows()).map((r: any) => r.note)).toEqual(['m', '', ''])   // nothing refused was written

  // transactional: true promises "one failed row is a 422 and nothing is written" (README, Bulk operations).
  const t = await setup({ transactional: true })
  const tr = await http(t.port, 'PATCH', '/orders?batch=b', { token: 'u5', body: { note: 'm' } })
  got.transactional = [tr.status, (await t.rows()).map((r: any) => r.note)]

  expect(got).toEqual({
    mixed: [200, [1], [[2, 403], [3, 403]]], patch: 422, remove: 422, ws: 422,
    transactional: [422, ['', '', '']],
  })
})
