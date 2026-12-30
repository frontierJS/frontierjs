import { afterEach, describe, expect, test } from 'bun:test'
import { heapStats } from 'bun:jsc'
import { join } from 'node:path'
import { TREE, cleanup, dbFile, http, junction, mk, mkApp, raw, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('a payload JSON would lose', () => {
// Each value is dispatched to a job that records what its handler was given.
// Right answer: dispatch() refuses, naming the job and the key path, and
// nothing is queued. On main it is accepted and the handler gets another value.
async function refused(data: unknown, path: string) {
  const q = mk(); const got: unknown[] = []
  q.handle('welcome', async (ctx: any) => { got.push(ctx.data) })
  await q.start()
  const err = await q.dispatch('welcome', data).then(() => null, (e: Error) => e)
  if (!err) {
    await until(() => got.length)
    throw new Error(`accepted; the handler was given ${JSON.stringify(got[0])}`)
  }
  expect(err.message).toContain('"welcome"')
  expect(err.message).toContain(`${path} is `)
  expect(q.list({})).toHaveLength(0)
}
class Token { #secret = 'abc'; reveal() { return this.#secret } }
const findUser = async () => ({ id: 7, email: 'a@example.com' })

test('a forgotten await is refused, not delivered as {}', () => refused({ user: findUser() }, 'data.user'))
test('a forgotten await on the whole payload is refused', () => refused(findUser(), 'data'))
test('a forgotten await on a Litestone query is refused', async () => {
  const { createClient } = await import(join(TREE, 'litestone/src/index.js'))
  const db = await createClient({ db: ':memory:', schema: 'model User { id Int @id\n email String }' })
  try {
    await db.user.create({ data: { id: 7, email: 'a@example.com' } })
    await refused({ user: db.user.findMany() }, 'data.user')
  } finally { db.$close?.() }
})
test('an Error is refused', () => refused({ reason: new Error('card declined') }, 'data.reason'))
test('a system Error, which has some public fields, is refused', () =>
  refused({ reason: Object.assign(new Error('no such file'), { code: 'ENOENT' }) }, 'data.reason'))
test('a Blob is refused', () => refused({ files: [new Blob(['hi'])] }, 'data.files[0]'))
test('a WeakMap is refused', () => refused({ m: new WeakMap() }, 'data.m'))
test('an instance whose state is all private is refused', () => refused({ token: new Token() }, 'data.token'))
test('a URL is refused, as a Date is', () => refused({ link: new URL('https://example.com/a') }, 'data.link'))
test('undefined in an array is refused, not turned into null', () => refused([1, undefined, 2], 'data[1]'))
// biome-ignore lint/suspicious/noSparseArray: a sparse array is the input under test
test('a hole in a nested array is refused', () => refused({ ids: [1, , 3] }, 'data.ids[1]'))
})

describe('an actor or tenant that is undefined', () => {
// A signed-in user 5 POSTs to a service, in tenant 'acme'. The service looks an id up, finds
// nobody (undefined), and hands the answer to dispatch(). Two outcomes are right: the dispatch is
// refused by name, or the key counts as not said and the scope's own value is used. Both pass here.
async function post(stated: Record<string, unknown>) {
  const J: any = await junction()
  const seen: any[] = []
  let refused: string | null = null, id: string | undefined
  const { port } = await mkApp({
    app: { system: { id: 'system', userType: 'system', authMethod: 'created', isAdmin: true, role: 'system' } },
    setup: (app: any, jobs: any) => {
      jobs.handle('who', async (ctx: any) => { seen.push({ user: ctx.user?.id ?? null, tenant: app.tenant() ?? null }) })
      app.services.register(J.createService({
        name: 'orders', methods: ['create'],
        async create(ctx: any) {
          ctx.locals.tenantId = 'acme'
          try { id = await jobs.dispatch('who', {}, stated) } catch (e: any) { refused = e.message }
          return {}
        },
      }))
    },
  })
  const r = await http(port, 'POST', '/orders', { token: 'u5', body: {} })
  expect(r.status).toBeLessThan(300)
  if (id) await until(() => seen.length > 0, 8000, 'the job to run')
  return { refused: refused as string | null, ran: seen[0] ?? null }
}

test('`actor: undefined` never turns a user\'s work into the app\'s own', async () => {
  // The scope is what the test says it is: with no key the job is user 5's.
  expect((await post({})).ran).toEqual({ user: '5', tenant: 'acme' })
  const nobody = ([] as Array<{ id: string }>).find(u => u.id === 'gone')?.id
  const { refused, ran } = await post({ actor: nobody })
  if (refused !== null) expect(refused).toMatch(/actor/)
  else expect(ran.user).toBe('5')          // on main: 'system', the app's administrator
}, 20_000)

test('`tenant: undefined` never moves a tenant\'s work out of its tenant', async () => {
  const none = ([] as Array<{ shopId: string }>).find(o => o.shopId === 'gone')?.shopId
  const { refused, ran } = await post({ tenant: none })
  if (refused !== null) expect(refused).toMatch(/tenant/)
  else expect(ran.tenant).toBe('acme')     // on main: null, no tenant at all
}, 20_000)
})

describe('a job dispatched before its handler', () => {
const settled = (jobs: any, id: string) => until(() => jobs.find(id)?.status === 'done', 3000, 'the job to run').catch(() => {})

test('a job dispatched by name before boot runs when a later plugin registers its handler in boot()', async () => {
  const seen: string[] = []
  let id = ''
  const { jobs } = await mkApp({
    app: { root: tmp() },
    setup: (app: any, q: any) => {
      void q.dispatch('late', { n: 1 }).then((v: string) => { id = v })
      app.configure({
        name: 'mailer', requires: ['caravan'],
        boot(a: any) { a.jobs.handle('late', async (ctx: any) => { seen.push(ctx.id) }, { queue: 'mail', maxAttempts: 7 }) },
      })
    },
  })
  await settled(jobs, id)
  const { queue, max_attempts, status } = jobs.find(id)
  expect({ queue, max_attempts, status }).toEqual({ queue: 'mail', max_attempts: 7, status: 'done' })
  expect(seen).toEqual([id])
}, 10_000)

test('a job one plugin dispatches by name in boot() runs when the next plugin registers its handler', async () => {
  const seen: string[] = []
  let id = ''
  const { jobs } = await mkApp({
    app: { root: tmp() },
    setup: (app: any) => {
      app.configure({ name: 'asks', requires: ['caravan'], async boot(a: any) { id = await a.jobs.dispatch('late', {}) } })
      app.configure({ name: 'mailer', requires: ['caravan'],
        boot(a: any) { a.jobs.handle('late', async (ctx: any) => { seen.push(ctx.id) }, { queue: 'mail' }) } })
    },
  })
  await settled(jobs, id)
  expect({ queue: jobs.find(id).queue, status: jobs.find(id).status }).toEqual({ queue: 'mail', status: 'done' })
  expect(seen).toEqual([id])
}, 10_000)

test('a process that only dispatches by name costs about the same per job as one that holds the handler', async () => {
  // CPU time of this process, not the wall clock, and both queues side by side,
  // so a loaded machine slows both alike.
  const producer = mk(), holder = mk()
  holder.handle('x', async () => {})
  const payloads = Array.from({ length: 5_000 }, (_, i) => ({ i }))
  const cost = async (q: any) => {
    const at = process.cpuUsage()
    await q.dispatchMany('x', payloads)
    const { user, system } = process.cpuUsage(at)
    return user + system
  }
  let mine = 0, theirs = 0
  for (let round = 0; round < 8; round++) {
    const a = await cost(producer), b = await cost(holder)
    if (round >= 4) { mine += a; theirs += b }
  }
  expect(mine / theirs).toBeLessThan(5)
}, 30_000)

test('a process that only dispatches by name lets go of jobs another process has finished', async () => {
  const file = dbFile()
  const producer = mk({ db: file })
  await producer.dispatchMany('x', [{}])
  const worker = raw(file)   // the process beside it that finishes the work
  const strings = () => { Bun.gc(true); return heapStats().objectTypeCounts.string ?? 0 }
  const before = strings()
  for (let round = 0; round < 10; round++) {
    await producer.dispatchMany('x', Array.from({ length: 2_000 }, () => ({})))
    worker.exec(`UPDATE jobs SET status = 'done', finished_at = 1 WHERE status = 'pending'`)
  }
  worker.close()
  // 20,000 dispatched and all of them finished.
  expect(strings() - before).toBeLessThan(10_000)
}, 30_000)

test('a handle() that failed on a locked database moves the early jobs when it is called again', async () => {
  const file = dbFile()
  const q = mk({ db: file, busyTimeout: 20 })
  const seen: string[] = []
  const id = await q.dispatch('x', {})
  const register = () => q.handle('x', async (ctx: any) => { seen.push(ctx.id) }, { queue: 'mail' })

  const other = raw(file)
  other.exec('BEGIN IMMEDIATE')
  try { register() } catch (e) { expect(String(e)).toContain('locked') }
  other.exec('ROLLBACK'); other.close()

  register()
  await q.start()
  await settled(q, id)
  expect({ queue: q.find(id).queue, status: q.find(id).status }).toEqual({ queue: 'mail', status: 'done' })
  expect(seen).toEqual([id])
}, 10_000)
})

describe('keys that collide', () => {
// A call's outcome as a value, so one assertion shows what came out instead of the documented answer.
const outcome = (p: Promise<any>) => p.then(v => v, e => `threw: ${e?.message}`)

test('retry() of a dead job whose unique key a newer live job holds answers false, not a raw constraint error', async () => {
  let fail = true
  const { port, jobs } = await mkApp({ setup: (_: any, j: any) =>
    j.handle('book', async () => { if (fail) throw new Error('courier down') }, { maxAttempts: 1, retryDelay: [] }) })

  const first = await jobs.dispatch('book', { n: 1 }, { unique: 'courier-book:4' })
  await until(() => jobs.find(first).status === 'dead')
  // The key is free once the job is dead, so the app queues the work again. Delayed: it stays live throughout.
  const newer = await jobs.dispatch('book', { n: 2 }, { unique: 'courier-book:4', delay: 600_000 })
  expect(newer).not.toBe(first)

  const direct = await outcome(jobs.retry(first))
  const route  = await http(port, 'POST', `/jobs/${first}/retry`, { token: 'admin' })
  expect({ direct, status: route.status, body: route.json })
    .toEqual({ direct: false, status: 200, body: { ok: false } })
  expect(jobs.find(first)).toMatchObject({ status: 'dead', error: expect.stringContaining('courier down') })
  expect(jobs.find(newer).status).toBe('pending')

  // The key is what refused it: once the newer job is out of the way the retry goes through.
  fail = false
  expect(await jobs.cancel(newer)).toBe(true)
  expect(await jobs.retry(first)).toBe(true)
  await until(() => jobs.find(first).status === 'done')
})

test("an empty unique key or an empty id is refused by name, never SQLite's own constraint error on the second one", async () => {
  const q = mk() // not started: a first job would stay pending and hold the key
  for (const key of ['unique', 'id']) {
    await q.dispatch('j', {}, { [key]: '' }).catch(() => {})
    const second = await q.dispatch('j', {}, { [key]: '' }).then(() => 'queued', (e: any) => String(e.message))
    expect(second).toContain('[Caravan]')
    expect(second).toContain(key)
  }
})
})
