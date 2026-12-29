// one socket in two of a frame's target channels.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const ROW_TENANCY = `
  claim workspaceId
  tenancy { strategy row  column workspaceId  claim workspaceId }
  model Doc {
    id          Int    @id @default(autoincrement())
    workspaceId String
    title       String
    @@gate(1.4.4.5)
  }`

const MEMBERS: Record<string, string[]> = { 5: ['A', 'B'], 6: ['A'], 7: ['B'] }

// What a socket holds in a channel, the shape docs/internals.md (FJS-D191) prescribes.
const claims = (name: string, conn: any) => {
  const w = name.startsWith('workspace:') ? name.slice('workspace:'.length) : null
  return w && MEMBERS[conn.user?.id]?.includes(w) ? { workspaceId: w } : null
}

/** seat: which channels each new socket joins, stated by the test before it connects. */
async function docsApp(targets: string[], seat: { channels: string[] }) {
  return mkApp({
    schema: ROW_TENANCY,
    // The workspace a request names, for a member of it.
    app: { principal: async (ctx: any, user: any) => {
      const w = (ctx.headers ?? ctx.caller?.headers)?.['x-workspace']
      return user && MEMBERS[user.id]?.includes(w) ? { workspaceId: w } : {}
    } },
    channels: { claims },
    services: [J.createService({ name: 'docs', model: 'Doc', channel: () => targets })],
    join: (app, conn) => { for (const c of seat.channels) app.channel(c).join(conn) },
  })
}
const create = async (port: number, workspace: string, title: string) => {
  const r = await http(port, 'POST', '/docs', {
    token: 'u5', headers: { 'x-workspace': workspace }, body: { title } })
  expect([r.status, r.json?.workspaceId ?? r.json?.data?.workspaceId ?? r.text]).toEqual([201, workspace])
}
const titles = (s: any) => s.events.filter((e: any) => e.event === 'docs created').map((e: any) => e.data.title)
/** Poll up to 2s for a frame, then a short settle so a second copy would be seen. */
async function settle(done: () => boolean) {
  for (const end = Date.now() + 2000; !done() && Date.now() < end;) await sleep(10)
  await sleep(150)
}

test('form a: a member of both workspaces hears a row of A, whichever channel is named first', async () => {
  const heard: Record<string, string[]> = {}
  for (const targets of [['workspace:A', 'workspace:B'], ['workspace:B', 'workspace:A']]) {
    const seat = { channels: ['workspace:A', 'workspace:B'] }
    const { port } = await docsApp([...targets], seat)
    const both = await ws(port, 'u5')
    seat.channels = ['workspace:A']; const onlyA = await ws(port, 'u6')
    seat.channels = ['workspace:B']; const onlyB = await ws(port, 'u7')
    await create(port, 'A', 'of A')
    await settle(() => titles(both).length > 0)
    expect(titles(onlyA)).toEqual(['of A'])   // control: the frame went out
    expect(titles(onlyB)).toEqual([])         // control: and is graded
    heard[targets.join()] = titles(both)
  }
  expect(heard).toEqual({ 'workspace:A,workspace:B': ['of A'], 'workspace:B,workspace:A': ['of A'] })
}, 15000)

test('form b: opening a second tab does not silence the first', async () => {
  const seat = { channels: ['flows', 'workspace:A'] }
  const { port } = await docsApp(['flows', 'workspace:A'], seat)
  const tab1 = await ws(port, 'u5')
  seat.channels = ['flows', 'workspace:B']; const other = await ws(port, 'u7')
  await create(port, 'A', 'one tab')
  await settle(() => titles(tab1).length > 0)
  expect(titles(tab1)).toEqual(['one tab'])            // control: tab1 alone hears it
  seat.channels = ['workspace:A']; const tab2 = await ws(port, 'u5')
  await create(port, 'A', 'two tabs')
  await settle(() => titles(tab1).length > 1)
  expect(titles(tab2)).toEqual(['two tabs'])           // control: the frame went out
  expect(titles(other)).toEqual([])                    // control: B's member hears nothing
  expect(titles(tab1)).toEqual(['one tab', 'two tabs'])
}, 15000)

test('form c: a socket in two target channels gets one frame per write, graded or not', async () => {
  const { db, port } = await mkApp({
    schema: `
      model Item { id Int @id @default(autoincrement())  name String  @@gate(0.4.4.4) }
      model Note { id Int @id @default(autoincrement())  name String  @@gate(1.4.4.4) }`,
    services: [
      J.createService({ name: 'items', model: 'Item', channel: () => ['all', 'list'] }),
      J.createService({ name: 'notes', model: 'Note', channel: () => ['all', 'list'] }),
    ],
    join: (app, conn) => { app.channel('all').join(conn); app.channel('list').join(conn) },
  })
  const s = await ws(port, 'u5')
  const got = (ev: string) => s.events.filter((e: any) => e.event === ev).map((e: any) => e.data.name)
  expect((await http(port, 'POST', '/notes', { token: 'u5', body: { name: 'call' } })).status).toBe(201)
  expect((await http(port, 'POST', '/items', { token: 'u5', body: { name: 'call' } })).status).toBe(201)
  await db.asSystem().note.create({ data: { name: 'tap' } })
  await db.asSystem().item.create({ data: { name: 'tap' } })
  await settle(() => got('notes created').includes('tap') && got('items created').includes('tap'))
  expect(got('notes created')).toEqual(['call', 'tap'])   // control: the graded twin
  expect(got('items created')).toEqual(['call', 'tap'])
}, 15000)
