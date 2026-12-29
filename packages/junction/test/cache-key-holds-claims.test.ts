// `cache: true` keys every session-less caller as one, so a guest scoped
// by a grant (the shipped bearerClaim) is answered another guest's rows.
import { test, expect, afterEach } from 'bun:test'
import { join } from 'node:path'
import { TREE, J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
const B = await import(join(TREE, 'junction/src/core/bearer.ts'))
const { fingerprint } = await import(join(TREE, 'toolbelt/src/bearer/bearer.js'))
afterEach(stopAll)

const KEY = 'test-app-secret'
const SCHEMA = `
  model PortalLink {
    id        Int    @id @default(autoincrement())
    clientId  Int
    tokenHash String @unique @guarded
    @@gate(8)
  }
  model Invoice {
    id       Int    @id @default(autoincrement())
    clientId Int
    memo     String
    @@gate(0)
    @@allow(read, clientId == auth().portalClientId)
  }`

test('form a: a cached service never answers one grant holder with another\'s rows, nor a stranger with either\'s', async () => {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    client: { claims: ['portalClientId'] },
    app: { principal: B.bearerClaim({
      from: B.header('x-portal'), model: 'portalLink', column: 'tokenHash', key: KEY, claims: { portalClientId: 'clientId' },
    }) },
    services: [
      J.createService({ name: 'invoices', model: 'Invoice', cache: true }),
      // The control: same model, same rules, no cache.
      J.createService({ name: 'receipts', model: 'Invoice' }),
    ],
  })
  const sys = db.asSystem()
  for (const [clientId, token] of [[1, 'tok-a'], [2, 'tok-b']] as const) {
    await sys.portalLink.create({ data: { clientId, tokenHash: await fingerprint(token, { key: KEY, purpose: 'portalLink.tokenHash' }) } })
    await sys.invoice.create({ data: { clientId, memo: `client ${clientId}` } })
  }
  const as = (t?: string) => ({ headers: t ? { 'x-portal': t } : {} })
  const list = async (svc: string, t?: string) => {
    const r = await http(port, 'GET', `/${svc}`, as(t))
    expect(r.status).toBe(200)
    return r.json.data.map((x: any) => x.memo)
  }
  const overWs = async (svc: string, t?: string) => {
    const s = await ws(port, undefined, '/ws')
    const f = await s.call(svc, 'find', null, as(t))
    s.close()
    return f.result?.data?.map((x: any) => x.memo) ?? f
  }

  // Control: without the cache the rules hold, over both transports.
  expect([await list('receipts', 'tok-a'), await list('receipts', 'tok-b'), await list('receipts')])
    .toEqual([['client 1'], ['client 2'], []])
  expect([await overWs('receipts', 'tok-a'), await overWs('receipts', 'tok-b'), await overWs('receipts')])
    .toEqual([['client 1'], ['client 2'], []])
  expect((await http(port, 'GET', '/receipts/1', as('tok-b'))).status).toBe(404)
  expect((await http(port, 'GET', '/receipts/1')).status).toBe(404)

  // The same calls on the cached service, A first. Collected, so one failure shows every wrong answer.
  const got = {
    http: [await list('invoices', 'tok-a'), await list('invoices', 'tok-b'), await list('invoices')],
    ws:   [await overWs('invoices', 'tok-a'), await overWs('invoices', 'tok-b'), await overWs('invoices')],
    get:  [(await http(port, 'GET', '/invoices/1', as('tok-a'))).status,
           (await http(port, 'GET', '/invoices/1', as('tok-b'))).status,
           (await http(port, 'GET', '/invoices/1')).status],
  }
  expect(got).toEqual({
    http: [['client 1'], ['client 2'], []],
    ws:   [['client 1'], ['client 2'], []],
    get:  [200, 404, 404],
  })

  // And it is still a cache: a row written behind its back is not seen by the same grant.
  await sys.invoice.create({ data: { clientId: 1, memo: 'late' } })
  expect(await list('invoices', 'tok-a')).toEqual(['client 1'])
  expect(await list('receipts', 'tok-a')).toEqual(['client 1', 'late'])
}, 30000)
