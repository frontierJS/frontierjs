// what the announce() after-hook puts on the wire for a LIST and for a READ.
// The same service declared with `channel:` is the control in every form: it already does the right thing.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Emp {
    id      Int    @id @default(autoincrement())
    name    String
    ownerId Int?
    @@gate(4.4.4.4)
    @@allow(all, ownerId == auth().id || auth().isAdmin)
  }
  model Pay {
    id     Int    @id @default(autoincrement())
    name   String
    salary Int?   @allow(read, auth().isAdmin)
    @@gate(4.4.4.4)
  }`

type Via = 'hook' | 'channel'
const service = (via: Via, name: string, model: string) => J.createService({
  name, model, allowBulk: true,
  // README § hooks: after: { all: [announce(...)] }
  ...(via === 'hook' ? { hooks: { after: { all: [J.announce(() => 'all')] } } } : { channel: 'all' }),
  async importAll(ctx: any)   { return await ctx.app.db.asSystem().emp.findMany() },
  async dispatchAll(ctx: any) { ctx.dispatch = await ctx.app.db.asSystem().emp.findMany(); return { ok: true } },
})

async function setup(via: Via) {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [service(via, 'emps', 'Emp'), service(via, 'pays', 'Pay')],
    join: (app, conn) => app.channel('all').join(conn),
  })
  await db.asSystem().emp.create({ data: { name: 'secret', ownerId: 1 } })
  await db.asSystem().pay.create({ data: { name: 'boss', salary: 999 } })
  const socks = { u5: await ws(port, 'u5'), anon: await ws(port), admin: await ws(port, 'admin') }
  // Frames are sent before the call that caused them is answered. A round trip on
  // each socket afterwards therefore flushes them: no sleeping, no racing.
  const heard = async (who: keyof typeof socks) => {
    const r = await socks[who].call('nothing-here', 'find')
    expect(r.type).not.toBe('TIMEOUT')
    return socks[who].events.splice(0).map((e: any) => ({ event: e.event, data: e.data }))
  }
  await heard('u5'); await heard('anon'); await heard('admin')   // the seed's own frames
  return { port, heard }
}

for (const how of ['importAll', 'dispatchAll']) test(`form a: rows ${how === 'importAll' ? 'answered by a custom method' : 'stated in ctx.dispatch'} reach only who may read them`, async () => {
  for (const via of ['channel', 'hook'] as Via[]) {
    const { port, heard } = await setup(via)
    // Control: the ordinary path refuses both of them this row.
    expect((await http(port, 'GET', '/emps', { token: 'u5' })).json.data).toEqual([])
    expect((await http(port, 'GET', '/emps')).status).toBe(401)
    await heard('u5'); await heard('anon'); await heard('admin')

    const r = await http(port, 'POST', '/emps', { token: 'admin', body: {}, headers: { 'x-service-method': how } })
    expect(r.status).toBe(200)
    const seen = { via, admin: (await heard('admin')).length, u5: await heard('u5'), anon: await heard('anon') }
    expect(seen).toEqual({ via, admin: 1, u5: [], anon: [] })
    await stopAll()
  }
})

test('form b: a bulk write strips a protected column from the frame, as a single write does', async () => {
  for (const via of ['channel', 'hook'] as Via[]) {
    const { port, heard } = await setup(via)
    // Controls: u5 may not read salary, and a SINGLE create's frame leaves it out.
    expect((await http(port, 'GET', '/pays/1', { token: 'u5' })).json).toEqual({ id: 1, name: 'boss' })
    expect((await http(port, 'POST', '/pays', { token: 'admin', body: { name: 'one', salary: 111 } })).status).toBe(201)
    expect((await heard('u5')).filter(f => f.event === 'pays created')).toEqual([{ event: 'pays created', data: { id: 2, name: 'one' } }])

    const c = await http(port, 'POST', '/pays', { token: 'admin', body: [{ name: 'a', salary: 777 }, { name: 'b', salary: 778 }] })
    expect(c.status).toBe(201)
    const created = await heard('u5')
    const p = await http(port, 'PATCH', '/pays?name=a', { token: 'admin', body: { salary: 555 } })
    expect(p.status).toBe(200)
    const patched = await heard('u5')
    expect({ via, leaked: /777|778|555|salary/.test(JSON.stringify([created, patched])) }).toEqual({ via, leaked: false })
    // One frame per record, the shape a single write sends.
    expect(created.map(f => f.data)).toEqual([{ id: 3, name: 'a' }, { id: 4, name: 'b' }])
    expect(patched.map(f => f.data)).toEqual([{ id: 3, name: 'a' }])
    await stopAll()
  }
})

test('form c: a bulk write reaches the subscriber who owns the row', async () => {
  for (const via of ['channel', 'hook'] as Via[]) {
    const { port, heard } = await setup(via)
    // Control: a SINGLE create reaches its owner.
    expect((await http(port, 'POST', '/emps', { token: 'u5', body: { name: 'one', ownerId: 5 } })).status).toBe(201)
    expect((await heard('u5')).map(f => f.data)).toEqual([{ id: 2, name: 'one', ownerId: 5 }])

    const c = await http(port, 'POST', '/emps', { token: 'u5', body: [{ name: 'mine', ownerId: 5 }] })
    expect(c.status).toBe(201)
    expect({ via, created: await heard('u5') })
      .toEqual({ via, created: [{ event: 'emps created', data: { id: 3, name: 'mine', ownerId: 5 } }] })
    const d = await http(port, 'DELETE', '/emps?name=mine', { token: 'u5' })
    expect(d.status).toBe(200)
    expect({ via, removed: await heard('u5') })
      .toEqual({ via, removed: [{ event: 'emps removed', data: { id: 3 } }] })
    await stopAll()
  }
})

test('form d: a read announces nothing', async () => {
  for (const via of ['channel', 'hook'] as Via[]) {
    const { port, heard } = await setup(via)
    await heard('u5')
    const f = await http(port, 'GET', '/pays', { token: 'admin' })
    expect(f.json.data).toEqual([{ id: 1, name: 'boss', salary: 999 }])
    expect({ via, onFind: await heard('u5') }).toEqual({ via, onFind: [] })
    expect((await http(port, 'GET', '/pays/1', { token: 'admin' })).status).toBe(200)
    expect({ via, onGet: await heard('u5') }).toEqual({ via, onGet: [] })
    await stopAll()
  }
})
