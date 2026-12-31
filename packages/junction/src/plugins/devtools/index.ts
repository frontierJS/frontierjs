// junction/devtools/index.ts
//
// The running app's telemetry on a separate port, for a console to read.
// Subscribes to app.telemetry for service call data and streams it live to
// connected readers over WebSocket, beside a few JSON reads (state, health,
// the job queue). It serves no page: `fli gui`'s `:live` pane is the console
// that draws it, and Sierra's toolbar reads the same socket.
//
// Usage:
//   import { devtools } from './devtools/index.ts'
//
//   app.configure(devtools())
//
// In production, pass an auth gate:
//   app.configure(devtools({
//     auth: (req) => req.headers.get('x-admin-key') === process.env.ADMIN_KEY
//   }))

import { isListResult } from '../../core/envelope.ts'
import { collectHealth, collectMetrics } from '../../transport/health.ts'
import { isDevelopmentEnv } from '../../core/errors.ts'
import { actAs, callAs, callable, readable, rowsAs, type CallRequest } from '../../core/call-as.ts'

export interface DevtoolsOptions {
  /**
   * Default 5503 — the console's slot in the framework's global tooling block
   * (5500-5509, `packages/cli/core/ports.js`). A literal rather than an import
   * because junction does not depend on the CLI; the number is assigned there
   * and restated here, so moving it means moving both.
   *
   * It is a GLOBAL tooling port and not one derived from the app, because a
   * person runs this beside whatever they are working on and types the URL
   * from memory: an app-derived number would move with the app.
   */
  port?:       number
  /**
   * Default `127.0.0.1`. The console serves request logs, request PARAMS, the
   * event stream, a live WS feed and a POST that runs a job by name, and it
   * used to bind every interface whenever `NODE_ENV` was not exactly
   * `production` — which is unset, `staging` and `test` (`FJS-691`). Loopback
   * is the safe default everywhere; binding anywhere else REQUIRES `auth`,
   * regardless of `NODE_ENV`, because the environment variable was never the
   * thing that made it reachable.
   */
  hostname?:   string
  maxEntries?: number      // ring buffer size, default 200
  // Auth gate — called for every HTTP + WS request. Required whenever
  // `hostname` is not a loopback address; the server refuses to bind otherwise.
  auth?:       (req: Request) => boolean | Promise<boolean>
  // Field names whose values are replaced with '***' in captured params, event
  // payloads and log data.
  redact?:     string[]
}

// ─── The job queue, as this console needs it ─────────────────────────────────
//
// `AppJobs` is empty here — Caravan augments it, and Junction only peers on
// that package — so the console states the slice it calls and casts once.
// Every method is optional but `list`/`find`/`retry`/`cancel`/`dispatch`: a
// queue that cannot answer those is not one this panel can drive, and is
// reported as absent rather than rendered half-working.

export interface JobsView {
  list(opts?: { queue?: string; status?: string; limit?: number; offset?: number }): unknown[]
  find(id: string): unknown
  retry(id: string): Promise<boolean>
  cancel(id: string): Promise<boolean>
  dispatch(name: string, data: unknown): Promise<string>
  stats?(): unknown
  registrations?(): Array<{ name: string; queue: string; cron: string | null }>
  nextRuns?(): Array<{ name: string; cron: string; nextRun: Date | null }>
}

// ─── Entry types ──────────────────────────────────────────────────────────────

export interface RequestEntry {
  id:          string
  ts:          number           // epoch ms
  service:     string
  method:      string
  transport:   string           // 'http' | 'websocket' | 'internal'
  user:        string | null
  ip:          string
  durationMs:  number
  status:      'ok' | 'error'
  errorMsg?:   string
  errorCode?:  number
  query:       Record<string, unknown>
  data:        Record<string, unknown> | null
  resultSummary: string         // e.g. "list(18)" or "{ id: 42 }"
}

export interface ConnectionEntry {
  id:          string
  connectedAt: number
  user:        string | null
  ip:          string
}

export interface EventEntry {
  ts:    number
  name:  string
  brief: string   // short description of payload
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const DEFAULT_REDACT = ['password', 'token', 'secret', 'apikey', 'apiKey', 'authorization']

function _redactObj(
  obj: Record<string, unknown> | null | undefined,
  fields: string[]
): Record<string, unknown> {
  if (!obj) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    out[k] = fields.includes(k.toLowerCase()) ? '***' : v
  }
  return out
}

// Event payloads and log data are any shape, so the walk goes all the way down.
// What cannot be serialized is withheld whole rather than served unredacted.
function _redactDeep(value: unknown, fields: string[]): unknown {
  try {
    const text = JSON.stringify(value, (k, v) => fields.includes(k.toLowerCase()) ? '***' : v)
    return text === undefined ? undefined : JSON.parse(text)
  } catch {
    // A cycle, a BigInt or a throwing toJSON: the console shows the marker.
    return '[unserializable]'
  }
}

// A job id may hold `:`, which the console sends percent-encoded.
function _pathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch (err) {
    if (!(err instanceof URIError)) throw err
    return raw
  }
}

function _summarize(result: unknown): string {
  if (result === null || result === undefined) return 'null'
  if (typeof result !== 'object') return String(result)
  const r = result as Record<string, unknown>
  if (isListResult(result)) {
    return `list(${(result.data as unknown[]).length})`
  }
  if (Array.isArray(result)) return `array(${result.length})`
  const keys = Object.keys(r)
  if (keys.length === 0) return '{}'
  if ('id' in r) return `{ id: ${r.id} }`
  return `{ ${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ', …' : ''} }`
}

function brief(payload: unknown): string {
  try {
    const s = JSON.stringify(payload)
    return s.length > 80 ? s.slice(0, 77) + '…' : s
  } catch {
    return String(payload)
  }
}

export interface LogEntry {
  level:   string
  message: string
  time:    string
  ns?:     string
  data?:   Record<string, unknown>
  error?:  { message: string; stack?: string; name: string }
}

// ─── Ring buffer ──────────────────────────────────────────────────────────────

class RingBuffer<T> {
  private buf: T[] = []
  constructor(private max: number) {}
  push(item: T): void {
    this.buf.push(item)
    if (this.buf.length > this.max) this.buf.shift()
  }
  all(): T[] { return [...this.buf] }
}

// Loopback by NAME, because that is what a person writes. `::` and `0.0.0.0`
// are the wildcards and are deliberately absent: they are every interface.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

// ─── Cross-site refusal ───────────────────────────────────────────────────
//
// A `text/plain` POST is a SIMPLE request: no preflight, so a page on any
// origin could run a job by name on a console listening beside it, and the
// browser would send it happily. Measured: `POST /api/jobs/run/send-invoices`
// from `Origin: https://evil` answered `{"ok":true,"id":"d1"}` (`FJS-691`).
//
// `Sec-Fetch-Site` is the modern answer and `Origin` the fallback; a request
// carrying NEITHER is not a browser and is left alone, which is what keeps
// `curl` and the drives working. Same rule on the WS upgrade, which has no
// preflight at all.
function crossSite(req: Request, selfOrigins: string[]): boolean {
  const fetchSite = req.headers.get('sec-fetch-site')
  if (fetchSite) return fetchSite !== 'same-origin' && fetchSite !== 'same-site' && fetchSite !== 'none'
  const origin = req.headers.get('origin')
  if (!origin) return false
  return !selfOrigins.includes(origin)
}

// ─── Plugin ───────────────────────────────────────────────────────────────────

export function devtools(opts: DevtoolsOptions = {}) {
  const port       = opts.port       ?? 5503
  const hostname   = opts.hostname   ?? '127.0.0.1'
  const maxEntries = opts.maxEntries ?? 200
  const _redactKeys = [...DEFAULT_REDACT, ...(opts.redact ?? [])].map(k => k.toLowerCase())
  const isProd     = !isDevelopmentEnv()
  const isLoopback = LOOPBACK.has(hostname)

  const requests:    RingBuffer<RequestEntry>    = new RingBuffer(maxEntries)
  const events:      RingBuffer<EventEntry>      = new RingBuffer(200)
  const logs:        RingBuffer<LogEntry & { ts: number }> = new RingBuffer(500)
  const connections: Map<string, ConnectionEntry> = new Map()

  // Connected admin clients — each is a Bun ServerWebSocket
  const adminSockets: Set<import('bun').ServerWebSocket<unknown>> = new Set()

  function broadcast(msg: unknown): void {
    const text = JSON.stringify(msg)
    for (const ws of adminSockets) {
      try { ws.send(text) } catch {}
    }
  }

  // ── Log writer ────────────────────────────────────────────────────────
  // Compose into your app logger via multiWriter:
  //   const logger = createLogger({ writers: [consoleWriter(), dt.writer] })
  const writer = (entry: import('../../core/logger.ts').LogEntry): void => {
    const stamped = { ...entry, ts: Date.now() }
    if (stamped.data) stamped.data = _redactDeep(stamped.data, _redactKeys) as typeof stamped.data
    logs.push(stamped)
    broadcast({ type: 'log', data: stamped })
  }

  let adminServer: ReturnType<typeof Bun.serve> | null = null
  let _appRef: import('../../core/app.ts').App | null = null
  // Unsubscribe fns for every bus/telemetry/channel subscription made in
  // register() — drained by shutdown() so nothing outlives the plugin.
  const _unsubs: Array<() => void> = []
  const startedAt = Date.now()

  return {
    name: 'devtools',

    register(app: import('../../core/app.ts').App): void {
      _appRef = app

      // ── Instrument all service calls via app.telemetry ──────────────
      // The telemetry bus, not an around hook, so devtools sees every call
      // whatever the pipeline does and adds no latency to it. Every
      // unsubscribe goes in _unsubs, or shutdown() leaves them attached.
      _unsubs.push(app.telemetry.on('junction.call.end', (event: unknown) => {
        const e = event as import('../../core/service.ts').TelemetryEvent
        const entry: RequestEntry = {
          id:            crypto.randomUUID(),
          ts:            Date.now() - e.durationMs,
          service:       e.service,
          method:        e.method,
          transport:     e.transport,
          user:          e.userId,
          ip:            '',   // not in TelemetryEvent — transport-level detail
          durationMs:    e.durationMs,
          status:        e.status,
          errorMsg:      e.error?.message,
          errorCode:     e.error?.status,
          query:         {},   // not in TelemetryEvent — subscribe ctx hooks if needed
          data:          null,
          resultSummary: '',
        }
        requests.push(entry)
        broadcast({ type: 'request', data: entry })
      }))

      // ── Forward fine-grained telemetry for Sierra toolbar waterfall ─
      // junction.call.end is already forwarded above as 'request'.
      // These additional events let the Sierra toolbar render per-hook
      // timing bars and Litestone query rows grouped by telemetryId.
      _unsubs.push(app.telemetry.on('junction.call.start', (event: unknown) => {
        broadcast({ type: 'call_start', data: event })
      }))

      _unsubs.push(app.telemetry.on('junction.hook', (event: unknown) => {
        broadcast({ type: 'hook', data: event })
      }))

      _unsubs.push(app.telemetry.on('litestone.query', (event: unknown) => {
        broadcast({ type: 'query', data: event })
      }))

      // ── Track app events ───────────────────────────────────────────
      // Observe via onAny() — the bus API built for exactly this — instead
      // of monkey-patching bus.emit (which was never reverted and wrapped
      // every emit for the life of the process).
      const bus = (app as unknown as Record<string, unknown>).events as
        import('../../events/index.ts').IEventBus | undefined

      if (bus?.onAny) {
        _unsubs.push(bus.onAny((name: string, data: unknown) => {
          const entry: EventEntry = {
            ts:    Date.now(),
            name,
            brief: brief(_redactDeep(data, _redactKeys)),
          }
          events.push(entry)
          broadcast({ type: 'event', data: entry })
        }))
      }

      // ── Track WS connections via channels plugin ───────────────────
      const channelManager = ('channels' in app ? app.channels : undefined) as unknown as
        { on?: (event: string, handler: (...a: unknown[]) => void) => (() => void) | void } | undefined

      if (channelManager?.on) {
        const u1 = channelManager.on('connection', (session: unknown, conn: unknown) => {
          const c = conn as Record<string, unknown>
          const s = session as Record<string, unknown> | null
          const entry: ConnectionEntry = {
            id:          String(c?.id ?? '?'),
            connectedAt: Date.now(),
            user:        s ? String(s.email ?? s.id ?? '?') : null,
            ip:          String((c?.data as Record<string, unknown>)?.ip ?? ''),
          }
          connections.set(entry.id, entry)
          broadcast({ type: 'connection', data: entry })
          const connEvt: EventEntry = { ts: Date.now(), name: 'ws:connect', brief: entry.user ?? 'anonymous' }
          events.push(connEvt); broadcast({ type: 'event', data: connEvt })
        })
        if (typeof u1 === 'function') _unsubs.push(u1)

        // NOTE: disconnect handlers are invoked with (conn) as the FIRST
        // argument (see ChannelManager.handleDisconnect) — the old callback
        // read the second parameter and always saw undefined.
        const u2 = channelManager.on('disconnect', (conn: unknown) => {
          const c = conn as Record<string, unknown>
          const id = String(c?.id ?? '')
          const existing = connections.get(id)
          connections.delete(id)
          broadcast({ type: 'disconnect', data: { id } })
          const discEvt: EventEntry = { ts: Date.now(), name: 'ws:disconnect', brief: existing?.user ?? 'anonymous' }
          events.push(discEvt); broadcast({ type: 'event', data: discEvt })
        })
        if (typeof u2 === 'function') _unsubs.push(u2)
      }

      _appRef = app
    },

    // The server binds in ready(), not register(). `ready-hooks` is a
    // `needsHost` start phase, so a boot without a port — `_startForTest()`,
    // and every snapshot generator through it — skips this entirely. It used to
    // bind in register(), which meant `junction app` opened a real listener
    // on 5503 as a side effect of describing an app, and would have thrown
    // outright had anything else held the port (`FJS-419`).
    ready(app: import('../../core/app.ts').App): void {
      // ── Start admin server ─────────────────────────────────────────
      // Fail CLOSED: in production the admin surface (request logs, params,
      // event stream, live WS feed) must never be served without an auth
      // gate. If no `auth` option was configured, refuse to bind at all
      // rather than silently serving unauthenticated.
      // Two refusals and they are not the same one. Production with no gate is
      // the old rule and stands. Binding OFF LOOPBACK with no gate is the one
      // that was missing: `NODE_ENV` is not what makes this reachable, an
      // interface is, and an unset variable is the common case rather than the
      // odd one (`FJS-691`).
      if (isProd && !opts.auth) {
        app._devtools = { status: 'refused', reason: 'production, no auth gate' }
        console.warn(
          `[Junction devtools] NODE_ENV=${process.env.NODE_ENV} and no \`auth\` option configured — ` +
          'devtools admin server NOT started. Pass devtools({ auth: async (req) => boolean }) to enable it in production.'
        )
        return
      }
      if (!isLoopback && !opts.auth) {
        const why = `hostname '${hostname}' is not loopback and no auth gate is configured`
        app._devtools = { status: 'refused', reason: why }
        console.warn(
          `[Junction devtools] ${why} — devtools admin server NOT started. The console serves ` +
          'request params, a live event feed and a POST that runs a job by name; on a reachable ' +
          'interface that needs a gate. Pass devtools({ auth: async (req) => boolean }), or drop ' +
          '`hostname` to bind 127.0.0.1.'
        )
        return
      }

      // A held port is the failure this must not be quiet about. `ready()` errors
      // are caught and logged by the start phase, so an EADDRINUSE here left the
      // app running with the console reporting `disabled` — which is a lie: it
      // was asked for and it failed. Worse, the port is held by a PREVIOUS run
      // of the same console, so anything pointed at 5503 gets stale data from a
      // process nobody meant to be talking to (`FJS-420`). Measured: a drive
      // asserted against the last run's queue and reported half its checks red.
      try {
      const selfOrigins = [`http://${hostname}:${port}`, `http://localhost:${port}`, `http://127.0.0.1:${port}`]

      adminServer = Bun.serve({
        port,
        // Stated rather than defaulted. Bun binds `0.0.0.0` when this is
        // omitted, so the console was on every interface of every machine that
        // ran it (`FJS-691`).
        hostname,

        async fetch(req, server) {
          // Auth gate — when an auth fn is configured it applies in EVERY
          // environment it's provided for; in production the server refuses
          // to start without one (checked at boot), so there is no
          // unauthenticated production path.
          if (opts.auth) {
            const allowed = await opts.auth(req)
            if (!allowed) return new Response('Unauthorized', { status: 401 })
          }

          const url = new URL(req.url)

          // With no auth the loopback bind is the whole gate, and a page whose
          // own name is rebound to 127.0.0.1 is same-origin to it. The Host it
          // sends is still that name.
          if (isLoopback && !opts.auth && !LOOPBACK.has(url.hostname) && !url.hostname.endsWith('.localhost'))
            return new Response('Forbidden: devtools answers only its loopback names', { status: 403 })

          // WebSocket upgrade. `data` is stated because bun-types infers the
          // socket's data type from the `websocket` block and then requires the
          // options argument; nothing here reads `ws.data`.
          //
          // The boolean matters: a refused upgrade used to fall through to
          // `undefined as unknown as Response`, which is a lie to both the type
          // system and Bun. Answering 400 is what a client can act on.
          if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
            // A WS upgrade has no preflight, so the only thing standing between
            // a page on another origin and the live request feed is this.
            if (crossSite(req, selfOrigins)) return new Response('Forbidden', { status: 403 })
            if (server.upgrade(req, { data: undefined })) return undefined as unknown as Response
            return new Response('WebSocket upgrade failed', { status: 400 })
          }

          // Everything that ACTS is a POST, and a `text/plain` POST needs no
          // preflight — so a cross-site one reaches here with the browser's
          // blessing unless it is refused by name.
          if (req.method !== 'GET' && req.method !== 'HEAD' && crossSite(req, selfOrigins))
            return new Response('Forbidden', { status: 403 })

          // REST state snapshot
          if (url.pathname === '/api/state') {
            return Response.json({
              app:         { name: app.config?.name ?? 'junction', version: app.config?.version ?? '' },
              services:    app.services.list(),
              connections: [...connections.values()],
              requests:    requests.all(),
              events:      events.all(),
              logs:        logs.all(),
              // The same object /metrics answers, plugin sections included.
              // Building a second one here is what kept Caravan's queue stats
              // out of this console for its whole life (`FJS-414`).
              metrics:     collectMetrics(app, startedAt),
            })
          }

          // Readiness — the built-in probe, plugin-registered checks, and
          // whatever the app declared through health({ checks }). The
          // last of those is the plugin's own option and unreachable from
          // here, so what this shows is every check with a registered owner.
          if (url.pathname === '/api/health')
            return Response.json(await collectHealth(app, startedAt))

          // ── A call, as somebody ─────────────────────────────────────
          // Inside this process, so its announcement reaches the app's
          // sockets and this console's feed, which a booted copy's never
          // does (`FJS-D1426`). Outside development, acting as somebody is
          // auth's support mode, graded by the app's `canStartSupport`; an
          // admin key here would be a second answer to who may.
          if (url.pathname === '/api/call') {
            if (req.method === 'GET') return Response.json({ services: callable(app) })
            if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 })
            if (isProd) {
              return Response.json({
                ok: false, status: 403,
                message: 'devtools calls as somebody only in development; in production that is auth support mode (startSupport)',
              }, { status: 403 })
            }
            const body = await req.json().catch(() => null) as CallRequest | null
            if (!body || typeof body.method !== 'string' || (body.args !== undefined && !Array.isArray(body.args)))
              return Response.json({ ok: false, status: 400, message: 'POST { method, args?, as?, tenant? }' }, { status: 400 })
            const out = await callAs(app, {
              method: body.method,
              args:   body.args,
              as:     typeof body.as === 'string' ? body.as : undefined,
              tenant: typeof body.tenant === 'string' ? body.tenant : undefined,
            })
            return Response.json(out, { status: out.ok ? 200 : out.status })
          }

          // ── The agent surface, as somebody ──────────────────────────
          // The console's `:ask`: an MCP client pointed here is answered by
          // the app's own `mcp()` as the principal `?as=` names, so its tool
          // list and every call are graded at that declared standing and
          // never at the developer's (`FJS-D1391`, `FJS-D1428`). Refused
          // outside development for the reason a call is.
          if (url.pathname === '/api/mcp') {
            if (!('mcp' in app)) {
              return Response.json({
                ok: false, status: 404, message: "this app serves no agent surface — add app.configure(mcp()) from '@frontierjs/mcp'",
              }, { status: 404 })
            }
            if (isProd) {
              return Response.json({
                ok: false, status: 403,
                message: 'devtools answers an agent as somebody only in development; in production an agent signs in like any caller',
              }, { status: 403 })
            }
            // Typed by @frontierjs/mcp's augmentation, which junction never loads.
            const agent = app.mcp as unknown as { answer(req: Request, user: unknown): Promise<Response> }
            const p     = url.searchParams
            const out   = await actAs(app, { as: p.get('as') || undefined, tenant: p.get('tenant') || undefined },
              user => agent.answer(req, user))
            return out.ok ? out.result : Response.json(out, { status: out.status })
          }

          // ── Rows, as somebody ───────────────────────────────────────
          // The console's `:data`: through the app's own client in the
          // principal's scope, so the gate and the row policies answer as
          // they do for a request. Refused outside development for the
          // reason a call is: reading as a person there is support mode.
          if (url.pathname === '/api/data' || url.pathname.startsWith('/api/data/')) {
            if (req.method !== 'GET') return new Response('Method not allowed', { status: 405 })
            const p      = url.searchParams
            const tenant = p.get('tenant') || undefined
            if (url.pathname === '/api/data') {
              const out = await readable(app, tenant)
              return 'models' in out ? Response.json(out) : Response.json({ ok: false, ...out }, { status: out.status })
            }
            if (isProd) {
              return Response.json({
                ok: false, status: 403,
                message: 'devtools reads as somebody only in development; in production that is auth support mode (startSupport)',
              }, { status: 403 })
            }
            const out = await rowsAs(app, {
              model:  decodeURIComponent(url.pathname.slice('/api/data/'.length)),
              as:     p.get('as') || undefined,
              tenant,
              limit:  p.get('limit')  ? Number(p.get('limit'))  : undefined,
              offset: p.get('offset') ? Number(p.get('offset')) : undefined,
            })
            return Response.json(out, { status: out.ok ? 200 : out.status })
          }

          // ── Jobs ────────────────────────────────────────────────────
          // Read straight off `app.jobs` rather than through Caravan's own
          // admin routes: those are opt-in (`admin: true`), live on the app's
          // port behind its apiPrefix, and are cross-origin from here. The
          // queue object is already in reach, so the console works whether or
          // not an app chose to publish that surface.
          //
          // Duck-typed for the same reason Caravan duck-types the app: this
          // file must not import a package Junction only peers on.
          if (url.pathname.startsWith('/api/jobs')) {
            const q = ('jobs' in app ? app.jobs : undefined) as unknown as JobsView | undefined
            if (!q || typeof q.list !== 'function')
              return Response.json({ error: 'No job queue installed' }, { status: 501 })

            const rest = url.pathname.slice('/api/jobs'.length)
            const p    = url.searchParams

            if (req.method === 'GET' && (rest === '' || rest === '/')) {
              return Response.json({
                stats:         q.stats?.()         ?? { queues: {}, total: null },
                registrations: q.registrations?.() ?? [],
                nextRuns:      q.nextRuns?.()      ?? [],
                jobs: q.list({
                  queue:  p.get('queue')  || undefined,
                  status: p.get('status') || undefined,
                  limit:  p.get('limit')  ? parseInt(p.get('limit')!, 10)  : 50,
                  offset: p.get('offset') ? parseInt(p.get('offset')!, 10) : 0,
                }),
              })
            }

            // Everything below acts on the queue, so it is POST-only — a
            // retry reachable by GET is a retry a link preview can fire.
            if (req.method === 'POST') {
              const m = /^\/([^/]+)\/(retry|cancel)$/.exec(rest)
              if (m) return Response.json({ ok: await q[m[2] as 'retry' | 'cancel'](_pathSegment(m[1])) })

              const run = /^\/run\/([^/]+)$/.exec(rest)
              if (run) {
                const name = _pathSegment(run[1])
                // The body, if any, is the job's data — same shape dispatch()
                // takes, so a scheduled handler that reads a parameter can be
                // given a different one by hand.
                const known = (q.registrations?.() ?? []).some(r => r.name === name)
                if (!known)
                  return Response.json({ error: `No handler registered for '${name}'` }, { status: 404 })
                const data = await req.json().catch(() => ({}))
                return Response.json({ ok: true, id: await q.dispatch(name, data) })
              }
            }

            const one = /^\/([^/]+)$/.exec(rest)
            if (req.method === 'GET' && one) {
              const id  = _pathSegment(one[1])
              const job = q.find(id)
              return job
                ? Response.json(job)
                : Response.json({ error: `Job '${id}' not found` }, { status: 404 })
            }

            return new Response('Not found', { status: 404 })
          }

          // No page: the console that draws this is `fli gui`'s `:live`, which
          // reads these same paths through its own server.
          return new Response("devtools serves no page; run `fli gui` and open its :live pane\n", {
            status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          })
        },

        websocket: {
          open(ws) {
            adminSockets.add(ws)
            // Send full state snapshot on connect
            const services = app.services.list()
            ws.send(JSON.stringify({
              type: 'state',
              data: {
                app:         { name: app.config?.name ?? 'junction', version: app.config?.version ?? '' },
                services,
                connections: [...connections.values()],
                requests:    requests.all(),
                events:      events.all(),
                logs:        logs.all(),
              }
            }))
          },
          close(ws) {
            adminSockets.delete(ws)
          },
          message() {},
        },
      })

      // The banner is the one place an app says what it is serving, and this
      // server is not on the router it is derived from. Reported there rather
      // than only here, where a line printed mid-boot scrolls away above it —
      // and where an app with the console switched OFF said nothing at all.
      app._devtools = { status: 'on', url: `http://${isLoopback ? 'localhost' : hostname}:${adminServer.port}` }
      } catch (err) {
        const e = err as { code?: string }
        const why = e?.code === 'EADDRINUSE'
          ? `port ${port} already in use — another console is running there`
          : `could not bind port ${port}: ${(err as Error).message}`
        app._devtools = { status: 'refused', reason: why }
        console.warn(`[Junction devtools] ${why}`)
      }
    },

    shutdown() {
      // Detach every observer registered in register() — telemetry
      // subscriptions, the events onAny tap, and channel listeners.
      for (const unsub of _unsubs.splice(0)) {
        try { unsub() } catch {}
      }

      // Close any connected admin clients before stopping the server.
      for (const ws of adminSockets) {
        try { ws.close(1001, 'devtools shutting down') } catch {}
      }
      adminSockets.clear()

      adminServer?.stop()
      adminServer = null
      _appRef = null
    },

    writer,
  }
}
