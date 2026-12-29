import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const move = (port: number, path: string, name: string) =>
  http(port, 'POST', path, { token: 'u5', body: {}, headers: { 'x-service-method': name } })
const poll = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await sleep(10) }

// A String business key beside the Int @id.
test('form a: a move on /tickets/1 moves the row the service names 1 (code "1"), not the row whose id is 1', async () => {
  const { db, port } = await mkApp({
    schema: `
      enum TicketState { open shut }
      model Ticket {
        id     Int         @id @default(autoincrement())
        code   String      @unique
        note   String?
        status TicketState @default(open)
        @@gate(1.4.4.5)
        @@allow(all, true)
        @@transitions(status, close: open -> shut)
      }`,
    services: [J.createService({ name: 'tickets', model: 'Ticket', idField: 'code' })],
  })
  const t = db.asSystem().ticket
  await t.create({ data: { code: 'abc' } })   // id 1
  await t.create({ data: { code: '1' } })     // id 2
  await t.create({ data: { code: 'xyz' } })   // id 3

  // Control: get and patch at the same address reach code '1'.
  expect((await http(port, 'GET', '/tickets/1', { token: 'u5' })).json.code).toBe('1')
  expect((await http(port, 'PATCH', '/tickets/1', { token: 'u5', body: { note: 'n' } })).json.code).toBe('1')

  const one = await move(port, '/tickets/1', 'close')
  const xyz = await move(port, '/tickets/xyz', 'close')
  const rows = await t.findMany({ orderBy: { id: 'asc' } })
  expect({
    one: [one.status, one.json?.code], xyz: [xyz.status, xyz.json?.code],
    rows: Object.fromEntries(rows.map((r: any) => [r.code, r.status])),
  }).toEqual({ one: [200, '1'], xyz: [200, 'xyz'], rows: { abc: 'open', 1: 'shut', xyz: 'shut' } })
}, 15000)

// An Int business key: an invoice number. Same call over HTTP and over a WebSocket, with a subscriber watching.
test('form b: publish on /invs/2 moves and announces invoice number 2, over HTTP and WebSocket', async () => {
  const run = async (over: 'http' | 'ws') => {
    const { db, port } = await mkApp({
      schema: `
        enum InvState { draft live }
        model Inv {
          id     Int      @id @default(autoincrement())
          number Int      @unique
          note   String?
          status InvState @default(draft)
          @@gate(1.4.4.5)
          @@allow(all, true)
          @@transitions(status, publish: draft -> live)
        }`,
      services: [J.createService({ name: 'invs', model: 'Inv', idField: 'number', channel: 'invs' })],
      join: (app, conn) => app.channel('invs').join(conn),
    })
    const t = db.asSystem().inv
    await t.create({ data: { number: 2 } })   // id 1
    await t.create({ data: { number: 7 } })   // id 2
    // Control: patch at the same address reaches number 2.
    expect((await http(port, 'PATCH', '/invs/2', { token: 'u5', body: { note: 'n' } })).json.number).toBe(2)

    const watcher = await ws(port, 'u6'), caller = await ws(port, 'u5')
    const answer = over === 'http'
      ? (await move(port, '/invs/2', 'publish')).json
      : (await caller.call('invs', 'publish', null, { id: '2' })).result
    const published = () => watcher.events.filter((e: any) => JSON.stringify(e).includes('"live"'))
    await poll(() => published().length > 0)
    const rows = await t.findMany({ orderBy: { number: 'asc' } })
    return {
      answered: answer?.number, announced: published().map((e: any) => e.data?.number),
      rows: Object.fromEntries(rows.map((r: any) => [r.number, r.status])),
    }
  }
  const right = { answered: 2, announced: [2], rows: { 2: 'live', 7: 'draft' } }
  expect({ http: await run('http'), ws: await run('ws') }).toEqual({ http: right, ws: right })
}, 20000)

test('form c: an owner may move their row by slug; a stranger may not', async () => {
  const { db, port } = await mkApp({
    schema: `
      enum DocState { draft live }
      model Doc {
        code    String   @id
        slug    String   @unique
        ownerId Int
        status  DocState @default(draft)
        @@gate(1.4.4.5)
        @@allow(read, true)
        @@allow(create, true)
        @@allow(update, ownerId == auth().id)
        @@transitions(status, publish: draft -> live)
      }`,
    services: [
      J.createService({ name: 'docs',   model: 'Doc', idField: 'slug' }),
      J.createService({ name: 'byCode', model: 'Doc', idField: 'code' }),
    ],
  })
  const t = db.asSystem().doc
  await t.create({ data: { code: 'c1', slug: 's1', ownerId: 5 } })
  await t.create({ data: { code: 'c2', slug: 's2', ownerId: 5 } })
  await t.create({ data: { code: 'c3', slug: 's3', ownerId: 6 } })

  // Controls: this caller may make this move, addressed by the primary key; and not on another's row.
  expect((await move(port, '/byCode/c2', 'publish')).status).toBe(200)
  expect((await move(port, '/docs/s3', 'publish')).status).toBe(403)
  expect((await t.findFirst({ where: { slug: 's3' } })).status).toBe('draft')

  const r = await move(port, '/docs/s1', 'publish')
  expect({ status: r.status, row: (await t.findFirst({ where: { slug: 's1' } })).status, text: r.status === 200 ? '' : r.text })
    .toEqual({ status: 200, row: 'live', text: '' })
}, 15000)
