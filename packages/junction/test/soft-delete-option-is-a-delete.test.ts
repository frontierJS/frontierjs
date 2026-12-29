import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const boot = async (schema: string, services: [string, string, string?][]) => {
  const { db, port } = await mkApp({ schema, services: services.map(([name, model, softDelete]) =>
    J.createService({ name, model, allowBulk: true, ...(softDelete ? { softDelete } : {}) })) })
  const sys = db.asSystem()
  for (const [, model] of services) for (const name of ['a', 'b', 'mine'])
    await sys[model.toLowerCase()].create({ data: { name } })
  return { sys, port }
}

test("form a: softDelete:'goneAt' removal is graded at the DELETE gate, as @@softDelete is", async () => {
  const cols = 'id Int @id @default(autoincrement())\n name String'
  const { sys, port } = await boot(`
    model Soft { ${cols}
      goneAt DateTime?
      @@gate(0.4.4.6) }
    model Native { ${cols}
      deletedAt DateTime?
      @@softDelete
      @@gate(0.4.4.6) }
    model Denied { ${cols}
      goneAt DateTime?
      @@gate(0.4.4.4)
      @@allow(all, true)
      @@deny(delete, true) }`,
    [['softs', 'Soft', 'goneAt'], ['natives', 'Native'], ['denieds', 'Denied', 'goneAt']])
  const s5 = await ws(port, 'u5')

  // Controls: the same gate with the schema's own soft delete refuses this
  // caller, and the row itself says they may patch and not remove.
  expect((await http(port, 'DELETE', '/natives/1', { token: 'u5' })).status).toBe(403)
  expect((await http(port, 'PATCH', '/softs/1', { token: 'u5', body: { name: 'a2' } })).status).toBe(200)
  for (const svc of ['softs', 'denieds']) {
    const can = (await http(port, 'GET', `/${svc}/1?$can=true`, { token: 'u5' })).json
    expect({ update: can._can.update, remove: can._can.remove }).toEqual({ update: true, remove: false })
  }

  const got: any = {}
  for (const svc of ['softs', 'denieds']) {
    await http(port, 'DELETE', `/${svc}/1`, { token: 'u5' })
    await s5.call(svc, 'remove', null, { id: 2 })
    await http(port, 'DELETE', `/${svc}?name=mine`, { token: 'u5' })
    const rows = await sys[svc.slice(0, -1)].findMany({ orderBy: { id: 'asc' } })
    got[svc] = { http: rows[0].goneAt, ws: rows[1].goneAt, bulk: rows[2].goneAt }
  }
  const kept = { http: null, ws: null, bulk: null }
  expect(got).toEqual({ softs: kept, denieds: kept })
})

test("form b: softDelete:'goneAt' removal asks @@allow(delete), not @@allow(update)", async () => {
  const cols = 'id Int @id @default(autoincrement())\n name String'
  const { sys, port } = await boot(`
    model Note { ${cols}
      goneAt DateTime?
      @@gate(0.4.4.4)
      @@allow(read, true)
      @@allow(update, true)
      @@allow(delete, auth().isAdmin) }
    model Plain { ${cols}
      @@gate(0.4.4.4)
      @@allow(read, true)
      @@allow(update, true)
      @@allow(delete, auth().isAdmin) }
    model Own { ${cols}
      goneAt DateTime?
      @@gate(0.4.4.4)
      @@allow(read, true)
      @@allow(update, name == 'mine')
      @@allow(delete, true) }`,
    [['notes', 'Note', 'goneAt'], ['plains', 'Plain'], ['owns', 'Own', 'goneAt']])
  const s5 = await ws(port, 'u5')

  // Controls: the same policies without the option refuse u5 and admit the
  // admin, and the admin may remove a note.
  expect((await http(port, 'DELETE', '/plains/1', { token: 'u5' })).status).toBe(403)
  expect((await http(port, 'DELETE', '/plains/1', { token: 'admin' })).status).toBe(200)
  expect((await http(port, 'GET', '/owns/1?$can=true', { token: 'u5' })).json._can.remove).toBe(true)

  const byHttp = await http(port, 'DELETE', '/notes/1', { token: 'u5' })
  const byWs   = await s5.call('notes', 'remove', null, { id: 2 })
  await http(port, 'DELETE', '/notes?name=mine', { token: 'u5' })
  // The delete policy admits everybody here, and the update policy does not.
  const own    = await http(port, 'DELETE', '/owns/1', { token: 'u5' })

  const notes = await sys.note.findMany({ orderBy: { id: 'asc' } })
  expect({
    refused: [byHttp.status, byWs.type, ...notes.map((n: any) => n.goneAt)], ownRemoved: own.status,
  }).toEqual({ refused: [403, 'service_error', null, null, null], ownRemoved: 200 })
  expect((await http(port, 'DELETE', '/notes/1', { token: 'admin' })).status).toBe(200)
  expect((await http(port, 'GET', '/notes/1', { token: 'u5' })).status).toBe(404)
})
