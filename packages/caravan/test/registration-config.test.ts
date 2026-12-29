import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { C, TREE, cleanup, dbFile, http, junction, mk, mkApp, sleep, spawn, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('a job moved to a running queue', () => {
test('a job moved to another queue that is already running is run there', async () => {
  const q = mk({ queues: { a: {}, b: {} } })
  const ran: string[] = []
  q.handle('other', async () => { ran.push('other') }, { queue: 'b' })
  q.handle('w', async () => { ran.push('old w') }, { queue: 'a' })
  await q.start()
  // Queue b's worker is live and has claimed at least once.
  await q.dispatch('other', {})
  await until(() => ran.includes('other'))

  q.handle('w', async () => { ran.push('new w') }, { queue: 'b' })
  const id = await q.dispatch('w', {})
  expect(q.find(id).queue).toBe('b')
  await until(() => q.find(id).status === 'done', 3000, `job 'w' to run on queue b (status ${q.find(id).status}, stranded ${q.stats().queues.b.stranded})`)
  expect(ran).toEqual(['other', 'new w'])
}, 15000)
})

describe('job files that cannot be read', () => {
const KIT = import.meta.dir + '/kit.ts' // absolute: the child script runs from a temporary folder
const job = (spec = '') =>
  `import { defineJob } from ${JSON.stringify(join(TREE, 'caravan/src/index.ts'))}\n` +
  `export default defineJob({ ${spec} handler: async () => { console.log('RAN') } })\n`

// The app runs in a process that is not root, because root can read a mode 000 folder.
test('one folder the app may not open does not unregister the jobs in every other folder', async () => {
  const root = tmp()
  chmodSync(root, 0o755)
  mkdirSync(join(root, 'domain'))
  mkdirSync(join(root, 'pgdata'))
  writeFileSync(join(root, 'domain/send-email.job.ts'), job())
  chmodSync(join(root, 'pgdata'), 0o000)
  try {
    const child = spawn('', `
      import { mkApp, until } from ${JSON.stringify(KIT)}
      import { readdirSync } from 'node:fs'
      const root = ${JSON.stringify(root)}
      if (process.geteuid() === 0) process.seteuid(65534)
      try { readdirSync(root + '/pgdata'); console.log('SETUP readable') } catch (e) { console.log('SETUP ' + e.code) }
      const { jobs } = await mkApp({ app: { root } })
      console.log('JOBS ' + JSON.stringify(jobs.registrations().map(r => r.name)))
      const id = await jobs.dispatch('send-email', {})
      await until(() => jobs.find(id).status === 'done', 3000).catch(() => {})
      console.log('STATUS ' + jobs.find(id).status)
      process.exit(0)
    `)
    const timer = setTimeout(() => child.proc.kill('SIGKILL'), 15_000)
    await child.exited
    clearTimeout(timer)
    const said = [...child.lines, ...child.errs].join('\n')

    expect(said).toContain('SETUP EACCES')
    expect(said).toContain('JOBS ["send-email"]')
    expect(said).toContain('STATUS done')
    // and the folder that was stepped over is named
    expect(said).toMatch(/\[Caravan\].*pgdata/)
  } finally {
    chmodSync(join(root, 'pgdata'), 0o755)
  }
}, 20_000)

test('a queue whose job files were refused at boot refuses again, rather than starting without them', async () => {
  const root = tmp()
  writeFileSync(join(root, 'charge-card.job.ts'), job(`name: 'chrage-card',`))
  writeFileSync(join(root, 'send-email.job.ts'), job())
  writeFileSync(join(root, 'send-report.job.ts'), job())

  const queue = mk()
  await expect(queue.boot({ root })).rejects.toThrow(/does not match the file name/)
  await queue.shutdown({ root })

  // Same files, same defect: the second attempt must not answer that all is well.
  await expect(queue.boot({ root })).rejects.toThrow(/does not match the file name/)
  await expect(queue.start()).rejects.toThrow(/does not match the file name/)
}, 10_000)
})

describe('a queue timeout from the config file', () => {
const started: any[] = []
afterEach(async () => {
  for (const a of started.splice(0)) await a.stop?.().catch(() => {})
  await cleanup()
})

/** A real Junction app on disk whose config/junction.config.js states the queue's timeout. */
async function appWithConfigFile(caravanSection: string, register: (jobs: any) => void, o: any = {}) {
  const J: any = await junction()
  const dir = tmp()
  mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'config'))
  writeFileSync(join(dir, 'config', 'junction.config.js'), `export default { caravan: ${caravanSection} }\n`)
  const app = J.createApp({ logLevel: 'silent', root: join(dir, 'src'), config: { port: 0, host: '127.0.0.1' } })
  const jobs = C.caravan({ db: ':memory:', pollInterval: 10, drainTimeout: 100, ...o })
  app.configure(jobs)
  register(jobs)          // module scope: the app has not started, so the file is not loaded yet
  started.push(app)
  await app.start()
  return jobs
}

test('a queue timeout in junction.config.js bounds a handler registered with handle() before the app starts', async () => {
  let release = () => {}
  const hang = new Promise<void>(r => { release = r })
  const jobs = await appWithConfigFile(`{ queues: { default: { concurrency: 2, timeout: 50 } } }`, j => {
    j.handle('stuck', () => hang, { maxAttempts: 1 })
    j.handle('own', async () => {}, { timeout: 9000 })
  })
  try {
    const id = await jobs.dispatch('stuck', {})
    await until(() => jobs.find(id).status === 'running' || jobs.find(id).status === 'dead')
    // 50 ms is the bound; give it up to 3 s before calling the job unbounded.
    const end = Date.now() + 3000
    while (jobs.find(id).status === 'running' && Date.now() < end) await sleep(20)

    expect({
      status:   jobs.find(id).status,
      reported: Object.fromEntries(jobs.registrations().map((r: any) => [r.name, r.timeout])),
    }).toEqual({
      status:   'dead',
      reported: { stuck: 50, own: 9000 },
    })
    expect(jobs.find(id).error).toContain('timeout')
  } finally { release() }
}, 15000)
})

describe('option values that are refused', () => {
// Each option is either honoured or refused by name. Nothing here says which: a value
// silently turned into its opposite is the bug. TREE picks the tree.

/** The error naming the option if `fn` refused it, null if it was accepted. Any other error is thrown on. */
async function refusal(option: string, fn: () => any): Promise<string | null> {
  try { await fn(); return null } catch (e: any) {
    if (new RegExp(option, 'i').test(e?.message ?? '')) return e.message
    throw e
  }
}
/** What `pragma` reads on the connection the queue itself opened (both are per connection). */
async function pragmaOf(pragma: string, q: any): Promise<number> {
  const exec = Database.prototype.exec
  let conn: any
  Database.prototype.exec = function (this: any, ...a: any[]) { conn ??= this; return (exec as any).apply(this, a) } as any
  try { await q.dispatch('x', {}) } finally { Database.prototype.exec = exec }
  return Object.values(conn.query(`PRAGMA ${pragma}`).get() as object)[0] as number
}

test('a very long busyTimeout is never turned into "fail at once"', async () => {
  const got: any[] = []
  for (const asked of [Number.MAX_SAFE_INTEGER, 3_000_000_000, 2_147_483_648, 1e21]) {
    let waits = -1
    const no = await refusal('busyTimeout', async () => { waits = await pragmaOf('busy_timeout', mk({ busyTimeout: asked })) })
    if (!no && waits < 2_147_483_647) got.push({ asked, waits })
  }
  expect(got).toEqual([])
  // The largest wait SQLite can hold stays legal.
  expect(await pragmaOf('busy_timeout', mk({ busyTimeout: 2_147_483_647 }))).toBe(2_147_483_647)
})

test('a dispatch asked to wait "for ever" waits out another process\'s write lock', async () => {
  const file = dbFile(), go = join(tmp(), 'go')
  const no = await refusal('busyTimeout', async () => {
    const q = mk({ db: file, busyTimeout: Number.MAX_SAFE_INTEGER })
    await q.dispatch('x', { n: 0 })
    // Holds the lock until 1.5 s after this process is about to ask for it.
    const child = spawn(file, `
      import { Database } from 'bun:sqlite'
      import { existsSync } from 'node:fs'
      const d = new Database(file); d.exec('PRAGMA busy_timeout = 3000'); d.exec('BEGIN IMMEDIATE'); console.log('held')
      while (!existsSync(${JSON.stringify(go)})) await sleep(5)
      await sleep(1500); d.exec('COMMIT'); d.close()`)
    await until(() => child.lines.includes('held'), 10_000)
    writeFileSync(go, '')
    await q.dispatch('x', { n: 1 })
    expect(q.stats().total.pending).toBe(2)
  })
  if (no) expect(no).toMatch(/busyTimeout/)
}, 20_000)

test('synchronous "full" or "EXTRA" never runs as NORMAL', async () => {
  const got: any[] = []
  for (const asked of ['full', 'EXTRA', 'ful']) {
    let level = -1
    const no = await refusal('synchronous', async () => { level = await pragmaOf('synchronous', mk({ synchronous: asked })) })
    if (!no && level < 2) got.push({ asked, level })   // 1 NORMAL, 2 FULL, 3 EXTRA
  }
  expect(got).toEqual([])
  expect(await pragmaOf('synchronous', mk())).toBe(1)
  expect(await pragmaOf('synchronous', mk({ synchronous: 'NORMAL' }))).toBe(1)
  expect(await pragmaOf('synchronous', mk({ synchronous: 'FULL' }))).toBe(2)
})

test('a queue whose concurrency is NaN or negative says so, or runs its jobs', async () => {
  const got: any[] = []
  for (const concurrency of [Number(undefined), -1]) {
    const q = mk({ queues: { default: { concurrency } } })
    let ran = 0
    q.handle('hello', async () => { ran++ })
    const no = await refusal('concurrency', () => q.start())
    if (no) continue
    await q.dispatch('hello', {})
    await until(() => ran === 1, 2000).catch(() => {})
    const s = q.stats()
    if (!ran) got.push({ concurrency: String(concurrency), pending: s.queues.default.pending, stranded: s.queues.default.stranded })
  }
  expect(got).toEqual([])
}, 15_000)

test('the same from the caravan section of junction.config.js', async () => {
  let ran = 0
  const no = await refusal('concurrency', async () => {
    const { jobs } = await mkApp({
      config: { _junction: { caravan: { queues: { default: { concurrency: NaN } } } } },
      setup: (_: any, j: any) => j.handle('hello', async () => { ran++ }),
    })
    await jobs.dispatch('hello', {})
    await until(() => ran === 1, 2000).catch(() => {})
  })
  if (!no) expect(ran).toBe(1)
}, 15_000)

for (const [label, lease] of [['Number(undefined)', NaN], ['"30s"', '30s']] as const)
  test(`with lease ${label} a live job is not started again and again`, async () => {
    const q = mk({ lease, heartbeat: 30 })
    let starts = 0
    q.handle('once', async () => { starts++; await sleep(700) }, { maxAttempts: 1 })
    const no = await refusal('lease', () => q.start())
    if (no) return
    const id = await q.dispatch('once', {})
    await until(() => starts > 1 || q.find(id)?.status === 'done', 5000)
    expect(starts).toBe(1)
    expect(q.find(id)?.status).toBe('done')
  }, 15_000)
})

describe('queue names that are keys', () => {
const attempt = (fn: () => any) => { try { return { value: fn() } } catch (e) { return { error: String((e as Error).message) } } }

// The plain-object property names a queue can happen to be called.
const INHERITED = ['constructor', 'toString', 'valueOf', '__proto__']

test('jobs left waiting on queues called constructor, toString, valueOf and __proto__ run when the worker starts', async () => {
  const file = dbFile(), names = [...INHERITED, 'mail']
  const web = mk({ db: file })                     // dispatches, never starts: a web process, or the run before this one
  const ids: Record<string, string> = Object.create(null)
  for (const name of names) ids[name] = await web.dispatch(`job-${name}`, {}, { queue: name })
  const worker = mk({ db: file })
  for (const name of names) worker.handle(`job-${name}`, async () => {}, { queue: name })
  await worker.start()
  const status = () => names.map(name => `${name}: ${worker.find(ids[name])!.status}`)
  await until(() => status().includes('mail: done'), 5000, 'the ordinary queue')
  await until(() => status().every(s => s.endsWith('done')), 3000, 'all five').catch(() => {})
  expect(status()).toEqual(names.map(name => `${name}: done`))
}, 15000)

// In its own process: on the untouched code this writes onto Object and
// Object.prototype, which would poison every test after it.
test('stats() counts the rows of a queue called constructor or __proto__', async () => {
  const child = spawn(dbFile(), `
    const web = C.caravan({ db: file })
    await web.dispatch('x', {}, { queue: 'constructor' })
    await web.dispatch('x', {}, { queue: '__proto__' })
    await web.dispatch('x', {}, { queue: 'mail' })
    const s = C.caravan({ db: file }).stats()      // another instance on the file: an operator's, a metrics reader's
    const own = k => Object.hasOwn(s.queues, k) ? { pending: s.queues[k].pending, stranded: s.queues[k].stranded } : 'missing'
    console.log(JSON.stringify({
      ctor: own('constructor'), proto: own('__proto__'), mail: own('mail'), total: s.total.pending,
      leaked: Object.hasOwn(Object, 'stranded') || Object.hasOwn(Object.prototype, 'stranded'),
    }))
    process.exit(0)`)
  await child.exited
  const one = { pending: 1, stranded: 1 }
  expect(JSON.parse(child.lines[0] ?? JSON.stringify(child.errs))).toEqual({ ctor: one, proto: one, mail: one, total: 3, leaked: false })
}, 15000)

test("queue('*') never deletes another queue's jobs, whoever named a queue '*'", async () => {
  const ways: Record<string, (q: any) => any> = {
    'handle({ queue })':   q => q.handle('star', async () => {}, { queue: '*' }),
    'dispatch({ queue })': q => q.dispatch('star', {}, { queue: '*' }),
  }
  const left: Record<string, any> = {}
  for (const [how, name] of Object.entries(ways)) {
    const q = mk()
    q.handle('invoice', async () => {}, { queue: 'billing' })
    const id = await q.dispatch('invoice', {})
    try { await name(q) } catch {}                 // refusing the name is one right answer
    const asked = attempt(() => q.queue('*').purge())
    left[how] = { invoice: q.find(id)?.status ?? 'deleted', refused: /no queue named/.test(asked.error ?? '') }
  }
  // The option is the same name by a third door; a refusal there throws out of caravan().
  const opt = attempt(() => mk({ queues: { '*': { concurrency: 5 } } }))
  if (opt.value) {
    const id = await opt.value.dispatch('invoice', {}, { queue: 'billing' })
    const asked = attempt(() => opt.value.queue('*').purge())
    left['caravan({ queues })'] = { invoice: opt.value.find(id)?.status ?? 'deleted', refused: /no queue named/.test(asked.error ?? '') }
  } else left['caravan({ queues })'] = { invoice: 'pending', refused: true }
  const kept = { invoice: 'pending', refused: true }
  expect(left).toEqual({ 'handle({ queue })': kept, 'dispatch({ queue })': kept, 'caravan({ queues })': kept })
}, 10000)
})

describe('a queue emptied by its operator', () => {
const counts = { pending: 0, running: 0, done: 0, dead: 0, cancelled: 0 }

// `invoices` is the worker process's queue. The operator's process shares the
// jobs file and does not configure it, so it knows the name from the data.
async function twoProcesses() {
  const file = dbFile()
  const worker = mk({ db: file, queues: { invoices: { concurrency: 1 } } })
  const web    = mk({ db: file, queues: {} })
  return { file, worker, web }
}

test('a queue is still found by name after an operator purges it, and after its pause is lifted', async () => {
  const { file, worker, web } = await twoProcesses()
  await worker.dispatch('bill', {}, { queue: 'invoices' })
  expect(web.queue('invoices').pause({ actor: 'ops' }).changed).toBe(true)
  expect(web.queue('invoices').purge({ actor: 'ops' })).toEqual({ purged: 1 })
  expect(web.queue('invoices').resume({ actor: 'ops' }).changed).toBe(true)

  // Still the same queue, with its audit, here and in a process opened later.
  const verbs = (q: any) => q.queue('invoices').state().events.map((e: any) => e.verb)
  expect(verbs(web)).toEqual(['resume', 'purge', 'pause'])
  expect(verbs(mk({ db: file, queues: {} }))).toEqual(['resume', 'purge', 'pause'])
  // The refusal is still there for a typo, and '*' is still no queue.
  web.pause({ actor: 'ops' })
  expect(() => web.queue('invocies')).toThrow(/no queue named/)
  expect(() => web.queue('*')).toThrow(/no queue named/)
})

test('form a over HTTP: GET /jobs/queues/{name} answers after POST .../purge emptied the queue', async () => {
  const file = dbFile()
  const { port } = await mkApp({ caravan: { db: file, queues: {} } })
  await mk({ db: file, queues: { invoices: { concurrency: 1 } } }).dispatch('bill', {}, { queue: 'invoices' })
  const at = '/jobs/queues/invoices'
  expect((await http(port, 'GET', at, { token: 'admin' })).status).toBe(200)
  expect((await http(port, 'POST', at + '/purge', { token: 'admin', body: {} })).json).toEqual({ purged: 1 })
  const after = await http(port, 'GET', at, { token: 'admin' })
  expect(after.status).toBe(200)
  expect(after.json.stats).toMatchObject(counts)
  expect(after.json.events.map((e: any) => e.verb)).toEqual(['purge'])
})

test('state() on a held handle still reports counts after the purge emptied the queue', async () => {
  const { worker, web } = await twoProcesses()
  await worker.dispatch('bill', {}, { queue: 'invoices' })
  const h = web.queue('invoices')
  expect(h.state().stats).toMatchObject({ ...counts, pending: 1 })
  h.purge({ actor: 'ops' })
  expect(h.state().stats).toEqual({ ...counts, oldestRunningMs: null, pausedMs: null, stranded: 0 })
  // A pause over every queue is still this queue's pause.
  web.pause({ actor: 'ops' })
  expect(h.state().stats.pausedMs).toBeGreaterThanOrEqual(0)
})

test('form b after the cleanup sweep: a held handle still reports counts once its finished rows are swept', async () => {
  const { file, worker, web } = await twoProcesses()
  worker.handle('bill', async () => {}, { queue: 'invoices' })
  await worker.start()
  const id = await worker.dispatch('bill', {})
  await until(() => web.find(id)?.status === 'done')
  const h = web.queue('invoices')
  expect(h.state().stats).toMatchObject({ ...counts, done: 1 })
  const sweeper = mk({ db: file, queues: {}, cleanupAfter: 1 })
  await Bun.sleep(5)
  await sweeper.start()
  await until(() => web.find(id) === null)
  expect(h.state().stats).toMatchObject(counts)
})
})
