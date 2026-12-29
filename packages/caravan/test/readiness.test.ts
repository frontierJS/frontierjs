import { describe, test, expect, afterEach } from 'bun:test'
import { mkApp, junction, http, dbFile, raw, sleep, spawn, until, cleanup } from './kit.ts'
afterEach(cleanup)

// GET /health is the readiness probe: 200 keeps the app in the load balancer, 503 takes it out.
const { health: healthPlugin }: any = await junction()
const ready = (o: any) => mkApp({ ...o, setup: (app: any, j: any) => { app.configure(healthPlugin()); o.setup(app, j) } })
const health = (port: number) => http(port, 'GET', '/health').then(r => r.status)

test('an idle app whose only job says timeout: 0 (no bound) is ready', async () => {
  const { port, jobs } = await ready({
    // timeout: 0 is how one handler opts out of its queue's default bound.
    caravan: { queues: { default: { timeout: 60_000 } } },
    setup: (_: any, j: any) => j.handle('export', async () => {}, { timeout: 0 }),
  })
  // Nothing has ever been dispatched.
  expect(jobs.stats().total.running).toBe(0)
  expect(await health(port)).toBe(200)
}, 15_000)

test('one replica crashing mid-job does not make the other replicas unready', async () => {
  const file = dbFile()
  const TIMEOUT = 1500
  // Default heartbeat and lease (5s / 30s) on every process, and the only job is bounded.
  const child = spawn(file, `
    const q = C.caravan({ db: file, pollInterval: 10 })
    q.handle('mail', async () => { console.log('began'); await sleep(60000) }, { timeout: ${TIMEOUT} })
    await q.start(); await q.dispatch('mail', {})`)
  await until(() => child.lines.includes('began'), 10_000, 'the child to begin its job')
  child.proc.kill('SIGKILL'); await child.exited

  const replica = () => ready({
    caravan: { db: file },
    setup: (_: any, j: any) => j.handle('mail', async () => {}, { timeout: TIMEOUT }),
  })
  const a = await replica()
  const d = raw(file)
  const row = () => d.query('select status, started_at from jobs').get() as any
  // The dead process's row waits for its lease, well past twice the timeout.
  await until(() => Date.now() - row().started_at > TIMEOUT * 2 + 200, 10_000, 'the row to age')
  const survivor = await health(a.port)
  // A process started now, as an orchestrator would replace the dead one.
  const b = await replica()
  const replacement = await health(b.port)
  expect(row().status).toBe('running')   // still the crashed process's; nobody has reclaimed it
  d.close()
  expect({ survivor, replacement }).toEqual({ survivor: 200, replacement: 200 })
}, 30_000)

// Each running job is graded against its own timeout, and only by the instance
// that holds it: a long job nobody bounded is not a fault, and a fault in one
// process is not a reason to take its siblings out too.
describe('which job fails the probe', () => {
  const never = () => new Promise<void>(() => {})

  test('a long job with no timeout does not, whatever another job declares', async () => {
    const { port, jobs } = await ready({ setup: (_: any, j: any) => {
      j.handle('quick', async () => {}, { timeout: 30 })
      j.handle('export', never)
    } })
    await jobs.dispatch('export', {})
    await until(() => (jobs.stats().total.oldestRunningMs ?? 0) > 200)
    expect(await health(port)).toBe(200)
  })

  test('nor does a job inside its own longer bound', async () => {
    const { port, jobs } = await ready({ setup: (_: any, j: any) => {
      j.handle('quick', async () => {}, { timeout: 30 })
      j.handle('export', never, { timeout: 60_000 })
    } })
    await jobs.dispatch('export', {})
    await until(() => (jobs.stats().total.oldestRunningMs ?? 0) > 200)
    expect(await health(port)).toBe(200)
  })

  // A bounded attempt leaves 'running' at its timeout, so one that has not is
  // one whose outcome the database keeps refusing.
  test('one past twice its own timeout does, in the process running it and in no other', async () => {
    const file = dbFile()
    const boot = () => ready({ caravan: { db: file, busyTimeout: 20 }, setup: (_: any, j: any) => j.handle('mail', never, { timeout: 150, maxAttempts: 1 }) })
    const a = await boot()
    await a.jobs.dispatch('mail', {})
    await until(() => a.jobs.stats().total.running === 1)
    expect(await health(a.port)).toBe(200)

    const b = await boot()
    const lock = raw(file)
    lock.exec('BEGIN IMMEDIATE')
    await sleep(500)
    const during = { a: await health(a.port), b: await health(b.port) }
    lock.exec('COMMIT'); lock.close()
    expect(during).toEqual({ a: 503, b: 200 })

    await until(() => a.jobs.stats().total.dead === 1)
    expect(await health(a.port)).toBe(200)
  }, 15_000)
})
