// Work an operator queues while acting as a customer names the operator when it
// runs, however late (`FJS-D2661`). Without it the trail puts the operator's
// write down to the customer. Both routes to the queue are here, against a real
// app and a real client.

import { describe, it, expect, afterEach } from 'bun:test'
import { createClient }  from '../../litestone/src/index.js'
import { createApp, createService, $ } from '../../junction/index.ts'
import { outbox }        from '../../junction/src/plugins/outbox/index.ts'
import { enterRequest }  from '../../junction/src/core/context.ts'
import { caravan } from '../src/index.ts'

const OUTBOX = await Bun.file(new URL('../../junction/db/outbox.lite', import.meta.url)).text()
const SCHEMA = (fragment: string) => `
database main { path "./app.db" }
model Post { id Int @id  title String  @@gate(0) @@db(main) }
${fragment}`

const EPISODE = { operatorId: 'op', episodeId: 'e1', reason: 'help', endsAt: new Date(Date.now() - 1_000).toISOString() }

const closers: Array<() => unknown> = []
afterEach(async () => { for (const c of closers.splice(0)) await c() })

async function boot(fragment = OUTBOX) {
  const db: any = await createClient({ databases: ':memory:', schema: SCHEMA(fragment) })
  const users: Record<string, any> = { ada: { userType: 'user' }, mel: { userType: 'user' } }
  const auth = { sessionFor: async (id: string) => users[id] ? { id, authMethod: 'created', ...users[id] } : null }
  const app: any = createApp({ db, auth: auth as never, logLevel: 'silent' } as never)
  const queue = caravan({ db: ':memory:', pollInterval: 10 })
  app.configure(queue)
  app.configure(outbox({ intervalMs: 60_000 }))
  app.services.register(createService({ name: 'posts', transactional: ['create'],
    async create(ctx: any) { const row = await ($.db as any).post.create({ data: ctx.data }); await ctx.enqueue('note', {}); return row } } as never))
  await app._startForTest()
  closers.push(() => queue.stop(), () => db.$close())
  const ran: any[] = []
  queue.handle('note', async (job: any) => { ran.push([job.user?.id ?? null, job.user?.support ?? null, app.principal()?.support ?? null]) })
  const acting = <T>(fn: () => Promise<T>, support: unknown = EPISODE): Promise<T> =>
    enterRequest({ origin: 'http', user: { id: 'ada', userType: 'user', support } as never }, fn)
  return { app, queue, users, ran, acting }
}
const until = async (ok: () => boolean) => {
  for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(10)) if (ok()) return
  throw new Error('timed out')
}

describe('a job queued by an operator acting as a customer', () => {
  it('runs as the customer and names the operator after the episode has ended', async () => {
    const { queue, ran, acting } = await boot()
    await acting(() => queue.dispatch('note', {}))
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', EPISODE, EPISODE])
  })

  it('control the customer\'s own job names nobody', async () => {
    const { queue, ran, acting } = await boot()
    await acting(() => queue.dispatch('note', {}), null)
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', null, null])
  })

  it('a stated actor: the same person keeps the episode, somebody else and `support: null` do not', async () => {
    const { queue, acting } = await boot()
    const as = (opts: object) => acting(async () => {
      const row = queue.find(await queue.dispatch('later', {}, { delay: 60_000, ...opts }))!
      return [row.actor_id, row.support && JSON.parse(row.support).operatorId]
    })
    expect(await as({ actor: 'ada' })).toEqual(['ada', 'op'])
    expect(await as({ actor: null })).toEqual([null, null])
    expect(await as({ actor: 'mel' })).toEqual(['mel', null])
    expect(await as({ support: null })).toEqual(['ada', null])
    await expect(as({ actor: null, support: EPISODE })).rejects.toThrow(/names none/)
    await expect(as({ support: undefined })).rejects.toThrow(/support is undefined/)
  })

  it('a customer gone by then fails the job, and never runs it as the app', async () => {
    const { queue, users, acting } = await boot()
    let ran = 0
    queue.handle('sweep', async () => { ran++ }, { onMissingActor: 'system' } as never)
    const id = await acting(() => queue.dispatch('sweep', {}, { delay: 30 }))
    delete users.ada
    await until(() => queue.find(id)?.status === 'dead')
    expect(queue.find(id)!.error).toMatch(/support operator acting as 'ada', who no longer resolves/)
    expect(ran).toBe(0)
  })

  it('keeps the episode through the outbox', async () => {
    const { app, ran, acting } = await boot()
    await acting(() => app.service('posts').create({ id: 1, title: 'x' }))
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', EPISODE, EPISODE])
  })

  it('refuses where the outbox has no column for it, and the customer\'s own work goes on', async () => {
    const { app, ran, acting } = await boot(OUTBOX.replace(/^ *support +Json\?.*$/m, ''))
    await expect(acting(() => app.service('posts').create({ id: 1, title: 'x' }))).rejects.toThrow(/no support column/)
    await acting(() => app.service('posts').create({ id: 2, title: 'y' }), null)
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', null, null])
  })
})
