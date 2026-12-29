import { afterEach, describe, expect, jest, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, junction, litestone, mk, sleep, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('rows removed and restored by a cascade', () => {
const closers: Array<() => unknown> = []
afterEach(async () => { await cleanup(); for (const c of closers.splice(0)) await c() })

const JOB = 'window.open'

const CASCADE = `
model Site {
  id        Int       @id @default(autoincrement())
  name      String
  windows   Window[]
  deletedAt DateTime?
  @@softDelete(cascade)
}

model Window {
  id        Int       @id @default(autoincrement())
  siteId    Int
  site      Site      @relation(fields: [siteId], references: [id])
  rule      String    @cron
  timeZone  String    @zone
  deletedAt DateTime?
  @@softDelete
}
`
const RETAINED = `
model Window {
  id        Int       @id @default(autoincrement())
  rule      String    @cron
  timeZone  String    @zone
  createdAt DateTime  @default(now())
  @@retention(30d)
}
`

/** A real Junction app over a Litestone client, one schedule per Window row, on a clock the test owns. */
async function boot(schema: string, seed: (sys: any) => Promise<void>) {
  const L: any = await litestone(), J: any = await junction()
  const db: any = await L.createClient({ db: ':memory:', schema })
  closers.push(() => db.$close())
  const sys = db.asSystem()
  await seed(sys)
  const app: any = await J.createTestApp()
  app.db = db
  const clock = { at: new Date('2026-06-01T02:50:30Z') }
  const queue = mk({ cronClock: () => clock.at, pollInterval: 60_000 })
  app.configure(queue)
  queue.handle(JOB, async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
  await app._startForTest()
  const bound = () => queue.nextRuns().map((r: any) => r.name).sort()
  /** Waits for the write announcement and the re-read it starts; answers whatever is bound in the end. */
  const settled = async (want: string[]) => {
    await until(() => JSON.stringify(bound()) === JSON.stringify(want), 1500).catch(() => {})
    return bound()
  }
  return { sys, queue, bound, settled }
}
const twoSites = async (sys: any) => {
  for (const id of [1, 2]) {
    await sys.site.create({ data: { id, name: `site ${id}` } })
    await sys.window.create({ data: { id, siteId: id, rule: '0 3 * * *', timeZone: 'UTC' } })
  }
}

test('removing a site stops the schedules of the windows that went with it', async () => {
  const t = await boot(CASCADE, twoSites)
  expect(t.bound()).toEqual([`${JOB}[1]`, `${JOB}[2]`])
  await t.sys.site.remove({ where: { id: 1 } })
  expect(await t.sys.window.count()).toBe(1)
  expect(await t.settled([`${JOB}[2]`])).toEqual([`${JOB}[2]`])
}, 10_000)

test('restoring the site starts the schedules of the windows it brought back', async () => {
  const t = await boot(CASCADE, async sys => { await twoSites(sys); await sys.site.remove({ where: { id: 1 } }) })
  expect(t.bound()).toEqual([`${JOB}[2]`])
  await t.sys.site.restore({ where: { id: 1 } })
  expect(await t.sys.window.count()).toBe(2)
  expect(await t.settled([`${JOB}[1]`, `${JOB}[2]`])).toEqual([`${JOB}[1]`, `${JOB}[2]`])
}, 10_000)

test('a window the retention sweep deleted no longer has a schedule', async () => {
  const t = await boot(RETAINED, async sys => {
    await sys.window.create({ data: { id: 1, rule: '0 3 * * *', timeZone: 'UTC', createdAt: '2020-01-01T00:00:00.000Z' } })
    await sys.window.create({ data: { id: 2, rule: '0 3 * * *', timeZone: 'UTC' } })
  })
  expect(t.bound()).toEqual([`${JOB}[1]`, `${JOB}[2]`])
  await t.sys.$retain()
  expect((await t.sys.window.findMany()).map((w: any) => w.id)).toEqual([2])
  expect(await t.settled([`${JOB}[2]`])).toEqual([`${JOB}[2]`])
}, 10_000)
})

describe('a deleted tenant', () => {
// Candidate 27: a tenant deleted while the app runs keeps its row-bound schedules.
// Real pieces: a Litestone tenant registry (strategy database, one file per tenant), a Junction
// app, caravan with its worker running. The scheduler's clock is owned (cronClock) and stepped
// with its own _tick(), reached through Bun's fake interval as caravan's cron-rows suite does.

const closers: Array<() => unknown> = []
afterEach(async () => {
  jest.useRealTimers()
  for (const c of closers.splice(0)) await c()
  await cleanup()
})

/** Lets the write tap, the rebind and the dispatch it leads to drain; setImmediate is not faked. */
async function settle() { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)) }

async function boot() {
  const { createTenantRegistry } = await litestone()
  const { createApp } = await junction()
  const dir = tmp(), path = join(dir, 'schema.lite')
  writeFileSync(path, `
tenancy {
  strategy database
  dir      "${dir}/tenants"
  registry "${dir}/registry.db"
}
model Window {
  id       Int     @id @default(autoincrement())
  rule     String? @cron
  timeZone String  @zone
}
`)
  const registry: any = await createTenantRegistry({ path })
  closers.push(() => registry.close?.())
  for (const id of ['acme', 'globex']) {
    await registry.create(id)
    await (await registry.get(id)).asSystem().window.create({ data: { rule: '0 3 * * *', timeZone: 'UTC' } })
  }
  const app: any = createApp({ tenants: registry, logLevel: 'silent' })
  let at = new Date('2026-06-01T00:00:00Z')
  const ran: string[] = []
  const queue = mk({ cronClock: () => at })
  app.configure(queue)
  queue.handle('window.open', async (ctx: any) => { ran.push(`${ctx.tenantId}:${ctx.data.id}`) },
    { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
  jest.useFakeTimers()
  await app._startForTest()
  await settle()
  return {
    registry, queue, ran,
    async walk(until: string) {
      while (at < new Date(until)) {
        at = new Date(at.getTime() + 30 * 60_000)
        jest.advanceTimersByTime(10_000)
        await settle()
      }
    },
    fired: () => queue.list({ limit: 50 }).map((r: any) => r.tenant_id).sort(),
    clocks: () => queue.nextRuns().map((r: any) => r.name).sort(),
  }
}

test('once a tenant is deleted its row schedules stop, and the other tenants\' go on', async () => {
  const t = await boot()
  await t.walk('2026-06-01T04:00:00Z')
  expect(t.fired()).toEqual(['acme', 'globex'])          // both on the clock while both exist

  await t.registry.delete('acme')
  expect(t.registry.list()).toEqual(['globex'])
  await t.walk('2026-06-03T04:00:00Z')                   // two more 03:00s

  expect({ fired: t.fired(), ran: [...t.ran].sort(), clocks: t.clocks() }).toEqual({
    fired:  ['acme', 'globex', 'globex', 'globex'],
    ran:    ['acme:1', 'globex:1', 'globex:1', 'globex:1'],
    clocks: ['window.open[globex:1]'],
  })
}, 15_000)
})

describe('a write during start or stop', async () => {
// Candidate 26: a re-read of schedule rows that is in flight across start() or stop().
// A read of SQLite rows only spans turns of the event loop when something in it awaits. Each form uses
// a documented async step (a principal resolver, a read plugin, a per-tenant encryption key) and the
// test itself decides when that step lets go: no timing is involved.

const { LitestonePlugin } = await litestone()
const SCHEMA = `
model Window {
  id       Int    @id @default(autoincrement())
  rule     String @cron
  timeZone String @zone
}
`
const JOB = 'w'
const closers: Array<() => unknown> = []
afterEach(async () => {
  jest.useRealTimers()
  await cleanup()
  for (const c of closers.splice(0).reverse()) await c()
})

// Turns of the event loop (setImmediate is not one of the timers the fake clock holds).
const turns = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }
async function reach(ok: () => unknown, what: string) {
  for (let i = 0; i < 20_000; i++) { if (ok()) return; await turns(1) }
  throw new Error('never reached: ' + what)
}

/** An async step that waits, the next time it is reached after arm(), until release(). */
function gate() {
  let armed = false, held = false, open = () => {}
  return {
    arm: () => { armed = true; held = false },
    held: () => held,
    release: () => { armed = false; open() },
    async pass() {
      if (!armed) return
      armed = false; held = true
      await new Promise<void>(r => { open = r })
    },
  }
}

const START = new Date('2026-06-01T00:00:00Z')
function clock(q: () => any) {
  let at = START
  return {
    now: () => at,
    /** Walk to `hour`:00 UTC one scheduler tick per ten minutes, and list what fired. */
    async firesUntil(hour: number) {
      const until = START.getTime() + hour * 3_600_000
      while (at.getTime() < until) {
        at = new Date(at.getTime() + 600_000)
        jest.advanceTimersByTime(10_000)
        await turns(5)
      }
      return q().list({ limit: 200 }).filter((r: any) => r.name === JOB)
        .map((r: any) => ({ ...JSON.parse(r.data), tenant: r.tenant_id })).sort((a: any, b: any) => a.id - b.id)
    },
  }
}

async function single() {
  const { createClient } = await litestone()
  const { createApp } = await junction()
  const resolver = gate(), afterRead = gate()
  class Slow extends LitestonePlugin { async onAfterRead() { await afterRead.pass() } }
  const db: any = await createClient({ db: ':memory:', schema: SCHEMA, plugins: [new Slow()] })
  closers.push(() => db.$close())
  const app: any = createApp({ db, logLevel: 'silent', principal: async () => { await resolver.pass(); return {} } })
  let q: any
  const c = clock(() => q)
  q = mk({ pollInterval: 60_000, cronClock: c.now })
  app.configure(q)
  q.handle(JOB, async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
  const win = db.asSystem().window
  const row = (rule = '0 3 * * *') => win.create({ data: { rule, timeZone: 'UTC' } })
  const names = () => q.nextRuns().map((r: any) => r.name).sort()
  jest.useFakeTimers()
  return { app, q, resolver, afterRead, win, row, names, c }
}

test('a row written just before stop() does not cost the other rows their schedules after the next start()', async () => {
  const t = await single()
  await t.row(); await t.row()
  await t.app._startForTest()
  await turns()
  expect(t.names()).toEqual(['w[1]', 'w[2]'])

  t.resolver.arm()
  await t.row()                                     // the write's re-read begins ...
  await reach(t.resolver.held, 'the re-read of row 3')
  const stopping = t.q.stop()                       // ... is in flight as the queue stops ...
  t.resolver.release()                                  // ... and lands after
  await stopping
  await turns()

  await t.q.start()
  await turns()
  expect(t.names()).toEqual(['w[1]', 'w[2]', 'w[3]'])
  expect((await t.c.firesUntil(4)).map((f: any) => f.id)).toEqual([1, 2, 3])
})

test('a row deleted while start() is reading the rows is not left scheduled', async () => {
  const t = await single()
  await t.row(); await t.row()
  t.afterRead.arm()
  const starting = t.app._startForTest()
  await reach(t.afterRead.held, "start()'s read")
  await t.win.delete({ where: { id: 2 } })
  await turns()                                     // the write is announced while the read is in flight
  t.afterRead.release()
  await starting
  await turns()

  expect(t.names()).toEqual(['w[1]'])
  expect((await t.c.firesUntil(4)).map((f: any) => f.id)).toEqual([1])
})

test("a rule changed in one tenant while start() is still reading another is the rule that fires", async () => {
  const { createTenantRegistry } = await litestone()
  const { createApp } = await junction()
  const dir = tmp(), path = join(dir, 'schema.lite')
  writeFileSync(path, `
tenancy {
  strategy database
  dir      "${dir}/tenants"
  registry "${dir}/registry.db"
}
${SCHEMA}`)
  const keyOfB = gate()
  const open = async () => {
    const r: any = await createTenantRegistry({ path, encryptionKey: async (id: string) => { if (id === 'b') await keyOfB.pass(); return 'a'.repeat(64) } })
    closers.push(() => r.close?.())
    return r
  }
  const seed = await open()
  for (const id of ['a', 'b']) {
    await seed.create(id)
    await (await seed.get(id)).asSystem().window.create({ data: { rule: id === 'a' ? '0 3 * * *' : '30 3 * * *', timeZone: 'UTC' } })
  }
  await turns()
  const registry = await open()
  const app: any = createApp({ tenants: registry, logLevel: 'silent' })
  let q: any
  const c = clock(() => q)
  q = mk({ pollInterval: 60_000, cronClock: c.now })
  app.configure(q)
  q.handle(JOB, async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
  jest.useFakeTimers()

  keyOfB.arm()
  const starting = app._startForTest()
  await reach(keyOfB.held, "start() opening tenant b")
  // Tenant a was read already; its 03:00 moves to 09:00.
  await (await registry.get('a')).asSystem().window.update({ where: { id: 1 }, data: { rule: '0 9 * * *' } })
  await turns()
  keyOfB.release()
  await starting
  await turns()

  expect(q.nextRuns().map((r: any) => [r.name, r.cron]).sort()).toEqual([['w[a:1]', '0 9 * * *'], ['w[b:1]', '30 3 * * *']])
  expect((await c.firesUntil(5)).map((f: any) => f.tenant)).toEqual(['b'])
})
})
