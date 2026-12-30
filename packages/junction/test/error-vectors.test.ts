// test/error-vectors.test.ts — the shared refusal cases, asked of the owner and
// then of a real app on both wires (`FJS-D2528`).
//
// `spec/errors/vectors.json` is the origin of what a refusal answers: the
// members of the body, what a thrown value becomes, what may be said of it,
// and what each wrong request is told. A case this file gets wrong is fixed in
// `src/`, or argued in `spec/errors/README.md`; it is never loosened here.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient } from '@frontierjs/litestone'
import { FAULT_KINDS, FAULTS, isFaultKind } from '@frontierjs/toolbelt/fault'
import { parseQueryString } from '@frontierjs/toolbelt/query'
import { createApp, createService, channels, defaultConfig } from '../index.ts'
import {
  FrameworkError, fromStatusCode, toFrameworkError, sanitizeError, pointerOf, kindOf, titleOf,
  PROBLEM_MEDIA_TYPE, type Issue,
} from '../src/core/errors.ts'

interface Thrown {
  refusal?: { status: number, message: string, data?: unknown, issues?: Issue[], kind?: string, retryable?: boolean }
  error?:   Record<string, unknown>
  value?:   unknown
}
interface PointerCase { id: string, path: (string | number)[], pointer: string, why: string }
interface KindCase    { id: string, given: { status: number, retryable?: boolean }, kind: string, retryable: boolean, title: string, why: string }
interface ThrownCase  { id: string, thrown: Thrown, body: Record<string, unknown>, why: string }
interface SaidCase    extends ThrownCase { correlationId?: string, withheld: string[] }
interface RequestCase {
  id: string, status: number, body: Record<string, unknown>, why: string
  request: { method: string, path: string, body?: unknown }
  headers?: Record<string, string>, wire?: ('http' | 'socket')[]
}

const vectors = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', '..', 'spec', 'errors', 'vectors.json'), 'utf8')) as {
  count: number
  members: { always: string[], sometimes: string[] }
  pointers: PointerCase[], kinds: KindCase[], thrown: ThrownCase[], said: SaidCase[], requests: RequestCase[]
  // Read by toolbelt's fault.spec.js; counted here because the file states one count.
  faults: { id: string }[]
  dataset: {
    posts: Record<string, unknown>[], tags: Record<string, unknown>[]
    window: { default: number, max: number }
  }
}

// `<any>` is a member that must be present and is not graded. A list under
// `errors` is one entry a place, and the order entries come in is not the
// contract.
function agrees(expected: unknown, actual: unknown, key = ''): boolean {
  if (expected === '<any>') return actual !== undefined && actual !== null && actual !== ''
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return false
    if (key !== 'errors') return expected.every((e, i) => agrees(e, actual[i]))
    const place = (e: unknown) => JSON.stringify([(e as Record<string, unknown>)?.pointer, (e as Record<string, unknown>)?.parameter])
    const want  = [...expected].sort((a, b) => place(a).localeCompare(place(b)))
    const got   = [...actual].sort((a, b) => place(a).localeCompare(place(b)))
    return want.every((e, i) => agrees(e, got[i]))
  }
  if (expected !== null && typeof expected === 'object') {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false
    const want = Object.keys(expected), got = Object.keys(actual)
    return want.length === got.length
      && want.every((k) => k in actual && agrees((expected as Record<string, unknown>)[k], (actual as Record<string, unknown>)[k], k))
  }
  return expected === actual
}

const graded = (expected: unknown, actual: unknown) => agrees(expected, actual) ? 'agrees' : { expected, actual }

// A case's `thrown`, raised as this host raises it.
function raise(t: Thrown): unknown {
  if (t.refusal) {
    const fe = fromStatusCode(t.refusal.status, t.refusal.message)
    if (t.refusal.data !== undefined)             fe.data      = t.refusal.data
    if (t.refusal.issues)                         fe.errors    = t.refusal.issues
    if (isFaultKind(t.refusal.kind))              fe.kind      = t.refusal.kind
    if (typeof t.refusal.retryable === 'boolean') fe.retryable = t.refusal.retryable
    return fe
  }
  if (t.error) {
    const { message, ...rest } = t.error
    return Object.assign(new Error(String(message)), rest)
  }
  return t.value
}

// ─── The file ──────────────────────────────────────────────────────────────

describe('the error vectors file', () => {
  const all = [...vectors.pointers, ...vectors.kinds, ...vectors.faults, ...vectors.thrown, ...vectors.said, ...vectors.requests]

  test('states its own count, and every id is its own', () => {
    expect(all.length).toBe(vectors.count)
    expect(new Set(all.map((c) => c.id)).size).toBe(all.length)
  })

  test('every body holds the members every refusal states, and no member the file does not name', () => {
    const known = new Set([...vectors.members.always, ...vectors.members.sometimes])
    for (const c of [...vectors.thrown, ...vectors.said, ...vectors.requests]) {
      expect([c.id, vectors.members.always.filter((k) => !(k in c.body))]).toEqual([c.id, []])
      expect([c.id, Object.keys(c.body).filter((k) => !known.has(k))]).toEqual([c.id, []])
    }
  })

  test('every kind a case names is a fault kind, and its retryable is the kind\'s unless the case says why', () => {
    for (const c of [...vectors.kinds, ...vectors.thrown.map((t) => ({ id: t.id, kind: t.body.kind as string }))]) {
      expect([c.id, isFaultKind(c.kind)]).toEqual([c.id, true])
    }
    for (const c of vectors.kinds.filter((k) => k.given.retryable === undefined)) {
      expect([c.id, c.retryable]).toEqual([c.id, FAULTS[c.kind as keyof typeof FAULTS].retryable])
    }
    expect(FAULT_KINDS.length).toBeGreaterThan(0)
  })
})

// ─── The owner ─────────────────────────────────────────────────────────────

describe('the error vectors, at the owner', () => {
  for (const c of vectors.pointers) {
    test(`pointer · ${c.id} — ${c.why}`, () => {
      expect(pointerOf(c.path)).toBe(c.pointer)
    })
  }

  for (const c of vectors.kinds) {
    test(`kind · ${c.id} — ${c.why}`, () => {
      const fe = fromStatusCode(c.given.status)
      if (typeof c.given.retryable === 'boolean') fe.retryable = c.given.retryable
      const body = fe.toJSON()
      expect([kindOf(c.given.status, c.given.retryable), titleOf(c.given.status)]).toEqual([c.kind as never, c.title])
      expect([body.status, body.kind, body.retryable, body.title]).toEqual([c.given.status, c.kind as never, c.retryable, c.title])
    })
  }

  for (const c of vectors.thrown) {
    test(`thrown · ${c.id} — ${c.why}`, () => {
      const fe = toFrameworkError(raise(c.thrown))
      expect(fe).toBeInstanceOf(FrameworkError)
      expect(graded(c.body, JSON.parse(JSON.stringify(fe)))).toBe('agrees')
    })
  }

  for (const c of vectors.said) {
    test(`said · ${c.id} — ${c.why}`, () => {
      const fe   = sanitizeError(toFrameworkError(raise(c.thrown)), { debug: false, correlationId: c.correlationId })
      const prev = process.env.NODE_ENV
      // `sanitizeError` reads the environment, and a test process is a
      // development one: the case is about a deployment.
      process.env.NODE_ENV = 'production'
      let body: Record<string, unknown>
      try {
        body = JSON.parse(JSON.stringify(
          sanitizeError(toFrameworkError(raise(c.thrown)), { debug: false, correlationId: c.correlationId })))
      } finally { process.env.NODE_ENV = prev }
      expect(fe).toBeInstanceOf(FrameworkError)
      expect(graded(c.body, body)).toBe('agrees')
      for (const word of c.withheld) expect([c.id, JSON.stringify(body).includes(word)]).toEqual([c.id, false])
    })
  }
})

// ─── A real app ────────────────────────────────────────────────────────────

const SCHEMA = `
  model Post {
    id     Int     @id
    title  String
    slug   String? @unique
    rank   Int?
    @@gate(0.0.0.0)
  }
  model Tag {
    id    Int    @id
    name  String
    @@gate(0.0.0.0)
  }
  model Secret {
    id    Int    @id
    word  String
    @@gate(4.4.4.4)
  }
`

interface Stand {
  http:  (method: string, path: string, body?: unknown) => Promise<{ status: number, body: unknown, headers: Headers }>
  frame: (service: string, method: string, query: Record<string, unknown>, id?: number | string, data?: unknown) => Promise<Record<string, any>>
  stop:  () => Promise<void>
}

async function standUp(): Promise<Stand> {
  const db  = await createClient({ db: ':memory:', schema: SCHEMA }) as any
  const sys = db.asSystem()
  for (const row of vectors.dataset.posts) await sys.post.create({ data: row })
  for (const row of vectors.dataset.tags)  await sys.tag.create({ data: row })

  const app = createApp({
    db: db as never,
    config: { port: 0, http: { ...defaultConfig.http, drainTimeout: 250 }, paginate: vectors.dataset.window },
  } as never) as any
  app.services.register(createService({ name: 'posts',   model: 'Post' } as never))
  app.services.register(createService({ name: 'tags',    model: 'Tag', methods: ['find', 'get'] } as never))
  app.services.register(createService({ name: 'secrets', model: 'Secret' } as never))
  app.configure(channels() as never)
  await app.start()

  const url = `http://localhost:${app.http.port}`
  const ws  = new WebSocket(`ws://localhost:${app.http.port}/ws`)
  await new Promise<void>((ok, no) => { ws.onopen = () => ok(); ws.onerror = () => no(new Error('the socket did not open')) })
  let n = 0

  return {
    async http(method, path, body) {
      const res  = await fetch(url + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body:    body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers }
    },
    frame(service, method, query, id, data) {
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
          type: 'service_call', id: callId, service, method,
          ...(data === undefined ? {} : { data }),
          meta: { query, ...(id === undefined ? {} : { id }) },
        }))
      })
    },
    async stop() { ws.close(); await app.stop() },
  }
}

// The frame a request is, when the socket carries it: the verb and whether the
// path names a record decide the method, as the bridge decides them for HTTP.
function asFrame(r: RequestCase['request']) {
  const [path, search = ''] = r.path.split('?')
  const [service, id]       = path.replace(/^\//, '').split('/')
  const method = r.method === 'POST' ? 'create' : id !== undefined ? 'get' : 'find'
  return { service, method, id, query: parseQueryString(search ? `?${search}` : '') as Record<string, unknown> }
}

describe('the error vectors, answered by a real app', () => {
  let stand: Stand
  beforeAll(async () => { stand = await standUp() })
  afterAll(async () => { await stand?.stop() })

  for (const c of vectors.requests) {
    const wires = c.wire ?? ['http', 'socket']

    if (wires.includes('http')) test(`http · ${c.id} — ${c.why}`, async () => {
      const res = await stand.http(c.request.method, c.request.path, c.request.body)
      const { instance, ...body } = (res.body ?? {}) as Record<string, unknown>
      expect([res.status, graded(c.body, body)]).toEqual([c.status, 'agrees'])
      if (instance !== undefined) expect([typeof instance, instance === '']).toEqual(['string', false])
      expect(res.headers.get('content-type')).toBe(PROBLEM_MEDIA_TYPE)
      for (const [name, value] of Object.entries(c.headers ?? {})) {
        expect([name, graded(value, res.headers.get(name))]).toEqual([name, 'agrees'])
      }
    })

    if (wires.includes('socket')) test(`socket · ${c.id} — ${c.why}`, async () => {
      const f = asFrame(c.request)
      const answer = await stand.frame(f.service, f.method, f.query, f.id, c.request.body)
      const { instance: _, ...body } = (answer.error ?? {}) as Record<string, unknown>
      expect([answer.type, graded(c.body, body)]).toEqual(['service_error', 'agrees'])
    })
  }
})
