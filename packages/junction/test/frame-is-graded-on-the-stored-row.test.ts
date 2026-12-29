import { test, expect, afterEach } from 'bun:test'
import { join } from 'node:path'
import { J, TREE, mkApp, http, ws, sleep, stopAll, tokenOf } from './request-path-kit.ts'
const { protect } = await import(join(TREE, 'junction/src/core/hooks-builtin.ts'))
afterEach(stopAll)

const WRITER = tokenOf({ id: '8', isWriter: true })
const MARK   = `model Mark { id Int @id @default(autoincrement())
  n Int @default(0)
  @@gate(1.4.4.5) }`

/** One app over MARK + schema, every socket in every channel, and `say`: run a
 *  write, then wait for a marker frame written after it on every socket, so a
 *  frame that has not come by then was not sent. */
async function setup(schema: string, services: any[], tokens: Record<string, string>) {
  const all = [...services, { name: 'marks', model: 'Mark' }]
  const { db, port } = await mkApp({
    schema: schema + MARK,
    services: all.map(s => J.createService({ channel: s.name, ...s })),
    join: (app: any, conn: any) => all.forEach(s => app.channel(s.name).join(conn)),
  })
  const sys = db.asSystem()
  await sys.mark.create({ data: {} })
  const socks: Record<string, any> = {}
  for (const [k, t] of Object.entries(tokens)) socks[k] = await ws(port, t)
  let n = 0
  const settle = async () => {
    await sleep(30)
    const mine = ++n
    expect((await http(port, 'PATCH', '/marks/1', { token: 'u5', body: { n: mine } })).status).toBe(200)
    for (const s of Object.values(socks))
      for (let i = 0; i < 400 && !s.events.some((e: any) => e.event === 'marks patched' && e.data.n === mine); i++) await sleep(5)
    for (const s of Object.values(socks))
      expect(s.events.some((e: any) => e.event === 'marks patched' && e.data.n === mine)).toBe(true)
  }
  const heard = (who: string) => socks[who].events
    .filter((e: any) => !e.event.startsWith('marks ')).map((e: any) => ({ event: e.event, data: e.data }))
  /** Runs one write and answers what each socket was sent because of it. */
  const say = async (write: () => Promise<any>) => {
    await settle()
    for (const s of Object.values(socks)) s.events.length = 0
    const res = await write()
    await settle()
    return { res, heard }
  }
  const get = (who: string, path: string) => http(port, 'GET', path, { token: tokens[who] })
  return { sys, port, socks, say, get }
}

test('form a: a field protect() strips from the answer is not in the live update', async () => {
  const { sys, port, say, get } = await setup(`model Person { id Int @id @default(autoincrement())
    name String
    ssn  String?
    @@gate(1.4.4.5) }`,
    [{ name: 'people', model: 'Person', hooks: { after: { all: [protect('ssn')] } } }], { u5: 'u5', u6: 'u6' })
  await sys.person.create({ data: { name: 'Ana', ssn: '123-45-6789' } })

  const { res, heard } = await say(() => http(port, 'PATCH', '/people/1', { token: 'u5', body: { name: 'Bea' } }))
  // Control: the caller, and the subscriber over HTTP, are not shown it.
  expect(res.json).toEqual({ id: 1, name: 'Bea' })
  expect((await get('u6', '/people/1')).json).toEqual({ id: 1, name: 'Bea' })
  // The subscriber is told of the change without it too.
  expect(heard('u6')).toEqual([{ event: 'people patched', data: { id: 1, name: 'Bea' } }])
}, 20000)

test('form b: a row HTTP answers 404 for does not reach that reader because the writer cannot read a column', async () => {
  const { sys, port, say, get } = await setup(`model Post { id Int @id @default(autoincrement())
    body   String
    heldBy Int?   @allow(read, auth().isAdmin)
    @@gate(1.4.4.5)
    @@allow(read, heldBy == null || auth().isWriter || auth().isAdmin)
    @@allow(create, true)
    @@allow(update, true) }`,
    [{ name: 'posts', model: 'Post' }], { u6: 'u6', admin: 'admin' })
  await sys.post.create({ data: { body: 'draft', heldBy: 9 } })

  // Controls: the policy hides the held row from u6, over HTTP and over a
  // broadcast whose writer CAN read heldBy.
  expect((await get('u6', '/posts/1')).status).toBe(404)
  const byAdmin = await say(() => http(port, 'PATCH', '/posts/1', { token: 'admin', body: { body: 'by admin' } }))
  expect(byAdmin.res.status).toBe(200)
  expect(byAdmin.heard('u6')).toEqual([])
  expect(byAdmin.heard('admin').length).toBe(1)

  const byWriter = await say(() => http(port, 'PATCH', '/posts/1', { token: WRITER, body: { body: 'secret text' } }))
  expect(byWriter.res.json).toEqual({ id: 1, body: 'secret text' })
  expect(byWriter.heard('u6')).toEqual([])
}, 20000)

test('form c: a reader is sent the row they can read, whatever the writer may not', async () => {
  const { sys, port, say, get } = await setup(`model Emp { id Int @id @default(autoincrement())
    name       String
    reviewerId Int?   @allow(read, auth().isAdmin || reviewerId == auth().id)
    salary     Int?   @allow(read, auth().isAdmin || reviewerId == auth().id)
    @@gate(1.4.4.5)
    @@allow(read, auth().isAdmin || auth().isWriter || reviewerId == auth().id)
    @@allow(create, true)
    @@allow(update, true) }
  model Doc { id Int @id @default(autoincrement())
    body     String
    isHidden Boolean @default(false) @guarded
    @@gate(1.4.4.5)
    @@allow(all, true)
    @@deny(read, isHidden == true) }
  model Task { id Int @id @default(autoincrement())
    status  String
    ownerId Int?   @allow(read, auth().isAdmin || ownerId == auth().id || status == 'open')
    @@gate(1.4.4.5)
    @@allow(read, auth().isAdmin || auth().isWriter || ownerId == auth().id)
    @@allow(create, true)
    @@allow(update, true) }`,
    [{ name: 'emps', model: 'Emp' }, { name: 'docs', model: 'Doc' }, { name: 'tasks', model: 'Task' }],
    { u6: 'u6', u7: 'u7', admin: 'admin' })
  await sys.emp.create({ data: { name: 'Ana', reviewerId: 6, salary: 100 } })
  await sys.doc.create({ data: { body: 'hello' } })
  await sys.task.create({ data: { status: 'open', ownerId: 6 } })
  const seen: Record<string, unknown> = {}, want: Record<string, unknown> = {}

  // Control: an admin's write reaches the reviewer whole.
  const full = (over: object) => ({ id: 1, name: 'Ana', reviewerId: 6, salary: 100, ...over })
  const ctl = await say(() => http(port, 'PATCH', '/emps/1', { token: 'admin', body: { name: 'Bea' } }))
  expect(ctl.heard('u6')).toEqual([{ event: 'emps patched', data: full({ name: 'Bea' }) }])
  expect(ctl.heard('u7')).toEqual([])

  // The same write by somebody who may not read reviewerId or salary.
  const w1 = await say(() => http(port, 'PATCH', '/emps/1', { token: WRITER, body: { name: 'Cat' } }))
  expect(w1.res.json).toEqual({ id: 1, name: 'Cat' })
  expect((await get('u6', '/emps/1')).json).toEqual(full({ name: 'Cat' }))
  expect((await get('admin', '/emps/1')).json).toEqual(full({ name: 'Cat' }))
  const cat = [{ event: 'emps patched', data: full({ name: 'Cat' }) }]
  seen.reviewer = w1.heard('u6'); want.reviewer = cat
  seen.admin    = w1.heard('admin'); want.admin = cat
  expect(w1.heard('u7')).toEqual([])

  // The row leaves u6 for u7: one is told it is gone (FJS-1742), one is sent it.
  const w2 = await say(() => http(port, 'PATCH', '/emps/1', { token: WRITER, body: { reviewerId: 7 } }))
  expect((await get('u6', '/emps/1')).status).toBe(404)
  expect((await get('u7', '/emps/1')).status).toBe(200)
  seen.left = w2.heard('u6'); want.left = [{ event: 'emps removed', data: { id: 1 } }]
  seen.came = w2.heard('u7'); want.came = [{ event: 'emps patched', data: full({ name: 'Cat', reviewerId: 7 }) }]

  // A deny on a @guarded column that is NOT set: every reader may GET the row.
  const w3 = await say(() => http(port, 'PATCH', '/docs/1', { token: 'u5', body: { body: 'bye' } }))
  expect((await get('u6', '/docs/1')).json).toEqual({ id: 1, body: 'bye' })
  seen.doc = w3.heard('u6'); want.doc = [{ event: 'docs patched', data: { id: 1, body: 'bye' } }]

  // The write that takes ownerId from the WRITER's view, not from its owner.
  const w4 = await say(() => http(port, 'PATCH', '/tasks/1', { token: WRITER, body: { status: 'done' } }))
  const task = { id: 1, status: 'done', ownerId: 6 }
  expect((await get('u6', '/tasks/1')).json).toEqual(task)
  seen.owner = w4.heard('u6'); want.owner = [{ event: 'tasks patched', data: task }]

  expect(seen).toEqual(want)
}, 30000)
