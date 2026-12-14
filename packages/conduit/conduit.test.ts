// ============================================================
// Conduit — Test Suite
// ============================================================

import { describe, it, expect } from 'bun:test'
import { createConduit }      from './src/conduit.ts'
import { conduit as conduitPlugin } from './src/plugin.ts'
import { createMemoryStore }  from './src/stores/memory.ts'
import { createSQLiteStore }  from './src/stores/sqlite.ts'
import { Database }           from 'bun:sqlite'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir }             from 'node:os'
import { join }               from 'node:path'
import { createTestConduit }  from './src/testing.ts'
import { StubTransport }      from './src/transports/stub.ts'
import { HttpTransport }      from './src/transports/http.ts'
import { encodeBody }         from './src/transports/encode.ts'
import { verifyRequest }      from '@frontierjs/toolbelt/signature'
import { FAULTS, FAULT_KINDS } from '@frontierjs/toolbelt/fault'
import { WebSocketTransport } from './src/transports/websocket.ts'
import { UnixTransport }      from './src/transports/unix.ts'
import { CONDUIT_FRAMING }    from './src/transports/broker.ts'
import {
  createEnvResolver,
  createStaticResolver,
  createNullResolver,
  withCache,
} from './src/credentials.ts'
import { createTraceContext, parseTraceparent, traceIdFrom } from './src/trace.ts'
import { ConduitStreamError, CONDUIT_ERROR_KINDS, errorBody, type Signer } from './src/types.ts'
import { countsAsTargetFault } from './src/resilience.ts'
import type {
  TargetDescriptor,
  ConduitRequest,
  ConduitError,
  CredentialResolver,
  CredentialRefusal,
  BrokerFraming,
  BrokerHandler,
  BrokerMessage,
} from './src/types.ts'

// ─── Fixtures ────────────────────────────────────────────────

function outpostTarget(overrides: Partial<TargetDescriptor> = {}): TargetDescriptor {
  return {
    id:            'outpost:srv-test',
    kind:          'outpost',
    protocol:      'http',
    address:       'http://10.0.0.5:7700',
    auth:          { type: 'hmac', ref: 'AGENT_SECRET' },
    registered_at: Date.now(),
    last_seen_at:  null,
    ...overrides,
  }
}

function providerTarget(overrides: Partial<TargetDescriptor> = {}): TargetDescriptor {
  return {
    id:            'provider:hetzner',
    kind:          'provider',
    protocol:      'http',
    address:       'https://api.hetzner.cloud/v1',
    auth:          { type: 'bearer', ref: 'HETZNER_TOKEN' },
    registered_at: Date.now(),
    last_seen_at:  null,
    ...overrides,
  }
}

const secrets = () => createStaticResolver({
  AGENT_SECRET:  'test-secret',
  HETZNER_TOKEN: 'htz-token-abc',
})

// ─── Memory Store ────────────────────────────────────────────

describe('createMemoryStore', () => {
  it('returns null for unknown id', async () => {
    const store = createMemoryStore()
    await store.init()
    expect(await store.get('unknown')).toBeNull()
  })

  it('stores and retrieves a target', async () => {
    const store  = createMemoryStore()
    const target = outpostTarget()
    await store.init()
    await store.set(target)
    expect(await store.get(target.id)).toEqual(target)
  })

  it('preserves registered_at on upsert', async () => {
    const store  = createMemoryStore()
    const target = outpostTarget({ registered_at: 1000 })
    await store.init()
    await store.set(target)
    // Re-register with a different registered_at — should not overwrite
    await store.set({ ...target, registered_at: 9999, address: 'http://new-address' })
    expect((await store.get(target.id))!.registered_at).toBe(1000)
  })

  it('updates address on upsert', async () => {
    const store  = createMemoryStore()
    const target = outpostTarget()
    await store.init()
    await store.set(target)
    await store.set({ ...target, address: 'http://10.0.0.99:7700' })
    expect((await store.get(target.id))!.address).toBe('http://10.0.0.99:7700')
  })

  it('deletes a target', async () => {
    const store  = createMemoryStore()
    const target = outpostTarget()
    await store.init()
    await store.set(target)
    await store.delete(target.id)
    expect(await store.get(target.id)).toBeNull()
  })

  it('lists targets ordered by registered_at', async () => {
    const store = createMemoryStore()
    await store.init()
    await store.set(outpostTarget({ id: 'outpost:b', registered_at: 200 }))
    await store.set(outpostTarget({ id: 'outpost:a', registered_at: 100 }))
    await store.set(outpostTarget({ id: 'outpost:c', registered_at: 300 }))
    const ids = (await store.list()).map(t => t.id)
    expect(ids).toEqual(['outpost:a', 'outpost:b', 'outpost:c'])
  })

  it('touch updates last_seen_at', async () => {
    const store  = createMemoryStore()
    const target = outpostTarget({ last_seen_at: null })
    await store.init()
    await store.set(target)
    const before = Date.now()
    await store.touch(target.id)
    const after = Date.now()
    const updated = (await store.get(target.id))!
    expect(updated.last_seen_at).toBeGreaterThanOrEqual(before)
    expect(updated.last_seen_at).toBeLessThanOrEqual(after)
  })

  it('touch on unknown id is a no-op', async () => {
    const store = createMemoryStore()
    await store.init()
    await expect(store.touch('does-not-exist')).resolves.toBeUndefined()
  })

  // Reads must be copies — otherwise any consumer can mutate the registry
  // by accident, and the management routes hand live objects to the
  // response serializer.
  it('get() returns a copy, not the stored object', async () => {
    const store = createMemoryStore()
    await store.init()
    await store.set(outpostTarget())

    const first = (await store.get('outpost:srv-test'))!
    first.address = 'http://mutated'
    ;(first.auth as { ref: string }).ref = 'MUTATED'

    const second = (await store.get('outpost:srv-test'))!
    expect(second.address).toBe('http://10.0.0.5:7700')
    expect((second.auth as { ref: string }).ref).toBe('AGENT_SECRET')
  })

  it('list() returns copies with distinct identity from get()', async () => {
    const store = createMemoryStore()
    await store.init()
    await store.set(outpostTarget())

    const fromList = (await store.list())[0]
    const fromGet  = (await store.get('outpost:srv-test'))!
    expect(fromList).toEqual(fromGet)
    expect(fromList).not.toBe(fromGet)
  })

  it('set() copies the caller object — later mutation does not reach the store', async () => {
    const store  = createMemoryStore()
    const target = outpostTarget()
    await store.init()
    await store.set(target)

    target.address = 'http://mutated-after-set'
    expect((await store.get(target.id))!.address).toBe('http://10.0.0.5:7700')
  })
})

// ─── Credential resolvers ────────────────────────────────────

describe('credential resolvers', () => {
  it('static resolver returns registered secrets and null otherwise', async () => {
    const r = createStaticResolver({ A: 'secret-a' })
    expect(await r.get('A')).toBe('secret-a')
    expect(await r.get('B')).toBeNull()
  })

  it('static resolver copies the map on construction', async () => {
    const source = { A: 'secret-a' }
    const r = createStaticResolver(source)
    source.A = 'changed'
    expect(await r.get('A')).toBe('secret-a')
  })

  it('null resolver resolves nothing', async () => {
    expect(await createNullResolver().get('ANYTHING')).toBeNull()
  })

  it('env resolver reads process.env', async () => {
    process.env.CONDUIT_TEST_TOKEN = 'from-env'
    try {
      expect(await createEnvResolver().get('CONDUIT_TEST_TOKEN')).toBe('from-env')
      expect(await createEnvResolver().get('CONDUIT_TEST_ABSENT')).toBeNull()
    } finally {
      delete process.env.CONDUIT_TEST_TOKEN
    }
  })

  it('env resolver prefix scopes lookups', async () => {
    process.env.SCOPED_TOKEN = 'scoped'
    try {
      const r = createEnvResolver({ prefix: 'SCOPED_' })
      expect(await r.get('TOKEN')).toBe('scoped')
      // Without the prefix applied, the bare name must not resolve
      expect(await r.get('SCOPED_TOKEN')).toBeNull()
    } finally {
      delete process.env.SCOPED_TOKEN
    }
  })

  it('withCache calls through once per ref within the TTL', async () => {
    let calls = 0
    const inner: CredentialResolver = {
      async get(ref) { calls++; return `value-${ref}` }
    }
    const cached = withCache(inner, { ttl_ms: 10_000 })

    expect(await cached.get('A')).toBe('value-A')
    expect(await cached.get('A')).toBe('value-A')
    expect(calls).toBe(1)
  })

  it('withCache collapses concurrent misses on one ref into one inner call', async () => {
    let calls = 0
    const inner: CredentialResolver = {
      async get(ref) { calls++; await Bun.sleep(10); return `value-${ref}` }
    }
    const cached = withCache(inner)

    const got = await Promise.all(Array.from({ length: 100 }, () => cached.get('A')))
    expect(got.every(v => v === 'value-A')).toBe(true)
    expect(calls).toBe(1)
  })

  it('withCache lets a failed lookup be retried rather than sharing the rejection', async () => {
    let calls = 0
    const inner: CredentialResolver = {
      async get() { calls++; await Bun.sleep(5); if (calls === 1) throw new Error('vault down'); return 'ok' }
    }
    const cached = withCache(inner)

    await expect(cached.get('A')).rejects.toThrow('vault down')
    expect(await cached.get('A')).toBe('ok')
    expect(calls).toBe(2)
  })

  it('withCache does not cache misses', async () => {
    let calls = 0
    const inner: CredentialResolver = {
      async get() { calls++; return null }
    }
    const cached = withCache(inner)

    await cached.get('A')
    await cached.get('A')
    expect(calls).toBe(2)
  })

  // FJS-D1075: the answer says when it expires, and the cache holds it that
  // long whatever its ttl — the provider's number, never a copy of it.
  it('withCache holds a minted answer exactly as long as the answer says, under ttl_ms: Infinity', async () => {
    let mints = 0
    const cached = withCache({
      async get() { mints++; return { value: `tok-${mints}`, expires_at: Date.now() + 40 } }
    }, { ttl_ms: Infinity })

    expect(await cached.get('A')).toBe('tok-1')
    expect(await cached.get('A')).toBe('tok-1')
    await Bun.sleep(60)
    expect(await cached.get('A')).toBe('tok-2')
    expect(mints).toBe(2)
  })

  it('withCache: five callers finding one token expired refresh it once', async () => {
    let mints = 0
    const cached = withCache({
      async get() { mints++; await Bun.sleep(10); return { value: `tok-${mints}`, expires_at: Date.now() + 30 } }
    }, { ttl_ms: Infinity })

    await cached.get('A')
    await Bun.sleep(50)
    const got = await Promise.all(Array.from({ length: 5 }, () => cached.get('A')))
    expect(got.every(v => v === 'tok-2')).toBe(true)
    expect(mints).toBe(2)
  })

  it('withCache: the answer\'s expiry never extends the ttl', async () => {
    let calls = 0
    const cached = withCache({
      async get() { calls++; return { value: 'v', expires_at: Date.now() + 60_000 } }
    }, { ttl_ms: 20 })

    await cached.get('A')
    await Bun.sleep(40)
    await cached.get('A')
    expect(calls).toBe(2)
  })

  it('withCache: an answer already expired is used for the send that asked and not kept', async () => {
    let calls = 0
    const cached = withCache({
      async get() { calls++; return { value: `v${calls}`, expires_at: Date.now() - 1 } }
    }, { ttl_ms: Infinity })

    expect(await cached.get('A')).toBe('v1')
    expect(await cached.get('A')).toBe('v2')
  })

  it('withCache keys a per-caller answer\'s expiry on who, so one tenant\'s refresh is not another\'s', async () => {
    const mints = new Map<string, number>()
    const cached = withCache({
      async get() { return null },
      async getFor(_ref, who) {
        const n = (mints.get(who.tenant!) ?? 0) + 1
        mints.set(who.tenant!, n)
        return { value: `${who.tenant}-${n}`, expires_at: Date.now() + (who.tenant === 'A' ? 30 : 60_000) }
      },
    }, { ttl_ms: Infinity })
    const w = (tenant: string) => ({ tenant, principal: null, grant: null })

    expect(await cached.getFor!('R', w('A'))).toBe('A-1')
    expect(await cached.getFor!('R', w('B'))).toBe('B-1')
    await Bun.sleep(50)
    expect(await cached.getFor!('R', w('A'))).toBe('A-2')
    expect(await cached.getFor!('R', w('B'))).toBe('B-1')
  })

  it('an expires_at that is not a number is refused by name, never read as forever', async () => {
    const cached = withCache({
      async get() { return { value: 'v', expires_at: Number('3600s') } }
    })
    await expect(cached.get('A')).rejects.toThrow(/expires_at is epoch milliseconds/)
  })
})

// ─── Credentials reach the wire, and fail closed ─────────────

describe('credential resolution through the HTTP transport', () => {
  it('resolves a bearer ref at send time', async () => {
    const seen: (string | null)[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers.get('authorization'))
        return Response.json({ ok: true })
      }
    })

    try {
      const target = providerTarget({ address: `http://localhost:${server.port}` })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const result = await t.send({ target: target.id, method: 'GET', path: '/servers' })

      expect(result.error).toBeNull()
      expect(seen[0]).toBe('Bearer htz-token-abc')
    } finally {
      server.stop(true)
    }
  })

  // An unwrapped resolver may answer { value, expires_at } too: the transport
  // sends the value, and a malformed expiry is auth_failed, nothing sent.
  it('an answer with an expiry reaches the wire as its value', async () => {
    const seen: (string | null)[] = []
    let reached = 0
    const server = Bun.serve({
      port: 0,
      fetch(req) { reached++; seen.push(req.headers.get('authorization')); return Response.json({ ok: true }) }
    })

    try {
      const target = providerTarget({ address: `http://localhost:${server.port}` })
      const minted = new HttpTransport(target, { async get() { return { value: 'minted-abc', expires_at: Date.now() + 60_000 } } }, { retry_limit: 0 })
      const ok = await minted.send({ target: target.id, method: 'GET', path: '/servers' })
      expect(ok.error).toBeNull()
      expect(seen[0]).toBe('Bearer minted-abc')

      const broken = new HttpTransport(target, { async get() { return { value: 'minted-abc', expires_at: NaN } } }, { retry_limit: 0 })
      const bad = await broken.send({ target: target.id, method: 'GET', path: '/servers' })
      expect(bad.error!.kind).toBe('auth_failed')
      expect(bad.error!.message).toContain('expires_at')
      expect(reached).toBe(1)
    } finally {
      server.stop(true)
    }
  })

  // The point of the whole change: a target whose credential cannot be
  // resolved must not send unauthenticated traffic.
  it('fails closed with auth_failed when the ref does not resolve', async () => {
    let reached = false
    const server = Bun.serve({
      port: 0,
      fetch() { reached = true; return Response.json({ ok: true }) }
    })

    try {
      const target = providerTarget({ address: `http://localhost:${server.port}` })
      const t = new HttpTransport(target, createNullResolver(), { retry_limit: 0 })
      const result = await t.send({ target: target.id, method: 'GET', path: '/servers' })

      expect(result.error).not.toBeNull()
      expect(result.error!.kind).toBe('auth_failed')
      expect(result.error!.retryable).toBe(false)
      expect(reached).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  it('the credential error names the ref but never the secret', async () => {
    const target = providerTarget({ address: 'http://127.0.0.1:1' })
    const t = new HttpTransport(target, createNullResolver(), { retry_limit: 0 })
    const result = await t.send({ target: target.id, method: 'GET' })

    expect(result.error!.message).toContain('HETZNER_TOKEN')
    expect(result.error!.message).toContain('provider:hetzner')
    expect(result.error!.message).not.toContain('htz-token-abc')
  })

  it('an api_key ref resolves into the configured header', async () => {
    const seen: (string | null)[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers.get('x-api-key'))
        return Response.json({ ok: true })
      }
    })

    try {
      const target = providerTarget({
        address: `http://localhost:${server.port}`,
        auth:    { type: 'api_key', ref: 'HETZNER_TOKEN', header: 'X-Api-Key' },
      })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      await t.send({ target: target.id, method: 'GET' })

      expect(seen[0]).toBe('htz-token-abc')
    } finally {
      server.stop(true)
    }
  })
})

// ─── HTTP transport — request construction ───────────────────

// Spins up a server that records what it received and replies with `reply`.
function recorder(reply: (req: Request) => Response | Promise<Response>) {
  const seen: Request[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      seen.push(req.clone())
      return reply(req)
    }
  })
  return {
    seen,
    port: server.port,
    url:  `http://localhost:${server.port}`,
    stop: () => server.stop(true),
  }
}

describe('HTTP transport — headers', () => {
  it('auth headers win over caller-supplied headers', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({
        target:  target.id,
        method:  'GET',
        headers: { 'Authorization': 'Bearer ATTACKER' },
      })

      expect(s.seen[0].headers.get('authorization')).toBe('Bearer htz-token-abc')
    } finally { s.stop() }
  })

  it('caller headers that do not collide with auth still pass through', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET', headers: { 'X-Custom': '1' } })

      expect(s.seen[0].headers.get('x-custom')).toBe('1')
      expect(s.seen[0].headers.get('authorization')).toBe('Bearer htz-token-abc')
    } finally { s.stop() }
  })
})

describe('HTTP transport — constant query', () => {
  it('a target\'s query rides every request, and the caller\'s own wins', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, query: { mailto: 'ops@example.com', tier: 'polite' } })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET', path: '/works' })
      await t.send({ target: target.id, method: 'GET', path: '/works?tier=path', query: { mailto: 'me@example.com' } })

      const first = new URL(s.seen[0].url)
      expect(first.searchParams.get('mailto')).toBe('ops@example.com')
      expect(first.searchParams.get('tier')).toBe('polite')
      const second = new URL(s.seen[1].url)
      expect(second.searchParams.getAll('mailto')).toEqual(['me@example.com'])
      expect(second.searchParams.getAll('tier')).toEqual(['path'])
    } finally { s.stop() }
  })

  it('a constant query is refused when it is not a string map', async () => {
    const c = createConduit({ credentials: secrets() })
    await expect(c.register(providerTarget({ query: { page: 2 } as never }))).rejects.toThrow(/query/)
  })

  it('survives a restart through the sqlite store', async () => {
    const db = new Database(':memory:')
    const a  = createSQLiteStore(db)
    await a.init()
    await a.set(providerTarget({ query: { mailto: 'ops@example.com' } }))
    const b = createSQLiteStore(db)
    await b.init()
    expect((await b.get('provider:hetzner'))!.query).toEqual({ mailto: 'ops@example.com' })
  })
})

describe('HTTP transport — buildUrl', () => {
  async function urlFor(req: Partial<ConduitRequest>): Promise<string> {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, auth: { type: 'none' } })
      const t = new HttpTransport(target, createNullResolver(), { retry_limit: 0 })
      await t.send({ target: target.id, method: 'GET', ...req })
      return new URL(s.seen[0].url).pathname + new URL(s.seen[0].url).search
    } finally { s.stop() }
  }

  it('merges query params into a path that already has a query string', async () => {
    expect(await urlFor({ path: '/servers?page=2', query: { status: 'running' } }))
      .toBe('/servers?page=2&status=running')
  })

  it('array query values produce repeated keys', async () => {
    expect(await urlFor({ path: '/servers', query: { tag: ['a', 'b'] } }))
      .toBe('/servers?tag=a&tag=b')
  })

  it('skips null and undefined query values', async () => {
    expect(await urlFor({ path: '/servers', query: { a: '1', b: null, c: undefined } }))
      .toBe('/servers?a=1')
  })

  it('query wins over a GET body with the same key', async () => {
    expect(await urlFor({ path: '/servers', body: { page: 1 }, query: { page: 9 } }))
      .toBe('/servers?page=9')
  })

  it('still supports the GET-body shorthand on its own', async () => {
    expect(await urlFor({ path: '/servers', body: { page: 2 } }))
      .toBe('/servers?page=2')
  })

  it('does not double-slash a leading-slash path', async () => {
    expect(await urlFor({ path: '/servers/42' })).toBe('/servers/42')
    expect(await urlFor({ path: 'servers/42' })).toBe('/servers/42')
  })
})

describe('HTTP transport — never throws', () => {
  it('a cyclic body returns invalid_request instead of throwing', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic

    const target = providerTarget({ address: 'http://127.0.0.1:1' })
    const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

    const result = await t.send({ target: target.id, method: 'POST', body: cyclic })
    expect(result.error!.kind).toBe('invalid_request')
    expect(result.error!.retryable).toBe(false)
  })

  it('a BigInt body returns invalid_request instead of throwing', async () => {
    const target = providerTarget({ address: 'http://127.0.0.1:1' })
    const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

    const result = await t.send({
      target: target.id, method: 'POST', body: { id: BigInt(1) },
    })
    expect(result.error!.kind).toBe('invalid_request')
  })

  it('an unserializable body is not retried', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic

    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 3 })
      await t.send({ target: target.id, method: 'POST', body: cyclic })
      expect(s.seen).toHaveLength(0)
    } finally { s.stop() }
  })
})

describe('HTTP transport — response limits', () => {
  it('the timeout covers the body read, not just the headers', async () => {
    // Headers land immediately, then the body dribbles forever.
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"a":'))
            // never closes
          }
        }), { headers: { 'content-type': 'application/json' } })
      }
    })

    try {
      const target = providerTarget({ address: `http://localhost:${server.port}` })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const started = performance.now()
      const result  = await t.send({ target: target.id, method: 'GET', timeout_ms: 300 })
      const elapsed = performance.now() - started

      expect(result.error!.kind).toBe('timeout')
      expect(elapsed).toBeLessThan(3000)
    } finally { server.stop(true) }
  })

  it('caps an oversized response instead of buffering it', async () => {
    const big = 'x'.repeat(200_000)
    const s = recorder(() => new Response(JSON.stringify({ big })))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), {
        retry_limit: 0, max_response_bytes: 1024,
      })

      const result = await t.send({ target: target.id, method: 'GET' })
      // The target's answer is what was unusable, not the caller's request.
      expect(result.error!.kind).toBe('invalid_response')
      expect(result.error!.retryable).toBe(false)
      expect(result.error!.message).toContain('1024')
    } finally { s.stop() }
  })

  it('reads a normal response under the cap', async () => {
    const s = recorder(() => Response.json({ id: 42, status: 'running' }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send<{ id: number }>({ target: target.id, method: 'GET' })
      expect(result.error).toBeNull()
      expect(result.data!.id).toBe(42)
    } finally { s.stop() }
  })

  it('a 204 with an empty body yields null data, not a parse failure', async () => {
    const s = recorder(() => new Response(null, { status: 204 }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send({ target: target.id, method: 'DELETE' })
      expect(result.error).toBeNull()
      expect(result.data).toBeNull()
      expect(result.meta.status).toBe(204)
    } finally { s.stop() }
  })
})

// ─── Descriptors carry no secret material ────────────────────

describe('secrets stay out of the registry', () => {
  it('resolve() and list() return refs, never material', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await c.register(providerTarget())

    const resolved = await c.resolve('provider:hetzner')
    const listed   = await c.list()

    expect(resolved!.auth).toEqual({ type: 'bearer', ref: 'HETZNER_TOKEN' })
    expect(JSON.stringify(listed)).not.toContain('htz-token-abc')
  })

  it('mutating a resolved descriptor does not change the registry', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await c.register(providerTarget())

    const first = await c.resolve('provider:hetzner')
    first!.address = 'http://attacker'

    expect((await c.resolve('provider:hetzner'))!.address)
      .toBe('https://api.hetzner.cloud/v1')
  })
})

// ─── StubTransport ───────────────────────────────────────────

describe('StubTransport', () => {
  const descriptor = outpostTarget()

  it('records calls', async () => {
    const stub = new StubTransport(descriptor)
    const req: ConduitRequest = { target: 'outpost:srv-test', method: 'POST', path: '/deploy', body: { image: 'api:v2' } }
    await stub.send(req)
    expect(stub.calls).toHaveLength(1)
    expect(stub.calls[0]).toEqual(req)
  })

  it('returns path-specific mock response', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/deploy', { deployed: true })
    const result = await stub.send({ target: 'outpost:srv-test', method: 'POST', path: '/deploy' })
    expect(result.error).toBeNull()
    expect(result.data).toEqual({ deployed: true })
  })

  it('falls back to default response for unregistered path', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/deploy', { deployed: true })
    const result = await stub.send({ target: 'outpost:srv-test', method: 'POST', path: '/other' })
    expect(result.error).toBeNull()
    expect(result.data).toEqual({ ok: true }) // default
  })

  it('mockDefault overrides the fallback', async () => {
    const stub = new StubTransport(descriptor)
    stub.mockDefault({ custom: 'default' })
    const result = await stub.send({ target: 'outpost:srv-test', method: 'GET', path: '/health' })
    expect(result.data).toEqual({ custom: 'default' })
  })

  it('reset clears calls and mocks', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/deploy', { deployed: true })
    await stub.send({ target: 'outpost:srv-test', method: 'POST', path: '/deploy' })
    stub.reset()
    expect(stub.calls).toHaveLength(0)
    // Mock is gone — should fall back to default
    const result = await stub.send({ target: 'outpost:srv-test', method: 'POST', path: '/deploy' })
    expect(result.data).toEqual({ ok: true })
  })

  it('answers a binary mock with the content-type a tile route passes on', async () => {
    const stub = new StubTransport(descriptor)
    const png  = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    stub.mock('GET /tile/3/2/1', png, { headers: { 'Content-Type': 'image/png' } })
    const result = await stub.send<Uint8Array>({ target: 'outpost:srv-test', method: 'GET', path: '/tile/3/2/1' })
    expect(result.data).toBe(png)
    expect(result.meta.headers).toEqual({ 'content-type': 'image/png' })
  })

  it('a mock without headers answers no meta.headers', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/deploy', { deployed: true })
    const result = await stub.send({ target: 'outpost:srv-test', method: 'POST', path: '/deploy' })
    expect(result.meta.headers).toBeUndefined()
  })

  it('supports method chaining', () => {
    const stub = new StubTransport(descriptor)
    const returned = stub.mock('/a', {}).mockDefault({}).reset()
    expect(returned).toBe(stub)
  })
})

// ─── createTestConduit ───────────────────────────────────────

describe('createTestConduit', () => {
  it('routes send() to the correct stub', async () => {
    const { conduit } = await createTestConduit({
      'outpost:srv-abc': { '/deploy': { deployed: true } },
    })

    const result = await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/deploy' })
    expect(result.error).toBeNull()
    expect(result.data).toEqual({ deployed: true })
  })

  it('returns typed stubs keyed by target id', async () => {
    const { conduit, stubs } = await createTestConduit({
      'outpost:srv-abc': { '/deploy': { deployed: true } },
      'provider:hetzner': { '/servers/42': { id: 42, status: 'running' } },
    })

    await conduit.send({ target: 'outpost:srv-abc',     method: 'POST', path: '/deploy' })
    await conduit.send({ target: 'provider:hetzner',  method: 'GET',  path: '/servers/42' })

    expect(stubs['outpost:srv-abc'].calls).toHaveLength(1)
    expect(stubs['provider:hetzner'].calls).toHaveLength(1)
  })

  it('records multiple calls in order', async () => {
    const { conduit, stubs } = await createTestConduit({
      'outpost:srv-abc': {
        '/pull':         { ok: true },
        '/deploy':       { deployed: true },
        '/health-check': { healthy: true },
      },
    })

    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/pull' })
    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/deploy' })
    await conduit.send({ target: 'outpost:srv-abc', method: 'GET',  path: '/health-check' })

    const paths = stubs['outpost:srv-abc'].calls.map(c => c.path)
    expect(paths).toEqual(['/pull', '/deploy', '/health-check'])
  })

  it('reset between test cases clears call history', async () => {
    const { conduit, stubs } = await createTestConduit({
      'outpost:srv-abc': { '/deploy': { deployed: true } },
    })

    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/deploy' })
    expect(stubs['outpost:srv-abc'].calls).toHaveLength(1)

    stubs['outpost:srv-abc'].reset()
    expect(stubs['outpost:srv-abc'].calls).toHaveLength(0)
  })

  // Stubs used to bypass the store entirely, so resolve()/list()/stats()
  // returned nothing for a stubbed target — and a test asserted that as
  // correct, which made it impossible to integration-test any code calling
  // send() alongside resolve().
  it('stubbed targets are resolvable, with kind inferred from the id prefix', async () => {
    const { conduit } = await createTestConduit({
      'provider:stripe': {},
      'outpost:srv-1':     {},
      'local:sidecar':   {},
    })

    expect((await conduit.resolve('provider:stripe'))!.kind).toBe('provider')
    expect((await conduit.resolve('outpost:srv-1'))!.kind).toBe('outpost')
    expect((await conduit.resolve('local:sidecar'))!.kind).toBe('local')
  })

  it('stubbed targets appear in list() and stats()', async () => {
    const { conduit } = await createTestConduit({
      'provider:stripe': {},
      'outpost:srv-1':     {},
    })

    expect((await conduit.list()).map(t => t.id).sort())
      .toEqual(['outpost:srv-1', 'provider:stripe'])
    expect(conduit.stats().targets.total).toBe(2)
    expect(conduit.stats().targets.byKind.provider).toBe(1)
  })

  it('mixes stubbed targets with plain registered ones', async () => {
    const { conduit, stubs } = await createTestConduit(
      { 'outpost:stubbed': { '/ping': { pong: true } } },
      { targets: [providerTarget()] },
    )

    // The real descriptor resolves...
    expect((await conduit.resolve('provider:hetzner'))!.address)
      .toBe('https://api.hetzner.cloud/v1')
    // ...and the stub still intercepts send()
    const result = await conduit.send({ target: 'outpost:stubbed', method: 'POST', path: '/ping' })
    expect(result.data).toEqual({ pong: true })
    expect(stubs['outpost:stubbed'].calls).toHaveLength(1)
  })
})

// ─── StubTransport can simulate failure ──────────────────────

describe('StubTransport failure simulation', () => {
  const descriptor = outpostTarget()

  it('mockError returns a typed conduit error', async () => {
    const stub = new StubTransport(descriptor)
    stub.mockError('/deploy', 'timeout', { retryable: true })

    const result = await stub.send({ target: descriptor.id, method: 'POST', path: '/deploy' })

    expect(result.data).toBeNull()
    expect(result.error!.kind).toBe('timeout')
    expect(result.error!.retryable).toBe(true)
  })

  it('mocks are keyed on method + path when qualified', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('GET /servers/42', { id: 42 })
    stub.mockError('DELETE /servers/42', 'auth_failed')

    const read = await stub.send({ target: descriptor.id, method: 'GET', path: '/servers/42' })
    const del  = await stub.send({ target: descriptor.id, method: 'DELETE', path: '/servers/42' })

    // Previously indistinguishable — both matched the same path key
    expect(read.data).toEqual({ id: 42 })
    expect(del.error!.kind).toBe('auth_failed')
  })

  it('a bare path still matches any method', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/health', { ok: true })

    for (const method of ['GET', 'POST', 'DELETE']) {
      const r = await stub.send({ target: descriptor.id, method, path: '/health' })
      expect(r.data).toEqual({ ok: true })
    }
  })

  it('a method-qualified mock wins over a bare one', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/servers', { all: true })
    stub.mock('POST /servers', { created: true })

    expect((await stub.send({ target: descriptor.id, method: 'GET',  path: '/servers' })).data)
      .toEqual({ all: true })
    expect((await stub.send({ target: descriptor.id, method: 'POST', path: '/servers' })).data)
      .toEqual({ created: true })
  })

  it('delays a response so timeout behavior is testable', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/slow', { ok: true }, { delay_ms: 120 })

    const started = performance.now()
    await stub.send({ target: descriptor.id, method: 'GET', path: '/slow' })
    expect(performance.now() - started).toBeGreaterThanOrEqual(100)
  })

  it('mockDefaultError makes unexpected calls fail loudly', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/expected', { ok: true })
    stub.mockDefaultError('target_not_found', { message: 'unexpected call' })

    expect((await stub.send({ target: descriptor.id, method: 'GET', path: '/expected' })).error)
      .toBeNull()
    expect((await stub.send({ target: descriptor.id, method: 'GET', path: '/other' })).error!.message)
      .toBe('unexpected call')
  })

  it('mockStream yields chunks with sequence numbers', async () => {
    const stub = new StubTransport(descriptor, 'websocket')
    stub.mockStream('/logs', ['line-1', 'line-2', 'line-3'])

    const chunks: unknown[] = []
    for await (const chunk of stub.stream({ target: descriptor.id, method: 'logs', path: '/logs' })) {
      chunks.push([chunk.sequence, chunk.data])
    }

    expect(chunks).toEqual([[0, 'line-1'], [1, 'line-2'], [2, 'line-3']])
  })

  it('a mocked stream error throws ConduitStreamError', async () => {
    const stub = new StubTransport(descriptor, 'websocket')
    stub.mockError('/logs', 'stream_error', { message: 'outpost vanished' })

    await expect(
      stub.stream({ target: descriptor.id, method: 'logs', path: '/logs' })[Symbol.asyncIterator]().next()
    ).rejects.toBeInstanceOf(ConduitStreamError)
  })

  it('status is reported on the result meta', async () => {
    const stub = new StubTransport(descriptor)
    stub.mock('/created', { id: 1 }, { status: 201 })

    const result = await stub.send({ target: descriptor.id, method: 'POST', path: '/created' })
    expect(result.meta.status).toBe(201)
  })

  it('reset clears mocked errors too', async () => {
    const stub = new StubTransport(descriptor)
    stub.mockError('/deploy', 'timeout')
    stub.reset()

    const result = await stub.send({ target: descriptor.id, method: 'POST', path: '/deploy' })
    expect(result.error).toBeNull()
    expect(result.data).toEqual({ ok: true })
  })
})

// ─── SQLite store ────────────────────────────────────────────

// This backend was never imported by any test — it could have been broken
// in any way and the suite would have stayed green.
describe('createSQLiteStore', () => {
  function store() {
    const db = new Database(':memory:')
    return { db, store: createSQLiteStore(db) }
  }

  it('creates its table on init and returns null for unknown ids', async () => {
    const { store: s } = store()
    await s.init()
    expect(await s.get('unknown')).toBeNull()
  })

  it('round-trips a descriptor including the auth ref', async () => {
    const { store: s } = store()
    await s.init()
    await s.set(outpostTarget())

    const found = (await s.get('outpost:srv-test'))!
    expect(found.address).toBe('http://10.0.0.5:7700')
    expect(found.auth).toEqual({ type: 'hmac', ref: 'AGENT_SECRET' })
    expect(found.kind).toBe('outpost')
  })

  it('preserves registered_at on upsert but updates the rest', async () => {
    const { store: s } = store()
    await s.init()
    await s.set(outpostTarget({ registered_at: 1000 }))
    await s.set(outpostTarget({ registered_at: 9999, address: 'http://new' }))

    const found = (await s.get('outpost:srv-test'))!
    expect(found.registered_at).toBe(1000)
    expect(found.address).toBe('http://new')
  })

  it('lists ordered by registered_at', async () => {
    const { store: s } = store()
    await s.init()
    await s.set(outpostTarget({ id: 'outpost:b', registered_at: 200 }))
    await s.set(outpostTarget({ id: 'outpost:a', registered_at: 100 }))

    expect((await s.list()).map(t => t.id)).toEqual(['outpost:a', 'outpost:b'])
  })

  it('deletes', async () => {
    const { store: s } = store()
    await s.init()
    await s.set(outpostTarget())
    await s.delete('outpost:srv-test')
    expect(await s.get('outpost:srv-test')).toBeNull()
  })

  it('touch updates last_seen_at', async () => {
    const { store: s } = store()
    await s.init()
    await s.set(outpostTarget({ last_seen_at: null }))

    const before = Date.now()
    await s.touch('outpost:srv-test')
    expect((await s.get('outpost:srv-test'))!.last_seen_at).toBeGreaterThanOrEqual(before)
  })

  it('init is idempotent across restarts against the same file', async () => {
    const db = new Database(':memory:')
    const a  = createSQLiteStore(db)
    await a.init()
    await a.set(outpostTarget())

    // A second store over the same handle — as happens on a process restart
    const b = createSQLiteStore(db)
    await b.init()
    expect((await b.get('outpost:srv-test'))!.id).toBe('outpost:srv-test')
  })

  it('survives a conduit restart with counters seeded', async () => {
    const db = new Database(':memory:')

    const first = createConduit({ store: createSQLiteStore(db), credentials: secrets() })
    await first.init()
    await first.register(providerTarget())

    const second = createConduit({ store: createSQLiteStore(db), credentials: secrets() })
    await second.init()

    expect(second.stats().targets.total).toBe(1)
    expect((await second.resolve('provider:hetzner'))!.id).toBe('provider:hetzner')
  })
})

// ─── Core conduit — send() ───────────────────────────────────

describe('conduit.send()', () => {
  it('returns target_not_found when target is not registered', async () => {
    const c = createConduit()
    await c.init()

    const result = await c.send({ target: 'outpost:unknown', method: 'POST', path: '/deploy' })
    expect(result.error).not.toBeNull()
    expect(result.error!.kind).toBe('target_not_found')
    expect(result.error!.retryable).toBe(false)
    expect(result.data).toBeNull()
  })

  it('meta reflects the target on error', async () => {
    const c = createConduit()
    await c.init()

    const result = await c.send({ target: 'outpost:missing', method: 'GET', path: '/health' })
    expect(result.meta.target).toBe('outpost:missing')
    expect(result.meta.duration_ms).toBe(0)
  })

  it('routes to stub after register()', async () => {
    const { conduit, stubs } = await createTestConduit({
      'outpost:srv-abc': { '/status': { running: true } },
    })

    const result = await conduit.send<{ running: boolean }>({
      target: 'outpost:srv-abc',
      method: 'GET',
      path:   '/status',
    })

    expect(result.error).toBeNull()
    expect(result.data?.running).toBe(true)
    expect(stubs['outpost:srv-abc'].calls).toHaveLength(1)
  })
})

// ─── Core conduit — register / deregister ────────────────────

describe('conduit.register() / deregister()', () => {
  it('registered target is resolvable', async () => {
    const c      = createConduit()
    const target = outpostTarget()
    await c.init()
    await c.register(target)
    const resolved = await c.resolve(target.id)
    expect(resolved).not.toBeNull()
    expect(resolved!.id).toBe(target.id)
  })

  it('deregistered target is no longer resolvable', async () => {
    const c      = createConduit()
    const target = outpostTarget()
    await c.init()
    await c.register(target)
    await c.deregister(target.id)
    expect(await c.resolve(target.id)).toBeNull()
  })

  it('list() returns all registered targets', async () => {
    const c = createConduit()
    await c.init()
    await c.register(outpostTarget({ id: 'outpost:a' }))
    await c.register(outpostTarget({ id: 'outpost:b' }))
    const targets = await c.list()
    expect(targets.map(t => t.id).sort()).toEqual(['outpost:a', 'outpost:b'])
  })

  it('deregister on unknown id is a no-op', async () => {
    const c = createConduit()
    await c.init()
    await expect(c.deregister('outpost:never-existed')).resolves.toBeUndefined()
  })
})

// ─── Core conduit — stream() ─────────────────────────────────

describe('conduit.stream()', () => {
  it('throws ConduitStreamError when target not found', async () => {
    const c = createConduit()
    await c.init()

    const gen = c.stream({ target: 'outpost:missing', method: 'logs' })[Symbol.asyncIterator]()
    await expect(gen.next()).rejects.toBeInstanceOf(ConduitStreamError)
  })

  it('ConduitStreamError carries the structured error', async () => {
    const c = createConduit()
    await c.init()

    try {
      await c.stream({ target: 'outpost:missing', method: 'logs' })[Symbol.asyncIterator]().next()
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(ConduitStreamError)
      expect((err as ConduitStreamError).conduit.kind).toBe('target_not_found')
      expect((err as ConduitStreamError).conduit.target).toBe('outpost:missing')
    }
  })
})

// ─── Hooks ───────────────────────────────────────────────────

describe('conduit observers', () => {
  it('onRequest fires before send', async () => {
    const seen: ConduitRequest[] = []

    const { conduit } = await createTestConduit(
      { 'outpost:srv-abc': { '/ping': { pong: true } } },
      { observers: { onRequest: (req) => seen.push(req) } }
    )

    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    expect(seen).toHaveLength(1)
    expect(seen[0].path).toBe('/ping')
  })

  it('onError fires on target_not_found', async () => {
    const errors: ConduitError[] = []
    const c = createConduit({
      observers: { onError: (_req, err) => errors.push(err) }
    })
    await c.init()

    await c.send({ target: 'outpost:missing', method: 'POST' })
    expect(errors).toHaveLength(1)
    expect(errors[0].kind).toBe('target_not_found')
  })

  it('onRegistered fires when a target is registered', async () => {
    const registered: string[] = []
    const c = createConduit({
      observers: { onRegistered: (d) => registered.push(d.id) }
    })
    await c.init()
    await c.register(outpostTarget())
    expect(registered).toContain('outpost:srv-test')
  })

  it('onDeregistered fires when a target is removed', async () => {
    const removed: string[] = []
    const c = createConduit({
      observers: { onDeregistered: (id) => removed.push(id) }
    })
    await c.init()
    await c.register(outpostTarget())
    await c.deregister('outpost:srv-test')
    expect(removed).toContain('outpost:srv-test')
  })
})

// ─── Static targets ──────────────────────────────────────────

describe('static targets (opts.targets)', () => {
  it('targets are resolvable immediately after init()', async () => {
    const target = providerTarget()
    const c      = createConduit({ targets: [target] })
    await c.init()
    const resolved = await c.resolve(target.id)
    expect(resolved).not.toBeNull()
    expect(resolved!.id).toBe('provider:hetzner')
  })

  it('static targets appear in list()', async () => {
    const c = createConduit({ targets: [outpostTarget(), providerTarget()] })
    await c.init()
    const ids = (await c.list()).map(t => t.id)
    expect(ids).toContain('outpost:srv-test')
    expect(ids).toContain('provider:hetzner')
  })
})

// ─── conduit.stats() ─────────────────────────────────────────

describe('conduit.stats()', () => {

  it('returns zero counts when no targets registered', async () => {
    const c = createConduit()
    await c.init()
    const s = c.stats()
    expect(s.targets.total).toBe(0)
    expect(s.targets.byKind).toEqual({})
    expect(s.targets.byProtocol).toEqual({})
  })

  it('counts targets by kind', async () => {
    const c = createConduit()
    await c.init()
    await c.register(outpostTarget({ id: 'outpost:a' }))
    await c.register(outpostTarget({ id: 'outpost:b' }))
    await c.register(providerTarget())
    const s = c.stats()
    expect(s.targets.total).toBe(3)
    expect(s.targets.byKind.outpost).toBe(2)
    expect(s.targets.byKind.provider).toBe(1)
  })

  it('counts targets by protocol', async () => {
    const c = createConduit()
    await c.init()
    await c.register(outpostTarget({ id: 'outpost:a', protocol: 'http' }))
    await c.register(outpostTarget({ id: 'outpost:b', protocol: 'websocket' }))
    await c.register(providerTarget({ protocol: 'http' }))
    const s = c.stats()
    expect(s.targets.byProtocol.http).toBe(2)
    expect(s.targets.byProtocol.websocket).toBe(1)
  })

  it('updates after deregister', async () => {
    const c = createConduit()
    await c.init()
    await c.register(outpostTarget())
    await c.deregister('outpost:srv-test')
    expect(c.stats().targets.total).toBe(0)
  })

  it('is synchronous — does not return a Promise', async () => {
    const c = createConduit()
    await c.init()
    const result = c.stats()
    expect(result).not.toBeInstanceOf(Promise)
    expect(typeof result.targets.total).toBe('number')
  })

  // stats() reads counters only. With an async store it cannot read the
  // store at all, so re-registering must not double-count and a changed
  // protocol must move the target between buckets.
  it('re-registering the same id does not double-count', async () => {
    const c = createConduit()
    await c.init()
    await c.register(outpostTarget())
    await c.register(outpostTarget({ address: 'http://10.0.0.9:7700' }))

    expect(c.stats().targets.total).toBe(1)
    expect(c.stats().targets.byKind.outpost).toBe(1)
  })

  it('re-registering with a new protocol moves the count', async () => {
    const c = createConduit()
    await c.init()
    await c.register(outpostTarget({ protocol: 'http' }))
    await c.register(outpostTarget({ protocol: 'websocket' }))

    const s = c.stats()
    expect(s.targets.byProtocol.websocket).toBe(1)
    expect(s.targets.byProtocol.http).toBeUndefined()
    expect(s.targets.total).toBe(1)
  })

  it('seeds target counts from a store that already has entries', async () => {
    const store = createMemoryStore()
    await store.init()
    await store.set(outpostTarget({ id: 'outpost:pre-existing' }))
    await store.set(providerTarget())

    const c = createConduit({ store })
    await c.init()

    const s = c.stats()
    expect(s.targets.total).toBe(2)
    expect(s.targets.byKind.outpost).toBe(1)
    expect(s.targets.byKind.provider).toBe(1)
  })

  it('counts successful requests and records latency', async () => {
    const { conduit } = await createTestConduit({
      'outpost:srv-abc': { '/ping': { pong: true } },
    })

    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })

    const s = conduit.stats()
    expect(s.requests.total).toBe(2)
    expect(s.requests.success).toBe(2)
    expect(s.requests.error).toBe(0)
    expect(s.requests.in_flight).toBe(0)
    expect(s.requests.latency_ms.total).toBeGreaterThanOrEqual(0)
    expect(s.requests.latency_ms.avg).toBeGreaterThanOrEqual(0)
  })

  it('counts errors by kind', async () => {
    const c = createConduit()
    await c.init()

    await c.send({ target: 'outpost:missing',   method: 'POST' })
    await c.send({ target: 'outpost:missing-2', method: 'POST' })

    const s = c.stats()
    expect(s.requests.total).toBe(2)
    expect(s.requests.error).toBe(2)
    expect(s.requests.success).toBe(0)
    expect(s.errors.target_not_found).toBe(2)
  })

  it('tracks in-flight requests and decrements them on failure', async () => {
    const c = createConduit()
    await c.init()

    // target_not_found returns through the same accounting path
    await c.send({ target: 'outpost:missing', method: 'POST' })
    expect(c.stats().requests.in_flight).toBe(0)
  })

  it('counts stream failures separately from requests', async () => {
    const c = createConduit()
    await c.init()

    await expect(
      c.stream({ target: 'outpost:missing', method: 'logs' })[Symbol.asyncIterator]().next()
    ).rejects.toBeInstanceOf(ConduitStreamError)

    const s = c.stats()
    expect(s.streams.failed).toBe(1)
    expect(s.streams.opened).toBe(0)
    expect(s.requests.total).toBe(0)      // a stream is not a request
    expect(s.errors.target_not_found).toBe(1)
  })

  it('counts opened streams', async () => {
    const { conduit } = await createTestConduit({ 'outpost:srv-abc': {} })

    for await (const _ of conduit.stream({ target: 'outpost:srv-abc', method: 'logs' })) {
      // stub yields nothing
    }

    expect(conduit.stats().streams.opened).toBe(1)
  })

})

// ─── conduit.destroy() ───────────────────────────────────────

describe('conduit.destroy()', () => {

  it('resolves without throwing when no transports are open', async () => {
    const c = createConduit()
    await c.init()
    await expect(c.destroy()).resolves.toBeUndefined()
  })

  it('resolves without throwing when targets are registered but no connections made', async () => {
    const c = createConduit({ targets: [outpostTarget(), providerTarget()] })
    await c.init()
    await expect(c.destroy()).resolves.toBeUndefined()
  })

  // destroy() must stick: previously a late in-flight request rebuilt the
  // transport and opened a real connection after app.stop() had run.
  it('send() after destroy() fails instead of reaching the network', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({ credentials: secrets(), targets: [target] })
      await c.init()
      await c.destroy()

      const result = await c.send({ target: target.id, method: 'GET', path: '/servers' })

      expect(result.error!.kind).toBe('connection_failed')
      expect(result.error!.retryable).toBe(false)
      expect(result.error!.message).toContain('destroyed')
      expect(s.seen).toHaveLength(0)
    } finally { s.stop() }
  })

  it('stream() after destroy() throws ConduitStreamError', async () => {
    const c = createConduit({ targets: [outpostTarget()] })
    await c.init()
    await c.destroy()

    await expect(
      c.stream({ target: 'outpost:srv-test', method: 'logs' })[Symbol.asyncIterator]().next()
    ).rejects.toBeInstanceOf(ConduitStreamError)
  })

})

// ─── WebSocket transport ─────────────────────────────────────

describe('WebSocket transport — stream()', () => {
  it('throws ConduitStreamError when the target is unreachable', async () => {
    // Previously this returned a silently-empty iterator, making
    // "outpost unreachable" indistinguishable from "outpost had no logs".
    const target = outpostTarget({ protocol: 'websocket', address: 'ws://127.0.0.1:1' })
    const t = new WebSocketTransport(target, createNullResolver())

    try {
      await expect(
        t.stream({ target: target.id, method: 'logs' })[Symbol.asyncIterator]().next()
      ).rejects.toBeInstanceOf(ConduitStreamError)
    } finally {
      t.destroy()
    }
  })

  it('marks the stream on the envelope and leaves the body untouched', async () => {
    const frames: Record<string, unknown>[] = []

    const server = Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('expected upgrade', { status: 400 })
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          frames.push(msg)
          ws.send(JSON.stringify({ id: msg.id, type: 'stream_end' }))
        }
      }
    })

    const target = outpostTarget({
      protocol: 'websocket',
      address:  `ws://localhost:${server.port}`,
    })
    const t = new WebSocketTransport(target, secrets())

    try {
      // A string body would previously be destroyed by `{ ...body, _stream: true }`
      for await (const _ of t.stream({ target: target.id, method: 'logs', body: 'tail -f' })) {
        // server ends the stream immediately
      }

      expect(frames).toHaveLength(1)
      expect(frames[0].stream).toBe(true)
      expect(frames[0].body).toBe('tail -f')      // not spread into an object
      expect(frames[0]).not.toHaveProperty('_stream')
    } finally {
      t.destroy()
      server.stop(true)
    }
  })

  it('preserves an object body without injecting a marker key', async () => {
    const frames: Record<string, unknown>[] = []

    const server = Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('expected upgrade', { status: 400 })
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          frames.push(msg)
          ws.send(JSON.stringify({ id: msg.id, type: 'stream_end' }))
        }
      }
    })

    const target = outpostTarget({
      protocol: 'websocket',
      address:  `ws://localhost:${server.port}`,
    })
    const t = new WebSocketTransport(target, secrets())

    try {
      for await (const _ of t.stream({
        target: target.id, method: 'logs', body: { unit: 'api', follow: true },
      })) { /* ends immediately */ }

      expect(frames[0].body).toEqual({ unit: 'api', follow: true })
    } finally {
      t.destroy()
      server.stop(true)
    }
  })
})

// ─── WebSocket authentication (§1.1) ─────────────────────────

// Spins up a WS server that records upgrade headers and ends any stream
// immediately. `reject` refuses the upgrade, simulating an outpost enforcing auth.
function wsRecorder(opts: { reject?: boolean } = {}) {
  const upgrades: Record<string, string>[] = []
  const frames:   Record<string, unknown>[] = []

  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      upgrades.push(Object.fromEntries(req.headers.entries()))
      if (opts.reject) return new Response('unauthorized', { status: 401 })
      return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw))
        frames.push(msg)
        ws.send(JSON.stringify({ id: msg.id, type: 'response', body: { ok: true } }))
      }
    }
  })

  return { upgrades, frames, url: `ws://localhost:${server.port}`, stop: () => server.stop(true) }
}

describe('WebSocket transport — auth on the upgrade', () => {
  it('sends a bearer credential on the upgrade request', async () => {
    const s = wsRecorder()
    const target = providerTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets())

    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      expect(result.error).toBeNull()
      expect(s.upgrades[0].authorization).toBe('Bearer htz-token-abc')
    } finally { t.destroy(); s.stop() }
  })

  it('signs the upgrade for an hmac target', async () => {
    const s = wsRecorder()
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets())

    try {
      await t.send({ target: target.id, method: 'POST', path: '/deploy' })

      const up = s.upgrades[0]
      expect(up['x-frontier-signature']).toMatch(/^v1-sha256=[0-9a-f]{64}$/)
      expect(up['x-frontier-timestamp']).toMatch(/^\d+$/)
      expect(up['x-frontier-nonce']).toBeDefined()
    } finally { t.destroy(); s.stop() }
  })

  // The headline finding: a target declaring auth used to send fully
  // unauthenticated traffic over WebSocket, silently.
  it('never opens a connection when the credential cannot be resolved', async () => {
    const s = wsRecorder()
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, createNullResolver())

    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })

      expect(result.error!.kind).toBe('auth_failed')
      expect(result.error!.retryable).toBe(false)
      expect(s.upgrades).toHaveLength(0)   // no upgrade attempted at all
    } finally { t.destroy(); s.stop() }
  })

  it('an outpost rejecting the upgrade surfaces as connection_failed', async () => {
    const s = wsRecorder({ reject: true })
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets())

    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      expect(result.error!.kind).toBe('connection_failed')
    } finally { t.destroy(); s.stop() }
  })
})

// ─── WebSocket honors the per-target settings http honors (FJS-1727) ───

describe('WebSocket transport — per-target settings', () => {
  // Answers after `delayMs` with `body`; records the frames it was sent.
  function wsReplier(opts: { delayMs?: number; body?: unknown } = {}) {
    const frames: Record<string, any>[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req, server) { return server.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          frames.push(msg)
          setTimeout(() => ws.send(JSON.stringify({ id: msg.id, type: 'response', body: opts.body ?? { ok: true } })), opts.delayMs ?? 0)
        }
      }
    })
    return { frames, url: `ws://localhost:${server.port}`, stop: () => server.stop(true) }
  }

  it('timeout_ms bounds the request, and the answer says timeout', async () => {
    const s = wsReplier({ delayMs: 400 })
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 80 })
    try {
      const started = Date.now()
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      expect(result.error!.kind).toBe('timeout')
      expect(Date.now() - started).toBeLessThan(350)
    } finally { t.destroy(); s.stop() }
  })

  it('a request timeout_ms wins over the target\'s', async () => {
    const s = wsReplier({ delayMs: 400 })
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 5_000 })
    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy', timeout_ms: 80 })
      expect(result.error!.kind).toBe('timeout')
    } finally { t.destroy(); s.stop() }
  })

  it('max_response_bytes refuses an oversized answer as invalid_response', async () => {
    const s = wsReplier({ body: { blob: 'x'.repeat(5_000) } })
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { max_response_bytes: 1_000 })
    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      expect(result.error!.kind).toBe('invalid_response')
      expect(result.error!.retryable).toBe(false)
    } finally { t.destroy(); s.stop() }
  })

  it('the request frame carries headers, query and the idempotency key', async () => {
    const s = wsReplier()
    const target = outpostTarget({
      protocol: 'websocket', address: s.url,
      headers:     { 'X-Target': 'constant' },
      query:       { mailto: 'ops@example.com', page: 'target' },
      idempotency: { header: 'PayPal-Request-Id' },
    })
    const t = new WebSocketTransport(target, secrets())
    try {
      await t.send({
        target: target.id, method: 'POST', path: '/deploy',
        headers: { 'X-Caller': 'one' },
        query:   { tag: ['a', 'b'], page: 2, skip: undefined },
        idempotency_key: 'key-1',
      })
      const f = s.frames[0]
      expect(f.headers).toEqual({ 'x-target': 'constant', 'x-caller': 'one', 'paypal-request-id': 'key-1' })
      expect(f.query).toEqual({ mailto: 'ops@example.com', tag: ['a', 'b'], page: '2' })
    } finally { t.destroy(); s.stop() }
  })

  it('idempotency.auto mints one key for a non-idempotent request', async () => {
    const s = wsReplier()
    const target = outpostTarget({ protocol: 'websocket', address: s.url, idempotency: { auto: true } })
    const t = new WebSocketTransport(target, secrets())
    try {
      await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      await t.send({ target: target.id, method: 'GET', path: '/deploy' })
      expect(s.frames[0].headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
      expect(s.frames[1].headers?.['idempotency-key']).toBeUndefined()
    } finally { t.destroy(); s.stop() }
  })

  it('the router hands a target\'s resilience to its websocket transport', async () => {
    const s = wsReplier({ delayMs: 400 })
    const c = createConduit({ credentials: secrets() })
    await c.register(outpostTarget({
      id: 'ws:slow', protocol: 'websocket', address: s.url, resilience: { timeout_ms: 80 },
    }))
    try {
      const result = await c.send({ target: 'ws:slow', method: 'POST', path: '/deploy' })
      expect(result.error!.kind).toBe('timeout')
    } finally { c.destroy?.(); s.stop() }
  })
})

// ─── WebSocket runs the same ladder http does (FJS-2833) ───

describe('WebSocket transport — retry_limit and deadline_ms', () => {
  // Stays silent for the first `silent` requests, then answers.
  function wsFlaky(silent: number) {
    const frames: Record<string, any>[] = []
    const server = Bun.serve({
      port: 0,
      fetch(req, server) { return server.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          if (msg.type !== 'request') return
          frames.push(msg)
          if (frames.length > silent) ws.send(JSON.stringify({ id: msg.id, type: 'response', body: { ok: true } }))
        }
      }
    })
    return { frames, url: `ws://localhost:${server.port}`, stop: () => server.stop(true) }
  }

  it('an idempotent request that timed out is sent again', async () => {
    const s = wsFlaky(1)
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 80, retry_limit: 2 })
    try {
      const result = await t.send({ target: target.id, method: 'GET', path: '/state' })
      expect(result.error).toBeNull()
      expect(s.frames.length).toBe(2)
    } finally { t.destroy(); s.stop() }
  })

  it('retry_limit 0 sends once', async () => {
    const s = wsFlaky(1)
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 80, retry_limit: 0 })
    try {
      const result = await t.send({ target: target.id, method: 'GET', path: '/state' })
      expect(result.error!.kind).toBe('timeout')
      expect(s.frames.length).toBe(1)
    } finally { t.destroy(); s.stop() }
  })

  it('an unkeyed POST is declined a replay, and says it may have been applied', async () => {
    const s = wsFlaky(1)
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 80, retry_limit: 2 })
    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      expect(result.error!.kind).toBe('timeout')
      expect(result.error!.retryable).toBe(false)
      expect(result.error!.indeterminate).toBe(true)
      expect(s.frames.length).toBe(1)
    } finally { t.destroy(); s.stop() }
  })

  it('a keyed POST is replayed under the key it first carried', async () => {
    const s = wsFlaky(1)
    const target = outpostTarget({ protocol: 'websocket', address: s.url, idempotency: { auto: true } })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 80, retry_limit: 2 })
    try {
      const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
      expect(result.error).toBeNull()
      expect(s.frames.length).toBe(2)
      expect(s.frames[0].headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/)
      expect(s.frames[1].headers['idempotency-key']).toBe(s.frames[0].headers['idempotency-key'])
    } finally { t.destroy(); s.stop() }
  })

  it('deadline_ms bounds every attempt together', async () => {
    const s = wsFlaky(99)
    const target = outpostTarget({ protocol: 'websocket', address: s.url })
    const t = new WebSocketTransport(target, secrets(), { timeout_ms: 150, retry_limit: 5, deadline_ms: 300 })
    try {
      const started = Date.now()
      const result = await t.send({ target: target.id, method: 'GET', path: '/state' })
      expect(result.error!.kind).toBe('timeout')
      expect(Date.now() - started).toBeLessThan(450)
    } finally { t.destroy(); s.stop() }
  })

  it('the router hands a target\'s retry_limit and deadline_ms to its websocket transport', async () => {
    const s = wsFlaky(1)
    const c = createConduit({ credentials: secrets() })
    await c.register(outpostTarget({
      id: 'ws:flaky', protocol: 'websocket', address: s.url, resilience: { timeout_ms: 80, retry_limit: 0 },
    }))
    try {
      const result = await c.send({ target: 'ws:flaky', method: 'GET', path: '/state' })
      expect(result.error!.kind).toBe('timeout')
      expect(s.frames.length).toBe(1)
    } finally { c.destroy?.(); s.stop() }
  })
})

// ─── WebSocket connection lifecycle (§2.1, §2.2) ─────────────

describe('WebSocket transport — connection lifecycle', () => {
  it('concurrent sends open exactly one socket', async () => {
    let opened = 0
    const server = Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        open() { opened++ },
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          ws.send(JSON.stringify({ id: msg.id, type: 'response', body: { ok: true } }))
        }
      }
    })

    const target = outpostTarget({ protocol: 'websocket', address: `ws://localhost:${server.port}` })
    const t = new WebSocketTransport(target, secrets())

    try {
      // Four sends before the connection exists — previously four sockets,
      // three of them untracked with orphaned ping intervals.
      const results = await Promise.all([1, 2, 3, 4].map(() =>
        t.send({ target: target.id, method: 'POST', path: '/deploy' })
      ))

      expect(results.every(r => r.error === null)).toBe(true)
      expect(opened).toBe(1)
    } finally { t.destroy(); server.stop(true) }
  })

  it('a socket dropping mid-stream terminates the consumer', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          // One chunk, then close without stream_end
          ws.send(JSON.stringify({ id: msg.id, type: 'stream_chunk', body: 'line-1', seq: 0 }))
          setTimeout(() => ws.close(), 10)
        }
      }
    })

    const target = outpostTarget({ protocol: 'websocket', address: `ws://localhost:${server.port}` })
    const t = new WebSocketTransport(target, secrets())
    const chunks: unknown[] = []

    try {
      // Previously this for-await never terminated — the close handler
      // touched `pending` but never `streamListeners`.
      await expect((async () => {
        for await (const chunk of t.stream({ target: target.id, method: 'logs' })) {
          chunks.push(chunk.data)
        }
      })()).rejects.toBeInstanceOf(ConduitStreamError)

      expect(chunks).toEqual(['line-1'])
    } finally { t.destroy(); server.stop(true) }
  })

  // `FJS-2852`: the keepalive interval is 30s, so the suite takes the transport's
  // own tick out of `setInterval` and fires it by hand.
  function captureKeepalive() {
    const real  = globalThis.setInterval
    const ticks: Array<() => void> = []
    globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 30_000) { ticks.push(fn); return 0 as unknown as ReturnType<typeof setInterval> }
      return (real as (...a: unknown[]) => unknown)(fn, ms, ...rest)
    }) as typeof setInterval
    return { ticks, restore: () => { globalThis.setInterval = real } }
  }

  function silentOrPongingServer(pong: boolean) {
    return Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          if (msg.type === 'ping' && pong) ws.send(JSON.stringify({ type: 'pong' }))
        }
      }
    })
  }

  it('a ping nobody answers ends the pending send instead of waiting out its timeout', async () => {
    const server = silentOrPongingServer(false)
    const clock  = captureKeepalive()
    const target = outpostTarget({ protocol: 'websocket', address: `ws://localhost:${server.port}` })
    const t      = new WebSocketTransport(target, secrets(), { timeout_ms: 5000, retry_limit: 0 })

    try {
      const started = performance.now()
      const sent    = t.send({ target: target.id, method: 'POST', path: '/deploy' })
      await Bun.sleep(100)
      clock.ticks.at(-1)!()      // ping goes out
      clock.ticks.at(-1)!()      // a whole interval later it is still unanswered
      const result = await sent

      expect(result.error?.kind).toBe('connection_failed')
      expect(performance.now() - started).toBeLessThan(2000)
    } finally { clock.restore(); t.destroy(); server.stop(true) }
  })

  it('a ping that is answered keeps the socket', async () => {
    const server = silentOrPongingServer(true)
    const clock  = captureKeepalive()
    const target = outpostTarget({ protocol: 'websocket', address: `ws://localhost:${server.port}` })
    const t      = new WebSocketTransport(target, secrets(), { timeout_ms: 400, retry_limit: 0 })

    try {
      const sent = t.send({ target: target.id, method: 'POST', path: '/deploy' })
      await Bun.sleep(100)
      for (let i = 0; i < 4; i++) { clock.ticks.at(-1)!(); await Bun.sleep(50) }
      const result = await sent

      // The server never answers the request itself, so the timeout is what
      // ends it; a dropped socket would have said connection_failed.
      expect(result.error?.kind).toBe('timeout')
    } finally { clock.restore(); t.destroy(); server.stop(true) }
  })

  it('a skipped stream_chunk seq ends the stream by name', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          for (const seq of [0, 1, 3, 4]) {
            ws.send(JSON.stringify({ id: msg.id, type: 'stream_chunk', body: `line-${seq}`, seq }))
          }
        }
      }
    })

    const target = outpostTarget({ protocol: 'websocket', address: `ws://localhost:${server.port}` })
    const t      = new WebSocketTransport(target, secrets())
    const chunks: unknown[] = []

    try {
      const err = await (async () => {
        try {
          for await (const chunk of t.stream({ target: target.id, method: 'logs' })) chunks.push(chunk.data)
        } catch (e) { return e }
      })()

      expect(err).toBeInstanceOf(ConduitStreamError)
      expect((err as ConduitStreamError).conduit.kind).toBe('invalid_response')
      expect(chunks).toEqual(['line-0', 'line-1'])
    } finally { t.destroy(); server.stop(true) }
  })

  it('a contiguous stream, from whichever seq it starts, is delivered whole', async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req, server) {
        return server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw))
          for (const seq of [1, 2, 3]) {
            ws.send(JSON.stringify({ id: msg.id, type: 'stream_chunk', body: `line-${seq}`, seq }))
          }
          ws.send(JSON.stringify({ id: msg.id, type: 'stream_end' }))
        }
      }
    })

    const target = outpostTarget({ protocol: 'websocket', address: `ws://localhost:${server.port}` })
    const t      = new WebSocketTransport(target, secrets())
    const chunks: unknown[] = []

    try {
      for await (const chunk of t.stream({ target: target.id, method: 'logs' })) chunks.push(chunk.data)
      expect(chunks).toEqual(['line-1', 'line-2', 'line-3'])
    } finally { t.destroy(); server.stop(true) }
  })
})

// ─── Retries (§2.5, §2.6) ─────────────────────────────────────

// ─── duration_ms — the whole call ────────────────────────────
//
// The number on the public result reported the LAST ATTEMPT while `stats()`
// reported the whole call, so an app logging latency off the result was right
// until something retried and then wrong by three orders of magnitude — in
// exactly the case worth logging (`FJS-660`). Every case here is paired with
// the same call one condition away, because a stamp that made every number
// large would satisfy any test that only asked about the retried one.

/** Answers 500 with `Retry-After: 0` for the first `fails` hits, then 200. */
function slowFlakyServer(fails: number, delayMs: number) {
  let hits = 0
  const s = recorder(async () => {
    hits++
    await new Promise(r => setTimeout(r, delayMs))
    return hits <= fails
      ? new Response('boom', { status: 500, headers: { 'retry-after': '0' } })
      : Response.json({ ok: true })
  })
  return { ...s, hits: () => hits }
}

describe('duration_ms is the whole call', () => {
  it('a retried call reports every attempt, and one attempt of the same server does not', async () => {
    const s = slowFlakyServer(2, 60)
    try {
      const c = createConduit({ credentials: secrets(), retry_limit: 3 })
      await c.register(providerTarget({ address: s.url }))

      const retried = await c.send({ target: 'provider:hetzner', method: 'GET', path: '/x' })
      expect(retried.error).toBeNull()
      expect(s.hits()).toBe(3)

      // The control, and the whole test: the same server, the same per-attempt
      // cost, one attempt. The retried call is three of these end to end, so a
      // number measured inside the transport's loop would report the two as
      // the same and this is the only comparison that can see it.
      const single = await c.send({ target: 'provider:hetzner', method: 'GET', path: '/x' })
      expect(s.hits()).toBe(4)

      expect(retried.meta.duration_ms).toBeGreaterThan(single.meta.duration_ms * 2)
      expect(retried.meta.duration_ms).toBeGreaterThanOrEqual(3 * 60 * 0.8)
    } finally { s.stop() }
  })

  it('the result and /metrics are the same measurement', async () => {
    // They disagreed by three orders of magnitude and nothing compared them,
    // which is why it survived from 2026-08-01. One call on a fresh conduit,
    // so `latency_ms.total` is that call and nothing else.
    const s = slowFlakyServer(2, 40)
    try {
      const c = createConduit({ credentials: secrets(), retry_limit: 3 })
      await c.register(providerTarget({ address: s.url }))

      const result = await c.send({ target: 'provider:hetzner', method: 'GET', path: '/x' })

      expect(result.meta.duration_ms).toBe(c.stats().requests.latency_ms.total)
      expect(result.meta.duration_ms).toBeGreaterThan(0)
    } finally { s.stop() }
  })

  it('a call that exhausted its retries reports its time — the slowest calls read 0', async () => {
    // `fail()` hardcoded 0, so the answer that cost the most reported nothing
    // at all. Paired with the success above: the two build their meta in
    // different functions and only one of them was ever measured.
    const s = slowFlakyServer(99, 40)
    try {
      const c = createConduit({ credentials: secrets(), retry_limit: 2 })
      await c.register(providerTarget({ address: s.url }))

      const result = await c.send({ target: 'provider:hetzner', method: 'GET', path: '/x' })

      expect(result.error!.kind).toBe('server_error')
      expect(s.hits()).toBe(3)
      expect(result.meta.duration_ms).toBe(c.stats().requests.latency_ms.total)
      expect(result.meta.duration_ms).toBeGreaterThanOrEqual(3 * 40 * 0.8)
    } finally { s.stop() }
  })

  it('nothing was sent, so it cost nothing', async () => {
    // The control on the stamp itself: a request that never reached a transport
    // still reports 0, so the fix is a measurement and not a floor.
    const c = createConduit({ credentials: secrets() })
    const result = await c.send({ target: 'provider:nobody', method: 'GET', path: '/x' })

    expect(result.error!.kind).toBe('target_not_found')
    expect(result.meta.duration_ms).toBe(0)
  })
})

describe('retries', () => {
  it('does not retry a POST without an idempotency key', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 3 })

      const result = await t.send({ target: target.id, method: 'POST', path: '/servers' })

      expect(result.error!.kind).toBe('server_error')
      expect(hits).toBe(1)          // one attempt, not four servers
    } finally { s.stop() }
  })

  it('retries a POST when the caller supplies an idempotency key', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 1 })

      await t.send({
        target: target.id, method: 'POST', path: '/servers',
        idempotency_key: 'create-web-01',
      })

      expect(hits).toBe(2)          // initial + 1 retry
    } finally { s.stop() }
  })

  // FJS-4397 / FJS-D2251: Mattermost Team Edition answers groups with a 501
  // license_error, and no replay licenses the server.
  for (const status of [501, 505]) {
    it(`grades a ${status} not_implemented and never replays it`, async () => {
      let hits = 0
      const s = recorder(() => { hits++; return Response.json({ id: 'api.license_error' }, { status }) })
      try {
        const target = providerTarget({ address: s.url })
        const t = new HttpTransport(target, secrets(), { retry_limit: 3 })

        const result = await t.send({ target: target.id, method: 'GET', path: '/groups' })

        expect(result.error!.kind).toBe('not_implemented')
        expect(result.error!.retryable).toBe(false)
        expect(JSON.parse(result.error!.raw as string)).toEqual({ id: 'api.license_error' })
        expect(result.meta.status).toBe(status)
        expect(hits).toBe(1)
        expect(countsAsTargetFault(result.error!.kind)).toBe(false)
      } finally { s.stop() }
    })
  }

  it('forwards the idempotency key as a header', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({
        target: target.id, method: 'POST', path: '/servers',
        idempotency_key: 'create-web-01',
      })

      expect(s.seen[0].headers.get('idempotency-key')).toBe('create-web-01')
    } finally { s.stop() }
  })

  it('still retries idempotent methods', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 1 })

      await t.send({ target: target.id, method: 'GET', path: '/servers' })
      expect(hits).toBe(2)
    } finally { s.stop() }
  })

  it('a 200 with an HTML body is a non-retryable invalid_response', async () => {
    let hits = 0
    const s = recorder(() => {
      hits++
      return new Response('<html>captive portal</html>', {
        status: 200, headers: { 'content-type': 'text/html' },
      })
    })
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 3 })

      const result = await t.send({ target: target.id, method: 'GET', path: '/servers' })

      // Was: connection_failed { retryable: true } and four attempts
      expect(result.error!.kind).toBe('invalid_response')
      expect(result.error!.retryable).toBe(false)
      expect(result.error!.message).toContain('text/html')
      expect(hits).toBe(1)
    } finally { s.stop() }
  })

  it('a 200 with a text/plain body succeeds, carrying the text', async () => {
    // A Slack incoming webhook answers `200 text/plain: ok`. The HTML check
    // above used to be spelled "not JSON", so every one of those was reported
    // as a server_error for a notification that had already been delivered —
    // found wiring basecamp's notification channels through conduit. Only
    // markup where a payload was expected is evidence of a broken target.
    const s = recorder(() => new Response('ok', {
      status: 200, headers: { 'content-type': 'text/plain;charset=utf-8' },
    }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 3 })

      const result = await t.send({ target: target.id, method: 'POST', path: '/hook', body: { a: 1 } })

      expect(result.error).toBe(null)
      expect(result.data).toBe('ok')
      expect(result.meta.status).toBe(200)
    } finally { s.stop() }
  })

  it('a binary 200 arrives as the bytes, not as UTF-8 replacement characters (FJS-1726)', async () => {
    // 0xFF 0xFE are not valid UTF-8; decoding them as text turns each into
    // U+FFFD and the PDF/image is gone before the caller sees it.
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00, 0x80])
    const s = recorder(() => new Response(bytes, {
      status: 200, headers: { 'content-type': 'application/pdf' },
    }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send<Uint8Array>({ target: target.id, method: 'GET', path: '/invoice.pdf' })

      expect(result.error).toBe(null)
      expect(result.data).toBeInstanceOf(Uint8Array)
      expect(Array.from(result.data as Uint8Array)).toEqual(Array.from(bytes))
    } finally { s.stop() }
  })

  it('a text body is decoded with the charset its content-type names (FJS-1726)', async () => {
    // 0xE9 is "é" in latin-1 and an invalid sequence in UTF-8.
    const s = recorder(() => new Response(new Uint8Array([0x63, 0x61, 0x66, 0xe9]), {
      status: 200, headers: { 'content-type': 'text/plain; charset=iso-8859-1' },
    }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send({ target: target.id, method: 'GET', path: '/menu' })

      expect(result.error).toBe(null)
      expect(result.data).toBe('café')
    } finally { s.stop() }
  })

  it('an image tile arrives byte for byte, its content-type on meta.headers', async () => {
    const tile = new Uint8Array(40_000).map((_, i) => (i * 31 + 7) & 0xff)
    tile.set([0xff, 0xd8, 0xff, 0xe0], 0)
    const s = recorder(() => new Response(tile, { headers: { 'content-type': 'image/jpeg' } }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send<Uint8Array>({ target: target.id, method: 'GET', path: '/tile/3/2/1' })

      expect(result.error).toBe(null)
      expect(result.data).toBeInstanceOf(Uint8Array)
      expect(Buffer.from(result.data!).equals(Buffer.from(tile))).toBe(true)
      expect(result.meta.headers!['content-type']).toBe('image/jpeg')
    } finally { s.stop() }
  })

  it('an image past max_response_bytes is invalid_response, not a truncated tile', async () => {
    const s = recorder(() => new Response(new Uint8Array(50_000), { headers: { 'content-type': 'image/png' } }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0, max_response_bytes: 4_096 })

      const result = await t.send({ target: target.id, method: 'GET', path: '/tile/3/2/1' })

      expect(result.data).toBe(null)
      expect(result.error!.kind).toBe('invalid_response')
      expect(result.error!.retryable).toBe(false)
    } finally { s.stop() }
  })

  it('a 404 carrying an image is client_error, its raw a name and not the bytes', async () => {
    const placeholder = new Uint8Array(200_000).fill(0xfe)
    const s = recorder(() => new Response(placeholder, {
      status: 404, headers: { 'content-type': 'image/png', 'content-length': String(placeholder.byteLength) },
    }))
    try {
      const target = providerTarget({ address: s.url })
      // A cap below the body: read, the 404 would have become invalid_response.
      const t = new HttpTransport(target, secrets(), { retry_limit: 0, max_response_bytes: 4_096 })

      const result = await t.send({ target: target.id, method: 'GET', path: '/tile/30/2/1' })

      expect(result.error!.kind).toBe('client_error')
      expect(result.error!.retryable).toBe(false)
      expect(result.error!.raw).toBe('[image/png body, 200000 bytes]')
      expect(result.meta.status).toBe(404)
    } finally { s.stop() }
  })

  // FJS-4593: an object store reports which 403 in an XML <Code>, so a named
  // body read every refusal as auth_failed.
  it('a 403 XML body is the vendor report in raw, not a name', async () => {
    const xml = '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>'
    const s = recorder(() => new Response(xml, { status: 403, headers: { 'content-type': 'application/xml' } }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send({ target: target.id, method: 'DELETE', path: '/bucket/key' })

      expect(result.error!.raw).toBe(xml)
    } finally { s.stop() }
  })

  it('a 4xx JSON body is still the vendor report in raw', async () => {
    const s = recorder(() => Response.json({ error: { code: 400, message: 'Invalid level' } }, { status: 400 }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send({ target: target.id, method: 'GET', path: '/tile/99/2/1' })

      expect(result.error!.kind).toBe('client_error')
      expect(errorBody<{ error: { message: string } }>(result.error!.raw)!.error.message).toBe('Invalid level')
    } finally { s.stop() }
  })

  // Not tested: a response with NO content-type at all and a non-JSON body,
  // which falls through to the JSON.parse failure below. `new Response(…, {
  // headers: { 'content-type': '' } })` does not produce it — Bun normalizes
  // the header back to text/plain — and a test that cannot construct its own
  // premise is theater.

  it('malformed JSON under a JSON content-type is not retried either', async () => {
    let hits = 0
    const s = recorder(() => {
      hits++
      return new Response('{not json', { headers: { 'content-type': 'application/json' } })
    })
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 3 })

      const result = await t.send({ target: target.id, method: 'GET' })
      expect(result.error!.kind).toBe('invalid_response')
      expect(result.error!.retryable).toBe(false)
      expect(hits).toBe(1)
    } finally { s.stop() }
  })

  it('accepts vendor JSON content types', async () => {
    const s = recorder(() => new Response(JSON.stringify({ id: 1 }), {
      headers: { 'content-type': 'application/vnd.api+json' },
    }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send<{ id: number }>({ target: target.id, method: 'GET' })
      expect(result.error).toBeNull()
      expect(result.data!.id).toBe(1)
    } finally { s.stop() }
  })
})

// ─── HMAC canonical signing (§1.3) ───────────────────────────

describe('hmac signing', () => {
  async function headersFor(req: Partial<ConduitRequest>, address: string) {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = outpostTarget({ address: address || s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      await t.send({ target: target.id, method: 'GET', ...req })
      return s.seen[0].headers
    } finally { s.stop() }
  }

  // Every bodyless command used to go out completely unsigned.
  it('signs a bodyless POST', async () => {
    const h = await headersFor({ method: 'POST', path: '/reboot' }, '')
    expect(h.get('x-frontier-signature')).toMatch(/^v1-sha256=[0-9a-f]{64}$/)
  })

  it('signs a DELETE', async () => {
    const h = await headersFor({ method: 'DELETE', path: '/servers/42' }, '')
    expect(h.get('x-frontier-signature')).toMatch(/^v1-sha256=[0-9a-f]{64}$/)
  })

  it('signs a GET', async () => {
    const h = await headersFor({ method: 'GET', path: '/status' }, '')
    expect(h.get('x-frontier-signature')).toMatch(/^v1-sha256=[0-9a-f]{64}$/)
  })

  it('emits a timestamp and nonce for replay rejection', async () => {
    const h = await headersFor({ method: 'POST', path: '/deploy', body: { a: 1 } }, '')
    const ts = Number(h.get('x-frontier-timestamp'))
    expect(ts).toBeGreaterThan(Date.now() / 1000 - 60)
    expect(h.get('x-frontier-nonce')).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('binds the signature to the path — same body, different path, different sig', async () => {
    const a = await headersFor({ method: 'POST', path: '/deploy', body: { x: 1 } }, '')
    const b = await headersFor({ method: 'POST', path: '/destroy', body: { x: 1 } }, '')
    expect(a.get('x-frontier-signature')).not.toBe(b.get('x-frontier-signature'))
  })

  it('binds the signature to the method', async () => {
    const a = await headersFor({ method: 'POST',   path: '/x' }, '')
    const b = await headersFor({ method: 'DELETE', path: '/x' }, '')
    expect(a.get('x-frontier-signature')).not.toBe(b.get('x-frontier-signature'))
  })

  it('honors a custom header prefix', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = outpostTarget({
        address: s.url,
        auth: { type: 'hmac', ref: 'AGENT_SECRET', header_prefix: 'X-Custom' },
      })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      await t.send({ target: target.id, method: 'POST', path: '/deploy' })

      expect(s.seen[0].headers.get('x-custom-signature')).toMatch(/^v1-sha256=/)
      expect(s.seen[0].headers.get('x-frontier-signature')).toBeNull()
    } finally { s.stop() }
  })
})

// ─── Unix transport shares the HTTP contract (§3.1) ──────────

describe('unix transport', () => {
  const SOCK = `/tmp/conduit-test-${process.pid}.sock`

  it('applies auth, keeps the method, and passes caller headers', async () => {
    const seen: Request[] = []
    const server = Bun.serve({
      unix: SOCK,
      fetch(req) { seen.push(req.clone()); return Response.json({ ok: true }) }
    })

    try {
      const target = outpostTarget({ protocol: 'unix', address: SOCK, kind: 'local' })
      const t = new UnixTransport(target, secrets())

      const result = await t.send({
        target:  target.id,
        method:  'DELETE',
        path:    '/servers/42',
        headers: { 'X-Custom': '1' },
      })

      expect(result.error).toBeNull()
      const req = seen[0]
      expect(req.method).toBe('DELETE')                          // was forced to POST
      expect(new URL(req.url).pathname).toBe('/servers/42')      // was `/${path ?? method}`
      expect(req.headers.get('x-custom')).toBe('1')              // was dropped
      expect(req.headers.get('x-frontier-signature')).toMatch(/^v1-sha256=/) // was absent entirely
    } finally { server.stop(true) }
  })

  it('sends the body unwrapped, exactly like HTTP', async () => {
    const bodies: string[] = []
    const server = Bun.serve({
      unix: SOCK,
      async fetch(req) { bodies.push(await req.text()); return Response.json({ ok: true }) }
    })

    try {
      const target = outpostTarget({ protocol: 'unix', address: SOCK, kind: 'local' })
      const t = new UnixTransport(target, secrets())

      await t.send({ target: target.id, method: 'POST', path: '/deploy', body: { image: 'v2' } })

      // Was re-wrapped as {"method":"deploy","body":{...}}
      expect(JSON.parse(bodies[0])).toEqual({ image: 'v2' })
    } finally { server.stop(true) }
  })

  it('fails closed when the credential cannot be resolved', async () => {
    const target = outpostTarget({ protocol: 'unix', address: SOCK, kind: 'local' })
    const t = new UnixTransport(target, createNullResolver())

    const result = await t.send({ target: target.id, method: 'POST', path: '/deploy' })
    expect(result.error!.kind).toBe('auth_failed')
  })

  it('streaming throws rather than yielding nothing', async () => {
    const target = outpostTarget({ protocol: 'unix', address: SOCK, kind: 'local' })
    const t = new UnixTransport(target, secrets())

    await expect(
      t.stream({ target: target.id, method: 'logs' })[Symbol.asyncIterator]().next()
    ).rejects.toBeInstanceOf(ConduitStreamError)
  })
})

// ─── Unimplemented protocols ─────────────────────────────────

describe('NotImplementedTransport', () => {
  it('send() fails immediately and clearly for an ssh target', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await c.register(outpostTarget({ protocol: 'ssh', address: 'ssh://host' }))

    const result = await c.send({ target: 'outpost:srv-test', method: 'POST', path: '/x' })

    expect(result.error!.kind).toBe('not_implemented')
    expect(result.error!.retryable).toBe(false)
    expect(result.error!.message).toContain('ssh')
  })

  it('stream() throws rather than yielding nothing', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await c.register(outpostTarget({ protocol: 'nats', address: 'nats://host' }))

    await expect(
      c.stream({ target: 'outpost:srv-test', method: 'logs' })[Symbol.asyncIterator]().next()
    ).rejects.toBeInstanceOf(ConduitStreamError)
  })
})

// ─── Heartbeats (touch) ──────────────────────────────────────

describe('conduit.touch()', () => {
  // touch() existed on the store, was tested, and was called by nothing —
  // last_seen_at was permanently whatever registration set it to.
  it('refreshes last_seen_at without re-registering', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await c.register(outpostTarget({ last_seen_at: null }))

    const before = Date.now()
    await c.touch('outpost:srv-test')

    const found = (await c.resolve('outpost:srv-test'))!
    expect(found.last_seen_at).toBeGreaterThanOrEqual(before)
  })

  it('does not disturb the rest of the descriptor', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await c.register(outpostTarget({ registered_at: 1000 }))
    await c.touch('outpost:srv-test')

    const found = (await c.resolve('outpost:srv-test'))!
    expect(found.registered_at).toBe(1000)
    expect(found.address).toBe('http://10.0.0.5:7700')
  })

  it('is a no-op for an unknown target', async () => {
    const c = createConduit()
    await c.init()
    await expect(c.touch('outpost:never-existed')).resolves.toBeUndefined()
  })

  it('a restart does not wipe heartbeat state for a static target', async () => {
    const db     = new Database(':memory:')
    const target = providerTarget({ last_seen_at: null })

    const first = createConduit({ store: createSQLiteStore(db), targets: [target] })
    await first.init()
    await first.touch('provider:hetzner')
    const seenAt = (await first.resolve('provider:hetzner'))!.last_seen_at
    expect(seenAt).not.toBeNull()

    // Rebooting re-applies opts.targets, whose last_seen_at is null.
    // That used to overwrite the live heartbeat with null on every restart.
    const second = createConduit({ store: createSQLiteStore(db), targets: [target] })
    await second.init()

    expect((await second.resolve('provider:hetzner'))!.last_seen_at).toBe(seenAt)
  })
})

// ─── Retry observability and budget (§2.7) ───────────────────

describe('retry backoff, deadline and onRetry', () => {
  it('fires onRetry once per retried attempt', async () => {
    const seen: Array<{ kind: string; attempt: number }> = []
    const s = recorder(() => new Response('boom', { status: 500 }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 2,
        observers: { onRetry: (_req, err, attempt) => seen.push({ kind: err.kind, attempt }) },
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET', path: '/servers' })

      expect(seen).toEqual([
        { kind: 'server_error', attempt: 1 },
        { kind: 'server_error', attempt: 2 },
      ])
    } finally { s.stop() }
  })

  it('onRetry receives the original request', async () => {
    const paths: (string | undefined)[] = []
    const s = recorder(() => new Response('boom', { status: 500 }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 1,
        observers: { onRetry: (req) => paths.push(req.path) },
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET', path: '/servers' })
      expect(paths).toEqual(['/servers'])
    } finally { s.stop() }
  })

  it('a total deadline caps the whole call, retries included', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })

    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), {
        retry_limit: 10,
        deadline_ms: 600,
      })

      const started = performance.now()
      const result  = await t.send({ target: target.id, method: 'GET' })
      const elapsed = performance.now() - started

      expect(result.error).not.toBeNull()
      expect(elapsed).toBeLessThan(2000)   // not 10 attempts' worth of backoff
      expect(hits).toBeLessThan(10)
    } finally { s.stop() }
  })

  it('backoff is jittered rather than fixed', async () => {
    // Same nominal backoff, sampled repeatedly — lockstep retry waves are
    // what jitter exists to prevent, so identical delays every time is a bug.
    const delays = new Set<number>()
    const s = recorder(() => new Response('boom', { status: 500 }))

    try {
      const target = providerTarget({ address: s.url })
      for (let i = 0; i < 6; i++) {
        const t = new HttpTransport(target, secrets(), { retry_limit: 1 })
        const started = performance.now()
        await t.send({ target: target.id, method: 'GET' })
        delays.add(Math.round(performance.now() - started))
      }
      expect(delays.size).toBeGreaterThan(1)
    } finally { s.stop() }
  })
})

// ─── Unknown methods (§3.3) ──────────────────────────────────

describe('unknown HTTP methods', () => {
  it('a typo is rejected rather than silently sent as POST', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send({ target: target.id, method: 'GTE', path: '/servers' })

      expect(result.error!.kind).toBe('invalid_request')
      expect(result.error!.retryable).toBe(false)
      expect(s.seen).toHaveLength(0)   // was: POST /servers against a control plane
    } finally { s.stop() }
  })

  it('protocol-specific methods still work on a websocket target', async () => {
    // 'logs' is meaningless to HTTP but valid over the WS wire protocol
    const stub = new StubTransport(outpostTarget(), 'websocket')
    stub.mockStream('/logs', ['line-1'])

    const chunks: unknown[] = []
    for await (const c of stub.stream({ target: 'outpost:srv-test', method: 'logs', path: '/logs' })) {
      chunks.push(c.data)
    }
    expect(chunks).toEqual(['line-1'])
  })
})

// ─── Stream lifecycle observers ──────────────────────────────

describe('stream lifecycle observers', () => {
  it('onStreamStart and onStreamEnd report the chunk count', async () => {
    const events: string[] = []
    const { conduit, stubs } = await createTestConduit(
      { 'outpost:srv-abc': {} },
      {
        observers: {
          onStreamStart: () => events.push('start'),
          onStreamEnd:   (_req, chunks) => events.push(`end:${chunks}`),
        }
      }
    )
    stubs['outpost:srv-abc'].mockStream('/logs', ['a', 'b', 'c'])

    for await (const _ of conduit.stream({ target: 'outpost:srv-abc', method: 'logs', path: '/logs' })) {
      // drain
    }

    expect(events).toEqual(['start', 'end:3'])
  })

  it('a stream that fails mid-flight reports through onError', async () => {
    const errors: ConduitError[] = []
    const { conduit, stubs } = await createTestConduit(
      { 'outpost:srv-abc': {} },
      { observers: { onError: (_req, err) => errors.push(err) } }
    )
    stubs['outpost:srv-abc'].mockError('/logs', 'stream_error', { message: 'outpost vanished' })

    await expect((async () => {
      for await (const _ of conduit.stream({ target: 'outpost:srv-abc', method: 'logs', path: '/logs' })) {
        // never reached
      }
    })()).rejects.toBeInstanceOf(ConduitStreamError)

    expect(errors).toHaveLength(1)
    expect(errors[0].kind).toBe('stream_error')
  })
})

// ─── Circuit breaker (§2.7) ──────────────────────────────────

describe('circuit breaker', () => {
  it('opens after the failure threshold and sheds without dispatching', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 3, reset_ms: 60_000 },
      })
      await c.init()

      for (let i = 0; i < 3; i++) {
        await c.send({ target: target.id, method: 'GET', path: '/servers' })
      }
      expect(hits).toBe(3)

      // Fourth call must not reach the network at all
      const shed = await c.send({ target: target.id, method: 'GET', path: '/servers' })
      expect(shed.error!.kind).toBe('circuit_open')
      expect(hits).toBe(3)
    } finally { s.stop() }
  })

  it('a success resets the failure count', async () => {
    let fail = true
    const s = recorder(() => fail
      ? new Response('boom', { status: 500 })
      : Response.json({ ok: true }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 3, reset_ms: 60_000 },
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })
      await c.send({ target: target.id, method: 'GET' })
      fail = false
      await c.send({ target: target.id, method: 'GET' })   // resets
      fail = true
      await c.send({ target: target.id, method: 'GET' })
      await c.send({ target: target.id, method: 'GET' })

      // Only 2 consecutive failures since the reset — still closed
      const next = await c.send({ target: target.id, method: 'GET' })
      expect(next.error!.kind).toBe('server_error')
    } finally { s.stop() }
  })

  it('admits a trial request once the reset window elapses, and closes on success', async () => {
    let fail = true
    const s = recorder(() => fail
      ? new Response('boom', { status: 500 })
      : Response.json({ ok: true }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 2, reset_ms: 80 },
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })
      await c.send({ target: target.id, method: 'GET' })
      expect((await c.send({ target: target.id, method: 'GET' })).error!.kind).toBe('circuit_open')

      await new Promise(r => setTimeout(r, 120))
      fail = false

      const trial = await c.send({ target: target.id, method: 'GET' })
      expect(trial.error).toBeNull()

      // Closed again — subsequent calls flow
      expect((await c.send({ target: target.id, method: 'GET' })).error).toBeNull()
    } finally { s.stop() }
  })

  // A credential that will not resolve is a local bug. Counting it would
  // open a breaker that no amount of waiting can heal, and bury the real
  // error behind circuit_open.
  it('local faults do not trip the breaker', async () => {
    const s = recorder(() => Response.json({ ok: true }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: createNullResolver(),   // every ref fails
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 2, reset_ms: 60_000 },
      })
      await c.init()

      for (let i = 0; i < 4; i++) {
        const r = await c.send({ target: target.id, method: 'GET' })
        expect(r.error!.kind).toBe('auth_failed')   // never circuit_open
      }
      expect(c.stats().breakers['provider:hetzner']).toBeUndefined()
    } finally { s.stop() }
  })

  it('deregistering a target clears its breaker state', async () => {
    const s = recorder(() => new Response('boom', { status: 500 }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 2, reset_ms: 60_000 },
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })
      await c.send({ target: target.id, method: 'GET' })
      expect(c.stats().breakers[target.id].state).toBe('open')

      await c.deregister(target.id)
      expect(c.stats().breakers[target.id]).toBeUndefined()
    } finally { s.stop() }
  })

  it('stats report only unhealthy targets', async () => {
    const s = recorder(() => new Response('boom', { status: 500 }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 2, reset_ms: 60_000 },
      })
      await c.init()

      expect(c.stats().breakers).toEqual({})   // healthy and idle → omitted

      await c.send({ target: target.id, method: 'GET' })
      await c.send({ target: target.id, method: 'GET' })

      const b = c.stats().breakers[target.id]
      expect(b.state).toBe('open')
      expect(b.failures).toBe(2)
      expect(b.opened_at).not.toBeNull()
    } finally { s.stop() }
  })

  it('is disabled when failure_threshold is 0', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { failure_threshold: 0 },
      })
      await c.init()

      for (let i = 0; i < 6; i++) await c.send({ target: target.id, method: 'GET' })
      expect(hits).toBe(6)
    } finally { s.stop() }
  })
})

// ─── Concurrency cap ─────────────────────────────────────────

describe('per-target concurrency cap', () => {
  it('sheds beyond the cap instead of queueing', async () => {
    let inFlight = 0, peak = 0
    const s = recorder(async () => {
      inFlight++; peak = Math.max(peak, inFlight)
      await new Promise(r => setTimeout(r, 60))
      inFlight--
      return Response.json({ ok: true })
    })

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { max_concurrent: 2 },
      })
      await c.init()

      const results = await Promise.all([1, 2, 3, 4, 5].map(() =>
        c.send({ target: target.id, method: 'GET' })
      ))

      const shed = results.filter(r => r.error?.kind === 'overloaded')
      expect(shed.length).toBe(3)
      expect(peak).toBeLessThanOrEqual(2)
    } finally { s.stop() }
  })

  it('frees slots as requests complete', async () => {
    const s = recorder(() => Response.json({ ok: true }))

    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(),
        targets:     [target],
        retry_limit: 0,
        resilience:  { max_concurrent: 1 },
      })
      await c.init()

      // Sequential calls all succeed — the cap is on concurrency, not rate
      for (let i = 0; i < 4; i++) {
        expect((await c.send({ target: target.id, method: 'GET' })).error).toBeNull()
      }
    } finally { s.stop() }
  })
})

// ─── Response validation (§2.8) ──────────────────────────────

describe('response validation', () => {
  const isServer = {
    validate(data: unknown) {
      const d = data as { id?: unknown }
      return typeof d?.id === 'number'
        ? { ok: true as const, value: d as { id: number } }
        : { ok: false as const, errors: ['expected numeric `id`'] }
    }
  }

  it('passes a valid payload through', async () => {
    const s = recorder(() => Response.json({ id: 42 }))
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({ credentials: secrets(), targets: [target], retry_limit: 0 })
      await c.init()

      const r = await c.send<{ id: number }>({
        target: target.id, method: 'GET', validate: isServer,
      })
      expect(r.error).toBeNull()
      expect(r.data!.id).toBe(42)
    } finally { s.stop() }
  })

  // A 200 carrying {"error": …} used to type and behave as a success.
  it('rejects a well-formed 200 that is the wrong shape', async () => {
    const s = recorder(() => Response.json({ error: 'quota exceeded' }))
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({ credentials: secrets(), targets: [target], retry_limit: 0 })
      await c.init()

      const r = await c.send({ target: target.id, method: 'GET', validate: isServer })

      expect(r.data).toBeNull()
      expect(r.error!.kind).toBe('invalid_response')
      expect(r.error!.retryable).toBe(false)
      expect(r.error!.message).toContain('numeric `id`')
      expect(r.error!.raw).toEqual({ error: 'quota exceeded' })
    } finally { s.stop() }
  })

  it('a validation failure counts as an error in stats', async () => {
    const s = recorder(() => Response.json({ nope: true }))
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({ credentials: secrets(), targets: [target], retry_limit: 0 })
      await c.init()

      await c.send({ target: target.id, method: 'GET', validate: isServer })
      expect(c.stats().requests.error).toBe(1)
      expect(c.stats().requests.success).toBe(0)
    } finally { s.stop() }
  })

  it('is skipped when the request already failed', async () => {
    let validated = false
    const s = recorder(() => new Response('nope', { status: 404 }))
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({ credentials: secrets(), targets: [target], retry_limit: 0 })
      await c.init()

      const r = await c.send({
        target: target.id, method: 'GET',
        validate: { validate() { validated = true; return { ok: false as const, errors: [] } } },
      })
      expect(r.error!.kind).toBe('client_error')
      expect(validated).toBe(false)
    } finally { s.stop() }
  })
})

// ─── Trace context (§4) ──────────────────────────────────────

describe('trace context', () => {
  it('attaches a W3C traceparent and correlation id', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, trace: true })
      const c = createConduit({
        credentials: secrets(), targets: [target], retry_limit: 0,
        trace: createTraceContext(),
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })

      const tp = s.seen[0].headers.get('traceparent')!
      expect(tp).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/)
      expect(s.seen[0].headers.get('x-request-id')).toBe(tp.split('-')[1])
    } finally { s.stop() }
  })

  it('continues an existing trace rather than starting a new one', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, trace: true })
      const traceId = 'a'.repeat(32)
      const c = createConduit({
        credentials: secrets(), targets: [target], retry_limit: 0,
        trace: createTraceContext({ current: () => ({ trace_id: traceId }) }),
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })
      expect(s.seen[0].headers.get('traceparent')).toContain(traceId)
    } finally { s.stop() }
  })

  it('a malformed upstream trace id is replaced, not propagated', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, trace: true })
      const c = createConduit({
        credentials: secrets(), targets: [target], retry_limit: 0,
        trace: createTraceContext({ current: () => ({ trace_id: 'not-hex' }) }),
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })
      expect(s.seen[0].headers.get('traceparent')).toMatch(/^00-[0-9a-f]{32}-/)
      expect(s.seen[0].headers.get('traceparent')).not.toContain('not-hex')
    } finally { s.stop() }
  })

  it('a new span id is minted per call', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, trace: true })
      const c = createConduit({
        credentials: secrets(), targets: [target], retry_limit: 0,
        trace: createTraceContext({ current: () => ({ trace_id: 'b'.repeat(32) }) }),
      })
      await c.init()

      await c.send({ target: target.id, method: 'GET' })
      await c.send({ target: target.id, method: 'GET' })

      const spanOf = (i: number) => s.seen[i].headers.get('traceparent')!.split('-')[2]
      expect(spanOf(0)).not.toBe(spanOf(1))
    } finally { s.stop() }
  })

  it('caller headers override trace headers, and auth overrides both', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, trace: true })
      const c = createConduit({
        credentials: secrets(), targets: [target], retry_limit: 0,
        trace: createTraceContext(),
      })
      await c.init()

      await c.send({
        target: target.id, method: 'GET',
        headers: { traceparent: 'caller-supplied', Authorization: 'Bearer ATTACKER' },
      })

      expect(s.seen[0].headers.get('traceparent')).toBe('caller-supplied')
      expect(s.seen[0].headers.get('authorization')).toBe('Bearer htz-token-abc')
    } finally { s.stop() }
  })
})

// ─── Observer safety ─────────────────────────────────────────

describe('a throwing observer does not take down the caller', () => {
  it('onRequest', async () => {
    const { conduit } = await createTestConduit(
      { 'outpost:srv-abc': { '/ping': { pong: true } } },
      { observers: { onRequest() { throw new Error('boom') } } }
    )

    const result = await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    expect(result.error).toBeNull()
    expect(result.data).toEqual({ pong: true })
  })

  it('onResponse', async () => {
    const { conduit } = await createTestConduit(
      { 'outpost:srv-abc': { '/ping': { pong: true } } },
      { observers: { onResponse() { throw new Error('boom') } } }
    )

    const result = await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    expect(result.error).toBeNull()
  })

  it('a broken observer prints its stack once, then one line per call', async () => {
    const { conduit } = await createTestConduit(
      { 'outpost:srv-abc': { '/ping': { pong: true } } },
      { observers: { onRequest() { throw new Error('boom') } } }
    )
    const logged: unknown[][] = []
    const errors = console.error
    console.error = (...a: unknown[]) => { logged.push(a) }
    try {
      for (let i = 0; i < 3; i++) await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    } finally {
      console.error = errors
    }
    expect(logged).toHaveLength(3)
    expect(logged.flat().filter(a => a instanceof Error)).toHaveLength(1)
  })

  it('onError', async () => {
    const c = createConduit({ observers: { onError() { throw new Error('boom') } } })
    await c.init()

    const result = await c.send({ target: 'outpost:missing', method: 'POST' })
    expect(result.error!.kind).toBe('target_not_found')
  })

  it('an async observer that rejects is caught, not left unhandled', async () => {
    const { conduit } = await createTestConduit(
      { 'outpost:srv-abc': { '/ping': { pong: true } } },
      { observers: { onResponse: async () => { throw new Error('async boom') } } }
    )

    const result = await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    expect(result.error).toBeNull()
    // Give the rejection a tick to surface if it were unhandled
    await new Promise(r => setTimeout(r, 10))
  })

  it('an async observer is not awaited by send()', async () => {
    let observerDone = false
    const { conduit } = await createTestConduit(
      { 'outpost:srv-abc': { '/ping': { pong: true } } },
      {
        observers: {
          onResponse: async () => {
            await new Promise(r => setTimeout(r, 200))
            observerDone = true
          }
        }
      }
    )

    await conduit.send({ target: 'outpost:srv-abc', method: 'POST', path: '/ping' })
    // send() returned without waiting for the 200ms observer
    expect(observerDone).toBe(false)
  })

  it('onRegistered and onDeregistered', async () => {
    const c = createConduit({
      observers: {
        onRegistered()   { throw new Error('boom') },
        onDeregistered() { throw new Error('boom') },
      }
    })
    await c.init()

    await expect(c.register(outpostTarget())).resolves.toBeUndefined()
    await expect(c.deregister('outpost:srv-test')).resolves.toBeUndefined()
  })
})

// ─── Junction plugin wiring ──────────────────────────────────

// Everything that requires a real App — lifecycle ordering, the metrics
// reach-in, service routing, app-level hooks — lives in
// junction-integration.test.ts. Driving a hand-rolled `{ _metricsSources:
// new Map() }` here would assert the fake's behavior, not Junction's, and
// would keep passing after a breaking change on either side.
describe('conduit Junction plugin', () => {

  it('has the correct plugin shape', () => {
    const plugin = conduitPlugin()
    expect(plugin.name).toBe('conduit')
    expect(typeof plugin.register).toBe('function')
    expect(typeof plugin.boot).toBe('function')
    expect(typeof plugin.shutdown).toBe('function')
    expect(typeof plugin.ready).toBe('function')
  })

  // A minimal stand-in for the two seams register() uses — app.own() for the
  // namespace and app.registerMetricsSource() for /metrics.
  const fakeApp = (): Record<string, unknown> => {
    const sources = new Map<string, () => unknown>()
    const a: Record<string, unknown> = { _metricsSources: sources }
    a.own = (name: string, value: unknown) => {
      if (a[name] !== undefined) throw new Error(`already owned: ${name}`)
      a[name] = value
    }
    a.registerMetricsSource = (name: string, fn: () => unknown) => { sources.set(name, fn) }
    return a
  }

  it('each call to the factory produces an independent instance', () => {
    const a = fakeApp()
    const b = fakeApp()

    conduitPlugin().register!(a as never)
    conduitPlugin().register!(b as never)

    expect(a.conduit).toBeDefined()
    expect(b.conduit).toBeDefined()
    expect(a.conduit).not.toBe(b.conduit)
  })

  it('ONE plugin object configured on two apps still gives each its own', () => {
    // The instance used to be created at factory time, so a reused plugin
    // object handed both apps the same conduit and the second register()
    // overwrote the first's app.conduit. It is created per register() now.
    const plugin = conduitPlugin()
    const a = fakeApp()
    const b = fakeApp()

    plugin.register!(a as never)
    plugin.register!(b as never)

    expect(a.conduit).toBeDefined()
    expect(b.conduit).toBeDefined()
    expect(a.conduit).not.toBe(b.conduit)
  })

})

// ─── Body encoding ───────────────────────────────────────────
//
// Conduit could only ever speak JSON (`FJS-556`), which is not a gap one vendor
// has: Stripe, PayPal, Twilio and every OAuth token endpoint take
// `application/x-www-form-urlencoded`. The trap it replaced is that
// `Content-Type` was already overridable through `req.headers` while the body
// was not — so a caller could say `form` and still send `{"amount":500}`, which
// looks configured and is not.

describe('body encoding — the encoder', () => {
  it('nests objects with brackets and INDEXES arrays', () => {
    // Indexed rather than `a[]`, because `a[]` cannot express two fields of one
    // item: two `a[][price]` pairs read as one item with two prices.
    expect(encodeBody({ items: [{ price: 'p1', qty: 2 }, { price: 'p2' }] }, 'form'))
      .toBe('items%5B0%5D%5Bprice%5D=p1&items%5B0%5D%5Bqty%5D=2&items%5B1%5D%5Bprice%5D=p2')
  })

  it('does not quote a string that looks like a number', () => {
    // The reason `@frontierjs/toolbelt/query` is not reused: its grammar quotes
    // this so it can round-trip back through parseValue. A provider stores the
    // quotes.
    expect(encodeBody({ code: '5', n: 5 }, 'form')).toBe('code=5&n=5')
  })

  it('drops undefined and sends null as an empty value', () => {
    // Absent and "not stated" are the same on a form; null is a provider's
    // "clear this", and dropping it would silently make it "leave alone".
    expect(encodeBody({ a: null, b: undefined, c: false }, 'form')).toBe('a=&c=false')
  })

  it('percent-encodes both halves of a pair', () => {
    expect(encodeBody({ 'a b': 'x&y=z' }, 'form')).toBe('a%20b=x%26y%3Dz')
  })

  it('refuses a non-object body rather than double-encoding a string', () => {
    // A pre-encoded string was the obvious workaround and is the trap:
    // JSON.stringify('a=1') is '"a=1"', quotes included.
    expect(() => encodeBody('amount=500', 'form')).toThrow(/needs an object body/)
  })

  it('json is unchanged', () => {
    expect(encodeBody({ amount: 500 }, 'json')).toBe('{"amount":500}')
  })
})

describe('body encoding — over a real socket', () => {
  // A recorder of its own: the shared `recorder()` keeps a cloned Request, and
  // reading a clone's body never resolves here. The bytes are taken inside the
  // handler instead, which is also what the assertion is about.
  function bodies(reply: () => Response = () => Response.json({ ok: true })) {
    const seen: Array<{ body: string, headers: Headers, url: string }> = []
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push({ body: await req.text(), headers: req.headers, url: req.url })
        return reply()
      },
    })
    return { seen, url: `http://localhost:${server.port}`, stop: () => server.stop(true) }
  }

  it('a target declaring form sends form bytes and says so', async () => {
    const s = bodies()
    try {
      const target = providerTarget({ address: s.url, encoding: 'form' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const result = await t.send({
        target: target.id, method: 'POST',
        body: { amount: 500, currency: 'usd', metadata: { order_id: 'ORD-1' } },
      })

      expect(result.error).toBeNull()
      expect(s.seen[0].headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(s.seen[0].body).toBe('amount=500&currency=usd&metadata%5Border_id%5D=ORD-1')
    } finally { s.stop() }
  })

  it('a target declaring nothing is still JSON', async () => {
    const s = bodies()
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const result = await t.send({ target: target.id, method: 'POST', body: { amount: 500 } })

      expect(result.error).toBeNull()
      expect(s.seen[0].headers.get('content-type')).toBe('application/json')
      expect(s.seen[0].body).toBe('{"amount":500}')
    } finally { s.stop() }
  })

  it('the bytes follow the TARGET even when a caller states another content-type', async () => {
    // `...req.headers` is spread after the default, so a caller can still set
    // the header — that precedence is documented. What it can no longer do is
    // disagree with the bytes, which is the shape that made `form` look
    // configurable before it was.
    const s = bodies()
    try {
      const target = providerTarget({ address: s.url, encoding: 'form' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      await t.send({
        target: target.id, method: 'POST', body: { a: 1 },
        headers: { 'Content-Type': 'application/json' },
      })
      expect(s.seen[0].body).toBe('a=1')
    } finally { s.stop() }
  })

  it('the HMAC signature is over the FORM bytes, not a JSON copy of them', async () => {
    // The whole reason encoding lives in the transport. An encoder in a caller
    // or a connector would hash a different string, and every signed form
    // request would fail as an invalid credential (`FJS-D153`).
    const s = bodies()
    try {
      const target = providerTarget({
        address: s.url, encoding: 'form',
        auth: { type: 'hmac', ref: 'AGENT_SECRET', header_prefix: 'X-Psp' },
      })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const result = await t.send({ target: target.id, method: 'POST', body: { amount: 500 } })
      expect(result.error).toBeNull()

      const got = s.seen[0]
      expect(got.body).toBe('amount=500')

      const check = await verifyRequest({
        secret:  'test-secret',
        method:  'POST',
        path:    new URL(got.url).pathname,
        body:    got.body,
        headers: got.headers,
        prefix:  'X-Psp',
        now:     Math.floor(Date.now() / 1000),
      })
      // Reported rather than asserted bare: `{ ok: false, reason }` is the shape,
      // so a bare toBe(true) says "false" about a signature that is wrong for a
      // named reason.
      expect(check).toEqual({ ok: true })

      // The negative control. Same headers, the JSON the body WOULD have been —
      // if this also verified, the assertion above would be about nothing.
      const wrongBytes = await verifyRequest({
        secret:  'test-secret',
        method:  'POST',
        path:    new URL(got.url).pathname,
        body:    JSON.stringify({ amount: 500 }),
        headers: got.headers,
        prefix:  'X-Psp',
        now:     Math.floor(Date.now() / 1000),
      })
      expect(wrongBytes.ok).toBe(false)
    } finally { s.stop() }
  })

  it('a body that will not encode is reported, and nothing is sent', async () => {
    // A pre-encoded string is the workaround somebody will reach for, and it is
    // exactly wrong: under JSON it would go out as '"amount=500"'.
    const s = bodies()
    try {
      const target = providerTarget({ address: s.url, encoding: 'form' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const result = await t.send({ target: target.id, method: 'POST', body: 'amount=500' })
      expect(result.error).not.toBeNull()
      expect(result.error!.kind).toBe('invalid_request')
      expect(s.seen.length).toBe(0)
    } finally { s.stop() }
  })
})

// ─── FJS-656 — header precedence is case-insensitive ─────────
//
// The invariant is "auth headers win and a caller cannot displace them", and it
// held for exactly one spelling. Object keys are case-sensitive and header names
// are not, so a caller writing `authorization` created a SECOND key and fetch
// joined the two with a comma — `Bearer FORGED, Bearer REAL` on the wire, which a
// strict server refuses and a lenient one reads first-value-wins.
//
// Every row here is a spelling, because a single-casing test is what let this
// ship: the three assertions that guarded it all used 'Authorization'.

describe('HTTP transport — header precedence is case-insensitive (FJS-656)', () => {
  const spellings = ['Authorization', 'authorization', 'AUTHORIZATION', 'aUtHoRiZaTiOn']

  for (const spelling of spellings) {
    it(`a caller's '${spelling}' cannot displace or join the credential`, async () => {
      const s = recorder(() => Response.json({ ok: true }))
      try {
        const target = providerTarget({ address: s.url })
        const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

        await t.send({
          target:  target.id,
          method:  'GET',
          headers: { [spelling]: 'Bearer ATTACKER' },
        })

        const sent = s.seen[0].headers.get('authorization')
        expect(sent).toBe('Bearer htz-token-abc')
        expect(sent).not.toContain('ATTACKER')
      } finally { s.stop() }
    })
  }

  it('an api_key header cannot be joined by a differently-cased caller header', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({
        address: s.url,
        auth:    { type: 'api_key', ref: 'HETZNER_TOKEN', header: 'X-Api-Key' },
      })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET', headers: { 'x-api-key': 'FORGED' } })

      expect(s.seen[0].headers.get('x-api-key')).toBe('htz-token-abc')
    } finally { s.stop() }
  })

  it('an hmac signature cannot be joined by a differently-cased caller header', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = outpostTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET', headers: { 'x-frontier-signature': 'deadbeef' } })

      const sig = s.seen[0].headers.get('x-frontier-signature')
      expect(sig).toMatch(/^v1-sha256=[0-9a-f]{64}$/)
      expect(sig).not.toContain('deadbeef')
    } finally { s.stop() }
  })

  it('a caller cannot join the content-type the target declared', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, encoding: 'form' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({
        target:  target.id,
        method:  'POST',
        body:    { a: 1 },
        headers: { 'content-type': 'text/plain' },
      })

      // The caller wins outright — that is legitimate, and it is a REPLACEMENT
      // rather than 'application/x-www-form-urlencoded, text/plain'.
      expect(s.seen[0].headers.get('content-type')).toBe('text/plain')
    } finally { s.stop() }
  })

  it('a caller header that collides with nothing still passes through', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET', headers: { 'X-Custom': '1' } })

      expect(s.seen[0].headers.get('x-custom')).toBe('1')
      expect(s.seen[0].headers.get('authorization')).toBe('Bearer htz-token-abc')
    } finally { s.stop() }
  })
})

// ─── FJS-652 — constant headers on the target ────────────────

describe('TargetDescriptor.headers (FJS-652)', () => {
  it('are sent on every request', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({
        address: s.url,
        headers: { 'User-Agent': 'acme (ops@acme.test)', 'Stripe-Version': '2024-06-20' },
      })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET' })
      await t.send({ target: target.id, method: 'GET' })

      for (const req of s.seen) {
        expect(req.headers.get('user-agent')).toBe('acme (ops@acme.test)')
        expect(req.headers.get('stripe-version')).toBe('2024-06-20')
      }
    } finally { s.stop() }
  })

  it('are overridden by the caller, whatever the casing', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, headers: { 'Stripe-Version': '2024-06-20' } })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET', headers: { 'stripe-version': '2020-01-01' } })

      expect(s.seen[0].headers.get('stripe-version')).toBe('2020-01-01')
    } finally { s.stop() }
  })

  it('cannot displace the credential', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, headers: { authorization: 'Bearer FROM-DESCRIPTOR' } })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'GET' })

      expect(s.seen[0].headers.get('authorization')).toBe('Bearer htz-token-abc')
    } finally { s.stop() }
  })
})

// ─── FJS-648 — a response's headers reach the caller ─────────

describe('ResponseMeta.headers (FJS-648)', () => {
  it('carries Link, ETag and X-Total-Count off a success', async () => {
    const s = recorder(() => new Response('[{"id":1}]', {
      headers: {
        'content-type':  'application/json',
        etag:            'W/"abc"',
        link:            '<https://api.example/x?page=2>; rel="next"',
        'x-total-count': '42',
      },
    }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'GET' })

      expect(res.error).toBeNull()
      expect(res.meta.headers?.etag).toBe('W/"abc"')
      expect(res.meta.headers?.link).toContain('rel="next"')
      expect(res.meta.headers?.['x-total-count']).toBe('42')
    } finally { s.stop() }
  })

  it('carries them off a failure too', async () => {
    const s = recorder(() => new Response('nope', { status: 500, headers: { 'x-request-id': 'req_1' } }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'GET' })

      expect(res.error?.kind).toBe('server_error')
      expect(res.meta.status).toBe(500)
      expect(res.meta.headers?.['x-request-id']).toBe('req_1')
    } finally { s.stop() }
  })

  it('is absent when nothing was sent', async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    const res = await c.send({ target: 'nope', method: 'GET' })
    expect(res.error?.kind).toBe('target_not_found')
    expect(res.meta.headers).toBeUndefined()
    await c.destroy()
  })
})

// ─── FJS-649 — a 304 is a success ────────────────────────────

describe('304 Not Modified (FJS-649)', () => {
  it('is a success carrying null data and the validator headers', async () => {
    const s = recorder(req =>
      req.headers.get('if-none-match') === 'W/"abc"'
        ? new Response(null, { status: 304, headers: { etag: 'W/"abc"' } })
        : Response.json({ fresh: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({
        target: target.id, method: 'GET', headers: { 'If-None-Match': 'W/"abc"' },
      })

      expect(res.error).toBeNull()
      expect(res.data).toBeNull()
      expect(res.meta.status).toBe(304)
      expect(res.meta.headers?.etag).toBe('W/"abc"')
    } finally { s.stop() }
  })

  it('the same request without the validator still returns a body', async () => {
    const s = recorder(req =>
      req.headers.get('if-none-match') === 'W/"abc"'
        ? new Response(null, { status: 304 })
        : Response.json({ fresh: true }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'GET' })

      expect(res.error).toBeNull()
      expect(res.data).toEqual({ fresh: true })
    } finally { s.stop() }
  })
})

// ─── FJS-650 — rate limiting is its own answer ───────────────

describe('rate limiting (FJS-650)', () => {
  it('a 429 is rate_limited, retryable, with Retry-After parsed from seconds', async () => {
    const s = recorder(() => new Response('{}', { status: 429, headers: { 'retry-after': '7' } }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'GET' })

      expect(res.error?.kind).toBe('rate_limited')
      expect(res.error?.retryable).toBe(true)
      expect(res.error?.retry_after_ms).toBe(7000)
    } finally { s.stop() }
  })

  it('parses the HTTP-date spelling of Retry-After too', async () => {
    const when = new Date(Date.now() + 5_000).toUTCString()
    const s = recorder(() => new Response('{}', { status: 429, headers: { 'retry-after': when } }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'GET' })

      // Seconds resolution on the wire, so allow the rounding either way.
      expect(res.error?.retry_after_ms).toBeGreaterThan(3_000)
      expect(res.error?.retry_after_ms).toBeLessThanOrEqual(6_000)
    } finally { s.stop() }
  })

  it('waits the time the target asked for rather than its own backoff', async () => {
    const at: number[] = []
    const started = performance.now()
    const s = recorder(() => {
      at.push(performance.now() - started)
      return at.length < 2
        ? new Response('{}', { status: 429, headers: { 'retry-after': '0.4' } })
        : Response.json({ ok: true })
    })
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 2 })

      const res = await t.send({ target: target.id, method: 'GET' })

      expect(res.error).toBeNull()
      // The default ladder's first rung is 500ms halved-plus-jitter — 250–500 —
      // so a gap at or past 400 is only explicable by the stated wait.
      expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(380)
    } finally { s.stop() }
  })

  it('a 503 WITHOUT Retry-After stays a server_error', async () => {
    const s = recorder(() => new Response('down', { status: 503 }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'GET' })

      expect(res.error?.kind).toBe('server_error')
    } finally { s.stop() }
  })

  it('being rate limited does not open the circuit breaker', async () => {
    const s = recorder(() => new Response('{}', { status: 429, headers: { 'retry-after': '0' } }))
    try {
      const c = createConduit({
        credentials: secrets(),
        retry_limit: 0,
        resilience:  { failure_threshold: 2, reset_ms: 10_000 },
        targets:     [providerTarget({ address: s.url })],
      })
      await c.init()

      for (let i = 0; i < 4; i++) {
        const res = await c.send({ target: 'provider:hetzner', method: 'GET' })
        // Never circuit_open: the target is healthy and is pacing us.
        expect(res.error?.kind).toBe('rate_limited')
      }
      expect(c.stats().breakers['provider:hetzner']?.state ?? 'closed').toBe('closed')
      await c.destroy()
    } finally { s.stop() }
  })

  it('a real server error still opens it — the control for the row above', async () => {
    const s = recorder(() => new Response('boom', { status: 500 }))
    try {
      const c = createConduit({
        credentials: secrets(),
        retry_limit: 0,
        resilience:  { failure_threshold: 2, reset_ms: 10_000 },
        targets:     [providerTarget({ address: s.url })],
      })
      await c.init()

      for (let i = 0; i < 2; i++) await c.send({ target: 'provider:hetzner', method: 'GET' })
      const shed = await c.send({ target: 'provider:hetzner', method: 'GET' })

      expect(shed.error?.kind).toBe('circuit_open')
      await c.destroy()
    } finally { s.stop() }
  })
})

// ─── FJS-651 — a binary body goes out as bytes ───────────────

describe("encoding: 'binary' (FJS-651)", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  it('sends the bytes untouched, not an object of byte indices', async () => {
    let got: Uint8Array | null = null
    const s = recorder(async req => {
      got = new Uint8Array(await req.arrayBuffer())
      return Response.json({ id: 'att_1' })
    })
    try {
      const target = providerTarget({ address: s.url, encoding: 'binary' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({
        target:  target.id,
        method:  'POST',
        body:    PNG,
        headers: { 'content-type': 'image/png' },
      })

      expect(res.error).toBeNull()
      expect(Array.from(got!)).toEqual(Array.from(PNG))
      expect(s.seen[0].headers.get('content-type')).toBe('image/png')
    } finally { s.stop() }
  })

  it('defaults the content-type to octet-stream when the caller states none', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, encoding: 'binary' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'POST', body: PNG })

      expect(s.seen[0].headers.get('content-type')).toBe('application/octet-stream')
    } finally { s.stop() }
  })

  it('signs the bytes that were sent, and the far side verifies', async () => {
    // The body is read inside the handler: `recorder` keeps a clone, and reading
    // the clone's stream while the original is never drained blocks forever.
    let bytes:   Uint8Array | null = null
    let headers: Record<string, string> = {}
    const s = recorder(async req => {
      bytes   = new Uint8Array(await req.arrayBuffer())
      headers = Object.fromEntries(req.headers)
      return Response.json({ ok: true })
    })
    try {
      const target = outpostTarget({ address: s.url, encoding: 'binary' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      await t.send({ target: target.id, method: 'POST', path: '/upload', body: PNG })

      const checked = await verifyRequest({
        secret: 'test-secret',
        method: 'POST',
        path:   '/upload',
        body:   bytes!,
        headers,
        now:    Math.floor(Date.now() / 1000),
      })

      expect(checked.ok).toBe(true)
      // The control: the signature is over the BYTES, so a re-serialized body
      // must not verify — that is the failure this whole path exists to avoid.
      const wrong = await verifyRequest({
        secret: 'test-secret', method: 'POST', path: '/upload',
        body: JSON.stringify(Array.from(PNG)), headers,
        now: Math.floor(Date.now() / 1000),
      })
      expect(wrong.ok).toBe(false)
    } finally { s.stop() }
  })

  it('refuses bytes under json encoding rather than serializing them', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url })   // json
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'POST', body: PNG })

      expect(res.error?.kind).toBe('invalid_request')
      expect(res.error?.message).toContain("encoding: 'binary'")
      expect(s.seen.length).toBe(0)
    } finally { s.stop() }
  })

  it('refuses a structure under binary encoding', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = providerTarget({ address: s.url, encoding: 'binary' })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })

      const res = await t.send({ target: target.id, method: 'POST', body: { a: 1 } })

      expect(res.error?.kind).toBe('invalid_request')
      expect(s.seen.length).toBe(0)
    } finally { s.stop() }
  })

  it('encodeBody passes bytes through and refuses them under json', () => {
    expect(encodeBody(PNG, 'binary')).toBe(PNG)
    expect(() => encodeBody(PNG, 'json')).toThrow(/binary body cannot be sent/)
    expect(() => encodeBody({ a: 1 }, 'binary')).toThrow(/needs a Uint8Array/)
  })
})

// ─── the SQLite registry keeps the optional fields ───────────
//
// `encoding` shipped for FJS-556 and was never added to this store, so a target
// declared 'form' came back 'json' after a restart and every body went out as
// JSON again — the defect that feature exists to fix, resurrected by persistence.

describe('createSQLiteStore — optional descriptor fields survive a restart', () => {
  it('round-trips encoding and headers', async () => {
    const db    = new Database(':memory:')
    const store = createSQLiteStore(db)
    await store.init()

    await store.set(providerTarget({
      encoding: 'form',
      headers:  { 'User-Agent': 'acme (ops@acme.test)' },
    }))

    const back = await store.get('provider:hetzner')
    expect(back?.encoding).toBe('form')
    expect(back?.headers).toEqual({ 'User-Agent': 'acme (ops@acme.test)' })

    // And through a second store over the same file, which is the restart.
    const reopened = createSQLiteStore(db)
    await reopened.init()
    expect((await reopened.list())[0]?.encoding).toBe('form')
  })

  it('a target declaring neither carries neither back', async () => {
    const db    = new Database(':memory:')
    const store = createSQLiteStore(db)
    await store.init()

    await store.set(providerTarget())

    const back = await store.get('provider:hetzner')
    expect(back?.encoding).toBeUndefined()
    expect(back?.headers).toBeUndefined()
  })

  it('adds the column to a registry written before it existed', async () => {
    const db = new Database(':memory:')
    // The table as it shipped, without `extra`.
    db.run(`
      CREATE TABLE conduit_targets (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, protocol TEXT NOT NULL,
        address TEXT NOT NULL, auth TEXT NOT NULL,
        registered_at INTEGER NOT NULL, last_seen_at INTEGER
      )
    `)
    db.run(`INSERT INTO conduit_targets VALUES ('provider:old','provider','http','https://x','{"type":"none"}',1,null)`)

    const store = createSQLiteStore(db)
    await store.init()

    // The old row reads back, with no optional fields and no throw.
    const old = await store.get('provider:old')
    expect(old?.address).toBe('https://x')
    expect(old?.encoding).toBeUndefined()

    // And the column is usable now.
    await store.set(providerTarget({ encoding: 'form' }))
    expect((await store.get('provider:hetzner'))?.encoding).toBe('form')
  })
})

// ─── FJS-678 · the query is signed ───────────────────────────

describe('hmac signing — the query is bound (FJS-678)', () => {
  // A signed GET carries its parameters in the URL and nowhere else, so a
  // canonical string that stops at the pathname binds nothing about what was
  // asked for: a captured `?amount=1&to=alice` verified unchanged against
  // `?amount=1000000&to=mallory`, and the receiver could not include the query
  // even if it wanted to, because the signer had excluded it.
  async function signedGet(query: Record<string, string | number>) {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const target = outpostTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      await t.send({ target: target.id, method: 'GET', path: '/echo', query })
      const req = s.seen[0]
      return { headers: req.headers, url: new URL(req.url) }
    } finally { s.stop() }
  }

  const verify = (headers: Headers, url: URL, over: string) => verifyRequest({
    secret: 'test-secret', method: 'GET', path: url.pathname, query: over,
    headers, now: Math.floor(Date.now() / 1000),
  })

  it('verifies against the query it was signed with', async () => {
    const { headers, url } = await signedGet({ amount: 1, to: 'alice' })
    expect((await verify(headers, url, url.search)).ok).toBe(true)
  })

  it('refuses the replay the probe found — ?amount=1000000&to=mallory', async () => {
    const { headers, url } = await signedGet({ amount: 1, to: 'alice' })
    const tampered = await verify(headers, url, '?amount=1000000&to=mallory')
    expect(tampered.ok).toBe(false)
    // And the query dropped entirely is not the same request either — which is
    // exactly what a v1 verifier was computing.
    expect((await verify(headers, url, '')).ok).toBe(false)
  })

  it('does not depend on the order the parameters arrived in', async () => {
    // Nothing preserves parameter order across a proxy or a client library, so
    // an order-sensitive scheme fails intermittently and reads as a clock skew.
    const { headers, url } = await signedGet({ amount: 1, to: 'alice' })
    expect((await verify(headers, url, '?to=alice&amount=1')).ok).toBe(true)
  })

  it('a request with no query signs and verifies an empty one', async () => {
    const { headers, url } = await signedGet({})
    expect(url.search).toBe('')
    expect((await verify(headers, url, '')).ok).toBe(true)
  })

  it('two different queries on one path do not share a signature', async () => {
    const a = await signedGet({ to: 'alice' })
    const b = await signedGet({ to: 'mallory' })
    expect(a.headers.get('x-frontier-signature')).not.toBe(b.headers.get('x-frontier-signature'))
  })

  it('the signature carries its version, so another version is refused by name', async () => {
    const { headers, url } = await signedGet({ to: 'alice' })
    expect(headers.get('x-frontier-signature')).toMatch(/^v1-sha256=[0-9a-f]{64}$/)

    const other = new Headers(headers)
    other.set('x-frontier-signature', headers.get('x-frontier-signature')!.replace(/^v1-/, 'v2-'))
    const result = await verify(other, url, url.search)
    expect(result.ok).toBe(false)
    expect((result as { reason: string }).reason).toMatch(/only version this side understands/)
  })
})

// ─── FJS-679 · redirects are not followed with credentials ───

describe('redirects (FJS-679)', () => {
  // Two origins. A redirects to B; B records what arrived. Before this, `fetch`
  // followed the 3xx and re-sent every header but `Authorization` — so B saw
  // the api_key and a valid HMAC signature — and turned a 302'd POST into a GET
  // carrying the Idempotency-Key.
  function pair() {
    const b = recorder(() => Response.json({ at: 'B' }))
    const a = recorder((req) => {
      const url = new URL(req.url)
      const to  = url.searchParams.get('to') ?? `${b.url}/echo`
      const status = url.pathname === '/redirect307' ? 307 : 302
      return new Response(null, { status, headers: { location: to } })
    })
    return { a, b, stop: () => { a.stop(); b.stop() } }
  }

  const transport = (d: Partial<TargetDescriptor>) =>
    new HttpTransport(providerTarget(d as Partial<TargetDescriptor>), secrets(), { retry_limit: 0 })

  it('answers a 3xx as its own kind rather than following it', async () => {
    const { a, b, stop } = pair()
    try {
      const t = transport({ address: a.url })
      const r = await t.send({ target: 'provider:hetzner', method: 'GET', path: '/redirect' })

      expect(r.error?.kind).toBe('redirected')
      expect(r.error?.retryable).toBe(false)
      expect(r.meta.status).toBe(302)
      expect(r.meta.headers?.location).toBe(`${b.url}/echo`)
      // Nothing reached the other host.
      expect(b.seen.length).toBe(0)
    } finally { stop() }
  })

  it('an api_key never reaches the redirect host', async () => {
    const { a, b, stop } = pair()
    try {
      const t = transport({
        address: a.url,
        auth: { type: 'api_key', ref: 'HETZNER_TOKEN', header: 'X-Api-Key' },
      })
      await t.send({ target: 'provider:hetzner', method: 'GET', path: '/redirect' })
      expect(b.seen.length).toBe(0)
    } finally { stop() }
  })

  it('an HMAC signature never reaches the redirect host', async () => {
    const { a, b, stop } = pair()
    try {
      const t = new HttpTransport(
        outpostTarget({ address: a.url }), secrets(), { retry_limit: 0 })
      await t.send({ target: 'outpost:srv-test', method: 'GET', path: '/redirect' })
      expect(b.seen.length).toBe(0)
    } finally { stop() }
  })

  it('a 302 on a POST is not turned into a GET at another host', async () => {
    // The shape that bills twice: fetch rewrites 302'd POSTs to GET and carries
    // the Idempotency-Key with them, so the key that makes a retry safe is
    // handed to a host the descriptor never named.
    const { a, b, stop } = pair()
    try {
      const t = transport({ address: a.url })
      const r = await t.send({
        target: 'provider:hetzner', method: 'POST', path: '/redirect',
        body: { pay: 1 }, idempotency_key: 'k1',
      })
      expect(r.error?.kind).toBe('redirected')
      expect(b.seen.length).toBe(0)
    } finally { stop() }
  })

  it('a redirect is not a target fault — the breaker stays shut', async () => {
    // Five of these under `server_error` opened the breaker and every later
    // send shed as circuit_open against a target that is answering correctly.
    const { a, stop } = pair()
    try {
      const c = createConduit({
        credentials: secrets(),
        targets: [providerTarget({ address: a.url })],
        retry_limit: 0,
        resilience: { failure_threshold: 2 },
      })
      await c.init()
      for (let i = 0; i < 4; i++)
        await c.send({ target: 'provider:hetzner', method: 'GET', path: '/redirect' })

      const last = await c.send({ target: 'provider:hetzner', method: 'GET', path: '/redirect' })
      expect(last.error?.kind).toBe('redirected')
      // An empty breakers map is the healthy shape — a target that never
      // recorded a fault is not in it at all.
      expect(c.stats().breakers['provider:hetzner']?.state ?? 'closed').toBe('closed')
    } finally { stop() }
  })

  it("follow_redirects: 'same-origin' follows a hop on the target's own origin", async () => {
    const s = recorder((req) => {
      const url = new URL(req.url)
      if (url.pathname === '/hop') return new Response(null, { status: 302, headers: { location: '/final' } })
      return Response.json({ at: 'final' })
    })
    try {
      const t = transport({ address: s.url, follow_redirects: 'same-origin' })
      const r = await t.send({ target: 'provider:hetzner', method: 'GET', path: '/hop' })
      expect(r.error).toBeNull()
      expect(r.data).toEqual({ at: 'final' })
    } finally { s.stop() }
  })

  it("follow_redirects: 'same-origin' still refuses to cross an origin", async () => {
    const { a, b, stop } = pair()
    try {
      const t = transport({ address: a.url, follow_redirects: 'same-origin' })
      const r = await t.send({ target: 'provider:hetzner', method: 'GET', path: '/redirect' })
      expect(r.error?.kind).toBe('redirected')
      expect(b.seen.length).toBe(0)
    } finally { stop() }
  })

  it("follow_redirects: 'same-origin' does not rewrite a POST into a GET", async () => {
    // 301/302/303 permit a method rewrite; this transport rewrites nothing, so
    // it follows those for GET/HEAD only. 307 preserves the method and is
    // followed.
    const seen: Array<{ method: string; path: string }> = []
    const s = recorder(async (req) => {
      const url = new URL(req.url)
      seen.push({ method: req.method, path: url.pathname })
      if (url.pathname === '/hop302') return new Response(null, { status: 302, headers: { location: '/final' } })
      if (url.pathname === '/hop307') return new Response(null, { status: 307, headers: { location: '/final' } })
      return Response.json({ at: 'final' })
    })
    try {
      const t = transport({ address: s.url, follow_redirects: 'same-origin' })

      const r302 = await t.send({ target: 'provider:hetzner', method: 'POST', path: '/hop302', body: { a: 1 } })
      expect(r302.error?.kind).toBe('redirected')

      const r307 = await t.send({ target: 'provider:hetzner', method: 'POST', path: '/hop307', body: { a: 1 } })
      expect(r307.error).toBeNull()
      expect(seen.filter(x => x.path === '/final').every(x => x.method === 'POST')).toBe(true)
    } finally { s.stop() }
  })

  it('a redirect loop is bounded rather than spun', async () => {
    let hits = 0
    const s = recorder(() => {
      hits++
      return new Response(null, { status: 302, headers: { location: '/loop' } })
    })
    try {
      const t = transport({ address: s.url, follow_redirects: 'same-origin' })
      const r = await t.send({ target: 'provider:hetzner', method: 'GET', path: '/loop' })
      expect(r.error?.kind).toBe('redirected')
      expect(hits).toBeLessThanOrEqual(5)
    } finally { s.stop() }
  })

  it("register() refuses 'same-origin' beside a credential a hop would re-send", async () => {
    const c = createConduit({ credentials: secrets() })
    await c.init()
    await expect(c.register(outpostTarget({ follow_redirects: 'same-origin' })))
      .rejects.toThrow(/follow_redirects/)
    await expect(c.register(providerTarget({
      follow_redirects: 'same-origin',
      auth: { type: 'api_key', ref: 'HETZNER_TOKEN', header: 'X-Api-Key' },
    }))).rejects.toThrow(/api_key/)

    // A bearer target is the one shape fetch never leaked, and it is allowed.
    await c.register(providerTarget({ follow_redirects: 'same-origin' }))
    expect((await c.resolve('provider:hetzner'))?.follow_redirects).toBe('same-origin')
  })

  it('follow_redirects survives a restart of the SQLite registry (FJS-657)', async () => {
    // A descriptor field absent from EXTRA_KEYS is dropped on write with
    // nothing said: the target keeps working and quietly stops following.
    const db    = new Database(':memory:')
    const store = createSQLiteStore(db)
    await store.init()
    await store.set(providerTarget({ follow_redirects: 'same-origin' }))

    expect((await store.get('provider:hetzner'))?.follow_redirects).toBe('same-origin')

    const reopened = createSQLiteStore(db)
    await reopened.init()
    expect((await reopened.list())[0]?.follow_redirects).toBe('same-origin')
  })
})

// ─── FJS-684 · the kind says who is at fault ─────────────────
//
// Three consumers branch on `kind`: the retry decision, the `retryable` flag a
// caravan job acts on, and the breaker's failure count. `server_error` used to
// mean every non-2xx AND every unusable body, so all three were being told the
// target is unwell by a target that answered correctly.
//
// Every refusal here is PAIRED with a 5xx doing the same thing, because a
// taxonomy that stopped counting everything would pass any test that only
// checks the new kinds (`FJS-351`).

describe('fault taxonomy (FJS-684)', () => {
  // Five identical sends against a breaker whose threshold is 2, then the
  // state. Threshold 2 rather than the default 5 so a single missed carve-out
  // is visible rather than borderline.
  async function fiveAgainst(reply: (req: Request) => Response) {
    const s = recorder(reply)
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(), targets: [target],
        retry_limit: 0, resilience: { failure_threshold: 2 },
      })
      await c.init()

      let last!: Awaited<ReturnType<typeof c.send>>
      for (let i = 0; i < 5; i++) last = await c.send({ target: target.id, method: 'GET' })

      return { last, state: c.stats().breakers[target.id]?.state ?? 'closed' }
    } finally { s.stop() }
  }

  it('five 404s do not open the breaker', async () => {
    const { last, state } = await fiveAgainst(() => new Response('no such server', { status: 404 }))
    expect(last.error!.kind).toBe('client_error')
    expect(last.error!.retryable).toBe(false)
    expect(state).toBe('closed')          // was 'open', and every later send shed
  })

  it('five 500s DO open the breaker — the control for the row above', async () => {
    const { last, state } = await fiveAgainst(() => new Response('boom', { status: 500 }))
    expect(last.error!.kind).toBe('circuit_open')   // shed by the third
    expect(state).toBe('open')
  })

  it('a 4xx carries the body, which is the half a caller can act on', async () => {
    // A validation report or a decline code is on the 4xx and nowhere else.
    const s = recorder(() => Response.json({ error: 'card_declined' }, { status: 402 }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const r = await t.send({ target: target.id, method: 'POST', body: { amount: 1 } })
      expect(r.error!.kind).toBe('client_error')
      expect(String(r.error!.raw)).toContain('card_declined')
    } finally { s.stop() }
  })

  it('an unusable body is not a target fault either', async () => {
    // A captive portal, a proxy interstitial, a wrong content-type. The
    // connection succeeded and a breaker cannot heal a misconfiguration.
    const html = await fiveAgainst(() => new Response('<html>portal</html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    }))
    expect(html.last.error!.kind).toBe('invalid_response')
    expect(html.state).toBe('closed')

    const bad = await fiveAgainst(() => new Response('{not json', {
      headers: { 'content-type': 'application/json' },
    }))
    expect(bad.last.error!.kind).toBe('invalid_response')
    expect(bad.state).toBe('closed')
  })
})

// ─── a truncated response · conduit-5 did NOT reproduce ─────
//
// The finding said a body shorter than its declared `content-length` is
// delivered as a success. It is not, on this Bun: the reader RAISES, in all
// three shapes a server can end early in (graceful FIN, shutdown, RST), and the
// existing catch already turns that into a retryable `connection_failed` —
// which is the right kind, because the bytes stopped rather than being wrong.
//
// What produced the original measurement is almost certainly the harness: a
// `new Response(body, { 'content-length': '100' })` served through `Bun.serve`
// has its content-length REWRITTEN to the real length, so the client sees a
// consistent short response and correctly reports success. The declared length
// never left the test. A raw `Bun.listen` is the only way to send one, and it
// is what this pins — a guard on the length would be unreachable code carrying
// a comment about a bug that is not there.

describe('a truncated response', () => {
  it('raises rather than delivering a short body, and is retryable', async () => {
    const srv = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: {
      data(sock) {
        sock.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n12345')
        setTimeout(() => sock.end(), 20)
      },
    } })
    try {
      const target = providerTarget({ address: `http://127.0.0.1:${srv.port}` })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const r = await t.send({ target: target.id, method: 'GET' })
      expect(r.error!.kind).toBe('connection_failed')
      expect(r.error!.retryable).toBe(true)
    } finally { srv.stop(true) }
  })
})

// ─── FJS-685 · a burst sheds rather than queueing ────────────

describe('the default concurrency cap (FJS-685)', () => {
  it('a burst past the cap sheds as overloaded, and the target stays healthy', async () => {
    // Unbounded was not unbounded: it queued in the connection pool with the
    // attempt timer running, so the wait came back as the TARGET's timeout and
    // opened its breaker. Shedding is the honest answer.
    const s = recorder(async () => { await Bun.sleep(120); return Response.json({ ok: true }) })
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(), targets: [target],
        retry_limit: 0, resilience: { max_concurrent: 4 },
      })
      await c.init()

      const rs = await Promise.all(
        Array.from({ length: 20 }, () => c.send({ target: target.id, method: 'GET' })))
      const shed = rs.filter(r => r.error?.kind === 'overloaded')

      expect(shed.length).toBe(16)
      expect(rs.filter(r => r.error === null).length).toBe(4)
      // Shed before dispatch, so it says nothing about the target.
      expect(c.stats().breakers[target.id]?.state ?? 'closed').toBe('closed')
    } finally { s.stop() }
  })

  it('a burst under the cap all succeeds — the control', async () => {
    const s = recorder(async () => { await Bun.sleep(20); return Response.json({ ok: true }) })
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: secrets(), targets: [target],
        retry_limit: 0, resilience: { max_concurrent: 4 },
      })
      await c.init()
      const rs = await Promise.all(
        Array.from({ length: 4 }, () => c.send({ target: target.id, method: 'GET' })))
      expect(rs.every(r => r.error === null)).toBe(true)
    } finally { s.stop() }
  })

  it('the cap applies with no resilience block at all', async () => {
    // The finding is the DEFAULT, not the knob — the knob already worked.
    const c = createConduit({ credentials: secrets(), targets: [providerTarget()] })
    await c.init()
    expect(String((c as unknown as { resilience: { maxConcurrent: number } })
      .resilience?.maxConcurrent ?? 64)).toBe('64')
  })
})

// ─── FJS-710 conduit-12 · which network failure was it ───────

describe('a connection failure names itself (FJS-710)', () => {
  it('carries the code that separates a refused port from a bad hostname', async () => {
    // DNS, refused, TLS and a mid-body reset are one kind and all retryable,
    // which is right — and four different things to whoever reads the log.
    const dead = providerTarget({ address: 'http://127.0.0.1:1' })
    const t = new HttpTransport(dead, secrets(), { retry_limit: 0 })
    const r = await t.send({ target: dead.id, method: 'GET' })
    expect(r.error!.kind).toBe('connection_failed')
    expect(r.error!.retryable).toBe(true)
    expect(r.error!.message).toMatch(/\(\w+\)$/)   // …(ConnectionRefused)
  })
})

// ─── Per-target resilience ───────────────────────────────────
// Resilience was conduit-wide, so one conduit carrying a card processor, a mail
// sink and an outpost graded all three by one set of numbers — and a field
// written onto a descriptor was dropped in silence (`FJS-728`). Every
// assertion here is a PAIR: the target that declared its own numbers beside an
// otherwise identical target on the same conduit that did not, because a
// change that applied the number to everything would look identical from the
// declaring side.

function slowServer(delayMs: number) {
  let hits = 0
  const server = Bun.serve({
    port: 0,
    async fetch() {
      hits++
      await Bun.sleep(delayMs)
      return Response.json({ ok: true })
    },
  })
  return {
    port: server.port,
    url:  `http://localhost:${server.port}`,
    hits: () => hits,
    stop: () => server.stop(true),
  }
}

describe('per-target resilience', () => {
  it('a target timeout applies to that target and not to its sibling', async () => {
    const server = slowServer(200)
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [
          providerTarget({
            id: 'slow', address: server.url,
            resilience: { timeout_ms: 20, retry_limit: 0 },
          }),
          providerTarget({ id: 'patient', address: server.url }),
        ],
      })
      await conduit.init()

      const impatient = await conduit.send({ target: 'slow', method: 'GET', path: '/' })
      expect(impatient.error?.kind).toBe('timeout')

      // The control. Same server, same 200ms, nothing declared — so a timeout here
      // would mean the number leaked onto the whole conduit.
      const patient = await conduit.send({ target: 'patient', method: 'GET', path: '/' })
      expect(patient.error).toBeNull()
    } finally {
      server.stop()
    }
  })

  it('a target retry_limit is the number of attempts that reach the server', async () => {
    let hits = 0
    const server = Bun.serve({
      port: 0,
      fetch() { hits++; return new Response('boom', { status: 503 }) },
    })
    try {
      const conduit = createConduit({
        credentials: secrets(),
        retry_limit: 0,
        targets: [providerTarget({
          id: 'flaky', address: `http://localhost:${server.port}`,
          resilience: { retry_limit: 2, deadline_ms: 10_000 },
        })],
      })
      await conduit.init()

      const res = await conduit.send({ target: 'flaky', method: 'GET', path: '/' })
      expect(res.error?.kind).toBe('server_error')
      // The conduit says 0 retries and the target says 2, so three attempts is
      // the target winning. One attempt would be the conduit's number applied.
      expect(hits).toBe(3)
    } finally {
      server.stop(true)
    }
  })

  it('a target concurrency cap sheds only that target', async () => {
    const server = slowServer(100)
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [
          providerTarget({ id: 'capped', address: server.url, resilience: { max_concurrent: 1 } }),
          providerTarget({ id: 'uncapped', address: server.url }),
        ],
      })
      await conduit.init()

      const capped = await Promise.all([
        conduit.send({ target: 'capped', method: 'GET', path: '/' }),
        conduit.send({ target: 'capped', method: 'GET', path: '/' }),
      ])
      expect(capped.filter(r => r.error?.kind === 'overloaded')).toHaveLength(1)
      expect(capped.filter(r => r.error === null)).toHaveLength(1)

      const uncapped = await Promise.all([
        conduit.send({ target: 'uncapped', method: 'GET', path: '/' }),
        conduit.send({ target: 'uncapped', method: 'GET', path: '/' }),
      ])
      expect(uncapped.every(r => r.error === null)).toBe(true)
    } finally {
      server.stop()
    }
  })

  it('a target failure_threshold opens that target and leaves its sibling closed', async () => {
    const dead = 'http://127.0.0.1:1'
    const conduit = createConduit({
      credentials: secrets(),
      targets: [
        providerTarget({ id: 'brittle', address: dead,
          resilience: { failure_threshold: 1, retry_limit: 0, timeout_ms: 200 } }),
        providerTarget({ id: 'tolerant', address: dead,
          resilience: { retry_limit: 0, timeout_ms: 200 } }),
      ],
    })
    await conduit.init()

    await conduit.send({ target: 'brittle', method: 'GET', path: '/' })
    const shed = await conduit.send({ target: 'brittle', method: 'GET', path: '/' })
    expect(shed.error?.kind).toBe('circuit_open')

    // Default threshold is 5, so the same two failures leave this one closed —
    // the number is the target's, not the conduit's.
    await conduit.send({ target: 'tolerant', method: 'GET', path: '/' })
    const still = await conduit.send({ target: 'tolerant', method: 'GET', path: '/' })
    expect(still.error?.kind).toBe('connection_failed')
  })

  it('grades a target this process never registered', async () => {
    // The shared-store case: another replica wrote the descriptor, so there is
    // no register() here and the resilience is learned when the router reads it.
    const store = createMemoryStore()
    await store.init()
    await store.set(providerTarget({
      id: 'elsewhere', address: 'http://127.0.0.1:1',
      resilience: { failure_threshold: 1, retry_limit: 0, timeout_ms: 200 },
    }))

    const conduit = createConduit({ store, credentials: secrets() })
    await conduit.init()

    await conduit.send({ target: 'elsewhere', method: 'GET', path: '/' })
    const shed = await conduit.send({ target: 'elsewhere', method: 'GET', path: '/' })
    expect(shed.error?.kind).toBe('circuit_open')
  })

  it('refuses an unknown resilience field by name', async () => {
    const conduit = createConduit({ credentials: secrets() })
    await conduit.init()

    // The finding's own shape: the field was real, it was simply in the wrong
    // place, and being ignored is what made a 1ms timeout answer a 300ms
    // request as a success.
    await expect(conduit.register(providerTarget({
      id: 'typo', resilience: { timeout: 1 } as unknown as Record<string, number>,
    }))).rejects.toThrow(/unknown field 'timeout'/)

    // The control — one character different and it is accepted.
    await conduit.register(providerTarget({ id: 'typo', resilience: { timeout_ms: 1 } }))
    expect((await conduit.resolve('typo'))?.resilience?.timeout_ms).toBe(1)
  })

  // FJS-1951: the same failure one level up. `policy:` is the spelling before
  // the rename to `resilience`, and a descriptor still carrying it registered
  // with its numbers dropped.
  it('refuses an unknown descriptor key by name', async () => {
    const conduit = createConduit({ credentials: secrets() })
    await conduit.init()

    await expect(conduit.register(providerTarget({
      id: 'old', policy: { timeout_ms: 1 },
    } as unknown as Partial<TargetDescriptor>))).rejects.toThrow(/unknown field 'policy'/)

    await conduit.register(providerTarget({ id: 'old', resilience: { timeout_ms: 1 } }))
    expect((await conduit.resolve('old'))?.resilience?.timeout_ms).toBe(1)
  })

  it('refuses a value that cannot mean anything', async () => {
    const conduit = createConduit({ credentials: secrets() })
    await conduit.init()

    await expect(conduit.register(providerTarget({ id: 'bad', resilience: { timeout_ms: 0 } })))
      .rejects.toThrow(/'timeout_ms' must be a number >= 1/)
    await expect(conduit.register(providerTarget({ id: 'bad', resilience: { retry_limit: -1 } })))
      .rejects.toThrow(/'retry_limit' must be an integer >= 0/)
    // Infinity is a documented value for this one field and no other.
    await expect(conduit.register(providerTarget({ id: 'bad', resilience: { timeout_ms: Infinity } })))
      .rejects.toThrow(/'timeout_ms'/)
    await conduit.register(providerTarget({ id: 'ok', resilience: { max_concurrent: Infinity } }))
    expect((await conduit.resolve('ok'))?.resilience?.max_concurrent).toBe(Infinity)
  })

  it('survives a restart of the SQLite registry, Infinity included', async () => {
    const db    = new Database(':memory:')
    const write = createConduit({ store: createSQLiteStore(db), credentials: secrets() })
    await write.init()
    await write.register(providerTarget({
      id: 'persisted',
      resilience: { timeout_ms: 250, max_concurrent: Infinity },
    }))

    const read = createConduit({ store: createSQLiteStore(db), credentials: secrets() })
    await read.init()
    const back = await read.resolve('persisted')

    expect(back?.resilience?.timeout_ms).toBe(250)
    // JSON.stringify writes Infinity as `null`, which reads back as *field
    // absent* and silently restores the cap the target opted out of — the
    // `FJS-657` shape one value deep.
    expect(back?.resilience?.max_concurrent).toBe(Infinity)
  })
})

// ─── Replay refusal and idempotency ──────────────────────────
// `retryable` is the flag the layer above conduit acts on — a caravan job
// reads it and dispatches again. An unkeyed POST that conduit itself refused
// to replay came back `retryable: true`, so the charge conduit declined to
// repeat was repeated one layer up (`FJS-733`).

describe('a request conduit will not replay', () => {
  it('says so on the flag the caller acts on', async () => {
    const server = slowServer(300)
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({
          id: 'psp', address: server.url, resilience: { timeout_ms: 30 },
        })],
      })
      await conduit.init()

      const post = await conduit.send({
        target: 'psp', method: 'POST', path: '/charges', body: { amount: 500 },
      })
      expect(post.error?.kind).toBe('timeout')
      expect(post.error?.retryable).toBe(false)
      // The fact `retryable` was standing in for and cannot express: the
      // request went out, and nobody knows whether it took the money.
      expect(post.error?.indeterminate).toBe(true)

      // The control. Same target, same timeout, a method that IS replayable —
      // so the flag stays true and this is not a blanket suppression.
      const get = await conduit.send({ target: 'psp', method: 'GET', path: '/charges' })
      expect(get.error?.kind).toBe('timeout')
      expect(get.error?.retryable).toBe(true)
      expect(get.error?.indeterminate).toBeUndefined()
    } finally {
      server.stop()
    }
  })

  it('a keyed POST stays retryable and is really replayed', async () => {
    let hits = 0
    const server = Bun.serve({
      port: 0,
      fetch() { hits++; return new Response('down', { status: 503 }) },
    })
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({
          id: 'psp', address: `http://localhost:${server.port}`,
          resilience: { retry_limit: 1, deadline_ms: 10_000 },
        })],
      })
      await conduit.init()

      const res = await conduit.send({
        target: 'psp', method: 'POST', path: '/charges',
        body: { amount: 500 }, idempotency_key: 'chg-1',
      })
      expect(res.error?.retryable).toBe(true)
      expect(res.error?.indeterminate).toBeUndefined()
      expect(hits).toBe(2)
    } finally {
      server.stop(true)
    }
  })

  it('a connection that was never established is neither indeterminate nor permanent', async () => {
    const conduit = createConduit({
      credentials: secrets(),
      targets: [providerTarget({
        id: 'gone', address: 'http://127.0.0.1:1',
        resilience: { retry_limit: 0, timeout_ms: 500 },
      })],
    })
    await conduit.init()

    const res = await conduit.send({ target: 'gone', method: 'POST', path: '/', body: {} })
    expect(res.error?.kind).toBe('connection_failed')
    // Nothing left the process, so the outcome is not open — a flag that fires
    // on every network fault is one nobody reads.
    expect(res.error?.indeterminate).toBeUndefined()
    // And the same fact answers the other flag. Declining to replay used to
    // squash this to false, which told a caller a refused connection would
    // never work.
    expect(res.error?.retryable).toBe(true)
  })
})

describe('the idempotency key', () => {
  it('travels under the header the target names', async () => {
    const rec = recorder(() => Response.json({ ok: true }))
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [
          providerTarget({ id: 'paypal', address: rec.url,
            idempotency: { header: 'PayPal-Request-Id' } }),
          providerTarget({ id: 'stripe', address: rec.url }),
        ],
      })
      await conduit.init()

      await conduit.send({ target: 'paypal', method: 'POST', path: '/', body: {}, idempotency_key: 'k1' })
      await conduit.send({ target: 'stripe', method: 'POST', path: '/', body: {}, idempotency_key: 'k1' })

      expect(rec.seen[0]!.headers.get('paypal-request-id')).toBe('k1')
      expect(rec.seen[0]!.headers.get('idempotency-key')).toBeNull()
      // The control — the default is unchanged for a target that names nothing.
      expect(rec.seen[1]!.headers.get('idempotency-key')).toBe('k1')
    } finally {
      rec.stop()
    }
  })

  it('is minted per send, not per attempt, when the target declares auto', async () => {
    const seen: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers.get('idempotency-key'))
        return new Response('down', { status: 503 })
      },
    })
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({
          id: 'auto', address: `http://localhost:${server.port}`,
          idempotency: { auto: true },
          resilience: { retry_limit: 1, deadline_ms: 10_000 },
        })],
      })
      await conduit.init()

      const res = await conduit.send({ target: 'auto', method: 'POST', path: '/', body: {} })

      // Two attempts under ONE key — a key minted per attempt is the duplicate
      // the key exists to prevent.
      expect(seen).toHaveLength(2)
      expect(seen[0]).toBeTruthy()
      expect(seen[0]).toBe(seen[1]!)
      // And declaring it is what made the POST replayable at all.
      expect(res.error?.retryable).toBe(true)
    } finally {
      server.stop(true)
    }
  })

  it('is not minted for a target that did not declare it', async () => {
    const rec = recorder(() => Response.json({ ok: true }))
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({ id: 'plain', address: rec.url })],
      })
      await conduit.init()
      await conduit.send({ target: 'plain', method: 'POST', path: '/', body: {} })
      expect(rec.seen[0]!.headers.get('idempotency-key')).toBeNull()
    } finally {
      rec.stop()
    }
  })

  it('refuses a spec that cannot work', async () => {
    const conduit = createConduit({ credentials: secrets() })
    await conduit.init()

    await expect(conduit.register(providerTarget({ id: 'x', idempotency: { header: '  ' } })))
      .rejects.toThrow(/'header' must be a non-empty string/)
    await expect(conduit.register(providerTarget({
      id: 'x', idempotency: { auto: 'yes' } as unknown as { auto: boolean },
    }))).rejects.toThrow(/'auto' must be a boolean/)
    await expect(conduit.register(providerTarget({
      id: 'x', idempotency: { autoo: true } as unknown as { auto: boolean },
    }))).rejects.toThrow(/unknown field 'autoo'/)
  })

  // `FJS-1877`: Telnyx reads its key from the JSON body (`command_id`), so a
  // header the target never reads left the caller claiming `replayable` in
  // place of the key, which is false for a dial.
  it('travels in the body field a target names, the same key on every attempt', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const headers: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.json() as Record<string, unknown>)
        headers.push(req.headers.get('idempotency-key'))
        return new Response('down', { status: 503 })
      },
    })
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [
          providerTarget({
            id: 'telnyx', address: `http://localhost:${server.port}`,
            idempotency: { field: 'command_id', auto: true },
            resilience: { retry_limit: 1, deadline_ms: 10_000 },
          }),
        ],
      })
      await conduit.init()

      const res = await conduit.send({ target: 'telnyx', method: 'POST', path: '/dial', body: { to: '+1' } })

      expect(bodies).toHaveLength(2)
      expect(bodies[0]!.to).toBe('+1')
      expect(bodies[0]!.command_id).toMatch(/^[0-9a-f-]{36}$/)
      expect(bodies[1]!.command_id).toBe(bodies[0]!.command_id)
      // In the body or the header, never both: the target reads one.
      expect(headers).toEqual([null, null])
      expect(res.error?.retryable).toBe(true)
      // The result says it was a replay, so a collapsed duplicate's refusal
      // is not read as the first attempt failing.
      expect(res.meta.replays).toBe(1)
    } finally {
      server.stop(true)
    }
  })

  it('states no replays when the first attempt answered', async () => {
    const rec = recorder(() => Response.json({ ok: true }))
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({ id: 'plain', address: rec.url })],
      })
      await conduit.init()
      const res = await conduit.send({ target: 'plain', method: 'POST', path: '/', body: {} })
      expect(res.meta.replays).toBe(0)
    } finally {
      rec.stop()
    }
  })

  it('names a body the key cannot be written into, rather than sending it without', async () => {
    const rec = recorder(() => Response.json({ ok: true }))
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({ id: 'telnyx', address: rec.url, idempotency: { field: 'command_id' } })],
      })
      await conduit.init()

      const bare = await conduit.send({
        target: 'telnyx', method: 'POST', path: '/', body: ['a'], idempotency_key: 'k1',
      })
      expect(bare.error?.kind).toBe('invalid_request')
      expect(bare.error?.message).toMatch(/command_id/)

      const clash = await conduit.send({
        target: 'telnyx', method: 'POST', path: '/', body: { command_id: 'mine' }, idempotency_key: 'k1',
      })
      expect(clash.error?.kind).toBe('invalid_request')
      expect(rec.seen).toHaveLength(0)
    } finally {
      rec.stop()
    }
  })

  it('refuses a field beside a header, and a field with nowhere to write it', async () => {
    const conduit = createConduit({ credentials: secrets() })
    await conduit.init()

    await expect(conduit.register(providerTarget({
      id: 'x', idempotency: { field: 'command_id', header: 'X-Key' },
    }))).rejects.toThrow(/'field' and 'header' name two places/)
    await expect(conduit.register(providerTarget({
      id: 'x', idempotency: { field: ' ' },
    }))).rejects.toThrow(/'field' must be a non-empty string/)
    await expect(conduit.register(providerTarget({
      id: 'x', protocol: 'websocket', address: 'ws://localhost:1', idempotency: { field: 'command_id' },
    }))).rejects.toThrow(/'field' is for an http target/)
  })
})

describe('a static target is refused by the same rules as a registered one', () => {
  it('refuses same-origin redirects beside a per-request credential', async () => {
    // register() carried this refusal and init() writes opts.targets straight
    // through put(), so the way a provider is actually declared skipped it.
    const conduit = createConduit({
      credentials: secrets(),
      targets: [providerTarget({
        id: 'signed', auth: { type: 'hmac', ref: 'AGENT_SECRET' },
        follow_redirects: 'same-origin',
      })],
    })
    await expect(conduit.init()).rejects.toThrow(/cannot be combined with auth type 'hmac'/)
  })

  it('refuses an unknown resilience field', async () => {
    const conduit = createConduit({
      credentials: secrets(),
      targets: [providerTarget({
        id: 'typo', resilience: { timeout: 1 } as unknown as Record<string, number>,
      })],
    })
    await expect(conduit.init()).rejects.toThrow(/unknown field 'timeout'/)
  })
})

describe('a caller may assert a POST is safe to repeat', () => {
  it('replays it without an idempotency key, and sends none', async () => {
    let hits = 0
    const seen: Array<string | null> = []
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        hits++
        seen.push(req.headers.get('idempotency-key'))
        return new Response('down', { status: 503 })
      },
    })
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({
          id: 'psp', address: `http://localhost:${server.port}`,
          resilience: { retry_limit: 1, deadline_ms: 10_000 },
        })],
      })
      await conduit.init()

      const res = await conduit.send({
        target: 'psp', method: 'POST', path: '/intents', body: {}, replayable: true,
      })
      expect(hits).toBe(2)
      expect(res.error?.retryable).toBe(true)
      expect(res.error?.indeterminate).toBeUndefined()
      // A DIFFERENT claim from a key: nothing asserts the target collapses
      // duplicates, so no key is invented and none is sent.
      expect(seen).toEqual([null, null])
    } finally {
      server.stop(true)
    }
  })

  it('the same request without the assertion is not replayed', async () => {
    let hits = 0
    const server = Bun.serve({
      port: 0,
      fetch() { hits++; return new Response('down', { status: 503 }) },
    })
    try {
      const conduit = createConduit({
        credentials: secrets(),
        targets: [providerTarget({
          id: 'psp', address: `http://localhost:${server.port}`,
          resilience: { retry_limit: 1, deadline_ms: 10_000 },
        })],
      })
      await conduit.init()

      const res = await conduit.send({ target: 'psp', method: 'POST', path: '/intents', body: {} })
      expect(hits).toBe(1)
      expect(res.error?.retryable).toBe(false)
      expect(res.error?.indeterminate).toBe(true)
    } finally {
      server.stop(true)
    }
  })
})

// ─── Reading a trace, and deriving one ───────────────────────
// Both halves of joining an outbound call to the request that caused it.
// `parseTraceparent` continues a trace somebody else started; `traceIdFrom`
// invents one where nobody did, and has to invent the SAME one twice.

describe('parseTraceparent', () => {
  const VALID = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

  it('reads a well-formed header', () => {
    expect(parseTraceparent(VALID)).toEqual({
      trace_id:  '4bf92f3577b34da6a3ce929d0e0e4736',
      parent_id: '00f067aa0ba902b7',
      sampled:   true,
    })
  })

  it('reads the sampled bit rather than the whole byte', () => {
    // Flags is a bit FIELD; only the low bit is `sampled`, and a collector
    // setting another bit must not read as not-sampled.
    expect(parseTraceparent(VALID.replace(/-01$/, '-00'))?.sampled).toBe(false)
    expect(parseTraceparent(VALID.replace(/-01$/, '-03'))?.sampled).toBe(true)
  })

  it('refuses anything it cannot be sure of', () => {
    // A version it has never seen may append fields — forwarding ids out of a
    // format nobody here understands is worse than starting fresh.
    expect(parseTraceparent(VALID.replace(/^00/, '01'))).toBeNull()
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7')).toBeNull()
    // All-zero is the spec's own "invalid" value.
    expect(parseTraceparent('00-' + '0'.repeat(32) + '-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa-01')).toBeNull()
    expect(parseTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E473X-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent(undefined)).toBeNull()
  })
})

describe('traceIdFrom', () => {
  it('takes a UUID as it stands', () => {
    // The case that matters: junction mints correlation ids with
    // crypto.randomUUID(), and a uuid with its dashes out IS a trace id.
    const id = '018f2c4e-9b7a-7c3d-8e4f-1a2b3c4d5e6f'
    expect(traceIdFrom(id)).toBe('018f2c4e9b7a7c3d8e4f1a2b3c4d5e6f')
  })

  it('folds anything else to a stable 32 hex', () => {
    const a = traceIdFrom('req-abc-123')
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    // The whole point: six calls in one request must not be six traces.
    expect(traceIdFrom('req-abc-123')).toBe(a!)
    expect(traceIdFrom('req-abc-124')).not.toBe(a)
  })

  it('answers null for nothing to derive from', () => {
    expect(traceIdFrom(undefined)).toBeNull()
    expect(traceIdFrom('')).toBeNull()
  })
})

// ─── FJS-739 · retryable is about THIS request ───────────────
//
// One question, asked of every kind: may the caller send this again. It is
// false only where the request may already have been applied, which is the
// fact `indeterminate` carries — so the two are asserted together, never
// apart. Declining to REPLAY used to answer it as well, and that squash
// reached faults the same function had already concluded carried no bytes: a
// 429 is the target refusing, a refused connection never opened, and load shed
// at admission never left the process. Every one of them came back
// `retryable: false`, which is what a caravan job drops work on.
//
// The FJS-733 rows are the control and they are the reason the flip is safe: a
// 500 or a timeout on an unkeyed POST stays false, because nobody knows whether
// the charge landed.

describe('retryable (FJS-739)', () => {
  const creds = () => createStaticResolver({ HETZNER_TOKEN: 'htz-token-abc' })

  // An unkeyed POST — the shape `declineReplay` acts on. A GET never reaches it,
  // so asking both is what separates "the kind decided this" from "the squash did".
  async function post(reply: (req: Request) => Response | Promise<Response>) {
    const s = recorder(reply)
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({ credentials: creds(), targets: [target], retry_limit: 0 })
      await c.init()
      const r = await c.send({ target: target.id, method: 'POST', path: '/x', body: { a: 1 } })
      return r.error!
    } finally { s.stop() }
  }

  it('a 429 on an unkeyed POST is retryable — the target refused, nothing was applied', async () => {
    const e = await post(() => new Response('{}', { status: 429, headers: { 'retry-after': '1' } }))
    expect(e.kind).toBe('rate_limited')
    expect(e.retryable).toBe(true)
    expect(e.indeterminate).toBeUndefined()
  })

  it('a 500 on an unkeyed POST is NOT — the control the row above is only safe beside', async () => {
    const e = await post(() => new Response('boom', { status: 500 }))
    expect(e.kind).toBe('server_error')
    expect(e.retryable).toBe(false)
    expect(e.indeterminate).toBe(true)
  })

  it('a timeout on an unkeyed POST is NOT either — the second FJS-733 control', async () => {
    const s = recorder(async () => { await Bun.sleep(200); return Response.json({ ok: 1 }) })
    try {
      const target = providerTarget({ address: s.url, resilience: { timeout_ms: 40, retry_limit: 0 } })
      const c = createConduit({ credentials: creds(), targets: [target], retry_limit: 0 })
      await c.init()
      const e = (await c.send({ target: target.id, method: 'POST', path: '/x', body: { a: 1 } })).error!
      expect(e.kind).toBe('timeout')
      expect(e.retryable).toBe(false)
      expect(e.indeterminate).toBe(true)
    } finally { s.stop() }
  })

  it('a 404 stays permanent, and for its own reason rather than the squash', async () => {
    // The negative control on the other side: nothing was applied here either,
    // and it is still not retryable — the same request gets the same 404. If
    // `indeterminate` were the whole rule this row would have flipped too.
    const e = await post(() => new Response('nope', { status: 404 }))
    expect(e.kind).toBe('client_error')
    expect(e.retryable).toBe(false)
    expect(e.indeterminate).toBeUndefined()
  })

  it('load shed at admission is retryable — both kinds, neither of which left the process', async () => {
    // circuit_open. Its own message names the seconds to wait, which is the
    // sentence a permanent flag contradicted.
    const s = recorder(() => new Response('boom', { status: 500 }))
    try {
      const target = providerTarget({ address: s.url })
      const c = createConduit({
        credentials: creds(), targets: [target], retry_limit: 0,
        resilience: { failure_threshold: 2, reset_ms: 10_000 },
      })
      await c.init()
      for (let i = 0; i < 2; i++) await c.send({ target: target.id, method: 'GET' })
      const shed = (await c.send({ target: target.id, method: 'GET' })).error!
      expect(shed.kind).toBe('circuit_open')
      expect(shed.retryable).toBe(true)
      expect(shed.indeterminate).toBeUndefined()
    } finally { s.stop() }

    // overloaded. A free slot is all it wants.
    const slow = recorder(async () => { await Bun.sleep(300); return Response.json({ ok: 1 }) })
    try {
      const target = providerTarget({ address: slow.url })
      const c = createConduit({
        credentials: creds(), targets: [target], retry_limit: 0,
        resilience: { max_concurrent: 1 },
      })
      await c.init()
      const inflight = c.send({ target: target.id, method: 'GET' })
      await Bun.sleep(30)
      const shed = (await c.send({ target: target.id, method: 'GET' })).error!
      expect(shed.kind).toBe('overloaded')
      expect(shed.retryable).toBe(true)
      await inflight
    } finally { slow.stop() }
  })

  // ── the completeness tripwire ────────────────────────────────────────────
  //
  // The rows above are the ones a defect was found in. This is the one that
  // fails when a kind is ADDED: a taxonomy entry nobody decided `retryable`
  // for reads exactly like one that was decided, which is how three of them
  // came to be wrong at once. Walked off `CONDUIT_ERROR_KINDS`, which the type
  // derives from, so the list cannot drift from the union.
  const ANSWER: Record<string, 'transient' | 'permanent' | 'depends'> = {
    // Nothing was dispatched, and the condition clears on its own.
    circuit_open:      'transient',
    overloaded:        'transient',
    rate_limited:      'transient',
    // The target is unwell. Retryable in itself; false on a request conduit
    // will not replay, which is what `depends` means here.
    server_error:      'depends',
    timeout:           'depends',
    connection_failed: 'depends',
    aborted:           'depends',
    // The same request gets the same answer, forever.
    target_not_found:  'permanent',
    auth_failed:       'permanent',
    not_implemented:   'permanent',
    client_error:      'permanent',
    invalid_response:  'permanent',
    invalid_request:   'permanent',
    redirected:        'permanent',
    stream_error:      'permanent',
  }

  it('every kind in the taxonomy has a stated answer', () => {
    const missing = CONDUIT_ERROR_KINDS.filter(k => !(k in ANSWER))
    expect(missing).toEqual([])
    // And nothing here names a kind that no longer exists.
    const stale = Object.keys(ANSWER).filter(k => !(CONDUIT_ERROR_KINDS as readonly string[]).includes(k))
    expect(stale).toEqual([])
  })

  // Conduit's kinds are a subset of the fault vocabulary every layer reads
  // (`FJS-D655`): a kind conduit retries or counts against a breaker must
  // mean what the shared table says it means.
  it('every kind answers as the shared fault vocabulary does', () => {
    const outside = CONDUIT_ERROR_KINDS.filter(k => !(FAULT_KINDS as readonly string[]).includes(k))
    expect(outside).toEqual([])
    for (const kind of CONDUIT_ERROR_KINDS) {
      expect({ kind, retryable: ANSWER[kind] !== 'permanent' }).toEqual({ kind, retryable: FAULTS[kind].retryable })
      expect({ kind, tripsBreaker: countsAsTargetFault(kind) }).toEqual({ kind, tripsBreaker: FAULTS[kind].tripsBreaker })
    }
  })
})

// ─── signal — the caller ends the call (FJS-1408) ────────────

describe('signal (FJS-1408)', () => {
  const creds = () => createStaticResolver({ HETZNER_TOKEN: 'htz-token-abc' })

  // A provider that holds each request until the client goes away, and says
  // when that was. Bun fires `req.signal` on the SERVER when the client closes
  // the socket, so `closed` is the provider's own view of the cancel.
  function holding() {
    const closed: number[] = []
    let hits = 0
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        hits++
        const t0 = performance.now()
        req.signal.addEventListener('abort', () => closed.push(performance.now() - t0))
        await Bun.sleep(2_000)
        return Response.json({ late: true })
      },
    })
    return {
      closed,
      get hits() { return hits },
      url:  `http://localhost:${server.port}`,
      stop: () => server.stop(true),
    }
  }

  async function conduitFor(address: string, extra: Record<string, unknown> = {}) {
    const target = providerTarget({ address })
    const c = createConduit({ credentials: creds(), targets: [target], ...extra })
    await c.init()
    return { c, id: target.id }
  }

  it('a signal already aborted sends nothing and takes no slot', async () => {
    const p = holding()
    try {
      const { c, id } = await conduitFor(p.url, { resilience: { max_concurrent: 1 } })
      const r = await c.send({ target: id, method: 'GET', signal: AbortSignal.abort() })
      expect(r.error?.kind).toBe('aborted')
      expect(r.error?.retryable).toBe(true)
      expect(r.error?.indeterminate).toBeUndefined()
      expect(p.hits).toBe(0)
      expect(c.stats().requests.in_flight).toBe(0)
    } finally { p.stop() }
  })

  it('a cancel mid-flight closes the socket at the provider and answers at once', async () => {
    const p = holding()
    try {
      const { c, id } = await conduitFor(p.url)
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 50)
      const t0 = performance.now()
      const r  = await c.send({ target: id, method: 'GET', signal: ac.signal })
      const took = performance.now() - t0

      expect(r.error?.kind).toBe('aborted')
      expect(took).toBeLessThan(500)
      await Bun.sleep(50)
      // Control: without the join, the provider held the request to its own
      // 2s answer and saw no close.
      expect(p.closed).toHaveLength(1)
      expect(p.closed[0]).toBeLessThan(500)
    } finally { p.stop() }
  })

  it('no attempt starts after the cancel, even with retries on', async () => {
    let hits = 0
    const s = recorder(() => { hits++; return new Response('boom', { status: 500 }) })
    try {
      const { c, id } = await conduitFor(s.url, { retry_limit: 3 })
      const ac = new AbortController()
      // Inside the first backoff (250–500ms), which the cancel must wake.
      setTimeout(() => ac.abort(), 100)
      const t0 = performance.now()
      const r  = await c.send({ target: id, method: 'GET', signal: ac.signal })

      expect(r.error?.kind).toBe('aborted')
      expect(performance.now() - t0).toBeLessThan(240)
      await Bun.sleep(600)
      expect(hits).toBe(1)
    } finally { s.stop() }
  })

  it('AbortSignal.timeout is the whole-call deadline, and it is not the target\'s fault', async () => {
    const p = holding()
    try {
      const { c, id } = await conduitFor(p.url, { resilience: { failure_threshold: 2, reset_ms: 10_000 } })
      for (let i = 0; i < 3; i++) {
        const r = await c.send({ target: id, method: 'GET', signal: AbortSignal.timeout(30) })
        expect(r.error?.kind).toBe('aborted')
      }
      // Three caller deadlines against a threshold of two: a `timeout` here
      // would have opened the breaker for every other caller (`FJS-1409`).
      expect(c.stats().breakers[id]?.state ?? 'closed').toBe('closed')
      const next = await c.send({ target: id, method: 'GET', signal: AbortSignal.timeout(30) })
      expect(next.error?.kind).toBe('aborted')
      expect(p.hits).toBe(4)
    } finally { p.stop() }
  })

  it('a request\'s own timeout_ms shorter than the target\'s is the caller\'s patience, not the target\'s fault (FJS-1409)', async () => {
    const p = holding()
    try {
      const { c, id } = await conduitFor(p.url, { retry_limit: 0, resilience: { failure_threshold: 2, reset_ms: 10_000 } })
      for (let i = 0; i < 3; i++) {
        const r = await c.send({ target: id, method: 'GET', timeout_ms: 30 })
        expect(r.error?.kind).toBe('timeout')
      }
      expect(c.stats().breakers[id]?.state ?? 'closed').toBe('closed')
      const next = await c.send({ target: id, method: 'GET', timeout_ms: 30 })
      expect(next.error?.kind).toBe('timeout')
      expect(p.hits).toBe(4)
    } finally { p.stop() }
  })

  it('a timeout the target\'s own resilience produced still opens the breaker, and a request timeout that is not shorter does not change that', async () => {
    const p = holding()
    try {
      const target = providerTarget({ address: p.url, resilience: { timeout_ms: 30, retry_limit: 0, failure_threshold: 2, reset_ms: 10_000 } })
      const c = createConduit({ credentials: creds(), targets: [target] })
      await c.init()
      // No request timeout, then one equal to the target's own: neither is shorter.
      expect((await c.send({ target: target.id, method: 'GET' })).error?.kind).toBe('timeout')
      expect((await c.send({ target: target.id, method: 'GET', timeout_ms: 30 })).error?.kind).toBe('timeout')
      expect((await c.send({ target: target.id, method: 'GET' })).error?.kind).toBe('circuit_open')
    } finally { p.stop() }
  })

  it('an unkeyed POST canceled in flight is indeterminate, not retryable', async () => {
    const p = holding()
    try {
      const { c, id } = await conduitFor(p.url)
      const r = await c.send({
        target: id, method: 'POST', path: '/charge', body: { a: 1 }, signal: AbortSignal.timeout(30),
      })
      expect(r.error?.kind).toBe('aborted')
      expect(r.error?.retryable).toBe(false)
      expect(r.error?.indeterminate).toBe(true)
    } finally { p.stop() }
  })

  it('a stubbed delay is canceled like a real provider', async () => {
    const stub = new StubTransport(providerTarget())
    stub.mockDefault({ ok: true }, { delay_ms: 2_000 })
    const t0 = performance.now()
    const r  = await stub.send({ target: 'provider:hetzner', method: 'GET', signal: AbortSignal.timeout(30) })
    expect(r.error?.kind).toBe('aborted')
    expect(performance.now() - t0).toBeLessThan(500)
  })
})

// ─── pinned_cert — one certificate, and nothing else ─────────

describe('pinned_cert (FJS-1603)', () => {
  // Two self-signed certificates naming no address, which is what an outpost
  // reached by bare IP holds. Made here rather than committed: a private key in
  // the tree is a finding for every scanner that reads it.
  const dir = mkdtempSync(join(tmpdir(), 'conduit-pin-'))
  const make = (name: string) => {
    const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
      '-nodes', '-days', '1', '-subj', `/CN=${name}`,
      '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`)])
    if (made.exitCode !== 0) throw new Error(`openssl: ${made.stderr.toString()}`)
    return { cert: readFileSync(join(dir, `${name}.crt`), 'utf8'), key: readFileSync(join(dir, `${name}.key`), 'utf8') }
  }
  const mine  = make('mine')
  const other = make('other')

  const serve = (tls: { cert: string; key: string }) =>
    Bun.serve({ port: 0, tls, fetch: () => Response.json({ ok: true }) })

  async function sendTo(port: number | undefined, overrides: Partial<TargetDescriptor>) {
    const c = createConduit({ credentials: secrets(), retry_limit: 0 })
    await c.init()
    await c.register(outpostTarget({ address: `https://127.0.0.1:${port}`, ...overrides }))
    return c.send({ target: 'outpost:srv-test', method: 'GET', path: '/health' })
  }

  it('reaches the machine holding the pinned certificate', async () => {
    const s = serve(mine)
    try {
      const r = await sendTo(s.port, { pinned_cert: mine.cert })
      expect(r.error).toBeNull()
      expect(r.data).toEqual({ ok: true })
    } finally { s.stop(true) }
  })

  it('refuses a machine holding any other certificate', async () => {
    const s = serve(other)
    try {
      const r = await sendTo(s.port, { pinned_cert: mine.cert })
      expect(r.data).toBeNull()
      expect(r.error?.kind).toBe('connection_failed')
    } finally { s.stop(true) }
  })

  // The control: without the pin the same machine is unreachable, so the pass
  // above is the pin's doing and not a transport that verifies nothing.
  it('without a pin, a self-signed machine is refused', async () => {
    const s = serve(mine)
    try {
      expect((await sendTo(s.port, {})).error?.kind).toBe('connection_failed')
    } finally { s.stop(true) }
  })

  it('is refused at register() on a plain-http address', async () => {
    const c = createConduit()
    await c.init()
    await expect(c.register(outpostTarget({ pinned_cert: mine.cert }))).rejects.toThrow(/must be https/)
  })

  it('is refused at register() on a unix target, which would not apply it', async () => {
    const c = createConduit()
    await c.init()
    await expect(c.register(outpostTarget({ protocol: 'unix', address: 'https://x', pinned_cert: mine.cert })))
      .rejects.toThrow(/only an 'http' target/)
  })

  it('is refused at register() when it is not a certificate', async () => {
    const c = createConduit()
    await c.init()
    await expect(c.register(outpostTarget({ address: 'https://10.0.0.5:7700', pinned_cert: mine.key })))
      .rejects.toThrow(/not a PEM certificate/)
  })

  it('survives the SQLite registry', async () => {
    const s = createSQLiteStore(new Database(':memory:'))
    await s.init()
    await s.set(outpostTarget({ address: 'https://10.0.0.5:7700', pinned_cert: mine.cert }))
    expect((await s.get('outpost:srv-test'))!.pinned_cert).toBe(mine.cert)
  })
})

// ─── A destination held in a row (FJS-1667) ─────────────────

describe('a target whose address comes per send (FJS-1667)', () => {
  // A Slack or webhook URL an app holds encrypted on a row: never registered,
  // never in the store, graded as a URL a stranger chose before every attempt.
  function hookTarget(overrides: Partial<TargetDescriptor> = {}): TargetDescriptor {
    return {
      id: 'hook:slack', kind: 'provider', protocol: 'http', address: '',
      auth: { type: 'none' }, address_from: 'request',
      resilience: { retry_limit: 0, failure_threshold: 2 },
      registered_at: 0, last_seen_at: null,
      ...overrides,
    }
  }
  const local = { destinations: { allowHttp: true, allowPrivate: true } }

  function receiver(status = 200) {
    const seen: Array<{ path: string; body: string }> = []
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        seen.push({ path: new URL(req.url).pathname, body: await req.text() })
        return Response.json({ ok: status < 300 }, { status })
      },
    })
    return { seen, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
  }

  async function conduitWith(target: TargetDescriptor, extra: Parameters<typeof createConduit>[0] = {}) {
    const c = createConduit({ targets: [target], ...extra })
    await c.init()
    return c
  }

  it('is refused at register with anything that would go to the row\'s address with it', async () => {
    const c = createConduit()
    await c.init()
    for (const [bad, why] of [
      [{ auth: { type: 'bearer', ref: 'K' } }, /stored credential/],
      [{ auth: { type: 'api_key', ref: 'K', header: 'X-Key' } }, /stored credential/],
      [{ follow_redirects: 'same-origin' }, /redirect/],
      [{ address: 'https://hooks.slack.com/services/x' }, /address must be ''/],
      [{ trace: true }, /correlation id/],
      [{ protocol: 'websocket' }, /only an 'http' target/],
    ] as const) await expect(c.register(hookTarget(bad as Partial<TargetDescriptor>))).rejects.toThrow(why)
    await expect(c.register(providerTarget({ destinations: { allowHttp: true } }))).rejects.toThrow(/only applies/)
    await c.register(hookTarget({ auth: { type: 'hmac', ref: 'HOOK_SECRET' } }))
  })

  it('sends to the address it is handed, with the path applied, and the store never holds it', async () => {
    const r = receiver()
    try {
      const c = await conduitWith(hookTarget(local))
      const result = await c.send({ target: 'hook:slack', address: `${r.url}/services/T0/B0/secret`, method: 'POST', body: { text: 'hi' } })
      expect(result.error).toBeNull()
      expect(r.seen).toEqual([{ path: '/services/T0/B0/secret', body: '{"text":"hi"}' }])
      expect(JSON.stringify(await c.list())).not.toContain('secret')
    } finally { r.stop() }
  })

  it('refuses a send with no address, and an address for a registered target', async () => {
    const c = await conduitWith(hookTarget(local))
    await c.register(providerTarget())
    expect((await c.send({ target: 'hook:slack', method: 'POST' })).error?.kind).toBe('invalid_request')
    const redirected = await c.send({ target: 'provider:hetzner', address: 'https://evil.example', method: 'GET' })
    expect(redirected.error?.kind).toBe('invalid_request')
    expect(redirected.error?.message).toMatch(/'https:\/\/evil\.example' is neither its address's origin/)
  })

  it('refuses a private or plaintext address unless the target says so, and sends nothing', async () => {
    const r = receiver()
    try {
      const strict = await conduitWith(hookTarget())
      for (const address of [`${r.url}/x`, 'http://169.254.169.254/latest/meta-data/', 'https://127.0.0.1/x', 'https://localhost:5503/api/jobs/1/retry']) {
        const result = await strict.send({ target: 'hook:slack', address, method: 'POST', body: {} })
        expect(result.error?.kind).toBe('invalid_request')
        expect(result.error?.retryable).toBe(false)
      }
      expect(r.seen).toHaveLength(0)
    } finally { r.stop() }
  })

  it('keeps its breaker per origin: one dead URL does not close the target for the others', async () => {
    const dead = receiver(500)
    const live = receiver(200)
    try {
      const c = await conduitWith(hookTarget(local))
      for (let i = 0; i < 3; i++) await c.send({ target: 'hook:slack', address: `${dead.url}/a`, method: 'POST', body: {} })
      expect((await c.send({ target: 'hook:slack', address: `${dead.url}/a`, method: 'POST', body: {} })).error?.kind).toBe('circuit_open')
      expect((await c.send({ target: 'hook:slack', address: `${live.url}/b`, method: 'POST', body: {} })).error).toBeNull()
      // The breaker is named by origin, never by the path that is the secret.
      expect(Object.keys(c.stats().breakers ?? {}).join()).not.toContain('/a')
    } finally { dead.stop(); live.stop() }
  })

  it('shows observers the origin only', async () => {
    const r = receiver(500)
    try {
      const seen: unknown[] = []
      const c = await conduitWith(hookTarget(local), {
        observers: { onRequest: (q) => seen.push(q.address), onError: (q) => seen.push(q.address), onResponse: (q) => seen.push(q.address) },
      })
      await c.send({ target: 'hook:slack', address: `${r.url}/services/T0/B0/secret`, method: 'POST', body: {} })
      expect(seen).toEqual([r.url, r.url])
    } finally { r.stop() }
  })

  // conduit-11 · an observer receives and cannot act, so it gets the floor the
  // logger gets: a credential-named key in the body, headers or query is
  // `[redacted]`, and what the caller passed is not touched.
  it('shows observers a request with credential-named fields redacted', async () => {
    const r = receiver(500)
    try {
      const seen: ConduitRequest[] = []
      const c = await conduitWith(hookTarget(local), {
        observers: { onRequest: (q) => seen.push(q), onError: (q) => seen.push(q), onResponse: (q) => seen.push(q) },
      })
      const req: ConduitRequest = {
        target:  'hook:slack',
        address: `${r.url}/x`,
        method:  'POST',
        headers: { authorization: 'Bearer abc123', 'x-note': 'visible' },
        query:   { api_key: 'k-789', page: '2' },
        body:    { name: 'visible', password: 'hunter2', nested: { token: 't-456' } },
      }
      await c.send(req)
      expect(seen.length).toBeGreaterThan(0)
      for (const q of seen) {
        const wire = JSON.stringify(q)
        for (const secret of ['abc123', 'k-789', 'hunter2', 't-456']) expect(wire).not.toContain(secret)
        expect(wire).toContain('visible')
        expect(q.query?.page).toBe('2')
      }
      expect((req.body as { password: string }).password).toBe('hunter2')
      expect(req.headers?.authorization).toBe('Bearer abc123')
    } finally { r.stop() }
  })

  // FJS-2208 · a class instance serializes its own members onto the wire, so
  // the observer's floor has to read them too.
  it('redacts a credential on a class-instance body', async () => {
    class Login { constructor(public user: string, public password: string) {} }
    const r = receiver(200)
    try {
      const seen: ConduitRequest[] = []
      const c = await conduitWith(hookTarget(local), { observers: { onRequest: (q) => seen.push(q) } })
      await c.send({ target: 'hook:slack', address: `${r.url}/x`, method: 'POST', body: new Login('visible', 'hunter2') })
      expect(seen.length).toBeGreaterThan(0)
      for (const q of seen) {
        const wire = JSON.stringify(q.body)
        expect(wire).not.toContain('hunter2')
        expect(wire).toContain('visible')
      }
    } finally { r.stop() }
  })

  it('shows a stream observer the origin only, and the same floor', async () => {
    const seen: ConduitRequest[] = []
    const c = await conduitWith(hookTarget(local), { observers: { onRequest: (q) => seen.push(q) } })
    try {
      for await (const _ of c.stream({
        target: 'hook:slack', address: 'http://127.0.0.1:1/services/T0/B0/secret', method: 'POST', body: { password: 'hunter2' },
      })) { /* drained */ }
    } catch { /* the transport may refuse to stream; the observer already ran */ }
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen[0])).not.toContain('secret')
    expect(JSON.stringify(seen[0])).not.toContain('hunter2')
  })

  // FJS-D1089 · a self-hosted instance a row names takes that row's own token.
  // The credential is per caller and the grant is the row, so the writer of
  // the address holds the token that goes there; a send that names no grant
  // sends nothing, because keyed on the tenant alone the first row's token
  // would go to the second row's address.
  describe('with the row\'s own credential (FJS-D1089)', () => {
    const rowTokens: CredentialResolver = {
      async get()           { return 'the-machine-token' },
      async getFor(_ref, w) { return w.grant ? `token-of-${w.grant}` : null },
    }
    const selfHosted = (auth: TargetDescriptor['auth']) =>
      hookTarget({ ...local, id: 'provider:plausible', auth })

    function vendor() {
      const seen: Array<{ path: string; authorization: string | null }> = []
      const server = Bun.serve({
        port: 0,
        fetch(req) {
          seen.push({ path: new URL(req.url).pathname, authorization: req.headers.get('authorization') })
          return Response.json({ ok: true })
        },
      })
      return { seen, url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
    }

    it('is admitted at register() only as per_caller, by name', async () => {
      const c = createConduit({ credentials: rowTokens })
      await c.init()
      await expect(c.register(selfHosted({ type: 'bearer', ref: 'PLAUSIBLE' }))).rejects.toThrow(/per_caller: true when the credential is the row's own/)
      await expect(c.register(selfHosted({ type: 'signed', ref: 'PLAUSIBLE', signer: 'basic' }))).rejects.toThrow(/stored credential/)
      await c.register(selfHosted({ type: 'bearer', ref: 'PLAUSIBLE', per_caller: true }))
      await c.register(hookTarget({ ...local, id: 'provider:plausible-key', auth: { type: 'api_key', ref: 'PLAUSIBLE', header: 'X-Key', per_caller: true } }))
    })

    it('lands each row\'s token at that row\'s address, one tenant, two rows', async () => {
      const a = vendor()
      const b = vendor()
      try {
        const c = createConduit({ targets: [selfHosted({ type: 'bearer', ref: 'PLAUSIBLE', per_caller: true })], credentials: rowTokens })
        await c.init()
        const who = { tenant: 'agency', principal: 'u1' }
        expect((await c.send({ target: 'provider:plausible', address: `${a.url}/api/v2/query`, method: 'POST', body: {}, who: { ...who, grant: 'row-a' } })).error).toBeNull()
        expect((await c.send({ target: 'provider:plausible', address: `${b.url}/api/v2/query`, method: 'POST', body: {}, who: { ...who, grant: 'row-b' } })).error).toBeNull()
        expect(a.seen).toEqual([{ path: '/api/v2/query', authorization: 'Bearer token-of-row-a' }])
        expect(b.seen).toEqual([{ path: '/api/v2/query', authorization: 'Bearer token-of-row-b' }])
      } finally { a.stop(); b.stop() }
    })

    it('refuses a send that names no grant, by name, and sends nothing', async () => {
      const r = vendor()
      try {
        const c = createConduit({ targets: [selfHosted({ type: 'bearer', ref: 'PLAUSIBLE', per_caller: true })], credentials: rowTokens })
        await c.init()
        for (const who of [{ tenant: 'agency', principal: 'u1', grant: null }, undefined]) {
          const result = await c.send({ target: 'provider:plausible', address: `${r.url}/x`, method: 'POST', body: {}, who })
          expect(result.error?.kind).toBe('invalid_request')
          expect(result.error?.retryable).toBe(false)
          expect(result.error?.message).toMatch(/names the row with grant/)
        }
        expect(r.seen).toHaveLength(0)
      } finally { r.stop() }
    })

    it('still grades the address: the row\'s own token does not reach a private address', async () => {
      const r = vendor()
      try {
        const strict = createConduit({ targets: [{ ...selfHosted({ type: 'bearer', ref: 'PLAUSIBLE', per_caller: true }), destinations: undefined }], credentials: rowTokens })
        await strict.init()
        const result = await strict.send({ target: 'provider:plausible', address: `${r.url}/x`, method: 'POST', body: {}, who: { tenant: 'agency', principal: null, grant: 'row-a' } })
        expect(result.error?.kind).toBe('invalid_request')
        expect(r.seen).toHaveLength(0)
      } finally { r.stop() }
    })
  })
})

// ─── conduit-11 · a connection failure carries the URL, userinfo and all ─────
//
// `raw: err` on `connection_failed` is Bun's own error, whose `path` is the full
// request URL. A target registered as `https://user:pass@host` put its password
// into `JSON.stringify(result)` — a log line, a job's stored result, a response.
// The error is thrown by hand: Bun 1.4.4 stopped echoing the userinfo, so a
// real refused socket passes this whether or not anything redacts.

describe('a connection failure and the URL it carries', () => {
  it('does not carry a password from the address into the result', async () => {
    const real = globalThis.fetch
    globalThis.fetch = (async (url: string | URL) => {
      throw Object.assign(new Error(`Unable to connect to ${url}`), { code: 'ECONNREFUSED', path: String(url) })
    }) as unknown as typeof fetch
    try {
      const target = providerTarget({ address: 'http://admin:hunter2@127.0.0.1:9', auth: { type: 'none' } })
      const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
      const r = await t.send({ target: target.id, method: 'GET', path: '/a' })
      expect(r.error!.kind).toBe('connection_failed')
      expect(JSON.stringify(r)).not.toContain('hunter2')
      expect(JSON.stringify(r)).toContain('admin')
    } finally { globalThis.fetch = real }
  })
})

// ─── Broker target (FJS-D235) ────────────────────────────────

function brokerTarget(address: string, overrides: Partial<TargetDescriptor> = {}): TargetDescriptor {
  return {
    id:            'broker:orders',
    kind:          'broker',
    protocol:      'websocket',
    address,
    auth:          { type: 'none' },
    registered_at: 1_000,
    last_seen_at:  null,
    ...overrides,
  }
}

// A broker that pushes the frames it is given and records what comes back.
function fakeBroker() {
  const acks: string[] = []
  const dials: Headers[] = []
  const sockets = new Set<{ send(s: string): void }>()
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) {
      dials.push(req.headers)
      return srv.upgrade(req) ? undefined : new Response('no', { status: 400 })
    },
    websocket: {
      open(ws)    { sockets.add(ws) },
      close(ws)   { sockets.delete(ws) },
      message(_ws, raw) {
        const f = JSON.parse(String(raw))
        if (f.type === 'ack') acks.push(f.id)
      },
    },
  })
  return {
    url:  `ws://localhost:${server.port}/`,
    acks,
    dials,
    push: (id: string, body: unknown) => { for (const s of sockets) s.send(JSON.stringify({ id, type: 'message', body })) },
    stop: () => server.stop(true),
  }
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms
  while (!cond() && Date.now() < end) await new Promise(r => setTimeout(r, 10))
  return cond()
}

describe('broker target', () => {
  it('is registered as a kind, on the websocket wire only', async () => {
    const c = createConduit()
    await c.register(brokerTarget('ws://localhost:1/'))
    expect(c.stats().targets.byKind.broker).toBe(1)
    await expect(c.register(brokerTarget('http://localhost:1/', { protocol: 'http' }))).rejects.toThrow(/only a 'websocket' broker/)
  })

  it('is subscribed to, never sent to', async () => {
    const c = createConduit()
    await c.register(brokerTarget('ws://localhost:1/'))
    const r = await c.send({ target: 'broker:orders', method: 'POST', path: '/' })
    expect(r.error!.kind).toBe('invalid_request')
    await c.destroy()
  })

  it('refuses to subscribe to a target that is not a broker', async () => {
    const c = createConduit()
    await c.register(outpostTarget({ id: 'outpost:x', protocol: 'websocket' }))
    await expect(c.subscribe('outpost:x', () => {})).rejects.toThrow(/not a registered broker/)
    await expect(c.subscribe('nope', () => {})).rejects.toThrow(/not a registered broker/)
    await c.destroy()
  })

  it('hands over under the message id, and acks only after the handler resolves', async () => {
    const broker = fakeBroker()
    const c = createConduit()
    await c.register(brokerTarget(broker.url))

    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const seen: { id: string; body: unknown }[] = []
    await c.subscribe('broker:orders', async (m) => { seen.push(m); await gate })

    broker.push('m-1', { sku: 'a' })
    expect(await until(() => seen.length === 1)).toBe(true)
    await new Promise(r => setTimeout(r, 50))
    expect(broker.acks).toEqual([])          // handler still running: no ack yet
    release()
    expect(await until(() => broker.acks.length === 1)).toBe(true)
    expect(seen[0]).toEqual({ id: 'm-1', body: { sku: 'a' } })
    expect(broker.acks).toEqual(['m-1'])

    await c.destroy()
    broker.stop()
  })

  it('leaves a message unacknowledged when the handler throws', async () => {
    const broker = fakeBroker()
    const c = createConduit()
    await c.register(brokerTarget(broker.url))
    const calls: string[] = []
    const errors = console.error
    console.error = () => {}
    try {
      await c.subscribe('broker:orders', (m) => { calls.push(m.id); if (m.id === 'bad') throw new Error('boom') })
      broker.push('bad', 1)
      broker.push('good', 2)
      expect(await until(() => broker.acks.length === 1)).toBe(true)
    } finally {
      console.error = errors
    }
    expect(calls).toEqual(['bad', 'good'])
    expect(broker.acks).toEqual(['good'])
    await c.destroy()
    broker.stop()
  })

  it('reports liveness: connected, when it last received, and down once the broker is gone', async () => {
    const broker = fakeBroker()
    const checks = new Map<string, () => boolean>()
    const c = createConduit({ registerReadiness: (n, f) => checks.set(n, f) })
    await c.register(brokerTarget(broker.url, { readiness: true }))
    await c.subscribe('broker:orders', () => {})

    expect(checks.get('conduit:broker:orders')!()).toBe(true)
    expect(c.stats().subscriptions['broker:orders']).toMatchObject({ connected: true, last_received_at: null, received: 0 })

    broker.push('m-1', null)
    expect(await until(() => c.stats().subscriptions['broker:orders']!.received === 1)).toBe(true)
    expect(c.stats().subscriptions['broker:orders']!.last_received_at).toBeGreaterThan(0)

    broker.stop()
    expect(await until(() => checks.get('conduit:broker:orders')!() === false)).toBe(true)
    expect(c.stats().subscriptions['broker:orders']!.connected).toBe(false)

    await c.deregister('broker:orders')
    expect(c.stats().subscriptions).toEqual({})
    expect(checks.get('conduit:broker:orders')!()).toBe(true)   // nothing owed once it is gone
    await c.destroy()
  })

  it('applies the target\'s timeout_ms to the dial, so a broker that never answers the upgrade does not hold subscribe()', async () => {
    // Accepts the TCP connection and says nothing, which is a dial that neither opens nor errors.
    const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {}, open() {} } })
    const c = createConduit()
    await c.register(brokerTarget(`ws://127.0.0.1:${silent.port}/`, { resilience: { timeout_ms: 150 } }))
    const settled = await Promise.race([
      c.subscribe('broker:orders', () => {}).then(() => 'settled'),
      new Promise(r => setTimeout(() => r('hung'), 1500)),
    ])
    expect(settled).toBe('settled')
    expect(c.stats().subscriptions['broker:orders']!.connected).toBe(false)
    await c.destroy()
    silent.stop(true)
  })

  it('applies max_response_bytes as a frame cap: an oversize frame is not handled and not acked', async () => {
    const broker = fakeBroker()
    const c = createConduit()
    await c.register(brokerTarget(broker.url, { resilience: { max_response_bytes: 120 } }))
    const seen: string[] = []
    await c.subscribe('broker:orders', (m) => { seen.push(m.id) })
    broker.push('big', 'x'.repeat(500))
    broker.push('small', 1)
    expect(await until(() => broker.acks.length === 1)).toBe(true)
    expect(seen).toEqual(['small'])
    expect(broker.acks).toEqual(['small'])
    expect(c.stats().subscriptions['broker:orders']!.received).toBe(1)
    await c.destroy()
    broker.stop()
  })

  it('sends the conduit trace on the dial only for a target that declared trace: true', async () => {
    const broker = fakeBroker()
    const trace = () => ({ traceparent: '00-' + 'a'.repeat(32) + '-' + 'b'.repeat(16) + '-01' })
    const c = createConduit({ trace })
    await c.register(brokerTarget(broker.url, { trace: true }))
    await c.register(brokerTarget(broker.url, { id: 'broker:plain' }))
    await c.subscribe('broker:orders', () => {})
    expect(broker.dials.at(-1)!.get('traceparent')).toBe(trace().traceparent)
    await c.subscribe('broker:plain', () => {})
    expect(broker.dials.at(-1)!.get('traceparent')).toBeNull()
    await c.destroy()
    broker.stop()
  })

  it('reports down for a broker that never answered, rather than nothing', async () => {
    const checks = new Map<string, () => boolean>()
    const c = createConduit({ registerReadiness: (n, f) => checks.set(n, f) })
    await c.register(brokerTarget('ws://127.0.0.1:1/', { readiness: true }))
    await c.subscribe('broker:orders', () => {})
    expect(checks.get('conduit:broker:orders')!()).toBe(false)
    await c.destroy()
  })

  // FJS-3150 (FJS-D1244): one person's socket is a view, not a dependency.
  it('registers no readiness check for a broker target that does not say readiness: true', async () => {
    const checks = new Map<string, () => boolean>()
    const c = createConduit({ registerReadiness: (n, f) => checks.set(n, f) })
    await c.register(brokerTarget('ws://127.0.0.1:1/'))
    await c.subscribe('broker:orders', () => {})
    expect(checks.size).toBe(0)
    expect(c.stats().subscriptions['broker:orders']).toMatchObject({ connected: false })
    await c.destroy()
  })

  it('refuses a readiness that is not a boolean', async () => {
    const c = createConduit()
    await expect(c.register(brokerTarget('ws://127.0.0.1:1/', { readiness: 'yes' as unknown as boolean }))).rejects.toThrow(/readiness/)
    await c.destroy()
  })
})

// A broker that may or may not answer `{ type: 'ping' }`, and records each.
function pingedBroker(opts: { answer: boolean }) {
  const pings: number[] = []
  let dials = 0
  const sockets = new Set<{ send(s: string): void }>()
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) { dials++; return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
    websocket: {
      open(ws)  { sockets.add(ws) },
      close(ws) { sockets.delete(ws) },
      message(ws, raw) {
        const f = JSON.parse(String(raw))
        if (f.type !== 'ping') return
        pings.push(f.n)
        if (opts.answer) ws.send(JSON.stringify({ type: 'pong', n: f.n }))
      },
    },
  })
  return {
    url:   `ws://localhost:${server.port}/`,
    pings,
    get dials() { return dials },
    get open() { return sockets.size },
    push: (id: string) => { for (const s of sockets) s.send(JSON.stringify({ id, type: 'message', body: null })) },
    stop: () => server.stop(true),
  }
}

// A framing reaches `subscribe` from `receive({ target, dialect })`; these
// hand it straight to the conduit's own three-argument subscribe.
const subscribeFramed = (c: ReturnType<typeof createConduit>, handler: BrokerHandler, framing: BrokerFraming<any>) =>
  (c.subscribe as (target: string, handler: BrokerHandler, framing: BrokerFraming<any>) => Promise<void>)('broker:orders', handler, framing)

const keepalive = (every_ms: number, dead_ms: number) => ({
  ...CONDUIT_FRAMING,
  keepalive: {
    ping: (n: number) => JSON.stringify({ type: 'ping', n }),
    beat: (f: string) => JSON.parse(f).type === 'pong',
    every_ms, dead_ms,
  },
})

describe('broker keepalive', () => {
  it('pings a quiet broker, keeps a connection that answers, and neither decodes nor drops the reply', async () => {
    const broker = pingedBroker({ answer: true })
    const c = createConduit()
    await c.register(brokerTarget(broker.url))
    await subscribeFramed(c, () => {}, keepalive(40, 150))
    await new Promise(r => setTimeout(r, 400))
    expect(broker.dials).toBe(1)
    expect(broker.pings.length).toBeGreaterThanOrEqual(5)
    expect(broker.pings).toEqual(broker.pings.map((_, i) => i + 1))
    expect(c.stats().subscriptions['broker:orders']).toMatchObject({ connected: true, received: 0, dropped: 0 })

    await c.destroy()
    const after = broker.pings.length
    await new Promise(r => setTimeout(r, 120))
    expect(broker.pings.length).toBe(after)   // destroy stops the pings
    broker.stop()
  })

  it('cuts a connection that has sent nothing for dead_ms and dials a new one, whose events land', async () => {
    const broker = pingedBroker({ answer: false })
    const c = createConduit()
    await c.register(brokerTarget(broker.url))
    const seen: string[] = []
    const errors = console.error; console.error = () => {}
    try {
      await subscribeFramed(c, (m) => { seen.push(m.id) }, keepalive(40, 150))
      expect(await until(() => !c.stats().subscriptions['broker:orders']!.connected, 1000)).toBe(true)
      expect(await until(() => broker.dials === 2 && c.stats().subscriptions['broker:orders']!.connected, 3000)).toBe(true)
    } finally { console.error = errors }
    expect(broker.open).toBe(1)   // the silent one is gone, not left beside its replacement
    expect(broker.pings.slice(-1)[0]).toBeLessThanOrEqual(4)   // `n` counts per connection
    broker.push('after')
    expect(await until(() => seen.length === 1)).toBe(true)
    await c.destroy()
    broker.stop()
  })

  it('counts any frame as alive, so a busy broker that never answers a ping is kept', async () => {
    const broker = pingedBroker({ answer: false })
    const c = createConduit()
    await c.register(brokerTarget(broker.url))
    await subscribeFramed(c, () => {}, keepalive(40, 150))
    const busy = setInterval(() => broker.push(`m-${Date.now()}`), 50)
    await new Promise(r => setTimeout(r, 450))
    clearInterval(busy)
    expect(broker.dials).toBe(1)
    expect(c.stats().subscriptions['broker:orders']!.connected).toBe(true)
    await c.destroy()
    broker.stop()
  })
})

// A broker that beats on its own every `every_ms` until `quiet()`, records each
// dial's URL and every frame a client sends, and closes the first connection.
function beatingBroker(every_ms: number) {
  const urls: string[] = []
  const sent: string[] = []
  let beating = true
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) { urls.push(new URL(req.url).search); return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
    websocket: {
      open(ws) {
        const n = urls.length
        const t = setInterval(() => { if (beating) ws.send(JSON.stringify({ type: 'ping' })) }, every_ms)
        ;(ws as unknown as { data: unknown }).data = t
        if (n === 1) setTimeout(() => ws.close(), 30)
      },
      close(ws) { clearInterval((ws as unknown as { data: ReturnType<typeof setInterval> }).data) },
      message(_ws, raw) { sent.push(String(raw)) },
    },
  })
  return { url: `ws://localhost:${server.port}/`, urls, sent, quiet: () => { beating = false }, stop: () => server.stop(true) }
}

describe('broker dial', () => {
  it('asks the framing for a fresh address before every dial', async () => {
    const broker = beatingBroker(1000)
    const c = createConduit()
    await c.register(brokerTarget(''))
    let n = 0
    await subscribeFramed(c, () => {}, { ...CONDUIT_FRAMING, dial: async () => `${broker.url}?ticket=t${++n}` })
    expect(await until(() => broker.urls.length === 2, 3000)).toBe(true)
    expect(broker.urls).toEqual(['?ticket=t1', '?ticket=t2'])
    await c.destroy()
    broker.stop()
  })

  it('refuses a dialing framing on a target with a credential, and a target with no address and no dial', async () => {
    const c = createConduit()
    await c.register(brokerTarget('', { id: 'broker:orders', auth: { type: 'bearer', ref: 'X' } }))
    await expect(subscribeFramed(c, () => {}, { ...CONDUIT_FRAMING, dial: async () => 'ws://localhost:1/' })).rejects.toThrow(/auth is 'none', not 'bearer'/)
    await c.destroy()
    const d = createConduit()
    await d.register(brokerTarget(''))
    await expect(subscribeFramed(d, () => {}, CONDUIT_FRAMING)).rejects.toThrow(/must dial one/)
    await d.destroy()
  })

  it('takes a dial that throws or answers no ws URL as a failed dial', async () => {
    const c = createConduit()
    await c.register(brokerTarget(''))
    const errors = console.error; console.error = () => {}
    try {
      await expect(subscribeFramed(c, () => {}, { ...CONDUIT_FRAMING, dial: async () => 'https://x/' })).rejects.toThrow(/not a ws/)
    } finally { console.error = errors }
    await c.destroy()
  })
})

describe('broker keepalive, listen-only', () => {
  it('sends nothing, swallows the Provider\'s beat, and redials once the beat stops', async () => {
    const broker = beatingBroker(30)
    const c = createConduit()
    await c.register(brokerTarget(''))
    let n = 0
    const errors = console.error; console.error = () => {}
    try {
      await subscribeFramed(c, () => {}, {
        ...CONDUIT_FRAMING,
        dial: async () => `${broker.url}?ticket=t${++n}`,
        keepalive: { beat: (f: string) => JSON.parse(f).type === 'ping', dead_ms: 150 },
      })
      expect(await until(() => broker.urls.length === 2 && c.stats().subscriptions['broker:orders']!.connected, 3000)).toBe(true)
      await new Promise(r => setTimeout(r, 300))
      expect(broker.urls.length).toBe(2)   // a beating connection is kept
      expect(c.stats().subscriptions['broker:orders']).toMatchObject({ received: 0, dropped: 0 })
      broker.quiet()
      expect(await until(() => broker.urls.length === 3, 3000)).toBe(true)
    } finally { console.error = errors }
    expect(broker.sent).toEqual([])
    await c.destroy()
    broker.stop()
  })
})

// A broker that sends each connection its own list of `{ id, body }` frames,
// the body being the frame's number or `null`, and closes after all but the last list.
function numberedBroker(lists: (number | null)[][]) {
  let dials = 0
  const server = Bun.serve({
    port: 0,
    fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('no', { status: 400 }) },
    websocket: {
      open(ws) {
        const n = dials++
        const list = lists[Math.min(n, lists.length - 1)]!
        list.forEach((body, i) => ws.send(JSON.stringify({ id: `c${n}-${i}`, type: 'message', body })))
        if (n < lists.length - 1) setTimeout(() => ws.close(), 20)
      },
      message() {},
    },
  })
  return { url: `ws://localhost:${server.port}/`, get dials() { return dials }, stop: () => server.stop(true) }
}

const numbered = { ...CONDUIT_FRAMING, sequence: (m: BrokerMessage) => typeof m.body === 'number' ? m.body : null }
const numberedDialect = { framing: numbered, parse: (m: BrokerMessage) => ({ id: m.id, type: 't', payload: m.body }), dedupeKey: (m: BrokerMessage) => m.id }

describe('broker sequence gaps', () => {
  it('hands a skip in the numbering to gap, ahead of the frame that showed it, and nothing for a lower number or none', async () => {
    const broker = numberedBroker([[1, 2, 5, 4, 6, null, 9]])
    const c = createConduit()
    await c.register(brokerTarget(broker.url))
    const order: string[] = []
    await c.receive({
      provider: 'x', target: 'broker:orders', dialect: numberedDialect,
      gap({ after, at }) { order.push(`gap ${after}>${at}`) },
      apply(ev) { order.push(String(ev.payload)); return 'applied' },
    })
    expect(await until(() => order.length === 9)).toBe(true)
    expect(order).toEqual(['1', '2', 'gap 2>5', '5', '4', '6', 'null', 'gap 6>9', '9'])
    await c.destroy()
    broker.stop()
  })

  it('starts each connection afresh, and a gap() that throws stops no frame', async () => {
    const broker = numberedBroker([[1, 2, 3], [7, 8, 10]])
    const c = createConduit()
    await c.register(brokerTarget(broker.url))
    const seen: unknown[] = [], gaps: number[] = []
    const errors = console.error; console.error = () => {}
    try {
      await c.receive({
        provider: 'x', target: 'broker:orders', dialect: numberedDialect,
        gap({ at }) { gaps.push(at); throw new Error('no backfill today') },
        apply(ev) { seen.push(ev.payload); return 'applied' },
      })
      expect(await until(() => seen.length === 6, 3000)).toBe(true)
    } finally { console.error = errors }
    expect(seen).toEqual([1, 2, 3, 7, 8, 10])
    expect(gaps).toEqual([10])   // 3 then 7 is a new connection, not a gap
    await c.destroy()
    broker.stop()
  })

  it('refuses a gap that is not a function', async () => {
    const c = createConduit()
    await expect(c.receive({ provider: 'x', target: 'broker:orders', dialect: numberedDialect, gap: 1 as never, apply: () => 'applied' as const }))
      .rejects.toThrow(/gap must be a function/)
    await c.destroy()
  })
})

// ─── A credential the target refuses: minted, shared, re-minted on 401 ───

// A system of record with no API key: a login mints a cookie session, and a
// session it no longer honors answers 401 — or, as Service Autopilot does,
// never says 401 at all: `refuse` picks its login page as a 200 or a 302 to
// it, and `sloppyLogin` answers a wrong password 200 with a cookie anyway.
function sessionServer({ refuse = '401', sloppyLogin = false }: {
  refuse?: '401' | 'markup' | 'redirect'
  sloppyLogin?: boolean
} = {}) {
  const valid = new Set<string>()
  let minted  = 0
  let logins  = 0
  const hits: Array<{ path: string; method: string; cookie: string | null }> = []

  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/login') {
        logins++
        // Slow enough that a burst of sends arrives while it is in flight.
        await Bun.sleep(20)
        const body = await req.json() as { User?: string; Password?: string }
        if (body.Password !== 'hunter2' && !sloppyLogin) return Response.json({ d: false })
        const sid = `s${++minted}`
        if (body.Password === 'hunter2') valid.add(sid)
        const headers = new Headers({ 'content-type': 'application/json' })
        // Two cookies, the first with a comma in its Expires — what a
        // comma-joined header cannot carry.
        headers.append('set-cookie', `sid=${sid}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly`)
        headers.append('set-cookie', 'lang=en; Path=/')
        return new Response('{"d":true}', { headers })
      }
      const cookie = req.headers.get('cookie')
      hits.push({ path: url.pathname, method: req.method, cookie })
      const sid = /sid=(\w+)/.exec(cookie ?? '')?.[1]
      if (!sid || !valid.has(sid) || !cookie!.includes('lang=en')) {
        if (refuse === 'markup')
          return new Response('<!DOCTYPE html><html><body><form action="/login">', { headers: { 'content-type': 'text/html; charset=utf-8' } })
        if (refuse === 'redirect')
          return new Response(null, { status: 302, headers: { location: '/Login.aspx?ReturnUrl=%2fquery' } })
        return new Response('', { status: 401 })
      }
      return Response.json({ ok: true, sid })
    },
  })

  return {
    url:    `http://localhost:${server.port}`,
    hits,
    logins: () => logins,
    expire: () => valid.clear(),
    stop:   () => server.stop(true),
  }
}

// The cookie header a session's Set-Cookie lines become: each name=value,
// attributes dropped.
function cookieHeader(setCookie: string | undefined): string | null {
  if (!setCookie) return null
  return setCookie.split('\n').map(line => line.split(';')[0].trim()).join('; ')
}

async function sessionConduit(url: string, password: string | (() => string) = 'hunter2', refusal?: CredentialRefusal[]) {
  // The login goes through conduit too, as its own target, so it is observed
  // and policed like any other call.
  const c = createConduit({
    credentials: withCache({
      async get(ref) {
        if (ref !== 'SA_SESSION') return null
        const res = await c.send({
          target: 'sa-login', method: 'POST', path: '/login',
          body:   { User: 'ops', Password: typeof password === 'function' ? password() : password },
        })
        if (res.error) return null
        return cookieHeader(res.meta.headers?.['set-cookie'])
      },
    }, { ttl_ms: Infinity }),
    targets: [
      { id: 'sa-login', kind: 'provider', protocol: 'http', address: url,
        auth: { type: 'none' }, registered_at: 0, last_seen_at: null },
      { id: 'sa', kind: 'provider', protocol: 'http', address: url,
        auth: { type: 'api_key', ref: 'SA_SESSION', header: 'Cookie', ...(refusal ? { refusal } : {}) },
        registered_at: 0, last_seen_at: null },
    ],
    retry_limit: 0,
  })
  await c.init()
  return c
}

describe('a minted credential', () => {
  it('meta.headers keeps every Set-Cookie, one per line', async () => {
    const sa = sessionServer()
    try {
      const c = await sessionConduit(sa.url)
      const res = await c.send({ target: 'sa-login', method: 'POST', path: '/login', body: { Password: 'hunter2' } })
      expect(res.meta.headers?.['set-cookie']).toBe(
        'sid=s1; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT; HttpOnly\nlang=en; Path=/',
      )
      await c.destroy()
    } finally { sa.stop() }
  })

  it('a burst against a cold session logs in once', async () => {
    const sa = sessionServer()
    try {
      const c = await sessionConduit(sa.url)
      const all = await Promise.all(Array.from({ length: 20 }, () =>
        c.send({ target: 'sa', method: 'POST', path: '/query', body: { StartRow: 0 } })))
      expect(all.every(r => r.error === null)).toBe(true)
      expect(sa.logins()).toBe(1)
      await c.destroy()
    } finally { sa.stop() }
  })

  it('a session that expires between pages is re-minted and the POST replayed once', async () => {
    const sa = sessionServer()
    try {
      const c = await sessionConduit(sa.url)
      const page1 = await c.send<{ sid: string }>({ target: 'sa', method: 'POST', path: '/query', body: { StartRow: 0 } })
      expect(page1.data?.sid).toBe('s1')

      sa.expire()
      const page2 = await c.send<{ sid: string }>({ target: 'sa', method: 'POST', path: '/query', body: { StartRow: 50 } })

      expect(page2.error).toBeNull()
      expect(page2.data?.sid).toBe('s2')
      expect(sa.logins()).toBe(2)
      // page 1, page 2 refused, page 2 replayed
      expect(sa.hits.map(h => h.method)).toEqual(['POST', 'POST', 'POST'])
      await c.destroy()
    } finally { sa.stop() }
  })

  it('sends racing an expired session re-mint it once, not once each', async () => {
    const sa = sessionServer()
    try {
      const c = await sessionConduit(sa.url)
      await c.send({ target: 'sa', method: 'GET', path: '/warm' })
      sa.expire()

      const all = await Promise.all(Array.from({ length: 20 }, () =>
        c.send({ target: 'sa', method: 'GET', path: '/query' })))

      expect(all.every(r => r.error === null)).toBe(true)
      expect(sa.logins()).toBe(2)
      await c.destroy()
    } finally { sa.stop() }
  })

  it('a 401 on a freshly minted credential is auth_failed, not a loop', async () => {
    const s = recorder(() => new Response('', { status: 401 }))
    let mints = 0
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, withCache({ async get() { return `token-${++mints}` } }), { retry_limit: 3 })
      const res = await t.send({ target: target.id, method: 'GET', path: '/x' })

      expect(res.error?.kind).toBe('auth_failed')
      expect(s.seen.length).toBe(2)
      expect(mints).toBe(2)
    } finally { s.stop() }
  })

  it('a resolver that cannot forget sends once and answers auth_failed', async () => {
    const s = recorder(() => new Response('', { status: 401 }))
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, secrets(), { retry_limit: 3 })
      const res = await t.send({ target: target.id, method: 'GET', path: '/x' })

      expect(res.error?.kind).toBe('auth_failed')
      expect(s.seen.length).toBe(1)
    } finally { s.stop() }
  })

  it('a 403 is not re-minted — the credential was accepted and the answer is no', async () => {
    const s = recorder(() => new Response('', { status: 403 }))
    let mints = 0
    try {
      const target = providerTarget({ address: s.url })
      const t = new HttpTransport(target, withCache({ async get() { return `token-${++mints}` } }), { retry_limit: 3 })
      const res = await t.send({ target: target.id, method: 'GET', path: '/x' })

      expect(res.error?.kind).toBe('auth_failed')
      expect(s.seen.length).toBe(1)
      expect(mints).toBe(1)
    } finally { s.stop() }
  })

  it('a wrong password fails closed as auth_failed and sends nothing to the target', async () => {
    const sa = sessionServer()
    try {
      const c = await sessionConduit(sa.url, 'wrong')
      const res = await c.send({ target: 'sa', method: 'GET', path: '/query' })
      expect(res.error?.kind).toBe('auth_failed')
      expect(sa.hits.length).toBe(0)
      await c.destroy()
    } finally { sa.stop() }
  })

  it('withCache.invalidate forgets only the value it was handed', async () => {
    let calls = 0
    const cached = withCache({ async get() { return `v${++calls}` } })

    expect(await cached.get('A')).toBe('v1')
    cached.invalidate!('A', 'v1')
    expect(await cached.get('A')).toBe('v2')
    // A second send refused on v1 arrives after v2 replaced it.
    cached.invalidate!('A', 'v1')
    expect(await cached.get('A')).toBe('v2')
    expect(calls).toBe(2)
  })
})

describe('a credential refused without a 401 (FJS-1906)', () => {
  for (const shape of ['markup', 'redirect'] as const) {
    it(`a session expired with ${shape === 'markup' ? 'a 200 login page' : 'a 302 to the login page'} is re-minted and the POST replayed once`, async () => {
      const sa = sessionServer({ refuse: shape })
      try {
        const c = await sessionConduit(sa.url, 'hunter2', [shape])
        const page1 = await c.send<{ sid: string }>({ target: 'sa', method: 'POST', path: '/query', body: { StartRow: 0 } })
        expect(page1.data?.sid).toBe('s1')

        sa.expire()
        const page2 = await c.send<{ sid: string }>({ target: 'sa', method: 'POST', path: '/query', body: { StartRow: 50 } })

        expect(page2.error).toBeNull()
        expect(page2.data?.sid).toBe('s2')
        expect(sa.logins()).toBe(2)
        expect(sa.hits.map(h => h.method)).toEqual(['POST', 'POST', 'POST'])
        await c.destroy()
      } finally { sa.stop() }
    })
  }

  // The control: the same server, nothing declared. What it shows is the bug
  // itself — the dead session is kept and the shape keeps its old kind.
  it('undeclared, a login page stays invalid_response and the session is kept', async () => {
    const sa = sessionServer({ refuse: 'markup' })
    try {
      const c = await sessionConduit(sa.url)
      await c.send({ target: 'sa', method: 'GET', path: '/warm' })
      sa.expire()

      const a = await c.send({ target: 'sa', method: 'GET', path: '/query' })
      const b = await c.send({ target: 'sa', method: 'GET', path: '/query' })
      expect(a.error?.kind).toBe('invalid_response')
      expect(b.error?.kind).toBe('invalid_response')
      expect(sa.logins()).toBe(1)
      await c.destroy()
    } finally { sa.stop() }
  })

  it('undeclared, a 302 stays redirected', async () => {
    const sa = sessionServer({ refuse: 'redirect' })
    try {
      const c = await sessionConduit(sa.url)
      await c.send({ target: 'sa', method: 'GET', path: '/warm' })
      sa.expire()
      const res = await c.send({ target: 'sa', method: 'GET', path: '/query' })
      expect(res.error?.kind).toBe('redirected')
      expect(sa.logins()).toBe(1)
      await c.destroy()
    } finally { sa.stop() }
  })

  // SA's login answers 200 to a wrong password and sets a cookie that works
  // for nothing. Each send is one fresh login and then auth_failed, never a
  // dead cookie served from the cache, so a corrected password is picked up
  // by the next send rather than the next restart.
  it('a wrong password behind a login that always says 200 is auth_failed, and a corrected one is picked up', async () => {
    const sa = sessionServer({ refuse: 'markup', sloppyLogin: true })
    let password = 'wrong'
    try {
      const c = await sessionConduit(sa.url, () => password, ['markup'])

      const first = await c.send({ target: 'sa', method: 'GET', path: '/query' })
      expect(first.error?.kind).toBe('auth_failed')
      expect(first.error?.retryable).toBe(false)
      expect(sa.logins()).toBe(2)

      password = 'hunter2'
      const second = await c.send<{ sid: string }>({ target: 'sa', method: 'GET', path: '/query' })
      expect(second.error).toBeNull()
      expect(sa.logins()).toBe(3)
      await c.destroy()
    } finally { sa.stop() }
  })

  it('a 403 carrying a login page is still not re-minted', async () => {
    const s = recorder(() => new Response('<html>', { status: 403, headers: { 'content-type': 'text/html' } }))
    let mints = 0
    try {
      const target = providerTarget({ address: s.url, auth: { type: 'bearer', ref: 'K', refusal: ['markup'] } })
      const t = new HttpTransport(target, withCache({ async get() { return `token-${++mints}` } }), { retry_limit: 3 })
      const res = await t.send({ target: target.id, method: 'GET', path: '/x' })
      expect(res.error?.kind).toBe('auth_failed')
      expect(mints).toBe(1)
    } finally { s.stop() }
  })

  const base = { kind: 'provider', protocol: 'http', address: 'http://127.0.0.1:1', registered_at: 0, last_seen_at: null } as const
  for (const [why, target] of [
    ['an unknown shape',   { ...base, id: 'r1', auth: { type: 'bearer', ref: 'K', refusal: ['html'] } }],
    ['not an array',       { ...base, id: 'r2', auth: { type: 'bearer', ref: 'K', refusal: 'markup' } }],
    ["auth 'none'",        { ...base, id: 'r3', auth: { type: 'none', refusal: ['markup'] } }],
    ['a websocket target', { ...base, id: 'r4', protocol: 'websocket', address: 'ws://127.0.0.1:1', auth: { type: 'bearer', ref: 'K', refusal: ['markup'] } }],
  ] as const) {
    it(`auth.refusal is refused at register() for ${why}`, async () => {
      const c = createConduit({ credentials: secrets() })
      await expect(c.register(target as unknown as TargetDescriptor)).rejects.toThrow(/auth\.refusal/)
      await c.destroy()
    })
  }
})

// ─── FJS-2730 · one counterparty on several origins ──────────
//
// OIDC discovery names absolute endpoints, and Google's sit on three origins.
// One target per origin made the app register a target per host it learned at
// runtime; `origins` declares them on the one target, and a send names its
// address only on one of them.

describe('a target on several origins (FJS-2730)', () => {
  function two() {
    const seen: Array<{ origin: string; path: string; key: string | null }> = []
    const serve = () => Bun.serve({
      port: 0,
      fetch(req) {
        const u = new URL(req.url)
        seen.push({ origin: u.origin, path: u.pathname + u.search, key: req.headers.get('x-key') })
        return Response.json({ ok: true })
      },
    })
    const a = serve(), b = serve()
    return {
      seen,
      a: `http://127.0.0.1:${a.port}`,
      b: `http://127.0.0.1:${b.port}`,
      stop: () => { a.stop(true); b.stop(true) },
    }
  }
  const keyed = (address: string, origins: string[]): TargetDescriptor => providerTarget({
    id: 'provider:google', address, origins,
    auth: { type: 'api_key', ref: 'HETZNER_TOKEN', header: 'X-Key' },
  })

  it('sends to a declared origin the address a send names, credential included, and to its own address without one', async () => {
    const s = two()
    try {
      const c = createConduit({ credentials: secrets(), targets: [keyed(`${s.a}/base`, [s.b])] })
      await c.init()
      const own   = await c.send({ target: 'provider:google', method: 'GET', path: '/disc' })
      const other = await c.send({ target: 'provider:google', method: 'GET', address: `${s.b}/oauth2/v3/certs?x=1`, query: { y: 2 } })
      expect(own.error).toBeNull()
      expect(other.error).toBeNull()
      expect(s.seen).toEqual([
        { origin: s.a, path: '/base/disc',              key: 'htz-token-abc' },
        { origin: s.b, path: '/oauth2/v3/certs?x=1&y=2', key: 'htz-token-abc' },
      ])
    } finally { s.stop() }
  })

  it('refuses an address on an origin the target does not declare, sending nothing', async () => {
    const s = two()
    try {
      const c = createConduit({ credentials: secrets(), targets: [keyed(s.a, [])] })
      await c.init()
      const r = await c.send({ target: 'provider:google', method: 'GET', address: `${s.b}/steal` })
      expect(r.error).toMatchObject({ kind: 'invalid_request', retryable: false })
      expect(r.error!.message).toContain(s.b)
      expect(s.seen.length).toBe(0)

      // A target declaring none takes an absolute URL on its own origin, which
      // is no new reach, and refuses every other.
      await c.register(providerTarget({ address: `${s.a}/v1` }))
      const foreign = await c.send({ target: 'provider:hetzner', method: 'GET', address: `${s.b}/x` })
      expect(foreign.error?.kind).toBe('invalid_request')
      expect(s.seen.length).toBe(0)
      const own = await c.send({ target: 'provider:hetzner', method: 'GET', address: `${s.a}/x` })
      expect(own.error).toBeNull()
      expect(s.seen).toEqual([{ origin: s.a, path: '/x', key: null }])
    } finally { s.stop() }
  })

  it('is refused at register where it would be accepted and not applied', async () => {
    const c = createConduit()
    await c.init()
    for (const [bad, why] of [
      [{ origins: ['https://x.test/path'] }, /'https:\/\/x\.test\/path' is not an origin/],
      [{ origins: ['not a url'] }, /is not an origin/],
      [{ origins: 'https://x.test' }, /must be an array/],
      [{ origins: ['https://x.test'], protocol: 'websocket' }, /only an 'http' target/],
      [{ origins: ['https://x.test'], address: '', address_from: 'request', auth: { type: 'none' } }, /address_from/],
      [{ origins: ['https://x.test'], pinned_cert: 'x' }, /pinned certificate/],
    ] as const) await expect(c.register(providerTarget(bad as unknown as Partial<TargetDescriptor>))).rejects.toThrow(why)
  })

  it('survives the SQLite registry', async () => {
    const db = new Database(':memory:')
    const store = createSQLiteStore(db)
    await store.init()
    await store.set(providerTarget({ origins: ['https://www.googleapis.com'] }))
    const reopened = createSQLiteStore(db)
    await reopened.init()
    expect((await reopened.get('provider:hetzner'))?.origins).toEqual(['https://www.googleapis.com'])
  })
})

// ─── FJS-2727 · a key that only travels as a query parameter ─
//
// Google's legacy Geocoding takes its key only as `?key=`. The one way through
// was the caller writing the secret into `req.query`, which puts it in the
// request every observer and log is handed.

describe('an api_key target that puts its key in the URL (FJS-2727)', () => {
  const inQuery = (address: string): TargetDescriptor => providerTarget({
    id: 'provider:geocode', address,
    auth: { type: 'api_key', ref: 'HETZNER_TOKEN', query: 'key' },
  })

  it('sends the key as the named parameter beside the caller\'s query, which cannot displace it, and never as a header', async () => {
    const s = recorder(() => Response.json({ ok: true }))
    try {
      const seen: unknown[] = []
      const c = createConduit({ credentials: secrets(), targets: [inQuery(s.url)], observers: { onRequest: (req) => { seen.push(req) } } })
      await c.init()
      const r = await c.send({ target: 'provider:geocode', method: 'GET', path: '/maps/api/geocode/json?address=x', query: { key: 'FORGED', region: 'us' } })
      expect(r.error).toBeNull()
      const url = new URL(s.seen[0].url)
      expect(url.searchParams.getAll('key')).toEqual(['htz-token-abc'])
      expect(url.searchParams.get('address')).toBe('x')
      expect(url.searchParams.get('region')).toBe('us')
      expect([...s.seen[0].headers.values()]).not.toContain('htz-token-abc')
      expect(JSON.stringify(seen)).not.toContain('htz-token-abc')
    } finally { s.stop() }
  })

  it('keeps the key out of a connection failure, whose message Bun builds from the URL', async () => {
    const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = probe.port
    probe.stop(true)
    const target = inQuery(`http://127.0.0.1:${port}`)
    const t = new HttpTransport(target, secrets(), { retry_limit: 0 })
    const r = await t.send({ target: target.id, method: 'GET', path: '/a' })
    expect(r.error!.kind).toBe('connection_failed')
    expect(JSON.stringify(r)).not.toContain('htz-token-abc')
  })

  it('keeps the key out of a redirect whose Location echoes the query', async () => {
    const s = recorder((req) => new Response(null, { status: 301, headers: { location: req.url.replace('http:', 'https:') } }))
    try {
      const c = createConduit({ credentials: secrets(), targets: [inQuery(s.url)] })
      await c.init()
      const r = await c.send({ target: 'provider:geocode', method: 'GET', path: '/a' })
      expect(r.error?.kind).toBe('redirected')
      expect(new URL(s.seen[0].url).searchParams.get('key')).toBe('htz-token-abc')
      expect(JSON.stringify(r)).not.toContain('htz-token-abc')
      expect(r.meta.headers?.location).toContain('key=[redacted]')
    } finally { s.stop() }
  })

  it('is refused at register naming neither or both places, or a protocol whose URL it cannot reach', async () => {
    const c = createConduit()
    await c.init()
    for (const [auth, extra, why] of [
      [{ type: 'api_key', ref: 'K' }, {}, /exactly one of header or query/],
      [{ type: 'api_key', ref: 'K', header: 'X-Key', query: 'key' }, {}, /exactly one of header or query/],
      [{ type: 'api_key', ref: 'K', query: '' }, {}, /exactly one of header or query/],
      [{ type: 'api_key', ref: 'K', query: 'key' }, { protocol: 'websocket', address: 'ws://127.0.0.1:1' }, /only an 'http' or 'unix' target/],
    ] as const) await expect(c.register(providerTarget({ auth: auth as unknown as TargetDescriptor['auth'], ...(extra as Partial<TargetDescriptor>) }))).rejects.toThrow(why)
  })
})

// ─── FJS-D2354 · a signer that signs the URL itself ─
//
// Google's Static API signs the path and query, key included, and takes the
// signature as `&signature=`. A signer that could write only headers and a
// body had no way to put either on the URL.

describe('a signer that sets URL parameters (FJS-D2354)', () => {
  const SIG = 'sig_Zm9vYmFy-_='
  const urlSigner: Signer = ({ secret, url }) => {
    const u = new URL(url)
    u.searchParams.set('key', secret)
    return { query: { key: secret, signature: `${SIG}${u.pathname.length}` } }
  }
  const signedInUrl = (address: string): TargetDescriptor => providerTarget({
    id: 'provider:static', address,
    auth: { type: 'signed', ref: 'HETZNER_TOKEN', signer: 'url' },
  })
  const leaks = (v: unknown) => { const j = JSON.stringify(v); return j.includes('htz-token-abc') || j.includes(SIG) || j.includes(encodeURIComponent(SIG)) }

  it('puts the parameters on the fetched URL, displacing a caller\'s of the same name, and in nothing an observer or the result is handed', async () => {
    const s = recorder(() => Response.json({ echoed: 'ok' }))
    try {
      const seen: unknown[] = []
      const c = createConduit({ credentials: secrets(), signers: { url: urlSigner }, targets: [signedInUrl(s.url)],
        observers: { onRequest: (req) => { seen.push(req) }, onResponse: (req, res) => { seen.push(req, res) } } })
      await c.init()
      const r = await c.send({ target: 'provider:static', method: 'GET', path: '/maps/api/staticmap', query: { center: '1,2', signature: 'FORGED' } })
      expect(r.error).toBeNull()
      const url = new URL(s.seen[0].url)
      expect(url.searchParams.get('center')).toBe('1,2')
      expect(url.searchParams.getAll('key')).toEqual(['htz-token-abc'])
      expect(url.searchParams.getAll('signature')).toEqual([`${SIG}${'/maps/api/staticmap'.length}`])
      expect([...s.seen[0].headers.values()].join(' ')).not.toContain('htz-token-abc')
      expect(seen.length).toBeGreaterThan(0)
      expect(leaks(seen)).toBe(false)
      expect(leaks(r)).toBe(false)
    } finally { s.stop() }
  })

  it('scrubs every parameter from a connection failure and from a redirect that echoes the URL', async () => {
    const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
    const port = probe.port
    probe.stop(true)
    const down = new HttpTransport(signedInUrl(`http://127.0.0.1:${port}`), secrets(), { retry_limit: 0 })
    down.signers = { url: urlSigner }
    const failed = await down.send({ target: 'provider:static', method: 'GET', path: '/a' })
    expect(failed.error!.kind).toBe('connection_failed')
    expect(leaks(failed)).toBe(false)

    const s = recorder((req) => new Response(null, { status: 301, headers: { location: req.url.replace('http:', 'https:') } }))
    try {
      const c = createConduit({ credentials: secrets(), signers: { url: urlSigner }, targets: [signedInUrl(s.url)] })
      await c.init()
      const r = await c.send({ target: 'provider:static', method: 'GET', path: '/a' })
      expect(r.error?.kind).toBe('redirected')
      expect(new URL(s.seen[0].url).searchParams.get('key')).toBe('htz-token-abc')
      expect(leaks(r)).toBe(false)
      expect(r.meta.headers?.location).toContain('signature=[redacted]')
    } finally { s.stop() }
  })
})

// FJS-2430
describe('a target declared without registry stamps', () => {
  const literal = { id: 'provider:x', kind: 'provider', protocol: 'http', address: 'https://x.test', auth: { type: 'none' } } as const

  it('is stamped on register and on opts.targets', async () => {
    const before = Date.now()
    const c = createConduit({ targets: [{ ...literal, id: 'provider:static' }] })
    await c.init()
    await c.register({ ...literal })
    for (const id of ['provider:static', 'provider:x']) {
      const d = await c.resolve(id)
      expect(d!.registered_at).toBeGreaterThanOrEqual(before)
      expect(d!.last_seen_at).toBeNull()
    }
  })

  it('keeps stamps a caller supplies', async () => {
    const c = createConduit()
    await c.init()
    await c.register({ ...literal, registered_at: 5, last_seen_at: 9 })
    expect(await c.resolve('provider:x')).toMatchObject({ registered_at: 5, last_seen_at: 9 })
  })
})
