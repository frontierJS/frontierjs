// POST + X-Service-Method: upsert, body naming data.id.
// bridge.ts toContext promises 'data.id != null -> patch (200)'. The method is
// rewritten to patch, the id never reaches ctx.id, so it runs as a BULK patch.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    title  String
    status String
    @@gate(1.4.4.5)
  }`
const UPSERT = { 'x-service-method': 'upsert' }

async function setup() {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [
      J.createService({ name: 'orders', model: 'Order', allowBulk: true }),
      J.createService({ name: 'strict', model: 'Order' }),   // the default: bulk writes off
    ],
  })
  for (const [title, status] of [['one', 'new'], ['two', 'new'], ['three', 'old']])
    await db.asSystem().order.create({ data: { title, status } })
  const titles = async () => (await db.asSystem().order.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.title)
  return { port, titles }
}

test('form a: an upsert naming id 1, with a filter, writes row 1 alone', async () => {
  const { port, titles } = await setup()
  // Controls: the same call as a plain PATCH by id, and over the socket.
  const patch = await http(port, 'PATCH', '/orders/1?status=new', { token: 'u5', body: { id: 1, title: 'P' } })
  expect([patch.status, patch.json.id, patch.json.title]).toEqual([200, 1, 'P'])
  const s = await ws(port, 'u5')
  const frame = await s.call('orders', 'patch', { title: 'W' }, { id: 1, query: { status: 'new' } })
  expect([frame.result.id, frame.result.title]).toEqual([1, 'W'])
  expect(await titles()).toEqual(['W', 'two', 'three'])

  const up = await http(port, 'POST', '/orders?status=new', { token: 'u5', headers: UPSERT, body: { id: 1, title: 'U' } })
  expect(await titles()).toEqual(['U', 'two', 'three'])   // base: row 2 is retitled too
  expect([up.status, up.json.id, up.json.title]).toEqual([200, 1, 'U'])
}, 20000)

test('form b: an upsert naming id 1 never writes the row the filter matches, and works on a default service', async () => {
  const { port, titles } = await setup()
  // Control: the create half of upsert works.
  const made = await http(port, 'POST', '/strict', { token: 'u5', headers: UPSERT, body: { title: 'four', status: 'new' } })
  expect([made.status, made.json.id]).toEqual([201, 4])
  // Control: PATCH by id answers for the row the id names.
  const patch = await http(port, 'PATCH', '/orders/1?status=new', { token: 'u5', body: { id: 1, title: 'P' } })
  expect([patch.status, await titles()]).toEqual([200, ['P', 'two', 'three', 'four']])

  // No filter, allowBulk off (the default): the plainest upsert there is.
  const plain = await http(port, 'POST', '/strict', { token: 'u5', headers: UPSERT, body: { id: 1, title: 'U' } })
  const afterPlain = await titles()
  // Row 3 is the only 'old' one; the body names row 1. Whether row 1 is written past a
  // filter it fails is write-by-id-keeps-the-filter's question. Row 3 must not be.
  await http(port, 'POST', '/orders?status=old', { token: 'u5', headers: UPSERT, body: { id: 1, title: 'X' } })

  expect({ plain: plain.status, afterPlain, othersAfterFiltered: (await titles()).slice(1) }).toEqual({
    plain: 200, afterPlain: ['U', 'two', 'three', 'four'], othersAfterFiltered: ['two', 'three', 'four'] })
}, 20000)
