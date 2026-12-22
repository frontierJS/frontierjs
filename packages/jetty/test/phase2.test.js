// Phase 2 unit tests.
//
// Coverage:
//   - Adapter contract: validateAdapter accepts/rejects
//   - Schema cache: load, persist, reconcile w/ mock adapter
//   - Auth flow: signIn/signOut/hydrate, token storage + broadcast
//   - Message routing: init, service:call (generic + auth special case), errors
//   - PagePort.request(): RPC pattern, timeout, error response

let pass = 0
let fail = 0
function ok(msg)        { pass++; console.log('  ✓', msg) }
function bad(msg, info) { fail++; console.log('  ✗', msg); if (info) console.log('     →', info) }
function group(name)    { console.log(`\n[${name}]`) }

// --- mocks ---

function mockPort(name) {
  const messages            = []
  const msgListeners        = []
  const disconnectListeners = []
  let connected = true
  return {
    name,
    postMessage(msg) {
      if (!connected) throw new Error('port closed')
      messages.push(msg)
    },
    disconnect() { if (connected) { connected = false; for (const fn of disconnectListeners) fn() } },
    onMessage:    { addListener(fn) { msgListeners.push(fn) } },
    onDisconnect: { addListener(fn) { disconnectListeners.push(fn) } },
    _emitMessage(msg) { for (const fn of msgListeners) fn(msg) },
    _emitDisconnect() { connected = false; for (const fn of disconnectListeners) fn() },
    _isConnected: () => connected,
    _messages:    () => messages,
  }
}

function mockStorage() {
  const m = new Map()
  const area = {
    get(keys) {
      const out = {}
      const list = Array.isArray(keys) ? keys : (typeof keys === 'string' ? [keys] : null)
      if (list) {
        for (const k of list) if (m.has(k)) out[k] = m.get(k)
      } else if (keys && typeof keys === 'object') {
        for (const k of Object.keys(keys)) out[k] = m.has(k) ? m.get(k) : keys[k]
      } else {
        for (const [k, v] of m) out[k] = v
      }
      return Promise.resolve(out)
    },
    set(items) { for (const [k, v] of Object.entries(items)) m.set(k, v); return Promise.resolve() },
    remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const k of list) m.delete(k)
      return Promise.resolve()
    },
    clear() { m.clear(); return Promise.resolve() },
  }
  return { local: area, sync: area, session: area, _map: m }
}

function mockAdapter({ schemaVersion = null, schema = null, services = {}, autoConnect = true } = {}) {
  let connected = autoConnect
  let token = null
  let _url = null
  const subs   = new Map()
  const events = { connect: new Set(), disconnect: new Set(), reconnected: new Set(), error: new Set() }
  const calls  = []
  return {
    async connect(opts = {}) { connected = true; _url = opts.url; token = opts.token ?? null; for (const fn of events.connect) fn() },
    async disconnect()       { connected = false; for (const fn of events.disconnect) fn() },
    isConnected()            { return connected },
    async setToken(t)        { token = t },
    async call(service, method, args) {
      calls.push({ service, method, args })
      const key = `${service}.${method}`
      if (services[key]) return services[key](args)
      throw new Error(`no mock for ${key}`)
    },
    async subscribe(channel, handler) { subs.set(channel, handler); return () => subs.delete(channel) },
    on(event, fn) { events[event]?.add(fn); return () => events[event]?.delete(fn) },
    async fetchSchema() { return schema ? { version: schemaVersion, schema } : null },
    async getServerSchemaVersion() { return schemaVersion },
    // test helpers
    _calls: () => calls,
    _emit:  (event, ...args) => { for (const fn of events[event] || []) fn(...args) },
    _token: () => token,
  }
}

// --- adapter contract ---

group('adapter contract')
{
  const { validateAdapter } = await import('../src/junction/adapter.js')

  // Conformant adapter passes
  const good = mockAdapter()
  try { validateAdapter(good); ok('validateAdapter accepts conformant adapter') }
  catch (e) { bad('rejected conformant adapter', e.message) }

  // Missing required method
  const bad1 = { connect: () => {}, disconnect: () => {}, isConnected: () => true /* no .call */ }
  try { validateAdapter(bad1); bad('validateAdapter accepted missing .call') }
  catch (e) {
    if (/call/.test(e.message)) ok('validateAdapter reports missing .call')
    else bad('error message lacks method name', e.message)
  }

  // Non-object
  try { validateAdapter(null); bad('validateAdapter accepted null') }
  catch (_e) { ok('validateAdapter rejects null') }
}

// --- schema cache ---

group('schema cache')
{
  const { makeSchemaCache } = await import('../src/junction/schema-cache.js')

  // No prior cache; server has v1 schema
  {
    const adapter = mockAdapter({ schemaVersion: 'v1', schema: { tables: ['x'] } })
    const storage = mockStorage()
    const cache = makeSchemaCache({ adapter, storage })

    await cache.load() // empty
    if (cache.current === null) ok('cache empty after load() w/ no storage')

    await cache.reconcile()
    if (cache.current?.version === 'v1') ok('reconcile fetches schema when no cache')
    else bad('reconcile did not populate', JSON.stringify(cache.current))

    if (storage._map.has('__jetty_schema__')) ok('schema persisted to storage')
    else bad('schema not persisted')
  }

  // Cache valid, server reports same version → no refetch
  {
    const adapter = mockAdapter({ schemaVersion: 'v1', schema: { tables: ['ignored'] } })
    const storage = mockStorage()
    storage._map.set('__jetty_schema__', { version: 'v1', schema: { tables: ['cached'] } })

    const cache = makeSchemaCache({ adapter, storage })
    await cache.load()
    if (cache.current?.schema?.tables?.[0] === 'cached') ok('load() restores from storage')

    await cache.reconcile()
    if (cache.current.schema.tables[0] === 'cached') ok('reconcile no-op when version matches')
    else bad('reconcile refetched unnecessarily')
  }

  // Cache stale, server reports new version → refetch
  {
    const adapter = mockAdapter({ schemaVersion: 'v2', schema: { tables: ['fresh'] } })
    const storage = mockStorage()
    storage._map.set('__jetty_schema__', { version: 'v1', schema: { tables: ['stale'] } })

    const cache = makeSchemaCache({ adapter, storage })
    await cache.load()
    await cache.reconcile()

    if (cache.current?.version === 'v2' && cache.current.schema.tables[0] === 'fresh') {
      ok('reconcile refetches on version mismatch')
    } else {
      bad('reconcile did not refetch', JSON.stringify(cache.current))
    }
  }

  // Invalidate clears cache + storage
  {
    const adapter = mockAdapter()
    const storage = mockStorage()
    storage._map.set('__jetty_schema__', { version: 'v1', schema: {} })
    const cache = makeSchemaCache({ adapter, storage })
    await cache.load()
    await cache.invalidate()
    if (cache.current === null) ok('invalidate clears in-memory cache')
    if (!storage._map.has('__jetty_schema__')) ok('invalidate clears storage')
  }
}

// --- auth flow ---

group('auth flow')
{
  const { makeAuthFlow } = await import('../src/junction/auth.js')

  function setup(services = {}) {
    const adapter = mockAdapter({ services })
    const storage = mockStorage()
    const broadcasts = []
    const pages = { broadcast: (type, payload) => { broadcasts.push({ type, payload }); return true } }
    const auth = makeAuthFlow({ adapter, storage, pages, tokenKey: 'tok' })
    return { adapter, storage, pages, broadcasts, auth }
  }

  // Successful login
  {
    const { adapter, storage, broadcasts, auth } = setup({
      'auth.signIn': async (creds) => ({ token: 'T1', user: { id: 7, email: creds.email }, expiresAt: null }),
    })
    const result = await auth.signIn({ email: 'a@b' })
    if (result.user?.id === 7) ok('signIn returns session')
    if (storage._map.get('tok') === 'T1') ok('token persisted')
    if (adapter._token() === 'T1') ok('adapter.setToken called w/ new token')
    if (broadcasts.length === 1 && broadcasts[0].type === 'session' && broadcasts[0].payload.authenticated) {
      ok('session broadcast sent after signIn')
    } else {
      bad('broadcast wrong', JSON.stringify(broadcasts))
    }
    if (auth.session.user?.id === 7) ok('session getter reflects signIn')
  }

  // Login failure (no token in response)
  {
    const { auth } = setup({
      'auth.signIn': async () => ({ user: { id: 1 } }), // missing token
    })
    try { await auth.signIn({}); bad('signIn should throw on missing token') }
    catch (_e) { ok('signIn throws on missing token in response') }
  }

  // A login that owes a second factor. Nothing is stored, nothing is upgraded,
  // and the broadcast says WAITING rather than signed in — a popup that treated
  // this as a session would show a signed-in toolbar over no session at all.
  {
    const { adapter, storage, broadcasts, auth } = setup({
      'auth.signIn':         async () => ({ awaitingCode: true, expiresAt: '2030-01-01T00:00:00.000Z' }),
      'auth.completeSignIn': async ({ code }) => code === '123456'
        ? ({ token: 'T3', user: { id: 3 } })
        : (() => { throw new Error('Invalid code') })(),
    })

    const pending = await auth.signIn({ email: 'a@b' })
    if (pending.awaitingCode === '2030-01-01T00:00:00.000Z') ok('signIn answers the pending attempt, not a session')
    if (pending.authenticated === false && pending.user === null) ok('a challenge is not authenticated')
    if (!storage._map.has('tok')) ok('a challenge persists no token')
    if (adapter._token() === null) ok('a challenge does not upgrade the connection')
    if (broadcasts.length === 1 && !broadcasts[0].payload.authenticated) {
      ok('the waiting state is broadcast — the popup that asked may already be gone')
    } else {
      bad('challenge broadcast wrong', JSON.stringify(broadcasts))
    }

    // A wrong code leaves the attempt exactly where it was: still nothing stored.
    try { await auth.completeSignIn('000000'); bad('a wrong code should throw') }
    catch { ok('a wrong code throws') }
    if (!storage._map.has('tok')) ok('a wrong code stores nothing')

    // PAIRED: the right one finishes every half login does.
    broadcasts.length = 0
    const session = await auth.completeSignIn('123456')
    if (session.user?.id === 3 && session.authenticated) ok('completeSignIn returns the session')
    if (storage._map.get('tok') === 'T3') ok('completeSignIn persists the token')
    if (adapter._token() === 'T3') ok('completeSignIn upgrades the connection')
    if (broadcasts.length === 1 && broadcasts[0].payload.authenticated) ok('completeSignIn broadcasts the session')
  }

  // A SPENT attempt clears the waiting state and says so; a merely wrong code
  // does not. The pair is the test — clearing on every refusal would close the
  // popup's box on a ticket that still has four attempts left.
  {
    let spent = false
    const { broadcasts, auth } = setup({
      'auth.signIn':         async () => ({ awaitingCode: true, expiresAt: '2030-01-01T00:00:00.000Z' }),
      'auth.completeSignIn': async () => {
        throw Object.assign(new Error('Invalid code'), { retryable: !spent })
      },
    })
    await auth.signIn({})
    broadcasts.length = 0

    try { await auth.completeSignIn('000000') } catch {}
    if (auth.session.awaitingCode && broadcasts.length === 0) ok('a retryable refusal keeps the attempt waiting, and broadcasts nothing')
    else bad('a retryable refusal moved the waiting state', JSON.stringify({ session: auth.session, broadcasts }))

    spent = true
    try { await auth.completeSignIn('000000') } catch {}
    if (!auth.session.awaitingCode && broadcasts.length === 1 && !broadcasts[0].payload.awaitingCode) {
      ok('a spent attempt clears the waiting state and broadcasts it')
    } else {
      bad('a spent attempt left the popup waiting', JSON.stringify({ session: auth.session, broadcasts }))
    }
  }

  // The ticket never reaches a page or a port: `completeSignIn` takes a code and
  // nothing else, which is what makes cookie mode work unchanged.
  {
    let seen = null
    const { auth } = setup({
      'auth.signIn':         async () => ({ awaitingCode: true, expiresAt: null }),
      'auth.completeSignIn': async (args) => { seen = args; return { token: 'T4', user: { id: 4 } } },
    })
    await auth.signIn({})
    await auth.completeSignIn('654321')
    if (seen && Object.keys(seen).join() === 'code') ok('the second step sends the code alone')
    else bad('the second step sent more than a code', JSON.stringify(seen))
  }

  // Logout clears
  {
    const { adapter, storage, broadcasts, auth } = setup({
      'auth.signIn':  async () => ({ token: 'T2', user: { id: 1 } }),
      'auth.signOut': async () => ({ ok: true }),
    })
    await auth.signIn({})
    broadcasts.length = 0
    await auth.signOut()
    if (!storage._map.has('tok')) ok('signOut clears stored token')
    if (adapter._token() === null) ok('signOut clears adapter token')
    if (auth.session.user === null && auth.session.authenticated === false) ok('signOut clears session')
    if (broadcasts.length === 1 && !broadcasts[0].payload.authenticated) ok('signOut broadcasts session w/ authenticated:false')
  }

  // Hydrate w/ valid stored token
  {
    const { adapter, storage, auth } = setup({
      'auth.verify': async ({ token }) => token === 'STORED' ? { user: { id: 9 }, expiresAt: 999 } : null,
    })
    storage._map.set('tok', 'STORED')
    await auth.hydrate()
    if (auth.session.user?.id === 9) ok('hydrate verifies stored token w/ server')
    if (adapter._token() === 'STORED') ok('hydrate sets adapter token')
  }

  // Hydrate w/ invalid stored token clears it
  {
    const { storage, auth } = setup({
      'auth.verify': async () => { throw new Error('expired') },
    })
    storage._map.set('tok', 'BAD')
    await auth.hydrate()
    if (!storage._map.has('tok')) ok('hydrate clears invalid token')
    if (!auth.session.authenticated) ok('hydrate session remains logged out on bad token')
  }
}

// --- message routing via handleConnect ---

group('message routing')
{
  const { handleConnect } = await import('../src/define/harbor.js')
  const { makeHarborRegistry } = await import('../src/runtime/harbor-registry.js')
  const { PROTOCOL_VERSION } = await import('../src/runtime/protocol.js')

  // Simulate a connected port + a fake bootContext
  function _setup(services = {}) {
    const adapter = mockAdapter({ services })
    const storage = mockStorage()
    const { makePagesApi } = require0('runtime/harbor-registry.js') // helper below
    const registry = makeHarborRegistry()
    const pages = makePagesApi(registry)
    return { adapter, storage, registry, pages }
  }

  // Helper to import dynamically — Node ESM doesn't support require
  async function im(p) { return await import(`../src/${p}`) }

  // Service:call generic forwarding
  {
    const adapter = mockAdapter({ services: {
      'foo.bar': async (args) => ({ echoed: args.x }),
    }})
    const registry = makeHarborRegistry()
    const { makePagesApi } = await im('runtime/harbor-registry.js')
    const pages = makePagesApi(registry)
    const { makeAuthFlow }  = await im('junction/auth.js')
    const storage = mockStorage()
    const authFlow = makeAuthFlow({ adapter, storage, pages, tokenKey: 'tk' })
    const ctx = { adapter, storage, pages, authFlow, schemaCache: null }

    const port = mockPort(`dock:dock:v${PROTOCOL_VERSION}`)
    handleConnect(port, registry, () => ctx)
    // First message: session ack auto-sent on connect
    const initial = port._messages().find((m) => m.type === 'session')
    if (initial) ok('session ack sent on connect')

    port._messages().length = 0

    // Send service:call
    port._emitMessage({
      type: 'service:call',
      payload: { service: 'foo', method: 'bar', args: { x: 42 }, _requestId: 'req1' },
    })

    // Wait for async routing
    await new Promise((r) => setTimeout(r, 10))

    const response = port._messages().find((m) => m.type === 'response:req1')
    if (response?.payload?.value?.echoed === 42) ok('service:call routes to adapter.call and replies w/ result')
    else bad('service:call response wrong', JSON.stringify(port._messages()))
  }

  // Service:call missing service/method
  {
    const adapter = mockAdapter()
    const registry = makeHarborRegistry()
    const { makePagesApi } = await im('runtime/harbor-registry.js')
    const pages = makePagesApi(registry)
    const { makeAuthFlow }  = await im('junction/auth.js')
    const storage = mockStorage()
    const authFlow = makeAuthFlow({ adapter, storage, pages, tokenKey: 'tk' })
    const ctx = { adapter, storage, pages, authFlow, schemaCache: null }

    const port = mockPort(`dock:dock:v${PROTOCOL_VERSION}`)
    handleConnect(port, registry, () => ctx)
    port._messages().length = 0

    port._emitMessage({ type: 'service:call', payload: { _requestId: 'req2' } })
    await new Promise((r) => setTimeout(r, 10))
    const response = port._messages().find((m) => m.type === 'response:req2')
    if (response?.payload?._error) ok('service:call without service/method returns _error')
    else bad('expected _error response', JSON.stringify(port._messages()))
  }

  // A worker that cannot boot says so to the page that is waiting on it.
  {
    const registry = makeHarborRegistry()
    const port = mockPort(`dock:dock:v${PROTOCOL_VERSION}`)
    let failBoot
    const booting = new Promise((_, reject) => { failBoot = reject })
    handleConnect(port, registry, () => booting)
    port._emitMessage({
      type: 'service:call',
      payload: { service: 'x', method: 'y', _requestId: 'req3' },
    })
    await new Promise((r) => setTimeout(r, 10))
    const early = port._messages().find((m) => m.type === 'response:req3')
    failBoot(new Error('Harbor failed to boot: no adapter'))
    await new Promise((r) => setTimeout(r, 10))
    const response = port._messages().find((m) => m.type === 'response:req3')
    if (!early && /failed to boot: no adapter/.test(response?.payload?._error)) ok('a call waits for boot, and a failed boot refuses it by name')
    else bad('expected one refusal after the boot failed', JSON.stringify(port._messages()))
  }

  // A popup opened and closed before the worker is up must not be subscribed
  // afterward: its disconnect has already run, so nothing would remove it.
  {
    const { makeChannelRegistry } = await im('runtime/channel-registry.js')
    const channelRegistry = makeChannelRegistry({ adapter: mockAdapter() })
    const port = mockPort(`dock:dock:v${PROTOCOL_VERSION}`)
    let up
    const booting = new Promise((resolve) => { up = resolve })
    handleConnect(port, makeHarborRegistry(), () => booting)
    port._emitMessage({ type: 'channel:subscribe', payload: { channel: 'orders' } })
    port._emitDisconnect()
    up({ channelRegistry })
    await new Promise((r) => setTimeout(r, 10))
    if (channelRegistry.countSubscribers('orders') === 0) ok('a popup closed during boot leaves no subscription behind')
    else bad('a closed port was subscribed')
  }

  // Auth login special-cased
  {
    const adapter = mockAdapter({ services: {
      'auth.signIn': async (creds) => ({ token: 'AT', user: { email: creds.email }, expiresAt: null }),
    }})
    const registry = makeHarborRegistry()
    const { makePagesApi } = await im('runtime/harbor-registry.js')
    const pages = makePagesApi(registry)
    const { makeAuthFlow } = await im('junction/auth.js')
    const storage = mockStorage()
    const authFlow = makeAuthFlow({ adapter, storage, pages, tokenKey: 'tk' })
    const ctx = { adapter, storage, pages, authFlow, schemaCache: null }

    const port = mockPort(`dock:dock:v${PROTOCOL_VERSION}`)
    handleConnect(port, registry, () => ctx)
    port._messages().length = 0

    port._emitMessage({
      type: 'service:call',
      payload: { service: 'auth', method: 'signIn', args: { email: 'x@y' }, _requestId: 'r4' },
    })
    await new Promise((r) => setTimeout(r, 10))

    const response = port._messages().find((m) => m.type === 'response:r4')
    if (response?.payload?.value?.user?.email === 'x@y') ok('auth.signIn routes via authFlow')
    else bad('auth.signIn response wrong', JSON.stringify(response))

    if (storage._map.get('tk') === 'AT') ok('auth.signIn persists token via authFlow')

    // Should also see a session broadcast on the same port (since registry has it)
    const sessionMsg = port._messages().filter((m) => m.type === 'session' && m.payload?.authenticated)
    if (sessionMsg.length >= 1) ok('auth.signIn broadcasts session')
    else bad('expected session broadcast')
  }
}

// --- PagePort.request() ---

group('PagePort.request')
{
  const { PagePort } = await import('../src/runtime/page-port.js')

  let lastPort = null
  const runtime = { connect({ name }) { lastPort = mockPort(name); return lastPort } }
  const port = new PagePort({ type: 'dock', id: 'dock', runtime })

  // Successful request: send msg, simulate response with matching _requestId
  {
    const promise = port.request('service:call', { service: 'x', method: 'y' })

    // Find the sent message; extract the request ID
    const sent = lastPort._messages().slice(-1)[0]
    if (sent?.type === 'service:call' && sent.payload?._requestId) {
      ok('request() sends w/ _requestId in payload')
      // Simulate response
      lastPort._emitMessage({
        type: `response:${sent.payload._requestId}`,
        payload: { value: { ok: true } },
      })
      const result = await promise
      if (result?.ok === true) ok('request() resolves w/ payload.value')
      else bad('request resolution wrong', JSON.stringify(result))
    } else {
      bad('request() did not send w/ _requestId')
    }
  }

  // _error response rejects
  {
    const promise = port.request('service:call', { service: 'x', method: 'y' })
    const sent = lastPort._messages().slice(-1)[0]
    lastPort._emitMessage({
      type: `response:${sent.payload._requestId}`,
      payload: { _error: 'boom' },
    })
    try { await promise; bad('request should have rejected') }
    catch (e) {
      if (e.message === 'boom') ok('request() rejects with _error message')
      else bad('error message wrong', e.message)
    }
  }

  // Timeout
  {
    const promise = port.request('service:call', { service: 'x', method: 'y' }, { timeout: 50 })
    try { await promise; bad('request should have timed out') }
    catch (e) {
      if (/timeout/.test(e.message)) ok('request() times out')
      else bad('expected timeout error', e.message)
    }
  }

  // No runtime → reject
  {
    const inert = new PagePort({ type: 'dock', id: 'dock', runtime: null })
    try { await inert.request('x'); bad('inert request should reject') }
    catch (_e) { ok('request rejects when no runtime') }
  }
}

// --- defineHarbor full boot in node (no chrome) ---

group('defineHarbor boot')
{
  const { defineHarbor } = await import('../src/define/harbor.js')

  // No junction.url → boot completes without connecting, no errors
  {
    let ranWith = null
    const harbor = defineHarbor({
      run: async (ctx) => { ranWith = ctx },
    })
    await harbor._boot()
    if (ranWith?.junction) ok('boot exposes ctx.junction (default adapter)')
    if (ranWith?.pages?.broadcast) ok('boot exposes ctx.pages')
    if (ranWith?.storage?.local) ok('boot exposes ctx.storage')
    if (ranWith?.channels) ok('boot exposes ctx.channels (stubbed in Phase 2)')
  }

  // Custom adapter via config
  {
    const factory = (cfg) => mockAdapter()
    let ctxCaptured = null
    const harbor = defineHarbor({
      junction: { adapter: factory, url: null }, // no URL → no connect attempt
      run: async (ctx) => { ctxCaptured = ctx },
    })
    await harbor._boot()
    if (ctxCaptured?.junction?.isConnected !== undefined) ok('custom adapter wired via junction.adapter config')
  }

  // Bad adapter (missing required) → boot fails
  {
    const badFactory = () => ({ connect: () => {} /* missing rest */ })
    const harbor = defineHarbor({
      junction: { adapter: badFactory },
      run: async () => {},
    })
    try { await harbor._boot(); bad('boot should fail w/ bad adapter') }
    catch (e) {
      if (/missing required methods/.test(e.message)) ok('boot fails fast w/ bad adapter')
      else bad('boot error message wrong', e.message)
    }
  }

  // THREATS.md B7: the relay answers this extension's own pages only. An
  // onConnectExternal listener would hand every service call Harbor can make
  // to any extension or site that knows the id.
  {
    const registered = { internal: 0, external: 0 }
    const saved = globalThis.chrome
    globalThis.chrome = { runtime: {
      id: 'mock-extension-id',
      onConnect:         { addListener() { registered.internal++ } },
      onConnectExternal: { addListener() { registered.external++ } },
    } }
    try { defineHarbor({ run: async () => {} }) }
    finally { if (saved === undefined) delete globalThis.chrome; else globalThis.chrome = saved }
    if (registered.internal === 1 && registered.external === 0) ok('harbor listens on onConnect only, never onConnectExternal')
    else bad('harbor connect listeners wrong', JSON.stringify(registered))
  }
}

// --- the real Junction adapter ---
//
// Its wire behavior is proved end to end by `example`'s `verify:extension`,
// against a real API — a fake Junction here would be the mock that hid FJS-279
// for as long as it existed. What IS decidable in node is the shape: the URL
// dialect the two packages spell differently, and which of the two sign-in
// spellings the auth flow reaches for.

group('junction adapter — shape')
{
  const { httpOrigin, createJunctionAdapter } = await import('../src/junction/junction-adapter.js')
  const { validateAdapter } = await import('../src/junction/adapter.js')

  // jetty's config field has always been written `wss://`; Junction's client
  // takes an HTTP origin and derives the socket from it. Handed `wss://` it
  // builds `wsss://` and the socket never opens.
  if (httpOrigin('wss://api.test/x') === 'https://api.test/x') ok('wss:// → https://')
  if (httpOrigin('ws://localhost:8110') === 'http://localhost:8110') ok('ws:// → http://')
  if (httpOrigin('http://localhost:8110') === 'http://localhost:8110') ok('an http origin is left alone')

  const adapter = createJunctionAdapter({ url: 'ws://localhost:1/none' })
  try { validateAdapter(adapter, 'junctionAdapter'); ok('satisfies the adapter contract') }
  catch (e) { bad('adapter contract', e.message) }

  // Every method needs a client, and there is no connect() here. The failure
  // that replaces is a call that hangs or reads `undefined.service`.
  try { await adapter.call('orders', 'find', {}); bad('call before connect should throw') }
  catch (e) {
    if (/connect\(\) first/.test(e.message)) ok('a call before connect() refuses by name')
    else bad('wrong refusal', e.message)
  }
}

group('auth flow — which sign-in spelling')
{
  const { makeAuthFlow } = await import('../src/junction/auth.js')

  const calls = []
  const adapter = {
    connect: async () => {}, disconnect: async () => {}, isConnected: () => true,
    call: async (service, method) => { calls.push(`call:${service}.${method}`); return { token: 'X', user: {} } },
    setToken: async () => {},
    auth: {
      signIn:  async () => { calls.push('auth.signIn');  return { token: 'T', user: { id: 1 } } },
      signOut: async () => { calls.push('auth.signOut'); return { ok: true } },
      verify: async () => { calls.push('auth.verify'); return { user: { id: 1 } } },
    },
  }
  const storage = mockStorage()
  const flow = makeAuthFlow({ adapter, storage, pages: { broadcast: () => true }, tokenKey: 'tk' })

  await flow.signIn({ email: 'a@b', password: 'p' })
  await flow.signOut()
  if (calls.join(',') === 'auth.signIn,auth.signOut') ok('an adapter declaring auth owns sign-in')
  else bad('auth block not preferred', calls.join(','))

  // …and the placeholder, which has no block, keeps the pseudo-service.
  const legacy = { ...adapter, auth: undefined }
  const legacyCalls = []
  legacy.call = async (service, method) => { legacyCalls.push(`${service}.${method}`); return { token: 'X', user: {} } }
  const flow2 = makeAuthFlow({ adapter: legacy, storage: mockStorage(), pages: { broadcast: () => true }, tokenKey: 'tk' })
  await flow2.signIn({ email: 'a@b' })
  await flow2.signOut()
  if (legacyCalls.join(',') === 'auth.signIn,auth.signOut') ok('an adapter without one falls back to call(\'auth\', …)')
  else bad('fallback broken', legacyCalls.join(','))
}

// --- summary ---

console.log('')
console.log(`${pass} passed, ${fail} failed`)
process.exit(fail > 0 ? 1 : 0)
