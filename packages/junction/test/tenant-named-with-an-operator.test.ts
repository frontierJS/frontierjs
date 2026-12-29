import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

// Member is @@tenant(none): the row that decides the claim cannot be filtered by it.
const SCHEMA = `
  tenancy { strategy row  column workspaceId  claim workspaceId }
  model Member {
    id          Int    @id @default(autoincrement())
    workspaceId Int
    userId      String
    role        String
    @@tenant(none)
    @@gate(4.4.4.4)
  }
  model Doc {
    id          Int    @id @default(autoincrement())
    workspaceId Int
    title       String
    @@gate(4.4.4.4)
  }`

test('form a: a tenant named with an operator is not a verified claim', async () => {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    app: { principal: J.membershipClaim({
      // The documented road: `reservedQuery: ['workspace_id']` puts ?workspace_id= on ctx.reserved.
      tenantFrom: (c: any) => c.reserved?.workspace_id ?? null, namedBy: '?workspace_id=',
      model: 'member', subject: 'userId', tenant: 'workspaceId', standing: 'role', standingAs: 'memberRole',
    }) },
    services: [
      J.createService({ name: 'docs', model: 'Doc', reservedQuery: ['workspace_id'] }),
      J.createService({
        name: 'team', model: 'Member', reservedQuery: ['workspace_id'],
        methods: [{ method: 'roster', gate: 4 }, { method: 'resetRoles', gate: 4 }],
        async roster() {
          return J.$.db.member.findMany({ where: { workspaceId: J.$.user.workspaceId }, orderBy: { id: 'asc' } })
        },
        async resetRoles() {
          if (J.$.user.memberRole !== 'admin') throw new J.Forbidden('admins only')
          return J.$.db.member.updateMany({ where: { workspaceId: J.$.user.workspaceId }, data: { role: 'viewer' } })
        },
      }),
    ],
  })
  const sys = db.asSystem()
  // Caller 5 is admin of workspace 1 only. Caller 6 is admin of workspace 2.
  await sys.member.create({ data: { workspaceId: 1, userId: '5', role: 'admin' } })
  await sys.member.create({ data: { workspaceId: 2, userId: '6', role: 'admin' } })
  await sys.doc.create({ data: { workspaceId: 1, title: 'one' } })

  const sock = await ws(port, 'u5')
  const post = (method: string, q: string) =>
    http(port, 'POST', `/team?${q}`, { token: 'u5', body: {}, headers: { 'x-service-method': method } })
  const users = (rows: any) => Array.isArray(rows) ? rows.map((r: any) => r.userId) : []
  const role6 = async () => (await sys.member.findFirst({ where: { userId: '6' } })).role

  // Control: the caller's own workspace works, by string and (over the socket) by number.
  expect(users((await post('roster', 'workspace_id=1')).json)).toEqual(['5'])
  expect(users((await sock.call('team', 'roster', {}, { query: { workspace_id: 1 } })).result)).toEqual(['5'])
  expect((await http(port, 'GET', '/docs?workspace_id=1', { token: 'u5' })).json.data.length).toBe(1)
  // Control: naming workspace 2 plainly shows and changes nothing of it.
  expect(users((await post('roster', 'workspace_id=2')).json)).toEqual([])
  expect((await post('resetRoles', 'workspace_id=2')).status).toBe(403)
  expect((await http(port, 'GET', '/docs?workspace_id=2', { token: 'u5' })).status).toBe(403)

  // The bug: the same caller, naming the tenant with an operator.
  const h     = await post('roster', 'workspace_id[not]=9')
  const w     = await sock.call('team', 'roster', {}, { query: { workspace_id: { not: 9 } } })
  const find  = await http(port, 'GET', '/docs?workspace_id[not]=9', { token: 'u5' })
  await post('resetRoles', 'workspace_id[not]=9')
  const after = await role6()
  expect({ http: users(h.json), ws: users(w.result), docs: find.status < 500, role6: after })
    .toEqual({ http: [], ws: [], docs: true, role6: 'admin' })
  // A list is two tenants, not one.
  expect(users((await sock.call('team', 'roster', {}, { query: { workspace_id: [1, 2] } })).result)).toEqual([])
})
