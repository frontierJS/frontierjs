// Each of these failed by answering: a duration read as seconds, a value the
// validator let through or changed, a listener run twice, a request sent wrong.

import { test, expect, afterEach, describe } from 'bun:test'
import { parseTtl, parseTtlOrNull } from '../src/config/index.ts'
import { createMemoryCache } from '../src/cache/index.ts'
import { createRateLimiter } from '../src/core/rate-limit.ts'
import { createSchema, v } from '../src/core/schema.ts'
import { createEventBus } from '../src/events/index.ts'
import { createScheduler } from '../src/scheduler/index.ts'
import { createStubAuth, createTestApp, request } from '../src/testing/index.ts'
import { bearerPrincipal } from '../src/auth/credentials.ts'
import { J, mkApp, http, stopAll } from './request-path-kit.ts'

const post = async (column: string, body: unknown) => {
  const { db, port } = await mkApp({
    schema: `
      model Thing {
        id   Int    @id @default(autoincrement())
        name String
        ${column}
        @@gate(1.4.4.5)
      }`,
    services: [J.createService({ name: 'things', model: 'Thing' })],
  })
  const res = await http(port, 'POST', '/things', { token: 'u5', body })
  return { res, db }
}
afterEach(stopAll)

describe('a duration is read whole or refused', () => {
  test('a spelling outside the grammar is not read as seconds', () => {
    for (const text of ['15 mins', '5 min', '1.5h', '1h30m', '1 month', '1 year', '1w', 'tomorrow'])
      expect([text, parseTtlOrNull(text)]).toEqual([text, null])
    expect(() => parseTtl('15 mins', 'sessionTtl')).toThrow(/sessionTtl: '15 mins' is not a duration/)
    expect(parseTtl('5 minutes')).toBe(300_000)
  })

  test('a readable one is its own length', () => {
    expect(['500ms', '30s', '05m', '2 Hours', '1 day', '1 week', '60'].map(parseTtlOrNull))
      .toEqual([500, 30_000, 300_000, 7_200_000, 86_400_000, 604_800_000, 60_000])
  })

  test('a rate limit window and a cache ttl are refused by name', () => {
    expect(() => createRateLimiter({ max: 1, window: '1 min' }, () => 'k')).toThrow(/rate limit window: '1 min'/)
    expect(() => createMemoryCache({ defaultTtl: '5 mins' })).toThrow(/cache defaultTtl: '5 mins'/)
    const cache = createMemoryCache()
    expect(() => cache.set('k', 1, '1.5h')).toThrow(/cache ttl: '1.5h'/)
  })

  test('the scheduler refuses an unknown unit in every() and once()', () => {
    const s = createScheduler({ held: true })
    for (const text of ['5 mins', '1.5h', '1 year', 'tomorrow']) {
      expect(() => s.every(text, () => {})).toThrow(/not an interval/)
      expect(() => s.once(text, () => {})).toThrow(/once\(\).*not a duration/)
    }
    expect(() => s.once('5 minutes', () => {})).not.toThrow()
  })

  test('a delay past the longest timer is refused', () => {
    const s = createScheduler({ held: true })
    expect(() => s.every('30 days', () => {})).toThrow(/longest timer/)
    expect(() => s.once('30d', () => {})).toThrow(/longest timer/)
    expect(() => s.once(2 ** 31, () => {})).toThrow(/longest timer/)
    expect(() => s.every('24 days', () => {})).not.toThrow()
    s.destroy()
  })
})

describe('a flagged pattern', () => {
  const run = (pattern: RegExp) => {
    const s = createSchema({ c: v.string({ pattern }) })
    return [s.validate({ c: 'aa' }).valid, s.validate({ c: 'aa' }).valid]
  }

  test('a g or y flag pattern accepts the same value every time', () => {
    expect({ g: run(/^a/g), y: run(/a/y) }).toEqual({ g: [true, true], y: [true, true] })
  })

  test('control a flagless pattern', () => {
    expect(run(/^a/)).toEqual([true, true])
  })
})

describe('parsed literal defaults', () => {
  test('each parse gets its own array and object default', () => {
    const s = createSchema({ tags: { type: 'array', default: [] }, meta: { type: 'object', default: {} } })
    const first = s.parse({}) as { tags: string[]; meta: Record<string, number> }
    first.tags.push('x')
    first.meta.n = 1
    expect(s.parse({})).toEqual({ tags: [], meta: {} })
  })

  test('control a function default is fresh each time', () => {
    const s = createSchema({ tags: { type: 'array', default: () => [] } })
    ;(s.parse({}) as { tags: string[] }).tags.push('x')
    expect(s.parse({})).toEqual({ tags: [] })
  })
})

describe('url and uuid', () => {
  const S = createSchema({ u: v.url(), i: v.uuid() })
  const id = '00000000-0000-0000-0000-000000000000'

  test('url and uuid refuse a one-element array', () => {
    const r = S.validate({ u: ['http://a.com'], i: [id] })
    expect(r.errors.map(e => e.path[0])).toEqual(['u', 'i'])
  })

  test('control strings pass and a number is refused', () => {
    expect(S.validate({ u: 'http://a.com', i: id }).valid).toBe(true)
    expect(S.validate({ u: 5, i: 5 }).valid).toBe(false)
  })
})

describe('a number field', () => {
  test('a number field refuses 1e999 and Infinity', () => {
    const s = createSchema({ f: v.number() })
    expect([s.validate({ f: '1e999' }).valid, s.validate({ f: 'Infinity' }).valid]).toEqual([false, false])
  })

  test('a Float column refuses POST {f:"1e999"}', async () => {
    const { res, db } = await post('f Float?', { name: 'a', f: '1e999' })
    const rows = await db.asSystem().thing.findMany({})
    expect({ status: res.status, stored: rows.map((r: { f: unknown }) => String(r.f)) }).toEqual({ status: 400, stored: [] })
  })

  test('control a finite number is written and a word refused', async () => {
    expect((await post('f Float?', { name: 'a', f: '1e3' })).res.json.f).toBe(1000)
    expect((await post('f Float?', { name: 'a', f: 'abc' })).res.status).toBe(400)
  })
})

describe('a day that does not exist', () => {
  test('a DateTime column refuses a day that does not exist', async () => {
    const { res } = await post('at DateTime?', { name: 'a', at: '2025-02-30T10:00:00Z' })
    expect([res.status, res.json.at ?? null]).toEqual([400, null])
  })

  test('a hand schema plainDate refuses 2025-13-45', () => {
    expect(createSchema({ d: v.plainDate() }).validate({ d: '2025-13-45' }).valid).toBe(false)
  })

  test('control a real day is accepted, and the Data boundary refuses the text on a String @datetime', async () => {
    const { res, db } = await post('at DateTime?\n        s String? @datetime', { name: 'a', at: '2025-02-28T10:00:00Z' })
    expect(res.status).toBe(201)
    await expect((async () => db.asSystem().thing.create({ data: { name: 'd', s: '2025-02-30T10:00:00Z' } }))()).rejects.toThrow()
  })
})

describe('an array items def', () => {
  const item = () => v.string({ validate: () => 'no' })

  test('validate and transform on an items def run', () => {
    const refused = createSchema({ c: v.array(item()) }).validate({ c: ['a'] })
    const changed = createSchema({ c: v.array(v.string({ transform: x => x + '!' })) }).validate({ c: ['a'] })
    expect({ valid: refused.valid, data: changed.data }).toEqual({ valid: false, data: { c: ['a!'] } })
  })

  test('control the same validator on a top-level field', () => {
    expect(createSchema({ c: item() }).validate({ c: 'a' }).valid).toBe(false)
  })
})

describe('once()', () => {
  const run = async (concurrent: boolean) => {
    const bus = createEventBus()
    let n = 0
    bus.once('e', async () => { n++; await Bun.sleep(10) })
    if (concurrent) await Promise.all([bus.emit('e'), bus.emit('e')])
    else { await bus.emit('e'); await bus.emit('e') }
    return n
  }

  test('an async once() handler runs once under two concurrent emits', async () => {
    expect(await run(true)).toBe(1)
  })

  test('control sequential emits', async () => {
    expect(await run(false)).toBe(1)
  })
})

describe('onAny()', () => {
  const run = async (subscribe: 'on' | 'onAny') => {
    const bus = createEventBus()
    const unhandled: string[] = []
    const logged: string[] = []
    const onUnhandled = (e: unknown) => { unhandled.push((e as Error).message) }
    const realError = console.error
    console.error = (...a: unknown[]) => { logged.push(String(a[0])) }
    process.on('unhandledRejection', onUnhandled)
    let finished = false
    const body = async () => { await Bun.sleep(10); finished = true; throw new Error('boom') }
    if (subscribe === 'on') bus.on('z', body)
    else bus.onAny(body)
    await bus.emit('z')
    const awaited = finished
    await Bun.sleep(40)
    process.off('unhandledRejection', onUnhandled)
    console.error = realError
    return { awaited, unhandled, logged: logged.length }
  }

  test('an async onAny listener is awaited and its rejection logged', async () => {
    expect(await run('onAny')).toEqual({ awaited: true, unhandled: [], logged: 1 })
  })

  test('control an async on() listener', async () => {
    expect(await run('on')).toEqual({ awaited: true, unhandled: [], logged: 1 })
  })
})

describe('the stub API key', () => {
  const via = async (token: (a: ReturnType<typeof createStubAuth>) => Promise<string>) => {
    const auth = createStubAuth({ users: [{ id: 'u1' }] })
    const s = await bearerPrincipal(auth, await token(auth), { host: 'localhost', headers: {} } as never)
    return s?.authMethod ?? null
  }

  test('a stub API key signs in as apiKey, not as a session', async () => {
    expect(await via(async a => (await a.createApiKey!('u1')).key)).toBe('apiKey')
  })

  test('control a session token signs in as session', async () => {
    expect(await via(async () => 'test-token-u1')).toBe('session')
  })
})

describe('send() on a DELETE', () => {
  const echo = async (method: 'delete' | 'post') => {
    const app = await createTestApp()
    const route = async (ctx: any) => ctx.json({ got: ctx.body ?? null })
    if (method === 'delete') app.delete('/x', route)
    else app.post('/x', route)
    const res = await request(app)[method]('/x').send({ reason: 'a' })
    return { status: res.status, body: res.body }
  }

  test('send() on a DELETE sends the body', async () => {
    expect(await echo('delete')).toEqual({ status: 200, body: { got: { reason: 'a' } } })
  })

  test('control send() on a POST', async () => {
    expect(await echo('post')).toEqual({ status: 200, body: { got: { reason: 'a' } } })
  })

  test('control the server itself reads a DELETE body', async () => {
    const app = await createTestApp()
    app.delete('/x', (ctx: any) => ctx.json({ got: ctx.body ?? null }))
    await request(app).get('/nothing')
    const res = await app.http.fetch(new Request('http://localhost/x', {
      method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{"reason":"a"}',
    }))
    expect(await res.json()).toEqual({ got: { reason: 'a' } })
  })
})

describe('query() on a path', () => {
  const seen = async (path: string, query: Record<string, string>) => {
    const app = await createTestApp()
    app.get('/x', (ctx: any) => ctx.json(ctx.query))
    const res = await request(app).get(path).query(query)
    return res.body
  }

  test('query() on a path with a query string joins with &', async () => {
    expect(await seen('/x?a=one', { b: 'c' })).toEqual({ a: 'one', b: 'c' })
  })

  test('control query() on a bare path', async () => {
    expect(await seen('/x', { b: 'c' })).toEqual({ b: 'c' })
  })
})

describe('first requests', () => {
  const two = async (parallel: boolean) => {
    const app = await createTestApp()
    app.get('/x', (ctx: any) => ctx.json({}))
    const go = () => request(app).get('/x').then(r => r.status, (e: Error) => e.message)
    return parallel ? Promise.all([go(), go()]) : [await go(), await go()]
  }

  test('two parallel first requests both answer', async () => {
    expect(await two(true)).toEqual([200, 200])
  })

  test('control two sequential requests', async () => {
    expect(await two(false)).toEqual([200, 200])
  })
})
