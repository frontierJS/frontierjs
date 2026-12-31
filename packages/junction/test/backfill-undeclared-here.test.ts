// A chunk claimed by a replica that does not declare the backfill is retried,
// never marked done, and a declaring replica picks the run up again.
import { test, expect } from 'bun:test'
import { createClient }   from '../../litestone/src/index.js'
import { backfill }       from '../src/plugins/backfill/index.ts'
import { defineBackfill } from '../src/plugins/backfill/engine.ts'

const BACKFILL = await Bun.file(new URL('../db/backfill.lite', import.meta.url)).text()
const SCHEMA = `
database main { path "./app.db" }
model Order {
  id        Int       @id @default(autoincrement())
  shippedAt DateTime?
  @@db(main)
}
${BACKFILL}
`

const ship = defineBackfill({
  name: 'ship', model: 'Order', field: 'shippedAt', chunkSize: 5, duty: 0.5,
  fill: () => new Date('2000-01-01T00:00:00.000Z'),
} as never)

async function replica(db: unknown, defs: unknown[], sent: Array<{ id: string }>) {
  let handler: (ctx: { data: { name: string } }) => Promise<void> = async () => {}
  const app: any = {
    db, logger: { error() {} }, own() {}, registerMetricsSource() {},
    jobs: {
      handle: (_: string, fn: typeof handler) => { handler = fn },
      dispatch: async (_: string, __: unknown, o: { id: string }) => {
        if (!sent.some(s => s.id === o.id)) sent.push(o)
      },
    },
  }
  const plugin = backfill(defs as never, { intervalMs: 100_000 })
  plugin.register!(app)
  await plugin.boot!(app)
  await plugin.work!(app)
  await plugin.shutdown!(app)
  return { run: (name: string) => handler({ data: { name } }) }
}

async function setup() {
  const db = await createClient({ databases: ':memory:', schema: SCHEMA }) as any
  await db.asSystem().order.create({ data: {} })
  const sent: Array<{ id: string }> = []
  await replica(db, [ship], sent)
  const row = () => db.asSystem().backfillRun.findFirst({ where: { name: 'ship' } })
  return { db, sent, row }
}

test('the job fails on a replica that does not declare it, and a declaring sweep queues a new chunk', async () => {
  const t   = await setup()
  const old = await replica(t.db, [], t.sent)
  await expect(old.run('ship')).rejects.toThrow('not declared by this replica')
  expect((await t.row()).status).toBe('failed')
  expect(t.sent).toHaveLength(1)
  const next = await replica(t.db, [ship], t.sent)
  expect(t.sent).toHaveLength(2)
  await next.run('ship')
  expect((await t.row()).status).toBe('done')
})

test('a paused run stays paused', async () => {
  const t = await setup()
  await t.db.asSystem().backfillRun.updateMany({ where: { name: 'ship' }, data: { status: 'paused' } })
  const old = await replica(t.db, [], t.sent)
  await expect(old.run('ship')).rejects.toThrow()
  expect((await t.row()).status).toBe('paused')
})
