import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id    Int    @id @default(autoincrement())
    name  String
    items Item[]
    @@gate(0)
  }
  model Item {
    id      Int   @id @default(autoincrement())
    orderId Int
    order   Order @relation(fields: [orderId], references: [id])
    @@gate(0)
  }`

async function setup() {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', allowBulk: true })],
  })
  const sys = db.asSystem()
  for (const name of ['b', 'a', 'c']) await sys.order.create({ data: { name } })   // ids 1, 2, 3
  await sys.item.create({ data: { orderId: 1 } })
  const sock = await ws(port)
  type Ans = { via: string; status: number; body: any }
  return {
    sys,
    /** The same ask over both transports: `qs` raw for HTTP, `query` for the socket. */
    async both(qs: string, query: any): Promise<Ans[]> {
      const h = await http(port, 'GET', `/orders${qs}`)
      const w = await sock.call('orders', 'find', null, { query })
      return [
        { via: `HTTP ${qs}`, status: h.status, body: h.json },
        { via: `WS ${JSON.stringify(query)}`, status: w.error?.status ?? 200, body: w.result ?? w.error },
      ]
    },
    async aggregate(body: any): Promise<Ans[]> {
      const h = await http(port, 'POST', '/orders', { headers: { 'x-service-method': 'aggregate' }, body })
      const w = await sock.call('orders', 'aggregate', body)
      return [
        { via: `HTTP aggregate ${JSON.stringify(body)}`, status: h.status, body: h.json },
        { via: `WS aggregate ${JSON.stringify(body)}`, status: w.error?.status ?? 200, body: w.result ?? w.error },
      ]
    },
    remove: (qs: string) => http(port, 'DELETE', `/orders${qs}`),
  }
}
const ids = (b: any) => b?.data?.map((r: any) => r.id)
const names = (b: any) => (b?.errors ?? []).map((e: any) => e.parameter)
/** Compared as whole lists, so a failure prints every wrong answer. */
const statuses = (as: any[]) => as.map(a => `${a.via} -> ${a.status}`)
const want = (as: any[], s: number) => as.map(a => `${a.via} -> ${s}`)

test('form a: a $select list entry that is not a name is a 400, not a 500', async () => {
  const t = await setup()
  for (const a of await t.both('?$select[]=id', { $select: ['id'] })) expect(a.body.data).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
  const bad = [...await t.both('?$select[]=5', { $select: [5] }), ...await t.both('?$select[]=null', { $select: [null] })]
  expect(statuses(bad)).toEqual(want(bad, 400))
  for (const a of bad) expect(names(a.body)).toEqual(['$select'])
})

test('form b: a list $orderBy is read by the same grammar as the string and object forms', async () => {
  const t = await setup()
  // Controls: the same orders and the same typo, without the list.
  for (const a of await t.both('?$orderBy=name,-id', { $orderBy: 'name,-id' })) expect(ids(a.body)).toEqual([2, 1, 3])
  for (const a of await t.both('?$orderBy[id]=-1', { $orderBy: { id: -1 } })) expect(ids(a.body)).toEqual([3, 2, 1])
  for (const a of await t.both('?$orderBy[id]=sideways', { $orderBy: { id: 'sideways' } })) expect(a.status).toBe(400)
  for (const a of await t.both('?$orderBy[0][id]=desc', { $orderBy: [{ id: 'desc' }] })) expect(ids(a.body)).toEqual([3, 2, 1])

  const good = [
    ...await t.both('?$orderBy[0][id]=-1', { $orderBy: [{ id: -1 }] }),
    ...await t.both('?$orderBy[]=-id', { $orderBy: ['-id'] }),
  ]
  const two = await t.both('?$orderBy=name&$orderBy=-id', { $orderBy: ['name', '-id'] })
  const bad = [
    ...await t.both('?$orderBy[0][id]=sideways', { $orderBy: [{ id: 'sideways' }] }),
    ...await t.both('?$orderBy[]=null', { $orderBy: [null] }),
  ]
  expect(statuses([...good, ...two, ...bad])).toEqual([...want([...good, ...two], 200), ...want(bad, 400)])
  for (const a of good) expect(ids(a.body)).toEqual([3, 2, 1])
  for (const a of two)  expect(ids(a.body)).toEqual([2, 1, 3])
})

test('form c: a $or/$and member that is not a filter is a 400, not a 500 and not every row', async () => {
  const t = await setup()
  for (const a of await t.both('?$or[][name]=a', { $or: [{ name: 'a' }] })) expect(ids(a.body)).toEqual([2])
  for (const a of await t.both('?$or=x', { $or: 'x' })) expect(a.status).toBe(400)

  const bad: any[] = []
  for (const key of ['$or', '$and']) for (const [text, value] of [['null', null], ['5', 5], ['', '']] as const)
    bad.push(...await t.both(`?${key}[]=${text}`, { [key]: [value] }))
  for (const value of [null, 5]) {
    bad.push(...(await t.both('', { $count: { items: { where: { $or: [value] } } } })).slice(1))
    bad.push(...await t.aggregate({ where: { $or: [value] } }))
  }
  expect(statuses(bad)).toEqual(want(bad, 400))
})

test('form c, on a write: DELETE ?$or[]= is refused as an empty filter is, not a delete of the whole table', async () => {
  const t = await setup()
  expect((await t.remove('')).status).toBe(400)                       // control: the empty-filter guard
  await t.sys.item.removeMany({ where: {} })                          // so no foreign key saves a row
  expect(await t.sys.order.count({})).toBe(3)
  const r = await t.remove('?$or[]=')
  expect({ status: r.status, left: await t.sys.order.count({}) }).toEqual({ status: 400, left: 3 })
})

test('form d: a count given { toString: 1 } is refused by name as { a: 1 } is', async () => {
  const t = await setup()
  for (const a of await t.both('?$limit[a]=1', { $limit: { a: 1 } })) expect([a.status, names(a.body)]).toEqual([400, ['$limit']])
  const bad = await t.both('?$limit[toString]=1', { $limit: { toString: 1 } })
  expect(statuses(bad)).toEqual(want(bad, 400))
  for (const a of bad) expect(names(a.body)).toEqual(['$limit'])
})

test('form e: an $offset SQLite cannot bind is a 400 naming it, not a 500', async () => {
  const t = await setup()
  for (const a of await t.both('?$offset=1000000', { $offset: 1000000 })) expect([a.status, ids(a.body)]).toEqual([200, []])
  for (const a of await t.both('?$offset=1.5', { $offset: 1.5 })) expect([a.status, names(a.body)]).toEqual([400, ['$offset']])
  const bad = [
    ...await t.both('?$offset=9223372036854775807', { $offset: '9223372036854775807' }),
    ...await t.both('?$offset=99999999999999999999', { $offset: '99999999999999999999' }),
  ]
  expect(statuses(bad)).toEqual(want(bad, 400))
  for (const a of bad) expect(names(a.body)).toEqual(['$offset'])
})

test('form f: an aggregate `where` or `by` of the wrong shape is refused, not answered over every row', async () => {
  const t = await setup()
  for (const a of await t.aggregate({ where: { name: 'a' } })) expect(a.body).toEqual({ _count: 1 })
  for (const a of await t.aggregate({ by: ['name'] })) expect(a.body.data).toHaveLength(3)
  for (const a of await t.aggregate({ nope: 1 })) expect(a.status).toBe(400)
  const bad: any[] = []
  for (const body of [{ where: [1] }, { where: 'x' }, { by: 'name' }, { by: { 0: 'ssn' } }]) bad.push(...await t.aggregate(body))
  expect(statuses(bad)).toEqual(want(bad, 400))
})
