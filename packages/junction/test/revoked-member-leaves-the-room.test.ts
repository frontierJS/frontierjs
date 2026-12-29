// a person whose row was revoked stays in the bound room.
import { test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { J, LS, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'

const dirs: string[] = []
afterEach(async () => { await stopAll(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const until = async (ok: () => boolean, ms = 2000) => {
  for (const end = Date.now() + ms; Date.now() < end && !ok();) await sleep(10)
  return ok()
}
const usersIn = (app: any, name: string) => [...app.channel(name).connections].map((c: any) => String(c.user.id)).sort()
const heard   = (s: any, name: string) => s.events.filter((f: any) => f.event === name).length

/** u5 and u6 are in the room and read its row. u5 is revoked; u6 is not. */
async function provesEviction(app: any, port: number, room: string, revoke: () => Promise<void>) {
  const s5 = await ws(port, 'u5'), s6 = await ws(port, 'u6'), s7 = await ws(port, 'u7')
  // Control: the join is graded, so u7, who never held the claim, is not in.
  expect(await until(() => app.channel(room).length === 2)).toBe(true)
  await sleep(50)
  expect(usersIn(app, room)).toEqual(['5', '6'])
  expect((await http(port, 'GET', '/docs/1', { token: 'u5' })).status).toBe(200)
  expect((await http(port, 'GET', '/docs/1', { token: 'u7' })).status).toBe(404)

  await revoke()
  // Control: the ordinary path refuses u5 at once and still answers u6.
  expect((await http(port, 'GET', '/docs/1', { token: 'u5' })).status).toBe(404)
  expect((await http(port, 'GET', '/docs/1', { token: 'u6' })).status).toBe(200)

  await until(() => !usersIn(app, room).includes('5'))
  app.channel(room).send('fragment', { html: 'secret' })
  expect(await until(() => heard(s6, 'fragment') === 1)).toBe(true)
  await sleep(50)
  expect({ inRoom: usersIn(app, room), u5Heard: heard(s5, 'fragment'), u7Heard: heard(s7, 'fragment') })
    .toEqual({ inRoom: ['6'], u5Heard: 0, u7Heard: 0 })
}

test('form a: a claim from createApp({ principal }) revoked evicts the member', async () => {
  const { app, db, port } = await mkApp({
    schema: `
      claim memberRole
      model Member { id Int @id @default(autoincrement())  userId String  role String  @@gate(1.5.5.5) }
      model Doc    { id Int @id @default(autoincrement())  title String  @@allow(read, auth().memberRole == 'editor') }`,
    services: [J.createService({ name: 'docs', model: 'Doc' }), J.createService({ name: 'members', model: 'Member' })],
    app: { principal: async (ctx: any, user: any) => {
      const m = user && await ctx.app.db.asSystem().member.findFirst({ where: { userId: user.id } })
      return m ? { memberRole: m.role } : {}
    } },
    channels: { rooms: { 'doc:{id}': 'Doc' } },
    join: (a, conn) => { a.channel('doc:1').join(conn) },
  })
  await db.asSystem().doc.create({ data: { title: 'D' } })
  const m5 = await db.asSystem().member.create({ data: { userId: '5', role: 'editor' } })
  await db.asSystem().member.create({ data: { userId: '6', role: 'editor' } })
  await provesEviction(app, port, 'doc:1', async () => {
    expect((await http(port, 'DELETE', `/members/${m5.id}`, { token: 'admin' })).status).toBeLessThan(300)
  })
}, 20000)

test('form b: a claim the schema reads off a row (claim x from Model) revoked evicts the member', async () => {
  const { app, db, port } = await mkApp({
    schema: `
      claim deptId from Employee(userId).deptId
      model User     { id String @id  @@auth }
      model Employee { id Int @id @default(autoincrement())  userId String @unique  user User @relation(fields: [userId], references: [id])  deptId Int  @@gate(1.5.5.5) }
      model Doc      { id Int @id @default(autoincrement())  title String  deptId Int  @@allow(read, deptId == auth().deptId) }`,
    services: [J.createService({ name: 'docs', model: 'Doc' }), J.createService({ name: 'employees', model: 'Employee' })],
    channels: { rooms: { 'doc:{id}': 'Doc' } },
    join: (a, conn) => { a.channel('doc:1').join(conn) },
  })
  const sys = db.asSystem()
  for (const id of ['5', '6', '7']) await sys.user.create({ data: { id } })
  await sys.doc.create({ data: { title: 'D', deptId: 3 } })
  const e5 = await sys.employee.create({ data: { userId: '5', deptId: 3 } })
  await sys.employee.create({ data: { userId: '6', deptId: 3 } })
  await provesEviction(app, port, 'doc:1', async () => {
    expect((await http(port, 'DELETE', `/employees/${e5.id}`, { token: 'admin' })).status).toBeLessThan(300)
  })
}, 20000)

// The same write twice: by HTTP through a service, and by a background job
// through the registry, as test/channel-rooms.test.ts does. `reopen: false` is
// the control: the pool never evicts tenant a, and the member leaves.
async function tenantRun(reopen: boolean, how: 'http' | 'job') {
  const dir = mkdtempSync(join(tmpdir(), 'jhunt-room-')); dirs.push(dir)
  writeFileSync(join(dir, 'schema.lite'), `
tenancy { strategy database  dir "${dir}/tenants"  registry "${dir}/registry.db"  resolve header("x-tenant") }
database main { path "./app.db" }
model Page {
  id      Int    @id @default(autoincrement())
  ownerId String
  @@allow(read, ownerId == auth().id)
  @@allow(update, ownerId == auth().id)
  @@db(main)
}`)
  const registry: any = await LS.createTenantRegistry({ path: join(dir, 'schema.lite'), maxOpen: 2 })
  const tenants = ['a', 'b', 'c', 'd']
  for (const t of tenants) await registry.create(t)
  for (const t of tenants) await (await registry.get(t)).asSystem().page.create({ data: { ownerId: '5' } })
  const { app, port } = await mkApp({
    app: { tenants: registry },
    services: [J.createService({ name: 'pages', model: 'Page' })],
    channels: { rooms: { '{tenant}:page:{id}': 'Page' } },
    join: (a, conn) => { a.channel('a:page:1').join(conn) },
  })
  const s5 = await ws(port, 'u5')
  expect(await until(() => usersIn(app, 'a:page:1').includes('5'))).toBe(true)
  const before = await registry.get('a')
  const get = (t: string) => http(port, 'GET', '/pages/1', { token: 'u5', headers: { 'x-tenant': t } })
  // Ordinary traffic in other tenants.
  if (reopen) for (const t of ['b', 'c', 'd']) expect((await get(t)).status).toBe(200)

  if (how === 'job') await (await registry.get('a')).asSystem().page.update({ where: { id: 1 }, data: { ownerId: '6' } })
  else await http(port, 'PATCH', '/pages/1', { token: 'u5', headers: { 'x-tenant': 'a' }, body: { ownerId: '6' } })

  expect((await registry.get('a')) !== before).toBe(reopen)
  expect((await get('a')).status).toBe(404)
  await until(() => app.channel('a:page:1').length === 0)
  app.channel('a:page:1').send('fragment', { html: 'secret' })
  await sleep(100)
  const answer = { inRoom: usersIn(app, 'a:page:1'), heard: heard(s5, 'fragment') }
  await stopAll(); registry.close()
  return answer
}

test('form c: a tenant client evicted from the pool and reopened still evicts the member who lost the row', async () => {
  const gone = { inRoom: [], heard: 0 }
  expect(await tenantRun(false, 'http')).toEqual(gone)
  expect(await tenantRun(false, 'job')).toEqual(gone)
  expect({ http: await tenantRun(true, 'http'), job: await tenantRun(true, 'job') }).toEqual({ http: gone, job: gone })
}, 30000)
