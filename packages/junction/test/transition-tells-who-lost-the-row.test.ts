// A row's @@transitions move takes it out of a reader's policy. FJS-1742 / FJS-D1199:
// a reader who could read the row before an update and is refused it after is told
// `removed` with the id alone. A move is a row update, so its readers are owed the same.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

// `status` moves only by a declared move; `held` is an ordinary column. Either one
// takes the row from everybody but an admin, by the same read rule.
const SCHEMA = `
  enum JobStatus { open closed }
  model Job {
    id     Int       @id @default(autoincrement())
    title  String
    held   Boolean   @default(false)
    status JobStatus @default(open)
    @@gate(1.4.4.5)
    @@transitions(status, close: open -> closed)
    @@allow(all, (status == 'open' && held == false) || auth().isAdmin)
  }`

const until = async (ok: () => boolean, ms = 2000) => {
  for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await sleep(10)
}
const shape = (fs: any[]) => fs.map(f => [f.event, f.data])

async function setup() {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'jobs', model: 'Job', channel: 'jobs' })],
    join: (app, conn) => app.channel('jobs').join(conn),
  })
  const sys = db.asSystem()
  for (const title of ['one', 'two', 'three', 'never seen']) await sys.job.create({ data: { title } })
  await sys.job.update({ where: { id: 4 }, data: { held: true } })
  await sleep(100)
  const reader = await ws(port, 'u5'), admin = await ws(port, 'admin')

  // Control: an ordinary column taking row 1 away. The reader held it, is refused
  // it afterwards, and IS told `removed` with the id alone.
  expect((await http(port, 'GET', '/jobs/1', { token: 'u5' })).status).toBe(200)
  const p = await http(port, 'PATCH', '/jobs/1', { token: 'admin', body: { held: true } })
  expect(p.status).toBe(200)
  await until(() => reader.events.length > 0 && admin.events.length > 0)
  expect((await http(port, 'GET', '/jobs/1', { token: 'u5' })).status).toBe(404)
  expect(shape(reader.events)).toEqual([['jobs removed', { id: 1 }]])
  expect(admin.events.map(f => f.event)).toEqual(['jobs patched'])
  reader.events.length = admin.events.length = 0

  /** Row `id` was the reader's, `move` closed it: what must follow on the wire. */
  const graded = async (id: number, event: string, move: () => Promise<unknown>) => {
    expect((await http(port, 'GET', `/jobs/${id}`, { token: 'u5' })).status).toBe(200)
    await move()
    await until(() => reader.events.length > 0 && admin.events.length > 0)
    // The move happened, was announced, and the reader may no longer read the row...
    expect(admin.events.map(f => [f.event, f.data.id, f.data.status])).toEqual([[event, id, 'closed']])
    expect((await http(port, 'GET', `/jobs/${id}`, { token: 'u5' })).status).toBe(404)
    // ...so the reader is told it is gone, once, by its id alone.
    expect(shape(reader.events)).toEqual([['jobs removed', { id }]])
    reader.events.length = admin.events.length = 0
  }
  return { db, port, reader, admin, graded }
}

test('form a: a move made by name tells the reader it took the row from', async () => {
  const { db, port, reader, admin, graded } = await setup()
  await graded(2, 'jobs close', async () => {          // through the service, by an admin
    const r = await http(port, 'POST', '/jobs/2', { token: 'admin', headers: { 'x-service-method': 'close' }, body: {} })
    expect([r.status, r.json?.status]).toEqual([200, 'closed'])
  })
  await graded(3, 'jobs close', () => db.asSystem().job.transition(3, 'close'))  // a background job
  // Control: a row the reader could read neither before nor after says nothing to them.
  await http(port, 'POST', '/jobs/4', { token: 'admin', headers: { 'x-service-method': 'close' }, body: {} })
  await until(() => admin.events.length > 0); await sleep(150)
  expect(admin.events.map(f => f.event)).toEqual(['jobs close'])
  expect(reader.events).toEqual([])
}, 20000)

test('form b: an update that moves the state column tells the reader it took the row from', async () => {
  const { port, graded, admin } = await setup()
  await graded(2, 'jobs patched', async () => {        // HTTP
    const r = await http(port, 'PATCH', '/jobs/2', { token: 'admin', body: { status: 'closed' } })
    expect([r.status, r.json?.status]).toEqual([200, 'closed'])
  })
  await graded(3, 'jobs patched', async () => {        // WebSocket
    const r = await admin.call('jobs', 'patch', { status: 'closed' }, { id: 3 })
    expect(r.type).not.toBe('TIMEOUT')
  })
}, 20000)
