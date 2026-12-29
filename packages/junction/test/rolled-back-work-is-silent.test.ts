// Work that was rolled back must not be announced, and its afterCommit effects must not run.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Bill { id Int @id @default(autoincrement())  item  String  @@gate(0) }
  model Post { id Int @id @default(autoincrement())  title String  @@gate(0) }`

/** posts: plain, live, mails after commit. bills: transactional, its after hook files a post, then may refuse. */
async function setup() {
  const mails: string[] = []
  const posts = J.createService({
    name: 'posts', model: 'Post', channel: 'all',
    hooks: { after: { create: [(ctx: any) => { ctx.afterCommit(() => { mails.push(ctx.data.title) }) }] } },
  })
  const bills = J.createService({
    name: 'bills', model: 'Bill', channel: 'all', transactional: true,
    hooks: { after: { create: [async (ctx: any) => {
      await app.service('posts').create({ title: `receipt for ${ctx.data.item}` })
      if (ctx.data.item === 'bad') throw new Error('refused after the write')
    }] } },
  })
  const imports = J.createService({
    name: 'imports', model: null, channel: false, transactional: ['run'],
    methods: [{ method: 'run', gate: 0 }, { method: 'span', gate: 0 }],
      // form a: one transaction, a bad item is skipped, the rest is kept
      async run(ctx: any) {
        const skipped: string[] = []
        for (const item of ctx.data.items)
          try { await app.service('bills').create({ item }) } catch { skipped.push(item) }
        return { skipped }
      },
      // form b: a transaction the app opens itself, spanning a service call
      async span(ctx: any) {
        return J.$.db.$transaction(async () => {
          await app.service(ctx.data.service).create(ctx.data.row)
          if (ctx.data.fail) throw new Error('rolled back')
          return { ok: true }
        })
      },
  })
  const { app, db, port } = await mkApp({
    schema: SCHEMA, services: [posts, bills, imports],
    join: (a: any, conn: any) => a.channel('all').join(conn),
  })
  const watcher = await ws(port)
  const heard = () => watcher.events.map((e: any) => `${e.event}: ${e.data?.title ?? e.data?.item}`)
  /** A later ordinary write is the marker: once its frame is here, everything sent before it is too. */
  const flush = async () => {
    expect((await http(port, 'POST', '/posts', { body: { title: 'marker' } })).status).toBe(201)
    for (let i = 0; i < 200 && !heard().includes('posts created: marker'); i++) await sleep(10)
    expect(heard()).toContain('posts created: marker')
    await sleep(100)
  }
  const rows = async () => (await db.asSystem().post.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.title)
  return { app, port, mails, heard, flush, rows }
}
/** Distinct frames, marker left out. Distinct because a committed form b call is ALSO sent twice on the untouched tree
 *  (call + database tap); that is a separate matter and is not what fails here. */
const without = (xs: string[]) => [...new Set(xs)].filter(x => !x.includes('marker')).sort()

test('form a: a nested transactional call that rolled back takes the calls inside it along', async () => {
  const s = await setup()
  // Control: refused on its own, the same call is announced to nobody and mails nobody.
  expect((await http(s.port, 'POST', '/bills', { body: { item: 'bad' } })).status).toBe(500)
  // The import: 'bad' rolls back to its savepoint, 'fine' commits.
  const r = await http(s.port, 'POST', '/imports', { headers: { 'x-service-method': 'run' }, body: { items: ['bad', 'fine'] } })
  expect(r.json).toMatchObject({ skipped: ['bad'] })
  await s.flush()
  expect(await s.rows()).toEqual(['receipt for fine', 'marker'])
  expect({ mails: s.mails, frames: without(s.heard()) }).toEqual({
    mails:  ['receipt for fine', 'marker'],
    frames: ['bills created: fine', 'posts created: receipt for fine'],
  })
}, 15000)

test('form b: a service call inside $.db.$transaction that rolled back is not announced and mails nobody', async () => {
  for (const [service, row, live] of [
    ['posts', { title: 'one' },  ['posts created: one']],
    ['bills', { item: 'pen' },   ['bills created: pen', 'posts created: receipt for pen']],   // itself transactional
  ] as const) {
    const s = await setup()
    // Control: the same call, committed, is announced and mails.
    expect((await http(s.port, 'POST', '/imports', { headers: { 'x-service-method': 'span' }, body: { service, row } })).status).toBe(200)
    await s.flush()
    expect(s.mails.length).toBe(2)
    expect(without(s.heard())).toEqual([...live])

    const t = await setup()
    expect((await http(t.port, 'POST', '/imports', { headers: { 'x-service-method': 'span' }, body: { service, row, fail: true } })).status).toBe(500)
    await t.flush()
    expect(await t.rows()).toEqual(['marker'])       // the row is gone
    expect({ service, mails: t.mails, frames: without(t.heard()) }).toEqual({ service, mails: ['marker'], frames: [] })
  }
}, 20000)
