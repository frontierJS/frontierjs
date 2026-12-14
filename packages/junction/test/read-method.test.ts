// test/read-method.test.ts — a custom method declared `read: true` (FJS-D505).
//
// A custom method was a write to junction, so a search whose answer echoes its
// query had that answer kept for 24 hours under an Idempotency-Key (FJS-1412)
// and published on the bus unless every method remembered `$.dispatch = false`
// (FJS-1403). These pin both halves for a declared read, and that an
// undeclared custom method is still the write it always was.

import { describe, test, expect } from 'bun:test'
import { createTestApp } from '../src/testing/index.ts'
import { callService, buildService } from '../src/core/service.ts'
import { enterRequest } from '../src/core/context.ts'
import { bridge } from '../src/transport/bridge.ts'
import { withLitestoneDb, withTenantDb } from '../src/core/litestone.ts'
import { createClient } from '../../litestone/src/index.js'
import { $ } from '../src/core/context.ts'

function searchService() {
  const calls = { search: 0, reboot: 0, aggregate: 0 }
  const svc = buildService({
    name: 'usages',
    methods: [{ method: 'search', read: true }, 'reboot', 'aggregate'],
    search:    async (ctx) => { calls.search++;    return { q: (ctx.data as { q: string }).q, n: calls.search } },
    reboot:    async ()    => { calls.reboot++;    return { id: '1', n: calls.reboot } },
    aggregate: async ()    => { calls.aggregate++; return { count: calls.aggregate } },
  })
  return { svc, calls }
}

async function call(
  app:    Awaited<ReturnType<typeof createTestApp>>,
  svc:    ReturnType<typeof buildService>,
  method: string,
  key?:   string,
) {
  const ctx = bridge.internal(svc.name, method as 'create', { q: 'canary-7f3a' }, {
    user: { id: 'u1' } as never,
  }, app)
  ctx.method = method
  await enterRequest(
    { correlationId: 'c1', idempotencyKey: key, origin: 'internal' },
    () => callService(svc, ctx, app._appHooks, app.events, app.telemetry)
  )
  return (ctx.result as { data: { n?: number } }).data
}

describe('an Idempotency-Key keeps no answer from a read', () => {

  test('a declared read runs every time the key is repeated', async () => {
    const app = await createTestApp()
    const { svc, calls } = searchService()
    const a = await call(app, svc, 'search', 'k1')
    const b = await call(app, svc, 'search', 'k1')
    expect(calls.search).toBe(2)
    expect(b.n).toBe(2)
    expect(a.n).toBe(1)
  })

  test('an undeclared custom method is still a write, and replays', async () => {
    const app = await createTestApp()
    const { svc, calls } = searchService()
    await call(app, svc, 'reboot', 'k1')
    const b = await call(app, svc, 'reboot', 'k1')
    expect(calls.reboot).toBe(1)
    expect(b.n).toBe(1)
  })

  test('aggregate is a read by its name', async () => {
    const app = await createTestApp()
    const { svc, calls } = searchService()
    await call(app, svc, 'aggregate', 'k1')
    await call(app, svc, 'aggregate', 'k1')
    expect(calls.aggregate).toBe(2)
  })
})

describe('a declared read announces nothing', () => {

  test('the bus hears the write and not the read', async () => {
    const app = await createTestApp()
    const { svc } = searchService()
    const heard: string[] = []
    app.events.on('usages:search', () => { heard.push('search') })
    app.events.on('usages:reboot', () => { heard.push('reboot') })

    await call(app, svc, 'search')
    await call(app, svc, 'reboot')
    await new Promise(r => setTimeout(r, 10))

    expect(heard).toEqual(['reboot'])
  })
})

describe('the declaration', () => {

  test('describe() names the declared reads', () => {
    const { svc } = searchService()
    expect(svc.describe().readMethods).toEqual(['search'])
  })

  test('read: is refused unless it is true or false', () => {
    expect(() => buildService({
      name: 'usages',
      methods: [{ method: 'search', read: 'yes' as never }],
      search: async () => ({}),
    })).toThrow(/declares read "yes", which is not true or false/)
  })

  test('read: on a CRUD verb is refused, since its name already says', () => {
    expect(() => buildService({
      name: 'usages',
      methods: [{ method: 'create', read: true }],
    })).toThrow(/create is a CRUD verb/)
  })
})

// ─── a declared read that writes (FJS-1477, FJS-D581) ─────────────────────────
//
// `read: true` switches off the idempotency cache and the announcement, so a
// method that spends a row under it would double-spend on a signed-in retry and
// tell nobody. The client it is handed refuses the write by name instead.

describe('a declared read is handed a client that refuses writes', () => {

  const SCHEMA = `model Pass { id Int @id @default(autoincrement())  label String }`

  async function run(methods: unknown[], body: (db: any) => Promise<unknown>, method = 'search') {
    const db  = await createClient({ db: ':memory:', schema: SCHEMA }) as any
    const svc = buildService({
      name: 'passes',
      methods,
      search: async (ctx: any) => body($.db),
      reboot: async (ctx: any) => body($.db),
    } as never)
    const app = await createTestApp()
    const ctx = bridge.internal('passes', method as 'create', {}, {
      user: { id: 'u1' } as never,
    }, app)
    ctx.method = method
    const hooks = { around: { all: [withLitestoneDb(db)] } }
    const out = await enterRequest(
      { correlationId: 'c1', origin: 'internal' },
      () => callService(svc, ctx, hooks as never, app.events, app.telemetry).then(() => null, (e: Error) => e),
    )
    return { db, out }
  }

  test('create inside a read throws a 500 naming the method and the model', async () => {
    const { db, out } = await run([{ method: 'search', read: true }], d => d.pass.create({ data: { label: 'x' } }))
    expect(out).toBeInstanceOf(Error)
    expect((out as Error).message).toMatch(/passes\.search.*read: true.*pass\.create/s)
    expect((out as { status?: number }).status).toBe(500)
    expect(await db.asSystem().pass.count()).toBe(0)
  })

  test('every write verb is refused, and a read through the same client is not', async () => {
    const verbs = ['createMany', 'update', 'updateMany', 'upsert', 'remove', 'removeMany', 'delete', 'deleteMany']
    for (const verb of verbs) {
      const { out } = await run([{ method: 'search', read: true }], d => d.pass[verb]({ data: {}, where: { id: 1 } }))
      expect(String((out as Error)?.message), verb).toMatch(/read/)
    }
    const { out } = await run([{ method: 'search', read: true }], d => d.pass.findMany({}))
    expect(out).toBeNull()
  })

  test('an undeclared custom method still writes', async () => {
    const { db, out } = await run(['reboot'], d => d.pass.create({ data: { label: 'x' } }), 'reboot')
    expect(out).toBeNull()
    expect(await db.asSystem().pass.count()).toBe(1)
  })
})

// ─── the guard covers the claimed client (FJS-3832) ───────────────────────────
//
// A principal resolver's claims re-scope the call's client with `$setAuth`.
// That re-scope ran after the guard and started again from the root client, so
// every request a resolver answered for wrote through a read unguarded.

// `withTenantDb` is the same seam under `strategy database`, and is run here too.
for (const hook of ['withLitestoneDb', 'withTenantDb'] as const)
describe(`${hook}: a declared read refuses writes once a resolver has answered claims`, () => {

  const SCHEMA = `model Pass { id Int @id @default(autoincrement())  label String }`

  async function run(user: { id: string } | null, body: (db: any) => Promise<unknown>) {
    const db  = await createClient({ db: ':memory:', schema: SCHEMA }) as any
    const svc = buildService({
      name: 'passes',
      methods: [{ method: 'search', read: true }],
      search: async () => body($.db),
    } as never)
    const app = await createTestApp()
    const ctx = bridge.internal('passes', 'search' as 'create', {}, { user: user as never }, app)
    ctx.method = 'search'
    const resolver = async () => ({ cartToken: 'tok-1' })
    if (hook === 'withTenantDb') ctx.locals.tenantId = 't1'
    const around = hook === 'withTenantDb'
      ? withTenantDb({ get: async () => db }, resolver as never)
      : withLitestoneDb(db, resolver as never)
    const hooks = { around: { all: [around] } }
    const out = await enterRequest(
      { correlationId: 'c1', origin: 'internal' },
      () => callService(svc, ctx, hooks as never, app.events, app.telemetry).then(() => null, (e: Error) => e),
    )
    return { db, out }
  }

  test('for a session', async () => {
    const { db, out } = await run({ id: 'u1' }, d => d.pass.create({ data: { label: 'x' } }))
    expect(String((out as Error)?.message)).toMatch(/passes\.search.*read: true.*pass\.create/s)
    expect(await db.asSystem().pass.count()).toBe(0)
  })

  test('for a guest', async () => {
    const { db, out } = await run(null, d => d.pass.create({ data: { label: 'x' } }))
    expect(String((out as Error)?.message)).toMatch(/passes\.search.*read: true.*pass\.create/s)
    expect(await db.asSystem().pass.count()).toBe(0)
  })

  test('a read through the claimed client still answers, and $setAuth walks past by choice (FJS-D1054)', async () => {
    const { out } = await run({ id: 'u1' }, d => d.pass.findMany({}))
    expect(out).toBeNull()
    const walked = await run({ id: 'u1' }, d => d.$setAuth({ cartToken: 'tok-1' }).pass.create({ data: { label: 'x' } }))
    expect(walked.out).toBeNull()
    expect(await walked.db.asSystem().pass.count()).toBe(1)
  })
})
