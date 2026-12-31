// The relay's kick is the outermost transaction's business. A nested call that
// returned has committed nothing: a job queued then is work for a row the outer
// call may still roll back, and the queue is another file that does not.
import { test, expect } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { createApp, createService, $ } from '../index.ts'
import { outbox } from '../src/plugins/outbox/index.ts'

const OUTBOX = await Bun.file(new URL('../db/outbox.lite', import.meta.url)).text()
const SCHEMA = `
database main { path ":memory:" }
model Post {
  id    Int    @id @default(autoincrement())
  title String
  @@gate(0)
  @@db(main)
}
${OUTBOX}
`
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

type Dispatched = { job: string; inTransaction: boolean }

async function makeApp() {
  const db = await createClient({ databases: ':memory:', schema: SCHEMA }) as any
  const sent: Dispatched[] = []
  const passes = { n: 0 }
  const app: any = createApp({ db, logLevel: 'silent', config: { port: 0 } } as any)
  app.configure({ name: 'caravan', register(a: any) {
    a.own('jobs', { dispatch: async (job: string) => { sent.push({ job, inTransaction: db.$inTransaction }); return 'j' } })
  } } as any)
  app.configure(outbox({ intervalMs: 3_600_000 }))
  const deliver = app.outbox?.deliver
  if (deliver) app.outbox.deliver = (o: any) => { passes.n++; return deliver(o) }

  app.services.register(createService({ name: 'inner', model: 'Post', transactional: ['create'],
    async create(c: any) { await c.enqueue('inner-job', {}); await c.enqueue('inner-job', {}); return { ok: true } } } as any))
  const outer = (name: string, body: () => Promise<unknown>) =>
    app.services.register(createService({ name, model: 'Post', transactional: ['create'], create: body } as any))
  const callInner = () => app.service('inner').create({ title: 't' })

  outer('commits', async () => { await callInner(); await sleep(30); return { ok: true } })
  outer('throws',  async () => { await callInner(); await sleep(30); throw new Error('boom') })
  outer('catches', async () => {
    await $.db.$transaction(async () => { await callInner(); throw new Error('savepoint') }).catch(() => {})
    return { ok: true }
  })
  app.services.register(createService({ name: 'byhand', model: 'Post', async create() {
    await $.db.$transaction(async () => { await callInner(); await sleep(30); throw new Error('boom') })
  } } as any))
  await app._startForTest()

  const run = async (service: string) => {
    const error = await app.service(service).create({ title: 't' }).then(() => null, (e: Error) => e.message)
    await sleep(40)
    const rows = (await db.asSystem().outboxMessage.findMany({})).length
    return { error, rows, sent, passes: passes.n }
  }
  return { run, stop: () => app.stop() }
}

async function outcome(service: string) {
  const a = await makeApp()
  try { return await a.run(service) } finally { await a.stop() }
}

const TWO = [{ job: 'inner-job', inTransaction: false }, { job: 'inner-job', inTransaction: false }]

test('a nested enqueue the outer call rolls back is never dispatched', async () => {
  const r = await outcome('throws')
  expect(r.error).toContain('boom')
  expect(r.rows).toBe(0)
  expect(r.sent).toEqual([])
})

test('a nested enqueue is dispatched once the outer call has committed', async () => {
  const r = await outcome('commits')
  expect(r.error).toBeNull()
  expect(r.sent).toEqual(TWO)
})

test('a nested enqueue a transaction opened by hand rolls back is never dispatched', async () => {
  const r = await outcome('byhand')
  expect(r.error).toContain('boom')
  expect(r.rows).toBe(0)
  expect(r.sent).toEqual([])
})

test('a nested enqueue in a savepoint that rolled back is not dispatched by the commit around it', async () => {
  const r = await outcome('catches')
  expect(r.error).toBeNull()
  expect(r.rows).toBe(0)
  expect(r.sent).toEqual([])
})

test('a call that is its own transaction dispatches after it, in one pass for two rows', async () => {
  const r = await outcome('inner')
  expect(r.sent).toEqual(TWO)
  expect(r.passes).toBe(1)
})
