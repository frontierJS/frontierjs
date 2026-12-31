// A backfill's `done` is what a later contract on the column relies on, so it
// covers every row in the table, and what the app wrote meanwhile stays.

import { describe, test, expect } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { backfill } from '../src/plugins/backfill/index.ts'
import { defineBackfill } from '../src/plugins/backfill/engine.ts'

const BACKFILL = await Bun.file(new URL('../db/backfill.lite', import.meta.url)).text()

const order = (extra = '') => `
model Order {
  id        Int       @id @default(autoincrement())
  reference String
  shippedAt DateTime?
  ${extra}
  @@db(main)
}
`

async function mkBackfill(over: Record<string, unknown> = {}, model = order()) {
  const db = await createClient({ databases: ':memory:', schema: `database main { path "./app.db" }\n${model}\n${BACKFILL}` }) as any
  const handlers = new Map<string, (ctx: { data: unknown }) => Promise<void>>()
  const queue: Array<{ name: string; data: unknown }> = []
  const owned: Record<string, any> = {}
  const app: any = {
    db,
    jobs: {
      handle: (name: string, fn: (ctx: { data: unknown }) => Promise<void>) => { handlers.set(name, fn) },
      async dispatch(name: string, data: unknown) { queue.push({ name, data }); return 'x' },
    },
    logger: { error() {} },
    own: (k: string, v: unknown) => { owned[k] = v },
    registerMetricsSource: () => {},
  }
  const def = defineBackfill({
    name: 'ship', model: 'Order', field: 'shippedAt', chunkSize: 5, duty: 0.5,
    fill: () => new Date('2000-01-01T00:00:00Z'),
    ...over,
  } as never)
  const plugin = backfill([def], { autoStart: true, intervalMs: 100_000 })
  plugin.register!(app)

  async function run() {
    await plugin.boot!(app)
    await plugin.work!(app)
    for (let i = 0; i < 20 && queue.length; i++) {
      const next = queue.shift()!
      await handlers.get(next.name)!({ data: next.data })
    }
    const [row] = await owned.backfills.status()
    return row
  }
  return { db, run }
}

const create = (db: any, data: Record<string, unknown> = {}) =>
  db.asSystem().order.create({ data: { reference: 'ORD', ...data } })

const everyRow = async (db: any) => await db.asSystem().order.findMany({
  orderBy: { id: 'asc' }, withDeleted: true, withTemplates: true, withExpired: true,
})

const years = async (db: any) => (await everyRow(db)).map((r: any) => r.shippedAt && new Date(r.shippedAt).getUTCFullYear())

describe('rows a plain read leaves out', () => {
  test('a soft-deleted row is filled before the run reports done', async () => {
    const t = await mkBackfill({}, order('deletedAt DateTime?\n  @@softDelete'))
    for (let i = 0; i < 3; i++) await create(t.db)
    await t.db.asSystem().order.remove({ where: { id: 2 } })
    const row = await t.run()
    expect(row.status).toBe('done')
    expect(await years(t.db)).toEqual([2000, 2000, 2000])
  })

  test('a template row is filled', async () => {
    const t = await mkBackfill({}, order('isTemplate Boolean @default(false)\n  @@hasTemplates'))
    await create(t.db)
    await create(t.db, { isTemplate: true })
    expect((await t.run()).filled).toBe(2)
    expect(await years(t.db)).toEqual([2000, 2000])
  })

  test('an expired row is filled', async () => {
    const t = await mkBackfill({}, order('expiresAt DateTime?\n  @@expires(expiresAt)'))
    await create(t.db)
    await create(t.db, { expiresAt: new Date('2001-01-01T00:00:00Z') })
    expect((await t.run()).filled).toBe(2)
    expect(await years(t.db)).toEqual([2000, 2000])
  })

  test('a model that declares none of them is filled as before', async () => {
    const t = await mkBackfill()
    for (let i = 0; i < 3; i++) await create(t.db)
    const row = await t.run()
    expect(row.status).toBe('done')
    expect(await years(t.db)).toEqual([2000, 2000, 2000])
  })
})

describe('a write the app makes while fill() runs', () => {
  const racing = async (concurrent: boolean, over: Record<string, unknown> = {}) => {
    let db: any
    const t = await mkBackfill({
      ...over,
      async fill(r: { id: number }) {
        if (concurrent && r.id === 1)
          await db.asSystem().order.update({ where: { id: 1 }, data: { shippedAt: new Date('2030-01-01T00:00:00Z') } })
        return new Date('2000-01-01T00:00:00Z')
      },
    })
    db = t.db
    for (let i = 0; i < 2; i++) await create(db)
    const row = await t.run()
    return { row, years: await years(db) }
  }

  test('survives, and the run still finishes with the right counts', async () => {
    const r = await racing(true)
    expect(r.years).toEqual([2030, 2000])
    expect([r.row.status, r.row.scanned, r.row.filled, r.row.cursor]).toEqual(['done', 2, 1, '2'])
  })

  test('survives under a custom where', async () => {
    const r = await racing(true, { where: { OR: [{ shippedAt: null }, { reference: 'none' }] } })
    expect(r.years).toEqual([2030, 2000])
  })

  test('control: no concurrent write', async () => {
    const r = await racing(false)
    expect(r.years).toEqual([2000, 2000])
    expect(r.row.filled).toBe(2)
  })
})
