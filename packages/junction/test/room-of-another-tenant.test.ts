// createApp({ tenants }) with people per tenant: a socket signed in
// to tenant a joins a bound room of tenant b.
import { test, expect, afterEach } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { J, LS, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'

let dir = ''
afterEach(async () => { await stopAll(); if (dir) rmSync(dir, { recursive: true, force: true }) })

const until = async (f: () => any, ms = 2000) => {
  const end = Date.now() + ms
  while (Date.now() < end && !f()) await sleep(10)
  return !!f()
}
const HOST = { a: { host: 'a.example.com' }, b: { host: 'b.example.com' } }

test('form a: a socket signed in to tenant a is not admitted to a room of tenant b', async () => {
  dir = mkdtempSync(join(tmpdir(), 'p34-'))
  const path = join(dir, 'schema.lite')
  writeFileSync(path, `
tenancy { strategy database  dir "${dir}/tenants"  registry "${dir}/registry.db"  resolve subdomain }
database main { path "./app.db" }
model User  { id Int @id  name String  @@auth  @@allow(read, id == auth().id) @@db(main) }
model Token { id String @id  userId Int  @@allow(read, false) @@db(main) }
model Page  { id Int @id  ownerId Int  body String  @@allow(read, ownerId == auth().id) @@db(main) }
model Board { id Int @id  body String  @@allow(read, auth() != null) @@db(main) }
`)
  const tenants: any = await LS.createTenantRegistry({ path })
  for (const t of ['a', 'b']) await tenants.create(t)
  const sys = async (t: string) => (await tenants.get(t)).asSystem()

  // Tenant a: ann (1) and carl (2). Tenant b: bob (1). Three different people.
  const people: Array<[string, number, string]> = [['a', 1, 'ann'], ['a', 2, 'carl'], ['b', 1, 'bob']]
  for (const [t, id, name] of people) {
    await (await sys(t)).user.create({ data: { id, name } })
    await (await sys(t)).token.create({ data: { id: `tok-${name}`, userId: id } })
  }
  for (const t of ['a', 'b']) {
    await (await sys(t)).page.create({ data: { id: 1, ownerId: 1, body: `page of ${t}` } })
    await (await sys(t)).board.create({ data: { id: 1, body: `board of ${t}` } })
  }

  const { app, port } = await mkApp({
    app: {
      tenants,
      auth: {
        // The documented shape (auth/types.ts CredentialOrigin): a session lives in ONE tenant's file.
        verifySession: async (token: string, from: any) => {
          const t = tenants.tenantFor({ host: from?.host, headers: from?.headers })
          const row = t ? await (await sys(t)).token.findFirst({ where: { id: token } }) : null
          return row ? { id: String(row.userId), userType: 'user', authMethod: 'session', role: 'member', verifiedAt: 'x', activatedAt: 'x' } : null
        },
      },
    },
    channels: { rooms: { '{tenant}:page:{id}': 'Page', '{tenant}:board:{id}': 'Board' }, presence: true, presenceFlushMs: 0 },
    services: [J.createService({ name: 'pages', model: 'Page' }), J.createService({ name: 'boards', model: 'Board' })],
  })

  // ── controls: the declarations are right ────────────────────────────────
  expect((await http(port, 'GET', '/pages/1', { token: 'tok-bob', headers: HOST.b })).json.body).toBe('page of b')
  expect((await http(port, 'GET', '/pages/1', { token: 'tok-ann', headers: HOST.a })).json.body).toBe('page of a')
  for (const p of ['/pages/1', '/boards/1']) {
    const r = await http(port, 'GET', p, { token: 'tok-ann', headers: HOST.b })
    expect(r.status).toBeGreaterThanOrEqual(400)      // ann is nobody at tenant b
    expect(r.text).not.toContain('of b')
  }

  const ann  = await ws(port, 'tok-ann',  '/ws', HOST.a)
  const carl = await ws(port, 'tok-carl', '/ws', HOST.a)
  const bob  = await ws(port, 'tok-bob',  '/ws', HOST.b)
  expect((await ann.call('pages', 'get', null, { id: 1 })).result.body).toBe('page of a')   // her socket is tenant a's
  expect((await bob.call('pages', 'get', null, { id: 1 })).result.body).toBe('page of b')

  const syncOf = (s: any, ch: string) => s.frames.find((f: any) => f.event === 'presence:sync' && f.data?.channelId === ch)
  const heard  = (s: any, text: string) => s.events.some((f: any) => JSON.stringify(f).includes(text))

  // Each joins the rooms of the tenant they are in, and a non-reader is refused.
  for (const s of [ann, carl]) for (const ch of ['a:page:1', 'a:board:1']) s.send({ type: 'subscribe', channel: ch })
  for (const ch of ['b:page:1', 'b:board:1']) bob.send({ type: 'subscribe', channel: ch })
  expect(await until(() => syncOf(ann, 'a:page:1') && syncOf(ann, 'a:board:1') && syncOf(carl, 'a:board:1')
    && syncOf(bob, 'b:page:1') && syncOf(bob, 'b:board:1'))).toBe(true)
  expect(app.channel('a:page:1').length).toBe(1)      // ann, not carl

  // ── the bug: two sockets of tenant a ask for tenant b's rooms ───────────
  ann.send({ type: 'subscribe', channel: 'b:page:1' })     // graded as "user 1" of b, who is bob
  carl.send({ type: 'subscribe', channel: 'b:board:1' })   // "any signed-in person" of b, no shared id needed
  await until(() => app.channel('b:page:1').length > 1 && app.channel('b:board:1').length > 1, 1000)
  app.channel('b:page:1').send('note', { text: 'page secret of b' })
  app.channel('b:board:1').send('note', { text: 'board secret of b' })
  expect(await until(() => heard(bob, 'page secret of b') && heard(bob, 'board secret of b'))).toBe(true)
  await until(() => heard(ann, 'page secret of b') && heard(carl, 'board secret of b'), 300)

  expect({
    pageRoom: app.channel('b:page:1').length,       boardRoom: app.channel('b:board:1').length,
    annHears: heard(ann, 'page secret of b'),       carlHears: heard(carl, 'board secret of b'),
    annSeesRoster: !!syncOf(ann, 'b:page:1'),       carlSeesRoster: !!syncOf(carl, 'b:board:1'),
  }).toEqual({
    pageRoom: 1, boardRoom: 1, annHears: false, carlHears: false, annSeesRoster: false, carlSeesRoster: false,
  })
  for (const s of [ann, carl, bob]) s.close()
}, 20_000)
