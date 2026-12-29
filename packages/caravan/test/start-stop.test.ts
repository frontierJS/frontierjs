import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { copyFileSync, existsSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, dbFile, junction, litestone, mk, mkApp, raw, sleep, spawn, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('a job still draining', () => {
// The shipped shape (drainTimeout as long as the lease, or longer), scaled down:
// the job outlasts the lease by 3.5 s, and the heartbeat is 25 to a lease, so
// neither answer turns on a slow tick.
const LEASE = 2500, WORK = 6000

test('a job another process is still finishing inside its stop() drain is not run a second time', async () => {
  const file = dbFile()
  const a = spawn(file, `
    const q = C.caravan({ db: file, pollInterval: 10, heartbeat: 100, lease: ${LEASE}, drainTimeout: 20000 })
    let began = false
    q.handle('charge', async () => { began = true; console.log('began'); await sleep(${WORK}); console.log('finished') })
    await q.start()
    await q.dispatch('charge', {}, { id: 'charge-1' })
    while (!began) await sleep(5)
    await q.stop()
    console.log('stopped')`)
  await until(() => a.lines.includes('began'), 10_000, 'A to begin the job')

  // B is a second instance on the same file, running the whole time A drains.
  const b = mk({ db: file, heartbeat: 100, lease: LEASE })
  const ranOnB: string[] = []
  b.handle('charge', async (ctx: any) => { ranOnB.push(ctx.id ?? 'charge') })
  await b.start()

  expect(await a.exited).toBe(0)
  expect(a.lines).toEqual(['began', 'finished', 'stopped'])   // A drained the job to its end
  await sleep(300)                                            // and B swept a few more times

  const d = raw(file)
  const row = d.query('select status, attempts from jobs').get()
  d.close()
  expect({ runsOnB: ranOnB.length, row }).toEqual({ runsOnB: 0, row: { status: 'done', attempts: 1 } })
}, 25_000)
})

describe('a job that kills its process', () => {
const LEASE = 400

/** One life of an app whose handler takes the whole process down. `max` is what the handler declares. */
const life = (file: string, max: number, dispatch: boolean) => spawn(file, `
  const q = C.caravan({ db: file, pollInterval: 10, heartbeat: 50, lease: ${LEASE} })
  q.handle('boom', async () => { process.stdout.write('ran\\n'); process.kill(process.pid, 'SIGKILL'); await sleep(60000) }, { maxAttempts: ${max}, retryDelay: [1] })
  await q.start()
  ${dispatch ? "await q.dispatch('boom', {}, { id: 'j' })" : ''}
  // Nothing crashed us: wait until the queue has decided about the job, then leave.
  for (;;) {
    const j = q.find('j')
    if (j.status === 'dead' || j.status === 'done') break
    await sleep(10)
  }
  console.log('settled'); await q.stop(); process.exit(0)`)

/** Restart the app until the job is settled, or it has come back `lives` times. Returns how often the handler ran. */
async function supervise(file: string, max: number, lives: number) {
  let ran = 0
  for (let i = 0; i < lives; i++) {
    const c = life(file, max, i === 0)
    await until(() => c.proc.exitCode !== null || c.proc.signalCode !== null, 12_000, 'the app to crash or settle')
    await c.exited
    if (c.lines.includes('ran')) ran++
    if (c.lines.includes('settled')) break
  }
  const d = raw(file)
  const row = d.query("select status, attempts, max_attempts, error from jobs where id = 'j'").get() as any
  d.close()
  return { ran, row }
}

test('a job that kills its process every time ends dead after maxAttempts runs, with an error', async () => {
  const { ran, row } = await supervise(dbFile(), 2, 5)
  expect({ ran, status: row.status, attempts: row.attempts }).toEqual({ ran: 2, status: 'dead', attempts: 2 })
  expect(typeof row.error).toBe('string')
}, 40_000)

test('maxAttempts 1 — a job whose process was killed is not run a second time', async () => {
  const file = dbFile()
  const c = spawn(file, `
    const q = C.caravan({ db: file, pollInterval: 10, heartbeat: 50, lease: ${LEASE} })
    q.handle('charge', async () => { console.log('ran'); await sleep(60000) }, { maxAttempts: 1 })
    await q.start(); await q.dispatch('charge', {}, { id: 'j' })`)
  await until(() => c.lines.includes('ran'), 12_000, 'the first run')
  c.proc.kill('SIGKILL'); await c.exited

  const q = mk({ db: file, heartbeat: 50, lease: LEASE }); let again = 0
  q.handle('charge', async () => { again++ }, { maxAttempts: 1 })
  await q.start()
  await until(() => ['dead', 'done'].includes(q.find('j').status), 12_000, 'the queue to settle the job')
  expect({ again, status: q.find('j').status, attempts: q.find('j').attempts }).toEqual({ again: 0, status: 'dead', attempts: 1 })
  // An operator can still ask for it by hand.
  await q.retry('j')
  await until(() => q.find('j').status === 'done', 12_000, 'the retried run')
  expect(again).toBe(1)
}, 40_000)
})

describe('a queue first named during start or stop', () => {
const closers: Array<() => unknown> = []
afterEach(async () => { await cleanup(); for (const c of closers.splice(0)) await c() })

// `schedule()` states no "before start()" rule, and unschedule()'s docstring describes schedules
// registered from database rows while the app runs.
const YEARLY = '0 0 1 1 *'

test('a job on a queue first named while start() reads the row schedules is run', async () => {
  const { createTenantRegistry }: any = await litestone()
  const dir = tmp(), path = join(dir, 'schema.lite')
  writeFileSync(path, `
tenancy {
  strategy database
  dir      "${dir}/tenants"
  registry "${dir}/registry.db"
}
model Window {
  id       Int    @id @default(autoincrement())
  rule     String? @cron
  timeZone String @zone
}
`)
  // Made by an earlier process, so this one opens each tenant for the first time in start().
  const earlier = await createTenantRegistry({ path })
  for (const id of ['acme', 'globex']) await earlier.create(id)
  await earlier.close?.()
  const registry = await createTenantRegistry({ path })
  closers.push(() => registry.close?.())

  const ran: string[] = [], ids: string[] = []
  const { jobs } = await mkApp({
    app: { tenants: registry },
    setup: (app: any, jobs: any) => {
      jobs.handle('window.open', async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone: 'timeZone' } })
      // The app gives each tenant a yearly report as its database opens, and runs one now.
      app.onTenantClient((_client: unknown, tenant: string) => {
        jobs.schedule(`report-${tenant}`, YEARLY, async () => { ran.push(tenant) }, { queue: 'reports' })
        void jobs.dispatch(`report-${tenant}`, {}, { id: `first-${tenant}` })
        ids.push(`first-${tenant}`)
      })
    },
  })

  // The control: both were queued by the time start() returned, on the queue their handler is on.
  expect(ids.sort()).toEqual(['first-acme', 'first-globex'])
  expect(jobs.stats().queues.reports.stranded).toBe(0)

  await until(() => ran.length === 2, 2500).catch(() => {})
  expect(ids.map(id => [id, jobs.find(id)?.status])).toEqual([['first-acme', 'done'], ['first-globex', 'done']])
}, 15_000)

test('a queue first named while stop() drains starts no job that stop() then walks away from', async () => {
  const file = dbFile()
  const q = mk({ db: file, drainTimeout: 8000 })
  let went = false, began = 0, ended = 0, release = false
  const report = async () => { began++; await until(() => release, 8000); ended++ }

  q.handle('sync-schedules', async () => {
    await until(() => went, 5000)
    q.schedule('report', YEARLY, report, { queue: 'reports' })
    await q.dispatch('report', {}, { id: 'first' })
    // Still at work a while longer: ample for a new worker's 0-200 ms start delay.
    await until(() => began > 0, 1500).catch(() => {})
  })
  await q.start()
  await q.dispatch('sync-schedules', {}, { id: 'sync' })
  await until(() => q.find('sync')?.status === 'running')

  const stopped = q.stop()
  went = true
  await Promise.race([stopped, sleep(3000)])
  release = true          // a stop() that chose to wait for the job may now finish
  await stopped

  const db = raw(file)
  const status = (id: string) => (db.query('select status from jobs where id = ?').get(id) as any)?.status
  const sync = status('sync'), first = status('first')
  db.close()
  expect(sync).toBe('done')                 // the control: stop() did wait for the job it knew about
  expect({ first, unfinished: began - ended }).toEqual({ first: began ? 'done' : 'pending', unfinished: 0 })
}, 15_000)
})

describe('drain() and a handler still running', () => {
/** A handler that ignores ctx.signal and runs until it is let go. */
function held() {
  const h: any = { began: 0, ended: 0 }
  const gate = new Promise<void>(r => { h.release = r })
  h.run = async () => { h.began++; await gate; h.ended++ }
  return h
}

// While the handler runs, drain() must not answer `drained`; once it has returned, it must.
async function drainTellsTheTruth(operator: any, h: any) {
  const early = await operator.queue('mail').drain({ actor: 'ops', timeout: 250 })
  const ended = h.ended
  h.release()
  const late = await operator.queue('mail').drain({ actor: 'ops', timeout: 4_000 })
  expect(ended).toBe(0)   // the handler really was still running at the first answer
  expect(early).toMatchObject({ drained: false, running: 1 })
  expect(late).toMatchObject({ drained: true, running: 0 })
  expect(h.ended).toBe(1)
}

test('drain does not say drained while a cancelled handler is still running', async () => {
  const q = mk(), h = held()
  q.handle('send', h.run, { queue: 'mail' })
  await q.start()
  const id = await q.dispatch('send', {})
  await until(() => h.began === 1)
  expect(await q.cancel(id)).toBe(true)
  await drainTellsTheTruth(q, h)
}, 10_000)

test('cancel and drain issued from an instance that is not the one running it', async () => {
  const db = dbFile(), worker = mk({ db }), operator = mk({ db }), h = held()
  worker.handle('send', h.run, { queue: 'mail' })
  await worker.start()
  const id = await operator.dispatch('send', {}, { queue: 'mail' })
  await until(() => h.began === 1)
  expect(await operator.cancel(id)).toBe(true)
  await drainTellsTheTruth(operator, h)
}, 10_000)

test('drain does not say drained while a timed-out handler is still running', async () => {
  const q = mk(), h = held()
  q.handle('send', h.run, { queue: 'mail', timeout: 30, retryDelay: [600_000] })
  await q.start()
  const id = await q.dispatch('send', {})
  await until(() => q.find(id)?.status === 'pending' && q.find(id)?.attempts === 1)
  expect(h.began).toBe(1)
  await drainTellsTheTruth(q, h)
}, 10_000)
})

describe('a cancel heard while draining', () => {
// The control: the same cancel while instance A is NOT stopping. Passes on main.
test('a cancel from another instance reaches a running handler', async () => {
  const file = dbFile()
  const a = mk({ db: file, drainTimeout: 3000 }), b = mk({ db: file })
  let signal: AbortSignal | undefined
  a.handle('export', (ctx: any) => new Promise<void>(done => {
    signal = ctx.signal
    ctx.signal.addEventListener('abort', () => done())
  }))
  await a.start()
  const id = await a.dispatch('export', {})
  await until(() => signal)
  expect(await b.cancel(id)).toBe(true)
  await until(() => signal!.aborted)
  expect(String(signal!.reason)).toContain('cancelled')
}, 10_000)

test('a cancel from another instance reaches a handler whose instance is draining', async () => {
  const file = dbFile()
  const a = mk({ db: file, drainTimeout: 3000 }), b = mk({ db: file })
  let signal: AbortSignal | undefined
  // A well-behaved handler: it runs until its signal says stop.
  a.handle('export', (ctx: any) => new Promise<void>(done => {
    signal = ctx.signal
    ctx.signal.addEventListener('abort', () => done())
  }))
  await a.start()
  const id = await a.dispatch('export', {})
  await until(() => signal)

  const stopping = a.stop()
  expect(signal!.aborted).toBe(false)          // stop() waits; it does not abort yet
  expect(await b.cancel(id)).toBe(true)
  expect(b.find(id).status).toBe('cancelled')

  await stopping
  // The only two ways the drain ends here: the cancel was heard, or the whole
  // drainTimeout went by and the worker gave the handler up. No clock is read.
  expect(String(signal!.reason)).toContain('cancelled')
}, 10_000)
})

describe('stop() closes the file', () => {
/** Descriptors this process holds on jobs.db, its -wal and its -shm. */
const openFds = (file: string) => readdirSync('/proc/self/fd').filter(fd => {
  try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(file) } catch { return false }
}).length

test('a copy of jobs.db taken after an awaited stop() holds the jobs', async () => {
  const file = dbFile()
  const q = mk({ db: file })
  await q.start()
  const id = await q.dispatch('a', { n: 1 })
  await q.stop()

  const copy = join(tmp(), 'backup.db')
  copyFileSync(file, copy)
  const db = new Database(copy)
  let ids: string[]
  try { ids = (db.query('SELECT id FROM jobs').all() as { id: string }[]).map(r => r.id) }
  catch (err) { ids = [String((err as Error).message)] }
  finally { db.close() }
  expect(ids).toEqual([id])
}, 10_000)

test('a backup put back over jobs.db after stop() is what the next queue reads', async () => {
  const file   = dbFile()
  const backup = join(tmp(), 'backup.db')
  const q = mk({ db: file })
  await q.start()
  const kept = await q.dispatch('a', { n: 1 })
  const db = raw(file)
  db.exec(`VACUUM INTO '${backup}'`)
  db.close()
  await q.dispatch('a', { n: 2 })   // after the backup, so the restore must drop it
  await q.stop()

  copyFileSync(backup, file)
  const again = mk({ db: file })
  let ids: string[]
  try { ids = (await again.list()).map((j: { id: string }) => j.id) }
  catch (err) { ids = [String((err as Error).message)] }
  expect(ids).toEqual([kept])
}, 10_000)

test('start() and stop() repeated on one file leaves no descriptor and no -wal behind', async () => {
  const file = dbFile()
  let ran = 0
  const left: number[] = []
  const q = mk({ db: file })
  q.handle('a', () => { ran++ })
  for (let i = 1; i <= 4; i++) {
    await q.start()
    await q.dispatch('a', {})
    await until(() => ran === i)
    await q.stop()
    left.push(openFds(file))
  }
  expect({ left, wal: existsSync(file + '-wal') }).toEqual({ left: [0, 0, 0, 0], wal: false })
}, 15_000)
})

describe('a job abandoned by stop()', () => {
test('a job abandoned by stop() is run again after start() on the same instance, once its lease expires', async () => {
  const q = mk({ db: dbFile(), drainTimeout: 100, heartbeat: 50, lease: 400, cleanupAfter: 0 })
  let runs = 0
  let release!: () => void
  const stuck = new Promise<void>(r => { release = r })
  // The first attempt outlives the drain; every later one finishes at once.
  q.handle('report', async () => { if (++runs === 1) await stuck })

  await q.start()
  const id = await q.dispatch('report', {}, { unique: 'nightly' })
  await until(() => runs === 1, 4000, 'the first attempt')

  await q.stop()              // gives up on the attempt after drainTimeout
  await q.start()
  release()                   // nothing is executing the row any more

  // Ten times the lease, with this instance's own recovery sweep running every 50 ms.
  await until(() => q.find(id).status === 'done', 4000, 'recovery').catch(() => {})
  expect({ status: q.find(id).status, runs }).toEqual({ status: 'done', runs: 2 })
  // The key is free, so the next piece of work is accepted rather than answered with the old id.
  expect(await q.dispatch('report', {}, { unique: 'nightly' })).not.toBe(id)
}, 15000)
})

describe('start() and stop() that overlap', () => {
// start() and stop() that overlap or repeat: what is still alive afterwards.

// Every interval made during a test and not yet cleared. All of caravan's are
// unref'd, so a leaked one shows nowhere else.
const live = new Map<any, { ms: number; fn: () => void }>()
const realSet = globalThis.setInterval, realClear = globalThis.clearInterval
beforeEach(() => {
  live.clear()
  globalThis.setInterval = ((fn: any, ms: any, ...a: any[]) => {
    const t = (realSet as any)(fn, ms, ...a); live.set(t, { ms, fn }); return t
  }) as any
  globalThis.clearInterval = ((t: any) => { live.delete(t); return realClear(t) }) as any
})
const closers: Array<() => unknown> = []
afterEach(async () => {
  for (const c of closers.splice(0)) await c()
  await cleanup()
  for (const t of live.keys()) realClear(t)
  globalThis.setInterval = realSet; globalThis.clearInterval = realClear
})
const periods = () => [...live.values()].map(t => t.ms).sort((a, b) => a - b)
// Past the worker's 0-200 ms start stagger. Same process, same timer queue, so
// a stagger set before this sleep has always fired when it returns.
const pastStagger = () => sleep(300)

test('stop() straight after start() leaves no poll timer behind', async () => {
  const q = mk({ pollInterval: 37 })
  q.handle('x', async () => {})
  await q.start()
  await q.stop()
  await pastStagger()
  expect(periods()).toEqual([])
})

test('stop() called while start() is still running leaves the queue stopped, and its cron silent', async () => {
  const file = dbFile()
  let at = new Date('2026-06-01T00:30:00Z')
  const q = mk({ db: file, pollInterval: 37, cronClock: () => at })
  q.handle('hourly', async () => {}, { cron: '0 * * * *', timeZone: 'UTC' })
  const starting = q.start()
  await q.stop()
  await starting
  await pastStagger()
  // An hour later, let whatever is still ticking tick once.
  at = new Date('2026-06-01T01:00:00Z')
  const left = periods()
  for (const t of [...live.values()]) t.fn()
  const d = raw(file)
  const rows = d.query('select name, status from jobs').all()
  d.close()
  expect({ left, rows }).toEqual({ left: [], rows: [] })
})

test('two start() calls at once make one set of timers, and stop() clears them all', async () => {
  const q = mk({ pollInterval: 37 })
  q.handle('x', async () => {})
  await Promise.all([q.start(), q.start()])
  await pastStagger()
  const pollers = periods().filter(ms => ms === 37).length
  await q.stop()
  expect({ pollers, leftAfterStop: periods() }).toEqual({ pollers: 1, leftAfterStop: [] })
})

test('a start() that rejects leaves no timer running, and stop() after a retried start() clears everything', async () => {
  const { createApp } = await junction() as any
  const { createClient } = await litestone() as any
  const db = await createClient({ db: ':memory:', schema: `model Window {\n  id Int @id\n  rule String?\n}\n` })
  const app = createApp({ logLevel: 'silent', config: { port: 0, host: '127.0.0.1' }, db })
  const q = mk({ pollInterval: 37 })
  app.configure(q)
  q.handle('open', async () => {}, { schedules: { model: 'Windo', cron: 'rule' } })
  // The boot that queues work and runs none: the queue is started by hand below.
  await app._startOnce()
  closers.push(() => app.stop(), () => db.$close())
  const own = new Set(live.keys())                    // the app's own timers, not the queue's
  const queueTimers = () => [...live].filter(([t]) => !own.has(t)).map(([, v]) => v.ms)

  await expect(q.start()).rejects.toThrow('no model by that name')
  const leftAfterFailure = queueTimers()

  q.handle('open', async () => {}, { schedules: { model: 'Window', cron: 'rule' } })
  await q.start()
  await pastStagger()
  await q.stop()
  expect({ leftAfterFailure, leftAfterStop: queueTimers() }).toEqual({ leftAfterFailure: [], leftAfterStop: [] })
})

test('start() called while stop() is draining leaves the queue running', async () => {
  const q = mk({ db: dbFile(), drainTimeout: 5000 })
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  let ran = 0
  q.handle('slow', async () => { await gate })
  q.handle('work', async () => { ran++ })
  await q.start()
  const slow = await q.dispatch('slow', {})
  await until(() => q.find(slow)?.status === 'running')

  const stopping = q.stop()
  const starting = q.start()
  release()
  await starting
  await stopping
  const id = await q.dispatch('work', {})
  await until(() => q.find(id)?.status === 'done', 2500).catch(() => {})
  expect({ ran, status: q.find(id)?.status }).toEqual({ ran: 1, status: 'done' })
})
})
