// an ARRAY body on PATCH / PUT answers success and writes nothing.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    status String @default("a")
    note   String? @length(1, 10)
    @@gate(1.4.4.5)
    @@allow(all, true)
  }`
const setup = async () => {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', allowBulk: true })],
  })
  const orders = db.asSystem().order
  for (const status of ['a', 'b', 'b', 'b']) await orders.create({ data: { status, note: 'old' } })
  const notes = async () => (await orders.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.note)
  return { port, notes, sock: await ws(port, 'u5') }
}
// valid row, unknown key, value over @length, no rows at all
const ARRAYS: any[] = [[{ note: 'arr' }], [{ bogus: 1 }], [{ note: 'waytoolongnote' }], []]
const wsStatus = (f: any) => f.type === 'service_error' ? f.error.status : f.type

test('form a: an array body on PATCH/PUT by id is refused, not answered 200 with nothing written', async () => {
  const { port, notes, sock } = await setup()
  // Controls: the same fields as an object are written, and refused when wrong.
  expect((await http(port, 'PATCH', '/orders/3', { token: 'u5', body: { note: 'one' } })).json.note).toBe('one')
  expect((await http(port, 'PUT', '/orders/3', { token: 'u5', body: { note: 'old' } })).json.note).toBe('old')
  expect((await http(port, 'PATCH', '/orders/3', { token: 'u5', body: { bogus: 1 } })).status).toBe(400)
  expect((await http(port, 'PATCH', '/orders/3', { token: 'u5', body: { note: 'waytoolongnote' } })).status).toBe(400)

  const got: any[] = [], want: any[] = []
  for (const [verb, method] of [['PATCH', 'patch'], ['PUT', 'update']]) for (const body of ARRAYS) {
    const call = `${verb} ${JSON.stringify(body)}`
    got.push([call, (await http(port, verb!, '/orders/3', { token: 'u5', body })).status,
      wsStatus(await sock.call('orders', method!, body, { id: 3 }))])
    want.push([call, 400, 400])
  }
  expect(await notes()).toEqual(['old', 'old', 'old', 'old'])  // nothing was written ...
  expect(got).toEqual(want)                                    // ... so nothing may answer success
}, 20_000)

test('form b: an array body on a filtered bulk PATCH is refused, not reported as written to every row', async () => {
  const { port, notes, sock } = await setup()
  // Controls: an object reaches the three matched rows, and a bad one is refused.
  const ok = await http(port, 'PATCH', '/orders?status=b', { token: 'u5', body: { note: 'new' } })
  expect([ok.status, ok.json.total, ok.json.errors]).toEqual([200, 3, []])
  expect(await notes()).toEqual(['old', 'new', 'new', 'new'])
  expect((await http(port, 'PATCH', '/orders?status=b', { token: 'u5', body: { bogus: 1 } })).status).toBe(400)

  const got: any[] = [], want: any[] = []
  for (const body of ARRAYS) {
    const call = `PATCH ?status=b ${JSON.stringify(body)}`
    got.push([call, (await http(port, 'PATCH', '/orders?status=b', { token: 'u5', body })).status,
      wsStatus(await sock.call('orders', 'patch', body, { query: { status: 'b' } }))])
    want.push([call, 400, 400])
  }
  expect(await notes()).toEqual(['old', 'new', 'new', 'new'])
  expect(got).toEqual(want)
}, 20_000)
