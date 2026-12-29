import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

// Wait (max 2s) for the first frame, then until 500ms pass with no new one.
const settle = async (events: any[]) => {
  const end = Date.now() + 2000
  while (!events.length && Date.now() < end) await sleep(20)
  for (let n = -1; n !== events.length;) { n = events.length; await sleep(500) }
  return events.map(e => [e.event, e.data])
}

const ticket = (policy: string) => `
  model Ticket {
    id      Int    @id @default(autoincrement())
    number  Int    @unique
    ownerId Int
    title   String
    ${policy}
  }`
async function tickets(policy: string) {
  const { db, port } = await mkApp({
    schema: ticket(policy),
    services: [J.createService({ name: 'tickets', model: 'Ticket', idField: 'number', channel: 't' })],
    join: (app, conn) => app.channel('t').join(conn),
  })
  // Row id 1 is ticket number 2. Row id 2 is somebody else's ticket, number 77.
  await db.asSystem().ticket.create({ data: { number: 2,  ownerId: 5, title: 'mine' } })
  await db.asSystem().ticket.create({ data: { number: 77, ownerId: 6, title: 'other' } })
  return { port, s5: await ws(port, 'u5'), s6: await ws(port, 'u6') }
}
const WRITTEN = { id: 1, number: 2, ownerId: 5, title: 'new' }

test('form a: a partial answer is re-read by idField, so subscribers get the row that was written', async () => {
  // Control: the same write answering the whole row is announced once, correctly.
  const c = await tickets('')
  expect((await http(c.port, 'PATCH', '/tickets/2', { token: 'u5', body: { title: 'new' } })).json).toEqual(WRITTEN)
  expect(await settle(c.s6.events)).toEqual([['tickets patched', WRITTEN]])

  const seen: Record<string, any> = {}
  const o = await tickets('')
  const h = await http(o.port, 'PATCH', '/tickets/2?$select=number,title', { token: 'u5', body: { title: 'new' } })
  expect(h.json).toEqual({ number: 2, title: 'new' })
  seen.http = await settle(o.s6.events)

  const w = await tickets('')
  const r = await w.s5.call('tickets', 'patch', { title: 'new' }, { id: 2, query: { $select: 'number,title' } })
  expect(r.result).toEqual({ number: 2, title: 'new' })
  seen.ws = await settle(w.s6.events)

  expect(seen).toEqual({ http: [['tickets patched', WRITTEN]], ws: [['tickets patched', WRITTEN]] })
}, 30000)

test('form a (row policy): the owner still hears about a write answered with $select', async () => {
  const policy = '@@allow(all, ownerId == auth().id)'
  // Control: without $select the owner hears it and the other user does not.
  const c = await tickets(policy)
  await http(c.port, 'PATCH', '/tickets/2', { token: 'u5', body: { title: 'new' } })
  expect(await settle(c.s5.events)).toEqual([['tickets patched', WRITTEN]])
  expect(c.s6.events).toEqual([])

  const p = await tickets(policy)
  const h = await http(p.port, 'PATCH', '/tickets/2?$select=number,title', { token: 'u5', body: { title: 'new' } })
  expect(h.status).toBe(200)
  const own = await settle(p.s5.events)
  expect(p.s6.events).toEqual([])
  expect(own).toEqual([['tickets patched', WRITTEN]])
}, 30000)

test('form b: a service keyed by a non-id column announces each write once', async () => {
  const run = async (schema: string, idField: string | undefined, id: string, data: any) => {
    const { app, port } = await mkApp({
      schema,
      services: [J.createService({ name: 'docs', model: 'Doc', ...(idField ? { idField } : {}), channel: 'd' })],
      join: (a, conn) => a.channel('d').join(conn),
    })
    const bus: string[] = []
    for (const e of ['created', 'patched', 'updated', 'removed']) app.events.on(`docs:${e}`, () => { bus.push(e) })
    const s = await ws(port, 'u5')
    for (const [m, path, body] of [
      ['POST', '/docs', data], ['PATCH', `/docs/${id}`, { title: 'y' }],
      ['PUT', `/docs/${id}`, { ...data, title: 'z' }], ['DELETE', `/docs/${id}`, undefined],
    ] as const) expect((await http(port, m, path, { token: 'u5', body })).status).toBeLessThan(300)
    return { frames: (await settle(s.events)).map(e => e[0]), bus }
  }
  const once = {
    frames: ['docs created', 'docs patched', 'docs updated', 'docs removed'],
    bus:    ['created', 'patched', 'updated', 'removed'],
  }
  // Control: the same model keyed by `id`.
  expect(await run('model Doc { id String @id\n title String }', undefined, 'a', { id: 'a', title: 'x' })).toEqual(once)
  expect(await run('model Doc { code String @id\n title String }', 'code', 'a', { code: 'a', title: 'x' })).toEqual(once)
}, 30000)
