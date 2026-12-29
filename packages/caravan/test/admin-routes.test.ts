import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, http, junction, litestone, mkApp, sleep, until } from './kit.ts'

afterEach(cleanup)

describe('a body that is not sent as JSON', () => {
  const send = (port: number, path: string, type: string | null, body: string) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', body: new TextEncoder().encode(body),
    headers: { authorization: 'Bearer admin', ...(type ? { 'content-type': type } : {}) },
  })
  const seen: any[] = []
  const boot = () => mkApp({ setup: (_: any, j: any) => j.handle('sweep', async (ctx: any) => { seen.push(ctx.data) }) })

  // What `curl -d` sends when no -H names a type, text, bytes, and no type at all.
  for (const type of ['application/x-www-form-urlencoded', 'text/plain', 'application/octet-stream', null])
    test(`${type ?? 'no content-type'} is a 415 and starts nothing`, async () => {
      const { port, jobs } = await boot()
      const run = await send(port, '/jobs/run/sweep', type, '{"days":0}')
      expect(run.status).toBe(415)
      expect(await run.text()).toContain('content-type: application/json')
      expect(jobs.list()).toEqual([])
      expect((await send(port, '/jobs/queues/default/pause', type, '{"reason":"bad deploy"}')).status).toBe(415)
      expect(jobs.queue('default').state().paused).toBeNull()
    })

  test('JSON reaches the job as the value it is, and a call with no body still runs', async () => {
    const { port, jobs } = await boot()
    for (const [body, data] of [['{"days":0}', { days: 0 }], ['5', 5], ['"str"', 'str']] as const) {
      const { id } = await (await send(port, '/jobs/run/sweep', 'application/json; charset=utf-8', body)).json() as any
      await until(() => jobs.find(id)?.status === 'done')
      expect(seen.at(-1)).toEqual(data)
    }
    const bare = await http(port, 'POST', '/jobs/run/sweep', { token: 'admin' })
    expect(bare.status).toBe(200)
    await until(() => jobs.find(bare.json.id)?.status === 'done')
    expect(seen.at(-1)).toEqual({})
    expect((await http(port, 'POST', '/jobs/queues/default/pause', { token: 'admin', body: { reason: 'bad deploy' } })).status).toBe(200)
    expect(jobs.queue('default').state().paused.reason).toBe('bad deploy')
  })
})

describe('a secret that is not set', () => {
// An app with a guard asked for by name, and one registered handler.
const boot = (secret: string | undefined) => mkApp({
  caravan: { admin: { secret } },
  setup: (_: any, j: any) => j.handle('wipe', async () => {}),
})

// What a caller with no secret and no session may do: nothing. 401 (guarded) and
// 404 (not mounted) are both a refusal, so the test accepts either.
async function strangerIsRefused(secret: string | undefined) {
  const { port, jobs } = await boot(secret)
  const own = await jobs.dispatch('wipe', { token: 'payload-of-another-user' })
  const run  = await http(port, 'POST', '/jobs/run/wipe', { body: {} })
  const list = await http(port, 'GET', '/jobs?data=1')
  expect({
    run: [401, 404].includes(run.status) ? 'refused' : run.status,
    list: [401, 404].includes(list.status) ? 'refused' : list.status,
    leaked: list.text.includes('payload-of-another-user'),
    jobsInQueue: jobs.list().map((j: any) => j.id),
  }).toEqual({ run: 'refused', list: 'refused', leaked: false, jobsInQueue: [own] })
}

test('admin.secret read from an unset variable refuses a stranger, it does not open the routes', async () => {
  delete process.env.CARAVAN_SECRET_NOT_SET
  await strangerIsRefused(process.env.CARAVAN_SECRET_NOT_SET)
}, 15_000)

test('admin.secret read from an empty variable refuses a stranger, it does not open the routes', async () => {
  await strangerIsRefused('')
}, 15_000)
})

describe('who may run an operator verb', () => {
// The standing arrives as a claim: createApp({ principal }) reads it (a membership row, in a real
// app) and the app's own GatePlugin getLevel maps it. Session 'u7' and 'u8' are plain members.
const SCHEMA = `
model Thing {
  id   Int    @id @default(autoincrement())
  name String
  @@gate(5)
}`
async function app(getLevel: (u: any) => number, claims: Record<string, any>) {
  const L: any = await litestone(), J: any = await junction()
  const db = await L.createClient({ db: ':memory:', schema: SCHEMA, plugins: [new L.GatePlugin({ getLevel })] })
  return mkApp({
    app: { db, principal: (ctx: any) => claims[String(ctx.user?.id)] ?? {} },
    setup: (a: any) => a.services.register(J.createService({ name: 'things', model: 'Thing' })),
  })
}
const VERBS = ['pause', 'resume', 'drain', 'purge']

test('an administrator whose standing is a resolved claim may run the operator verbs', async () => {
  const { port } = await app(u => u?.memberRole === 'admin' ? 5 : 4, { 7: { memberRole: 'admin' } })
  // The control: the app itself treats u7 as an administrator, and u8 not.
  expect((await http(port, 'GET', '/things', { token: 'u7' })).status).toBe(200)
  expect((await http(port, 'GET', '/things', { token: 'u8' })).status).toBe(403)
  const got: Record<string, number> = {}
  for (const v of VERBS) got[v] = (await http(port, 'POST', `/jobs/queues/default/${v}`, { token: 'u7', body: {} })).status
  expect(got).toEqual({ pause: 200, resume: 200, drain: 200, purge: 200 })
  expect((await http(port, 'POST', '/jobs/queues/default/pause', { token: 'u8', body: {} })).status).toBe(403)
}, 15000)

test('an administrator whom a resolved claim suspends may not run them', async () => {
  const { port, jobs } = await app(u => u?.suspended ? 1 : u?.isAdmin ? 5 : 4, { 1: { suspended: true } })
  // The control: everywhere else in the app the suspension holds.
  expect((await http(port, 'GET', '/things', { token: 'admin' })).status).toBe(403)
  await jobs.dispatch('mail', {}, { delay: 600_000 })
  const res = await http(port, 'POST', '/jobs/queues/default/purge', { token: 'admin', body: {} })
  expect({ status: res.status, pending: jobs.list({ status: 'pending' }).length }).toEqual({ status: 403, pending: 1 })
}, 15000)
})

describe('a long drain over HTTP', () => {
// The job outlasts Bun's 10 s idle cut (it lands at 8-12 s) and ends well inside
// the 30 s default drain wait, so the one right answer is 200 `drained: true`.
test('a drain POSTed with no body is answered when the running job ends, 16 s later', async () => {
  let began = false
  const { port, jobs } = await mkApp({
    caravan: { drainTimeout: 30_000 },
    setup: (_: any, j: any) => j.handle('slow', async () => { began = true; await sleep(16_000) }),
  })
  await jobs.dispatch('slow', {})
  await until(() => began, 8000, 'the job to begin')

  const answer = await fetch(`http://127.0.0.1:${port}/jobs/queues/default/drain`, {
    method: 'POST', headers: { authorization: 'Bearer admin' }, signal: AbortSignal.timeout(28_000),
  }).then(async r => ({ status: r.status, body: await r.json() }), e => ({ status: `no answer: ${e.code ?? e}`, body: null }))

  // The drain itself always finishes; what is in question is whether the operator hears.
  const events = () => jobs.queue('default').state().events
  const drained = await until(() => events().find((e: any) => e.verb === 'drain'), 15_000, 'the drain to be recorded')
  expect(drained.detail).toMatchObject({ drained: true, running: 0 })
  expect(answer).toMatchObject({ status: 200, body: { drained: true, running: 0 } })
}, 50_000)
})

describe('routes that shadow each other', () => {
for (const name of ['retry', 'cancel']) {
  test(`POST /jobs/run/${name} runs the registered job named '${name}'`, async () => {
    const ran: any[] = []
    const { port, jobs } = await mkApp({
      setup: (_app: any, q: any) => q.handle(name, async (ctx: any) => { ran.push(ctx.data) }),
    })
    const r = await http(port, 'POST', `/jobs/run/${name}`, { body: { days: 0 } })
    expect(r.status).toBe(200)
    expect(r.json).toEqual({ ok: true, id: expect.any(String) })
    await until(() => jobs.find(r.json.id)?.status === 'done')
    expect(ran).toEqual([{ days: 0 }])
  }, 10_000)
}

test("admin path '/ops/' serves the same routes as '/ops'", async () => {
  const { port, jobs } = await mkApp({
    caravan: { admin: { path: '/ops/' } },
    setup: (_app: any, q: any) => q.handle('hello', async () => {}),
  })
  const id = await jobs.dispatch('hello', {})
  const status: Record<string, number> = {}
  for (const [method, path] of [
    ['GET', '/ops'], ['GET', '/ops/schedules'], ['GET', '/ops/queues'], ['GET', '/ops/queues/default'],
    ['GET', `/ops/${id}`], ['POST', '/ops/run/hello'], ['POST', `/ops/${id}/retry`], ['POST', `/ops/${id}/cancel`],
  ] as const)
    status[`${method} ${path.replace(id, '{id}')}`] = (await http(port, method, path)).status
  expect(status).toEqual({
    'GET /ops': 200, 'GET /ops/schedules': 200, 'GET /ops/queues': 200, 'GET /ops/queues/default': 200,
    'GET /ops/{id}': 200, 'POST /ops/run/hello': 200, 'POST /ops/{id}/retry': 200, 'POST /ops/{id}/cancel': 200,
  })
}, 10_000)
})

describe('the list filters', () => {
// 60 waiting jobs on `default` and 1 on `other`: more than the default page of 50.
async function app() {
  const { port, jobs } = await mkApp({ setup: (_: any, j: any) => {
    j.handle('x', async () => {})
    j.handle('y', async () => {}, { queue: 'other' })
  } })
  for (let i = 0; i < 60; i++) await jobs.dispatch('x', { i }, { delay: 3_600_000 })
  await jobs.dispatch('y', {}, { delay: 3_600_000 })
  const get = async (qs: string) => {
    const r = await http(port, 'GET', `/jobs?${qs}`)
    return { qs, status: r.status, rows: Array.isArray(r.json) ? r.json.length : null }
  }
  // Controls: well-formed parameters, which must answer the same before and after a fix.
  expect(await get('')).toEqual({ qs: '', status: 200, rows: 50 })
  expect(await get('limit=')).toEqual({ qs: 'limit=', status: 200, rows: 50 })
  expect(await get('limit=500')).toEqual({ qs: 'limit=500', status: 200, rows: 61 })
  expect(await get('limit=5&offset=59')).toEqual({ qs: 'limit=5&offset=59', status: 200, rows: 2 })
  expect(await get('queue=other&status=pending')).toEqual({ qs: 'queue=other&status=pending', status: 200, rows: 1 })
  return { get, jobs }
}
const refused = (qs: string) => ({ qs, status: 400, rows: null })

test('a limit or offset that is not a number is refused as the caller\'s mistake (400), not a server error', async () => {
  const { get } = await app()
  const asked = ['limit=abc', 'offset=x', 'limit=true']
  expect(await Promise.all(asked.map(get))).toEqual(asked.map(refused))
}, 20_000)

test('a queue or status given twice, or with brackets, is refused as the caller\'s mistake (400), not a server error', async () => {
  const { get } = await app()
  const asked = ['queue=default&queue=other', 'queue[]=default', 'status=done&status=dead', 'status[ne]=done']
  expect(await Promise.all(asked.map(get))).toEqual(asked.map(refused))
}, 20_000)

test('limit=-1 is refused, and does not hand over the whole table', async () => {
  const { get } = await app()
  expect(await get('limit=-1')).toEqual(refused('limit=-1'))
}, 20_000)

test('limit=0 answers no rows, as list({ limit: 0 }) does, and not 50', async () => {
  const { get, jobs } = await app()
  expect(jobs.list({ limit: 0 })).toEqual([])
  expect(await get('limit=0')).toEqual({ qs: 'limit=0', status: 200, rows: 0 })
}, 20_000)
})
