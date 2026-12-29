// The body `where` of an `aggregate` must be ANDed with what a hook put on ctx.query
// (src/core/litestone.ts, parseAggregate). A spread lets a caller replace the hook's filter.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id      Int    @id @default(autoincrement())
    ownerId Int
    team    String
    amount  Int
    @@gate(4.4.4.4)
  }`
const ROWS = [
  { ownerId: 5, team: 'red',  amount: 1 }, { ownerId: 5, team: 'red',  amount: 2 },
  { ownerId: 3, team: 'blue', amount: 10 }, { ownerId: 3, team: 'blue', amount: 20 },
  { ownerId: 3, team: 'blue', amount: 30 },
]

/** `narrow` is the app's one scoping hook, on every method. */
async function app(narrow: (ctx: any) => void) {
  const a = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', hooks: { before: { all: [narrow] } } })],
  })
  for (const data of ROWS) await a.db.asSystem().order.create({ data })
  const token = 'u5'
  const sock = await ws(a.port, token)
  return {
    find: async (qs = '') => {
      const r = await http(a.port, 'GET', `/orders${qs}`, { token })
      expect(r.status).toBe(200)
      return r.json.data.map((x: any) => x.amount).sort((x: number, y: number) => x - y)
    },
    /** The same body over both transports; answers [http, ws]. */
    agg: async (body: any) => {
      const h = await http(a.port, 'POST', '/orders', { token, body, headers: { 'x-service-method': 'aggregate' } })
      expect(h.status).toBe(200)
      const w = await sock.call('orders', 'aggregate', body)
      expect(w.result).toBeDefined()
      return [h.json, w.result]
    },
  }
}

test("form a: a body where naming the hook's own key cannot reach the rows the hook hides", async () => {
  const { find, agg } = await app(ctx => { ctx.query.team = 'red' })
  // Controls: find holds the scope even when the caller names the key, and so does an
  // aggregate whose where names nothing, or another column.
  expect(await find()).toEqual([1, 2])
  expect(await find('?team=blue')).toEqual([1, 2])
  for (const r of await agg({ _count: true, _sum: { amount: true } })) expect(r).toMatchObject({ _count: 2, _sum: { amount: 3 } })
  for (const r of await agg({ _count: true, where: { ownerId: 3 } })) expect(r._count).toBe(0)
  for (const r of await agg({ _count: true, where: { team: 'red', amount: 2 } })) expect(r._count).toBe(1)

  // team = 'red' AND team = 'blue' is no row at all.
  const blue = await agg({ by: ['team'], where: { team: 'blue' }, _sum: { amount: true } })
  expect(blue.map(r => r.data)).toEqual([[], []])
})

test('form b: an owner scope holds against an operator, another owner, and a second $or', async () => {
  const own = await app(ctx => { ctx.query.ownerId = Number(ctx.user.id) })
  expect(await own.find()).toEqual([1, 2])
  expect(await own.find('?ownerId=3')).toEqual([1, 2])
  const seen: any = {}
  seen.range = (await own.agg({ _count: true, where: { ownerId: { $gt: 0 } } })).map(r => r._count)
  seen.other = (await own.agg({ _count: true, where: { ownerId: 3 } })).map(r => r._count)

  const or = await app(ctx => { ctx.query.$or = [{ ownerId: Number(ctx.user.id) }, { team: 'shared' }] })
  expect(await or.find()).toEqual([1, 2])
  seen.or = (await or.agg({ _count: true, where: { $or: [{ amount: { $gt: 0 } }] } })).map(r => r._count)

  expect(seen).toEqual({ range: [2, 2], other: [0, 0], or: [2, 2] })
})
