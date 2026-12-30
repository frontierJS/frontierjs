// test/envelope-vectors.test.ts — the shared envelope cases, asked of the owner
// and then of a real app on every wire (`FJS-D2528`).
//
// `spec/envelope/vectors.json` is the origin of what an envelope is, what a
// method's answer becomes, what `$wrap` does to it, and what a list answers
// about its own window. Sierra reads the same file for the one question it asks
// of an answer. A case this file gets wrong is fixed in `src/`, or argued in
// `spec/envelope/README.md`; it is never loosened here.
//
// The answer cases run three times: over HTTP, as a socket frame, and through
// the browser client. A read case shares one app. A write case stands up its
// own, because the fixture says every case starts from the dataset.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '@frontierjs/litestone'
import { parseQueryString } from '@frontierjs/toolbelt/query'
import { createApp, createService, channels, defaultConfig } from '../index.ts'
import { createJunctionClient } from '../src/client/index.ts'
import { isServiceResult, wrapResult, unwrapResult, ResultShapeError } from '../src/core/envelope.ts'

interface ShapeCase  { id: string, value: unknown, envelope: boolean, why: string }
interface WrapCase   { id: string, method: string, returned: unknown, answer?: unknown, refuse?: true, why: string }
interface UnwrapCase { id: string, envelope: unknown, wrap: boolean | null, body: unknown, why: string }
interface AnswerCase {
  id: string, status: number, body: unknown, why: string, after?: string, whole?: boolean
  find?: string, get?: { id: number, search?: string }, create?: { body: unknown, search?: string }
}

const vectors = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'spec', 'envelope', 'vectors.json'), 'utf8')) as {
  count: number
  members: { always: string[], list: string[], many: string[] }
  shape: ShapeCase[], wrap: WrapCase[], unwrap: UnwrapCase[], answers: AnswerCase[]
  dataset: { service: string, rows: Record<string, unknown>[], window: { default: number, max: number } }
}
const SERVICE = vectors.dataset.service

// `<any>` is not graded and `<cursor>` is any edge the host minted: a cursor is
// opaque, so a case that spelled one out would be grading this host's encoding.
function agrees(expected: unknown, actual: unknown): boolean {
  if (expected === '<any>')    return true
  if (expected === '<cursor>') return typeof actual === 'string' && actual.length > 0
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length && expected.every((e, i) => agrees(e, actual[i]))
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false
    const want = Object.keys(expected), got = Object.keys(actual)
    return want.length === got.length
      && want.every((k) => k in actual && agrees((expected as Record<string, unknown>)[k], (actual as Record<string, unknown>)[k]))
  }
  return expected === actual
}

// Printed on a miss, so the failure shows both sides rather than `false`.
const graded = (expected: unknown, actual: unknown) => agrees(expected, actual) ? 'agrees' : { expected, actual }

// ─── The file ──────────────────────────────────────────────────────────────

describe('the envelope vectors file', () => {
  test('states its own count, and every id is its own', () => {
    const all = [...vectors.shape, ...vectors.wrap, ...vectors.unwrap, ...vectors.answers]
    expect(all.length).toBe(vectors.count)
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length)
  })

  test('a wrap case answers or refuses, and an after names a case that mints an edge', () => {
    for (const c of vectors.wrap) expect([c.id, ('answer' in c) !== (c.refuse === true)]).toEqual([c.id, true])
    for (const c of vectors.answers.filter((a) => a.after)) {
      const from = vectors.answers.find((a) => a.id === c.after)
      expect([c.id, (from?.body as { endCursor?: unknown } | undefined)?.endCursor]).toEqual([c.id, '<cursor>'])
    }
  })

  test('every list body holds the members the file names, and a single none of the paging ones', () => {
    for (const c of vectors.answers) {
      const b = c.body as Record<string, unknown> | null
      if (!b || typeof b !== 'object' || Array.isArray(b) || !('kind' in b) || c.status >= 400) continue
      const paging = vectors.members.list.filter((k) => k in b)
      expect([c.id, vectors.members.always.every((k) => k in b)]).toEqual([c.id, true])
      // A write of many pages nothing: its list counts what it wrote.
      const expected = b.kind !== 'list' ? [] : Array.isArray(c.create?.body) ? vectors.members.many : vectors.members.list
      expect([c.id, paging]).toEqual([c.id, expected])
    }
  })
})

// ─── The owner ─────────────────────────────────────────────────────────────

describe('the envelope vectors, at the owner', () => {
  for (const c of vectors.shape) {
    test(`shape · ${c.id} — ${c.why}`, () => {
      expect(isServiceResult(c.value)).toBe(c.envelope)
    })
  }

  for (const c of vectors.wrap) {
    test(`wrap · ${c.id} — ${c.why}`, () => {
      if (c.refuse) {
        expect(() => wrapResult(c.returned, SERVICE, c.method)).toThrow(ResultShapeError)
        return
      }
      expect(wrapResult(c.returned, SERVICE, c.method)).toEqual(c.answer as never)
    })
  }

  // The bridge's rule, which it holds unexported: `$wrap=true` keeps a single
  // whole and `$wrap=false` takes a list out. The answer cases below ask the
  // bridge itself.
  for (const c of vectors.unwrap) {
    test(`unwrap · ${c.id} — ${c.why}`, () => {
      const body = unwrapResult(c.envelope, {
        single: c.wrap === true  ? 'envelope' : 'data',
        list:   c.wrap === false ? 'data'     : 'envelope',
      })
      expect(body).toEqual(c.body as never)
    })
  }
})

// ─── A real app ────────────────────────────────────────────────────────────

const SCHEMA = `
  model Post {
    id     Int    @id
    title  String
    rank   Int?
    @@gate(0.0.0.0)
  }
`

interface Stand {
  url:   string
  http:  (method: string, path: string, body?: unknown) => Promise<{ status: number, body: unknown }>
  frame: (method: string, query: Record<string, unknown>, id?: number, data?: unknown) => Promise<Record<string, any>>
  stop:  () => Promise<void>
}

async function standUp(): Promise<Stand> {
  const db  = await createClient({ db: ':memory:', schema: SCHEMA }) as any
  const sys = db.asSystem()
  for (const row of vectors.dataset.rows) await sys.post.create({ data: row })

  const app = createApp({
    db: db as never,
    config: { port: 0, http: { ...defaultConfig.http, drainTimeout: 250 }, paginate: vectors.dataset.window },
  } as never) as any
  app.services.register(createService({ name: SERVICE, model: 'Post', allowBulk: true } as never))
  app.configure(channels() as never)
  await app.start()

  const url = `http://localhost:${app.http.port}`
  const ws  = new WebSocket(`ws://localhost:${app.http.port}/ws`)
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error('the socket did not open')) })
  let n = 0

  return {
    url,
    async http(method, path, body) {
      const res  = await fetch(url + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body:    body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    },
    frame(method, query, id, data) {
      return new Promise((ok) => {
        const callId = `c${++n}`
        const heard  = (e: MessageEvent) => {
          const f = JSON.parse(String(e.data))
          if (f.id !== callId) return
          ws.removeEventListener('message', heard)
          ok(f)
        }
        ws.addEventListener('message', heard)
        ws.send(JSON.stringify({
          type: 'service_call', id: callId, service: SERVICE, method,
          ...(data === undefined ? {} : { data }),
          meta: { query, ...(id === undefined ? {} : { id }) },
        }))
      })
    },
    async stop() { ws.close(); await app.stop() },
  }
}

// One case as each wire asks it. `after` is followed on the wire that asks, so
// an edge minted over the socket is the one sent back over the socket.
const searchOf = (c: AnswerCase) => c.find ?? c.get?.search ?? c.create?.search ?? ''
const withEdge = (search: string, edge: unknown) => search.replace('<cursor>', encodeURIComponent(String(edge)))

async function overHttp(stand: Stand, c: AnswerCase, all: AnswerCase[]): Promise<{ status: number, body: unknown }> {
  let search = searchOf(c)
  if (c.after) {
    const from = await overHttp(stand, all.find((a) => a.id === c.after)!, all)
    search = withEdge(search, (from.body as { endCursor: unknown }).endCursor)
  }
  if (c.get)    return stand.http('GET',  `/${SERVICE}/${c.get.id}${search}`)
  if (c.create) return stand.http('POST', `/${SERVICE}${search}`, c.create.body)
  return stand.http('GET', `/${SERVICE}${search}`)
}

async function overSocket(stand: Stand, c: AnswerCase, all: AnswerCase[]): Promise<Record<string, any>> {
  let search = searchOf(c)
  if (c.after) {
    const from = await overSocket(stand, all.find((a) => a.id === c.after)!, all)
    search = withEdge(search, from.result.endCursor)
  }
  const query = parseQueryString(search) as Record<string, unknown>
  if (c.get)    return stand.frame('get', query, c.get.id)
  if (c.create) return stand.frame('create', query, undefined, c.create.body)
  return stand.frame('find', query)
}

describe('the envelope vectors, answered by a real app', () => {
  let shared: Stand
  beforeAll(async () => { shared = await standUp() })
  afterAll(async () => { await shared?.stop() })

  const reads  = vectors.answers.filter((c) => !c.create)
  const writes = vectors.answers.filter((c) => c.create)

  const ask = (c: AnswerCase, stand: () => Promise<Stand>, done: (s: Stand) => Promise<void>) => {
    test(`http · ${c.id} — ${c.why}`, async () => {
      const s = await stand()
      try {
        const res = await overHttp(s, c, vectors.answers)
        expect([res.status, graded(c.body, res.body)]).toEqual([c.status, 'agrees'])
      } finally { await done(s) }
    })

    test(`socket · ${c.id} — ${c.why}`, async () => {
      const s = await stand()
      try {
        const f = await overSocket(s, c, vectors.answers)
        if (c.status >= 400) {
          expect([f.type, f.error?.status]).toEqual(['service_error', c.status])
          return
        }
        expect([f.type, graded(c.body, f.result)]).toEqual(['service_result', 'agrees'])
      } finally { await done(s) }
    })
  }

  for (const c of reads)  ask(c, async () => shared, async () => {})
  for (const c of writes) ask(c, standUp, (s) => s.stop())

  // The browser client's `find` promises the list envelope and nothing else, so
  // it is asked the list cases that send no transport parameter.
  const lists = reads.filter((c) => c.find !== undefined && c.status === 200 && !c.after
    && !/\$(wrap|first)=/.test(c.find))
  for (const c of lists) {
    test(`client · ${c.id} — ${c.why}`, async () => {
      const client = createJunctionClient({ url: shared.url }) as any
      const answer = await client.service(SERVICE).find(parseQueryString(c.find!))
      expect(graded(c.body, answer)).toBe('agrees')
    })
  }
})
