// An hour row outlives the raw readings it was folded from, so a later pass
// over fewer of them must not replace it.

import { describe, test, expect, afterEach, setSystemTime } from 'bun:test'
import { readFileSync } from 'node:fs'
import { createClient } from '../../litestone/src/index.js'
import { createApp } from '../src/core/app.ts'
import { metrics } from '../src/plugins/metrics/index.ts'

const HOUR = 3_600_000
const H    = Date.UTC(2026, 0, 10, 12)
const SCHEMA = readFileSync(new URL('../db/metrics.lite', import.meta.url), 'utf8')

afterEach(() => { setSystemTime() })

async function mkStore() {
  setSystemTime(new Date(H + HOUR))
  const db  = await createClient({ schema: `database main { path ":memory:" }\n${SCHEMA}` }) as any
  const app = createApp({ db, logLevel: 'silent' }) as any
  app.configure(metrics())
  const api = app.metrics

  async function rollupAt(t: number) {
    setSystemTime(new Date(t))
    await api.rollupNow()
  }
  const hours = async () => await db.asSystem().metricHour.findMany({ orderBy: { hour: 'asc' } })
  const raw   = async () => await db.asSystem().metricPoint.count({}) as number
  return { api, rollupAt, hours, raw }
}

/** One reading a minute through hour H, the values 1 to 60. */
async function fillHour(api: any, type: 'gauge' | 'counter' = 'gauge') {
  for (let i = 0; i < 60; i++) await api.record('queue.depth', i + 1, { at: H + i * 60_000, type })
}

const figures = (r: any) => ({ sum: r.sum, count: r.count, min: r.min, max: r.max, increase: r.increase })
const WHOLE   = { sum: 1830, count: 60, min: 1, max: 60, increase: null }

// The default retention is 48h, so these instants cut hour H in half.
const MID   = H + 48 * HOUR + 30 * 60_000
const LATER = H + 49 * HOUR + 30 * 60_000

describe('an hour row once folded', () => {
  test('still covers every reading after a later pass, and the raw is pruned', async () => {
    const t = await mkStore()
    await fillHour(t.api)
    await t.rollupAt(MID)
    expect(await t.raw()).toBe(60)
    await t.rollupAt(LATER)
    expect((await t.hours()).map(figures)).toEqual([WHOLE])
    expect(await t.raw()).toBe(0)
  })

  test('control: one pass keeps the whole hour', async () => {
    const t = await mkStore()
    await fillHour(t.api)
    await t.rollupAt(MID)
    expect((await t.hours()).map(figures)).toEqual([WHOLE])
  })

  test('keeps a counter increase', async () => {
    const t = await mkStore()
    await fillHour(t.api, 'counter')
    await t.rollupAt(MID)
    await t.rollupAt(LATER)
    expect((await t.hours())[0].increase).toBe(59)
    // One reading stays, for the next hour to start from.
    expect(await t.raw()).toBe(1)
  })

  test('is not replaced by a reading that arrives after its raw was pruned, which is kept raw', async () => {
    const t = await mkStore()
    await fillHour(t.api)
    await t.rollupAt(LATER)
    expect(await t.raw()).toBe(0)
    await t.api.record('queue.depth', 500, { at: H + 5 * 60_000 })
    await t.rollupAt(LATER + HOUR)
    expect((await t.hours()).map(figures)).toEqual([WHOLE])
    expect(await t.raw()).toBe(1)
    expect(t.api.stats().refused).toBe(1)
  })

  test('a pruned later hour does not take the kept raw of an earlier one', async () => {
    const t = await mkStore()
    await fillHour(t.api)
    await t.rollupAt(LATER)
    await t.api.record('queue.depth', 500, { at: H + 5 * 60_000 })
    await t.api.record('queue.depth', 7, { at: H + HOUR })
    await t.rollupAt(LATER + HOUR)
    expect(await t.raw()).toBe(1)
    expect((await t.hours()).map((r: any) => r.count)).toEqual([60, 1])
  })

  test('takes a late reading while its raw is all still there', async () => {
    const t = await mkStore()
    await t.api.record('queue.depth', 1, { at: H })
    await t.rollupAt(H + 2 * HOUR)
    await t.api.record('queue.depth', 2, { at: H + 60_000 })
    await t.rollupAt(H + 3 * HOUR)
    expect((await t.hours()).map((r: any) => r.count)).toEqual([2])
  })
})
