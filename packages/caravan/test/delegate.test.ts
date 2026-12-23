// test/delegate.test.ts — work a bot queues for a person runs as both (`FJS-D2589`).
//
// The queue stores ids and resolves them when the job runs, so a row naming the
// person alone would run with the person's whole reach. Both routes to it are
// here, a dispatch and the outbox, against a real app and a real client.

import { describe, it, expect, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { delegateOf } from '@frontierjs/toolbelt/gate'
import { createClient }  from '../../litestone/src/index.js'
import { createApp, createService, $ } from '../../junction/index.ts'
import { outbox }        from '../../junction/src/plugins/outbox/index.ts'
import { caravan } from '../src/index.ts'

const OUTBOX = await Bun.file(new URL('../../junction/db/outbox.lite', import.meta.url)).text()
const SCHEMA = (fragment: string) => `
database main { path "./app.db" }
model Invoice { id Int @id  total Int  @@gate(5) @@db(main) }
model Post { id Int @id  title String  @@gate(0) @@db(main) }
${fragment}`

const closers: Array<() => unknown> = []
afterEach(async () => { for (const c of closers.splice(0)) await c() })

async function boot(o: { fragment?: string; jobs?: string } = {}) {
  const db: any = await createClient({ databases: ':memory:', schema: SCHEMA(o.fragment ?? OUTBOX) })
  await db.asSystem().invoice.create({ data: { id: 1, total: 9 } })
  const users: Record<string, any> = { ada: { userType: 'user', isAdmin: true }, office: { userType: 'bot', role: 'staff' }, boss: { userType: 'bot', isAdmin: true } }
  const auth = { sessionFor: async (id: string) => users[id] ? { id, authMethod: 'created', ...users[id] } : null }
  const app: any = createApp({ db, auth: auth as never, logLevel: 'silent' } as never)
  const queue = caravan({ db: o.jobs ?? ':memory:', pollInterval: 10 })
  app.configure(queue)
  app.configure(outbox({ intervalMs: 60_000 }))
  app.services.register(createService({ name: 'invoices', model: 'Invoice' } as never))
  app.services.register(createService({ name: 'posts', transactional: ['create'],
    async create(ctx: any) { const row = await ($.db as any).post.create({ data: ctx.data }); await ctx.enqueue('look', {}); return row } } as never))
  await app._startForTest()
  closers.push(() => queue.stop(), () => db.$close())
  const ran: any[] = []
  queue.handle('look', async (job: any) => {
    const total = await app.service('invoices').get(1).then((r: any) => r.total, (e: any) => e.status)
    ran.push([job.actorId, job.delegateId, delegateOf(job.user)?.id ?? null, total])
  })
  return { app, db, queue, users, ran }
}
const until = async (ok: () => boolean) => {
  for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(10)) if (ok()) return
  throw new Error('timed out')
}

describe('a job queued under a pair', () => {
  it('runs as both: read where both may, refused where the bot may not', async () => {
    const { app, queue, ran } = await boot()
    for (const delegate of ['office', 'boss', null]) {
      ran.length = 0
      await app.runAs('ada', { delegate }, () => queue.dispatch('look', {}))
      await until(() => ran.length === 1)
      expect(ran[0]).toEqual(['ada', delegate, delegate, delegate === 'office' ? 403 : 9])
    }
  })

  it('a stated actor: the same person keeps the bot, somebody else and `delegate: null` do not', async () => {
    const { app, queue } = await boot()
    const as = (opts: object) => app.runAs('ada', { delegate: 'boss' }, async () => {
      const id = await queue.dispatch('later', {}, { delay: 60_000, ...opts })
      const row = queue.find(id)!
      return [row.actor_id, row.delegate_id]
    })
    expect(await as({ actor: 'ada' })).toEqual(['ada', 'boss'])
    expect(await as({ actor: null })).toEqual([null, null])
    expect(await as({ actor: 'mel' })).toEqual(['mel', null])
    expect(await as({ delegate: null })).toEqual(['ada', null])
    await expect(as({ actor: null, delegate: 'boss' })).rejects.toThrow(/names none/)
    await expect(as({ delegate: undefined })).rejects.toThrow(/delegate is undefined/)
  })

  it('a bot gone by then fails the job for good, and never runs it as the app', async () => {
    const { app, queue, users } = await boot()
    let ran = 0
    queue.handle('sweep', async () => { ran++ }, { onMissingActor: 'system' } as never)
    const id = await app.runAs('ada', { delegate: 'office' }, () => queue.dispatch('sweep', {}, { delay: 30 }))
    delete users.office
    await until(() => queue.find(id)?.status === 'dead')
    expect(queue.find(id)!.error).toMatch(/'office' acting for them, no longer resolves/)
    expect(ran).toBe(0)
  })

  it('a host that drops the option is caught before the handler runs', async () => {
    const { app, queue, ran } = await boot()
    const real = app.runAs
    const id = await app.runAs('ada', { delegate: 'office' }, () => queue.dispatch('look', {}, { delay: 30 }))
    app.runAs = (who: any, opts: any, fn: any) => real.call(app, who, { tenant: opts.tenant }, fn)
    await until(() => !!queue.find(id)?.error)
    expect(queue.find(id)!.error).toMatch(/resolved the person without it/)
    expect(ran).toEqual([])
  })

  it('a jobs database from before the column takes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fjs-jobs-'))
    closers.push(() => rmSync(dir, { recursive: true, force: true }))
    const file = join(dir, 'jobs.db')
    const first = await boot({ jobs: file })
    await first.queue.stop()
    const raw = new Database(file)
    raw.exec('ALTER TABLE jobs DROP COLUMN delegate_id'); raw.close()
    const { app, queue, ran } = await boot({ jobs: file })
    await app.runAs('ada', { delegate: 'office' }, () => queue.dispatch('look', {}))
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', 'office', 'office', 403])
  })
})

describe('an outbox row written under a pair', () => {
  it('carries the bot to the job', async () => {
    const { app, db, ran } = await boot()
    await app.runAs('ada', { delegate: 'office' }, () => app.service('posts').create({ id: 1, title: 'a' }))
    await app.outbox.deliver()
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', 'office', 'office', 403])
    expect((await db.asSystem().outboxMessage.findMany({}))[0]).toMatchObject({ actorId: 'ada', delegateId: 'office' })
  })

  it('a schema without the column refuses the pair by name, and still takes the person', async () => {
    const { app, ran } = await boot({ fragment: OUTBOX.replace(/^\s*delegateId\s+String\?\n/m, '') })
    await expect(app.runAs('ada', { delegate: 'office' }, () => app.service('posts').create({ id: 1, title: 'a' })))
      .rejects.toThrow()
    await app.runAs('ada', () => app.service('posts').create({ id: 2, title: 'b' }))
    await app.outbox.deliver()
    await until(() => ran.length === 1)
    expect(ran[0]).toEqual(['ada', null, null, 9])
  })
})
