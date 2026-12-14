// client-transport.test.ts — the browser client's transport rule.
//
// The rule, from the README:
//
//   "Service proxy — CRUD methods prefer WebSocket when connected, fall back to
//    HTTP automatically. File uploads always use HTTP (multipart/form-data)."
//
// WebSockets are the default when one is available; HTTP is the fallback. Two
// methods did not follow it — `restore` and `invoke` were unconditionally HTTP,
// so a custom method was the only service call that ignored a live connection.
//
// And the fallback had a hole with no bottom: `_httpFallback`'s default branch
// called `svc.call()`, which is `_wsCall()`, which routes to `_httpFallback`
// when the socket is down. A custom method with no connection recursed between
// the two forever — asynchronously, so there was no stack overflow to point at
// it. The call simply never settled, which is the worst way for this to fail.

import { describe, it, expect, mock, afterEach } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

/** Record every HTTP request the client makes, and answer them all. */
function traceHttp() {
  const seen: Array<{ method: string; path: string; action: string | null }> = []
  globalThis.fetch = mock(async (url: unknown, init: Record<string, unknown> = {}) => {
    const headers = (init.headers ?? {}) as Record<string, string>
    seen.push({
      method: (init.method as string) ?? 'GET',
      path:   String(url).replace('http://localhost:3000', ''),
      action: headers['X-Service-Method'] ?? headers['x-service-method'] ?? null,
    })
    return new Response('{"ok":true}', {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }) as never
  return seen
}

const client = () => createJunctionClient({ url: 'http://localhost:3000', timeout: 2_000 })

/** A client that believes it has a live socket, recording what it sends. */
function withFakeSocket() {
  const c = client() as unknown as {
    _wsReady: boolean
    _ws: { send(payload: string): void }
    _wsCallMap: Map<string, { resolve(v: unknown): void }>
    service(name: string): Record<string, (...a: never[]) => Promise<unknown>>
  }
  const sent: Array<Record<string, unknown>> = []
  c._wsReady = true
  c._ws = {
    send(payload: string) {
      const frame = JSON.parse(payload)
      sent.push(frame)
      // Answer immediately so the awaiting promise settles.
      queueMicrotask(() => c._wsCallMap.get(String(frame.id))?.resolve({ ok: true }))
    },
  }
  return { c, sent }
}

describe('with no socket, everything falls back to HTTP and settles', () => {
  // Each of these hung indefinitely before the fallback stopped recursing.
  it('call() on a custom method', async () => {
    const seen = traceHttp()
    await client().service('orders').call('pay', 3, {})
    expect(seen).toEqual([{ method: 'POST', path: '/orders/3', action: 'pay' }])
  })

  it('action()', async () => {
    const seen = traceHttp()
    await client().service('orders').invoke('pay', 3, {})
    expect(seen).toEqual([{ method: 'POST', path: '/orders/3', action: 'pay' }])
  })

  it('restore()', async () => {
    const seen = traceHttp()
    await client().service('orders').restore(3)
    expect(seen).toEqual([{ method: 'PUT', path: '/orders/3', action: 'restore' }])
  })

  // A COLLECTION-level action — one about the whole service rather than a row.
  // The bridge has always dispatched on the X-Service-Method header BEFORE it
  // looks at params.id, so the server could always take one; this client
  // interpolated the id unconditionally, so the only way to reach it was to
  // invent a throwaway id and post to `/orders/null`. Found writing basecamp's
  // fleet-wide event feed, where there is no subject row to name.
  it('an action with no id posts to the service root', async () => {
    const seen = traceHttp()
    await client().service('orders').invoke('summary')
    expect(seen).toEqual([{ method: 'POST', path: '/orders', action: 'summary' }])
  })

  it('an explicit null id is the same thing', async () => {
    const seen = traceHttp()
    await client().service('orders').invoke('summary', null)
    expect(seen).toEqual([{ method: 'POST', path: '/orders', action: 'summary' }])
  })

  it('a collection action carries its own query, plainly', async () => {
    // Plainly: `?limit=50`, not the `$`-prefixed directive syntax
    // buildQueryString emits. An action declares its own query vocabulary.
    const seen = traceHttp()
    await client().service('orders').invoke('summary', null, null, { limit: 50, status: 'paid' })
    expect(seen).toEqual([{ method: 'POST', path: '/orders?limit=50&status=paid', action: 'summary' }])
  })

  it('undefined is dropped and null is SENT — they are different answers', async () => {
    // `null` used to be dropped with `undefined`, so *where the column is null*
    // asked for every row instead of the null ones and nothing said so
    // (`FJS-450`). It survives the round trip as null now, not as the string
    // "null" — `undefined` stays the way to say *no opinion*.
    const seen = traceHttp()
    await client().service('orders')
      .invoke('summary', null, null, { limit: 50, kind: null, skip: undefined })
    expect(seen).toEqual([{ method: 'POST', path: '/orders?limit=50&kind=null', action: 'summary' }])
  })
})

describe('with a socket, the socket wins', () => {
  const overSocket = async (call: (svc: Record<string, (...a: never[]) => Promise<unknown>>) => Promise<unknown>) => {
    const httpSeen = traceHttp()
    const { c, sent } = withFakeSocket()
    await call(c.service('orders'))
    return { sent, httpSeen }
  }

  it('a custom method goes over WS, not HTTP', async () => {
    const { sent, httpSeen } = await overSocket(svc => svc.invoke('pay' as never, 3 as never))
    expect(httpSeen).toEqual([])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: 'service_call', service: 'orders', method: 'pay' })
    expect((sent[0].meta as Record<string, unknown>).id).toBe(3)
  })

  it('restore goes over WS, not HTTP', async () => {
    const { sent, httpSeen } = await overSocket(svc => svc.restore(3 as never))
    expect(httpSeen).toEqual([])
    expect(sent[0]).toMatchObject({ type: 'service_call', service: 'orders', method: 'restore' })
  })

  it('and so does ordinary CRUD, unchanged', async () => {
    const { sent, httpSeen } = await overSocket(svc => svc.get(3 as never))
    expect(httpSeen).toEqual([])
    expect(sent[0]).toMatchObject({ method: 'get' })
  })
})

describe('the documented exception', () => {
  it('a payload carrying a File goes over HTTP even with a socket up', async () => {
    const httpSeen = traceHttp()
    const { c, sent } = withFakeSocket()
    await c.service('orders').invoke(
      'attach' as never,
      3 as never,
      { receipt: new File(['x'], 'r.txt') } as never,
    )
    expect(sent).toEqual([])                       // never reached the socket
    expect(httpSeen).toHaveLength(1)
    expect(httpSeen[0].action).toBe('attach')
  })
})

describe('the workspace survives the switch to WebSocket', () => {
  // The bug this pins: setWorkspace() puts X-Workspace-Id on every HTTP
  // request, and the socket has no per-call headers at all — the server sees
  // only the upgrade request's. So an app that scopes by workspace worked
  // until the socket connected and then answered 'workspace_id required' on
  // every call, pointing at the app rather than at the transport that dropped
  // the scope. Found by building a real UI on it.
  //
  // It rides `meta.workspaceId` because meta is the field the server reads,
  // It is no longer spelled separately: the workspace is one PER-CALL HEADER
  // among however many an app declares (`setCallHeader`), and it rides the
  // frame under `meta.headers` like the rest. Server-side only names the app
  // declared in `http.callHeaders` are lifted onto ctx.caller.headers, plus
  // junction's own — identity stays with the connection, established at
  // upgrade. test/call-headers.test.ts is the mechanism; this is the
  // regression that the workspace still works over both.

  it('HTTP sends it as a header', async () => {
    const seen: Array<Record<string, string>> = []
    globalThis.fetch = mock(async (_url: unknown, init: Record<string, unknown> = {}) => {
      seen.push((init.headers ?? {}) as Record<string, string>)
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    }) as never

    const c = client()
    c.setWorkspace('ws-1')
    await c.service('orders').get(3)
    // Lowercased: header names are case-insensitive on the wire, and one
    // spelling is what keeps the HTTP map and the socket's merge comparable.
    expect(seen[0]['x-workspace-id']).toBe('ws-1')
  })

  it('WS sends it on the frame', async () => {
    const { c, sent } = withFakeSocket()
    ;(c as unknown as { setWorkspace(id: string): void }).setWorkspace('ws-1')
    await c.service('orders').get(3 as never)
    expect((sent[0].meta as Record<string, unknown>).headers)
      .toEqual({ 'x-workspace-id': 'ws-1' })
  })

  it('and omits it entirely when no workspace is set', async () => {
    const { c, sent } = withFakeSocket()
    await c.service('orders').get(3 as never)
    expect((sent[0].meta as Record<string, unknown>)?.headers).toBeUndefined()
  })
})

// A raw route — a PDF, a CSV, an @@export stream — is fetched with the same
// credentials a call carries. A link cannot carry a bearer token, so without
// this a page had to read client.token into a fetch of its own.
describe('client.fetch, a raw route with this client\'s credentials', () => {
  function answer(status: number, body: string, type = 'application/pdf') {
    const seen: Array<{ url: string; headers: Headers }> = []
    globalThis.fetch = mock(async (url: unknown, init: RequestInit = {}) => {
      seen.push({ url: String(url), headers: new Headers(init.headers) })
      return new Response(body, { status, headers: { 'content-type': type } })
    }) as never
    return seen
  }

  it('sends the token and the call headers under the api prefix, and answers the Response', async () => {
    const seen = answer(200, '%PDF-1.7')
    const c = createJunctionClient({ url: 'http://localhost:3000', apiPrefix: '/api', token: 'tok' })
    c.setWorkspace('ws_1')
    const res = await c.fetch('/reports/Revenue/pdf?currency=USD')
    expect(seen[0].url).toBe('http://localhost:3000/api/reports/Revenue/pdf?currency=USD')
    expect(seen[0].headers.get('authorization')).toBe('Bearer tok')
    expect(Object.keys(c.callHeaders()).length).toBeGreaterThan(0)
    for (const [k, v] of Object.entries(c.callHeaders())) expect(seen[0].headers.get(k)).toBe(v)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(await res.text()).toBe('%PDF-1.7')
  })

  it('throws what a call throws: the server\'s message, with the status as code', async () => {
    answer(403, '{"message":"Customers cannot export this report"}', 'application/json')
    const c = createJunctionClient({ url: 'http://localhost:3000', token: 'tok' })
    await expect(c.fetch('/reports/Revenue/csv')).rejects.toMatchObject({ status: 403, message: 'Customers cannot export this report' })
  })

  it('tells the app a 401 is a session gone, as a call does', async () => {
    answer(401, '{"message":"Session expired"}', 'application/json')
    const c = createJunctionClient({ url: 'http://localhost:3000', token: 'tok' })
    let heard = 0
    c.on('unauthorized', () => { heard++ })
    await expect(c.fetch('/reports/Revenue/pdf')).rejects.toMatchObject({ status: 401 })
    expect(heard).toBe(1)
  })
})
