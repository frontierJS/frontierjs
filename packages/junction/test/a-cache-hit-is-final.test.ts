import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Item {
    id    Int    @id @default(autoincrement())
    name  String
    price Int
    @@gate(0.4.4.5)
  }`

test('form a: a cache hit answers what the miss answered, after hooks applied once', async () => {
  const double = (ctx: any) => { for (const r of ctx.result.data) r.price *= 2 }
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [
      J.createService({ name: 'items', model: 'Item', cache: true, hooks: { after: { find: [double] } } }),
      J.createService({ name: 'plain', model: 'Item', hooks: { after: { find: [double] } } }),   // control: same service, no cache
    ],
  })
  await db.asSystem().item.create({ data: { name: 'Pen', price: 100 } })

  const prices = async (path: string) => {
    const out: number[] = []
    for (let i = 0; i < 4; i++) {
      const r = await http(port, 'GET', path)
      expect(r.status).toBe(200)
      out.push(r.json.data[0].price)
    }
    return out
  }
  expect(await prices('/plain')).toEqual([200, 200, 200, 200])
  expect(await prices('/items')).toEqual([200, 200, 200, 200])

  // The socket shares the entry (public caller, same query), so it must answer the same.
  const s = await ws(port)
  const w = await s.call('items', 'find', null, { query: {} })
  expect(w.result.data[0].price).toBe(200)
}, 20_000)

test('form b: an entry expires ttl after it was filled, however often it is read', async () => {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'items', model: 'Item', cache: { ttl: '1 second' } })],
  })
  await db.asSystem().item.create({ data: { name: 'Pen', price: 100 } })
  const count = async () => (await http(port, 'GET', '/items')).json.data.length

  expect(await count()).toBe(1)
  const filled = Date.now()
  await db.asSystem().item.create({ data: { name: 'Ink', price: 100 } })   // behind the cache
  expect(await count()).toBe(1)                                            // control: the cache is on

  let freshAfter: number | null = null, gap = 0, last = Date.now()
  while (Date.now() - filled < 4000) {
    await sleep(100)
    const n = await count()
    gap = Math.max(gap, Date.now() - last); last = Date.now()
    if (n === 2) { freshAfter = Date.now() - filled; break }
  }
  if (freshAfter === null) console.log(`still stale ${Date.now() - filled}ms after the fill; ttl 1000ms, longest gap between reads ${gap}ms`)
  expect(freshAfter).not.toBeNull()
}, 20_000)
