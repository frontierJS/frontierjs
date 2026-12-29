import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TREE, cleanup, dbFile, mk, mkApp, raw, sleep, spawn, until } from './kit.ts'

afterEach(cleanup)

describe('the write that ends a job', () => {
let warn: any, error: any
beforeEach(() => { warn = spyOn(console, 'warn').mockImplementation(() => {}); error = spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(async () => { warn.mockRestore(); error.mockRestore(); await cleanup() })
const logged = () => [...warn.mock.calls, ...error.mock.calls].map((c: any[]) => c.join(' ')).join('\n')
const landed = async (q: any, id: string) => { await until(() => q.find(id)?.status !== 'running', 2000).catch(() => {}); return q.find(id) }

/** Start a queue whose one job waits inside its handler, then let it settle while another connection has the write lock.
 *  No timing: bun:sqlite blocks, so once a sleep has come back the attempt's first write has been tried and refused. */
async function settleUnderLock(q: any, file: string, settle: () => void, opts: any = {}) {
  let go!: () => void, began = false, ran = 0
  const gate = new Promise<void>(r => { go = r })
  q.handle('work', async () => { ran++; if (ran > 1) return; began = true; await gate; settle() }, opts)
  await q.start()
  const id = await q.dispatch('work', {}, { unique: 'k' })
  await until(() => began)
  const other = raw(file)
  other.exec('BEGIN IMMEDIATE')
  go(); await sleep(150)
  other.exec('COMMIT'); other.close()
  return { id, ran: () => ran }
}

test('a finished job is recorded done, and its unique key freed, once a lock in another process lifts (shipped busyTimeout)', async () => {
  const file = dbFile(), release = file + '.release'
  const q = mk({ db: file })   // busyTimeout 5000, the default
  let go!: () => void, began = false
  const gate = new Promise<void>(r => { go = r })
  q.handle('work', async () => { began = true; await gate })
  await q.start()
  const id = await q.dispatch('work', {}, { unique: 'k' })
  await until(() => began)
  const child = spawn(file, `
    import { Database } from 'bun:sqlite'; import { existsSync } from 'node:fs'
    const d = new Database(file); d.exec('PRAGMA busy_timeout = 5000'); d.exec('BEGIN IMMEDIATE'); console.log('held')
    while (!existsSync(file + '.release')) await sleep(20)
    d.exec('COMMIT'); d.close(); console.log('released')`)
  await until(() => child.lines.includes('held'), 8000)
  go(); await sleep(50)        // comes back only after the completion write gave up waiting, about 5 s later
  writeFileSync(release, ''); expect(existsSync(release)).toBe(true)
  await until(() => child.lines.includes('released'), 12000)
  expect((await landed(q, id)).status).toBe('done')
  expect(await q.dispatch('work', {}, { unique: 'k' })).not.toBe(id)
}, 40000)

test('a job that finished does not run a second time after the process stops', async () => {
  const file = dbFile()
  const q = mk({ db: file, busyTimeout: 50 })
  const w = await settleUnderLock(q, file, () => {})
  await landed(q, w.id)
  await q.stop()
  const next = mk({ db: file }); let again = 0, marker = false
  next.handle('work', async () => { again++ })
  next.handle('marker', async () => { marker = true })
  await next.dispatch('marker', {}, { priority: -1 })   // claimed after anything else that is waiting
  await next.start()
  await until(() => marker)
  expect(w.ran() + again).toBe(1)
}, 15000)

test('a failed attempt refused by a lock still reaches the retry ladder and the log', async () => {
  const file = dbFile()
  const q = mk({ db: file, busyTimeout: 50 })
  const w = await settleUnderLock(q, file, () => { throw new Error('smtp down') }, { retryDelay: [60_000] })
  const row = await landed(q, w.id)
  expect({ status: row.status, error: row.error, attempts: row.attempts }).toEqual({ status: 'pending', error: 'smtp down', attempts: 1 })
  expect(logged()).toContain('smtp down')
}, 15000)

test('a last attempt refused by a lock still ends dead with its error', async () => {
  const file = dbFile()
  const q = mk({ db: file, busyTimeout: 50 })
  const w = await settleUnderLock(q, file, () => { throw new Error('smtp down') }, { maxAttempts: 1 })
  const row = await landed(q, w.id)
  expect({ status: row.status, error: row.error }).toEqual({ status: 'dead', error: 'smtp down' })
  expect(logged()).toContain('smtp down')
}, 15000)

test('a retryDelay that is not a number is refused by name, or at least never strands the job', async () => {
  const q = mk()
  try { q.handle('work', async () => { throw new Error('smtp down') }, { retryDelay: ['5s'] }) }
  catch (e: any) { expect(e.message).toContain('retryDelay'); return }
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => q.find(id).attempts === 1)
  expect((await landed(q, id)).status).not.toBe('running')
}, 15000)

test('an error whose message is not a string is recorded like any other failure', async () => {
  const q = mk()
  q.handle('work', async () => { throw Object.assign(new Error('x'), { message: { code: 1 } }) }, { maxAttempts: 1 })
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => q.find(id).attempts === 1)
  const row = await landed(q, id)
  expect(row.status).toBe('dead')
  expect(typeof row.error).toBe('string')
  expect(logged()).toContain(id)
}, 15000)
})

describe('a replaced attempt', () => {
const gate = () => { let open!: () => void; const p = new Promise<void>(r => { open = r }); return { p, open } }
// Resolves early if the bad thing happens, else after ms: the bad thing is asserted by the caller.
const watch = async (bad: () => boolean, ms = 400) => { const end = Date.now() + ms; while (!bad() && Date.now() < end) await sleep(5) }

test('cancel() then retry() of a running job: the old attempt finishing does not mark the new one done, and the new one\'s failure is kept', async () => {
  const q = mk({ queues: { default: { concurrency: 2 } } })
  const g1 = gate(), g2 = gate(); let runs = 0, over = 0
  q.handle('work', async () => {
    const run = ++runs
    try {
      if (run === 1) { await g1.p; return }
      await g2.p; throw new Error('second attempt failed')
    } finally { over++ }
  }, { maxAttempts: 1 })
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => runs === 1)
  expect(await q.cancel(id)).toBe(true)
  expect(await q.retry(id)).toBe(true)
  await until(() => runs === 2)
  g1.open(); await until(() => over === 1); await watch(() => q.find(id).status !== 'running', 150)
  const during = q.find(id).status
  g2.open(); await until(() => over === 2); await until(() => q.find(id).status !== 'running')
  expect({ during, after: q.find(id).status, error: q.find(id).error })
    .toEqual({ during: 'running', after: 'dead', error: 'second attempt failed' })
}, 10_000)

test('the old attempt\'s abort error does not mark the retried attempt dead (maxAttempts 1)', async () => {
  const q = mk({ queues: { default: { concurrency: 2 } } })
  const g1 = gate(), g2 = gate(); let runs = 0, over = 0
  q.handle('work', async (ctx: any) => {
    const run = ++runs
    try {
      if (run === 1) { await g1.p; ctx.signal.throwIfAborted(); return }   // cleans up, then honours the signal
      await g2.p
    } finally { over++ }
  }, { maxAttempts: 1 })
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => runs === 1)
  await q.cancel(id); await q.retry(id)
  await until(() => runs === 2)
  g1.open(); await until(() => over === 1); await watch(() => q.find(id).status !== 'running', 150)
  g2.open(); await until(() => over === 2); await until(() => q.find(id).status !== 'running')
  expect({ status: q.find(id).status, error: q.find(id).error }).toEqual({ status: 'done', error: null })
}, 10_000)

test('the old attempt\'s abort error does not start a third run beside the retried one (retries left)', async () => {
  const q = mk({ queues: { default: { concurrency: 2 } } })
  const g1 = gate(), g2 = gate(); let runs = 0, now = 0, over = 0, beside = 0
  q.handle('work', async (ctx: any) => {
    const run = ++runs; now++
    if (run > 2) beside = Math.max(beside, now)
    try {
      if (run === 1) { await g1.p; ctx.signal.throwIfAborted(); return }
      await g2.p
    } finally { now--; over++ }
  }, { maxAttempts: 3, retryDelay: [1] })
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => runs === 1)
  await q.cancel(id); await q.retry(id)
  await until(() => runs === 2)
  g1.open(); await until(() => over === 1); await watch(() => runs > 2)
  g2.open(); await until(() => now === 0); await until(() => q.find(id).status === 'done')
  expect({ runs, beside }).toEqual({ runs: 2, beside: 0 })
}, 10_000)

test('ctx.progress() from an attempt that timed out does not write onto the retry that replaced it', async () => {
  const q = mk(); const second = gate(), late = gate(); let runs = 0; let seen: any = null
  q.handle('work', async (ctx: any) => {
    if (++runs === 1) { await second.p; ctx.progress(0.9); late.open(); return }   // abandoned at its timeout, still running
    if (runs > 2) return
    ctx.progress(0.1); second.open(); await late.p
    seen = q.find(ctx.id).progress
  }, { timeout: 500, retryDelay: [1], maxAttempts: 3 })
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => q.find(id).status === 'done', 8000)
  expect(seen).toBe(0.1)
}, 10_000)

// This process blocks its loop until the OTHER process (which has no handler) reclaims its row, then goes on.
// It blocks from its first line, or after one await; the worker claims the row back on a different path in each.
async function blocked(honours: boolean, awaitsFirst: boolean) {
  const file = dbFile()
  const g1 = gate(), g2 = gate(); let runs = 0, over = 0, now = 0, beside = 0, reclaimed = false, told = false
  const q = mk({ db: file, heartbeat: 50, lease: 800, queues: { default: { concurrency: 2 } } })
  const d = raw(file)
  q.handle('work', async (ctx: any) => {
    const run = ++runs; now++
    if (run > 2) beside = Math.max(beside, now)
    try {
      if (run === 1) {
        if (awaitsFirst) await sleep(1)
        const end = Date.now() + 8000
        while (Date.now() < end && !reclaimed) {
          Bun.sleepSync(20)
          reclaimed = (d.query('select status from jobs where id = ?').get(ctx.id) as any).status === 'pending'
        }
        await g1.p
        told = ctx.signal.aborted
        if (honours) ctx.signal.throwIfAborted()
        return
      }
      await g2.p
    } finally { now--; over++ }
  }, { maxAttempts: 5, retryDelay: [1] })
  const child = spawn(file, `
    const q = C.caravan({ db: file, pollInterval: 10, heartbeat: 50, lease: 800 })
    await q.start(); console.log('up'); await sleep(60000)`)
  await until(() => child.lines.includes('up'), 8000)
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => runs === 2, 12_000, 'the reclaimed row to run again here')
  expect(reclaimed).toBe(true)
  g1.open(); await until(() => over === 1)
  await watch(() => runs > 2 || q.find(id).status === 'done')
  const row = q.find(id), during = { status: row.status, attempts: row.attempts, runs }
  g2.open(); await until(() => now === 0); await until(() => q.find(id).status === 'done')
  d.close()
  return { during, runs, beside, told }
}

const right = { during: { status: 'running', attempts: 2, runs: 2 }, runs: 2, beside: 0, told: true }

test('a row reclaimed while its handler blocked, and claimed back here: the first run returning does not mark the second done', async () => {
  expect(await blocked(false, false)).toEqual(right)
}, 25_000)

test('the same, where the first run honours ctx.signal: no third run starts beside the second', async () => {
  expect(await blocked(true, true)).toEqual(right)
}, 25_000)
})

describe('a replaced attempt — its slot', () => {
// In-flight attempts are tracked by JOB id. A cancelled job that is retried while its first
// handler is still winding down has two live attempts under one id, and the first one to end
// erases the second one's slot and abort controller.

type Attempt = { signal: AbortSignal; end: () => void; ended: boolean }
let live: Attempt[] = []
// End every handler first: a fixed stop() waits for them.
afterEach(async () => { for (const a of live) a.end(); live = []; await cleanup() })

/** cancel() + retry() a running job whose handler ignores the signal: two live attempts of one job. */
async function twoAttempts(o: any = {}) {
  const q = mk({ queues: { default: { concurrency: 2 } }, drainTimeout: 4000, ...o })
  const runs: Attempt[] = []
  q.handle('work', (ctx: any) => new Promise<void>(done => {
    const a: Attempt = { signal: ctx.signal, ended: false, end: () => { a.ended = true; done() } }
    runs.push(a); live.push(a)
  }))
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => runs.length === 1, 4000, 'attempt 1 to start')
  expect(await q.cancel(id)).toBe(true)
  expect(await q.retry(id)).toBe(true)
  await until(() => runs.length === 2, 4000, 'attempt 2 to start')
  return { q, id, runs }
}

test('stop() waits for the running second attempt after the first one has ended', async () => {
  const { q, runs } = await twoAttempts()
  runs[0].end()
  await sleep(50)
  const stopping = q.stop()
  setTimeout(() => runs[1].end(), 700)
  await stopping
  expect(runs[1].ended).toBe(true)   // base: stop() is back at once, handler 2 still running on a closed database
}, 10_000)

test('an attempt abandoned past the drain deadline is told so through ctx.signal', async () => {
  const { q, runs } = await twoAttempts({ drainTimeout: 200 })
  runs[0].end()
  await sleep(50)
  await q.stop()
  expect(runs[1].ended).toBe(false)
  expect(runs[1].signal.aborted).toBe(true)
}, 10_000)

test('cancel() aborts the running second attempt after the first one has ended', async () => {
  // Another connection holds the write lock while attempt 1 ends, so its completion write lands nowhere
  // and the row is still 'running' for attempt 2: what is left to see is only the worker's bookkeeping.
  const file = dbFile()
  const { q, id, runs } = await twoAttempts({ db: file, busyTimeout: 0 })
  const lock = raw(file)
  lock.exec('BEGIN IMMEDIATE')
  runs[0].end()
  await sleep(50)
  lock.exec('ROLLBACK'); lock.close()
  expect(q.find(id).status).toBe('running')
  expect(runs[1].signal.aborted).toBe(false)
  expect(await q.cancel(id)).toBe(true)
  expect(runs[1].signal.aborted).toBe(true)
}, 10_000)

test('two live attempts of one job take two of the queue\'s two slots', async () => {
  const { q, runs } = await twoAttempts()
  await q.dispatch('work', {})
  const end = Date.now() + 1000
  while (runs.length < 3 && Date.now() < end) await sleep(10)
  expect(runs.filter(r => !r.ended).length).toBe(2)   // base: 3 handlers at once at concurrency 2
}, 10_000)
})

describe('an attempt cut off by stop()', () => {
// A handler that stops when ctx.signal says so, as types.ts asks, must not lose its job to the shutdown.

const rows = (file: string) => {
  const d = raw(file)
  try { return d.query('select name, status, error from jobs order by name').all() as any[] } finally { d.close() }
}
/** The next deploy's process: same file, a handler that works. Returns the names it ran. */
async function nextInstance(file: string, names: string[]) {
  const ran: string[] = []
  const q = mk({ db: file, heartbeat: 50, lease: 400, queues: { mail: {}, sync: {} } })
  for (const n of names) q.handle(n, async () => { ran.push(n) }, { queue: n === 'pull' ? 'sync' : 'mail', maxAttempts: 1 })
  await q.start()
  await until(() => names.every(n => ran.includes(n)), 5000, `the next instance to run ${names}, rows: ${JSON.stringify(rows(file))}`)
  await until(() => rows(file).every(r => r.status === 'done'))
  return ran.sort()
}

test('a one-attempt job cut off by stop() is run by the next instance, not dead', async () => {
  const file = dbFile(); let began = false
  const q = mk({ db: file })
  q.handle('send', (ctx: any) => new Promise<void>((_, reject) => {
    began = true
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason))
  }), { queue: 'mail', maxAttempts: 1 })
  await q.start(); await q.dispatch('send', {})
  await until(() => began)
  await q.stop()
  expect(rows(file).map(r => r.status)).not.toContain('dead')
  expect(await nextInstance(file, ['send'])).toEqual(['send'])
}, 12000)

test('in a Junction app with two busy queues, jobs reading a slow reply with ctx.signal survive app.stop()', async () => {
  // Headers and one chunk arrive, the rest never does.
  const slow = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(10)) } })) })
  try {
    const file = dbFile(); let began = 0
    const read = async (ctx: any) => {
      const r = await fetch(`http://127.0.0.1:${slow.port}/`, { signal: ctx.signal })
      began++
      await r.text()
    }
    const { app, jobs } = await mkApp({ caravan: { db: file }, setup: (_: any, j: any) => {
      j.handle('send', read, { queue: 'mail', maxAttempts: 1 })
      j.handle('pull', read, { queue: 'sync', maxAttempts: 1 })
    } })
    await jobs.dispatch('send', {}); await jobs.dispatch('pull', {})
    await until(() => began === 2)
    await app.stop()
    expect(rows(file).map(r => r.status)).not.toContain('dead')
    expect(await nextInstance(file, ['pull', 'send'])).toEqual(['pull', 'send'])
  } finally { slow.stop(true) }
}, 15000)

test('with attempts left, the shutdown is not stored as an error and does not wait out the retry ladder', async () => {
  const file = dbFile(); let began = false
  const q = mk({ db: file })
  q.handle('send', (ctx: any) => new Promise<void>((_, reject) => {
    began = true
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason))
  }), { queue: 'mail' })   // the defaults: 3 attempts, first retry after a minute
  await q.start(); await q.dispatch('send', {})
  await until(() => began)
  await q.stop()
  expect(rows(file)[0].error).toBeNull()
  expect(await nextInstance(file, ['send'])).toEqual(['send'])
}, 12000)
})

describe('a person missing inside the handler', () => {
// Person 5 exists, person 99 was deleted, 7 is a bot, and the app has its own system principal.
const boot = () => mkApp({
  users: { '99': null, '7': { userType: 'bot' } },
  app: { system: { id: 'system', userType: 'service', role: 'system', authMethod: 'created' } },
})
const ended = (jobs: any, id: string) =>
  until(() => { const j = jobs.find(id); return ['done', 'dead'].includes(j?.status) && j })

test("a handler that acts for a deleted person is not run a second time as the system, when the job's own actor exists", async () => {
  const { app, jobs } = await boot()
  const ranAs: unknown[] = []
  jobs.handle('digest', async (ctx: any) => {
    ranAs.push(ctx.user.id)
    await ctx.app.runAs('99', async () => {})   // somebody else, who is gone
  }, { onMissingActor: 'system', maxAttempts: 1 })
  const job = await ended(jobs, await jobs.dispatch('digest', {}, { actor: '5' }))
  expect(ranAs).toEqual(['5'])                  // one attempt, one run, as the person who asked
  expect(job).toMatchObject({ status: 'dead', attempts: 1 })
  expect(job.error).toContain("'99'")
}, 10_000)

// The first attempt meets a person who is not there; the second does not. The job should end done.
const flaky = (ctx: any) => ctx.attempts === 1 ? ctx.app.runAs('99', async () => {}) : undefined

test("a person missing inside the handler is an ordinary failure and is retried, when the job's own actor exists", async () => {
  const { jobs } = await boot()
  jobs.handle('digest', flaky, { maxAttempts: 3, retryDelay: [10] })
  const job = await ended(jobs, await jobs.dispatch('digest', {}, { actor: '5' }))
  expect(job).toMatchObject({ status: 'done', attempts: 2 })
}, 10_000)

test("the same for a job nobody asked for (actor null, as every cron fire is)", async () => {
  const { jobs } = await boot()
  jobs.handle('nightly', flaky, { maxAttempts: 3, retryDelay: [10] })
  const job = await ended(jobs, await jobs.dispatch('nightly', {}))
  expect(job).toMatchObject({ status: 'done', attempts: 2 })
}, 10_000)

test("the same for a job a bot queued for a person, both of whom exist", async () => {
  const { app, jobs } = await boot()
  jobs.handle('digest', flaky, { maxAttempts: 3, retryDelay: [10] })
  const job = await ended(jobs, await app.runAs('5', { delegate: '7' }, () => jobs.dispatch('digest', {})))
  expect(job).toMatchObject({ status: 'done', attempts: 2 })
}, 10_000)

test("the stored error names the person who was missing, not the job's own actor", async () => {
  const { jobs } = await boot()
  jobs.handle('digest', async (ctx: any) => { await ctx.app.runAs('99', async () => {}) }, { maxAttempts: 1 })
  const job = await ended(jobs, await jobs.dispatch('digest', {}, { actor: '5' }))
  expect(job.error).toContain("'99'")
  expect(job.error).not.toContain("its actor '5'")
}, 10_000)
})

describe('an absurd retryAfterMs', () => {
const KIT = import.meta.dir + '/kit.ts' // absolute: the child script runs from a temporary folder

// Real OS processes, because the harm is that the process ends. The body runs
// un-awaited: Bun ends a process on an unhandled rejection only once its entry
// module has finished loading, which is how every real app and worker runs.
async function runs(boot: string) {
  const file  = dbFile()
  const child = spawn(file, `
    const limited = async () => {
      throw Object.assign(new Error('429'), { retryAfterMs: 99999999999999000 })
    }
    const wire = (q) => {
      q.handle('limited', limited, { maxAttempts: 3, retryDelay: [60_000] })
      q.handle('bystander', async () => {})
    }
    const settled = async (ok) => { for (let i = 0; i < 1500 && !ok(); i++) await sleep(5) }
    async function main() {
      ${boot}
      const id = await q.dispatch('limited', {})
      await settled(() => q.find(id).error !== null)
      await sleep(200)
      const other = await q.dispatch('bystander', {})
      await settled(() => q.find(other).status === 'done')
      console.log('bystander ' + q.find(other).status)
      process.exit(0)
    }
    void main()`)
  const code = await child.exited
  const d    = raw(file)
  const row  = d.query(`SELECT status, attempts, error, run_at FROM jobs WHERE name = 'limited'`).get() as any
  d.close()

  expect({ code, bystander: child.lines.filter(l => l.startsWith('bystander')), thrown: child.errs.filter(l => l.includes('RangeError')) })
    .toEqual({ code: 0, bystander: ['bystander done'], thrown: [] })
  // One counted attempt, waiting for a moment that exists.
  expect(row).toMatchObject({ status: 'pending', attempts: 1, error: '429' })
  expect(Number.isNaN(new Date(row.run_at).getTime())).toBe(false)
}

test('a job that throws a retryAfterMs no Date can hold does not end a standalone worker process', async () => {
  await runs(`
      Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('ok') })
      const q = C.caravan({ db: file, pollInterval: 10 })
      wire(q)
      await q.start()`)
}, 20_000)

test('nor a Junction app, whose other jobs and requests go on being served', async () => {
  await runs(`
      const { mkApp } = await import(${JSON.stringify(KIT)})
      const { jobs: q } = await mkApp({ caravan: { db: file }, setup: (_, j) => wire(j) })`)
}, 20_000)
})

describe('a timeout longer than a timer holds', () => {
// A 150 ms job, run under a bound far longer than that. It must finish once, on
// its first attempt, with its signal never aborted.
async function run(handle: any, queues: any = {}) {
  const q = mk({ queues })
  let began = 0, aborted = 0
  q.handle('work', async (ctx: any) => {
    began++
    await sleep(150)
    if (ctx.signal.aborted) aborted++
  }, { maxAttempts: 2, retryDelay: [10], ...handle })
  await q.start()
  const id = await q.dispatch('work', {})
  await until(() => ['done', 'dead'].includes(q.find(id)?.status), 8000, 'the job to end')
  const { status, attempts, error } = q.find(id)
  return { status, attempts, error, began, aborted }
}
const once = { status: 'done', attempts: 1, error: null, began: 1, aborted: 0 }

test('a job with a 30-day timeout that takes 150 ms succeeds on its first attempt', async () => {
  expect(await run({ timeout: 30 * 86_400_000 })).toEqual(once)
}, 15_000)

test("timeout Infinity on a handler lifts its queue's own bound", async () => {
  expect(await run({ queue: 'solo', timeout: Infinity }, { solo: { concurrency: 1, timeout: 60_000 } })).toEqual(once)
}, 15_000)

test('a 30-day timeout set on the queue does not fail its jobs at once', async () => {
  expect(await run({ queue: 'solo' }, { solo: { concurrency: 1, timeout: 30 * 86_400_000 } })).toEqual(once)
}, 15_000)
})

describe('a fault that says not to retry', async () => {
const { fault } = await import(join(TREE, 'toolbelt/src/fault/fault.js'))

test("a job whose error carries the framework's fault object saying not retryable runs once", async () => {
  const q = mk(); const runs = { charge: 0, fetch: 0 }
  // The request left and nobody knows whether it was applied: toolbelt answers retryable: false.
  const lost = fault('server_error', { indeterminate: true })
  expect(lost).toEqual({ kind: 'server_error', retryable: false, indeterminate: true })
  q.handle('charge', async () => {
    runs.charge++
    throw Object.assign(new Error('upstream 500 on an unkeyed POST'), { fault: lost })
  }, { maxAttempts: 3, retryDelay: [10] })
  // The control beside it: a fault that IS retryable still climbs the ladder.
  q.handle('fetch', async () => {
    runs.fetch++
    throw Object.assign(new Error('upstream 503'), { fault: fault('unavailable') })
  }, { maxAttempts: 3, retryDelay: [10] })
  await q.start()
  const charge = await q.dispatch('charge', {}), fetch = await q.dispatch('fetch', {})
  await until(() => q.find(charge)?.status === 'dead' && q.find(fetch)?.status === 'dead', 8000, 'both jobs dead')
  expect(runs.fetch).toBe(3)
  expect(runs.charge).toBe(1)
  expect(q.find(charge).attempts).toBe(1)
}, 12000)
})

describe('a failure nothing can print', () => {
  test('a thrown value with no text form ends the attempt like any other', async () => {
    const q = mk()
    q.handle('odd', async () => { throw Object.create(null) }, { maxAttempts: 1 })
    q.handle('fine', async () => {})
    await q.start()
    const odd = await q.dispatch('odd', {}), fine = await q.dispatch('fine', {})
    await until(() => q.find(odd).status === 'dead' && q.find(fine).status === 'done')
    expect(q.find(odd).error).toMatch(/no text form/)
  })

  test('a retryDelay past the last date is refused where it is stated, and a long one is not', () => {
    const q = mk()
    for (const step of [1e20, 8.64e15, Infinity, NaN])
      expect(() => q.handle('j', async () => {}, { retryDelay: [step] })).toThrow(/job "j": retryDelay/)
    q.handle('j', async () => {}, { retryDelay: [365 * 86_400_000] })
  })
})
