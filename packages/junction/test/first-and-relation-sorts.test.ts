import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Cust {
    id   Int     @id @default(autoincrement())
    name String
    ssn  String? @guarded
    ords Ord[]
    @@gate(0.4.4.5)
  }
  model Vault {
    id    Int @id @default(autoincrement())
    level Int
    ords  Ord[]
    @@gate(5.5.5.5)
  }
  model Ord {
    id      Int    @id @default(autoincrement())
    title   String
    custId  Int
    cust    Cust   @relation(fields: [custId], references: [id])
    vaultId Int
    vault   Vault  @relation(fields: [vaultId], references: [id])
    @@fts([title])
    @@label(title)
    @@gate(0.4.4.5)
  }`

async function setup() {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'ords', model: 'Ord' }), J.createService({ name: 'custs', model: 'Cust' })],
  })
  const sys = db.asSystem()
  // name order (desc) is cust 2, 1, 3, so ord 2, 1, 3
  for (const name of ['bob', 'cat', 'ann']) await sys.cust.create({ data: { name, ssn: `ssn-${name}` } })
  for (const level of [1, 3, 2]) await sys.vault.create({ data: { level } })
  for (const n of [1, 2, 3]) await sys.ord.create({ data: { title: `part${n}`, custId: n, vaultId: n } })
  const sock = await ws(port, 'u5')
  /** The same find over both transports: [status, body] each. */
  const both = async (svc: string, qs: string, query: any) => {
    const h = await http(port, 'GET', `/${svc}?${qs}`, { token: 'u5' })
    const f = await sock.call(svc, 'find', null, { query })
    return { http: [h.status, h.json], ws: f.type === 'service_error' ? [f.error.status, f.error] : [200, f.result] }
  }
  return { both, caller: db.$setAuth({ id: '5' }) }
}
const ids = (r: any) => r[1].data.map((x: any) => x.id)

test('form a: $first answers the first row of the sort, offset and search it was given', async () => {
  const { both } = await setup()
  // control: the same directives on a list decide the first row
  const l = await both('ords', '$orderBy=-id&$limit=1', { $orderBy: '-id', $limit: 1 })
  expect([ids(l.http), ids(l.ws)]).toEqual([[3], [3]])
  const none = await both('ords', '$search=zzz', { $search: 'zzz' })
  expect([ids(none.http), ids(none.ws)]).toEqual([[], []])
  // control: $first alone, and $first with a filter that matches nothing
  expect((await both('ords', '$first=true', { $first: true })).http[1].id).toBe(1)
  expect((await both('ords', '$first=true&title=no', { $first: true, title: 'no' })).http[0]).toBe(404)

  const got: any = {}
  const s = await both('ords', '$first=true&$orderBy=-id', { $first: true, $orderBy: '-id' })
  got.newest = [s.http[1].id, s.ws[1].id]
  const o = await both('ords', '$first=true&$offset=1', { $first: true, $offset: 1 })
  got.offset1 = [o.http[1].id, o.ws[1].id]
  const m = await both('ords', '$first=true&$search=part3', { $first: true, $search: 'part3' })
  got.search = [m.http[1].id, m.ws[1].id]
  const z = await both('ords', '$first=true&$search=zzz', { $first: true, $search: 'zzz' })
  got.searchNoMatch = [z.http[0], z.ws[0]]
  expect(got).toEqual({ newest: [3, 3], offset1: [2, 2], search: [3, 3], searchNoMatch: [404, 404] })
}, 15000)

test('form b: a list sorts through a relation, as litestone does with the same orderBy', async () => {
  const { both, caller } = await setup()
  const orderBy = { cust: { name: 'desc' } }
  // control: litestone, same caller, same orderBy; and a sort by an own column
  expect((await caller.ord.findMany({ orderBy })).map((r: any) => r.id)).toEqual([2, 1, 3])
  expect(ids((await both('ords', '$orderBy=-title', { $orderBy: '-title' })).http)).toEqual([3, 2, 1])

  const r = await both('ords', '$orderBy[cust][name]=desc', { $orderBy: orderBy })
  const p = await both('ords', '$orderBy[cust][name]=desc&$limit=1', { $orderBy: orderBy, $limit: 1 })
  expect({ http: [r.http[0], ids(r.http)], ws: [r.ws[0], ids(r.ws)], page1: [ids(p.http), ids(p.ws)] })
    .toEqual({ http: [200, [2, 1, 3]], ws: [200, [2, 1, 3]], page1: [[2], [2]] })
}, 15000)

test('form c: a sort through a relation onto a hidden column or model is refused, not ignored', async () => {
  const { both, caller } = await setup()
  // control: litestone refuses both to this caller, and junction refuses the guarded column named directly
  const why = (orderBy: any) => caller.ord.findMany({ orderBy }).then(() => 'answered', (e: any) => e.name)
  expect(await why({ cust: { ssn: 'desc' } })).toBe('AccessDeniedError')
  expect(await why({ vault: { level: 'desc' } })).toBe('AccessDeniedError')
  expect((await both('custs', '$orderBy=-ssn', { $orderBy: '-ssn' })).http[0]).toBe(403)

  const g = await both('ords', '$orderBy[cust][ssn]=desc', { $orderBy: { cust: { ssn: 'desc' } } })
  const v = await both('ords', '$orderBy[vault][level]=desc', { $orderBy: { vault: { level: 'desc' } } })
  expect({ guarded: [g.http[0], g.ws[0]], gated: [v.http[0], v.ws[0]] })
    .toEqual({ guarded: [403, 403], gated: [403, 403] })
}, 15000)
