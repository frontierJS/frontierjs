import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { cleanup, dbFile, http, mk, mkApp, raw, spawn, until } from './kit.ts'

afterEach(cleanup)

describe('a backlog of quick jobs', () => {
// How many jobs had finished each time the event loop came round, while some were still to run.
async function turnsDuring(q: any, total: number, ran: () => number): Promise<number> {
  let turns = 0
  const timer = setInterval(() => { if (ran() > 0 && ran() < total) turns++ }, 1)
  try { await q.start(); await until(() => ran() === total, 15_000, 'the backlog') }
  finally { clearInterval(timer) }
  return turns
}

for (const concurrency of [1, 2, 10])
  test(`timers fire while a backlog of quick async jobs drains (concurrency ${concurrency})`, async () => {
    const q = mk({ queues: { default: { concurrency } } }); let ran = 0
    q.handle('noop', async () => { ran++ })
    await q.dispatchMany('noop', Array.from({ length: 3000 }, (_, i) => ({ i })))
    // Thousands of jobs take far longer than a few 1ms timers.
    expect(await turnsDuring(q, 3000, () => ran)).toBeGreaterThan(2)
  }, 20_000)

test('a job that reads SQLite lets the app answer a request before the backlog is done', async () => {
  const app = new Database(':memory:')
  const N = 1500; let ran = 0, ranWhenAnswered = -1, asked: Promise<void> | null = null, port = 0
  const made = await mkApp({ caravan: { queues: { default: {} } }, setup: (_: any, j: any) => j.handle('report', async () => {
    // The first job is where a request arrives; it is sent, not awaited.
    asked ??= http(port, 'GET', '/jobs?limit=1').then(r => { expect(r.status).toBe(200); ranWhenAnswered = ran })
    app.query('with recursive c(x) as (select 1 union all select x+1 from c where x < 5000) select sum(x) s from c').get()
    ran++
  }) })
  port = made.port
  await made.jobs.dispatchMany('report', Array.from({ length: N }, (_, i) => ({ i })))
  await until(() => ran === N, 15_000, 'the backlog')
  await until(() => ranWhenAnswered >= 0, 5_000, 'the answer')
  await asked
  expect(ranWhenAnswered).toBeLessThan(N)
}, 25_000)

// 20ms of work a job: no handler comes near the 1000ms lease.
const WORK = `q.handle('work', async (ctx) => {
  const end = Date.now() + 20; while (Date.now() < end) {}
  console.log('ran ' + ctx.data.i)
})`

test('a worker with a backlog of 20ms jobs keeps its lease, so no job runs twice', async () => {
  const file = dbFile(), N = 150
  // The other instance only dispatches, like a web process. Its sweep releases rows of owners gone quiet.
  const web = mk({ db: file, heartbeat: 100, lease: 1000 })
  await web.start()
  await web.dispatchMany('work', Array.from({ length: N }, (_, i) => ({ i })))
  const child = spawn(file, `
    const q = C.caravan({ db: file, pollInterval: 10, heartbeat: 100, lease: 1000 })
    ${WORK}
    await q.start()`)
  const d = raw(file)
  await until(() => (d.query(`select count(*) n from jobs where status = 'done'`).get() as any).n === N, 15_000, 'the backlog')
  const twice = d.query('select count(*) n from jobs where attempts > 1').get()
  d.close(); child.proc.kill('SIGKILL'); await child.exited
  expect(twice).toEqual({ n: 0 })
  expect(child.lines.filter(l => l.startsWith('ran ')).length).toBe(N)
}, 25_000)

test('SIGTERM stops a worker with a backlog before the backlog is finished', async () => {
  const file = dbFile(), N = 200
  const seed = mk({ db: file })
  seed.dispatchMany('work', Array.from({ length: N }, (_, i) => ({ i })))
  const child = spawn(file, `
    const q = C.caravan({ db: file, pollInterval: 10 })
    process.on('SIGTERM', async () => { await q.stop(); process.exit(0) })
    ${WORK}
    await q.start()`)
  await until(() => child.lines.some(l => l.startsWith('ran ')), 10_000, 'the first job')
  child.proc.kill('SIGTERM')
  await child.exited
  const d = raw(file)
  const left = (d.query(`select count(*) n from jobs where status = 'pending'`).get() as any).n
  d.close()
  expect(left).toBeGreaterThan(0)
}, 25_000)
})
