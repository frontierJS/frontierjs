import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    shop   String
    status String
    @@gate(0.4.4.5)
  }`
const ROWS = [{ shop: 's1', status: 'a' }, { shop: 's2', status: 'b' }]

// The same reads against the same service, once with no cache (the control) and
// once with `cache: true`. The cache may change how fast an answer comes, never
// what it is.
async function seeded(services: any[]) {
  const app = await mkApp({ schema: SCHEMA, services })
  for (const data of ROWS) await app.db.asSystem().order.create({ data })
  return app
}
const brief = (r: any) => ({ status: r.status, row: r.status === 200 ? r.json.status : null })

test('form a: a cached get answers for the filters it was asked with', async () => {
  // A leading hook that scopes reads through ctx.query, by which shop's site is calling.
  const scope = (ctx: any) => { const s = ctx.caller?.headers?.['x-shop']; if (s) ctx.query.shop = s }
  const hooks = { before: { find: [scope], get: [scope] } }
  const run = async (cache: boolean) => {
    const { port } = await seeded([
      J.createService({ name: 'orders', model: 'Order', cache }),
      J.createService({ name: 'scoped', model: 'Order', cache, hooks }),
    ])
    const get = (path: string, shop?: string) =>
      http(port, 'GET', path, shop ? { headers: { 'x-shop': shop } } : {})
    const firstA = brief(await get('/orders?$first=true&status=a'))
    const firstB = brief(await get('/orders?$first=true&status=b'))
    const plain  = brief(await get('/orders/1'))
    const wrong  = brief(await get('/orders/1?status=b'))       // row 1 is 'a': a 404
    const sock   = await ws(port)
    const wsA    = await sock.call('orders', 'find', null, { query: { $first: true, status: 'a' } })
    const wsB    = await sock.call('orders', 'find', null, { query: { $first: true, status: 'b' } })
    // Two callers. Row 1 is shop s1's: s1 reads it, s2 may not, by list or by id.
    const s1     = brief(await get('/scoped/1', 's1'))
    const s2list = (await get('/scoped', 's2')).json.data.map((r: any) => r.id)
    const s2     = brief(await get('/scoped/1', 's2'))
    const wsRow  = (f: any) => (f.result?.data ?? f.result)?.status ?? f.type
    return { firstA, firstB, plain, wrong, wsA: wsRow(wsA), wsB: wsRow(wsB), s1, s2list, s2 }
  }
  const right = {
    firstA: { status: 200, row: 'a' }, firstB: { status: 200, row: 'b' },
    plain:  { status: 200, row: 'a' }, wrong:  { status: 404, row: null },
    wsA: 'a', wsB: 'b',
    s1: { status: 200, row: 'a' }, s2list: [2], s2: { status: 404, row: null },
  }
  expect(await run(false)).toEqual(right)   // control: the declarations are right
  expect(await run(true)).toEqual(right)
}, 20000)

test('form b: a cached read answers for the reservedQuery keys it was asked with', async () => {
  const run = async (cache: boolean) => {
    const { port } = await seeded([J.createService({
      name: 'servers', model: 'Order', cache, reservedQuery: ['workspace_id'], methods: ['find', 'get'],
      async find(ctx: any) { return ROWS.filter(r => r.shop === ctx.reserved.workspace_id) },
      async get(ctx: any) {
        const row = ROWS[Number(ctx.id) - 1]
        if (row?.shop !== ctx.reserved.workspace_id) throw new J.NotFound('no such server')
        return row
      },
    })])
    const list = async (w: string) => (await http(port, 'GET', `/servers?workspace_id=${w}`)).json.data.map((r: any) => r.shop)
    const s1 = await list('s1'), s2 = await list('s2')
    const own   = brief(await http(port, 'GET', '/servers/1?workspace_id=s1'))
    const other = brief(await http(port, 'GET', '/servers/1?workspace_id=s2'))
    const sock  = await ws(port)
    const w2    = await sock.call('servers', 'find', null, { query: { workspace_id: 's2' } })
    return { s1, s2, own, other, ws2: w2.result.data.map((r: any) => r.shop) }
  }
  const right = {
    s1: ['s1'], s2: ['s2'], own: { status: 200, row: 'a' }, other: { status: 404, row: null }, ws2: ['s2'],
  }
  expect(await run(false)).toEqual(right)   // control: uncached, each workspace gets its own
  expect(await run(true)).toEqual(right)
}, 20000)
