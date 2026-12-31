// A counter's increase into an hour is counted from the last reading before it,
// including when that reading's hour is past retention.
import { test, expect, afterEach, setSystemTime } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '../../litestone/src/index.js'
import { createApp }    from '../index.ts'
import { metrics }      from '../src/plugins/metrics/index.ts'

const HOUR = 3_600_000
const H    = Math.floor(Date.UTC(2026, 0, 10, 12) / HOUR) * HOUR

afterEach(() => setSystemTime())

async function make(opts: Record<string, unknown> = {}) {
  setSystemTime(new Date(H + 4 * HOUR))
  const lite = readFileSync(join(import.meta.dir, '../db/metrics.lite'), 'utf8')
  const db   = await createClient({ schema: `database main { path ":memory:" }\n${lite}` }) as any
  const app  = createApp({ db, logLevel: 'silent' }) as any
  app.configure(metrics(opts))
  const read  = (i: number, value: number, type = 'counter') => app.metrics.record('jobs.done', value, { type, at: H + i * HOUR })
  const hours = async () => (await db.asSystem().metricHour.findMany({ orderBy: { hour: 'asc' } })).map((r: any) => r.increase)
  const raw   = () => db.asSystem().metricPoint.count({})
  return { app, db, read, hours, raw }
}

test('hourly increases add up to the advance across hour boundaries', async () => {
  const t = await make()
  for (const i of [0, 1, 2]) await t.read(i, 100 + i * 10)
  await t.app.metrics.rollupNow()
  expect(await t.hours()).toEqual([0, 10, 10])
})

test('the reading an hour starts from outlives the prune', async () => {
  const t = await make({ rawRetentionMs: HOUR })
  for (const i of [0, 1, 2]) await t.read(i, 100 + i * 10)
  await t.app.metrics.rollupNow()
  // All three hours are past; only the last reading is still needed.
  expect(await t.raw()).toBe(1)
  setSystemTime(new Date(H + 6 * HOUR))
  await t.read(4, 135)
  await t.app.metrics.rollupNow()
  await t.app.metrics.rollupNow()
  expect(await t.hours()).toEqual([0, 10, 10, 15])
  expect(await t.raw()).toBe(1)
  expect(t.app.metrics.stats().refused).toBe(0)
})

test('a reset across the boundary counts the new value', async () => {
  const t = await make()
  await t.read(0, 100)
  await t.read(1, 7)
  await t.app.metrics.rollupNow()
  expect(await t.hours()).toEqual([0, 7])
})

test('a gauge keeps no reading past retention', async () => {
  const t = await make({ rawRetentionMs: HOUR })
  for (const i of [0, 1]) await t.read(i, 100, 'gauge')
  await t.app.metrics.rollupNow()
  expect(await t.raw()).toBe(0)
})
