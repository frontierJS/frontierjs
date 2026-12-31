// What an app's own lifecycle owes: one shutdown however many times it is asked
// for, nothing left running by a start that failed, and a config, an env and a
// service folder that are read as they were written.

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createApp } from '../index.ts'
import { loadConfig } from '../src/config/index.ts'
import { enterRequest, reenterAs, requestMeta } from '../src/core/context.ts'
import { checkEnvField, generateEnvExample } from '../src/core/env.ts'
import { autoloadRoutes, findServiceFiles } from '../src/core/loader.ts'

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'junction-lifecycle-'))
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  return dir
}

describe('stop()', () => {
  async function shutdownLog(stops: number): Promise<string[]> {
    const app = createApp({ logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1' } })
    const log: string[] = []
    app.configure({ name: 'p', shutdown: async () => { log.push('shutdown'); await Bun.sleep(20) } })
    app.get('/slow', async ctx => { await Bun.sleep(150); log.push('handler done'); return ctx.json({}) })
    await app.start()
    const res = fetch(`http://127.0.0.1:${app.http.port}/slow`).then(r => r.status, () => 'reset')
    await Bun.sleep(30)
    await Promise.all(Array.from({ length: stops }, () => app.stop()))
    log.push(`status ${await res}`)
    return log
  }

  test('two overlapping calls shut each plugin down once, after the drain', async () => {
    expect(await shutdownLog(2)).toEqual(['handler done', 'shutdown', 'status 200'])
  })

  test('one call shuts down once, after the drain', async () => {
    expect(await shutdownLog(1)).toEqual(['handler done', 'shutdown', 'status 200'])
  })

  async function ticksAfterClose(shutdownTakes: number, registerLate = false): Promise<number> {
    const app = createApp({ logLevel: 'silent' })
    let closed = false
    let late = 0
    const tick = () => { if (closed) late++ }
    app.configure({ name: 'later', shutdown: async () => { await Bun.sleep(shutdownTakes) } })
    app.configure({ name: 'res', shutdown: () => {
      closed = true
      if (registerLate) app.scheduler.every('30ms', tick)
    } })
    app.scheduler.every('30ms', tick)
    await app._startForTest()
    await Bun.sleep(50)
    await app.stop()
    return late
  }

  test('no scheduled job runs after a plugin has shut down', async () => {
    // Plugins shut down in reverse: `res` closes first, then the slow one.
    expect(await ticksAfterClose(200)).toBe(0)
  })

  test('a job registered during the shutdown never fires', async () => {
    expect(await ticksAfterClose(200, true)).toBe(0)
  })

  test('with instant shutdowns no job runs after close', async () => {
    expect(await ticksAfterClose(0)).toBe(0)
  })
})

describe('a start() that fails', () => {
  async function failedStart(how: 'port' | 'boot' | 'work') {
    const holder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
    const app = createApp({ logLevel: 'silent', config: { port: holder.port, hostname: '127.0.0.1' } })
    const log: string[] = []
    app.configure({ name: 'p', boot: () => { log.push('boot') }, work: () => { log.push('work') }, shutdown: () => { log.push('shutdown') } })
    if (how !== 'port') app.configure({ name: 'bad', [how]: () => { throw new Error('no') } })
    await app.start().then(() => log.push('started'), () => log.push('rejected'))
    const atReject = [...log]
    await app.stop()
    holder.stop(true)
    return { atReject, afterStop: log }
  }

  test('at listen shuts the booted plugins down, once', async () => {
    const { atReject, afterStop } = await failedStart('port')
    expect(atReject).toEqual(['boot', 'work', 'shutdown', 'rejected'])
    expect(afterStop).toEqual(atReject)
  })

  test('at work shuts them down, once', async () => {
    const { atReject, afterStop } = await failedStart('work')
    expect(atReject).toEqual(['boot', 'work', 'shutdown', 'rejected'])
    expect(afterStop).toEqual(atReject)
  })

  test('at boot shuts them down', async () => {
    expect((await failedStart('boot')).atReject).toEqual(['boot', 'shutdown', 'rejected'])
  })
})

describe('app.runAs inside a request', () => {
  const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
  const req = {
    origin: 'http' as const, correlationId: 'req-1', traceparent, idempotencyKey: 'k1',
    caller: { ip: '1.2.3.4', userAgent: 'ua', headers: { authorization: 'Bearer abc', 'x-workspace-id': '7' } },
  }

  test("keeps the request's correlation id, trace and caller address", async () => {
    const app = createApp({ logLevel: 'silent' })
    const got = await enterRequest(req, () => app.runAs(null, () => ({ id: app.correlationId(), meta: requestMeta() })))
    expect(got.id).toBe('req-1')
    expect(got.meta).toMatchObject({ traceparent, caller: { ip: '1.2.3.4', userAgent: 'ua' } })
  })

  test("carries none of the caller's headers and no idempotency key to the other principal", async () => {
    const app = createApp({ logLevel: 'silent' })
    const meta = await enterRequest(req, () => app.runAs(null, () => requestMeta()))
    expect(meta?.caller?.headers).toEqual({})
    expect(meta?.idempotencyKey).toBeUndefined()
  })

  test('outside a request it mints an id and names no caller', async () => {
    const app = createApp({ logLevel: 'silent' })
    const meta = await app.runAs(null, () => requestMeta())
    expect(meta?.correlationId).toMatch(/^[0-9a-f]{32}$/)
    expect(meta?.caller).toBeUndefined()
  })

  test('reenterAs keeps them', () => {
    const got = enterRequest(req, () => reenterAs({ id: 'x' } as never, () => requestMeta()))
    expect(got).toMatchObject({ correlationId: 'req-1', caller: { ip: '1.2.3.4' } })
  })
})

describe('config', () => {
  async function cacheAfterStart(from: 'file' | 'opts') {
    const cache = { maxSize: 2, defaultTtl: '30ms' }
    const root = tree({
      'src/.keep': '',
      'config/junction.config.js': from === 'file' ? `export default { app: { cache: ${JSON.stringify(cache)} } }` : 'export default {}',
    })
    const app = createApp({ root: `${root}/src`, logLevel: 'silent', ...(from === 'file' ? {} : { config: { cache } }) } as never)
    const registered = app.cache
    await app._startForTest()
    for (const k of ['a', 'b', 'c']) app.cache.set(k, k)
    const held = ['a', 'b', 'c'].filter(k => app.cache.get(k) !== undefined)
    await Bun.sleep(50)
    const expired = app.cache.get('c') === undefined
    const same = app.cache === registered
    await app.stop()
    return { held, expired, same }
  }

  test('cache settings in junction.config.js reach app.cache, the object a plugin already holds', async () => {
    expect(await cacheAfterStart('file')).toEqual({ held: ['b', 'c'], expired: true, same: true })
  })

  test('the same settings in opts.config reach it', async () => {
    expect(await cacheAfterStart('opts')).toEqual({ held: ['b', 'c'], expired: true, same: true })
  })

  async function bootWithOrigins(origins: unknown) {
    const app = createApp({ logLevel: 'silent', config: { http: { cors: { origins } } } } as never)
    await app._startForTest()
    const res = await app.http.fetch(new Request('http://localhost/none', { headers: { origin: 'https://x.test' } }))
    await app.stop()
    return res.headers.get('access-control-allow-origin')
  }

  test('one cors origin written as a string starts and is allowed', async () => {
    expect(await bootWithOrigins('https://x.test')).toBe('https://x.test')
  })
  test("'*' written as a string starts and is allowed", async () => {
    expect(await bootWithOrigins('*')).toBe(await bootWithOrigins(['*']))
  })
  test('a list starts and is allowed', async () => {
    expect(await bootWithOrigins(['https://x.test'])).toBe('https://x.test')
  })

  class Sdk { send() { return 'sent' } }

  test('a class instance, Set, Date and RegExp survive createApp', () => {
    const c = createApp({ config: { sdk: new Sdk(), allow: new Set(['a']), since: new Date(0), re: /x/ } as never }).config as any
    expect(c.sdk.send()).toBe('sent')
    expect(c.allow.has('a')).toBe(true)
    expect(c.since.getTime()).toBe(0)
    expect(c.re.test('x')).toBe(true)
  })

  test('plain objects are copied; arrays and functions survive', () => {
    const fn = () => 1
    const sdk = { a: [1] }
    const c = createApp({ config: { sdk, fn } as never }).config as any
    expect(c.sdk).toEqual({ a: [1] })
    expect(c.sdk).not.toBe(sdk)
    expect(c.fn).toBe(fn)
  })

  const body = "export default { app: { port: 4999, name: 'mine' } }\n"
  const load = (files: Record<string, string>) =>
    loadConfig(tree(files)).then(c => ({ name: c.name, port: c.port }), (e: Error) => ({ error: e.message }))

  test('junction.config.js importing a missing file fails the load', async () => {
    expect(await load({ 'junction.config.js': "import x from './not-there.js'\n" + body }))
      .toEqual({ error: expect.stringContaining('failed to load') })
  })
  // The import is used: Bun drops an unused one from a .ts file.
  test('default.ts importing an uninstalled package fails the load', async () => {
    expect(await load({ 'default.ts': "import x from 'junction-not-installed'\nexport default { name: x }\n" }))
      .toEqual({ error: expect.stringContaining('failed to load') })
  })
  test('the same file without the import loads', async () => {
    expect(await load({ 'junction.config.js': body })).toEqual({ name: 'mine', port: 4999 })
  })
})

describe('a json env field', () => {
  for (const def of [{ a: 1 }, [], null]) {
    test(`uses the default ${JSON.stringify(def)} when unset`, () => {
      const r = checkEnvField('CFG', { type: 'json', default: def }, undefined)
      expect({ value: r.value, error: r.error }).toEqual({ value: def, error: undefined })
    })
  }

  test('parses a default written as text, and a set value over an object default', () => {
    expect(checkEnvField('CFG', { type: 'json', default: '{"a":1}' }, undefined).value).toEqual({ a: 1 })
    expect(checkEnvField('CFG', { type: 'json', default: { a: 1 } }, '{"b":2}').value).toEqual({ b: 2 })
  })

  test('is written to .env.example as JSON', () => {
    expect(generateEnvExample({ CFG: { type: 'json', default: { a: 1 } } })).toContain(`CFG='{"a":1}'`)
  })
})

describe('the loader', () => {
  const service = 'export default { find: async () => [] }'

  test('finds a symlinked service file and a symlinked folder', async () => {
    const dir = tree({ 'shared/a.service.ts': service, 'shared/sub/c.service.ts': service, 'services/b.service.ts': service })
    symlinkSync(join(dir, 'shared/a.service.ts'), join(dir, 'services/a.service.ts'))
    symlinkSync(join(dir, 'shared/sub'), join(dir, 'services/linked'))
    const found = (await findServiceFiles(join(dir, 'services'))).map(f => basename(f)).sort()
    expect(found).toEqual(['a.service.ts', 'b.service.ts', 'c.service.ts'])
  })

  async function answer(file: string, path: string, opts: { linked?: boolean } = {}) {
    const dir = tree({ [`${opts.linked ? 'shared' : 'routes'}/${file}`]: 'export const GET = (ctx) => ctx.json({})', 'routes/.keep': '' })
    if (opts.linked) symlinkSync(join(dir, 'shared', dirname(file)), join(dir, 'routes', dirname(file)))
    const app = createApp({ logLevel: 'silent' })
    const reports: string[] = []
    await autoloadRoutes({ dir: join(dir, 'routes'), app: app as never, report: (_k, f) => reports.push(f) })
    await app._startForTest()
    const { status } = await app.http.fetch(new Request(`http://localhost${path}`))
    await app.stop()
    return { status, reports }
  }

  test('mounts a route in a symlinked folder', async () => {
    expect(await answer('u/list.ts', '/u/list', { linked: true })).toEqual({ status: 200, reports: [] })
  })

  for (const [file, path, segment] of [['u/[user-id].ts', '/u/42', '[user-id]'], ['f/[...rest].ts', '/f/a', '[...rest]']]) {
    test(`reports ${file}, whose bracketed segment captures nothing`, async () => {
      const { status, reports } = await answer(file!, path!)
      expect(status).toBe(404)
      expect(reports).toEqual([expect.stringContaining(`'${segment}'`)])
    })
  }

  test('[id] captures', async () => {
    expect(await answer('u/[id].ts', '/u/42')).toEqual({ status: 200, reports: [] })
  })
})
