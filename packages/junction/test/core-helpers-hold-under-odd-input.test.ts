import { describe, test, expect } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { fingerprint } from '@frontierjs/toolbelt/bearer'
import { createApp, createService, defaultConfig, $ } from '../index.ts'
import { createLogger } from '../src/core/logger.ts'
import { createMemoryCache, createSqliteCache } from '../src/cache/index.ts'
import { bearerClaim, cookie, header, BEARER } from '../src/core/bearer.ts'
import { enterRequest } from '../src/core/context.ts'
import { buildService } from '../src/core/service.ts'
import { circuitBreaker } from '../src/core/hooks-resilience.ts'
import { createRateLimiter } from '../src/core/rate-limit.ts'
import { NotFound } from '../src/core/errors.ts'

const KEY = 'test-app-secret'

async function client(schema: string, claims: string[] = []): Promise<any> {
  return createClient({ db: ':memory:', schema, claims })
}

const digest = (token: string, purpose: string) => fingerprint(token, { key: KEY, purpose })

function appOf(opts: Record<string, unknown>, name: string, methods: Record<string, unknown>) {
  const app = createApp(opts as never)
  app.services.register(buildService({ name, ...methods } as never))
  return app
}


/** A raw route context as redeem() reads it. */
function redeemCtx(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const cookies: string[] = []
  return {
    cookies,
    ctx: {
      body, headers, user: null,
      setCookie: (_n: string, v: string) => { cookies.push(v) },
      json: (b: unknown, s = 200) => Response.json(b, { status: s }),
    } as never,
  }
}

function breaker(impl: (id: unknown) => Promise<unknown>, timeout = 30) {
  const events: string[] = []
  const app = createApp()
  app.services.register(createService({
    name: 'rates',
    hooks: { around: { all: [circuitBreaker({ threshold: 2, timeout, onOpen: () => events.push('open'), onClose: () => events.push('close') })] } },
    async get(ctx: any) { return impl(ctx.id) },
  }))
  const call = (id: unknown) => app.service('rates').get(id as never).then(() => 200, (e: any) => e.status as number)
  return { call, events }
}

describe('logger: an unknown level', () => {
  const lines = (level: string) => {
    const seen: string[] = []
    try {
      const log = createLogger({ level: level as never, writers: [e => seen.push(e.level)] })
      log.debug('d'); log.error('e')
    } catch { return 'refused' }
    return seen
  }

  for (const bad of ['warning', 'DEBUG_', 'WARN'])
    test(`level ${bad} is refused or does not log debug`, () => {
      const got = lines(bad)
      expect(got === 'refused' || !got.includes('debug')).toBe(true)
    })
  test("control level 'warn' drops debug", () => {
    expect(lines('warn')).toEqual(['error'])
  })
})

describe('logger: a value that is not an Error', () => {
  const entry = (err: unknown, data?: Record<string, unknown>) => {
    let got = ''
    createLogger({ level: 'info', writers: [e => { got = JSON.stringify(e) }] }).error('job failed', err, data)
    return got
  }

  test('a thrown string reaches the line', () => {
    expect(entry('boom: disk full')).toContain('boom: disk full')
  })
  test('the data argument survives an undefined error', () => {
    expect(entry(undefined, { jobId: 7 })).toContain('"jobId":7')
  })
  test('control an Error with data keeps both', () => {
    const line = entry(new Error('boom: disk full'), { jobId: 7 })
    expect(line).toContain('boom: disk full')
    expect(line).toContain('"jobId":7')
  })
})

describe('logger: a BigInt or a cycle', () => {
  const printed = (format: 'json' | 'pretty', data: Record<string, unknown>) => {
    const out: string[] = []
    const was = { log: console.log, error: console.error, warn: console.warn, o: process.stdout.write, e: process.stderr.write }
    const take = (...a: unknown[]) => { out.push(a.map(String).join(' ')); return true }
    console.log = console.error = console.warn = take
    process.stdout.write = process.stderr.write = take as never
    try { createLogger({ level: 'info', format }).error('write failed', new Error('disk full'), data) }
    finally {
      console.log = was.log; console.error = was.error; console.warn = was.warn
      process.stdout.write = was.o; process.stderr.write = was.e
    }
    return out.join('\n')
  }

  const cycle: Record<string, unknown> = {}
  cycle.self = cycle

  for (const format of ['json', 'pretty'] as const) {
    test(`${format} a BigInt in data still prints the line`, () => {
      expect(printed(format, { id: 1n })).toContain('write failed')
    })
    test(`${format} a cycle in data still prints the line`, () => {
      expect(printed(format, { cycle })).toContain('write failed')
    })
    test(`${format} control a number prints`, () => {
      expect(printed(format, { id: 1 })).toContain('write failed')
    })
  }
})

describe('cache: invalidation during a flight', () => {
  for (const [driver, make] of [['memory', createMemoryCache], ['sqlite', createSqliteCache]] as const) {
    for (const how of ['remove', 'clear'] as const) {
      test(`${driver}: ${how}() during an in-flight getOrSet is not undone`, async () => {
        const cache = make()
        let release!: (v: string) => void
        const first = cache.getOrSet('x', () => new Promise<string>(r => { release = r }))
        if (how === 'remove') cache.remove('x'); else cache.clear()
        const second = cache.getOrSet('x', () => 'new')
        release('old')
        await first
        expect(await second).toBe('new')
        expect(cache.get<string>('x')).not.toBe('old')
        cache.destroy()
      })
    }
    test(`control ${driver}: remove() after the factory settled`, async () => {
      const cache = make()
      await cache.getOrSet('x', () => 'old')
      cache.remove('x')
      expect(await cache.getOrSet('x', () => 'new')).toBe('new')
      cache.destroy()
    })
  }
})

describe('bearerClaim: a deep claim column', () => {
  const SCHEMA = `
    model Workspace {
      id    Int    @id @default(autoincrement())
      orgId Int
      pages Page[]
      @@gate(8)
    }
    model Page {
      id          Int       @id @default(autoincrement())
      workspaceId Int
      workspace   Workspace @relation(fields: [workspaceId], references: [id])
      links       Link[]
      @@gate(8)
    }
    model Link {
      id        Int    @id @default(autoincrement())
      pageId    Int
      page      Page   @relation(fields: [pageId], references: [id])
      tokenHash String @unique @guarded
      @@gate(8)
    }
  `

  async function claimOf(column: string) {
    const db = await client(SCHEMA, ['org'])
    const sys = db.asSystem()
    await sys.workspace.create({ data: { orgId: 42 } })
    await sys.page.create({ data: { workspaceId: 1 } })
    await sys.link.create({ data: { pageId: 1, tokenHash: await digest('tok', 'link.tokenHash') } })
    let auth: any
    const app = appOf({ db, principal: bearerClaim({ from: header('x-link'), model: 'link', column: 'tokenHash', key: KEY, claims: { org: column } }) },
      'who', { async find() { auth = ($.db as any).$auth; return [] } })
    const h = { 'x-link': 'tok' }
    await enterRequest({ origin: 'http', headers: h, caller: { headers: h } } as never, () => app.service('who').find({}))
    return auth?.org
  }

  test('a claim column two relations deep resolves', async () => {
    expect(await claimOf('page.workspace.orgId')).toBe(42)
  })

  test('control a claim column one relation deep', async () => {
    expect(await claimOf('page.workspaceId')).toBe(1)
  })
})

describe('bearerClaim: a key function in redeem()', () => {
  const SCHEMA = `
    model PortalLink {
      id        Int    @id @default(autoincrement())
      clientId  Int
      tokenHash String @unique @guarded
      @@gate(8)
    }
  `

  async function redeem(key: any) {
    const db = await client(SCHEMA)
    await db.asSystem().portalLink.create({ data: { clientId: 1, tokenHash: await digest('tok', 'portalLink.tokenHash.link') } })
    const r = bearerClaim({ from: cookie('portal'), model: 'portalLink', column: 'tokenHash', key, claims: {} })
    const { ctx } = redeemCtx({ token: 'tok' }, { 'x-tenant': 'a' })
    return (await r.redeem(db)(ctx)).status
  }

  test('a key function written against ServiceContext works in redeem()', async () => {
    expect(await redeem((ctx: any) => (ctx.caller.headers['x-tenant'] === 'a' ? KEY : 'other'))).toBe(200)
  })

  test('control a string key', async () => {
    expect(await redeem(KEY)).toBe(200)
  })
})

describe('bearerClaim: a link redeemed twice at once', () => {
  const SCHEMA = `
    model PortalLink {
      id        Int    @id @default(autoincrement())
      clientId  Int
      tokenHash String @unique @guarded
      @@gate(8)
    }
  `

  async function redeemTwice(together: boolean) {
    const db = await client(SCHEMA)
    await db.asSystem().portalLink.create({ data: { clientId: 1, tokenHash: await digest('tok', 'portalLink.tokenHash.link') } })
    const handler = bearerClaim({ from: cookie('portal'), model: 'portalLink', column: 'tokenHash', key: KEY, claims: {} }).redeem(db)
    const one = () => handler(redeemCtx({ token: 'tok' }).ctx).then(r => r.status, e => e.status)
    return together ? Promise.all([one(), one()]) : [await one(), await one()]
  }

  test('two concurrent redeems of one link admit one', async () => {
    expect((await redeemTwice(true)).sort()).toEqual([200, 401])
  })

  test('control two redeems one after the other admit one', async () => {
    expect(await redeemTwice(false)).toEqual([200, 401])
  })
})

describe('errors: a production 500', () => {
  async function body(err: () => Error) {
    const was = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    const app = createApp({ config: { ...defaultConfig, port: 0 } })
    app.get('/boom', () => { throw err() })
    await app.start()
    const res = await app.http.fetch(new Request('http://localhost/boom'))
    const out = await res.text()
    await app.stop()
    process.env.NODE_ENV = was
    return { status: res.status, out }
  }

  test('a production 500 does not publish an AggregateError list', async () => {
    const r = await body(() => new AggregateError([Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432'), { code: 'ECONNREFUSED', address: '10.0.0.5', port: 5432 })]))
    expect(r.status).toBe(500)
    expect(r.out).not.toContain('10.0.0.5')
  })

  test('control a plain Error in production says nothing of its cause', async () => {
    const r = await body(() => new Error('connect ECONNREFUSED 10.0.0.5:5432'))
    expect(r.status).toBe(500)
    expect(r.out).not.toContain('10.0.0.5')
  })
})

describe('circuitBreaker: the half-open probe', () => {
  async function run(concurrent: number) {
    let ran = 0
    const { call } = breaker(async id => {
      if (id === 'fail') throw new Error('down')
      ran++
      await Bun.sleep(30)
      return {}
    })
    await call('fail'); await call('fail')
    await Bun.sleep(45)
    await Promise.all(Array.from({ length: concurrent }, (_, i) => call('ok' + i)))
    return ran
  }

  test('half-open lets one probe through', async () => {
    expect(await run(5)).toBe(1)
  })

  test('control one call after the timeout runs', async () => {
    expect(await run(1)).toBe(1)
  })
})

describe('circuitBreaker: a call admitted before opening', () => {
  async function run(slow: boolean) {
    let release!: () => void
    const { call, events } = breaker(async id => {
      if (id === 'fail') throw new Error('down')
      if (id === 'slow') await new Promise<void>(r => { release = r })
      return {}
    }, 60_000)
    const a = slow ? call('slow') : null
    await Bun.sleep(5)
    await call('fail'); await call('fail')
    if (a) { release(); await a }
    return { next: await call('after'), events }
  }

  test('a slow call from before the circuit opened does not close it', async () => {
    expect(await run(true)).toEqual({ next: 503, events: ['open'] })
  })

  test('control the circuit stays open with no slow call', async () => {
    expect(await run(false)).toEqual({ next: 503, events: ['open'] })
  })
})

describe('circuitBreaker: a caller 4xx', () => {
  async function run(missing: number) {
    const { call } = breaker(async id => {
      if (id === 'missing') throw new NotFound('no such rate')
      return {}
    }, 60_000)
    for (let i = 0; i < missing; i++) await call('missing')
    return call('exists')
  }

  test('404s from one caller do not open the circuit', async () => {
    expect(await run(2)).toBe(200)
  })

  test('control below the threshold', async () => {
    expect(await run(1)).toBe(200)
  })
})

describe('rateLimit: the sweep timer', () => {
  async function sweeps(window: string) {
    const real = globalThis.setInterval
    let fired = 0
    globalThis.setInterval = ((fn: () => void, ms: number) => real(() => { fired++; fn() }, ms)) as never
    const limiter = createRateLimiter({ max: 5, window }, () => 'k')
    globalThis.setInterval = real
    await Bun.sleep(100)
    limiter.dispose()
    return fired
  }

  test('a 30 day window does not sweep every millisecond', async () => {
    const n = await sweeps('30 days')
    expect(n).toBe(0)
  })

  test('control a 1 day window', async () => {
    expect(await sweeps('1 day')).toBe(0)
  })
})

describe('rateLimit: a max that is not a number', () => {
  /** Statuses of four requests through the config door an app uses. */
  async function statuses(rateLimit: Record<string, unknown>) {
    const app = createApp({ config: { ...defaultConfig, port: 0, http: { ...defaultConfig.http, rateLimit } } as never })
    app.get('/x', (ctx: any) => ctx.json({}))
    await app.start()
    const out: number[] = []
    for (let i = 0; i < 4; i++) out.push((await app.http.fetch(new Request('http://localhost/x'))).status)
    await app.stop()
    return out
  }

  for (const [label, max] of [['undefined', undefined], ['NaN', NaN]] as const) {
    test(`max ${label} is refused at construction`, () => {
      expect(() => createRateLimiter({ max: max as never, window: '1m' }, () => 'k')).toThrow()
    })
  }

  test('a config rateLimit with no max does not boot and admit everything', async () => {
    const r = await statuses({ window: '1m' }).catch(e => 'refused: ' + e.message)
    expect(Array.isArray(r) && r.every(s => s === 200)).toBe(false)
  })

  test('control max 2 refuses the third', async () => {
    expect(await statuses({ max: 2, window: '1m' })).toEqual([200, 200, 429, 429])
  })
})
