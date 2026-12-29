// A custom method addressed to row N that writes N and answers another row
// announces nothing about N. Real app, real HTTP, a second tab on a real socket.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)
const $ = J.$

const SCHEMA = `
  model Note {
    id      Int    @id @default(autoincrement())
    ownerId Int?
    n       Int    @default(0)
    @@gate(1.4.4.4)
    @@allow(all, ownerId == auth().id)
  }`

const target = (ctx: any) => ctx.id ?? ctx.data.id   // the same method, addressed by path or by body
const methods = {
  // writes its row, answers a new one
  async duplicate(ctx: any) {
    await $.db.note.update({ where: { id: target(ctx) }, data: { n: 99 } })
    return $.db.note.create({ data: { ownerId: 5 } })
  },
  // writes its row, answers a list of others
  async list(ctx: any) {
    await $.db.note.update({ where: { id: target(ctx) }, data: { n: 5 } })
    return $.db.note.findMany({ where: { id: { in: [1, 3] } } })
  },
  // removes its row, answers the one it was merged into
  async merge(ctx: any) {
    await $.db.note.remove({ where: { id: target(ctx) } })
    return $.db.note.update({ where: { id: 1 }, data: { n: 7 } })
  },
  // removes its row, answers no row at all
  async purge(ctx: any) {
    await $.db.note.remove({ where: { id: target(ctx) } })
    return { ok: true }
  },
  // controls: the row the call was addressed to IS in the announcement
  async bump(ctx: any)  { return $.db.note.update({ where: { id: ctx.id }, data: { n: 1 } }) },
  async touch(ctx: any) { await $.db.note.update({ where: { id: ctx.id }, data: { n: 2 } }); return { ok: true } },
}

async function setup(transactional: boolean) {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'notes', model: 'Note', channel: 'notes', transactional, ...methods })],
    join: (app, conn) => app.channel('notes').join(conn),
  })
  for (let i = 0; i < 8; i++) await db.asSystem().note.create({ data: { ownerId: 5 } })
  await sleep(50)
  const tab = await ws(port, 'u5')   // the owner's other tab
  /** Runs the method over HTTP; answers the frames that name row `id`. */
  const frames = async (method: string, id: number, by: 'path' | 'body', want: number) => {
    tab.events.length = 0
    const r = await http(port, 'POST', by === 'path' ? `/notes/${id}` : '/notes', {
      token: 'u5', body: by === 'path' ? {} : { id }, headers: { 'x-service-method': method },
    })
    expect(r.status).toBe(200)
    const about = () => tab.events.filter(e => e.data?.id === id).map(e => e.event)
    for (let i = 0; i < 100 && about().length < want; i++) await sleep(20)
    await sleep(60)                  // room for a frame that should not be there
    return about()
  }
  return { frames }
}

for (const tx of [false, true]) {
  const label = tx ? ' (transactional)' : ''

  test(`form a: a method that updates row N and answers another row tells the socket about N${label}`, async () => {
    const { frames } = await setup(tx)
    // Controls: the frame arrives, once, when N is the row announced, and the
    // same method announces N when the id comes in the body.
    expect(await frames('bump', 2, 'path', 1)).toEqual(['notes bump'])
    expect(await frames('touch', 2, 'path', 1)).toEqual(['notes touch'])
    expect(await frames('duplicate', 2, 'body', 1)).toEqual(['notes updated'])
    expect(await frames('list', 2, 'body', 1)).toEqual(['notes updated'])

    expect({
      duplicate: await frames('duplicate', 2, 'path', 1),
      list:      await frames('list', 2, 'path', 1),
    }).toEqual({ duplicate: ['notes updated'], list: ['notes updated'] })
  }, 20000)

  test(`form b: a method that removes row N and answers another row, or none, tells the socket N is gone${label}`, async () => {
    const { frames } = await setup(tx)
    expect(await frames('merge', 5, 'body', 1)).toEqual(['notes removed'])
    expect(await frames('purge', 6, 'body', 1)).toEqual(['notes removed'])

    expect({
      merge: await frames('merge', 7, 'path', 1),
      purge: await frames('purge', 8, 'path', 1),
    }).toEqual({ merge: ['notes removed'], purge: ['notes removed'] })
  }, 20000)
}
