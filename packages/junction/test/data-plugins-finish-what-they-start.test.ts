// The export, backfill, audit and commitments plugins finish the work they
// start: an extract is read to its end, a backfill owes nothing when it says
// done, an audit row names the row the call touched, a commitment's move and
// its hooks happen together.
import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient, createTenantRegistry } from '../../litestone/src/index.js'
import { parse }       from '../../litestone/src/core/parser.js'
import { createApp }   from '../index.ts'
import { exporter }    from '../src/plugins/export/index.ts'
import { backfill }    from '../src/plugins/backfill/index.ts'
import { commitments, fireDue } from '../src/plugins/commitments/index.ts'
import {
  EXPORT_SCHEMA, exportApp, auditApp, schema, ORDER, recorder, mkBackfill, ship, seed, nulls, sleep, queued,
  COMMIT_SCHEMA, client, fakeQueue, boot,
} from './data-plugins-kit.ts'

describe('export: the tenant client stays open while the extract reads it', () => {
  const ROWS = 3000

  const run = async (maxOpen: number) => {
    const dir = mkdtempSync(join(tmpdir(), 'junction-data-plugins-'))
    const reg = await createTenantRegistry({ parsed: parse(EXPORT_SCHEMA), dir: join(dir, 'tenants'), registry: join(dir, 'registry.db'), maxOpen, encryptionKey: () => 'a'.repeat(64) } as never) as any
    for (const id of ['acme', 'globex']) {
      const db = await reg.create(id)
      await db.asSystem().order.createMany({ data: Array.from({ length: ROWS }, (_, i) => ({ ref: `${id}-${i}-${'x'.repeat(200)}` })) })
    }
    reg.tenantFor = ({ host }: any) => String(host ?? '').split('.')[0] || null
    const app = createApp({ tenants: reg, logLevel: 'silent' })
    app.setAuth({ verifySession: async () => ({ id: 'u1', userType: 'user' }) as any })
    app.configure(exporter())
    await app._startForTest()
    const get = (host: string) => app.http.fetch(new Request(`http://${host}/exports/Order`, { headers: { authorization: 'Bearer t', host } }))
    const a = await get('acme.test')
    const reader = a.body!.getReader()
    let text = new TextDecoder().decode((await reader.read()).value)
    const b = await (await get('globex.test')).text()
    let error = ''
    try {
      const dec = new TextDecoder()
      for (;;) { const r = await reader.read(); if (r.done) break; text += dec.decode(r.value) }
    } catch (e) { error = (e as Error).message }
    return { status: a.status, other: b.split('\n').length - 1, got: text.split('\n').length - 1, error }
  }

  test('an extract survives another tenant being opened mid-stream', async () => {
    const r = await run(1)
    expect({ got: r.got, error: r.error }).toEqual({ got: ROWS, error: '' })
  })
  test('a pool with room for both', async () => {
    const r = await run(10)
    expect({ got: r.got, error: r.error }).toEqual({ got: ROWS, error: '' })
  })
})

describe('export: maxConcurrent holds for requests that arrive together', () => {
  const make = () => exportApp({ rows: 2000, maxConcurrent: 1 })

  test('of five requests at once, one streams', async () => {
    const t = await make()
    const res = await Promise.all([1, 2, 3, 4, 5].map(() => t.get('/exports/Order')))
    const s = res.map(r => r.status)
    for (const r of res) await r.text()
    expect(s.filter(x => x === 200).length).toBe(1)
  })
  test('a second request while one streams is 429', async () => {
    const t = await make()
    const a = await t.get('/exports/Order'), b = await t.get('/exports/Order')
    expect([a.status, b.status]).toEqual([200, 429])
    await a.text()
  })
  test('an extract that ended gives its place back', async () => {
    const t = await make()
    for (let i = 0; i < 3; i++) {
      const r = await t.get('/exports/Order')
      expect(r.status).toBe(200)
      await r.text()
    }
  })
})

describe('export: a caller who leaves ends the extract', () => {
  const run = async (cancel: boolean) => {
    const t = await exportApp({ rows: 2000 })
    const res = await t.get('/exports/Order')
    const reader = res.body!.getReader()
    await reader.read()
    if (cancel) await reader.cancel()
    else while (!(await reader.read()).done) {}
    await Bun.sleep(100)
    const real = globalThis.setTimeout
    let polls = 0
    globalThis.setTimeout = ((fn: any, ms: any, ...a: any[]) => { if (ms === 5) polls++; return real(fn, ms, ...a) }) as never
    await new Promise(r => real(r, 500))
    globalThis.setTimeout = real
    return polls
  }

  test('a drained download leaves no timer running', async () => { expect(await run(false)).toBe(0) })

  test('a cancelled download stops the pump', async () => {
    const polls = await run(true)
    expect(polls).toBe(0)
  })
  test('a cancelled download gives its place back', async () => {
    const t = await exportApp({ rows: 2000, maxConcurrent: 1 })
    await (await t.get('/exports/Order')).body!.cancel()
    await sleep(50)
    const next = await t.get('/exports/Order')
    expect(next.status).toBe(200)
    await next.text()
  })
})

describe('backfill: a row owed again behind the cursor', () => {
  const run = async (renull: boolean) => {
    const t = await mkBackfill([ship()])
    await seed(t.db, 12)
    await t.start()
    await t.rec.drain(1)
    if (renull) await t.db.asSystem().order.update({ where: { id: 1 }, data: { shippedAt: null } })
    await t.rec.drain()
    const [row] = await t.api.status()
    return { status: row.status, left: await nulls(t.db) }
  }

  test('a run is not done while a row is still owed', async () => {
    const r = await run(true)
    expect(r.status === 'done' && r.left > 0).toBe(false)
  })
  test('a run with nothing owed behind it is done', async () => { expect(await run(false)).toEqual({ status: 'done', left: 0 }) })
  test('a stated where that a filled row still matches ends after one walk', async () => {
    const t = await mkBackfill([ship({ where: { id: { gt: 0 } } })])
    await seed(t.db, 12)
    await t.start()
    await t.rec.drain(20)
    expect((await t.api.status())[0]).toMatchObject({ status: 'done', scanned: 12, filled: 12 })
  })
  test('rows the fill declines do not keep the run going', async () => {
    const t = await mkBackfill([ship({ fill: (r: any) => r.id % 2 ? undefined : r.id % 4 ? null : new Date('2000-01-01T00:00:00Z') })])
    await seed(t.db, 12)
    await t.start()
    await t.rec.drain()
    expect((await t.api.status())[0]).toMatchObject({ status: 'done', scanned: 12, filled: 3 })
  })
})

describe('backfill: a pause during a chunk', () => {
  const run = async (during: boolean, boom = false) => {
    let api: any, done = false
    const t = await mkBackfill([ship({ async fill() {
      if (during && !done) { done = true; await api.pause('ship'); if (boom) throw new Error('boom') }
      return new Date('2000-01-01T00:00:00Z')
    } })])
    api = t.api
    await seed(t.db, 12)
    await t.start()
    await t.rec.drain(1)
    if (!during) await api.pause('ship')
    const [row] = await api.status()
    return { status: row.status, queued: t.rec.sent.length, left: await nulls(t.db), t }
  }

  test('a pause during a chunk stays paused', async () => {
    const r = await run(true)
    await r.t.rec.drain()
    expect(r.status).toBe('paused')
  })
  test('a pause during a failing chunk stays paused', async () => {
    const r = await run(true, true)
    expect(r.status).toBe('paused')
  })
  test('a pause between chunks', async () => {
    const r = await run(false)
    await r.t.rec.drain()
    expect((await r.t.api.status())[0].status).toBe('paused')
  })
})

describe('backfill: a one-shot boot', () => {
  const boot = async (how: '_startOnce' | 'start') => {
    const db  = await createClient({ databases: ':memory:', schema: schema(ORDER) }) as any
    const rec = recorder()
    const app = createApp({ db, logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1' } })
    app.configure({ name: 'caravan', register(a: any) { a.own('jobs', rec.jobs) } } as never)
    app.configure(backfill([ship()]))
    await (app as any)[how]()
    const out = { queued: rec.all.length, rows: await db.asSystem().backfillRun.count() }
    await app.stop()
    return out
  }

  test('a one-shot boot writes no run row and queues no chunk', async () => {
    const r = await boot('_startOnce')
    expect(r).toEqual({ queued: 0, rows: 0 })
  })
  test('a serving boot queues the chunk', async () => { expect(await boot('start')).toEqual({ queued: 1, rows: 1 }) })
})

describe('backfill: autoStart false', () => {
  const run = async (intervalMs: number) => {
    const t = await mkBackfill([ship()], { autoStart: false, intervalMs })
    await seed(t.db, 3)
    await t.start()
    await sleep(200)
    await t.plugin.shutdown!(t.app)
    return t.rec.all.length
  }

  test('autoStart false queues nothing after a sweep interval', async () => { expect(await run(50)).toBe(0) })
  test('nor before the first interval', async () => { expect(await run(100_000)).toBe(0) })
})

describe('backfill: a chunk the queue is retrying', () => {
  const run = async (intervalMs: number) => {
    const f = await queued()
    let calls = 0
    const app = f.mk([ship({ fill: () => { calls++; throw new Error('boom') } })], { intervalMs })
    await app.start()
    await sleep(1000)
    const out = { calls, generation: (await f.run()).generation, jobs: f.jobs().map(j => j.status) }
    await app.stop()
    return out
  }

  test('a sweep leaves a chunk the queue is still retrying alone', async () => {
    const r = await run(150)
    expect(r.jobs.length).toBe(1)
  })
  test('the queue alone keeps one job for it', async () => {
    const r = await run(100_000)
    expect(r.jobs.length).toBe(1)
  })
})

describe('audit: a row is found by its own key', () => {
  const run = async (key: string, extra: Record<string, unknown>, id = key) => {
    const t = await auditApp(`model Thing { ${key === 'code' ? 'code String @id' : 'id String @id  slug String @unique'}  state String  @@gate(0) }`,
      { name: 'things', model: 'Thing', methods: ['create', 'patch', 'remove'], ...extra })
    const data = key === 'code' ? { code: 'abc', state: 'up' } : { id: 'abc', ...(key === 'slug' ? { slug: 'the-slug' } : { slug: 's' }), state: 'up' }
    await t.app.service('things').create(data)
    await t.app.service('things').patch(key === 'slug' ? 'the-slug' : 'abc', { state: 'down' })
    return t.rows()
  }

  test('a model keyed by another column: a create is filed under the key and a patch is diffed', async () => {
    const [c, p] = await run('code', { idField: 'code' })
    expect(c.subjectId).toBe('abc')
    expect(p.diff).toEqual({ state: { before: 'up', after: 'down' } })
  })

  test('a service addressed by a slug: a patch diffs only what moved', async () => {
    const [c, p] = await run('slug', { idField: 'slug' })
    expect(p.diff).toEqual({ state: { before: 'up', after: 'down' } })
  })

  test('a model keyed by id', async () => {
    const [c, p] = await run('id', {})
    expect(c.subjectId).toBe('abc')
    expect(p.diff).toEqual({ state: { before: 'up', after: 'down' } })
  })
})

describe('audit: a custom method is filed under the row it was called on', () => {
  const make = async () => {
    const t = await auditApp(`model Server { id Int @id  name String  @@gate(0) }
  model Job { id Int @id  kind String  @@gate(0) }`,
      { name: 'servers', model: 'Server', methods: ['create', 'reboot', 'self', 'duplicate'],
        async self(ctx: any)      { return ctx.app.db.asSystem().server.update({ where: { id: 1 }, data: { name: 'web-1b' } }) },
        async duplicate(ctx: any) { return ctx.app.db.asSystem().server.create({ data: { id: 2, name: 'web-1 copy' } }) },
        async reboot(ctx: any)    { return ctx.app.db.asSystem().job.create({ data: { id: 9, kind: 'reboot' } }) },
      })
    await t.app.service('servers').create({ id: 1, name: 'web-1' })
    return t
  }

  test('a method answering another model\'s row is filed under the server', async () => {
    const t = await make()
    await t.db.asSystem().server.create({ data: { id: 9, name: 'db-9' } })
    await t.app.service('servers').call('reboot', 1)
    const r = (await t.rows())[1]
    expect(r.subjectId).toBe('1')
    expect(r.diff).toBeNull()
  })

  test('a method answering a copy does not diff two rows against each other', async () => {
    const t = await make()
    await t.app.service('servers').call('duplicate', 1)
    const r = (await t.rows())[1]
    expect(r.diff?.name?.before).not.toBe('web-1')
  })

  test('a method answering its own row', async () => {
    const t = await make()
    await t.app.service('servers').call('self', 1)
    const r = (await t.rows())[1]
    expect(r.subjectId).toBe('1')
    expect(r.diff).toEqual({ name: { before: 'web-1', after: 'web-1b' } })
  })
})

describe('commitments: an unreadable directory', () => {
  async function run(unreadable: boolean) {
    const root = mkdtempSync(join(tmpdir(), 'junction-data-plugins-'))
    writeFileSync(join(root, 'order.commitments.ts'),
      `export default { 'Order.abandon': { after: async (ctx: any) => { await ctx.db.note.create({ data: { text: 'mailed' } }) } } }\n`)
    if (unreadable) { mkdirSync(join(root, 'data')); chmodSync(join(root, 'data'), 0o000) }
    const { db } = await client(COMMIT_SCHEMA)
    await db.asSystem().order.create({ data: {} })
    const app = createApp({ db, root, config: { port: 0 } } as any) as any
    try {
      const r = await fireDue(app).then(x => x, (e: any) => ({ error: e.message as string }))
      const notes = (await db.asSystem().note.findMany({})).length
      return { failed: 'error' in r, notes }
    } finally {
      if (unreadable) chmodSync(join(root, 'data'), 0o755)
      await db.$close()
    }
  }
  test('an unreadable directory under root fails the load or keeps the hooks', async () => {
    const r = await run(true)
    expect(r.failed || r.notes === 1).toBe(true)
  })
  test('with every directory readable the hook runs', async () => {
    expect((await run(false)).notes).toBe(1)
  })
})

describe('commitments: tenant clients the pool evicted', () => {
  async function retained(withPlugin: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'junction-data-plugins-'))
    const path = join(dir, 'schema.lite')
    writeFileSync(path, `tenancy {\n strategy database\n dir "${dir}/tenants"\n registry "${dir}/registry.db"\n}\n${COMMIT_SCHEMA}`)
    const registry: any = await createTenantRegistry({ path, maxOpen: 1 })
    const ids = Array.from({ length: 12 }, (_, i) => 't' + i)
    for (const id of ids) await registry.create(id)
    const app = createApp({ tenants: registry, config: { port: 0 } } as any) as any
    if (withPlugin) { app.configure(fakeQueue().plugin); app.configure(commitments()) }
    await app._startForTest()
    const tapped: WeakRef<object>[] = []
    app.onTenantClient((c: object) => tapped.push(new WeakRef(c)))
    const refs: WeakRef<object>[] = []
    for (let round = 0; round < 3; round++)
      for (const id of ids) refs.push(new WeakRef(await app.runAs(null, { tenant: id }, () => app.withDb(async (db: any) => ({ db }))).then((b: any) => b.db)))
    for (let i = 0; i < 10; i++) { Bun.gc(true); await Bun.sleep(20) }
    const alive = new Set(refs.map(r => r.deref()).filter(Boolean)).size
    await app.stop?.().catch(() => {})
    return alive
  }
  test('evicted tenant clients are released with commitments() installed', async () => {
    expect(await retained(true)).toBeLessThan(10)
  })
  test('evicted tenant clients are released without it', async () => {
    expect(await retained(false)).toBeLessThan(10)
  })
})

describe('commitments: a day in the row\'s own zone', () => {
  const SCHEMA = `
  enum CloseStatus { open closed }
  model Period {
    id        Int         @id
    status    CloseStatus @default(open)
    timeZone  String      @zone
    endsOn    String      @date @zoned(timeZone)
    @@transitions(status, close: open -> closed @system)
    @@commitment(close, on: endsOn + 1d)
  }`
  async function delay(timeZone: string, now: string) {
    const { db } = await client(SCHEMA, now)
    const app = await boot(db)
    await db.asSystem().period.create({ data: { timeZone, endsOn: '2026-10-03' } })
    await Bun.sleep(20)
    await app.app.commitments.sweep()
    await db.$close()
    return app.jobs[0]?.delay
  }
  test('a row owed by its own zone is dispatched with no delay', async () => {
    // 00:05 on 4 October in Tokyo
    expect(await delay('Asia/Tokyo', '2026-10-03T15:05:00.000Z')).toBe(0)
  })
  test('a UTC row just after its midnight has no delay', async () => {
    expect(await delay('UTC', '2026-10-04T00:05:00.000Z')).toBe(0)
  })
  test('a row whose own day has not begun waits for a later sweep', async () => {
    expect(await delay('Asia/Tokyo', '2026-10-03T14:58:00.000Z')).toBeUndefined()
  })
})

describe('commitments: an around that swallows next()\'s failure', () => {
  async function run(swallow: boolean) {
    const { db } = await client(COMMIT_SCHEMA)
    await db.asSystem().order.create({ data: {} })
    const app = createApp({ db, config: { port: 0 } } as any) as any
    const hooks = { 'Order.abandon': {
      around: async (_ctx: any, next: () => Promise<void>) => {
        if (!swallow) return next()
        try { await next() } catch { /* the failure an app chose to hide */ }
      },
      before: async (ctx: any) => { await ctx.db.note.create({ data: { text: 'owed' } }); throw new Error('boom') },
    } }
    const results: any[] = []
    for (let i = 0; i < 2; i++) results.push(await fireDue(app, { hooks } as any).then(x => x, (e: any) => ({ error: e.message })))
    const out = { notes: (await db.asSystem().note.findMany({})).length, status: (await db.asSystem().order.findMany({}))[0].status, results }
    await db.$close()
    return out
  }
  test('an around that swallows next()\'s error does not count the fire as made', async () => {
    const r = await run(true)
    expect(r.status).toBe('pending')
    expect(r.notes).toBe(0)
    expect(r.results[0].fired).not.toBe(1)
  })
  test('an around that lets the error through rolls back', async () => {
    const r = await run(false)
    expect([r.status, r.notes]).toEqual(['pending', 0])
  })
})
