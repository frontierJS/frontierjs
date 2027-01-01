import { describe, test, expect, afterEach } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'

// A socket that is not OPEN drops what is sent; close() fires onclose on a later
// turn, as a browser does.
const tick = (ms = 10) => new Promise<void>(r => setTimeout(r, ms))

class FakeWS {
  static all: FakeWS[] = []
  static reply: ((ws: FakeWS, msg: any) => void) | null = null
  readyState = 0
  sent: any[] = []
  onopen: any = null
  onclose: any = null
  onmessage: any = null
  onerror: any = null
  // Every test file shares one process: a client another file left reconnecting
  // opens its socket here too, and counted as one of ours it fails a count of one.
  constructor(public url: string, public protocols?: string[]) { if (url.startsWith('ws://reconnect.test/')) FakeWS.all.push(this) }
  send(s: string) {
    if (this.readyState !== 1) return
    const msg = JSON.parse(s)
    this.sent.push(msg)
    FakeWS.reply?.(this, msg)
  }
  push(msg: unknown) { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(msg) }) }
  open() { this.readyState = 1; this.onopen?.(); this.push({ type: 'connected' }) }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code, reason: '' }) }
  close() {
    if (this.readyState >= 2) return
    this.readyState = 2
    setTimeout(() => this.drop(1005), 0)
  }
  static live() { return FakeWS.all.filter(s => s.readyState < 2) }
}

function fakeSocket() {
  const original = globalThis.WebSocket
  FakeWS.all = []
  FakeWS.reply = null
  globalThis.WebSocket = FakeWS as any
  return () => { globalThis.WebSocket = original }
}

type Call = { url: string; method: string; headers: Record<string, string>; body: any }

function fakeFetch(answer: (call: Call, n: number) => any) {
  const original = globalThis.fetch
  const calls: Call[] = []
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    const call = { url: String(url), method: init.method ?? 'GET', headers, body: init.body }
    calls.push(call)
    const a = await answer(call, calls.length - 1)
    if (a instanceof Response) return a
    return Response.json(a)
  }) as any
  return { calls, restore: () => { globalThis.fetch = original } }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body as any, { status, headers })

const settle = <T>(p: Promise<T>, ms = 200) =>
  Promise.race([
    p.then(value => ({ state: 'resolved' as const, value: value as any }), error => ({ state: 'rejected' as const, value: error })),
    tick(ms).then(() => ({ state: 'pending' as const, value: null as any })),
  ])

const undo: Array<() => void> = []
afterEach(() => { while (undo.length) undo.pop()!() })
function make(opts: any = {}) {
  const c: any = createJunctionClient({ url: 'http://reconnect.test', reconnectDelay: 20, ...opts })
  undo.push(() => c.disconnect())
  return c
}

describe('a socket opened during a reconnect backoff', () => {
  async function run(trigger: ((c: any) => void) | null) {
    undo.push(fakeSocket())
    const c = make()
    let seen = 0
    c.service('items').on('created', () => seen++)
    c.connect()
    FakeWS.all[0].open()
    FakeWS.all[0].drop()
    trigger?.(c)
    await tick(80)
    for (const s of FakeWS.live()) s.open()
    for (const s of FakeWS.live()) s.push({ type: 'event', event: 'items created', data: { id: 1 } })
    return { live: FakeWS.live().length, seen }
  }
  test('connect() during backoff leaves one socket', async () => {
    expect(await run(c => c.connect())).toEqual({ live: 1, seen: 1 })
  })
  test('setToken during backoff leaves one socket', async () => {
    expect(await run(c => c.setToken('t2'))).toEqual({ live: 1, seen: 1 })
  })
  test('control backoff alone leaves one socket', async () => {
    expect(await run(null)).toEqual({ live: 1, seen: 1 })
  })
})

describe('a call in flight when the socket is cycled', () => {
  async function run(cycle: (c: any, ws: FakeWS) => void) {
    undo.push(fakeSocket())
    const c = make({ timeout: 600, token: 'a' })
    c.connect()
    const ws = FakeWS.all[0]
    ws.open()
    const p = c.service('items').get(1)
    p.catch(() => {})
    expect(ws.sent.length).toBe(1)
    cycle(c, ws)
    return settle(p, 150)
  }
  test('setToken rejects the call in flight at once', async () => {
    const r = await run(c => c.setToken('b'))
    expect(r.state === 'rejected' ? r.value.message : r.state).toStartWith('WebSocket closed')
  })
  test('setSocketQuery rejects the call in flight at once', async () => {
    const r = await run(c => c.setSocketQuery({ room: 'b' }))
    expect(r.state === 'rejected' ? r.value.message : r.state).toStartWith('WebSocket closed')
  })
  test('control a server close rejects the call at once', async () => {
    const r = await run((_c, ws) => ws.drop())
    expect(r.state === 'rejected' ? r.value.message : r.state).toStartWith('WebSocket closed')
  })
})

describe('an open view across a token change', () => {
  async function run(change: boolean) {
    undo.push(fakeSocket())
    const c = make({ timeout: 400, token: 'a' })
    let owner = 'a'
    // The view also re-reads on `reconnected`, after a random delay that can
    // land inside this test and answer for the re-read being measured.
    const random = Math.random
    Math.random = () => 0.99
    undo.push(() => { Math.random = random })
    // The new socket is not up yet when the view re-reads, so that read is HTTP.
    undo.push(fakeFetch(() => ({ id: 1, owner })).restore)
    FakeWS.reply = (ws, m) => {
      if (m.type !== 'service_call') return
      const row = { id: 1, owner }
      setTimeout(() => ws.push({ type: 'service_result', id: m.id, result: row }), 5)
    }
    const res = c.resource('items')
    FakeWS.all[0].open()
    const v = res.record(1)
    await v.ready
    expect(v.get()).toEqual({ id: 1, owner: 'a' })
    if (change) {
      owner = 'b'
      c.setToken('b')
      await tick(5)
      for (const s of FakeWS.live()) s.open()
    }
    await tick(600)
    return { row: v.get(), error: v.error() }
  }
  test('an open record view re-reads as the new caller', async () => {
    expect(await run(true)).toEqual({ row: { id: 1, owner: 'b' }, error: null })
  })
  test('control the view holds its row with no change', async () => {
    expect(await run(false)).toEqual({ row: { id: 1, owner: 'a' }, error: null })
  })
})

describe('sign-out and sign-in', () => {
  async function run(identity: 'cookie' | 'token') {
    undo.push(fakeSocket())
    let user = 'a'
    const changed = { 'x-frontier-credential': 'changed' }
    const f = fakeFetch(call => {
      if (call.url.endsWith('/auth/logout')) { user = 'none'; return json({ ok: true }, 200, identity === 'cookie' ? changed : {}) }
      if (call.url.endsWith('/auth/login')) {
        user = 'b'
        return identity === 'cookie' ? json({ user: { id: 'b' } }, 200, changed) : json({ user: { id: 'b' }, token: 'tb' })
      }
      return json({ id: 1, owner: user })
    })
    undo.push(f.restore)
    const c = make(identity === 'cookie' ? { cookieAuth: true } : { token: 'ta' })
    const res = c.resource('items')
    const v = res.record(1)
    await v.ready
    expect(v.get()).toEqual({ id: 1, owner: 'a' })
    await c.auth.signOut()
    await c.auth.signIn('b@b.c', 'pw')
    await tick(50)
    const next = res.record(1)
    await next.ready
    return { open: v.get(), next: next.get() }
  }
  test('cookie mode sign-out and sign-in drop the previous user rows', async () => {
    const b = { id: 1, owner: 'b' }
    expect(await run('cookie')).toEqual({ open: b, next: b })
  })
  test('control token mode drops them', async () => {
    const b = { id: 1, owner: 'b' }
    expect(await run('token')).toEqual({ open: b, next: b })
  })
})

describe('the workspace a sign-in answered with', () => {
  async function run(signOutFirst: boolean) {
    let n = 0
    const f = fakeFetch(call => call.url.endsWith('/auth/login')
      ? (++n, { user: { id: n }, token: 't' + n, workspaceId: signOutFirst && n === 1 ? 'wsA' : 'wsB' })
      : { ok: true })
    undo.push(f.restore)
    undo.push(fakeSocket())
    const c = make()
    if (signOutFirst) {
      await c.auth.signIn('a@b.c', 'pw')
      await c.auth.signOut()
    }
    await c.auth.signIn('b@b.c', 'pw')
    return c.callHeaders()['x-workspace-id']
  }
  test('the next user sends their own workspace id', async () => {
    expect(await run(true)).toBe('wsB')
  })
  test('control a first sign-in adopts its workspace id', async () => {
    expect(await run(false)).toBe('wsB')
  })
})

describe('a workspace switch', () => {
  async function run(to: string) {
    undo.push(fakeSocket())
    const f = fakeFetch(call => ({ id: 5, ws: call.headers['x-workspace-id'] }))
    undo.push(f.restore)
    const c = make({ workspaceId: 'w1' })
    const res = c.resource('items')
    const first = res.record(5)
    await first.ready
    first.release()
    c.setWorkspace(to)
    const v = res.record(5)
    await v.ready
    return v.get()
  }
  test('record(id) after a workspace switch answers that workspace row', async () => {
    expect(await run('w2')).toEqual({ id: 5, ws: 'w2' })
  })
  test('control same workspace answers its row', async () => {
    expect(await run('w1')).toEqual({ id: 5, ws: 'w1' })
  })
})

describe('what a change of caller leaves alone', () => {
  const answer = (workspaceId: string) => fakeFetch(call => call.url.endsWith('/auth/login')
    ? { user: { id: 1 }, token: 't' + Math.random(), workspaceId }
    : { ok: true })

  test('a workspace the app passed survives a sign-out', async () => {
    const f = answer('wsA')
    undo.push(f.restore, fakeSocket())
    const c = make({ workspaceId: 'mine' })
    await c.auth.signIn('a@b.c', 'pw')
    await c.auth.signOut()
    expect(c.workspaceId).toBe('mine')
  })

  test('a token refresh keeps the workspace the sign-in answered with', async () => {
    const f = answer('wsA')
    undo.push(f.restore, fakeSocket())
    const c = make()
    await c.auth.signIn('a@b.c', 'pw')
    c.setToken('fresh')
    expect(c.workspaceId).toBe('wsA')
  })

  test('a cookie sign-in as the same person keeps their rows', async () => {
    const f = fakeFetch(call => call.url.endsWith('/auth/login') ? { user: { id: 'a' } } : { id: 1 })
    undo.push(f.restore, fakeSocket())
    const c = make({ cookieAuth: true })
    await c.auth.signIn('a@b.c', 'pw')
    const v = c.resource('items').record(1)
    await v.ready
    await c.auth.signIn('a@b.c', 'pw')
    expect(v.get()).toEqual({ id: 1 })
  })
})
