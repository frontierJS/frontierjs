import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Doc {
    id      Int @id @default(autoincrement())
    ownerId Int?
    type    String @default("a")
    title   String @default("t")
    @@gate(1.4.4.5)
    @@allow(all, ownerId == auth().id || auth().isAdmin)
  }
  model Item {
    id    Int @id @default(autoincrement())
    code  String
    title String
    note  String @default("n")
    @@gate(1.4.4.5)
  }`
const setup = async () => {
  const a = await mkApp({
    schema: SCHEMA,
    services: [
      J.createService({ name: 'docs',  model: 'Doc',  channel: 'live' }),
      J.createService({ name: 'items', model: 'Item', channel: 'live' }),
    ],
    join: (app, conn) => app.channel('live').join(conn),
  })
  await a.db.asSystem().doc.create({ data: { ownerId: 5 } })
  await a.db.asSystem().doc.create({ data: { ownerId: 6 } })
  await a.db.asSystem().item.create({ data: { code: 'A', title: 'one' } })
  await sleep(50)
  return a
}

/** Everything `socks` heard about the work done so far. A marker write by the
 *  system, after it, is the last frame each socket gets: wait for it (up to 2s),
 *  then a little longer for a straggler, and drop it. */
async function heard(db: any, socks: any[]) {
  await sleep(100)
  const n = await db.asSystem().item.create({ data: { code: 'MARK', title: 'mark' } })
  const isMark = (f: any) => f.data?.code === 'MARK' && f.data?.id === n.id
  for (const end = Date.now() + 2000; Date.now() < end && !socks.every(s => s.events.some(isMark));) await sleep(10)
  for (const s of socks) expect(s.events.some(isMark)).toBe(true)
  await sleep(100)
  return socks.map(s => s.events.splice(0).filter((f: any) => !isMark(f)))
}
const kinds = (fs: any[]) => fs.map(f => f.event)

test('form a: someone else\'s write with $select=id does not tell a reader the row was removed', async () => {
  const { db, port } = await setup()
  const s5 = await ws(port, 'u5'), s6 = await ws(port, 'u6'), sa = await ws(port, 'admin')

  // Control: without $select the owner hears one patched, the stranger nothing.
  expect((await http(port, 'PATCH', '/docs/1', { token: 'admin', body: { title: 'x' } })).status).toBe(200)
  let [e5, e6] = await heard(db, [s5, s6])
  expect(kinds(e5)).toEqual(['docs patched'])
  expect(kinds(e6)).toEqual([])
  // Control: a write that DOES take the row from its reader says removed.
  expect((await http(port, 'PATCH', '/docs/2', { token: 'admin', body: { ownerId: 7 } })).status).toBe(200)
  ;[e5, e6] = await heard(db, [s5, s6])
  expect(kinds(e6)).toEqual(['docs removed'])

  // Over HTTP.
  expect((await http(port, 'PATCH', '/docs/1?$select=id', { token: 'admin', body: { title: 'y' } })).json).toEqual({ id: 1 })
  const [viaHttp] = await heard(db, [s5])
  // Over the WebSocket.
  expect((await sa.call('docs', 'patch', { title: 'z' }, { id: 1, query: { $select: 'id' } })).result).toEqual({ id: 1 })
  const [viaWs] = await heard(db, [s5])
  // A background write through no service at all.
  await db.asSystem().doc.update({ where: { id: 1 }, data: { title: 'w' }, select: { id: true } })
  const [viaJob] = await heard(db, [s5])

  // u5 may still read the row...
  expect((await http(port, 'GET', '/docs/1', { token: 'u5' })).json.title).toBe('w')
  // ...so nothing may say it is gone, and the job's write is announced as an update.
  expect({ http: kinds(viaHttp), ws: kinds(viaWs), job: kinds(viaJob) })
    .toEqual({ http: ['docs patched'], ws: ['docs patched'], job: ['docs updated'] })
}, 20000)

test('form b: a caller\'s own $select that drops the policy column does not remove the row from their own live list', async () => {
  const { db, port } = await setup()
  const s5 = await ws(port, 'u5')
  // Control: the same call, naming the policy's column, sends one frame.
  expect((await http(port, 'PATCH', '/docs/1?$select=id,type,ownerId', { token: 'u5', body: { type: 'b' } })).status).toBe(200)
  expect(kinds((await heard(db, [s5]))[0])).toEqual(['docs patched'])

  expect((await http(port, 'PATCH', '/docs/1?$select=id,type', { token: 'u5', body: { type: 'c' } })).json).toEqual({ id: 1, type: 'c' })
  const [got] = await heard(db, [s5])
  expect((await http(port, 'GET', '/docs/1', { token: 'u5' })).status).toBe(200)
  expect(kinds(got)).toEqual(['docs patched'])
}, 20000)

test('form c: a $select without the id does not announce one PATCH twice', async () => {
  const { db, port } = await setup()
  const s5 = await ws(port, 'u5')
  // Control: the same PATCH without $select is one frame.
  expect((await http(port, 'PATCH', '/items/1', { token: 'u5', body: { title: 'two' } })).status).toBe(200)
  expect(kinds((await heard(db, [s5]))[0])).toEqual(['items patched'])

  expect((await http(port, 'PATCH', '/items/1?$select=code,title', { token: 'u5', body: { title: 'three' } })).json).toEqual({ code: 'A', title: 'three' })
  const [got] = await heard(db, [s5])
  expect(got.map((f: any) => [f.event, f.data])).toEqual([['items patched', { id: 1, code: 'A', title: 'three', note: 'n' }]])
}, 20000)
