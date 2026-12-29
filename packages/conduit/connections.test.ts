// Connections that outlive, duplicate or outwait what asked for them: teardown
// landing mid-connect, a reconnect beside a send, a peer that goes quiet. Every
// far end is a real Bun server on loopback, because each of these is a race
// between events a fake socket would deliver in the wrong order.
import { expect, it, test, describe, afterAll, beforeEach } from 'bun:test'
import { createConduit, createMemoryStore, createNullResolver, createStaticResolver, ConduitStreamError } from './src/index.ts'
import { WebSocketTransport } from './src/transports/websocket.ts'

describe('register() on a subscribed broker target', () => {
  const until = async (ok: () => boolean, ms: number) => {
    const end = Date.now() + ms
    while (!ok() && Date.now() < end) await Bun.sleep(20)
    return ok()
  }

  // again=false is the control: identical but for the second register().
  for (const again of [false, true]) {
    it(`a declared receiver keeps receiving ${again ? 'after its target is re-registered' : '(control: no re-register)'}`, async () => {
      const open = new Set<any>()
      let dials = 0
      const server = Bun.serve({
        port: 0, hostname: '127.0.0.1',
        fetch: (req, s) => (s.upgrade(req) ? undefined : new Response('no', { status: 400 })),
        websocket: { open(ws) { dials++; open.add(ws) }, close(ws) { open.delete(ws) }, message() {} },
      })
      const push = (id: string) => { for (const ws of open) ws.send(JSON.stringify({ id, type: 'message', body: id })) }
      const target = { id: 'b', kind: 'broker' as const, protocol: 'websocket' as const, address: `ws://127.0.0.1:${server.port}/`, auth: { type: 'none' as const } }
      const applied: string[] = []
      const c = createConduit({})
      try {
        await c.register(target)
        await c.receive({
          provider: 'p', target: 'b',
          dialect: { parse: (m: any) => ({ id: m.id, type: 't', payload: m.body }), dedupeKey: (m: any) => m.id },
          apply(ev: any) { applied.push(ev.id); return 'applied' },
        })
        push('before')
        expect(await until(() => applied.includes('before'), 2_000)).toBe(true)

        if (again) {
          await c.register(target)
          // Four seconds: well past the 1 s first reconnect backoff.
          await until(() => dials === 2 && open.size === 1, 4_000)
        }
        push('after')
        await until(() => applied.includes('after'), 1_000)
        expect(applied).toEqual(['before', 'after'])
      } finally {
        await c.destroy()
        server.stop(true)
      }
    }, 12_000)
  }
})

describe("stream() over a websocket honors the caller's signal", () => {
  // A far end that accepts the stream request; it answers one chunk on /one and nothing on /quiet.
  let frames: any[] = []
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch(req, s) { return s.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw))
        if (m.type !== 'request') return
        frames.push(m)
        if (m.path === '/one') ws.send(JSON.stringify({ id: m.id, type: 'stream_chunk', seq: 1, body: 'a' }))
      },
    },
  })
  afterAll(() => { server.stop(true) })
  beforeEach(() => { frames = [] })

  const open = async (onGet = () => {}) => {
    const c = createConduit({
      targets: [{ id: 'server:far', kind: 'server', protocol: 'websocket',
        address: `ws://127.0.0.1:${server.port}`, auth: { type: 'bearer', credential_ref: 'k' } }],
      credentials: { get: async () => { onGet(); return 'tok' } },
    } as any)
    await c.init()
    return c
  }

  // Settles as the error kind, 'ended', or 'HUNG' after 1.5 s.
  const outcome = (c: any, path: string, signal: AbortSignal, got: unknown[] = []) => Promise.race([
    (async () => {
      try {
        for await (const ch of c.stream({ target: 'server:far', method: 'GET', path, signal })) got.push(ch.data)
        return 'ended'
      } catch (e) { return e instanceof ConduitStreamError ? (e as any).conduit.kind : String(e) }
    })(),
    Bun.sleep(1500).then(() => 'HUNG'),
  ])

  test('control: a signal already aborted is refused by conduit.stream() and sends nothing', async () => {
    const c = await open()
    try {
      expect(await outcome(c, '/quiet', AbortSignal.abort())).toBe('aborted')
      expect(frames.length).toBe(0)
    } finally { await c.destroy() }
  }, 5000)

  test('AbortSignal.timeout(100) ends a quiet websocket stream as aborted', async () => {
    const c = await open()
    try {
      const got = await outcome(c, '/quiet', AbortSignal.timeout(100))
      expect(frames.length).toBe(1)   // the stream really was opened
      expect(got).toBe('aborted')
    } finally { await c.destroy() }
  }, 5000)

  test('the signal ends a stream that has already yielded a chunk', async () => {
    const c = await open()
    try {
      const got: unknown[] = []
      const r = await outcome(c, '/one', AbortSignal.timeout(100), got)
      expect(got).toEqual(['a'])
      expect(r).toBe('aborted')
    } finally { await c.destroy() }
  }, 5000)

  test('a signal aborted while the socket is being opened sends no request frame', async () => {
    const ac = new AbortController()
    const c = await open(() => ac.abort())
    try {
      const r = await outcome(c, '/quiet', ac.signal)
      expect({ r, frames: frames.length }).toEqual({ r: 'aborted', frames: 0 })
    } finally { await c.destroy() }
  }, 5000)
})

describe('a stream the peer refuses throws', () => {
  // A peer that refuses every request with the envelope's own 'error' frame.
  async function setup() {
    let frames = 0
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (req, s) => s.upgrade(req) ? undefined : new Response('no', { status: 400 }),
      websocket: { message(ws, raw) {
        const { id, type } = JSON.parse(String(raw))
        if (type !== 'request') return
        frames++
        ws.send(JSON.stringify({ id, type: 'error', error: 'no such stream' }))
      } },
    })
    const conduit = createConduit({
      credentials: createStaticResolver({ S: 'x' }),
      targets: [{ id: 'w', kind: 'outpost', protocol: 'websocket',
        address: `ws://127.0.0.1:${server.port}`, auth: { type: 'bearer', ref: 'S' }, resilience: { max_concurrent: 1 } }],
    })
    await conduit.init()
    return { conduit, frames: () => frames, stop: () => { conduit.destroy(); server.stop(true) } }
  }

  it('control: send() reports the same error frame', async () => {
    const s = await setup()
    try {
      const r = await s.conduit.send({ target: 'w', method: 'logs', path: '/err' })
      expect(r.error).toMatchObject({ kind: 'server_error', message: 'no such stream' })
    } finally { s.stop() }
  }, 5000)

  it('stream() throws ConduitStreamError when the peer refuses the stream', async () => {
    const s = await setup()
    try {
      const drained = (async () => {
        for await (const _ of s.conduit.stream({ target: 'w', method: 'logs', path: '/err' })) { /* none */ }
        return 'ended cleanly'
      })().catch((e: unknown) => e)
      const got = await Promise.race([drained, Bun.sleep(2000).then(() => 'STILL HANGING after 2s')])
      expect(s.frames()).toBe(1)   // the peer did get and refuse the request

      // Is the target's only slot free again?
      const next = await s.conduit.send({ target: 'w', method: 'logs', path: '/err' })

      expect(got).toBeInstanceOf(ConduitStreamError)
      expect((got as Error).message).toBe('no such stream')
      expect(next.error?.kind).toBe('server_error')   // not 'overloaded'
    } finally { s.stop() }
  }, 6000)
})

describe('a send or stream in flight across destroy()', () => {
  // README, destroy(): "a late in-flight send() returns connection_failed and
  // stream() throws, rather than quietly opening a fresh connection after shutdown".
  async function setup(protocol: 'http' | 'websocket', slowMs: number) {
    const seen = { afterDestroy: 0, open: 0 }
    let down = false
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, s) {
        if (down) seen.afterDestroy++
        if (protocol === 'websocket' && s.upgrade(req)) return
        return Response.json({ ok: true })
      },
      websocket: { open() { seen.open++ }, close() { seen.open-- }, message() {} },
    })
    const store = createMemoryStore()
    const c = createConduit({ store, retry_limit: 0, timeout_ms: 500, targets: [{
      id: 'a', kind: 'service', protocol, auth: { type: 'none' },
      address: `${protocol === 'http' ? 'http' : 'ws'}://127.0.0.1:${server.port}`,
      registered_at: 0, last_seen_at: null,
    }] } as any)
    await c.init()
    const get = store.get.bind(store)
    if (slowMs) store.get = async (id: string) => { await Bun.sleep(slowMs); return get(id) }
    return { c, seen, server, destroy: async () => { await c.destroy(); down = true } }
  }

  for (const slowMs of [50, 0])
    test(`http send() in flight across destroy(), ${slowMs ? 'store.get takes 50ms' : 'stock memory store'}`, async () => {
      const h = await setup('http', slowMs)
      try {
        const p = h.c.send({ target: 'a', method: 'GET', path: '/x' })
        if (slowMs) await Bun.sleep(5)
        await h.destroy()
        const r = await p
        expect({ kind: r.error?.kind, data: r.data, requestsAfterDestroy: h.seen.afterDestroy })
          .toEqual({ kind: 'connection_failed', data: null, requestsAfterDestroy: 0 })
      } finally { h.server.stop(true) }
    }, 5000)

  test('http stream() in flight across destroy()', async () => {
    const h = await setup('http', 50)
    try {
      const p = (async () => { for await (const _ of h.c.stream({ target: 'a', method: 'GET', path: '/x' })) { /* drain */ } return 'ended' })()
        .catch((e: any) => e.conduit?.kind ?? String(e))
      await Bun.sleep(5)
      await h.destroy()
      expect({ result: await p, requestsAfterDestroy: h.seen.afterDestroy })
        .toEqual({ result: 'connection_failed', requestsAfterDestroy: 0 })
    } finally { h.server.stop(true) }
  }, 5000)

  test('websocket send() in flight across destroy() leaves no socket open', async () => {
    const h = await setup('websocket', 50)
    try {
      const p = h.c.send({ target: 'a', method: 'GET', path: '/x' })
      await Bun.sleep(5)
      await h.destroy()
      const r = await p
      await Bun.sleep(100)
      expect({ kind: r.error?.kind, dialsAfterDestroy: h.seen.afterDestroy, socketsStillOpen: h.seen.open })
        .toEqual({ kind: 'connection_failed', dialsAfterDestroy: 0, socketsStillOpen: 0 })
    } finally { h.server.stop(true) }
  }, 5000)
})

describe('a websocket still connecting at destroy() or deregister()', () => {
  // README, app.conduit.destroy(): "a late in-flight send() returns connection_failed
  // ... rather than quietly opening a fresh connection after shutdown."
  for (const teardown of ['destroy', 'deregister'] as const) {
    test(`${teardown}() while the websocket credential resolves: nothing opens or is sent`, async () => {
      let opened = 0, live = 0
      const requests: string[] = []
      const server = Bun.serve({
        port: 0, hostname: '127.0.0.1',
        fetch: (req, s) => s.upgrade(req) ? undefined : new Response('no', { status: 400 }),
        websocket: {
          open() { opened++; live++ },
          close() { live-- },
          message(ws, raw) {
            const m = JSON.parse(String(raw))
            if (m.type !== 'request') return
            requests.push(m.path)
            ws.send(JSON.stringify({ id: m.id, type: 'response', body: 'applied' }))
          },
        },
      })
      let resolving = false
      const c = createConduit({
        credentials: { get: async () => { resolving = true; await Bun.sleep(50); return 'secret' } },
        targets: [{
          id: 'outpost:1', kind: 'outpost', protocol: 'websocket',
          address: `ws://127.0.0.1:${server.port}/`, auth: { type: 'bearer', ref: 'K' },
        }],
      })
      await c.init()
      try {
        const sending = c.send({ target: 'outpost:1', method: 'POST', path: '/restart' })
        await Bun.sleep(10)
        expect(resolving).toBe(true)          // setup check: teardown lands mid-connect
        await (teardown === 'destroy' ? c.destroy() : c.deregister('outpost:1'))
        const result = await Promise.race([sending, Bun.sleep(3000).then(() => 'hung' as const)])
        await Bun.sleep(100)
        const seen = { kind: result === 'hung' ? 'hung' : result.error?.kind ?? 'ok', opened, live, requests }
        expect(seen).toEqual({ kind: 'connection_failed', opened: 0, live: 0, requests: [] })
      } finally {
        await c.destroy()
        server.stop(true)
      }
    }, 5000)
  }
})

describe('a broker still connecting at destroy() or deregister()', () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

  function broker() {
    const live = new Set<any>()
    let opened = 0
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (req, s) => s.upgrade(req) ? undefined : new Response('no', { status: 400 }),
      websocket: { open(ws) { opened++; live.add(ws) }, close(ws) { live.delete(ws) }, message() {} },
    })
    return {
      url: `ws://127.0.0.1:${server.port}/`,
      push: () => { for (const ws of live) ws.send(JSON.stringify({ id: 'm-1', type: 'message', body: 1 })) },
      get opened() { return opened }, get live() { return live.size },
      stop: () => server.stop(true),
    }
  }

  async function run(end: (c: any) => Promise<void>, endAfter: number, viaDial = false) {
    const b = broker()
    try {
      const c = createConduit({
        store: createMemoryStore(),
        credentials: { get: async () => { await sleep(150); return 'tok' } },
      })
      await c.register({
        id: 'b', kind: 'broker', protocol: 'websocket', address: viaDial ? '' : b.url,
        auth: viaDial ? { type: 'none' } : { type: 'bearer', ref: 'T' },
      })
      const seen: string[] = []
      const framing = viaDial ? {
        dial: async () => { await sleep(150); return b.url },
        decode: (f: string) => JSON.parse(f),
      } : undefined
      // Settling either way is fine: nothing promises which.
      const sub = (c.subscribe as (...a: unknown[]) => Promise<void>)('b', (m: any) => { seen.push(m.id) }, framing).catch(() => {})
      await sleep(endAfter)
      await end(c)
      await Promise.race([sub, sleep(1000)])
      await sleep(100)
      b.push()
      await sleep(100)
      await c.destroy()          // a second chance to close whatever is left
      await sleep(100)
      return { opened: b.opened, live: b.live, seen, subscriptions: c.stats().subscriptions }
    } finally { b.stop() }
  }

  const nothing = { opened: 0, live: 0, seen: [], subscriptions: {} }

  it('control: destroy() after the dial closes the socket', async () => {
    expect(await run(c => c.destroy(), 400)).toEqual({ ...nothing, opened: 1 })
  }, 5000)
  it('destroy() while the credential resolves opens no connection', async () => {
    expect(await run(c => c.destroy(), 50)).toEqual(nothing)
  }, 5000)
  it('deregister() while the credential resolves opens no connection', async () => {
    expect(await run(c => c.deregister('b'), 50)).toEqual(nothing)
  }, 5000)
  it('destroy() while framing.dial resolves opens no connection', async () => {
    expect(await run(c => c.destroy(), 50, true)).toEqual(nothing)
  }, 5000)
})

describe('subscribe() overlapping destroy()', () => {
  function broker() {
    let dials = 0
    const open = new Set<any>()
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, s) { dials++; return s.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
      websocket: { open(ws) { open.add(ws) }, close(ws) { open.delete(ws) }, message() {} },
    })
    return { server, open, get dials() { return dials } }
  }

  async function run(destroyDuringSubscribe: boolean) {
    const far = broker()
    const got: string[] = []
    const conduit = createConduit({ credentials: { get: async () => null } })
    await conduit.init()
    await conduit.register({ id: 'b', kind: 'broker', protocol: 'websocket',
      address: `ws://127.0.0.1:${far.server.port}/`, auth: { type: 'none' } })
    const p = conduit.subscribe('b', (m: any) => { got.push(m.id) }).catch(() => {})
    if (!destroyDuringSubscribe) await p
    await conduit.destroy()
    await p
    await Bun.sleep(200)
    const openAfterDestroy = far.open.size
    for (const ws of far.open) ws.send(JSON.stringify({ id: 'late', type: 'message', body: 1 }))
    await Bun.sleep(100)
    // Drop whatever is still up; the first redial backoff is 1s.
    const before = far.dials
    for (const ws of far.open) ws.close()
    await Bun.sleep(1500)
    const redials = far.dials - before
    await conduit.destroy()
    far.server.stop(true)
    return { openAfterDestroy, got, redials }
  }

  const QUIET = { openAfterDestroy: 0, got: [], redials: 0 }

  test('control: destroy() after subscribe() settles closes the broker for good', async () => {
    expect(await run(false)).toEqual(QUIET)
  }, 8000)

  test('destroy() while subscribe() is resolving leaves no broker connection', async () => {
    expect(await run(true)).toEqual(QUIET)
  }, 8000)
})

describe('a send during the background reconnect', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  // An outpost whose every upgrade after the first takes 200ms. /slow answers after 400ms.
  async function rig(sendWhileDialing: boolean) {
    const live = new Set<any>()
    const slowOn: any[] = []
    let upgrades = 0
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req, srv) {
        if (++upgrades > 1) await wait(200)
        return srv.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        open(ws) { live.add(ws) },
        close(ws) { live.delete(ws) },
        async message(ws, raw) {
          const m = JSON.parse(String(raw))
          if (m.type !== 'request') return
          if (m.path === '/slow') { slowOn.push(ws); await wait(400) }
          ws.send(JSON.stringify({ id: m.id, type: 'response', body: { ok: true } }))
        },
      },
    })
    let dialing!: () => void
    const reconnect = new Promise<void>((r) => { dialing = r })
    const conduit = createConduit({
      targets: [{ id: 'hub:peer', kind: 'server', protocol: 'websocket', address: `ws://127.0.0.1:${server.port}/`, auth: { type: 'none' } }],
      observers: { onReconnect: () => dialing() },
    } as any)
    await conduit.init?.()
    const send = (method: string, path: string) => conduit.send({ target: 'hub:peer', method, path, body: {} })

    expect((await send('GET', '/first')).error).toBeNull()
    for (const ws of live) ws.close()                       // the server drops the socket
    expect(await Promise.race([reconnect.then(() => 'redialing'), wait(3000)])).toBe('redialing') // ~1s later the background redial starts
    await wait(50)                                          // its upgrade is still pending
    expect(upgrades).toBe(2)
    if (sendWhileDialing) expect((await send('GET', '/during')).error).toBeNull()
    await wait(400)
    return { live, slowOn, send, upgrades: () => upgrades, stop: async () => { await conduit.destroy(); server.stop(true) } }
  }

  test('control: the redial alone leaves one socket', async () => {
    const r = await rig(false)
    try { expect(r.live.size).toBe(1) } finally { await r.stop() }
  }, 10_000)

  test('a send during the background redial shares its socket', async () => {
    const r = await rig(true)
    try { expect({ live: r.live.size, upgrades: r.upgrades() }).toEqual({ live: 1, upgrades: 2 }) } finally { await r.stop() }
  }, 10_000)

  test('a POST in flight is not failed by another socket of the same target closing', async () => {
    const r = await rig(true)
    try {
      const post = r.send('POST', '/slow')
      await wait(100)
      expect(r.slowOn.length).toBe(1)
      for (const ws of r.live) if (ws !== r.slowOn[0]) ws.close()   // only sockets NOT carrying the POST
      const { data, error } = await post
      expect({ data, error }).toEqual({ data: { ok: true }, error: null })
    } finally { await r.stop() }
  }, 10_000)
})

describe('frames behind the end of a handshake', () => {
  // The provider greets, then pushes one event straight after. The handshake reads
  // the greeting with next(), then does 20ms of its own async work.
  for (const work of [20]) test(`the event sent right after hello is applied (handshake work: ${work}ms)`, async () => {
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (req, s) => s.upgrade(req) ? undefined : new Response('no', { status: 400 }),
      websocket: {
        open(ws) {
          ws.send('hello')
          ws.send(JSON.stringify({ id: 'e1', body: 1 }))
          setTimeout(() => ws.send(JSON.stringify({ id: 'e2', body: 2 })), 150)
        },
        message() {},
      },
    })
    const c = createConduit({ store: createMemoryStore(), credentials: { get: async () => '' } } as any)
    await c.register({
      id: 'broker:x', kind: 'broker', protocol: 'websocket', address: `ws://127.0.0.1:${server.port}/`,
      auth: { type: 'none' }, registered_at: 1, last_seen_at: null,
    })
    const applied: string[] = []
    try {
      await c.receive({
        provider: 'x', target: 'broker:x',
        dialect: {
          framing: {
            async handshake(link) {
              await link.next(f => f === 'hello')
              if (work) await Bun.sleep(work)
            },
            decode: f => { try { return JSON.parse(f) } catch { return null } },
          },
          parse: m => ({ id: m.id, type: 't', payload: m.body }),
          dedupeKey: m => m.id,
        },
        opened() { applied.push('opened') },
        apply(ev) { applied.push(ev.id); return 'applied' },
      })
      await Bun.sleep(400)
      const { connected, received, dropped } = c.stats().subscriptions['broker:x']!
      // e2, sent later on the same connection, shows the link and receiver work.
      expect({ applied, connected, received, dropped })
        .toEqual({ applied: ['opened', 'e1', 'e2'], connected: true, received: 2, dropped: 0 })
    } finally {
      await c.destroy()
      server.stop(true)
    }
  }, 5000)
})

describe("connecting spends the send's own budget", () => {
  // Accepts TCP, reads the upgrade request, never answers it.
  async function setup() {
    let accepted = 0
    const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { open() { accepted++ }, data() {} } })
    const conduit = createConduit()
    await conduit.register({
      id: 'peer:mute', kind: 'outpost', protocol: 'websocket',
      address: `ws://127.0.0.1:${server.port}/`, auth: { type: 'none' },
      resilience: { timeout_ms: 100, deadline_ms: 300, retry_limit: 0 },
      registered_at: 1_000, last_seen_at: null,
    } as any)
    return { conduit, accepted: () => accepted, stop: () => server.stop(true) }
  }
  const within = (p: Promise<any>, ms: number) => Promise.race([p, Bun.sleep(ms).then(() => 'STILL PENDING')])

  test('send() settles within deadline_ms when the upgrade is never answered', async () => {
    const s = await setup()
    const r = await within(s.conduit.send({ target: 'peer:mute', method: 'GET', path: '/x' }), 3000)
    expect(s.accepted()).toBe(1)
    s.stop()
    expect(r).not.toBe('STILL PENDING')
    expect(r.error).not.toBeNull()
  }, 5000)

  test('signal ends send() while the upgrade is unanswered', async () => {
    const s = await setup()
    const r = await within(s.conduit.send({ target: 'peer:mute', method: 'GET', path: '/x', signal: AbortSignal.timeout(50) }), 3000)
    s.stop()
    expect(r).not.toBe('STILL PENDING')
    expect(r.error.kind).toBe('aborted')
  }, 5000)

  test('a later send dials again instead of joining the dead connect', async () => {
    const s = await setup()
    const go = () => within(s.conduit.send({ target: 'peer:mute', method: 'GET', path: '/x' }), 1000)
    await go()
    await Bun.sleep(100)
    await go()
    const n = s.accepted()
    s.stop()
    expect(n).toBeGreaterThanOrEqual(2)
  }, 5000)

  test('stream() throws when the upgrade is never answered', async () => {
    const s = await setup()
    const it = s.conduit.stream({ target: 'peer:mute', method: 'GET', path: '/x' })[Symbol.asyncIterator]()
    const r = await within(it.next().then(() => 'yielded', (e: any) => e), 3000)
    s.stop()
    expect(r).not.toBe('STILL PENDING')
    expect(r).toBeInstanceOf(Error)
  }, 5000)
})

describe('a websocket POST canceled before it was written', () => {
  async function run(upgradeDelayMs: number) {
    const frames: string[] = []
    const srv = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req, server) {
        await Bun.sleep(upgradeDelayMs)
        return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: { message(_ws, m) { frames.push(String(m)) } }, // records, never answers
    })
    const c = createConduit({ credentials: createNullResolver() })
    try {
      await c.register({
        id: 'ws:slow', kind: 'outpost', protocol: 'websocket', address: `ws://127.0.0.1:${srv.port}`,
        auth: { type: 'none' }, registered_at: Date.now(), last_seen_at: null,
      } as any)
      const r = await c.send({
        target: 'ws:slow', method: 'POST', path: '/charge', body: { a: 1 }, signal: AbortSignal.timeout(100),
      })
      await Bun.sleep(150) // let any written frame land
      return { r, frames }
    } finally {
      await c.destroy()
      srv.stop(true)
    }
  }

  test('a POST canceled during the upgrade, before any frame was written, is not indeterminate', async () => {
    const { r, frames } = await run(300)
    expect(frames).toEqual([])
    expect(r.error?.kind).toBe('aborted')
    // types.ts: "Never set where nothing left the process"
    expect(r.error?.indeterminate).toBeUndefined()
    expect(r.error?.retryable).toBe(true)
  }, 5000)

  test('control: a POST canceled after its frame was written stays indeterminate', async () => {
    const { r, frames } = await run(0)
    expect(frames).toHaveLength(1)
    expect(r.error?.kind).toBe('aborted')
    expect(r.error?.indeterminate).toBe(true)
    expect(r.error?.retryable).toBe(false)
  }, 5000)
})

describe('a refused second subscribe()', () => {
  const until = async (f: () => boolean, ms = 3000) => {
    const end = Date.now() + ms
    while (!f() && Date.now() < end) await Bun.sleep(10)
    return f()
  }

  async function run(second: boolean) {
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, s) { return s.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
      websocket: { open(ws) { ws.subscribe('all') }, message() {} },
    })
    const checks = new Map<string, () => boolean>()
    const c = createConduit({ registerReadiness: (n: string, f: () => boolean) => { checks.set(n, f) } })
    try {
      await c.register({ id: 'b', kind: 'broker', protocol: 'websocket', address: `ws://127.0.0.1:${server.port}`, auth: { type: 'none' }, readiness: true })
      const got: string[] = []
      await c.subscribe('b', async (m: any) => { got.push(m.id) })
      await until(() => c.stats().subscriptions.b?.connected === true)
      const before = { listed: 'b' in c.stats().subscriptions, ready: checks.get('conduit:b')!() }

      let refused = ''
      if (second) await c.subscribe('b', async () => {}).catch((e: Error) => { refused = e.message })

      server.publish('all', JSON.stringify({ id: 'm1', type: 'message', body: 1 }))
      const firstStillReceives = await until(() => got.includes('m1'))
      const listed = 'b' in c.stats().subscriptions

      await server.stop(true)            // the broker goes down
      await until(() => checks.get('conduit:b')!() === false, 1500)
      return { before, refused, firstStillReceives, listed, readyWhileDown: checks.get('conduit:b')!() }
    } finally {
      await c.destroy()
      server.stop(true)
    }
  }

  const promised = { before: { listed: true, ready: true }, firstStillReceives: true, listed: true, readyWhileDown: false }

  test('control: one subscriber is listed, and its readiness goes false when the broker is down', async () => {
    expect(await run(false)).toEqual({ ...promised, refused: '' })
  }, 10_000)

  test('a refused second subscribe() leaves the live subscription in stats and readiness', async () => {
    expect(await run(true)).toEqual({ ...promised, refused: expect.stringContaining('already has a subscriber') })
  }, 10_000)
})

describe('max_response_bytes on a binary frame', () => {
  async function reply(binary: boolean, size: number) {
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, s) { return s.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
      websocket: {
        message(ws, raw) {
          const { id } = JSON.parse(String(raw))
          const text = JSON.stringify({ id, type: 'response', body: 'x'.repeat(size) })
          ws.send(binary ? Buffer.from(text) : text)
        },
      },
    })
    const c = createConduit({ credentials: createNullResolver() })
    try {
      await c.register({
        id: 'outpost:a', kind: 'outpost', protocol: 'websocket', address: `ws://127.0.0.1:${server.port}`,
        auth: { type: 'none' }, registered_at: 1, last_seen_at: null,
        resilience: { max_response_bytes: 1_000, timeout_ms: 2_000, retry_limit: 0 },
      } as any)
      const r: any = await c.send({ target: 'outpost:a', method: 'GET', path: '/x' })
      return { kind: r.error?.kind ?? null, delivered: r.data?.length ?? null }
    } finally { c.destroy(); server.stop(true) }
  }

  it('control: an oversized text frame is refused', async () => {
    expect(await reply(false, 5_000)).toEqual({ kind: 'invalid_response', delivered: null })
  }, 5_000)

  it('control: a binary frame under the cap is delivered', async () => {
    expect(await reply(true, 100)).toEqual({ kind: null, delivered: 100 })
  }, 5_000)

  it('an oversized binary frame is refused', async () => {
    expect(await reply(true, 5_000)).toEqual({ kind: 'invalid_response', delivered: null })
  }, 5_000)
})

describe('a websocket body that cannot be serialized', () => {
  const SEND_MS = 3000

  async function sendOverWs(body: unknown) {
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch(req, s) { return s.upgrade(req) ? undefined : new Response('', { status: 400 }) },
      websocket: { message(ws, raw) {
        const m = JSON.parse(String(raw))
        ws.send(JSON.stringify({ id: m.id, type: 'response', body: { echoed: m.body } }))
      } },
    })
    const c = createConduit()
    await c.init()
    await c.register({ id: 'outpost:x', kind: 'outpost', protocol: 'websocket', address: `ws://127.0.0.1:${server.port}`, auth: { type: 'none' } } as any)
    try {
      return await Promise.race([
        c.send({ target: 'outpost:x', method: 'POST', body, timeout_ms: 1000 }).then(
          r => r.error ? `result:${r.error.kind}` : `ok:${JSON.stringify(r.data)}`,
          e => `threw:${e.name}: ${String(e.message).split('\n')[0]}`),
        Bun.sleep(SEND_MS).then(() => 'hung'),
      ])
    } finally {
      await c.destroy()
      server.stop(true)
    }
  }

  it('control: a serializable body round-trips', async () => {
    expect(await sendOverWs({ a: 1 })).toBe('ok:{"echoed":{"a":1}}')
  }, 5000)

  // README, Results: "a body that will not serialize (a cyclic object, a BigInt)
  // returns invalid_request rather than throwing out of send()".
  it('a cyclic body returns invalid_request', async () => {
    const body: Record<string, unknown> = {}
    body.self = body
    expect(await sendOverWs(body)).toBe('result:invalid_request')
  }, 5000)

  it('a BigInt body returns invalid_request', async () => {
    expect(await sendOverWs({ n: 1n })).toBe('result:invalid_request')
  }, 5000)
})

// ─── A far end several tests below share ────────────────────

type Frame = { id: string; type: string; path?: string; body?: unknown }

// Answers every request, after `slowMs` on /slow. `live` is what is still open.
function peer(slowMs = 300) {
  const live = new Set<import('bun').ServerWebSocket<unknown>>()
  const seen: { ws: unknown; path?: string }[] = []
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    fetch: (req, s) => s.upgrade(req) ? undefined : new Response('no', { status: 400 }),
    websocket: {
      open(ws) { live.add(ws) },
      close(ws) { live.delete(ws) },
      message(ws, raw) {
        const m = JSON.parse(String(raw)) as Frame
        if (m.type !== 'request') return
        seen.push({ ws, path: m.path })
        setTimeout(() => ws.send(JSON.stringify({ id: m.id, type: 'response', body: 'ok' })), m.path === '/slow' ? slowMs : 0)
      },
    },
  })
  return { live, seen, url: `ws://127.0.0.1:${server.port}/`, stop: () => server.stop(true) }
}

async function until(ok: () => boolean, ms = 4_000) {
  const end = Date.now() + ms
  while (!ok() && Date.now() < end) await Bun.sleep(10)
  return ok()
}

describe('a superseded socket closing late', () => {
  test('leaves a POST and the slot of the current socket alone', async () => {
    const far = peer()
    const t = new WebSocketTransport(
      { id: 'w', kind: 'outpost', protocol: 'websocket', address: far.url, auth: { type: 'none' }, registered_at: 0, last_seen_at: null },
      createNullResolver(),
    )
    try {
      expect((await t.send({ target: 'w', method: 'GET', path: '/a' })).error).toBeNull()
      const [old] = far.live
      // What a socket that is closing but has not said so looks like: the next
      // send finds none it can use and dials.
      ;(t as unknown as { ws: null }).ws = null
      const slow = t.send({ target: 'w', method: 'POST', path: '/slow' })
      await until(() => far.seen.some(s => s.path === '/slow'))
      expect(far.seen.find(s => s.path === '/slow')!.ws).not.toBe(old)

      old.close()
      const r = await slow
      expect({ data: r.data, error: r.error }).toEqual({ data: 'ok', error: null })
      await Bun.sleep(1_200)                      // past the first reconnect backoff
      expect(far.live.size).toBe(1)
    } finally { t.destroy(); far.stop() }
  }, 8_000)
})

describe('a framing whose ack() throws', () => {
  test('costs the ack of that message and nothing after it', async () => {
    const acks: string[] = []
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      fetch: (req, s) => s.upgrade(req) ? undefined : new Response('no', { status: 400 }),
      websocket: {
        open(ws) { for (const id of ['1', '2', '3']) ws.send(id) },
        message(_ws, m) { acks.push(String(m)) },
      },
    })
    const c = createConduit({ credentials: createNullResolver() })
    const applied: string[] = []
    try {
      await c.register({ id: 'b', kind: 'broker', protocol: 'websocket', address: `ws://127.0.0.1:${server.port}`, auth: { type: 'none' } })
      await c.receive({
        provider: 'acme', target: 'b',
        dialect: {
          framing: {
            decode: (f) => ({ id: f, type: 'message', body: {} }),
            ack: (m) => { if (m.id === '1') throw new Error('ack boom'); return `ack:${m.id}` },
          },
          parse: (m) => ({ id: m.id, type: 't', payload: m.body }),
          dedupeKey: (m) => m.id,
        },
        apply: (event) => { applied.push(event.id); return 'applied' },
      })
      await until(() => acks.length === 2, 1_000)
      expect({ applied, acks }).toEqual({ applied: ['1', '2', '3'], acks: ['ack:2', 'ack:3'] })
    } finally { await c.destroy(); server.stop(true) }
  }, 5_000)
})

describe('a credential that stops resolving during a reconnect', () => {
  // An unhandled rejection fails the test by itself.
  test('is not thrown at the process, and the ladder climbs on', async () => {
    const far = peer()
    let secret: string | null = 'tok'
    let asked = 0
    const c = createConduit({
      credentials: { get: async () => { asked++; return secret } },
      targets: [{ id: 'w', kind: 'outpost', protocol: 'websocket', address: far.url, auth: { type: 'bearer', ref: 'K' } }],
    })
    await c.init()
    try {
      expect((await c.send({ target: 'w', method: 'GET', path: '/a' })).error).toBeNull()
      secret = null
      for (const ws of far.live) ws.close()
      expect(await until(() => asked === 2)).toBe(true)      // the redial at 1s, refused
      expect((await c.send({ target: 'w', method: 'GET', path: '/a' })).error?.kind).toBe('auth_failed')
      secret = 'tok'
      expect(await until(() => far.live.size === 1)).toBe(true)   // the next rung, 2s on
    } finally { await c.destroy(); far.stop() }
  }, 10_000)

  test('a resolver that hangs answers auth_failed and leaves the breaker closed', async () => {
    const far = peer()
    let hang = true
    const c = createConduit({
      credentials: { get: () => hang ? new Promise<never>(() => {}) : Promise.resolve('tok') },
      targets: [{ id: 'w', kind: 'outpost', protocol: 'websocket', address: far.url, auth: { type: 'bearer', ref: 'K' },
        resilience: { timeout_ms: 80, deadline_ms: 200, failure_threshold: 1 } }],
    })
    await c.init()
    try {
      const { error } = await c.send({ target: 'w', method: 'POST', path: '/a' })
      expect(error).toMatchObject({ kind: 'auth_failed', retryable: true })
      expect(error!.indeterminate).toBeUndefined()
      hang = false
      await Bun.sleep(50)   // the shared connect ends on its own clock, just after
      expect((await c.send({ target: 'w', method: 'GET', path: '/a' })).error).toBeNull()
    } finally { await c.destroy(); far.stop() }
  }, 5_000)
})

// A memory store whose next read is held open, so what runs meanwhile is exact.
function heldStore() {
  const store = createMemoryStore()
  const get = store.get.bind(store)
  let gate: Promise<void> | null = null
  store.get = async (id) => { const row = await get(id); const g = gate; gate = null; await g; return row }
  return { store, hold() { let open!: () => void; gate = new Promise(r => { open = r }); return open } }
}

describe('a store read that spans a register() or deregister()', () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => Response.json(new URL(req.url).pathname) })
  afterAll(() => { server.stop(true) })
  const at = (path: string) => ({ id: 't', kind: 'provider' as const, protocol: 'http' as const, address: `http://127.0.0.1:${server.port}${path}`, auth: { type: 'none' as const } })

  test('never pools the replaced descriptor', async () => {
    const { store, hold } = heldStore()
    const c = createConduit({ store })
    await c.register(at('/old'))
    const release = hold()
    const racing = c.send({ target: 't', method: 'GET', path: '/x' })
    await c.register(at('/new'))
    release()
    expect((await racing).data).toBe('/new/x')
    expect((await c.send({ target: 't', method: 'GET', path: '/x' })).data).toBe('/new/x')
    await c.destroy()
  }, 5_000)

  test('never pools the removed one', async () => {
    const { store, hold } = heldStore()
    const c = createConduit({ store })
    await c.register(at('/old'))
    const release = hold()
    const racing = c.send({ target: 't', method: 'GET', path: '/x' })
    await c.deregister('t')
    release()
    expect((await racing).error?.kind).toBe('target_not_found')
    expect((await c.send({ target: 't', method: 'GET', path: '/x' })).error?.kind).toBe('target_not_found')
    await c.destroy()
  }, 5_000)
})

describe('a carried subscription', () => {
  const broker = (address: string, extra = {}) => ({ id: 'b', kind: 'broker' as const, protocol: 'websocket' as const, address, auth: { type: 'none' as const }, ...extra })

  test('two register() calls at once leave one connection, still subscribed', async () => {
    const far = peer()
    const c = createConduit({})
    const got: string[] = []
    try {
      await c.register(broker(far.url))
      await c.subscribe('b', (m) => { got.push(m.id) })
      await Promise.all([c.register(broker(far.url)), c.register(broker(far.url))])
      expect(await until(() => far.live.size === 1 && c.stats().subscriptions.b?.connected === true)).toBe(true)
      for (const ws of far.live) ws.send(JSON.stringify({ id: 'm1', type: 'message', body: 1 }))
      await until(() => got.length > 0, 1_000)
      expect(got).toEqual(['m1'])
    } finally { await c.destroy(); far.stop() }
  }, 8_000)

  test('a new credential that is refused reaches register(), and the target can be subscribed again', async () => {
    const far = peer()
    let secret: string | null = null
    const c = createConduit({ credentials: { get: async () => secret } })
    try {
      await c.register(broker(far.url))
      await c.subscribe('b', () => {})
      await expect(c.register(broker(far.url, { auth: { type: 'bearer', ref: 'K' } }))).rejects.toThrow('could not be resolved')
      expect(c.stats().subscriptions).toEqual({})
      secret = 'tok'
      await c.subscribe('b', () => {})
      expect(c.stats().subscriptions.b!.connected).toBe(true)
    } finally { await c.destroy(); far.stop() }
  }, 5_000)
})

describe('a websocket credential slower than one attempt', () => {
  test('is waited for within the deadline, and the reply then has its own timeout', async () => {
    const far = peer()
    const c = createConduit({
      credentials: { get: async () => { await Bun.sleep(200); return 'tok' } },
      targets: [{ id: 'w', kind: 'outpost', protocol: 'websocket', address: far.url, auth: { type: 'bearer', ref: 'K' }, resilience: { timeout_ms: 100 } }],
    })
    await c.init()
    try {
      expect(await c.send({ target: 'w', method: 'POST', path: '/a' })).toMatchObject({ data: 'ok', error: null })
      expect(far.seen.length).toBe(1)
    } finally { await c.destroy(); far.stop() }
  }, 5_000)
})
