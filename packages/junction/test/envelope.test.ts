// test/envelope.test.ts
//
// `{ kind, object, data, errors, … }` used to be built in one place and taken
// apart in twelve others, each with its own rules. They had already drifted:
// the same find() returned a full envelope over HTTP, a bare array to internal
// callers, and a bare array to the browser — so `total` was reachable from curl
// and from nowhere else.
//
// The rule, stated once: A LIST KEEPS ITS ENVELOPE, A SINGLE UNWRAPS TO THE
// RECORD. A list carries metadata that has nowhere else to live; a single does
// not. Every consumer that reduced that to "take .data" is why this module now
// exists.

import { describe, test, expect } from 'bun:test'
import {
  wrapResult, unwrapResult, resultData,
  isServiceResult, isListResult,
  single, list, toBulkFailure, ResultShapeError,
} from '../src/core/envelope.ts'

describe('isServiceResult — strict, because the loose version was wrong', () => {

  test('accepts a real envelope of either kind', () => {
    expect(isServiceResult(single('posts', { id: 1 }))).toBe(true)
    expect(isServiceResult(list('posts', [{ id: 1 }]))).toBe(true)
  })

  test('a record with an `object` column is NOT an envelope', () => {
    // The old check was `'object' in value`. A satellite-tracking app storing
    // `{ object: 'satellite', name: 'ISS' }` had its rows classified as
    // envelopes and served their (nonexistent) .data instead of the row.
    const row = { object: 'satellite', name: 'ISS' }
    expect(isServiceResult(row)).toBe(false)
    expect(unwrapResult(row)).toBe(row)
  })

  test('a record with a `data` column is NOT an envelope', () => {
    const row = { id: 1, data: { some: 'blob' } }
    expect(isServiceResult(row)).toBe(false)
    expect(unwrapResult(row)).toBe(row)
  })

  test('rejects the near-misses', () => {
    expect(isServiceResult(null)).toBe(false)
    expect(isServiceResult(undefined)).toBe(false)
    expect(isServiceResult([1, 2])).toBe(false)
    expect(isServiceResult('list')).toBe(false)
    expect(isServiceResult({ kind: 'list' })).toBe(false)                  // no data
    expect(isServiceResult({ kind: 'nope', object: 'x', data: [] })).toBe(false)
  })

  // The row that satisfied every signal the guard used to have. `kind` as a free
  // String holding one of the two reserved words, beside `object` and `data`.
  // The `list` variant is the damaging one: a list envelope is kept whole, so
  // protect() strips inside the row's own `data` column and the row's protected
  // siblings ride out intact. `errors` is what separates them now.
  test('a row carrying kind, object and data is not an envelope', () => {
    const asSingle = { id: 7, kind: 'single', object: 'product', data: { sku: 'X' }, apiKey: 's3cr3t' }
    const asList   = { id: 7, kind: 'list',   object: 'product', data: [{ sku: 'X' }], apiKey: 's3cr3t' }

    expect(isServiceResult(asSingle)).toBe(false)
    expect(isServiceResult(asList)).toBe(false)
    expect(isListResult(asList)).toBe(false)

    // …so the row survives every consumer whole, rather than being replaced by
    // its own `data` column.
    expect(resultData(asSingle)).toBe(asSingle)
    expect(unwrapResult(asList)).toBe(asList)

    // The control: the same three keys plus the fourth IS an envelope, or this
    // test would pass against a guard that had stopped recognizing anything.
    expect(isServiceResult({ ...asList, errors: [] })).toBe(true)
  })

  test('isListResult narrows to lists only', () => {
    expect(isListResult(list('posts', []))).toBe(true)
    expect(isListResult(single('posts', { id: 1 }))).toBe(false)
  })
})

describe('wrapResult', () => {

  test('a paginated find becomes a list with its metadata', () => {
    const r = wrapResult({ total: 57, limit: 20, offset: 40, data: [{ id: 1 }] }, 'posts', 'find')
    expect(r).toMatchObject({ kind: 'list', object: 'posts', total: 57, limit: 20, offset: 40 })
    expect(r.data).toHaveLength(1)
  })

  test('Feathers-style `skip` is accepted as offset', () => {
    const r = wrapResult({ total: 9, limit: 5, skip: 5, data: [] }, 'posts', 'find')
    expect(r.offset).toBe(5)
  })

  test('a bare array becomes a list, whatever the method', () => {
    expect(wrapResult([{ id: 1 }, { id: 2 }], 'posts', 'find')).toMatchObject({ kind: 'list', object: 'posts' })
    expect(wrapResult([{ id: 1 }], 'posts', 'patch')).toMatchObject({ kind: 'list' })
  })

  test('a custom method answering an array is a single, so invoke() hands back the array (FJS-D937)', () => {
    const r = wrapResult([{ id: 1 }, { id: 2 }], 'words', 'forVerse')
    expect(r).toMatchObject({ kind: 'single', object: 'words' })
    expect(r.data).toEqual([{ id: 1 }, { id: 2 }])
  })

  test('a CRUD verb answering an array is still a list', () => {
    for (const m of ['find', 'create', 'patch', 'remove']) {
      expect(wrapResult([{ id: 1 }], 'posts', m).kind).toBe('list')
    }
  })

  test('anything else becomes a single', () => {
    expect(wrapResult({ id: 1 }, 'posts', 'get')).toMatchObject({ kind: 'single', object: 'posts' })
    expect(wrapResult(null, 'posts', 'get')).toMatchObject({ kind: 'single', data: null })
  })

  test('`object` is the SERVICE name, for both kinds', () => {
    // It used to be the literal string 'list' for collections, which meant the
    // field answered "how is this packaged?" in a slot named "what is this?".
    // `kind` answers that now, so `object` is free to be a stable identity a
    // client can key a cache or a type off.
    expect(wrapResult([{ id: 1 }], 'posts', 'find').object).toBe('posts')
    expect(wrapResult({ id: 1 }, 'posts', 'get').object).toBe('posts')
  })
})

// ─── the METHOD decides, not the shape ────────────────────────────────────
// It used to be the shape alone: any { data, total } was rebuilt as a
// paginated list, whatever produced it, and the rebuild kept exactly
// total/limit/offset/data/errors. Two failures, one mistake — guessing what a
// method meant from what it happened to return.
//
//   FJS-140  dashboards.kinds answered { total, data, statSources,
//            portalServices }; the browser got the rows and neither vocabulary,
//            so the picker offered widgets it could not fill in. 200, no word.
//   FJS-144  a find answering one object was wrapped as a `single`, which the
//            browser client then read as an EMPTY list. 200, no word.

describe('a custom action keeps everything it answers', () => {

  test('{ data, total, …extra } from an action is a single, not a rebuilt list', () => {
    const raw = { total: 2, data: [{ id: 'a' }], statSources: ['cpu'], portalServices: ['mail'] }
    const r = wrapResult(raw, 'dashboards', 'kinds')
    expect(r.kind).toBe('single')
    // The whole answer survives — this is the bug, stated as a test.
    expect(r.data).toEqual(raw)
  })

  test('the bulk partial-write protocol is still a list, on any method', () => {
    // { data, errors } is how a bulk create reports which rows saved and which
    // did not. It is a list because the protocol says so, not because create
    // was mistaken for find.
    const r = wrapResult({ data: [{ id: 1 }], total: 1, errors: [{ data: {}, error: {} }] }, 'posts', 'create')
    expect(r.kind).toBe('list')
    expect(r.errors).toHaveLength(1)
  })
})

describe('find promises a list, and says so when it is not one', () => {

  test('one object throws, naming the service and what arrived', () => {
    const err = (() => { try { wrapResult({ runtime: 'ok' }, 'hub', 'find') } catch (e) { return e } })() as ResultShapeError
    expect(err).toBeInstanceOf(ResultShapeError)
    expect(err.message).toContain('hub.find()')
    expect(err.message).toContain('runtime')
    expect(err.status).toBe(500)
  })

  test('nothing at all throws — a 204 is not an empty page', () => {
    expect(() => wrapResult(null,      'posts', 'find')).toThrow(ResultShapeError)
    expect(() => wrapResult(undefined, 'posts', 'find')).toThrow(ResultShapeError)
  })

  test('`data` that is not an array throws rather than becoming an uniterable list', () => {
    // This passed isListResult() and reached the browser as a list nothing
    // could map over.
    expect(() => wrapResult({ data: { id: 1 }, total: 3 }, 'posts', 'find')).toThrow(ResultShapeError)
  })

  test('a list carrying a summary throws, naming the keys that have no home', () => {
    const err = (() => {
      try { wrapResult({ data: [], total: 0, facets: {}, summary: 1 }, 'posts', 'find') } catch (e) { return e }
    })() as ResultShapeError
    expect(err).toBeInstanceOf(ResultShapeError)
    expect(err.message).toContain('facets, summary')
  })

  test('a pre-`kind` envelope off the wire is not stray keys', () => {
    // The client asks this same function of what a server sent, and an older
    // server sends { object: 'list', data, total }. Reading the envelope's own
    // field names as strays would refuse a perfectly good response.
    const r = wrapResult({ object: 'list', data: [{ id: 1 }], total: 1 }, 'posts', 'find')
    expect(r.kind).toBe('list')
    expect(r.object).toBe('posts')
  })
})

describe('unwrapResult — the one rule', () => {

  test('a list keeps its envelope; a single unwraps', () => {
    const l = list('posts', [{ id: 1 }], { total: 3 })
    const s = single('posts', { id: 1 })
    expect(unwrapResult(l)).toBe(l)
    expect(unwrapResult(s)).toEqual({ id: 1 })
  })

  test('overrides, for the two boundaries that need them', () => {
    const l = list('posts', [{ id: 1 }], { total: 3 })
    const s = single('posts', { id: 1 })
    expect(unwrapResult(l, { list: 'data' })).toEqual([{ id: 1 }])        // $wrap=false
    expect(unwrapResult(s, { single: 'envelope' })).toBe(s)               // $wrap=true
  })

  test('non-envelopes pass through untouched', () => {
    // Safe on cache hits, hook-set results, and bypass methods, which may or
    // may not be wrapped.
    const raw = { id: 1 }
    expect(unwrapResult(raw)).toBe(raw)
    expect(unwrapResult(null)).toBeNull()
    expect(unwrapResult([1, 2])).toEqual([1, 2])
  })

  test('resultData reaches the rows whatever the kind', () => {
    expect(resultData(list('posts', [{ id: 1 }]))).toEqual([{ id: 1 }])
    expect(resultData(single('posts', { id: 1 }))).toEqual({ id: 1 })
    expect(resultData({ id: 9 })).toEqual({ id: 9 })
  })
})

describe('partial-failure envelope', () => {

  test('toBulkFailure pairs the input with why it failed', () => {
    // The pairing is the whole point: which of fifty rows, and why — not
    // "some subset broke".
    const thrown = Object.assign(new Error('title is required'), { name: 'BadRequest', status: 400 })
    const f = toBulkFailure({ title: '' }, thrown)
    expect(f.data).toEqual({ title: '' })
    // In process the error is the thrown value itself; the wire states it as a problem body.
    expect(f.error).toBe(thrown)
  })

  test('a non-Error still yields a usable shape', () => {
    expect(toBulkFailure({ x: 1 }, 'boom').error).toBe('boom')
  })

  test('wrapResult carries errors through on a partial bulk write', () => {
    const r = wrapResult({
      data:   [{ id: 1 }],
      total:  1,
      errors: [toBulkFailure({ title: '' }, new Error('nope'))],
    }, 'posts')

    expect(r.kind).toBe('list')
    expect(r.data).toHaveLength(1)
    expect(r.errors).toHaveLength(1)
  })

  test('errors defaults to [] everywhere else', () => {
    expect(wrapResult([{ id: 1 }], 'posts').errors).toEqual([])
    expect(single('posts', { id: 1 }).errors).toEqual([])
  })

  test('an `errors` that is not an array is refused, on find as on a bulk write', () => {
    // The bulk half asked `Array.isArray(errors)` and `find` shared the branch
    // without asking — so `find` answering `{ data, errors: 'oops' }` put that
    // string in the slot a client reads to find out WHICH rows failed, and
    // shipped it to every consumer as a shape the type says is impossible.
    expect(() => wrapResult({ data: [{ id: 1 }], errors: 'oops' }, 'posts', 'find'))
      .toThrow(/`errors` is .*not an array|not an array/)

    // The two controls that make the refusal mean something. A real
    // partial-failure list still passes…
    const ok = wrapResult({
      data:   [{ id: 1 }],
      errors: [toBulkFailure({ title: '' }, new Error('nope'))],
    }, 'posts', 'find')
    expect(ok.errors).toHaveLength(1)

    // …and a find carrying no `errors` at all is the ordinary case.
    expect(wrapResult({ data: [{ id: 1 }], total: 1 }, 'posts', 'find').errors).toEqual([])
  })

  test('a CUSTOM method answering { data, errors } is a record, not an envelope', () => {
    // The branch is `method === 'find' || isBulk`, and `isBulk` needs an array —
    // so this is neither, and the whole object is the single's `data`. Asserted
    // because it is what stops the refusal above widening into every method that
    // happens to answer a field called `errors`.
    const r = wrapResult({ data: { id: 1 }, errors: 'oops' }, 'posts', 'summarize')
    expect(r.kind).toBe('single')
    expect(r.data).toEqual({ data: { id: 1 }, errors: 'oops' })
    expect(r.errors).toEqual([])
  })
})

describe('constructors keep the shape well-formed', () => {

  test('list() omits absent metadata rather than writing undefined', () => {
    const r = list('posts', [{ id: 1 }])
    expect('total'  in r).toBe(false)
    expect('limit'  in r).toBe(false)
    expect('offset' in r).toBe(false)
  })

  test('a constructed envelope satisfies the guard', () => {
    // The reason to use these rather than an object literal: a hook that
    // short-circuits by setting ctx.result has to produce something the rest
    // of the pipeline recognizes, and hand-rolling one is how fields go
    // missing. (July's password leak was protect() stripping fields off the
    // wrapper instead of the record.)
    expect(isServiceResult(single('posts', { id: 1 }))).toBe(true)
    expect(isServiceResult(list('posts', [], { total: 0 }))).toBe(true)
  })
})

// ─── a stream is not a result — FJS-D13 ──────────────────────────────────────
//
// Refused by name rather than wrapped. A Response and a ReadableStream both have
// no enumerable own properties, so wrapping one produced `data: {}` and the
// caller got an empty object with a 200 — the stream destroyed, nothing said.

describe('a stream is not a result', () => {
  test('a Response is refused, not wrapped into an empty data', () => {
    expect(() => wrapResult(new Response('x'), 'reports', 'download'))
      .toThrow(/A stream is not a result/)
  })

  test('a ReadableStream is refused', () => {
    expect(() => wrapResult(new ReadableStream(), 'reports', 'tail'))
      .toThrow(/A stream is not a result/)
  })

  test('an async generator is refused — the shape people reach for first', () => {
    expect(() => wrapResult((async function* () {})(), 'reports', 'tail'))
      .toThrow(/an async iterable/)
  })

  test('the refusal names where streaming does live, or it is just a wall', () => {
    try {
      wrapResult(new Response('x'), 'reports', 'download')
      throw new Error('should have refused')
    } catch (err: any) {
      expect(err.message).toContain('ctx.sse()')
      expect(err.message).toContain('channel')
    }
  })

  test('nothing ordinary is caught by it', () => {
    expect(wrapResult({ id: 1 }, 'posts', 'get').kind).toBe('single')
    expect(wrapResult([1, 2], 'posts', 'find').kind).toBe('list')
    expect(wrapResult(new Date(0), 'posts', 'get').kind).toBe('single')
    // Sync-iterable and array-like objects are not streams.
    expect(wrapResult(new Map([['a', 1]]), 'posts', 'get').kind).toBe('single')
    expect(wrapResult(new Set([1]), 'posts', 'get').kind).toBe('single')
  })
})

// ─── a hook's answer is refused the same way — FJS-1693 ─────────────────────
//
// wrapResult sees only what the METHOD returned. A hook that assigned a
// Response to ctx.result went past it, and the bridge sent that Response as
// itself: a non-JSON reply out of a service, past every after hook. Over the
// socket the same value unwrapped to `{}`.

describe('a hook that answers with a stream is refused', () => {
  const { createApp, createService, channels, defaultConfig } = require('../index.ts')

  const leak = () => new Response('secret', { headers: { 'content-type': 'text/plain' } })
  const reports = createService({
    name:    'reports',
    methods: ['find', 'get'],
    async find() { return [] },
    async get()  { return { id: 1 } },
    hooks: {
      before: { find: [(c: any) => { c.result = leak() }] },
      after:  { get:  [(c: any) => { c.result = leak() }] },
    },
  })

  let app: any
  const base = () => `http://localhost:${app.http.port}`

  const start = async () => {
    if (app) return
    app = createApp({
      config: {
        port:     0,
        http:     { ...defaultConfig.http, drainTimeout: 250 },
      },
    })
    app.services.register(reports)
    app.configure(channels())
    await app.start()
  }

  test('a before hook short-circuiting with a Response is a 500, not the Response', async () => {
    await start()
    const res = await fetch(`${base()}/reports`)
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })

  test('an after hook replacing the result with a Response is a 500', async () => {
    const res = await fetch(`${base()}/reports/1`)
    expect(res.status).toBe(500)
    expect(await res.text()).not.toContain('secret')
  })

  test('an internal call is refused by name', async () => {
    await expect(app.service('reports').find()).rejects.toThrow(/was answered by a hook with a Response/)
  })

  test('over the socket it is an error, not an empty object', async () => {
    const ws = new WebSocket(`ws://localhost:${app.http.port}/ws`)
    await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error('ws')) })
    const frame = await new Promise<any>(ok => {
      ws.onmessage = (e: any) => {
        const f = JSON.parse(e.data)
        if (f.id === 'r1') ok(f)
      }
      ws.send(JSON.stringify({ type: 'service_call', id: 'r1', service: 'reports', method: 'find' }))
    })
    ws.close()
    await app.stop()
    expect(frame.type).toBe('service_error')
  })
})

describe('a socket call is shaped by $first and $wrap as an HTTP one is (FJS-3756)', () => {
  const { createApp, createService, channels, defaultConfig } = require('../index.ts')

  const notes = createService({
    name:    'notes',
    methods: ['find', 'get'],
    async find() { return [{ id: 1 }, { id: 2 }] },
    async get()  { return { id: 1 } },
  })

  let app: any
  let ws: WebSocket
  let n = 0

  const start = async () => {
    if (app) return
    app = createApp({ config: { port: 0, http: { ...defaultConfig.http, drainTimeout: 250 } } })
    app.services.register(notes)
    app.configure(channels())
    await app.start()
    ws = new WebSocket(`ws://localhost:${app.http.port}/ws`)
    await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error('ws')) })
  }

  const call = (method: string, query: Record<string, unknown>) => new Promise<any>(ok => {
    const id = `c${++n}`
    ws.addEventListener('message', (e: any) => {
      const f = JSON.parse(e.data)
      if (f.id === id) ok(f)
    })
    ws.send(JSON.stringify({ type: 'service_call', id, service: 'notes', method, meta: { query } }))
  })

  test('$first routes a find to get, so the answer is the one record', async () => {
    await start()
    const frame = await call('find', { $first: true })
    expect(frame.result).toEqual({ id: 1 })
    const res = await fetch(`http://localhost:${app.http.port}/notes?$first=true`)
    expect(await res.json()).toEqual(frame.result)
  })

  test('$wrap=false unwraps a list to its rows', async () => {
    expect((await call('find', { $wrap: false })).result).toEqual([{ id: 1 }, { id: 2 }])
  })

  test('$wrap=true keeps a single in its envelope', async () => {
    const { result } = await call('get', { $wrap: true })
    expect(result.kind).toBe('single')
    expect(result.data).toEqual({ id: 1 })
  })

  test('a directive the table does not name is answered with a refusal, not silence', async () => {
    const frame = await call('find', { $limitt: 1 })
    ws.close()
    await app.stop()
    expect(frame.type).toBe('service_error')
    expect(frame.error.status).toBe(400)
  })
})
