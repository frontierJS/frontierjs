// What an http send says about itself: which kind a failure is, whether it may
// have been applied, and what a caller or observer is handed of a credential.
import { expect, it, test, describe, afterAll, beforeAll } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createConduit, createMemoryStore, createStaticResolver, withCache, MintError } from './src/index.ts'
import { HttpTransport } from './src/transports/http.ts'
import { pinTo } from '@frontierjs/junction/public-url'

describe('stream() and a declared markup refusal', () => {
  // A login-page system: a dead session answers its login page as a 200.
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: req => req.headers.get('authorization') === 'Bearer live'
      ? new Response('data: hello\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : new Response('<html>please log in</html>', { headers: { 'content-type': 'text/html' } }),
  })
  afterAll(() => server.stop(true))

  async function setup(values: string[], refusal?: string[]) {
    const spent: string[] = []
    const inner = withCache({ get: async () => values.length > 1 ? values.shift()! : values[0]! }, { ttl_ms: Infinity })
    const credentials = { ...inner, get: (r: string) => inner.get(r),
      invalidate: (r: string, v: string) => { spent.push(v); inner.invalidate!(r, v) } }
    const conduit = createConduit({ credentials } as any)
    await conduit.register({
      id: 'p', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`,
      auth: { type: 'bearer', ref: 'K', ...(refusal ? { refusal } : {}) },
    } as any)
    return { conduit, spent }
  }
  async function read(conduit: any) {
    const chunks: any[] = []
    try { for await (const c of conduit.stream({ target: 'p', method: 'GET', path: '/x' })) chunks.push(c.data instanceof Uint8Array ? new TextDecoder().decode(c.data) : c.data.data) }
    catch (e: any) { return { chunks, kind: e.conduit?.kind ?? String(e) } }
    return { chunks, kind: null }
  }

  test('control: send() forgets the dead session', async () => {
    const { conduit, spent } = await setup(['dead'], ['markup'])
    const r = await conduit.send({ target: 'p', method: 'GET', path: '/x' })
    expect({ kind: r.error?.kind, spent }).toEqual({ kind: 'auth_failed', spent: ['dead'] })
  }, 5000)

  test('control: undeclared, an HTML stream is still delivered as bytes', async () => {
    const { conduit, spent } = await setup(['dead'])
    expect({ ...(await read(conduit)), spent }).toEqual({ chunks: ['<html>please log in</html>'], kind: null, spent: [] })
  }, 5000)

  test('stream() forgets a session refused as markup and replays on a fresh one', async () => {
    const { conduit, spent } = await setup(['dead', 'live'], ['markup'])
    expect({ ...(await read(conduit)), spent }).toEqual({ chunks: ['hello'], kind: null, spent: ['dead'] })
  }, 5000)

  test('stream() throws auth_failed when the fresh session is refused too', async () => {
    const { conduit } = await setup(['dead'], ['markup'])
    expect(await read(conduit)).toEqual({ chunks: [], kind: 'auth_failed' })
  }, 5000)
})

describe('a per-send address in a connection failure', () => {
  test("a request-addressed URL's path and query never reach observers through error.raw", async () => {
    const seen: any[] = []
    const conduit = createConduit({
      targets: [{
        id: 'hook', kind: 'provider', protocol: 'http', address: '', address_from: 'request', auth: { type: 'none' },
        destinations: { allowHttp: true, allowPrivate: true }, resilience: { retry_limit: 1 },
      }],
      observers: {
      onRetry: (request: any, error: any) => { seen.push({ on: 'retry', request, error }) },
      onError: (request: any, error: any) => { seen.push({ on: 'error', request, error }) },
      },
    } as any)
    await conduit.init()
    const r = await conduit.send({
      target: 'hook', method: 'PUT', body: { a: 1 },
      address: 'http://127.0.0.1:1/services/T0/B0/HOOKSECRET?sig=QSECRET',
    })
    // Setup: it is the connection failure, and observers did hear about it.
    expect(r.error?.kind).toBe('connection_failed')
    expect(seen.some(s => s.on === 'error')).toBe(true)
    expect(seen.every(s => s.request.address === 'http://127.0.0.1:1')).toBe(true)
    // Promise: observers see the origin only.
    expect(JSON.stringify(seen)).not.toMatch(/HOOKSECRET|QSECRET/)
  }, 10_000)
})

describe('an empty idempotency key', () => {
  async function run(key: string | undefined, auto = false) {
    const keys: (string | null)[] = []
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
      keys.push(req.headers.get('idempotency-key'))
      return new Response('{}', { status: 500 })
    } })
    try {
      const c = createConduit({})
      await c.register({
        id: 't', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`,
        auth: { type: 'none' }, resilience: { retry_limit: 1 }, ...(auto ? { idempotency: { auto: true } } : {}),
      } as any)
      const res = await c.send({ target: 't', method: 'POST', path: '/500', body: {}, idempotency_key: key })
      return { keys, error: res.error }
    } finally { server.stop(true) }
  }

  test('control: a real key is retried and sent on both attempts', async () => {
    expect((await run('k1')).keys).toEqual(['k1', 'k1'])
  }, 8000)

  test('control: no key, the POST is sent once and declined', async () => {
    const { keys, error } = await run(undefined)
    expect(keys).toEqual([null])
    expect(error).toMatchObject({ retryable: false, indeterminate: true })
  }, 8000)

  test("an empty key never leads to a second POST without an Idempotency-Key", async () => {
    const { keys, error } = await run('')
    // Replaying is only licensed when the key goes on the wire.
    expect(keys.length > 1 && keys.some(k => k === null)).toBe(false)
  }, 8000)

  test("nor does it on an idempotency.auto target", async () => {
    const { keys } = await run('', true)
    expect(keys.length > 1 && keys.some(k => k === null)).toBe(false)
  }, 8000)
})

describe('a large form body', () => {
  it('a form body of 600 ids plus a later field is sent whole, or refused with an error', async () => {
    let received: string | null = null
    const server = Bun.serve({
      port: 0, hostname: '127.0.0.1',
      async fetch(req) { received = await req.text(); return Response.json({ ok: true }) },
    })
    try {
      const conduit = createConduit({ credentials: createStaticResolver({}) })
      await conduit.register({
        id: 'provider:form', kind: 'provider', protocol: 'http', encoding: 'form',
        address: `http://127.0.0.1:${server.port}`, auth: { type: 'none' },
        registered_at: 1, last_seen_at: null,
      })
      const body = { ids: Array.from({ length: 600 }, (_, i) => i), after: 'x' }
      const r = await conduit.send({ target: 'provider:form', method: 'POST', path: '/x', body })

      if (r.error) {               // a loud refusal is fine, if nothing went out
        expect(r.error.kind).toBe('invalid_request')
        expect(received).toBeNull()
        return
      }
      const got = new URLSearchParams(received!)
      expect({ pairs: [...got].length, last: got.get('ids[599]'), after: got.get('after') })
        .toEqual({ pairs: 601, last: '599', after: 'x' })
    } finally { server.stop(true) }
  }, 10_000)
})

describe('a URL-carried credential echoed by the target', () => {
  const KEY = 'fake-key-abc', SIG = 'fake-sig-xyz'

  // The target answers with the URL it was asked for, in the place each case names.
  const answers: Record<string, (url: string) => Response> = {
    'Link header on a 200': (u) => Response.json({ ok: 1 }, { headers: { link: `<${u}&page=2>; rel="next"` } }),
    'JSON body of a 200':   (u) => Response.json({ links: { self: [u] } }),
    'text body of a 200':   (u) => new Response(`you asked for ${u}`, { headers: { 'content-type': 'text/plain' } }),
    'body of a 404':        (u) => Response.json({ error: `no route ${u}` }, { status: 404 }),
  }
  const auths = {
    'api_key query':    { type: 'api_key', ref: 'K', query: 'key' },
    'SignOutput.query': { type: 'signed', ref: 'K', signer: 'url' },
  }

  for (const [authName, auth] of Object.entries(auths))
    for (const [where, answer] of Object.entries(answers))
      it(`${authName}: scrubbed from the ${where}`, async () => {
        let asked = ''
        const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => { asked = req.url; return answer(req.url) } })
        try {
          const seen: unknown[] = []
          const c = createConduit({
            credentials: { get: async () => KEY },
            signers: { url: ({ secret }: { secret: string }) => ({ query: { key: secret, signature: SIG } }) },
            targets: [{ id: 'provider:x', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`, auth }],
            observers: { onResponse: (_q: unknown, r: unknown) => { seen.push(r) }, onError: (_q: unknown, e: unknown) => { seen.push(e) } },
          } as never)
          await c.init()
          const r = await c.send({ target: 'provider:x', method: 'GET', path: '/a' })

          // Setup: the credential did travel, the answer did arrive, an observer did run.
          expect(new URL(asked).searchParams.get('key')).toBe(KEY)
          expect(r.meta.status).toBe(where.includes('404') ? 404 : 200)
          expect(seen.length).toBe(1)

          for (const handed of [r, seen]) {
            expect(JSON.stringify(handed)).not.toContain(KEY)
            expect(JSON.stringify(handed)).not.toContain(SIG)
          }
          expect(JSON.stringify(r)).toContain('key=[redacted]')
        } finally { server.stop(true) }
      }, 5000)
})

describe('a resolver or signer that never settles', () => {
  let hits = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { hits++; return Response.json({ ok: true }) } })
  afterAll(() => server.stop(true))

  const never = () => new Promise<never>(() => {})
  const LIMIT = 1500 // five times the deadline
  const settle = (p: Promise<any>) =>
    Promise.race([p.then(r => r.error?.kind ?? 'ok'), Bun.sleep(LIMIT).then(() => 'STILL PENDING after ' + LIMIT + 'ms')])

  async function make(over: object = {}, auth: object = { type: 'bearer', ref: 'K' }) {
    const c = createConduit({
      credentials: { get: never },
      targets: [{
        id: 't', kind: 'integration', protocol: 'http', address: `http://127.0.0.1:${server.port}`, auth,
        resilience: { timeout_ms: 100, deadline_ms: 300, max_concurrent: 1 },
      }],
      ...over,
    } as any)
    await c.init()
    return c
  }

  test('control: a resolver that answers sends normally', async () => {
    const c = await make({ credentials: { get: async () => 'k' } })
    expect(await settle(c.send({ target: 't', method: 'GET', path: '/' }))).toBe('ok')
    expect(hits).toBe(1)
  }, 5000)

  test('deadline_ms bounds a send whose resolver hangs, and its slot is freed', async () => {
    const c = await make()
    const first = await settle(c.send({ target: 't', method: 'GET', path: '/' }))
    const second = await settle(c.send({ target: 't', method: 'GET', path: '/' }))
    expect({ first, second }).toEqual({ first: 'auth_failed', second: 'auth_failed' })
  }, 5000)

  test("the caller's signal ends a send whose resolver hangs", async () => {
    const c = await make()
    expect(await settle(c.send({ target: 't', method: 'POST', path: '/', signal: AbortSignal.timeout(50) }))).toBe('aborted')
  }, 5000)

  test('deadline_ms bounds a send whose signer hangs', async () => {
    const c = await make({ credentials: { get: async () => 'k' }, signers: { slow: never } },
      { type: 'signed', signer: 'slow', ref: 'K' })
    expect(await settle(c.send({ target: 't', method: 'GET', path: '/' }))).toBe('auth_failed')
  }, 5000)
})

describe('an error body past max_response_bytes', () => {
  async function run(status: number, size: number, o: { sends?: number; credentials?: any; resilience?: any; type?: string } = {}) {
    let hits = 0
    const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => {
      hits++
      return new Response('x'.repeat(size), { status, headers: { 'content-type': o.type ?? 'text/plain', 'x-request-id': 'r1' } })
    } })
    const c = createConduit({ credentials: o.credentials ?? createStaticResolver({ T: 'tok' }) })
    try {
      await c.register({ id: 't', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${s.port}`,
        auth: { type: 'bearer', ref: 'T' },
        resilience: { max_response_bytes: 1000, retry_limit: 0, ...o.resilience } } as any)
      let r: any
      for (let i = 0; i < (o.sends ?? 1); i++) r = await c.send({ target: 't', method: 'GET' })
      return { kind: r.error?.kind, retryable: r.error?.retryable, status: r.meta.status, id: r.meta.headers?.['x-request-id'], hits, raw: r.error?.raw }
    } finally { await c.destroy(); s.stop(true) }
  }

  // size 5 is the control (body under the cap); 5000 is past it.
  for (const size of [5, 5000]) {
    for (const [status, kind, retryable] of [
      [401, 'auth_failed', false], [404, 'client_error', false], [429, 'rate_limited', true], [500, 'server_error', true],
    ] as const)
      it(`${status} with a ${size}-byte text body is ${kind}`, async () => {
        const { raw, ...r } = await run(status, size)
        expect(r).toEqual({ kind, retryable, status, id: 'r1', hits: 1 })
        expect(String(raw).length).toBeLessThanOrEqual(1000)
      }, 5000)

    it(`500 with a ${size}-byte body is retried`, async () => {
      expect((await run(500, size, { resilience: { retry_limit: 1 } })).hits).toBe(2)
    }, 8000)

    it(`401 with a ${size}-byte body remints the credential and replays once`, async () => {
      let mints = 0
      const credentials = withCache({ get: async () => 'tok' + ++mints }, { ttl_ms: 60_000 })
      expect((await run(401, size, { credentials })).hits).toBe(2)
      expect(mints).toBe(2)
    }, 5000)

    it(`500 with a ${size}-byte body counts toward the breaker`, async () => {
      const r = await run(500, size, { sends: 3, resilience: { failure_threshold: 2 } })
      expect({ kind: r.kind, hits: r.hits }).toEqual({ kind: 'circuit_open', hits: 2 })
    }, 5000)
  }
})

describe('a POST that ended before it was sent', () => {
  let hits = 0
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      hits++
      if (new URL(req.url).pathname === '/slow') await Bun.sleep(400)
      return Response.json({ ok: true })
    },
  })
  afterAll(() => server.stop(true))

  async function post(resolverMs: number, extra: object) {
    hits = 0
    const conduit = createConduit({
      credentials: { get: async () => { await Bun.sleep(resolverMs); return 'token' } },
    })
    await conduit.register({
      id: 'provider:v', kind: 'provider', protocol: 'http',
      address: `http://127.0.0.1:${server.port}`,
      auth: { type: 'bearer', ref: 'K' }, registered_at: 1, last_seen_at: null,
    })
    const res = await conduit.send({ target: 'provider:v', method: 'POST', path: '/fast', body: { a: 1 }, ...extra })
    await Bun.sleep(100) // a request that did leave would have arrived by now
    return res.error
  }

  it('timeout while the credential resolves: nothing was sent, so not indeterminate', async () => {
    const error = await post(300, { timeout_ms: 100 })
    expect(hits).toBe(0)
    expect(error).toMatchObject({ kind: 'auth_failed', retryable: true })
    expect(error!.indeterminate).not.toBe(true)
  }, 5000)

  it('caller abort while the credential resolves: nothing was sent, so not indeterminate', async () => {
    const error = await post(300, { signal: AbortSignal.timeout(50) })
    expect(hits).toBe(0)
    expect(error).toMatchObject({ kind: 'aborted', retryable: true })
    expect(error!.indeterminate).not.toBe(true)
  }, 5000)

  it('control: a timeout after the request left IS indeterminate', async () => {
    const error = await post(0, { path: '/slow', timeout_ms: 100 })
    expect(hits).toBe(1)
    expect(error).toMatchObject({ kind: 'timeout', retryable: false, indeterminate: true })
  }, 5000)

  it('control: a caller abort after the request left IS indeterminate', async () => {
    const error = await post(0, { path: '/slow', signal: AbortSignal.timeout(100) })
    expect(hits).toBe(1)
    expect(error).toMatchObject({ kind: 'aborted', retryable: false, indeterminate: true })
  }, 5000)
})

describe('a refused certificate', () => {
  const dir = mkdtempSync(join(import.meta.dir, 'certs-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const make = (name: string) => {
    const p = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
      '-days', '1', '-subj', '/CN=' + name, '-keyout', join(dir, name + '.key'), '-out', join(dir, name + '.crt')], { timeout: 10_000 })
    if (p.exitCode !== 0) throw new Error(p.stderr.toString())
    return { cert: readFileSync(join(dir, name + '.crt'), 'utf8'), key: readFileSync(join(dir, name + '.key'), 'utf8') }
  }
  const mine = make('mine'), other = make('other')

  // An unkeyed POST to an https address; answers the result and how many requests the server saw.
  async function post(tls: typeof mine | undefined, extra: object = {}) {
    let hits = 0
    const s = Bun.serve({ port: 0, hostname: '127.0.0.1', ...(tls ? { tls } : {}), fetch: () => { hits++; return Response.json({ ok: true }) } })
    try {
      const c = createConduit({ retry_limit: 0, timeout_ms: 3000 })
      await c.init()
      await c.register({ id: 't', kind: 'provider', protocol: 'http', address: `https://127.0.0.1:${s.port}`,
        auth: { type: 'none' }, registered_at: 0, last_seen_at: null, ...extra } as any)
      const r = await c.send({ target: 't', method: 'POST', path: '/charge', body: { a: 1 } })
      return { r, hits }
    } finally { s.stop(true) }
  }

  describe('an unkeyed POST whose TLS handshake failed was never dispatched', () => {
    it('control: the pinned certificate is reached', async () => {
      const { r, hits } = await post(mine, { pinned_cert: mine.cert })
      expect(r.error).toBeNull()
      expect(hits).toBe(1)
    }, 8000)

    for (const [name, tls, extra] of [
      ['self-signed certificate', mine, {}],
      ['a certificate other than the pinned one', other, { pinned_cert: mine.cert }],
    ] as const) it(name, async () => {
      const { r, hits } = await post(tls, extra)
      expect(hits).toBe(0)
      expect(r.error?.kind).toBe('connection_failed')
      expect(r.error?.indeterminate).toBeUndefined()
      expect(r.error?.retryable).toBe(true)
    }, 8000)
  })
})

describe('a missing unix socket', () => {
  async function post(target: object) {
    const conduit = await createConduit({ store: createMemoryStore(), targets: [{ id: 't', kind: 'process', auth: { type: 'none' }, ...target }] } as any)
    await conduit.init()
    try { return await conduit.send({ target: 't', method: 'POST', path: '/jobs', body: { a: 1 } } as any) }
    finally { await (conduit as any).destroy?.() }
  }

  test('control: an unkeyed POST to a refused TCP port is retryable, not indeterminate', async () => {
    const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') })
    const port = s.port; await s.stop(true)
    const { error } = await post({ protocol: 'http', address: 'http://127.0.0.1:' + port })
    expect(error).toMatchObject({ kind: 'connection_failed', retryable: true })
    expect(error!.indeterminate).toBeUndefined()
  }, 10_000)

  test('an unkeyed POST to a unix socket path that does not exist never left the process', async () => {
    const address = import.meta.dir + '/none.sock'
    expect(existsSync(address)).toBe(false)
    const { error } = await post({ protocol: 'unix', address })
    expect(error!.kind).toBe('connection_failed')
    expect(error!.indeterminate).toBeUndefined()
    expect(error!.retryable).toBe(true)
  }, 10_000)
})

describe('a request that can never be sent', () => {
  let server: any, hits = 0
  beforeAll(() => { server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { hits++; return Response.json({ ok: true }) } }) })
  afterAll(() => server.stop(true))

  const make = async (retry_limit = 0) => {
    const c = createConduit({
    retry_limit,
    resilience: { failure_threshold: 2 },
    targets: [
      { id: 'api', kind: 'rest', protocol: 'http', address: `http://127.0.0.1:${server.port}`, auth: { type: 'none' } },
      { id: 'hook', kind: 'webhook', protocol: 'http', address: '', address_from: 'request', auth: { type: 'none' } },
    ],
  } as any)
    await c.init()
    return c
  }

  const cyclic: any = {}; cyclic.self = cyclic
  const bad: Record<string, any> = {
    'invalid header value':  { target: 'api', method: 'GET', headers: { x: 'a\nb' } },
    'cyclic GET body field': { target: 'api', method: 'GET', body: { a: cyclic } },
    'garbage per-send address': { target: 'hook', method: 'POST', address: 'garbage', body: { a: 1 } },
  }

  // control: the pinned sibling case, and proof the target is healthy
  test('control: cyclic POST body is invalid_request and leaves the breaker closed', async () => {
    const c = await make()
    for (let i = 0; i < 2; i++)
      expect((await c.send({ target: 'api', method: 'POST', body: cyclic })).error?.kind).toBe('invalid_request')
    expect((await c.send({ target: 'api', method: 'GET' })).error).toBeNull()
  }, 5000)

  for (const [name, req] of Object.entries(bad)) {
    test(`${name}: answered invalid_request, not retryable, never replayed`, async () => {
      const before = hits
      const r = await (await make(1)).send(req)
      expect(hits).toBe(before) // nothing left the process
      expect({ kind: r.error?.kind, retryable: r.error?.retryable, indeterminate: r.error?.indeterminate, replays: r.meta.replays })
        .toEqual({ kind: 'invalid_request', retryable: false, indeterminate: undefined, replays: 0 })
    }, 8000)
  }

  for (const name of ['invalid header value', 'cyclic GET body field']) {
    test(`${name}: two of them do not open the breaker of a healthy target`, async () => {
      const c = await make()
      await c.send(bad[name]); await c.send(bad[name])
      const r = await c.send({ target: 'api', method: 'GET' })
      expect(r.error?.kind ?? null).toBeNull()
    }, 5000)
  }
})

describe('a descriptor handed out by the memory store', () => {
  const target = () => ({
    id: 'a', kind: 'provider' as const, protocol: 'http' as const, address: 'http://127.0.0.1:1',
    auth: { type: 'none' as const }, headers: { v: '1' },
  })

  for (const read of ['resolve', 'list'] as const) {
    test(read + '() hands out a copy: mutating nested headers leaves the registry alone', async () => {
      const conduit = createConduit({ targets: [target()] })
      await conduit.init()
      const d = read === 'resolve' ? await conduit.resolve('a') : (await conduit.list())[0]
      d!.address = 'http://changed'   // control: the top level is copied
      d!.headers!.v = 'HACKED'
      const again = await conduit.resolve('a')
      expect(again!.address).toBe('http://127.0.0.1:1')
      expect(again!.headers).toEqual({ v: '1' })
    }, 5000)
  }
})

describe('Retry-After on every status', () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => new Response('{}', {
      status: Number(new URL(req.url).pathname.slice(1)),
      headers: { 'retry-after': '7', 'content-type': 'application/json' },
    }),
  })
  afterAll(() => server.stop(true))

  // types.ts: retry_after_ms is "Set on `rate_limited` and on any other response
  // that carried the header". 429 and 500 are controls (retry_limit 0: no waiting).
  for (const status of [429, 500, 409, 403, 401, 501, 302]) {
    test(`${status} with Retry-After: 7 carries retry_after_ms`, async () => {
      const conduit = createConduit({ timeout_ms: 2000, retry_limit: 0 })
      await conduit.init()
      await conduit.register({
        id: 'x', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`,
        auth: { type: 'none' }, registered_at: Date.now(), last_seen_at: null,
      })
      const res = await conduit.send({ target: 'x', method: 'GET', path: `/${status}` })
      expect(res.meta?.status).toBe(status)
      expect(res.meta?.headers?.['retry-after']).toBe('7')
      expect(res.error?.retry_after_ms).toBe(7000)
    }, 5000)
  }
})

describe('a retry that is never sent', () => {
  // A server that always answers 429 with Retry-After: <seconds>.
  async function run(seconds: string, signal?: AbortSignal) {
    let hits = 0
    const retries: number[] = []
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch() {
      hits++
      return new Response('slow down', { status: 429, headers: { 'Retry-After': seconds } })
    } })
    try {
      const conduit = createConduit({
        credentials: { get: async () => null },
        targets: [{ id: 't', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`, auth: { type: 'none' } }],
        observers: { onRetry: (_r: unknown, _e: unknown, attempt: number) => { retries.push(attempt) } },
      })
      await conduit.init()
      const res = await conduit.send({ target: 't', method: 'GET', path: '/', signal })
      return { hits, retries, replays: res.meta.replays, kind: res.error?.kind }
    } finally { server.stop(true) }
  }

  it('Retry-After past the default deadline: nothing is sent again, so no replay and no onRetry', async () => {
    expect(await run('60')).toEqual({ hits: 1, retries: [], replays: 0, kind: 'rate_limited' })
  }, 5000)

  // onRetry is documented to fire before the sleep, so only replays is asserted.
  it('aborted during the backoff sleep: nothing is sent again, so replays is 0', async () => {
    const { hits, replays, kind } = await run('5', AbortSignal.timeout(300))
    expect({ hits, replays, kind }).toEqual({ hits: 1, replays: 0, kind: 'aborted' })
  }, 5000)

  it('control: a retry that is sent is counted', async () => {
    const r = await run('0')
    expect(r.hits).toBeGreaterThan(1)
    expect(r.replays).toBe(r.hits - 1)
    expect(r.retries.length).toBe(r.hits - 1)
  }, 5000)
})

describe('unparseable JSON', () => {
  async function ask(contentType: string) {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () =>
      new Response('nope', { status: 201, headers: { 'content-type': contentType, 'x-request-id': 'req-1' } }) })
    try {
      const c = createConduit({ targets: [{
        id: 'provider:x', kind: 'provider', protocol: 'http',
        address: `http://127.0.0.1:${server.port}`, auth: { type: 'none' },
      }] })
      await c.init()
      return await c.send({ target: 'provider:x', method: 'POST', path: '/a', body: {} })
    } finally { server.stop(true) }
  }

  // Control: the sibling failure keeps both, so the setup is sound.
  test('markup invalid_response keeps status and headers', async () => {
    const r = await ask('text/html')
    expect(r.error?.kind).toBe('invalid_response')
    expect(r.meta.status).toBe(201)
    expect(r.meta.headers?.['x-request-id']).toBe('req-1')
  }, 5000)

  // README: meta.headers "is present on failures too ... absent only when nothing was sent".
  test('unparseable JSON invalid_response keeps status and headers', async () => {
    const r = await ask('application/json')
    expect(r.error?.message).toBe('Response was not valid JSON')
    expect({ status: r.meta.status, id: r.meta.headers?.['x-request-id'] }).toEqual({ status: 201, id: 'req-1' })
  }, 5000)
})

describe('a credential in the URL of a pinned address', () => {
  // A made-up public name pinned to a loopback sink: through conduit a loopback
  // send needs allowPrivate, under which nothing is pinned.
  class PinnedTransport extends HttpTransport {
    protected async gradeAddress(url: string) { return pinTo(new URL(url), '127.0.0.1') }
  }

  for (const [name, auth, param, value] of [
    ['an api_key under query', { type: 'api_key', ref: 'r', query: 'key', per_caller: true }, 'key', 'row-key'],
    ["a signer's query", { type: 'signed', ref: 'r', signer: 's', per_caller: true }, 'signature', 'sig'],
  ] as const) test(`${name} is on the URL fetched`, async () => {
    const seen: { host: string | null; value: string | null }[] = []
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req) => {
      seen.push({ host: req.headers.get('host'), value: new URL(req.url).searchParams.get(param) })
      return Response.json({ ok: true })
    } })
    try {
      const t = new PinnedTransport(
        { id: 'shop', kind: 'provider', protocol: 'http', address: '', address_from: 'request', auth, registered_at: 0, last_seen_at: null },
        { get: async () => null, getFor: async () => 'row-key' },
      )
      t.signers = { s: () => ({ query: { signature: 'sig' } }) }
      const host = `shop.example:${server.port}`
      const r = await t.send({ target: 'shop', address: `http://${host}`, path: '/a', method: 'GET', who: { grant: 'g', tenant: null, principal: null } })
      expect(r.error).toBeNull()
      expect(seen).toEqual([{ host, value }])
    } finally { server.stop(true) }
  }, 5_000)
})

describe('a short value a signer puts beside its secret', () => {
  test("is not scrubbed out of the target's own data", async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ version: '2.12', id: 'a2' }) })
    const c = createConduit({
      credentials: { get: async () => 'fake-key-abc' },
      signers: { url: ({ secret }) => ({ query: { key: secret, v: '2' } }) },
    })
    try {
      await c.register({ id: 'p', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`, auth: { type: 'signed', ref: 'K', signer: 'url' } })
      expect((await c.send({ target: 'p', method: 'GET', path: '/a' })).data).toEqual({ version: '2.12', id: 'a2' })
    } finally { server.stop(true) }
  }, 5_000)
})

describe('a slow credential and the breaker', () => {
  test('a resolver that outlasts the timeout does not open the circuit of a healthy target', async () => {
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json('ok') })
    let slow = true
    const c = createConduit({ credentials: { get: async () => { if (slow) await Bun.sleep(150); return 'tok' } } })
    try {
      await c.register({ id: 'p', kind: 'provider', protocol: 'http', address: `http://127.0.0.1:${server.port}`, auth: { type: 'bearer', ref: 'K' },
        resilience: { timeout_ms: 50, failure_threshold: 1 } })
      expect((await c.send({ target: 'p', method: 'GET', path: '/' })).error?.kind).toBe('auth_failed')
      slow = false
      expect((await c.send({ target: 'p', method: 'GET', path: '/' })).error).toBeNull()
    } finally { server.stop(true) }
  }, 5_000)
})

describe('a mint whose own ladder outlasts one attempt', () => {
  test('is let finish, so the answer carries why it failed', async () => {
    const c = createConduit({
      credentials: { get: async () => {
        await Bun.sleep(150)
        throw new MintError({ kind: 'server_error', target: 'provider:token', protocol: 'http', message: 'Server error: 503', retryable: true })
      } },
    })
    await c.register({ id: 'p', kind: 'provider', protocol: 'http', address: 'http://127.0.0.1:1', auth: { type: 'bearer', ref: 'K' }, resilience: { timeout_ms: 50 } })
    const { error } = await c.send({ target: 'p', method: 'GET', path: '/' })
    expect(error).toMatchObject({ kind: 'auth_failed', retryable: true, raw: { target: 'provider:token', kind: 'server_error' } })
  }, 5_000)
})
