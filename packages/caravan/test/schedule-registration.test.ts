import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { C, CRON, cleanup, dbFile, http, junction, litestone, mk, mkApp, raw, sleep, spawn, until } from './kit.ts'

afterEach(cleanup)

describe('a zone that is not one', () => {
const caught = (fn: () => unknown): string | null => { try { fn(); return null } catch (e) { return String((e as Error).message) } }

test('a misspelled timeZone is refused where the schedule is registered, naming the job and the zone', () => {
  const q = mk()
  const viaSchedule = caught(() => q.schedule('report', '0 9 * * *', async () => {}, { timeZone: 'America/NewYork' }))
  expect(viaSchedule ?? 'registered without error').toContain('report')
  expect(viaSchedule ?? 'registered without error').toContain('America/NewYork')
  const viaHandle = caught(() => q.handle('digest', async () => {}, { cron: '*/5 * * * *', timeZone: 'America/NewYork' }))
  expect(viaHandle ?? 'registered without error').toContain('digest')
  expect(viaHandle ?? 'registered without error').toContain('America/NewYork')
})

test('a running process survives a misspelled timeZone, and its healthy schedule still fires', async () => {
  // Another OS process, on the real 10s interval. Its cron clock moves one hour on
  // once both are registered, so the next tick is a new minute whenever it runs.
  const child = spawn(dbFile(), `
    let shift = 0
    const q = C.caravan({ db: file, pollInterval: 10, cronClock: () => new Date(Date.now() + shift) })
    await q.start()
    try { q.schedule('report', '0 9 * * *', async () => {}, { timeZone: 'America/NewYork' }) } catch {}
    q.schedule('good', '* * * * *', async () => { console.log('good ran'); await sleep(50); process.exit(0) }, { timeZone: 'UTC' })
    shift = 3_600_000
    console.log('registered')
    setTimeout(() => { console.log('gave up'); process.exit(3) }, 25_000)`)
  const code = await child.exited
  expect(child.lines).toContain('registered')
  expect({ code, lines: child.lines, crash: child.errs.filter(l => /RangeError/.test(l)) })
    .toEqual({ code: 0, lines: ['registered', 'good ran'], crash: [] })
}, 30_000)

// A zone column with no @zone on it, which is a plain string to Litestone.
const SCHEMA = `
model Window {
  id       Int    @id @default(autoincrement())
  rule     String
  timeZone String
}
`
async function rowsApp(rows: Array<{ rule: string; timeZone: string }>) {
  const { createClient } = await litestone() as any
  const db = await createClient({ db: ':memory:', schema: SCHEMA })
  for (const data of rows) await db.asSystem().window.create({ data })
  const t = await mkApp({
    caravan: { cronClock: () => new Date('2026-06-01T03:00:00Z') },
    setup: (app: any, jobs: any) => {
      app.db = db
      jobs.handle('window.open', async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
    },
  })
  return { ...t, db }
}

test('one row with an unknown timeZone does not stop the app from starting or the good row from firing', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const { port, jobs } = await rowsApp([{ rule: '0 3 * * *', timeZone: 'Europe/Lisbn' }, { rule: '0 3 * * *', timeZone: 'UTC' }])
    await until(() => jobs.list({ limit: 50 }).length > 0)
    expect(jobs.list({ limit: 50 }).map((r: any) => JSON.parse(r.data))).toEqual([{ id: 2 }])
    expect((await http(port, 'GET', '/jobs/schedules')).json.map((s: any) => s.name)).toEqual(['window.open[2]'])
    expect(warn.mock.calls.map(c => String(c[0])).filter(l => l.includes('Window 1') && l.includes('Europe/Lisbn')).length).toBe(1)
  } finally { warn.mockRestore() }
})

test('a row written after start with an unknown timeZone does not break GET /jobs/schedules for the others', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const { port, db } = await rowsApp([{ rule: '0 3 * * *', timeZone: 'UTC' }])
    expect((await http(port, 'GET', '/jobs/schedules')).status).toBe(200)
    await db.asSystem().window.create({ data: { rule: '0 3 * * *', timeZone: 'Europe/Lisbn' } })
    await db.asSystem().window.create({ data: { rule: '0 4 * * *', timeZone: 'UTC' } })
    // Settled once the second good row is listed, or once the listing itself is broken.
    let r: any
    await until(async () => { r = await http(port, 'GET', '/jobs/schedules'); return r.status !== 200 || r.json.length > 1 })
    expect(r.status).toBe(200)
    expect(r.json.map((s: any) => s.name)).toEqual(['window.open[1]', 'window.open[3]'])
  } finally { warn.mockRestore() }
})

test('a schedule with an unknown timeZone does not stop the schedules registered after it from firing', () => {
  let at = new Date('2026-06-01T00:00:00Z')
  const fired: number[] = []
  const s: any = new CRON.CronScheduler({ now: () => at })
  caught(() => s.add({ name: 'bad', cron: '0 9 * * *', timeZone: 'America/NewYork', fn: () => {} }))
  s.add({ name: 'good', cron: '* * * * *', timeZone: 'UTC', fn: (m: number) => { fired.push(m) } })
  for (let i = 0; i < 3; i++) { caught(() => s._tick()); at = new Date(at.getTime() + 60_000) }
  expect(fired.length).toBe(3)
})

test('an abbreviation or an offset is not accepted as a timeZone, because neither follows summer time', () => {
  const q = mk()
  const accepted = ['EST', 'MST', '-0500', '+02:00'].filter(timeZone =>
    caught(() => q.handle(`daily ${timeZone}`, async () => {}, { cron: '0 9 * * *', timeZone })) === null)
  // What an accepted one costs: the July hour `0 9 * * *` in EST runs at, on New York's clock.
  const july = CRON.nextFireTime('0 9 * * *', new Date('2026-07-01T00:00:00Z'), { timeZone: 'EST' })
  const inNewYork = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(july)
  expect({ accepted, inNewYork }).toEqual({ accepted: [], inNewYork: '10' })
  // The real names, and the older aliases of them, still register.
  for (const timeZone of ['America/New_York', 'US/Eastern', 'Asia/Calcutta', 'Asia/Kolkata', 'Etc/UTC', 'UTC', 'GMT', undefined])
    expect(caught(() => q.handle(`ok ${timeZone}`, async () => {}, { cron: '0 9 * * *', timeZone }))).toBeNull()
})
})

describe('a fire the lock refused', () => {
const MINUTE = 60_000
const NINE   = Date.UTC(2026, 5, 15, 9, 0)

test('a daily job due while another connection holds the write lock is still queued once the lock is gone', async () => {
  const file = dbFile()
  let at = NINE - MINUTE
  const q = mk({ db: file, busyTimeout: 50, cleanupAfter: 0, cronClock: () => new Date(at) })
  const ran: string[] = []
  q.handle('daily-report', async (ctx: any) => { ran.push(ctx.id) }, { cron: '0 9 * * *', timeZone: 'UTC' })

  // The queue's own scheduler, so the test owns its tick as well as its clock.
  const proto = CRON.CronScheduler.prototype, start = proto.start
  let sched: any
  proto.start = function (this: any) { sched = this; return start.call(this) }
  try { await q.start() } finally { proto.start = start }          // first tick: 08:59, nothing due

  // 09:00 arrives while someone else is writing, for longer than busyTimeout.
  const other = raw(file)
  other.exec('BEGIN IMMEDIATE')
  at = NINE
  sched._tick()
  await sleep(20)                                                  // the refused dispatch settles
  other.exec('COMMIT')
  other.close()
  expect(q.list({}).length).toBe(0)                                // the lock did refuse the 09:00 insert

  // Ten minutes with nothing in the way.
  for (let i = 1; i <= 10; i++) { at = NINE + i * MINUTE; sched._tick(); await sleep(5) }

  // One row, named by the minute it was due and not the minute it got in.
  expect(q.list({}).map((r: any) => r.id)).toEqual([`cron:daily-report:UTC:${NINE / MINUTE}`])
  await until(() => q.list({})[0].status === 'done')
  expect(ran.length).toBe(1)
}, 15_000)
})

describe('registering a name again', () => {
// Registering a job name again: the clock the old registration bound.

const closers: Array<() => unknown> = []
afterEach(async () => {
  jest.useRealTimers()
  await cleanup()
  for (const c of closers.splice(0)) await c()
})

const noop = async () => {}
const MIDNIGHT = new Date('2026-06-01T00:00:00Z')

test('registering a name again without cron stops the old schedule', async () => {
  const q = mk({ cronClock: () => MIDNIGHT })
  q.handle('report', noop, { cron: '0 0 * * *', timeZone: 'UTC', queue: 'a' })
  q.handle('report', noop, { queue: 'b' })
  // Registered last, so its fire is made after any the old schedule makes.
  q.handle('control', noop, { cron: '0 0 * * *', timeZone: 'UTC' })
  await q.start()
  await until(() => q.list().some((r: any) => r.name === 'control'), 4000, 'the control fire')

  expect(q.registrations().find((r: any) => r.name === 'report').cron).toBe(null)
  expect(q.list().filter((r: any) => r.name === 'report')).toEqual([])
  expect(q.nextRuns().map((r: any) => r.name)).toEqual(['control'])
}, 10_000)

test('registering a cron job again with per-row schedules leaves only the per-row clocks', async () => {
  const { createClient } = await litestone()
  const db: any = await createClient({ db: ':memory:', schema: `
    model Window {
      id       Int    @id @default(autoincrement())
      rule     String? @cron
      timeZone String @zone
    }` })
  closers.push(() => db.$close())
  const row = await db.asSystem().window.create({ data: { rule: '0 0 * * *', timeZone: 'UTC' } })

  const { jobs } = await mkApp({
    caravan: { cronClock: () => MIDNIGHT },
    setup: (app: any, j: any) => {
      app.db = db
      j.handle('open', noop, { cron: '0 0 * * *', timeZone: 'UTC' })
      j.handle('open', noop, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
    },
  })
  const fires = () => jobs.list().filter((r: any) => r.name === 'open').map((r: any) => JSON.parse(r.data))
  // The row's schedule is added after the old cron, so its fire is the later one.
  await until(() => fires().some((d: any) => d.id === row.id), 4000, "the row's fire")

  expect(fires()).toEqual([{ id: row.id }])
}, 15_000)

test('registering the same job with the same cron again keeps a fire the clock still owes', async () => {
  // London, spring 2026: 01:00Z is 02:00 local, so 01:30 is skipped and is owed just after the gap.
  let at = new Date('2026-03-29T00:59:00Z')
  jest.useFakeTimers()
  const q = mk({ cronClock: () => at })
  const opts = { cron: '30 1 * * *', timeZone: 'Europe/London' }
  q.handle('control', noop, opts)
  q.handle('nightly', noop, opts)
  await q.start()                                   // first look, 00:59 local
  expect(q.list()).toEqual([])

  at = new Date('2026-03-29T01:00:05Z')
  q.handle('nightly', noop, opts)                   // the identical registration, before the next look
  jest.advanceTimersByTime(10_000)                  // the scheduler's own 10s interval
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r))

  const wall = Date.UTC(2026, 2, 29, 1, 30) / 60_000
  expect(q.list().map((r: any) => r.id).sort()).toEqual([`cron:control:Europe/London:${wall}`, `cron:nightly:Europe/London:${wall}`])
}, 10_000)
})

describe('a rule or zone that changes', () => {
// Candidate 10: a cron fire's id must name the occurrence it is for, also after the rule or its zone changes.

const JOB = 'digest'
const NY = 'America/New_York'
const closers: Array<() => unknown> = []
afterEach(async () => {
  jest.useRealTimers()
  await cleanup()
  for (const c of closers.splice(0)) await c()
})
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)) }

/** An owned clock: walk() moves it in 10 minute steps, one scheduler tick each, and notes when a row was queued. */
function clock(start: string) {
  let at = new Date(start), queue: any, seen = 0
  const queued: string[] = []
  const look = () => {
    const n = queue.list({ limit: 500 }).filter((r: any) => r.name === JOB).length
    for (; seen < n; seen++) queued.push(at.toISOString().slice(11, 16) + 'Z')
  }
  return {
    now: () => at,
    use(q: any) { queue = q },
    queued,
    async walk(until: string) {
      look()
      while (at < new Date(until)) {
        at = new Date(at.getTime() + 600_000)
        jest.advanceTimersByTime(10_000)
        await settle()
        look()
      }
    },
  }
}

async function rowQueue(c: ReturnType<typeof clock>, rule: string, timeZone: string) {
  const db = await (await litestone()).createClient({ db: ':memory:', schema: `
model Window {
  id       Int    @id @default(autoincrement())
  rule     String? @cron
  timeZone String @zone
}
` }) as any
  closers.push(() => db.$close())
  const app = await (await junction()).createTestApp()
  app.db = db
  const row = await db.asSystem().window.create({ data: { rule, timeZone } })
  const q = mk({ pollInterval: 60_000, cronClock: c.now })
  app.configure(q)
  q.handle(JOB, async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
  jest.useFakeTimers()
  await app._startForTest()
  await settle()
  c.use(q)
  return {
    q,
    update: async (data: any) => { await db.asSystem().window.update({ where: { id: row.id }, data }); await settle() },
  }
}

test('an hourly New York job changed at 08:00 to daily at 09:00 runs at 09:00 that day', async () => {
  const c = clock('2026-06-15T04:00:00Z')                    // midnight in New York
  const q = mk({ pollInterval: 60_000, cronClock: c.now })
  c.use(q)
  jest.useFakeTimers()
  q.schedule(JOB, '0 * * * *', async () => {}, { timeZone: NY })
  await q.start()
  await c.walk('2026-06-15T12:00:00Z')                       // 08:00
  expect(c.queued.length).toBe(9)
  q.schedule(JOB, '0 9 * * *', async () => {}, { timeZone: NY })
  expect(q.nextRuns()[0].nextRun.toISOString()).toBe('2026-06-15T13:00:00.000Z')
  await c.walk('2026-06-15T14:00:00Z')
  expect(c.queued.slice(9)).toEqual(['13:00Z'])
})

test('the same change made by a deploy, a new process on the same queue file, runs at 09:00 too', async () => {
  const c = clock('2026-06-15T04:00:00Z')
  const file = dbFile()
  const before = mk({ db: file, pollInterval: 60_000, cronClock: c.now })
  c.use(before)
  jest.useFakeTimers()
  before.handle(JOB, async () => {}, { cron: '0 * * * *', timeZone: NY })
  await before.start()
  await c.walk('2026-06-15T12:10:00Z')
  expect(c.queued.length).toBe(9)
  // Its clock stops with it; stop() itself waits on real timers.
  jest.useRealTimers()
  await before.stop()
  jest.useFakeTimers()
  const after = mk({ db: file, pollInterval: 60_000, cronClock: c.now })
  c.use(after)
  after.handle(JOB, async () => {}, { cron: '0 9 * * *', timeZone: NY })
  await after.start()
  await c.walk('2026-06-15T14:00:00Z')
  expect(c.queued.slice(9)).toEqual(['13:00Z'])
})

test('a daily Berlin 09:00 job changed to hourly keeps its 11:00 fire', async () => {
  const c = clock('2026-06-15T06:00:00Z')                    // 08:00 in Berlin
  const q = mk({ pollInterval: 60_000, cronClock: c.now })
  c.use(q)
  jest.useFakeTimers()
  q.schedule(JOB, '0 9 * * *', async () => {}, { timeZone: 'Europe/Berlin' })
  await q.start()
  await c.walk('2026-06-15T07:30:00Z')
  expect(c.queued).toEqual(['07:00Z'])
  q.schedule(JOB, '0 * * * *', async () => {}, { timeZone: 'Europe/Berlin' })
  await c.walk('2026-06-15T11:00:00Z')
  expect(c.queued.slice(1)).toEqual(['08:00Z', '09:00Z', '10:00Z', '11:00Z'])
})

test('a row whose Tokyo rule goes from daily 10:00 to hourly keeps every hourly fire', async () => {
  const c = clock('2026-06-15T00:30:00Z')                    // 09:30 in Tokyo
  const { update } = await rowQueue(c, '0 10 * * *', 'Asia/Tokyo')
  await c.walk('2026-06-15T08:30:00Z')
  expect(c.queued).toEqual(['01:00Z'])
  await update({ rule: '0 * * * *' })
  await c.walk('2026-06-15T12:00:00Z')
  expect(c.queued.slice(1)).toEqual(['09:00Z', '10:00Z', '11:00Z', '12:00Z'])
})

test('a row on 0 9-17 moved from London to New York at 12:30 fires all nine New York hours', async () => {
  const c = clock('2026-06-15T07:30:00Z')                    // 08:30 in London
  const { q, update } = await rowQueue(c, '0 9-17 * * *', 'Europe/London')
  await c.walk('2026-06-15T11:30:00Z')
  expect(c.queued).toEqual(['08:00Z', '09:00Z', '10:00Z', '11:00Z'])
  await update({ timeZone: NY })
  expect(q.nextRuns()[0].nextRun.toISOString()).toBe('2026-06-15T13:00:00.000Z')
  await c.walk('2026-06-15T22:00:00Z')
  expect(c.queued.slice(4)).toEqual(['13:00Z', '14:00Z', '15:00Z', '16:00Z', '17:00Z', '18:00Z', '19:00Z', '20:00Z', '21:00Z'])
})
})

describe('a cron that is refused', () => {
const THREE = () => new Date('2026-06-01T03:00:10Z')
const daily = { cron: '0 3 * * *', timeZone: 'UTC' }

test('a re-registration refused for its cron leaves the working job as it was', async () => {
  const q = mk({ cronClock: THREE }); const ran: string[] = []
  q.handle('sweep', async () => { ran.push('good') }, { ...daily, maxAttempts: 5 })
  const before = q.registrations()

  expect(() => q.handle('sweep', async () => { ran.push('refused') }, { cron: '99 99 * * *', queue: 'other' }))
    .toThrow(/job "sweep"/)
  expect(q.registrations()).toEqual(before)

  await q.start()                       // the clock reads 03:00, so the old schedule fires
  const id = await q.dispatch('sweep', {})
  expect(q.find(id)!.queue).toBe('default')
  await until(() => ran.length === 2, 5000, 'the 03:00 fire and the dispatched run')
  expect(ran).toEqual(['good', 'good'])
}, 10000)

test('the 03:00 fire runs the working handler, not the one that was refused', async () => {
  const q = mk({ cronClock: THREE }); const ran: string[] = []
  q.schedule('sweep', daily.cron, async () => { ran.push('good') }, { timeZone: 'UTC' })
  expect(() => q.schedule('sweep', 'every night', async () => { ran.push('refused') })).toThrow(/job "sweep"/)
  await q.start()
  await until(() => ran.length > 0, 5000, 'the 03:00 fire')
  expect(ran).toEqual(['good'])
}, 10000)

test('a first schedule() refused for its cron registers no handler', async () => {
  const q = mk(); let ran = 0
  expect(() => q.schedule('m', 'nope', async () => { ran++ })).toThrow(/job "m"/)
  await q.start()
  const id = await q.dispatch('m', {}).catch(() => null)   // a name nobody registered
  if (id) await until(() => q.find(id)?.status !== 'pending', 700, 'a claim').catch(() => {})
  expect(ran).toBe(0)
}, 10000)

test('schedule() with an empty cron expression is refused, as a blank one is', () => {
  const q = mk()
  expect(() => q.schedule('a', ' ', async () => {})).toThrow(/job "a"/)       // already so
  expect(() => q.schedule('b', '', async () => {})).toThrow(/job "b"/)
})

test('a job definition that states an empty cron is refused, not left without a clock', () => {
  const q = mk()
  expect(() => q.handle(C.defineJob({ name: 'c', cron: '', handler: async () => {} }))).toThrow(/job "c"/)
  q.handle('on-demand', async () => {})                                        // states no cron: still fine
  expect(q.nextRuns()).toEqual([])
})
})
