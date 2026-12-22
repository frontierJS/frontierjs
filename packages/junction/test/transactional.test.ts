// test/transactional.test.ts
//
// FJS-089's write half. `around` is the only phase that wraps the after hooks,
// so a transaction opened there covers before → method → after: a later `after`
// hook throwing rolls the write back instead of leaving a committed row behind
// a rejected response.
//
// Against a REAL Litestone client, not a fake. The whole feature is a claim
// about $transaction's behavior, and a stub that records calls would pass every
// assertion here while proving nothing (house rule, and how the accessor bug
// shipped once).

import { describe, test, expect } from 'bun:test'
import { createClient }   from '../../litestone/src/index.js'
import { callService, resolveTransactional, buildService } from '../src/core/service.ts'
import { withLitestoneDb } from '../src/core/litestone.ts'
import { Conflict } from '../src/core/errors.ts'
import type { ServiceContext } from '../src/core/context.ts'
import { $, setCallDb, withCallEffects } from '../src/core/context.ts'

const SCHEMA = `model Post { id Int @id @default(autoincrement())  title String }`

const mkDb = () => createClient({ db: ':memory:', schema: SCHEMA }) as unknown as Promise<any>

function ctx(db: unknown, over: Record<string, unknown> = {}): ServiceContext {
  return setCallDb({
    service: 'posts', method: 'create', id: undefined, data: { title: 't' },
    query: {}, user: null, caller: {}, route: {},
    locals: {}, app: {}, result: null, type: 'before', ...over,
  } as unknown as ServiceContext, db)
}

const writes = (extra: Record<string, unknown> = {}) => ({
  name: 'posts',
  async create(c: ServiceContext) { return ($.db as any).post.create({ data: c.data }) },
  async find()  { return [] },
  ...extra,
})

describe('transactional: the write is atomic with the whole pipeline', () => {

  test('an after hook throwing rolls the method write back', async () => {
    const db  = await mkDb()
    const svc = buildService(writes({
      transactional: true,
      hooks: { after: { create: [function boom() { throw new Error('a later after hook fails') }] } },
    }) as never)

    await expect(callService(svc, ctx(db))).rejects.toThrow(/later after hook/)
    expect(await db.asSystem().post.count()).toBe(0)
  })

  test('and the happy path commits', async () => {
    const db  = await mkDb()
    const svc = buildService(writes({ transactional: true }) as never)
    await callService(svc, ctx(db))
    expect(await db.asSystem().post.count()).toBe(1)
  })

  test('without the declaration the row survives the same failure — which is the defect', async () => {
    // The control. Same service, same throwing hook, no `transactional:` — the
    // client is told the create failed and the row is there.
    const db  = await mkDb()
    const svc = buildService(writes({
      hooks: { after: { create: [function boom() { throw new Error('boom') }] } },
    }) as never)

    await expect(callService(svc, ctx(db))).rejects.toThrow(/boom/)
    expect(await db.asSystem().post.count()).toBe(1)
  })

  test('a nested service call rolls back with its caller', async () => {
    // Every client flavor shares one write connection and one depth counter, so
    // the inner write lands inside the outer transaction with no propagation.
    const db    = await mkDb()
    const inner = buildService(writes() as never)
    const outer = buildService({
      name: 'outer',
      transactional: true,
      async create(c: ServiceContext) {
        await callService(inner, ctx($.db, { data: { title: 'inner' } }))
        return ($.db as any).post.create({ data: { title: 'outer' } })
      },
      hooks: { after: { create: [function boom() { throw new Error('boom') }] } },
    } as never)

    await expect(callService(outer, ctx(db))).rejects.toThrow(/boom/)
    expect(await db.asSystem().post.count()).toBe(0)
  })
})

describe('what it is and is not applied to', () => {

  test('find is never wrapped, whatever is declared', async () => {
    // A read taking BEGIN IMMEDIATE would serialize every reader. Excluded by
    // name, the same rule the announcement uses.
    expect(resolveTransactional(true, ['find', 'get', 'create', 'patch'])).toEqual(['create', 'patch'])
    expect(resolveTransactional(['find', 'create'], ['find', 'create'])).toEqual(['create'])
  })

  test('false is a declared opt-out and undefined is off', () => {
    expect(resolveTransactional(false, ['create'])).toEqual([])
    expect(resolveTransactional(undefined, ['create'])).toEqual([])
  })

  test('a named list leaves the other methods alone', async () => {
    const db  = await mkDb()
    const svc = buildService(writes({
      transactional: ['patch'],
      async patch(c: ServiceContext) { return ($.db as any).post.create({ data: c.data }) },
      hooks: { after: { all: [function boom() { throw new Error('boom') }] } },
    }) as never)

    await expect(callService(svc, ctx(db))).rejects.toThrow(/boom/)
    expect(await db.asSystem().post.count()).toBe(1)          // create: not wrapped

    await expect(callService(svc, ctx(db, { method: 'patch', id: 1 }))).rejects.toThrow(/boom/)
    expect(await db.asSystem().post.count()).toBe(1)          // patch: wrapped, rolled back
  })

  test('describe() reports the resolved list', () => {
    const svc = buildService({ name: 'posts', model: 'Post', transactional: true } as never)
    expect(svc.describe().transactional).toContain('create')
    expect(svc.describe().transactional).not.toContain('find')
    expect(buildService({ name: 'p2', model: 'Post' } as never).describe().transactional).toEqual([])
  })
})

describe('it refuses rather than quietly doing nothing', () => {

  test('a service declaring it without a Litestone client throws, naming the service', async () => {
    const svc = buildService(writes({ transactional: true }) as never)
    await expect(callService(svc, ctx({ /* not a litestone client */ })))
      .rejects.toThrow(/Service 'posts' declares transactional: but its client \(\$\.db\) has no \$transaction/)
  })
})

describe('the scope survives into the transaction', () => {

  test('withLitestoneDb runs outside it, so the tx client is still caller-scoped', async () => {
    // withLitestoneDb is an APP-level around hook and app hooks merge first, so
    // $.db is already $setAuth'd when the transaction opens. If the
    // order were reversed the transaction would run unscoped and every row
    // policy would match nothing — silently.
    const db  = await createClient({
      db: ':memory:',
      schema: `model Post {
        id      Int    @id @default(autoincrement())
        title   String
        ownerId Int    @default(auth().id)
        @@allow(read, ownerId == auth().id)
        @@allow(create, auth() != null)
      }`,
    }) as any

    const svc = buildService(writes({ transactional: true }) as never)
    const appHooks = { around: { all: [withLitestoneDb(db)] } }

    const c = ctx(undefined, { user: { id: 7 } })
    await callService(svc, c, appHooks as never)

    const rows = await db.asSystem().post.findMany({})
    expect(rows.length).toBe(1)
    expect(rows[0].ownerId).toBe(7)      // @default(auth().id) stamped inside the tx
  })
})

describe('the derived hook installs once', () => {

  test('a built service opens one scope, not a nested second', async () => {
    // A second scope would still be CORRECT — it nests as a savepoint — so the
    // only way to see a doubled install is to count the opens.
    const db: any = await mkDb()
    let opens = 0
    const orig = db.$transaction.bind(db)
    db.$transaction = (fn: any, p: any) => { opens++; return orig(fn, p) }

    const built = buildService({ name: 'posts', model: 'Post', transactional: true } as never)

    await callService(built, ctx(db))
    expect(opens).toBe(1)
    expect(await db.asSystem().post.count()).toBe(1)
  })
})

describe('transactional: makes a bulk write all or nothing (FJS-2149)', () => {

  // A bulk write catches each row's failure to report it, so without this the
  // transaction around the call saw no throw and committed the rows that
  // succeeded — partial success under the one declaration that trades it away
  // (`FJS-D11`).
  const UNIQUE = `model Event { id Int @id @default(autoincrement())  key String @unique }`
  const events = (over: Record<string, unknown> = {}) =>
    buildService({ name: 'events', model: 'Event', allowBulk: true, ...over } as never)

  test('one failing row in a bulk create rolls back the rest and answers the failures', async () => {
    const db = await createClient({ db: ':memory:', schema: UNIQUE }) as any
    await db.event.create({ data: { key: 'dup' } })

    const err = await callService(events({ transactional: ['create'] }),
      ctx(db, { service: 'events', data: [{ key: 'a' }, { key: 'dup' }, { key: 'b' }] }))
      .then(() => null, (e: unknown) => e) as { status: number; data: { errors: { data: unknown }[] } } | null

    expect(err?.status).toBe(422)
    expect(err!.data.errors.map(e => e.data)).toEqual([{ key: 'dup' }])
    expect(await db.asSystem().event.count()).toBe(1)
  })

  test('a filtered bulk patch rolls back the same way', async () => {
    const db = await createClient({ db: ':memory:', schema: UNIQUE }) as any
    await db.event.create({ data: { key: 'a' } })
    await db.event.create({ data: { key: 'b' } })

    // Every row targeted takes the same key, so the second write breaks @unique.
    await expect(callService(events({ transactional: true }),
      ctx(db, { service: 'events', method: 'patch', data: { key: 'same' }, query: { key: { in: ['a', 'b'] } }, directives: {} })))
      .rejects.toMatchObject({ status: 422 })
    const keys = (await db.asSystem().event.findMany({ orderBy: { id: 'asc' } })).map((r: { key: string }) => r.key)
    expect(keys).toEqual(['a', 'b'])
  })

  test('without the declaration the same bulk create is partial success', async () => {
    const db = await createClient({ db: ':memory:', schema: UNIQUE }) as any
    await db.event.create({ data: { key: 'dup' } })

    await callService(events(), ctx(db, { service: 'events', data: [{ key: 'a' }, { key: 'dup' }, { key: 'b' }] }))
    expect(await db.asSystem().event.count()).toBe(3)
  })
})

describe('a method that calls out before it writes scopes the write itself (FJS-2620)', () => {

  // `transactional:` opens BEGIN IMMEDIATE before the method runs, so a vendor
  // call inside the method holds the write lock for its whole latency. The
  // guide's alternative is `$.db.$transaction` around the writes alone; this
  // pins that the lock is taken there and not before the call out.
  test('no lock before the call out, one around the writes, none after', async () => {
    const db = await mkDb()
    const seen: boolean[] = []
    const svc = buildService({
      name: 'posts',
      async create(c: ServiceContext) {
        const d = $.db as any
        seen.push(d.$inTransaction)                       // the vendor call happens here
        const row = await d.$transaction(async (tx: any) => {
          seen.push(tx.$inTransaction)
          return tx.post.create({ data: c.data })
        })
        seen.push(d.$inTransaction)
        return row
      },
      async find() { return [] },
    } as never)

    await callService(svc, ctx(db))
    expect(seen).toEqual([false, true, false])
    expect(await db.asSystem().post.count()).toBe(1)
  })

  test('declared transactional:, the call out is already inside the lock', async () => {
    const db = await mkDb()
    let before: boolean | undefined
    const svc = buildService(writes({
      transactional: true,
      async create(c: ServiceContext) {
        before = ($.db as any).$inTransaction
        return ($.db as any).post.create({ data: c.data })
      },
    }) as never)

    await callService(svc, ctx(db))
    expect(before).toBe(true)
  })
})

// FJS-4364 / FJS-D2296: an outside write the method prepared is finished or
// undone with the call's transaction, through the call's own client.
describe('ctx.hold: an effect outside the database settles with the transaction', () => {
  const holding = (seen: string[], extra: Record<string, unknown> = {}) => writes({
    transactional: true,
    async create(c: ServiceContext) {
      const row = await ($.db as any).post.create({ data: c.data })
      c.hold({ name: 'post ref', commit: () => seen.push('commit'), rollback: () => seen.push('rollback') })
      return row
    },
    ...extra,
  })

  test('commit runs once the call commits', async () => {
    const db = await mkDb()
    const seen: string[] = []
    await callService(buildService(holding(seen) as never), ctx(db))
    expect(seen).toEqual(['commit'])
    expect(await db.asSystem().post.count()).toBe(1)
  })

  test('rollback runs when a later hook refuses the write', async () => {
    const db = await mkDb()
    const seen: string[] = []
    const svc = buildService(holding(seen, {
      hooks: { after: { create: [function boom() { throw new Error('late refusal') }] } },
    }) as never)
    await expect(callService(svc, ctx(db))).rejects.toThrow(/late refusal/)
    expect(seen).toEqual(['rollback'])
    expect(await db.asSystem().post.count()).toBe(0)
  })

  test('a call whose client cannot hold is refused by name', () => {
    const c = withCallEffects(ctx({ post: {} }))
    expect(() => c.hold({ commit: () => {} })).toThrow(/ctx\.hold.*\$hold/)
  })
})

// `@@exclude` and relation counts are graded at the outermost COMMIT, after the
// pipeline inside the transaction has returned, so the refusal is raised past
// every hook the runner had left to run.
describe('a refusal raised by the transaction itself reaches the error hooks (FJS-4718)', () => {
  const BOOKED = `
    scope room(roomId)
    model Booking {
      id Int @id @default(autoincrement())
      roomId Int
      startsAt DateTime
      endsAt DateTime
      @@exclude(room, range: [startsAt, endsAt])
    }`
  const day   = (n: number) => `2030-01-0${n}T00:00:00.000Z`
  const taken = { roomId: 1, startsAt: day(1), endsAt: day(3) }

  const bookings = async (error: (c: any) => void, over: Record<string, unknown> = {}) => {
    const db = await createClient({ db: ':memory:', schema: BOOKED }) as any
    await db.booking.create({ data: taken })
    const svc = buildService({
      name: 'bookings', model: 'Booking', transactional: ['create'], hooks: { error: { create: [error] } }, ...over,
    } as never)
    const call = ctx(db, { service: 'bookings', data: { roomId: 1, startsAt: day(2), endsAt: day(4) } })
    return { db, svc, call }
  }

  test('the hook runs once, and its rewrite is what the caller is told', async () => {
    const seen: string[] = []
    const { db, svc, call } = await bookings(c => {
      seen.push(c.error.message)
      c.error = new Conflict('Those dates are taken.')
    })

    await expect(callService(svc, call)).rejects.toThrow('Those dates are taken.')
    expect(seen).toEqual([expect.stringMatching(/Booking 2 overlaps Booking 1/)])
    expect(await db.asSystem().booking.count()).toBe(1)
  })

  test('it reads the request\'s own client and no result: the row it answered is gone', async () => {
    let inside: unknown, result: unknown = 'unread'
    const { svc, call } = await bookings(c => { inside = ($.db as any).$inTransaction; result = c.result })
    await expect(callService(svc, call)).rejects.toThrow(/overlaps/)
    expect(inside).toBe(false)
    expect(result).toBeNull()
  })

  test('a hook that recovers answers for the call, and the rolled-back write runs no effect', async () => {
    const effects: string[] = []
    const { db, svc, call } = await bookings(() => {}, {
      hooks: {
        after: { create: [(c: ServiceContext) => c.afterCommit(() => { effects.push('mailed') })] },
        error: { create: [(c: any) => { c.error = null; c.result = { waitlisted: true } }] },
      },
    })
    await callService(svc, call)
    expect(call.result as unknown).toEqual({ waitlisted: true })
    expect(effects).toEqual([])
    expect(await db.asSystem().booking.count()).toBe(1)
  })

  test('a bulk write rolled back for its failed rows reaches them too', async () => {
    const seen: number[] = []
    const { db, svc, call } = await bookings(c => { seen.push(c.error.status) }, { allowBulk: true })
    call.data = [{ roomId: 2, startsAt: day(1), endsAt: day(2) }, { roomId: 3, startsAt: 'never', endsAt: day(2) }] as never
    await expect(callService(svc, call)).rejects.toMatchObject({ status: 422 })
    expect(seen).toEqual([422])
    expect(await db.asSystem().booking.count()).toBe(1)
  })

  test('a nested call that was refused and recovered announces no row when its caller commits', async () => {
    const { db, svc } = await bookings(() => {}, {
      allowBulk: true,
      hooks: { error: { create: [(c: any) => { c.error = null; c.result = { waitlisted: true } }] } },
    })
    const heard: string[] = []
    const events = { emit: (name: string) => { heard.push(name) } }
    const outer = buildService({
      name: 'trips',
      transactional: true,
      async create() {
        await callService(svc, ctx($.db, { service: 'bookings', data: [
          { roomId: 2, startsAt: day(1), endsAt: day(2) }, { roomId: 3, startsAt: 'never', endsAt: day(2) },
        ] }), undefined, events as never)
        return { id: 9 }
      },
      async find() { return [] },
    } as never)

    await callService(outer, ctx(db, { service: 'trips' }), undefined, events as never)
    expect(heard).toEqual(['trips:created'])
    expect(await db.asSystem().booking.count()).toBe(1)
  })

  test('a throw the pipeline already handed to the error hooks is not handed over twice', async () => {
    const seen: string[] = []
    const { svc, call } = await bookings(() => {}, {
      hooks: {
        after: { create: [function boom() { throw new Error('late') }] },
        error: { create: [(c: any) => { seen.push(c.error.message) }] },
      },
    })
    await expect(callService(svc, call)).rejects.toThrow(/late/)
    expect(seen).toEqual(['late'])
  })
})
