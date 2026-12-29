// A where nested deep enough in an `aggregate` body filters on a column the caller may not read.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Person {
    id     Int     @id
    name   String
    ssn    String? @guarded
    salary Int?    @allow(read, auth().isAdmin)
    @@gate(1.4.4.5)
    @@allow(read, true)
  }`
// $and:[…] n levels around the filter. Each level costs the guard's walk two steps (object + array).
const nest = (n: number, where: any): any => n ? { $and: [nest(n - 1, where)] } : where

test('form a: a where 7 $and deep in an aggregate body is guarded like the same where 1 deep', async () => {
  const { db, port } = await mkApp({
    schema: SCHEMA, services: [J.createService({ name: 'people', model: 'Person' })],
  })
  const sys = db.asSystem()
  await sys.person.create({ data: { id: 1, name: 'ann', ssn: '999-11', salary: 91000 } })
  await sys.person.create({ data: { id: 2, name: 'bob', ssn: '111-22', salary: 50000 } })

  const socks: any = { u5: await ws(port, 'u5'), admin: await ws(port, 'admin') }
  // One call, both transports: [status, ids of the groups answered]
  const ask = async (token: string, n: number, where: any) => {
    const body = { by: ['id', 'name'], where: nest(n, where) }
    const h = await http(port, 'POST', '/people', { token, body, headers: { 'x-service-method': 'aggregate' } })
    const w = await socks[token].call('people', 'aggregate', body)
    const ids = (r: any) => (r?.data ?? []).map((x: any) => x.id).sort()
    return {
      http: [h.status, ids(h.json)],
      ws:   [w.type === 'service_result' ? 200 : w.error?.status, ids(w.result)],
    }
  }
  const SSN = { ssn: { startsWith: '999' } }, PAY = { salary: { gt: 90000 } }
  const both = (v: any) => ({ http: v, ws: v })

  // Controls: neither column comes back to u5, the shallow filter is refused / matches nothing,
  // a deep filter on a readable column works, and the one caller who may read salary gets the row.
  const seen = await http(port, 'GET', '/people/1', { token: 'u5' })
  expect(seen.json).toMatchObject({ id: 1, name: 'ann' })
  expect(seen.text).not.toContain('999-11')
  expect(seen.text).not.toContain('91000')
  for (const n of [0, 1, 6]) {
    expect(await ask('u5', n, SSN)).toEqual(both([403, []]))
    expect(await ask('u5', n, PAY)).toEqual(both([200, []]))
  }
  expect(await ask('u5', 7, { name: 'ann' })).toEqual(both([200, [1]]))
  expect(await ask('admin', 7, PAY)).toEqual(both([200, [1]]))

  // The bug: one level more and the filter runs, so the answer says whose value matches.
  const got = { ssn: await ask('u5', 7, SSN), salary: await ask('u5', 7, PAY) }
  expect(got).toEqual({ ssn: both([403, []]), salary: both([200, []]) })
}, 20000)
