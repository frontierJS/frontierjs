// What the browser client puts on the wire: every argument a call was given, on
// the transport it goes by, or a refusal by name.

import { describe, test, expect, afterEach, spyOn } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'
import { parseBody } from '../src/transport/body.ts'

const undo: Array<() => void> = []
afterEach(() => { while (undo.length) undo.pop()!() })

const tick = (ms = 1) => new Promise<void>(r => setTimeout(r, ms))

class FakeWS {
  static all: FakeWS[] = []
  static reply: ((ws: FakeWS, msg: any) => void) | null = null
  readyState = 0
  sent: any[] = []
  onopen: any = null
  onclose: any = null
  onmessage: any = null
  onerror: any = null
  constructor(public url: string, public protocols?: string[]) { FakeWS.all.push(this) }
  send(s: string) {
    if (this.readyState !== 1) return
    const msg = JSON.parse(s)
    this.sent.push(msg)
    FakeWS.reply?.(this, msg)
  }
  push(msg: unknown) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) }) }
  open() { this.readyState = 1; this.onopen?.(); this.push({ type: 'connected' }) }
  close() { this.readyState = 3 }
}

function fakeSocket() {
  const original = globalThis.WebSocket
  FakeWS.all = []
  FakeWS.reply = null
  globalThis.WebSocket = FakeWS as any
  undo.push(() => { globalThis.WebSocket = original })
}

type Call = { url: string; method: string; headers: Record<string, string>; body: any }

function fakeFetch(answer: (call: Call) => unknown = () => ({ id: 1 })) {
  const original = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (url: unknown, init: RequestInit = {}) => {
    const call = {
      url:     decodeURIComponent(String(url).replace('http://h', '')),
      method:  init.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init.headers)),
      body:    init.body,
    }
    calls.push(call)
    const a = await answer(call)
    return a instanceof Response ? a : Response.json(a)
  }) as unknown as typeof fetch
  undo.push(() => { globalThis.fetch = original })
  return calls
}

function make(opts: Record<string, unknown> = {}): any {
  const c: any = createJunctionClient({ url: 'http://h', ...opts })
  undo.push(() => c.disconnect())
  return c
}

/** A client on an open fake socket that answers every frame. */
function onSocket(opts: Record<string, unknown> = {}, frames: string[] = []): any {
  fakeSocket()
  const c = make(opts)
  c.connect()
  FakeWS.reply = (ws, m) => queueMicrotask(() => {
    for (const frame of frames) ws.push({ type: 'service_frame', id: m.id, frame })
    ws.push({ type: 'service_result', id: m.id, result: 'done' })
  })
  FakeWS.all[0]!.open()
  return c
}
const sent = () => FakeWS.all[0]!.sent[0]

describe('a 401', () => {
  async function late(swap: boolean, via: 'call' | 'fetch') {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    fakeSocket()
    fakeFetch(async () => { await gate; return Response.json({ message: 'no' }, { status: 401 }) })
    const c = make({ token: 'old' })
    let emitted = 0
    c.on('unauthorized', () => emitted++)
    const p = via === 'call' ? c.service('items').find() : c.fetch('/x')
    p.catch(() => {})
    if (swap) c.setToken('new')
    release()
    await p.catch(() => {})
    return emitted
  }
  for (const via of ['call', 'fetch'] as const) {
    test(`for a replaced token signs nobody out (${via})`, async () => {
      expect(await late(true, via)).toBe(0)
    })
    test(`for the held token emits once (${via})`, async () => {
      expect(await late(false, via)).toBe(1)
    })
  }
})

describe('a relative url opens its socket from the origin', () => {
  function path(url: string) {
    fakeSocket()
    const had = Object.getOwnPropertyDescriptor(globalThis, 'location')
    Object.defineProperty(globalThis, 'location', { value: { origin: 'https://app.test' }, configurable: true })
    undo.push(() => { if (had) Object.defineProperty(globalThis, 'location', had); else delete (globalThis as any).location })
    make({ url }).connect()
    return new URL(FakeWS.all[0]!.url, 'https://app.test/admin/users').pathname
  }
  test("'' opens /ws", () => { expect(path('')).toBe('/ws') })
  test("'/api' opens /api/ws", () => { expect(path('/api')).toBe('/api/ws') })
  test('an absolute url opens /ws', () => { expect(path('https://app.test')).toBe('/ws') })
})

describe('a relayed call', () => {
  const relayed = (holder: any) => make({ relay: (call: any) => holder.forward(call) })

  test('of a streamed method keeps its answer and says once that the frames are dropped', async () => {
    const direct = await onSocket({}, ['one', 'two']).service('items').invoke('gen')
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await relayed(onSocket({}, ['one', 'two'])).service('items').invoke('gen')).toEqual(direct)
      expect(warn.mock.calls.map(c => String(c[0]))).toEqual([expect.stringContaining('items.gen streams')])
    } finally { warn.mockRestore() }
  })

  test('direct, the stream yields its frames', async () => {
    const c = onSocket({}, ['one', 'two'])
    const got: unknown[] = []
    for await (const f of c.service('items').invoke('gen')) got.push(f)
    expect(got).toEqual(['one', 'two'])
  })

  test('carries the call headers of the client that made it', async () => {
    const page = relayed(onSocket())
    page.setCallHeader('x-basket', 'b1')
    await page.service('items').invoke('go')
    expect(sent().meta.headers['x-basket']).toBe('b1')
  })

  async function down(method: string, extra: Record<string, unknown> = {}) {
    const calls = fakeFetch(() => ({ data: [] }))
    const holder = make({ callHeaders: { 'x-workspace': 'A' } })
    await holder.forward({ service: 'orders', method, id: null, data: null, query: null, ...extra })
    return calls[0]!
  }
  const elsewhere = { opts: { callHeaders: { 'x-workspace': 'B' } } }

  for (const [method, extra] of [['find', {}], ['get', { id: 1 }], ['create', { data: {} }]] as const) {
    test(`keeps its call headers over HTTP (${method})`, async () => {
      expect((await down(method, { ...extra, ...elsewhere })).headers['x-workspace']).toBe('B')
    })
  }

  for (const [method, extra] of [
    ['find', {}], ['archive', {}], ['create', { data: {} }], ['patch', { id: 1, data: {} }],
    ['remove', { id: 1 }], ['restore', { id: 1 }],
  ] as const) {
    test(`keeps its query over HTTP (${method})`, async () => {
      expect((await down(method, { ...extra, query: { status: 'draft' } })).url).toContain('status=draft')
    })
  }
})

describe('params travel', () => {
  test('on create over HTTP', async () => {
    const calls = fakeFetch()
    await make().service('posts').create({ a: 1 }, { select: ['id'] })
    expect(calls[0]!.url).toContain('$select')
  })
  test('on create over the socket', async () => {
    await onSocket().service('posts').create({ a: 1 }, { select: ['id'] })
    expect(sent().meta.query).toHaveProperty('$select')
  })
  test('on restore by id over HTTP', async () => {
    const calls = fakeFetch()
    await make().service('posts').restore(1, { withTemplates: true })
    expect(calls[0]!.url).toContain('$withTemplates')
  })
  test('on restore by id over the socket', async () => {
    await onSocket().service('posts').restore(1, { withTemplates: true })
    expect(sent().meta.query).toHaveProperty('$withTemplates')
  })
})

describe('a base', () => {
  test('on a filtered patch is refused by name', async () => {
    const calls = fakeFetch()
    await expect(make().service('posts').patch({ a: 1 }, { b: 2 }, undefined, { base: { b: 1 } })).rejects.toThrow(/filtered patch/)
    expect(calls).toEqual([])
  })
  test('on a patch by id is enveloped', async () => {
    const calls = fakeFetch()
    await make().service('posts').patch(1, { b: 2 }, undefined, { base: { b: 1 } })
    expect(calls[0]!.headers['x-frontier-write']).toBe('enveloped')
    expect(JSON.parse(calls[0]!.body)).toEqual({ data: { b: 2 }, base: { b: 1 } })
  })
  test('beside a File is refused', async () => {
    const calls = fakeFetch()
    const doc = new File(['x'], 'x.txt')
    await expect(make().service('posts').patch(1, { doc }, undefined, { base: { doc: null } })).rejects.toThrow(/base and a file/)
    expect(calls).toEqual([])
  })
})

describe('a missing id is refused, not sent as a filter', () => {
  const writes: Array<[string, (s: any) => Promise<unknown>]> = [
    ['patch',   s => s.patch(null, { a: 1 })],
    ['remove',  s => s.remove(null)],
    ['restore', s => s.restore(null)],
    ['restore', s => s.restore(undefined)],
  ]
  for (const [name, run] of writes) {
    test(name, async () => {
      const calls = fakeFetch()
      await expect(run(make().service('posts'))).rejects.toThrow(`posts.${name}`)
      expect(calls).toEqual([])
    })
  }
  test('restore(1) restores row 1', async () => {
    const calls = fakeFetch()
    await make().service('posts').restore(1)
    expect(calls[0]).toMatchObject({ method: 'PUT', url: '/posts/1' })
  })
})

test('a multiline string beside a File travels where newlines are kept', async () => {
  const calls = fakeFetch()
  await make().service('posts').create({ notes: 'a\nb', title: 't', avatar: new File(['x'], 'x.txt') })
  const form = calls[0]!.body as FormData
  expect(JSON.parse(form.get('$json') as string)).toEqual({ notes: 'a\nb' })
  expect(form.get('title')).toBe('t')
  const req = new Request('http://h', { method: 'POST', body: form })
  expect((await parseBody(req, 1_000_000)).data).toMatchObject({ notes: 'a\nb', title: 't' })
})
