import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Doc {
    id      Int    @id
    team    String
    ownerId Int
    @@gate(4.4.4.5)
  }`
// The scope for u5: rows of team red, or rows u5 owns => 1, 2. Rows 3 and 4 are never u5's.
const ROWS = [
  { id: 1, team: 'red',   ownerId: 6 },
  { id: 2, team: 'blue',  ownerId: 5 },
  { id: 3, team: 'blue',  ownerId: 6 },
  { id: 4, team: 'green', ownerId: 7 },
]
const AS5 = { token: 'u5' }

async function appWith(scope?: (c: any) => void) {
  const a = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'docs', model: 'Doc', ...(scope ? { hooks: { before: { all: [scope] } } } : {}) })],
  })
  for (const data of ROWS) await a.db.asSystem().doc.create({ data })
  const sock = await ws(a.port, 'u5')
  const ids  = (rows: any[]) => rows.map(r => r.id).sort()
  return {
    /** The ids a find answers, over HTTP then over the socket. */
    async find(qs: string, query: any) {
      const h = await http(a.port, 'GET', `/docs?${qs}`, AS5)
      const w = await sock.call('docs', 'find', null, { query })
      expect([h.status, w.type]).toEqual([200, 'service_result'])
      return { http: ids(h.json.data), ws: ids(w.result.data) }
    },
    async get(id: number, qs: string) { return (await http(a.port, 'GET', `/docs/${id}?${qs}`, AS5)).status },
    async count(qs: string) {
      const h = await http(a.port, 'POST', `/docs?${qs}`, { ...AS5, headers: { 'x-service-method': 'aggregate' }, body: { _count: true } })
      expect(h.status).toBe(200)
      return h.json._count
    },
  }
}
const both = (ids: number[]) => ({ http: ids, ws: ids })

test('form a: a caller sending $or and OR cannot erase the $or a before hook scoped the read with', async () => {
  const app = await appWith(c => { c.query.$or = [{ team: 'red' }, { ownerId: Number(c.user.id) }] })

  // Control: the scope holds on every ordinary call, and against either spelling alone.
  expect(await app.find('', {})).toEqual(both([1, 2]))
  expect(await app.find('$or[0][id][gt]=0', { $or: [{ id: { gt: 0 } }] })).toEqual(both([1, 2]))
  expect(await app.find('OR[0][id][gt]=0',  { OR:  [{ id: { gt: 0 } }] })).toEqual(both([1, 2]))
  expect(await app.get(3, '')).toBe(404)
  expect(await app.count('')).toBe(2)

  const qs = '$or[0][id]=1&OR[0][id][gt]=0'
  expect({
    find:  await app.find(qs, { $or: [{ id: 1 }], OR: [{ id: { gt: 0 } }] }),
    get:   await app.get(3, qs),
    count: await app.count(qs),
  }).toEqual({ find: both([1, 2]), get: 404, count: 2 })
})

test('form b: a caller sending $and and AND cannot erase the scope a before hook appended to $and', async () => {
  const app = await appWith(c => { c.query.$and = [...(c.query.$and ?? []), { ownerId: Number(c.user.id) }] })

  // Control: appending narrows the caller's own $and, as intended.
  expect(await app.find('', {})).toEqual(both([2]))
  expect(await app.find('$and[0][id][gt]=0', { $and: [{ id: { gt: 0 } }] })).toEqual(both([2]))
  expect(await app.get(3, '')).toBe(404)
  expect(await app.count('')).toBe(1)

  // With no hook at all, one of the caller's own two filters is dropped.
  const plain = await appWith()
  expect(await plain.find('$or[0][team]=blue', { $or: [{ team: 'blue' }] })).toEqual(both([2, 3]))
  const seen: any = {}
  for (const [x, y] of [['$or', 'OR'], ['OR', '$or'], ['$and', 'AND'], ['AND', '$and']])
    seen[`${x} then ${y}`] = await plain.find(`${x}[0][team]=blue&${y}[0][ownerId]=6`, { [x]: [{ team: 'blue' }], [y]: [{ ownerId: 6 }] })
  for (const [x, y] of [['$not', 'NOT'], ['NOT', '$not']])
    seen[`${x} then ${y}`] = await plain.find(`${x}[team]=blue&${y}[ownerId]=6`, { [x]: { team: 'blue' }, [y]: { ownerId: 6 } })

  const qs = '$and[0][id][gt]=0&AND[0][id][gt]=0'
  expect({
    find:   await app.find(qs, { $and: [{ id: { gt: 0 } }], AND: [{ id: { gt: 0 } }] }),
    get:    await app.get(3, qs),
    count:  await app.count(qs),
    noHook: seen,
  }).toEqual({
    find: both([2]), get: 404, count: 1,
    noHook: {
      '$or then OR':   both([3]), 'OR then $or':   both([3]),
      '$and then AND': both([3]), 'AND then $and': both([3]),
      '$not then NOT': both([4]), 'NOT then $not': both([4]),
    },
  })
})

