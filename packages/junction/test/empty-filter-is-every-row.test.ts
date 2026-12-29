import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    status String @default("open")
    @@gate(4.4.4.4)
  }`

async function setup() {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', allowBulk: true })],
  })
  const sys = db.asSystem().order
  /** Four rows, two open and two late. */
  const seed = async () => {
    for (const r of await sys.findMany({})) await sys.delete({ where: { id: r.id } })
    for (let i = 0; i < 4; i++) await sys.create({ data: { status: i % 2 ? 'late' : 'open' } })
  }
  const left    = () => sys.count({})
  const wiped   = async () => (await sys.findMany({})).filter((r: any) => r.status === 'WIPED').length
  return { port, seed, left, wiped, sock: await ws(port, 'u5') }
}

/** What the guard says today about a filter nobody wrote. */
const REFUSED = 'no filter conditions'

test('form a: a filter that names no condition is refused as an unwritten one is, by DELETE and PATCH, on HTTP and WebSocket', async () => {
  const { port, seed, left, wiped, sock } = await setup()
  const token = 'u5'

  // Controls: the guard is on over both transports, and a real filter works.
  await seed()
  const bare = await http(port, 'DELETE', '/orders', { token })
  expect([bare.status, bare.text.includes(REFUSED), await left()]).toEqual([400, true, 4])
  const bareWs = await sock.call('orders', 'remove', null, { query: {} })
  expect([JSON.stringify(bareWs).includes(REFUSED), await left()]).toEqual([true, 4])
  const real = await http(port, 'DELETE', '/orders?$or[][status]=late', { token })
  expect([real.status, await left()]).toEqual([200, 2])

  const got: any[] = [], want: any[] = []
  // The wording is not asked here: fix 32 refuses the empty member itself, first.
  for (const q of ['$or[]=', '$and[]=', '$or[0]=']) {
    await seed()
    const del = await http(port, 'DELETE', `/orders?${q}`, { token })
    got.push(['DELETE', q, del.status, await left()])
    want.push(['DELETE', q, 400, 4])
    await seed()
    const pat = await http(port, 'PATCH', `/orders?${q}`, { token, body: { status: 'WIPED' } })
    got.push(['PATCH', q, pat.status, await wiped()])
    want.push(['PATCH', q, 400, 0])
  }
  for (const query of [{ $and: [] }, { $and: [{}] }, { $or: [{}] }, { $not: {} }, { status: {} }, { $and: [{ $not: { status: {} } }] }]) {
    const q = JSON.stringify(query)
    await seed()
    const del = await sock.call('orders', 'remove', null, { query })
    got.push(['remove', q, JSON.stringify(del).includes(REFUSED), await left()])
    want.push(['remove', q, true, 4])
    await seed()
    const pat = await sock.call('orders', 'patch', { status: 'WIPED' }, { query })
    got.push(['patch', q, JSON.stringify(pat).includes(REFUSED), await wiped()])
    want.push(['patch', q, true, 0])
  }
  expect(got).toEqual(want)

  // The guard must not over-reach: an empty part beside a real one still scopes.
  for (const query of [{ status: 'late', $or: [] }, { $or: [{}, { status: 'late' }] }, { status: { $in: ['late'] } }, { $not: { status: 'open' } }]) {
    await seed()
    await sock.call('orders', 'remove', null, { query })
    expect([JSON.stringify(query), await left()]).toEqual([JSON.stringify(query), 2])
  }
  // `null` is a condition, and it matches nothing here.
  await seed()
  await sock.call('orders', 'remove', null, { query: { status: null } })
  expect(await left()).toBe(4)
}, 20000)

test('form b: a bulk remove whose only filter is {$or: []} is refused, not run on every row, on HTTP and WebSocket', async () => {
  const { port, seed, left, sock } = await setup()
  await seed()
  const one = await sock.call('orders', 'remove', null, { query: { $or: [{ status: 'late' }] } })
  expect([one.result?.data?.length, await left()]).toEqual([2, 2])
  await seed()
  const none = await sock.call('orders', 'remove', null, { query: { $or: [] } })
  expect([none.result?.data?.length ?? 'refused', await left()]).toEqual(['refused', 4])
  expect(JSON.stringify(none)).toContain(REFUSED)
  // `$or=[]` is how toolbelt's encodeQueryString (the stock client's) spells { $or: [] }.
  await seed()
  const viaHttp = await http(port, 'DELETE', '/orders?$or=[]', { token: 'u5' })
  expect([viaHttp.status, viaHttp.text.includes(REFUSED), await left()]).toEqual([400, true, 4])
}, 20000)
