import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Post {
    id     Int    @id @default(autoincrement())
    title  String
    body   String @default("hello world")
    status String @default("new")
    deletedAt DateTime?
    @@softDelete
    @@fts([body])
    @@label(body)
    @@gate(0.4.4.4)
  }
  model Tpl {
    id    Int    @id @default(autoincrement())
    name  String
    note  String @default("")
    @@hasTemplates
    @@gate(0.4.4.4)
  }`

const mk = async () => {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [
      J.createService({ name: 'posts', model: 'Post', allowBulk: true }),
      J.createService({ name: 'tpls',  model: 'Tpl',  allowBulk: true }),
      // the control: an author's own remove that ignores what the caller sent
      J.createService({ name: 'mine',  model: 'Post', remove: async () => ({ data: [], total: 0 }) }),
    ],
  })
  const sys = db.asSystem()
  for (let i = 0; i < 4; i++) await sys.post.create({ data: { title: 'T' } })
  const live = async () => (await sys.post.findMany({ where: { title: 'T' } })).length
  const done = async () => (await sys.post.findMany({ where: { status: 'done' }, withDeleted: true })).length
  return { db, sys, port, live, done, a: { token: 'u5' } }
}

// Every assertion is about ROWS: refusing by name (nothing written) and honoring
// the directive (only the rows it asked for) both pass. Writing the rest does not.

test('form a: a filtered bulk write must not touch rows $limit / $offset / $search excluded', async () => {
  // controls: a plain bulk write works, the same query on a read is one row, and
  // a hand-written remove that ignores $limit is refused by the framework's own rule
  {
    const { port, a, live, sys } = await mk()
    await sys.post.create({ data: { title: 'other' } })
    expect((await http(port, 'GET', '/posts?title=T&$limit=1', a)).json.data.length).toBe(1)
    expect((await http(port, 'GET', '/posts?title=T&$search=nothing', a)).json.data.length).toBe(0)
    const mine = await http(port, 'DELETE', '/mine?title=T&$limit=1', a)
    expect(mine.status).toBe(400)
    expect(mine.text).toContain("does not apply '$limit'")
    expect(await live()).toBe(4)
    expect((await http(port, 'DELETE', '/posts?title=T', a)).json.data.length).toBe(4)
    expect(await live()).toBe(0)
  }

  const wrong: string[] = []
  const check = (what: string, touched: number, allowed: number) => {
    if (touched > allowed) wrong.push(`${what}: wrote ${touched}, asked for at most ${allowed}`)
  }
  const cases: [string, any, number][] = [
    ['$limit=1',        { $limit: 1 }, 1],
    ['$offset=3',       { $offset: 3 }, 1],
    ['$search=nothing', { $search: 'nothing' }, 0],
  ]
  for (const [qs, dir, allowed] of cases) {
    { const { port, a, live } = await mk()
      await http(port, 'DELETE', `/posts?title=T&${qs}`, a)
      check(`HTTP remove ${qs}`, 4 - await live(), allowed) }
    { const { port, a, done } = await mk()
      await http(port, 'PATCH', `/posts?title=T&${qs}`, { ...a, body: { status: 'done' } })
      check(`HTTP patch ${qs}`, await done(), allowed) }
    { const { port, live } = await mk()
      const s = await ws(port, 'u5')
      const f = await s.call('posts', 'remove', null, { query: { title: 'T', ...dir } })
      expect(f.type).not.toBe('TIMEOUT')
      check(`WS remove ${qs}`, 4 - await live(), allowed); s.close() }
    { const { port, done } = await mk()
      const s = await ws(port, 'u5')
      const f = await s.call('posts', 'patch', { status: 'done' }, { query: { title: 'T', ...dir } })
      expect(f.type).not.toBe('TIMEOUT')
      check(`WS patch ${qs}`, await done(), allowed); s.close() }
  }
  { const { port, a, sys, live } = await mk()
    await sys.post.removeMany({ where: { title: 'T' } })
    expect(await live()).toBe(0)
    await http(port, 'PUT', '/posts?title=T&$limit=1', { ...a, headers: { 'x-service-method': 'restore' } })
    check('HTTP restore $limit=1', await live(), 1) }
  expect(wrong).toEqual([])
}, 40000)

test('form b: a bulk write asking for only templates / only deleted rows must not write the live ones', async () => {
  const wrong: string[] = []
  const seed = async () => {
    const x = await mk()
    await x.sys.tpl.create({ data: { name: 't', note: 'live' } })
    await x.sys.tpl.create({ data: { name: 't', note: 'template', isTemplate: true } })
    const left = async () => (await x.sys.tpl.findMany({ withTemplates: true })).map((r: any) => r.note)
    return { ...x, left }
  }
  // controls: the read answers the template alone, and a by-id write honors the flag
  { const { port, a } = await seed()
    const r = await http(port, 'GET', '/tpls?name=t&$onlyTemplates=true', a)
    expect(r.json.data.map((x: any) => x.note)).toEqual(['template'])
    expect((await http(port, 'PATCH', '/tpls/1?$onlyTemplates=true', { ...a, body: { note: 'x' } })).status).toBe(404)
    expect((await http(port, 'PATCH', '/tpls/2?$onlyTemplates=true', { ...a, body: { note: 'x' } })).status).toBe(200) }

  { const { port, a, left } = await seed()
    await http(port, 'DELETE', '/tpls?name=t&$onlyTemplates=true', a)
    if (!(await left()).includes('live')) wrong.push('HTTP remove $onlyTemplates deleted the live row') }
  { const { port, left } = await seed()
    const s = await ws(port, 'u5')
    await s.call('tpls', 'remove', null, { query: { name: 't', $onlyTemplates: true } })
    if (!(await left()).includes('live')) wrong.push('WS remove $onlyTemplates deleted the live row'); s.close() }
  { const { port, a, left } = await seed()
    await http(port, 'PATCH', '/tpls?name=t&$onlyTemplates=true', { ...a, body: { note: 'patched' } })
    if (!(await left()).includes('live')) wrong.push('HTTP patch $onlyTemplates patched the live row') }
  { const { port, a, sys } = await mk()
    await sys.post.remove({ where: { id: 1 } })
    const r = await http(port, 'GET', '/posts?title=T&$onlyDeleted=true', a)
    expect(r.json.data.map((x: any) => x.id)).toEqual([1])
    await http(port, 'PATCH', '/posts?title=T&$onlyDeleted=true', { ...a, body: { status: 'done' } })
    const hit = (await sys.post.findMany({ where: { status: 'done' } })).length
    if (hit) wrong.push(`HTTP patch $onlyDeleted patched ${hit} live rows`) }
  { const { port, a, sys, live } = await mk()
    await sys.post.remove({ where: { id: 1 } })
    await http(port, 'DELETE', '/posts?title=T&$onlyDeleted=true', a)
    if (await live() < 3) wrong.push(`HTTP remove $onlyDeleted removed ${3 - await live()} live rows`) }
  expect(wrong).toEqual([])
}, 40000)
