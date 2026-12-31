import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '../../litestone/src/index.js'
import { createApp, defaultConfig } from '../index.ts'
import { createLogger, type LogEntry } from '../src/core/logger.ts'
import { checkAttachment } from '../src/core/attachments.ts'
import { createScheduler } from '../src/scheduler/index.ts'
import { openapi } from '../src/plugins/openapi/index.ts'
import { metrics } from '../src/plugins/metrics/index.ts'

function mkApp(extra: object = {}) {
  const entries: LogEntry[] = []
  const app: any = createApp({
    logger: createLogger({ level: 'debug', writers: [(e: LogEntry) => { entries.push(e) }] }),
    config: { port: 0, http: { ...defaultConfig.http, drainTimeout: 250 } },
    ...extra,
  })
  return { app, entries }
}

const attached = (note: object, env: Record<string, string>) =>
  checkAttachment('s', { env: { URL: { type: 'url', required: true }, NOTE: note } as never }, env)

test('an unset required:false key does not make a service half-bound', () => {
  const r = attached({ type: 'string', required: false }, { URL: 'https://x.test' })
  expect({ state: r.state, fatal: r.fatal }).toEqual({ state: 'bound', fatal: false })
})

test('an unset required key still makes a service half-bound', () => {
  expect(attached({ type: 'string', required: true }, { URL: 'https://x.test' }).state).toBe('partial')
})

test('a set required:false key does not make a service partial', () => {
  expect(attached({ type: 'string', required: false }, { NOTE: 'n' }).state).toBe('unbound')
})

test('a once() job whose time passed while paused runs on resume, once', async () => {
  const s = createScheduler()
  let n = 0
  const h = s.once(5, () => { n++ })
  h.pause()
  await Bun.sleep(20)
  expect(n).toBe(0)
  h.resume()
  h.pause()
  h.resume()
  await Bun.sleep(10)
  expect(n).toBe(1)
  expect(s.list()).toEqual([])
  s.destroy()
})

test('a once() job resumed before its time waits for it', async () => {
  const s = createScheduler()
  let n = 0
  const h = s.once(30, () => { n++ })
  h.pause()
  h.resume()
  expect(n).toBe(0)
  await Bun.sleep(50)
  expect(n).toBe(1)
  s.destroy()
})

test('the default API server is the origin serving the docs, and a stated one wins', async () => {
  for (const [servers, url] of [[undefined, '/'], [[{ url: 'https://api.test' }], 'https://api.test']] as const) {
    const { app } = mkApp()
    app.configure(openapi({ title: 't', version: '1', ...(servers ? { servers: [...servers] } : {}) }))
    await app.start()
    const spec: any = await (await fetch(`http://127.0.0.1:${app.http.port}/openapi.json`)).json()
    await app.stop()
    expect(spec.servers[0].url).toBe(url)
  }
})

const metricWarnings = (entries: LogEntry[]) => entries.filter(e => e.level === 'warn' && /metrics\(\)/.test(e.message))

test('metrics() with nowhere to store points warns once at startup', async () => {
  const { app, entries } = mkApp()
  app.configure(metrics())
  await app.start()
  await app.metrics.record('x', 1)
  await app.metrics.scrapeNow()
  await app.stop()
  expect(metricWarnings(entries)).toHaveLength(1)
})

test('metrics() with a db keeps the reading and says nothing', async () => {
  const lite = readFileSync(join(import.meta.dir, '../db/metrics.lite'), 'utf8')
  const db = await createClient({ schema: `database main { path ":memory:" }\n${lite}` }) as any
  const { app, entries } = mkApp({ db })
  app.configure(metrics())
  await app.start()
  await app.metrics.record('x', 1)
  await app.stop()
  expect(await db.asSystem().metricPoint.count({ where: { value: 1 } })).toBeGreaterThan(0)
  expect(metricWarnings(entries)).toHaveLength(0)
})
