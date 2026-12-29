// transport/http.ts
// The main HTTP transport — Bun.serve handler.
// Owns: routing, body parsing, auth resolution, static files,
//       gzip, response helpers, DDoS protection, stats tracking.
// App code never sees Request or Response directly.

import { existsSync }                     from 'node:fs'
import { Router }                         from './router.ts'
import { BUILD_HEADER } from '../core/build-id.ts'
import { WS_PROTOCOL, bearerFromProtocols, withoutBearer, CREDENTIAL_HEADER, CREDENTIAL_CHANGED } from '../core/ws-auth.ts'
import { parsePathSegments, matchPathDirect } from './router.ts'
import { parseBody, boundedBody, parseQuery, parseCookies, extractIP, BodyTooLargeError, UnsafeIntegerError } from './body.ts'
import type { ParsedBody } from './body.ts'
import { serveStatic }                    from './static.ts'
import { originRefusal, type CsrfOptions } from './middleware.ts'
import { REFUSE, resolvePrincipal, resolveCaller, bearerPrincipal, type CredentialVerifier } from '../auth/credentials.ts'
// `type` matters: StaticOptions is an interface, and importing it as a value
// breaks any runtime that strips types rather than transpiling — Node's
// --experimental-strip-types fails with "does not provide an export named
// 'StaticOptions'". Bun transpiles fully so it never noticed.
import type { StaticOptions }             from './static.ts'
import { BAKED_CACHE_CONTROL, errorResponse, own, isOwned, ownedText } from './bridge.ts'
import { enterRequest }                  from '../core/context.ts'
import { BadRequest, NotFound, MethodNotAllowed, TooManyRequests, Unavailable, fromStatusCode, isDevelopmentEnv, refusedCredential, type ErrorMapper } from '../core/errors.ts'
import { createStats, SESSION_SOCKET }    from './types.ts'
import { wsSend, flushSendQueue, dropSendQueue, setMaxQueuedBytes } from './send-queue.ts'
import type { TransportStats }            from './types.ts'
import type { App }                       from '../core/app.ts'
import type { TransportContext, RouteHandler, MiddlewareFn,
              WsData, WsContext, WsHandlerSet,
              RouteSegment }              from './types.ts'
import type { SessionContext, SessionVerifier } from '../auth/types.ts'
import type { TrustProxy } from './forwarded.ts'

import { isCompressible } from '@frontierjs/toolbelt/mime'
import { formatEvent } from '@frontierjs/toolbelt/sse'
import { directiveParams } from '@frontierjs/toolbelt/directives'
import { encodeQueryString, parseQueryString } from '@frontierjs/toolbelt/query'

// ─── Module-level constants ────────────────────────────────────────────────

// ─── Cookie helpers ──────────────────────────────────────────────────────────

// Cookie parsing unified on body.ts's parseCookies — this file previously
// carried its own divergent implementation (extra intermediate arrays per
// request, and an unguarded decodeURIComponent that threw on malformed
// values).

function serializeSetCookie(
  name:  string,
  value: string,
  opts:  { httpOnly?: boolean; sameSite?: string; secure?: boolean; maxAge?: number; path?: string } = {}
): string {
  const path = opts.path ?? '/'
  // `Path` is the one attribute written raw. A `;` ends it and starts an
  // attribute of the caller's choosing; a control character is a header split.
  if (/[;\x00-\x1f\x7f]/.test(path)) throw new TypeError(`Cookie path ${JSON.stringify(path)} holds a ';' or control character`)
  const parts = [`${encodeURIComponent(name)}=${encodeURIComponent(value)}`]
  parts.push(`Path=${path}`)
  if (opts.maxAge   !== undefined) parts.push(`Max-Age=${opts.maxAge}`)
  if (opts.httpOnly)               parts.push('HttpOnly')
  if (opts.secure)                 parts.push('Secure')
  if (opts.sameSite)               parts.push(`SameSite=${opts.sameSite.charAt(0).toUpperCase() + opts.sameSite.slice(1)}`)
  return parts.join('; ')
}

// The header every answer from a read-only copy carries, its value the copy's
// as-of ISO time. Outpost reads it before routing a copy (`FJS-D1996`).
export const READ_ONLY_HEADER = 'x-frontier-read-only'

// Below this threshold compression overhead exceeds the saving
const MIN_COMPRESS_BYTES = 1024

// Bun.serve's own `maxRequestBodySize` when none is passed.
const BUN_MAX_REQUEST_BODY = 128 * 1024 * 1024

// Every Response body is a ReadableStream in Bun, so a stream cannot be told
// from a string by looking. Compressing means reading to the end first, which
// holds an open stream's every byte until it closes (FJS-1416) — the helpers
// that hand back a stream say so here, and those bodies pass through as sent.
const STREAMED = new WeakSet<Response>()
function streamed(response: Response): Response {
  STREAMED.add(response)
  return response
}

// A raw route's own `new Response(readable)` looks like any other body, so it
// is read to its end for a gzip caller and arrives in one piece (FJS-D509).
// The read taking this long is the sign of that; the dev warning names the fix.
const SLOW_COMPRESS_MS = 1000
const _slowWarned = new Set<string>()

function warnSlowCompress(method: string, path: string, type: string, ms: number): void {
  if (ms < SLOW_COMPRESS_MS) return
  const key = `${method} ${path}`
  if (_slowWarned.has(key)) return
  _slowWarned.add(key)
  console.warn(
    `[Junction] ${method} ${path}: held ${Math.round(ms)}ms reading a '${type}' body to its end ` +
    `so it could be gzipped, and a caller that accepts gzip saw nothing until then. If this is a ` +
    `stream, build it with ctx.stream() or set 'content-encoding' on the Response.`
  )
}

function gzipped(body: string | Uint8Array<ArrayBuffer>, status: number, headers: Headers): Response {
  const compressed = Bun.gzipSync(body)
  headers.set('content-encoding', 'gzip')
  headers.set('content-length',   String(compressed.byteLength))
  const existingVary = headers.get('vary')
  if (!existingVary) headers.set('vary', 'Accept-Encoding')
  else if (!/\baccept-encoding\b/i.test(existingVary)) headers.set('vary', `${existingVary}, Accept-Encoding`)
  return new Response(compressed, { status, headers })
}

const ENCODER  = new TextEncoder()  // singleton — not per-request

// Frozen response-header constants — Response copies the init object into
// its own Headers, so these are safe to share across every request instead
// of allocating a fresh literal per helper call.
const H_JSON = Object.freeze({ 'content-type': 'application/json' })
const H_TEXT = Object.freeze({ 'content-type': 'text/plain; charset=utf-8' })
const H_HTML = Object.freeze({ 'content-type': 'text/html; charset=utf-8' })

// ─── HTTP Transport options ───────────────────────────────────────────────

export interface HttpTransportOptions {
  port?:        number
  hostname?:    string
  maxBodySize?: number     // bytes, default 256KB
  compress?:    boolean    // gzip responses, default true
  /**
   * Seconds a connection may go without progress before the RUNTIME closes it.
   * Bun's own bound, exposed because it could not be reached from an app at all
   * and its default is 10 — which is short: a request that takes longer is
   * reset with no status, no body and no log line this app writes, and Bun
   * prints its own warning naming an option nothing here passed through.
   *
   * 0 disables it. Bun refuses anything above 255, so this is refused at boot
   * rather than at the first request.
   */
  idleTimeout?: number     // seconds, default 10 (Bun's)
  /**
   * Serve https from this cert and key, as PATHS to PEM files. For development,
   * where a client that refuses `http://` (the Bitwarden CLI, localhost
   * included) must still reach the app and nothing in front of it terminates
   * TLS; in production a reverse proxy does and this stays absent. A path that
   * does not exist is refused at boot, naming it.
   */
  tls?: { cert: string; key: string }
  /**
   * Milliseconds a handler may take before this app answers 503 itself.
   *
   * Absent means no bound, honestly — the same answer caravan gives a job,
   * because a default here kills every legitimately long request in every app
   * that upgraded. What it buys when set is that the app answers rather than
   * the socket resetting: junction raises the runtime's per-request timer to
   * sit above this one, so its own 503 wins the race and the caller reads a
   * status instead of ECONNRESET.
   *
   * It does not STOP the handler — nothing in JavaScript cancels a promise —
   * so an abandoned one is announced through `onError` when it finally
   * settles, the way caravan announces an orphaned job attempt.
   */
  requestTimeout?: number  // ms, default off
  /**
   * Requests being handled at once before the next is refused 503 with
   * `Retry-After`, before any work is done for it. Bun offers no accept/close
   * hook, so an idle keep-alive socket cannot be counted; requests in hand is
   * what can be, which is why this is not called `maxConnections`. A WebSocket
   * upgrade is not counted — `ws.maxConnections` bounds those, and the two are
   * never summed.
   *
   * 0 or absent means unlimited: only an operator knows what the box holds.
   */
  maxConcurrentRequests?: number
  ddos?: {
    enabled:    boolean
    limit:      number     // requests per window
    window:     number     // ms
  }
  static?:      StaticOptions
  auth?:        SessionVerifier
  /** Non-bearer credentials, in order, asked before the bearer path (`FJS-D475`). */
  credentials?: CredentialVerifier[]
  /**
   * Cookie name to read the session token from, in addition to
   * `Authorization: Bearer` and `x-api-key`. Null/omitted = cookies are not
   * read at all, which is the default and a deliberate one — see extractToken.
   *
   * Usually set for you: @frontierjs/auth calls `setAuthCookie('session')` from
   * its own register() when configured `{ cookieAuth: true }`. Set it here (via
   * `config.auth.cookie`) for a hand-rolled IAuth that issues its own cookie.
   */
  authCookie?:  string | null
  /** Whether that cookie is `Secure`, and so named `__Host-<name>` (`FJS-D1957`). */
  authCookieSecure?: boolean
  powered?:     string     // X-Powered-By header value
  onError?:     (err: unknown, ctx?: TransportContext) => void
  /** A refusal the caller may never see, such as a stream route's body cut at
   *  its bound after the handler answered. The app routes it to its logger. */
  onWarn?:      (message: string, meta: Record<string, unknown>) => void
  /** The app's declared error mappers, read live: a failure before a service
   *  context exists has the transport and no app to ask. */
  errorMappers?: readonly ErrorMapper[]
  /**
   * How many proxies stand in front of this app, or which ones.
   *
   *   false      the socket address alone. The default.
   *   true       one trusted hop — what the shipped nginx template is.
   *   <n>        n trusted hops.
   *   [...]      trusted proxies, by address or CIDR (IPv4 and IPv6).
   *
   * `X-Forwarded-For` is a list the CLIENT can start, and nginx appends to
   * whatever it is handed — so the leftmost entry is the caller's claim and
   * reading it hands every IP-keyed decision to them. The chain is read from
   * the right, and how far back to believe it is a statement about the
   * operator's own infrastructure: it cannot be discovered, because every
   * entry left of the trusted boundary is an unverified string. `true` used to
   * mean *take the leftmost*, which behind the documented proxy is *take
   * whatever the caller sent* (`FJS-744`).
   */
  trustProxy?:  TrustProxy
  /**
   * How many bytes junction will hold for one socket that is not draining,
   * before closing it rather than growing without bound. Default 8MB
   * — see send-queue.ts, which is also where the reason a frame needs holding at
   * all is written down.
   *
   * There is deliberately no knob for Bun's own buffer: `maxBackpressureLimit`
   * is accepted and ignored (measured on 1.3.11 — 64KB, 1MB and 16MB all drop
   * at the same ~16.9MB), so exposing it would be a control that changes
   * nothing.
   */
  wsMaxQueued?: number
  /**
   * The inbound bounds. Every limit the HTTP transport has — body size, the
   * DDoS gate, the rate limiter — stopped at the upgrade, so the transport
   * junction PREFERS was the cheapest way to exhaust it: from one anonymous
   * socket, 20 000 `find` frames were answered in 1.1s and took a victim's
   * latency from 9.2ms to 1093ms, a 15MB frame took it to 49.8ms, and 3000
   * anonymous sockets were accepted in 2.2s (`FJS-705`).
   */
  ws?: WsLimits
}

/**
 * What one socket may do.
 *
 * `maxFrameBytes` and `maxPayloadLength` are two facts, not one knob written
 * twice: the first is what this APP accepts and is refused by name with a
 * 1009, the second is what this PROCESS will buffer at all and is enforced by
 * the runtime, which closes with a bare 1006 and no reason — measured on Bun
 * 1.3.11, and indistinguishable from a network fault, which is why the app's
 * own limit sits below it and answers first.
 *
 * `maxFrameBytes` defaults to `maxBodySize`, which is the whole argument for
 * the number: a socket must not be a wider door than a POST.
 */
export interface WsLimits {
  /** Refused by name with 1009. Default: `maxBodySize` (256KB). */
  maxFrameBytes?:       number
  /** Bun's own ceiling — closes 1006, no reason. Default 1MB. */
  maxPayloadLength?:    number
  /** Frames per second per socket, token bucket. Default 100, burst 2x. */
  maxFramesPerSecond?:  number
  /** Concurrent unresolved frames per socket. Default 32. */
  maxInFlight?:         number
  /** Sockets from one IP. Default 256. 0 is unlimited. */
  maxConnectionsPerIp?: number
  /** Sockets in total. Default 0 — unlimited, because only an operator knows
   *  what this box can hold, and a wrong guess here refuses real users. */
  maxConnections?:      number
  /** Seconds a socket that sends nothing keeps its principal before the
   *  bearer is asked again (`FJS-D1201`); a frame asks it every time. Default
   *  60. 0 asks only on a frame. */
  reverifySeconds?:     number
}

/**
 * The third argument of `app.ws` (`FJS-D688`). `limits` overrides
 * `config.http.ws` field by field for this route; `maxPayloadLength` is Bun's
 * and one for the whole server, so it is not here. `upgrade` runs before the
 * socket is accepted: a `Response` refuses it, anything else proceeds.
 */
export interface WsRouteOptions {
  limits?:  Omit<WsLimits, 'maxPayloadLength'>
  upgrade?: (req: Request) => Response | void
}

const WS_DEFAULTS = {
  maxPayloadLength:    1024 * 1024,
  maxFramesPerSecond:  100,
  maxInFlight:         32,
  maxConnectionsPerIp: 256,
  maxConnections:      0,
  reverifySeconds:     60,
} as const

// ─── HTTP Transport ───────────────────────────────────────────────────────

export class HttpTransport {

  readonly router: Router
  readonly stats:  TransportStats

  private _opts:        HttpTransportOptions
  private _server:      ReturnType<typeof Bun.serve> | null = null
  private _ddos:        Map<string, { count: number; reset: number }> = new Map()
  // Sockets currently open per IP. The per-IP bound is checked at UPGRADE, so
  // a refusal is an HTTP response the caller can read rather than a close code
  // after the fact.
  private _wsPerIp:     Map<string, number> = new Map()
  private _wsLimits!:   Required<WsLimits>
  private _upgradeOrigins: CsrfOptions['origins']
  private _ddosGc:      ReturnType<typeof setInterval> | null = null
  private _reverifyTick: ReturnType<typeof setInterval> | null = null
  private _wsRoutes: Array<{
    path:     string
    segments: RouteSegment[]
    handlers: WsHandlerSet
    // Only the route's own overrides: the rest is `_wsLimits` read at the
    // upgrade, since `reconfigure()` replaces it after `channels()` has
    // registered /ws (`FJS-4605`).
    limits:   Omit<WsLimits, 'maxPayloadLength'>
    upgrade?: WsRouteOptions['upgrade']
  }> = []

  /**
   * Every socket this server currently holds open.
   *
   * Bun does not enumerate them and `server.stop()` without `force` waits for
   * open connections — and a WebSocket does not end on its own, so a graceful
   * stop with one attached can never resolve. `app.stop()` raced it against a
   * timeout, which meant every shutdown with a live client took the whole
   * `drainTimeout` and then reported success with the socket still open
   * (`FJS-460`).
   *
   * So the transport keeps the set itself. It is here rather than in the
   * channels plugin because a socket is the TRANSPORT's, not one plugin's: an
   * app that registers its own `app.http.ws(...)` route holds connections the
   * plugin has never heard of, and those stall a shutdown exactly the same way.
   */
  private _sockets = new Set<Bun.ServerWebSocket<WsData>>()

  /**
   * HTTP requests currently being answered.
   *
   * The only thing a graceful stop is actually waiting for, and the only thing
   * this transport can decide for itself. Bun's own graceful `server.stop()` is
   * not usable as that signal: measured against a bare `Bun.serve`, once a
   * WebSocket has been upgraded the promise never resolves — not after the
   * socket is closed, not after the close handler has run and the client reads
   * `readyState 3`. So the wait is over this number instead.
   */
  private _inFlight = 0

  // Request-independent response helpers, built ONCE per transport.
  // _buildContext used to allocate all of these as fresh closures on every
  // request; they only touch `this.stats`, so one shared set suffices.
  private _sharedHelpers: Pick<TransportContext,
    'json' | 'text' | 'html' | 'redirect' | 'stream' | 'empty'>

  constructor(opts: HttpTransportOptions = {}) {
    this.router = new Router()
    this.stats  = createStats()

    const stats = this.stats
    this._sharedHelpers = {
      json: (data, status = 200) => {
        stats.response.json++
        const text = JSON.stringify(data)
        return own(new Response(text, { status, headers: H_JSON }), text)
      },
      text: (data, status = 200) => {
        stats.response.text++
        return own(new Response(data, { status, headers: H_TEXT }), typeof data === 'string' ? data : null)
      },
      html: (data, status = 200) => {
        stats.response.html++
        return own(new Response(data, { status, headers: H_HTML }), typeof data === 'string' ? data : null)
      },
      redirect: (location, status = 302) => {
        stats.response.redirect++
        return new Response(null, { status, headers: { location } })
      },
      stream: (readable, type, status = 200) => {
        stats.response.stream++
        return streamed(new Response(readable, { status, headers: { 'content-type': type } }))
      },
      empty: (status = 204) => {
        stats.response.empty++
        return new Response(null, { status })
      },
    }
    this._opts  = {
      port:        3000,
      hostname:    '0.0.0.0',
      maxBodySize: 256 * 1024,
      compress:    true,
      powered:     'Junction',
      ...opts
    }
    this._applyOpts()
  }

  /**
   * Take options that arrived after construction. `createApp` builds the
   * transport before `junction.config.js` is read, so what the file states
   * under `app.http` reaches it here (`FJS-3717`). Everything the options
   * derive is derived again.
   */
  reconfigure(patch: Partial<HttpTransportOptions>): void {
    this._opts = { ...this._opts, ...patch }
    this._applyOpts()
  }

  /** What is computed from `_opts` rather than read from it at request time. */
  private _applyOpts(): void {
    const opts = this._opts

    // `maxFrameBytes` follows `maxBodySize` unless the app says otherwise: a
    // socket must not be a wider door than a POST, and a number invented here
    // would be a second answer to a question the app has already given.
    this._wsLimits = {
      ...WS_DEFAULTS,
      maxFrameBytes: opts.maxBodySize ?? 256 * 1024,
      ...Object.fromEntries(Object.entries(opts.ws ?? {}).filter(([, v]) => v !== undefined)),
    } as Required<WsLimits>
    const every = this._wsLimits.reverifySeconds
    if (typeof every !== 'number' || !Number.isFinite(every) || every < 0) {
      throw new Error(`http.ws.reverifySeconds must be a number of seconds, zero or more (got ${every})`)
    }

    // Refused here rather than at `Bun.serve`, where it is a throw out of
    // `start()` with the app already half-built.
    const idle = opts.idleTimeout
    if (idle !== undefined && (!Number.isInteger(idle) || idle < 0 || idle > 255)) {
      throw new Error(
        `http.idleTimeout must be a whole number of seconds between 0 and 255 (got ${idle}). ` +
        `It is the runtime's own bound and 255 is its ceiling; for a longer request, set ` +
        `http.requestTimeout, which this app answers itself.`
      )
    }

    for (const part of ['cert', 'key'] as const) {
      const path = opts.tls?.[part]
      if (opts.tls && (typeof path !== 'string' || !existsSync(path))) {
        throw new Error(`http.tls.${part} must be the path of an existing PEM file (got ${JSON.stringify(path)}).`)
      }
    }

    const cap = opts.maxConcurrentRequests
    if (cap !== undefined && (!Number.isInteger(cap) || cap < 0)) {
      throw new Error(`http.maxConcurrentRequests must be a whole number, 0 for unlimited (got ${cap}).`)
    }

    // GC: prune expired DDoS counters every window interval so the map
    // doesn't accumulate every IP the server has ever seen. Handle is kept
    // so stop() can clear it, and a second pass replaces it.
    if (this._ddosGc) { clearInterval(this._ddosGc); this._ddosGc = null }
    if (opts.ddos?.enabled) {
      this._ddosGc = setInterval(() => {
        const now = Date.now()
        for (const [ip, rec] of this._ddos) {
          if (rec.reset < now) this._ddos.delete(ip)
        }
      }, opts.ddos.window ?? 60_000)
      if (this._ddosGc.unref) this._ddosGc.unref()
    }
  }

  // ─── Start server ──────────────────────────────────────────────────

  /**
   * `port` and `hostname` override the configured ones for this bind only. The
   * app passes its loaded config here, because these options were captured in
   * `createApp`, before `junction.config.js` and `PORT` were read (`FJS-2839`).
   * A port of 0 is an OS-chosen free one, read back from `.port`, which is what
   * makes a test server parallel-safe.
   */
  start(port?: number, hostname?: string): ReturnType<typeof Bun.serve> {

    // Build route cache — must happen before first request
    this.router.build()

    setMaxQueuedBytes(this._opts.wsMaxQueued)

    // Once a second, so a socket comes due within a second of its interval.
    this._reverifyTick ??= setInterval(() => this._wsReverifyDue(), 1000)
    this._reverifyTick.unref?.()

    // The generic is what types `ws` in the four handlers below. Without it Bun
    // infers `ServerWebSocket<unknown>` and every one of them is an argument
    // mismatch against the _ws* methods, which DO know what they put on
    // `ws.data` — so the socket's payload type was stated in four places and
    // agreed with by none.
    this._server = Bun.serve<WsData>({
      port:     port ?? this._opts.port,
      hostname: hostname ?? this._opts.hostname,
      ...(this._opts.idleTimeout !== undefined ? { idleTimeout: this._opts.idleTimeout } : {}),
      ...(this._opts.tls ? { tls: { cert: Bun.file(this._opts.tls.cert), key: Bun.file(this._opts.tls.key) } } : {}),
      // Bun cuts any body past this, a declared one before `fetch` runs with a
      // bare 413 and a chunked one mid-read, logging neither (`FJS-3090`,
      // `FJS-4342`). So it sits at or above every bound a route can have, and
      // the route's own bound refuses first and by name. Never below Bun's
      // default.
      maxRequestBodySize: Math.max(this._opts.maxBodySize ?? 0, this.router.largestBodyBound, BUN_MAX_REQUEST_BODY),

      fetch:(req, server) => this._handle(req, server),

      // WebSocket handlers
      websocket: {
        // The hard ceiling. Bun closes an oversize frame with a bare 1006 and
        // no reason, so this is a memory bound and never the app's answer —
        // `maxFrameBytes` sits below it and refuses by name first.
        maxPayloadLength: this._wsLimits.maxPayloadLength,
        // Bun dispatches `message` while an async `open` is still awaiting, so
        // the frames wait on this instead (`FJS-1828`).
        open:    (ws)            => { ws.data.opened = this._wsOpen(ws) },
        message: (ws, msg)       => this._wsMessage(ws, msg),
        close:   (ws, code, reason) => this._wsClose(ws, code, reason),
        drain:   (ws)            => this._wsDrain(ws),
      },

      error: (err) => {
        this._opts.onError?.(err)
        return new Response('Internal Server Error', { status: 500 })
      }
    })

    return this._server
  }

  /**
   * The port actually bound, or null before start(). Configured `port: 0` asks
   * the OS for a free one, and without this there is no way to learn which —
   * which is the difference between a parallel-safe test server and a suite
   * that collides on a fixed number and reports it as the app being broken.
   */
  get port(): number | null {
    return this._server?.port ?? null
  }

  // Swap the auth implementation used for session resolution. Public API —
  // core's app.setAuth() previously reached into the private _opts field
  // via type-erasing casts, which no type-checker could protect.
  // The build this process is serving, stated on every response so a browser
  // running the previous one can tell. Set after `load-config` rather than at
  // construction, for the reason `setAuth` is: the transport exists before the
  // config file has been read. Null keeps `_finalizeWithHeaders`'s no-op fast
  // path intact for every app that never deployed. `core/build-id.ts` owns it.
  private _buildId: string | null = null

  setBuildId(id: string | null): void {
    this._buildId = id
  }

  // `createApp` builds the transport before the app object it returns, so the
  // app arrives here once it exists, and before any request can.
  private _app: App | null = null

  setApp(app: App): void {
    this._app = app
  }

  // The as-of time of the read-only copy this process serves, or null for a
  // writable one. Outpost routes no copy whose answers lack it (`FJS-D1996`).
  private _readOnlyAsOf: string | null = null

  setReadOnlyCopy(asOf: string | null): void {
    this._readOnlyAsOf = asOf
  }

  /**
   * From the first line of `app.stop()`. Every answer then carries
   * `Connection: close`, so a client holding a keep-alive socket opens a new
   * one somewhere else rather than sending its next request into a process
   * that is closing — measured, one arrived during the drain and was answered
   * 200 (`FJS-693`). False for the whole life of a running app, which is what
   * keeps `_finalizeWithHeaders`'s no-op fast path intact.
   */
  setDraining(on: boolean): void {
    this._draining = on
  }

  private _draining = false

  /**
   * helmet's headers, for the answers that never reach a route: a static file,
   * a 404, a 405. Middleware runs only for a matched route, so without this an
   * unrouted path goes out with none of them. `helmet()` is the only caller.
   */
  setSecurityHeaders(headers: Record<string, string> | null): void {
    this._securityHeaders = headers
  }

  private _securityHeaders: Record<string, string> | null = null

  private _withSecurityHeaders(response: Response): Response {
    const security = this._securityHeaders
    if (!security) return response
    const headers = new Headers(response.headers)
    for (const [k, v] of Object.entries(security)) if (!response.headers.has(k)) headers.set(k, v)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }

  setAuth(auth: SessionVerifier): void {
    this._opts.auth = auth
  }

  /**
   * Accept the session token from a cookie of this name, as well as from
   * `Authorization: Bearer` and `x-api-key`. Pass null to stop.
   *
   * Exists so an auth plugin can turn cookie mode on from its own `register()`
   * rather than making the app state it twice. `cookieAuth: true` on
   * @frontierjs/auth used to set a cookie nothing read back — declaring the
   * mode in one place and having the transport honor it is what closes that.
   *
   * See extractToken for why this is opt-in rather than always on.
   *
   * `secure` names the cookie `__Host-<name>` on the wire, in what is written
   * and in what is read, and writes it `Secure` with `Path=/` (`FJS-D1957`).
   * Another App under the same parent domain can set a plain `session` with a
   * `Domain` attribute and the browser sends it here; a `__Host-` cookie is the
   * one name such a cookie cannot take. Only that name is read, because a
   * fallback would take the planted one whenever the person had no session
   * (`FJS-D1978`).
   */
  setAuthCookie(name: string | null, opts: { secure?: boolean } = {}): void {
    this._opts.authCookie       = name
    this._opts.authCookieSecure = !!opts.secure
  }

  /** The cookie the session is read from, as the browser holds it, or null
   *  when cookie mode is off. Read at start, because the mode that opens the
   *  CSRF exposure is the one that installs `csrf()` (`FJS-D610`). */
  get authCookie(): string | null {
    const name = this._opts.authCookie
    if (!name) return null
    return this._opts.authCookieSecure ? `__Host-${name}` : name
  }

  /** The origins besides the app's own that may open a socket: the csrf list,
   *  stated by csrf() or by the start phase that would borrow cors's for it.
   *  With none, an Origin must name the request's own host (`FJS-D1207`). */
  setUpgradeOrigins(origins: CsrfOptions['origins']): void {
    this._upgradeOrigins = origins
  }

  get upgradeOrigins(): CsrfOptions['origins'] {
    return this._upgradeOrigins
  }

  /**
   * Stop listening, and actually let go of the socket.
   *
   * Three steps, and the order is the whole of it:
   *
   *   1. Say goodbye to every live WebSocket, so a client learns the server is
   *      going rather than seeing its connection vanish.
   *   2. Wait — bounded by `drainTimeout` — for anything still outstanding.
   *   3. Stop by force.
   *
   * Resolves false when step 3 cut something off, so the caller can say the
   * stop was not clean (`FJS-3944`).
   *
   * **The close code is 1012 Service Restart and not 1001 Going Away, which is
   * the one that means this.** Measured against a bare `Bun.serve`: a close sent
   * as 1001 reaches the peer as **1000**, while 1012 and a private 4001 arrive
   * unchanged. So the code that says *the server is going away* is the one code
   * this transport cannot deliver, and 1012 is the nearest registered thing that
   * survives. `@frontierjs/junction/client` reconnects on both; a proxy or a
   * client that told them apart would be misinformed by 1000.
   *
   * Both waits are junction's own, and neither is Bun's graceful stop. That is
   * a measurement too: once a WebSocket has been upgraded, `server.stop()`
   * never resolves — not after the socket is closed, not after the close
   * handler has run and the client reads `readyState 3`.
   *
   * Waiting on it cost the full drain timeout on every shutdown that had ever
   * held a client, and then reported *Shutdown complete* with that client's
   * socket still open at `readyState 1` — nobody told, nothing closed. A suite
   * whose `afterAll` is that call outlived bun's 5s hook limit four runs in
   * five, which is how it was found (`FJS-460`). The port itself was released
   * promptly even then: a graceful stop stops accepting at once and only its
   * PROMISE is the part that hangs.
   */
  async stop(drainMs = 5_000): Promise<boolean> {
    // Clear the DDoS GC timer and counters regardless of server state.
    if (this._ddosGc) {
      clearInterval(this._ddosGc)
      this._ddosGc = null
    }
    this._ddos.clear()
    if (this._reverifyTick) {
      clearInterval(this._reverifyTick)
      this._reverifyTick = null
    }

    if (!this._server) return true
    const server = this._server
    this._server = null

    for (const ws of this._sockets) {
      // A socket already closing throws on a second close, and one client
      // cannot be allowed to stop the shutdown of the rest.
      try { ws.close(1012, 'Server shutting down') } catch {}
    }

    // Wait for what is actually outstanding — the close handshakes and any
    // request still being answered — then take the server down by FORCE.
    //
    // Not `server.stop()` and a race against it. Measured against a bare
    // `Bun.serve`: once a WebSocket has been upgraded, a graceful stop never
    // resolves — the socket closes, the close handler runs, the client reads
    // `readyState 3`, and the promise still does not settle. Waiting on it cost
    // the full drain timeout on every shutdown that had ever held a client, and
    // then reported success with the port still bound (`FJS-460`).
    //
    // The set is not cleared before the wait: `_wsClose` removes each socket as
    // Bun reports it closed, so the size going to zero is a real signal rather
    // than a sleep. It usually costs one tick — the frame is already on the
    // wire by then, which is measured rather than assumed: a client attached to
    // this shutdown reports `{ code: 1012, reason: 'Server shutting down' }`
    // about 2ms after `stop()` returns.
    const deadline = Date.now() + drainMs
    while ((this._sockets.size > 0 || this._inFlight > 0) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5))
    }
    const drained = this._sockets.size === 0 && this._inFlight === 0
    this._sockets.clear()

    server.stop(true)
    return drained
  }

  // ─── WebSocket route registration ──────────────────────────────────
  // Called before start() — registers a route that accepts WS upgrades.
  // Same {param} segment syntax as HTTP routes.

  ws(path: string, handlers: WsHandlerSet, opts: WsRouteOptions = {}): void {
    if (this.router.isBuilt) {
      throw new Error(`Cannot register WS route ${path} after router is built`)
    }
    const segments = parsePathSegments(path)
    const limits   = Object.fromEntries(Object.entries(opts.limits ?? {}).filter(([, v]) => v !== undefined))
    this._wsRoutes.push({ path, segments, handlers, limits, upgrade: opts.upgrade })
  }

  /** `Router.move` for a WS route — the same `apiPrefix` case (`FJS-3072`). */
  moveWs(from: string, to: string): void {
    if (this.router.isBuilt) {
      throw new Error(`Cannot move WS route ${from} after router is built`)
    }
    const route = this._wsRoutes.find(r => r.path === from)
    if (!route) throw new Error(`No WS route ${from} to move to ${to}`)
    route.path     = to
    route.segments = parsePathSegments(to)
  }

  // ─── fetch() — public request handler for testing ─────────────────
  // The same function Bun.serve calls, exposed so tests can call it
  // directly without spinning up a real port.
  // router.build() must have been called first (or call app.start()).
  // It answers before the wire, so it shows a Content-Length a route set on a
  // ReadableStream body that Bun.serve drops, sending the body chunked. A test
  // that asks a download's length asks a socket (test/raw-file-length.test.ts,
  // FJS-4274).
  //
  // Usage in tests:
  //   const res = await app.http.fetch(new Request('http://localhost/users'))
  async fetch(req: Request): Promise<Response> {
    // `fetch()` drives the handler with no listener behind it, so there is no
    // Server to hand it — only the one method the handler can call. Asserting
    // straight onto Server claims an overlap that does not exist; the two-step
    // is what says "this is a stand-in", which is the honest description.
    const mockServer = { upgrade: () => false }
    return this._handle(req, mockServer as unknown as ReturnType<typeof Bun.serve>)
  }

  // Every answer passes here, refusals and timeouts included, so the copy's
  // header is set here and nowhere else.
  private async _handle(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {
    const response = await this._handleCapped(req, server)
    const asOf = this._readOnlyAsOf
    if (!asOf || !response) return response
    // A Response answered again carries the same value, so setting it in place
    // is safe; one with immutable headers (a redirect, a fetched one) is copied.
    try {
      response.headers.set(READ_ONLY_HEADER, asOf)
      return response
    } catch {
      const headers = new Headers(response.headers)
      headers.set(READ_ONLY_HEADER, asOf)
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
    }
  }

  private async _handleCapped(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {
    const cap = this._opts.maxConcurrentRequests
    if (cap && this._inFlight >= cap && req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      this.stats.response.error++
      return this._errorResponse(Object.assign(new Unavailable(
        `This server is handling ${cap} requests already. Try again shortly.`, { retryAfter: 1 }), { kind: 'overloaded' as const }))
    }
    this._inFlight++
    try {
      const bound = this._opts.requestTimeout
      if (!bound || bound <= 0) return await this._handleRequest(req, server)
      return await this._withDeadline(req, server, bound)
    } finally {
      this._inFlight--
    }
  }

  /**
   * Answer 503 if the handler has not, rather than letting the socket reset.
   *
   * The runtime's timer has to be moved out of the way first, or it fires
   * first and the caller reads ECONNRESET — which is the state every app was
   * in: Bun's 10-second default killed a slow request with no status, no body
   * and nothing this app could log. `server.timeout` is per REQUEST, so this
   * raises the bound for the one in hand and leaves every other connection on
   * the configured idle timeout.
   *
   * The handler is not stopped, because nothing in JavaScript stops one. It
   * goes on running and its eventual outcome is announced through `onError` —
   * the same answer caravan gives an orphaned job attempt, and for the same
   * reason: work still writing after the caller has been answered is the thing
   * nobody expects, so it is said rather than swallowed.
   */
  private async _withDeadline(
    req:    Request,
    server: ReturnType<typeof Bun.serve>,
    ms:     number
  ): Promise<Response> {
    // Five seconds of headroom, up to the ceiling the runtime enforces. The
    // runtime counts in ticks of four seconds that are already running when the
    // request arrives, so a bound can fire up to four seconds early: with one
    // second of headroom, half the requests under a 6s deadline were cut at
    // 4.2–6.0s and read ECONNRESET (Bun 1.4.5).
    const seconds = Math.min(255, Math.ceil(ms / 1000) + 5)
    try { (server as { timeout?: (r: Request, s: number) => void }).timeout?.(req, seconds) } catch {}

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false

    const work = this._handleRequest(req, server)
    const deadline = new Promise<Response>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        this.stats.response.error++
        const late = this._errorResponse(Object.assign(
          new Unavailable(`This request took longer than ${ms}ms and was not answered.`), { kind: 'timeout' as const }))
        late.headers.set('connection', 'close')
        resolve(late)
      }, ms)
    })

    work.then(
      () => { if (timedOut) this._opts.onError?.(new Error(
        `A handler finished after its ${ms}ms deadline had already been answered 503 ` +
        `(${req.method} ${new URL(req.url).pathname}). Its work still ran.`
      )) },
      (err) => { if (timedOut) this._opts.onError?.(err) },
    )

    try   { return await Promise.race([work, deadline]) }
    finally { clearTimeout(timer) }
  }

  private async _handleRequest(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {

    this.stats.request.total++

    const method = req.method.toUpperCase()
    const url    = new URL(req.url)
    const path   = url.pathname

    // Resolve the client IP ONCE per request, from the socket address —
    // the only client-unforgeable source. Forwarding headers are consulted
    // only when trustProxy is explicitly enabled (see HttpTransportOptions).
    const remoteAddr = (server as { requestIP?: (r: Request) => { address: string } | null })
      .requestIP?.(req)?.address
    const clientIP = extractIP(req, remoteAddr, this._opts.trustProxy)

    // ── DDoS protection ────────────────────────────────────────────
    if (this._opts.ddos?.enabled) {
      const ip  = clientIP
      const now = Date.now()
      const rec = this._ddos.get(ip)

      if (rec) {
        if (now < rec.reset) {
          rec.count++
          if (rec.count > this._opts.ddos.limit) {
            this.stats.request.blocked++
            return new Response('Too Many Requests', { status: 429 })
          }
        } else {
          rec.count = 1
          rec.reset = now + this._opts.ddos.window
        }
      } else {
        this._ddos.set(ip, { count: 1, reset: now + (this._opts.ddos.window ?? 60000) })
      }
    }

    // ── WebSocket upgrade ──────────────────────────────────────────
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      return this._handleUpgrade(req, server, url, path) ?? new Response('Not Found', { status: 404 })
    }

    // ── Route lookup — Tier 1 O(1) then Tier 2 ────────────────────
    // Routes are checked BEFORE static files: the router lookup is an
    // in-memory match while static serving stats the filesystem, so with
    // the old static-first order every API GET paid a disk probe. Dynamic
    // routes therefore now take precedence over same-path static files.
    let match = this.router.lookup(method, path)

    // A HEAD is a GET whose body is discarded, and that discarding is the
    // runtime's — Bun drops the body off any response to a HEAD and leaves the
    // headers. So an app that registers `GET /things` answers HEAD too, which
    // is what every HTTP client, cache and uptime probe expects; without it
    // every resource in every app answered 404 to a HEAD. A registered HEAD
    // route still wins: the fallback only runs after the lookup missed.
    if (!match && method === 'HEAD') match = this.router.lookup('GET', path)

    // ── Static file serving (only for unrouted GETs) ───────────────
    if (!match && this._opts.static && (method === 'GET' || method === 'HEAD')) {
      const staticResp = await serveStatic(req, path, this._opts.static)
      if (staticResp) {
        this.stats.response.file++
        return this._withSecurityHeaders(staticResp)
      }
    }

    if (!match) {
      // Nothing answered this method — but something may answer the path. The
      // two are different answers to the caller: 404 says look for another
      // URL, 405 says look at your verb, and only the second can name what
      // would have worked.
      const allowed = this.router.allowedMethods(path)
      return this._withSecurityHeaders(
        allowed.length > 0 ? this._methodNotAllowed(method, allowed) : this._notFound(path)
      )
    }

    // ── Parse body ─────────────────────────────────────────────────
    // A `{ body: 'stream' }` route is handed `req.body` unread: a parse buffers
    // the whole body before the handler runs, so an upload larger than memory
    // could not be a route at all (`FJS-D1159`). Either kind is held to the
    // route's own bound, or the app's when it states none (`FJS-D2258`).
    const route   = match.route
    const label   = `${route.method} ${route.path}`
    const bound   = route.maxBodySize ?? this._opts.maxBodySize
    const setting = route.maxBodySize !== undefined ? `the maxBodySize ${label} states` : undefined
    let parsed: ParsedBody
    try {
      parsed = route.body === 'stream'
        ? { type: 'stream', data: boundedBody(req, bound ?? Infinity, setting ?? 'http.maxBodySize', err => this._warn(
            'request body cut at its bound', { route: label, limit: err.limit, read: err.size },
          )), files: [], size: 0 }
        : await parseBody(req, bound, setting)
    } catch (err) {
      // Only the size bound answers 413. Everything else this can throw is a
      // body the parser could not make sense of, and calling that too large
      // sends the caller looking for a limit they are nowhere near.
      if (err instanceof BodyTooLargeError) {
        // The refusal lands with bytes still on the wire. `connection: close`
        // is what says so to anything in front of us; Bun itself ignores it
        // and keeps the socket, so the abandoned bytes are read as the start
        // of the next request and BUN answers that one 400 before this app
        // sees it — measured, and measured as far as it goes: the leftover is
        // refused as malformed rather than parsed, so nothing is smuggled.
        // One connection of the sender's own is spent. Draining instead would
        // keep it clean and is not worth it: it means accepting every byte of
        // a flood the app has already refused.
        return new Response(err.message, {
          status:  413,
          headers: { 'content-type': 'text/plain; charset=utf-8', connection: 'close' },
        })
      }
      // The one malformed body that says why: the sender wrote digits this
      // transport cannot keep, and "Bad Request" would send them hunting.
      if (err instanceof UnsafeIntegerError) {
        return new Response(err.message, { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } })
      }
      return new Response('Bad Request', { status: 400 })
    }

    // ── Lazy headers proxy ─────────────────────────────────────────
    // Most handlers read 1–3 headers (authorization, content-type, origin).
    // Copying all headers into a plain object on every request is O(n_headers)
    // work that's wasted when most of those keys are never accessed.
    //
    // Instead, expose a Proxy that reads from req.headers on first access
    // per key and caches the result. Iteration (for middleware that needs all
    // headers) still works via the ownKeys / getOwnPropertyDescriptor traps,
    // but defers the cost until the iteration actually happens.
    const headersCache: Record<string, string> = {}
    const headers = new Proxy(headersCache, {
      get(target, key: string) {
        if (key in target) return target[key]
        const val = req.headers.get(key) ?? undefined
        if (val !== undefined) target[key] = val
        return val
      },
      has(_target, key: string) {
        return req.headers.has(key)
      },
      // Support Object.entries / for...in used by middleware that iterates headers
      ownKeys(_target) {
        // Populate cache on first full iteration
        req.headers.forEach((val, key) => { headersCache[key] = val })
        return Object.keys(headersCache)
      },
      getOwnPropertyDescriptor(_target, key: string) {
        const val = req.headers.get(key as string)
        if (val === null) return undefined
        headersCache[key as string] = val
        return { value: val, writable: true, enumerable: true, configurable: true }
      },
    }) as Record<string, string>

    // ── Resolve auth ───────────────────────────────────────────────
    // The headers come with the bearer token. A provider that binds one
    // database ignores them; one whose people live per tenant needs them,
    // because this runs before any hook and therefore before a tenant has been
    // resolved (`CredentialOrigin`).
    // `headers.host ?? url.host`: a request built in-process — a test, an
    // internal call, `app.http.fetch(new Request(...))` — carries no Host
    // header at all, because Host is a forbidden header name for a Request
    // the platform did not put on a socket. The URL still names it.
    let user: SessionContext | null = null
    const host = (headers.host ?? url.host) || null
    const principal = await resolvePrincipal({
      verifiers: this._opts.credentials,
      req: {
        method, path, query: url.search.slice(1), headers,
        body: parsed.bytes ? new Uint8Array(parsed.bytes) : (parsed.raw ?? ''), host,
      },
      auth:  this._opts.auth,
      token: this._opts.auth ? extractToken(headers, this.authCookie) : null,
    }).catch(() => null)
    if (principal === REFUSE) {
      return this._withSecurityHeaders(this._errorResponse(refusedCredential(headers.authorization, host)))
    }
    user = principal

    // After the credential, which may be a signature over exactly these bytes.
    // Before the service, which would otherwise be handed no body and answer
    // about a field the sender never got to omit (`FJS-1415`).
    if (parsed.malformed) {
      return this._withSecurityHeaders(this._errorResponse(new BadRequest('The request body is not valid JSON')))
    }

    // Parse query once and pass to _buildContext to avoid double parsing.
    // Past a limit the parser throws QueryLimitError (status 400); a filter cut
    // short would be a different filter, so it is refused rather than run.
    // Nothing before the context exists can reach the try below, and Bun's
    // server-level handler answers a bare 500 with no status mapping, so this
    // window answers for itself.
    let ctx: TransportContext
    try {
      const query = parseQuery(url.search)

      // ── Build transport context ──────────────────────────────────
      ctx = this._buildContext(req, url, query, headers, parsed, match.params, user, clientIP)
    } catch (err) {
      this._opts.onError?.(err)
      return this._errorResponse(err)
    }

    // ── Track method stats ─────────────────────────────────────────
    this._trackMethod(method)

    // ── Run middleware chain + handler ─────────────────────────────
    try {
      const response = await this._execute(ctx, match.route.handler, match.route.middleware)
      return await this._finalizeWithHeaders(response, ctx, req.headers.get('accept-encoding') ?? '')
    } catch (err) {
      this._opts.onError?.(err, ctx)
      // Run error response through finalize so correlation ID still appears
      return await this._finalizeWithHeaders(this._errorResponse(err, ctx), ctx, '')
    }
  }

  // ─── Execute middleware + handler ─────────────────────────────────

  private async _execute(
    ctx:        TransportContext,
    handler:    RouteHandler,
    middleware: MiddlewareFn[]
  ): Promise<Response> {

    // The request scope opens here, around every route handler, so a route on
    // app.http.router has it as much as one on app.get: without it an audit
    // row written from /identity/connect/token carries no origin, ip,
    // correlationId or userAgent. The principal is the transport's own answer;
    // a service route opens its own around the pipeline and shadows this.
    // Middleware runs outside it.
    const run = (): Promise<unknown> | unknown => enterRequest({
      origin:        'http',
      headers:       ctx.headers ?? {},
      correlationId: (ctx as unknown as { requestId?: string }).requestId,
      user:          ctx.user ?? null,
      caller:        { ip: ctx.ip, userAgent: ctx.headers?.['user-agent'], headers: ctx.headers ?? {} },
    }, () => handler(ctx))

    ctx.__releases = []
    try {
      return await this._chain(ctx, run, middleware)
    } finally {
      for (const release of ctx.__releases.splice(0)) {
        try { release() } catch (err) { this._opts.onError?.(err, ctx) }
      }
    }
  }

  private async _chain(
    ctx:        TransportContext,
    run:        () => Promise<unknown> | unknown,
    middleware: MiddlewareFn[]
  ): Promise<Response> {

    let response: Response

    if (!middleware.length) {
      response = toResponse(await run(), ctx)
    } else {
      // Middleware chain — each calls next()
      let idx = 0
      let finalResponse!: Response

      const next = async (): Promise<void> => {
        if (idx < middleware.length) {
          await middleware[idx++](ctx, next)
        } else {
          finalResponse = toResponse(await run(), ctx)
          // Stamp status so middleware (e.g. requestLogger) can read it
          ;(ctx).__status = finalResponse.status
        }
      }

      await next()
      response = finalResponse
    }

    // Inject headers that middleware stashed on ctx during the chain.
    // Middleware can't modify the Response directly (it's built inside next()),
    // so they write to known ctx properties and we apply them in _finalizeWithHeaders.
    return response
  }

  // ─── Finalize response — single clone for middleware headers + powered-by + gzip ──
  // Previously _injectCtxHeaders and _finalize could each clone the Response
  // independently (two allocations per request). Now they share one pass:
  // collect all extra headers from ctx side-channels AND powered-by in one
  // Headers object, then clone once.

  private async _finalizeWithHeaders(response: Response, ctx: TransportContext, acceptEncoding: string): Promise<Response> {
    const canDecorate = response.status !== 204 && response.status !== 304

    const cookieHeaders = ctx.__pendingCookies
    const cors          = ctx.__cors
    const security      = this._securityHeaders
    const rateLimit     = ctx.__rateLimit
    const correlation   = ctx.__correlationHeaders

    const needsCacheControl = canDecorate && response.status >= 200 && response.status < 300
    const buildId = this._buildId
    const draining = this._draining
    const hasExtras =
      !!(cookieHeaders?.length || cors || security || rateLimit || correlation) ||
      !!(this._opts.powered && canDecorate) ||
      !!(buildId && canDecorate) ||
      draining

    // Compression decision is readable without cloning anything.
    const rawContentType = response.headers.get('content-type') ?? ''
    const willCompress =
      this._opts.compress !== false &&
      canDecorate &&
      acceptEncoding.includes('gzip') &&
      !STREAMED.has(response) &&
      isCompressible(rawContentType) &&
      !response.headers.has('content-encoding')

    // TRUE no-op fast path: nothing to add, nothing to rewrite, nothing to
    // compress → hand the handler's Response straight back (no Headers copy,
    // no Response clone). Covers 204/304, redirects, errors, pre-encoded
    // bodies, and non-compressible small responses with no middleware headers.
    if (!hasExtras && !needsCacheControl && !willCompress) {
      return response
    }

    // A Response junction built this request is written in place; any other
    // is copied once, since a handler's or a cache's Response may be answered
    // again and a header set on it would be set for every later caller.
    const inPlace = isOwned(response)
    const headers = inPlace ? response.headers : new Headers(response.headers)

    if (cookieHeaders?.length) {
      for (const [name, value, opts] of cookieHeaders) {
        headers.append('set-cookie', serializeSetCookie(name, value, opts as Parameters<typeof serializeSetCookie>[2]))
      }
      if (this._cookiesChanged(ctx, cookieHeaders)) headers.set(CREDENTIAL_HEADER, CREDENTIAL_CHANGED)
    }

    if (cors)        for (const [k, v] of Object.entries(cors))        headers.set(k, v)
    // The handler's word stands, as it does for Cache-Control: a page that
    // states its own CSP is the way one route loosens the app's
    if (security)    for (const [k, v] of Object.entries(security))    if (!response.headers.has(k)) headers.set(k, v)
    if (rateLimit)   for (const [k, v] of Object.entries(rateLimit))   headers.set(k, v)
    if (correlation) for (const [k, v] of Object.entries(correlation)) headers.set(k, v)
    if (this._opts.powered && canDecorate)
      headers.set('x-powered-by', this._opts.powered)
    // Stated, never compared: the client holds the build it loaded and is the
    // side that knows what to do about a difference.
    if (buildId && canDecorate) headers.set(BUILD_HEADER, buildId)
    if (draining) headers.set('connection', 'close')

    // ── Cache-Control ───────────────────────────────────────────────────────
    // Replace the blunt NOCACHE constant that was hardcoded in ctx.json() /
    // ctx.paginate() with context-aware directives. Only on 2xx; never
    // override a Cache-Control the handler already set explicitly. This used
    // to re-set it unconditionally, so a raw route answering a graded file
    // with `no-store` went out as `private, no-cache`, which a browser may
    // keep on disk (`FJS-1662`).
    if (canDecorate && response.status >= 200 && response.status < 300) {
      const isRead = ctx.method === 'GET' || ctx.method === 'HEAD'
      const own = response.headers.get('cache-control')
      const handlerSet = own !== null && own !== BAKED_CACHE_CONTROL

      const varyOnCredential = () => {
        const existing = headers.get('vary')
        headers.set('vary', existing ? `${existing}, Authorization, Cookie` : 'Authorization, Cookie')
      }

      if (handlerSet) {
        // The handler's word stands. An authenticated read still varies on
        // the credential, whatever it allowed, so no shared cache serves it across.
        if (isRead && ctx.user?.id != null) varyOnCredential()
      } else if (!isRead) {
        // Writes must never be cached anywhere
        headers.set('cache-control', 'no-store')
      } else if (ctx.user?.id != null) {
        // A credentialed answer is not kept on disk: `private, no-cache` lets
        // a browser store it. Cookie mode carries no Authorization, so the
        // Vary names both.
        headers.set('cache-control', 'no-store')
        varyOnCredential()
      } else {
        // Public read — no-store keeps CDN out; Junction's server-side
        // cache (cache: true on the service) is the intended layer.
        headers.set('cache-control', 'no-store')
      }
    }

    // ── Compression ─────────────────────────────────────────────────────────
    // Decision was made up top (willCompress) from the original headers.
    if (!willCompress) {
      return inPlace ? response : new Response(response.body, { status: response.status, headers })
    }

    const text = ownedText(response)
    if (text !== null) {
      // Too small — compression overhead not worth it. Counts characters, not
      // bytes: the floor is a size guess, not a limit.
      if (text.length < MIN_COMPRESS_BYTES) return response
      return gzipped(text, response.status, headers)
    }

    const readStart = performance.now()
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (isDevelopmentEnv()) {
      warnSlowCompress(ctx.method, ctx.path, rawContentType, performance.now() - readStart)
    }

    if (bytes.byteLength < MIN_COMPRESS_BYTES) {
      return new Response(bytes, { status: response.status, headers })
    }

    return gzipped(bytes, response.status, headers)
  }

  // ─── Build TransportContext ────────────────────────────────────────

  private _buildContext(
    req:     Request,
    url:     URL,
    query:   Record<string, unknown>,
    headers: Record<string, string>,
    parsed:  Awaited<ReturnType<typeof parseBody>>,
    params:  Record<string, string>,
    user:    ReturnType<typeof Object.create>,
    clientIP?: string
  ): TransportContext {

    // IP was already resolved (socket-address-first) in _handle — reuse it
    // rather than re-parsing headers.
    const ip = clientIP ?? extractIP(req)
    const pendingCookies: Array<[string, string, Record<string, unknown>]> = []

    // Lazy cookie parse — most API traffic is bearer-token and never reads
    // ctx.cookies, so don't pay header parsing until first access.
    let _cookies: Record<string, string> | undefined
    let replayed: Request | undefined

    // Build response helpers bound to this request. The request-independent
    // helpers (json/text/html/redirect/stream/empty) are shared, prebuilt
    // closures — see _sharedHelpers in the constructor.
    const ctx: TransportContext = {
      ...this._sharedHelpers,

      method:   req.method.toUpperCase(),
      path:     url.pathname,
      route:   params,
      query,
      headers,
      body:     parsed.data,
      rawBody:  parsed.raw,
      files:    parsed.files,
      ip,
      protocol: url.protocol.startsWith('https') ? 'https' : 'http',
      host:     url.host,
      user,
      app:      this._app as App,
      signal:   req.signal,

      file: async (filePath, served = {}) => {
        this.stats.response.file++
        const file = Bun.file(filePath)
        if (!await file.exists()) return new Response('Not Found', { status: 404 })

        // `root` is last: a configured static root is for URL paths, and this
        // path is one the app chose.
        const staticResp = await serveStatic(req, '/' + filePath, {
          ...this._opts.static,
          root: ''
        }, served)
        return staticResp ?? new Response(file)
      },

      // ── Pagination envelope ────────────────────────────────────
      // Builds a consistent { data, total, limit, offset, next, prev }
      // response with absolute next/prev URLs derived from the current request.

      paginate: (data, total, opts) => {
        this.stats.response.json++

        const { limit } = opts
        const offset = opts.offset ?? 0

        const base   = `${url.protocol}//${url.host}${url.pathname}`

        // The request's own parameters round-trip through the query kit, which
        // keeps `$` literal and types intact; the window is the directives
        // kit's spelling, not a second one.
        function buildUrl(newOffset: number, newLimit: number): string {
          const params = parseQueryString(url.search)
          delete params.$offset
          delete params.$limit
          return base + encodeQueryString({ ...params, ...directiveParams({ offset: newOffset, limit: newLimit }) })
        }

        const next = offset + limit < total ? buildUrl(offset + limit, limit)         : null
        const prev = offset > 0             ? buildUrl(Math.max(0, offset - limit), limit) : null

        return new Response(
          JSON.stringify({ data, total, limit, offset, next, prev }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      },

      // ── Server-Sent Events ─────────────────────────────────────
      // Returns the Response immediately (must be returned from the handler)
      // and a send() function to push events, close() to end the stream,
      // and onDisconnect() to register cleanup when the client disconnects.
      //
      // Usage:
      //   app.get('/events', (ctx) => {
      //     const { response, send, close, onDisconnect } = ctx.sse()
      //     const timer = setInterval(() => send({ data: { ts: Date.now() } }), 1000)
      //     onDisconnect(() => clearInterval(timer))   // ← clean up on disconnect
      //     return response
      //   })

      sse: () => {
        this.stats.response.sse++

        let controller: ReadableStreamDefaultController<Uint8Array>
        const disconnectCallbacks: (() => void)[] = []

        const readable = new ReadableStream<Uint8Array>({
          start(c) { controller = c },
          cancel()  {
            // Client disconnected — run all registered cleanup callbacks
            for (const cb of disconnectCallbacks) {
              try { cb() } catch {}
            }
          }
        })

        const send = (event: import('./types.ts').SseEvent | unknown): void => {
          const e = (event && typeof event === 'object' && 'data' in (event as object))
            ? event as import('./types.ts').SseEvent
            : { data: event }
          // Outside the try: a refusal is the caller's mistake, and the catch
          // below is for a stream the client already closed.
          const msg = formatEvent(e)
          try {
            controller.enqueue(ENCODER.encode(msg))
          } catch { /* stream already closed */ }
        }

        const close = (): void => {
          try { controller.close() } catch {}
        }

        const onDisconnect = (cb: () => void): void => {
          disconnectCallbacks.push(cb)
        }

        return {
          response: streamed(new Response(readable, {
            status: 200,
            headers: {
              'content-type':      'text/event-stream; charset=utf-8',
              'cache-control':     'no-cache',
              'connection':        'keep-alive',
              'x-accel-buffering': 'no',   // disable Nginx buffering
            }
          })),
          send,
          close,
          onDisconnect,
        }
      },

      get cookies() {
        return _cookies ??= parseCookies(req.headers.get('cookie') ?? '')
      },
      setCookie: (name, value, opts = {}) => {
        // Named here, so a refusal is the handler's own error.
        pendingCookies.push(this._asWritten([name, value, opts]))
        ;(ctx as unknown as { __pendingCookies: typeof pendingCookies }).__pendingCookies = pendingCookies
      },

      $raw: {
        // The parse above spent `req`, so a handler handed it reads nothing.
        // Rebuilt once, on first ask, from the bytes the parse kept. A stream
        // route's original would read past the route's bound.
        get $req() {
          if (parsed.type === 'stream') {
            return replayed ??= new Request(req.url, {
              method: req.method, headers: req.headers, body: parsed.data as ReadableStream | null,
              signal: req.signal, duplex: 'half',
            } as RequestInit)
          }
          if (!parsed.bytes) return req
          return replayed ??= new Request(req.url, {
            method: req.method, headers: req.headers, body: parsed.bytes, signal: req.signal,
          })
        },
        url:  req.url,
      }
    }

    return ctx
  }

  // ─── WebSocket handling ────────────────────────────────────────────

  private _handleUpgrade(
    req:    Request,
    server: ReturnType<typeof Bun.serve>,
    url:    URL,
    path:   string
  ): Response | null {

    // Route the upgrade through the same zero-allocation matcher as HTTP requests.
    let matched: (typeof this._wsRoutes)[number] | null = null
    let matchedParams: Record<string, string> = {}

    for (const route of this._wsRoutes) {
      const params = matchPathDirect(route.segments, path)
      if (params !== null) {
        matched       = route
        matchedParams = params
        break
      }
    }

    if (!matched) return null
    const matchedHandlers = matched.handlers
    const routeLimits     = { ...this._wsLimits, ...matched.limits }

    this.stats.request.websocket++

    let query: Record<string, unknown>
    try { query = parseQuery(url.search) } catch (err) { return this._errorResponse(err) }   // over a limit: refused at the upgrade
    const headers = Object.fromEntries(req.headers.entries())

    // Before any credential is read: a browser applies no CORS to a handshake
    // and sends its cookies with it, so any page could otherwise open a socket
    // the session cookie authenticates (`FJS-3189`). No Origin passes, since
    // only a browser sends one.
    const foreign = originRefusal(headers, this._upgradeOrigins, true)
    if (foreign) return new Response(`WebSocket: ${foreign}`, { status: 403 })

    // Read once here and taken off the headers the socket keeps: those become
    // every frame's `ctx.caller.headers`, and the logger redacts by name, which
    // `sec-websocket-protocol` is not.
    const credential = this._opts.auth ? extractToken(headers, this.authCookie) : null
    const search     = url.search.slice(1)
    const offered    = headers['sec-websocket-protocol']
    const rest       = withoutBearer(offered)
    if (rest === undefined) delete headers['sec-websocket-protocol']
    else headers['sec-websocket-protocol'] = rest
    const ip      = extractIP(
      req,
      (server as { requestIP?: (r: Request) => { address: string } | null }).requestIP?.(req)?.address,
      this._opts.trustProxy
    )

    // Store everything needed to build WsContext in ws.data.
    // user is null here — resolved asynchronously in _wsOpen.
    const wsData: WsData = {
      path,
      params:   matchedParams,
      query,
      search,
      headers,
      ip,
      user:     null,
      bearer:   bearerFromProtocols(offered),
      credential,
      handlers: matchedHandlers,
      locals:   {},
      bounds:   {
        maxFrameBytes:      routeLimits.maxFrameBytes,
        maxFramesPerSecond: routeLimits.maxFramesPerSecond,
        maxInFlight:        routeLimits.maxInFlight,
        reverifySeconds:    routeLimits.reverifySeconds,
      },
    }

    // Refused HERE rather than closed after `open`, because an upgrade that
    // does not happen is an HTTP response the caller can read, where a close
    // code arrives on a socket the client believes it established.
    const perIp = routeLimits.maxConnectionsPerIp
    const total = routeLimits.maxConnections
    if (total > 0 && this.stats.performance.online >= total)
      return new Response('Too many connections', { status: 503 })
    if (perIp > 0 && (this._wsPerIp.get(ip) ?? 0) >= perIp)
      return new Response('Too many connections from this address', { status: 503 })

    // The route's own refusal: a path ticket that names nothing is turned away
    // as an HTTP response rather than upgraded and closed after.
    if (matched.upgrade) {
      try {
        const refused = matched.upgrade(req)
        if (refused instanceof Response) return refused
      } catch (err) { return this._errorResponse(err) }
    }

    // Selected by name: Bun would otherwise echo the FIRST offer, and an app's
    // own client may offer its protocols in any order.
    const selected = rest?.split(',').some(p => p.trim() === WS_PROTOCOL)
      ? { 'Sec-WebSocket-Protocol': WS_PROTOCOL }
      : undefined
    const upgraded = server.upgrade(req, { data: wsData, headers: selected })

    return upgraded
      ? undefined as unknown as null   // Bun owns the response
      : new Response('WebSocket Upgrade Failed', { status: 400 })
  }

  // ── Build WsContext from ws.data ──────────────────────────────────
  // Called once per lifecycle event. Wraps the raw Bun WS with the
  // same ergonomic surface as TransportContext.

  private _buildWsContext(ws: Bun.ServerWebSocket<WsData>): WsContext {
    return {
      path:    ws.data.path,
      route:   ws.data.params,
      query:   ws.data.query,
      headers: ws.data.headers,
      ip:      ws.data.ip,
      user:    ws.data.user,
      locals:  ws.data.locals,
      send(data: string | object): void {
        // Never ws.send() directly. A dropped frame is silent — send-queue.ts is
        // the one place that knows what Bun's return value means.
        wsSend(ws, typeof data === 'string' ? data : JSON.stringify(data))
      },
      close(code?: number, reason?: string): void {
        ws.close(code, reason)
      },
      $ws: ws,
    }
  }

  /** Resolves false when the socket was refused, so its held frames are dropped. */
  private async _wsOpen(ws: Bun.ServerWebSocket<WsData>): Promise<boolean> {
    this.stats.performance.online++
    this._sockets.add(ws)
    this._wsPerIp.set(ws.data.ip, (this._wsPerIp.get(ws.data.ip) ?? 0) + 1)

    // Verified here rather than at upgrade because a verifier is async and
    // Bun's upgrade() is synchronous. The credential was read there, from the
    // same places an HTTP request's is — the cookie included, or a
    // cookie-authenticated app connects as anonymous. The upgrade is a GET with
    // no body, so a signed request is signed over an empty one.
    if (this._opts.auth || this._opts.credentials?.length) {
      const token = ws.data.credential ?? null
      ws.data.credential = null
      const headers = ws.data.headers ?? {}
      let principal: SessionContext | null | typeof REFUSE
      let bearer = false
      try {
        ;({ principal, bearer } = await resolveCaller({
          verifiers: this._opts.credentials,
          // The UPGRADE request's headers — the only ones a socket ever has, and
          // the same ones `withTenantDb` reads off a frame's context.
          req: {
            method: 'GET', path: ws.data.path, query: ws.data.search ?? '', headers,
            body: '', host: headers.host ?? null,
          },
          auth:  this._opts.auth,
          token,
        }))
      } catch {
        principal = REFUSE
      }
      // A provider answers null for a token it does not recognize as often as
      // it throws — `@frontierjs/auth` does — so on the app's own socket a
      // present token that came back null is the same refusal (`FJS-1830`).
      if (principal === null && token && ws.data.handlers[SESSION_SOCKET]) principal = REFUSE
      if (principal === REFUSE) {
        // A credential that was PRESENT and did not verify is a refusal, not
        // anonymity. Swallowing it connected a revoked, expired or forged
        // session as a stranger with no error frame and no close, so the
        // client's own `4001` no-reconnect branch was dead code and the
        // plugin's doc comment promised an `auth_failed` message nothing ever
        // sent (`FJS-702`). A socket with NO credential is still anonymous —
        // that is a caller who claimed nothing.
        //
        // Closed before `open` runs, so nothing joins a channel and no
        // `connected` frame goes out. 4001 is application-defined and the
        // reason rides it, because a bare code reads as a network fault.
        // `_wsClose` runs for this socket too, and is the one place it is uncounted.
        ws.close(4001, 'auth_failed')
        return false
      }
      ws.data.user = principal
      if (bearer && principal) {
        ws.data.credential = token
        ws.data.verifiedAt = Date.now()
      }
    }

    const ctx = this._buildWsContext(ws)
    try { await ws.data.handlers.open?.(ctx) } catch (err) { this._wsFailed(err) }

    // Signal the client that auth is resolved and the connection is registered.
    // The client defers _wsReady until it receives this — prevents service calls
    // from firing before verifySession and connMap registration are complete.
    // The build this process serves rides the frame that already exists rather
    // than a second one: `connected` is sent once per socket, which is exactly
    // the cadence this needs — a deploy restarts the container, so every socket
    // drops and the reconnect is when a stale client finds out. A client that
    // predates the field ignores it.
    //
    // Only the app's own socket sends it: a route's peer speaks its own
    // protocol, and a frame it did not define is one it answers as malformed
    // (`FJS-D688`).
    if (ws.data.handlers[SESSION_SOCKET]) {
      wsSend(ws, JSON.stringify(
        this._buildId ? { type: 'connected', build: this._buildId } : { type: 'connected' }))
    }
    return true
  }

  /**
   * Tell the client why a frame was dropped.
   *
   * A `service_call` is answered by its id, every time: the client settles a
   * call only on a result or error carrying that id, so a refusal it cannot
   * attribute leaves the call pending for its whole timeout to reject 408 —
   * the cap worked and the caller was told nothing (`FJS-1882`). The answer is
   * one fixed small frame to a frame the sender had to send, which is not the
   * amplifier. Anything else gets the bare error, at most once a second:
   * an unattributable error per dropped frame is egress with no reader.
   */
  private _wsRefuse(ws: Bun.ServerWebSocket<WsData>, code: string, message: string, frame?: string | Buffer): void {
    // A raw route's peer cannot read junction's error frame, and dropping the
    // frame silently would leave a gap in its stream: the close says which
    // bound was crossed, with the code as the reason.
    if (!ws.data.handlers[SESSION_SOCKET]) {
      ws.close(1008, code)
      return
    }
    const callId = typeof frame === 'string' ? this._wsCallId(frame) : undefined
    if (callId !== undefined) {
      const error = new TooManyRequests(message, { code }).toJSON()
      wsSend(ws, JSON.stringify({ type: 'service_error', id: callId, error }))
      return
    }
    const l = ws.data.limits!
    const now = Date.now()
    if (now - l.told < 1000) return
    l.told = now
    wsSend(ws, JSON.stringify({ type: 'error', error: { code, message } }))
  }

  /** The id of a `service_call` frame, or `undefined` for any other frame. */
  private _wsCallId(frame: string): string | number | undefined {
    if (!frame.includes('"service_call"')) return undefined
    try {
      const p = JSON.parse(frame)
      if (p?.type === 'service_call' && (typeof p.id === 'string' || typeof p.id === 'number')) return p.id
    } catch {}
    return undefined
  }

  private async _wsMessage(ws: Bun.ServerWebSocket<WsData>, message: string | Buffer): Promise<void> {
    const lim = ws.data.bounds
    const l   = ws.data.limits ??= { tokens: lim.maxFramesPerSecond, refilled: Date.now(), inFlight: 0, told: 0 }

    // ── The app's own size limit ──────────────────────────────────────
    // Below Bun's ceiling, so this is the answer a caller actually gets: 1009
    // is *message too big* and it carries a reason, where the runtime's 1006
    // reads as the network having dropped.
    const size = typeof message === 'string' ? Buffer.byteLength(message) : message.length
    if (size > lim.maxFrameBytes) {
      if (ws.data.handlers[SESSION_SOCKET]) {
        // Answered by the call's id (`FJS-1882`): the close rejects every
        // pending call, and only this answer tells the sender it was the size.
        const text   = `Frame is ${size} bytes; this app accepts ${lim.maxFrameBytes}`
        const callId = typeof message === 'string' ? this._wsCallId(message) : undefined
        wsSend(ws, JSON.stringify(callId !== undefined
          ? { type: 'service_error', id: callId, error: Object.assign(fromStatusCode(413, text), { data: { code: 'frame_too_large' } }).toJSON() }
          : { type: 'error', error: { code: 'frame_too_large', message: text } }))
      }
      ws.close(1009, 'frame_too_large')
      return
    }

    // ── Frames per second ─────────────────────────────────────────────
    // A token bucket rather than a counter per window: a window boundary lets
    // twice the allowance through across it, which against 20 000 frames in a
    // second is not a rounding error. Burst is 2x, so an ordinary client
    // catching up after a reconnect is not refused.
    const now  = Date.now()
    const rate = lim.maxFramesPerSecond
    if (rate > 0) {
      l.tokens  = Math.min(rate * 2, l.tokens + ((now - l.refilled) / 1000) * rate)
      l.refilled = now
      if (l.tokens < 1) {
        this._wsRefuse(ws, 'rate_limited', `More than ${rate} frames per second`, message)
        return
      }
      l.tokens -= 1
    }

    // ── Concurrent work ───────────────────────────────────────────────
    // The rate limit bounds arrivals and says nothing about how much work is
    // outstanding: 100 frames a second against a service call taking a second
    // each is 100 concurrent calls, which is the shape that took a victim's
    // latency to a second.
    if (lim.maxInFlight > 0 && l.inFlight >= lim.maxInFlight) {
      this._wsRefuse(ws, 'too_many_in_flight', `More than ${lim.maxInFlight} frames in flight`, message)
      return
    }

    // Counted while it waits for `open`, so a caller writing before its
    // credential verifies is bounded the same as one writing after.
    l.inFlight++
    try {
      if (!await ws.data.opened) return
      if (!await this._wsReverify(ws)) return
      const ctx = this._buildWsContext(ws)
      await ws.data.handlers.message?.(ctx, message)
    } catch (err) { this._wsFailed(err) }
    finally { l.inFlight-- }
  }

  // ── Asking the bearer again ───────────────────────────────────────
  //
  // A logout, a revoke from another device, an expiry or a role change reaches
  // HTTP on the next request and reached an open socket never: it went on
  // receiving graded broadcasts as the principal it upgraded with (`FJS-3187`).
  // Every frame asks again, at HTTP's cost, and the tick asks for a socket that
  // only receives (`FJS-D1201`). An unchanged answer keeps the OLD object,
  // because channels memoizes a cohort key on it.

  /** Resolves false when the socket was closed for it, so the frame is dropped. */
  private _wsReverify(ws: Bun.ServerWebSocket<WsData>): Promise<boolean> {
    if (ws.data.revoked) return Promise.resolve(false)
    const token = ws.data.credential
    if (!token || !this._opts.auth) return Promise.resolve(true)
    // A burst of frames shares one check.
    return ws.data.verifying ??= this._wsAsk(ws, token).finally(() => { ws.data.verifying = undefined })
  }

  private async _wsAsk(ws: Bun.ServerWebSocket<WsData>, token: string): Promise<boolean> {
    let fresh: SessionContext | null
    try {
      fresh = await bearerPrincipal(this._opts.auth!, token, { host: ws.data.headers.host ?? null, headers: ws.data.headers })
    } catch (err) {
      // 1011 and not 4001: a provider that cannot answer has not refused, and
      // 4001 is the code the client stops reconnecting on.
      this._wsFailed(err)
      return this._wsEnd(ws, 1011, 'reverify_failed')
    }
    if (fresh && Bun.deepEquals(fresh, ws.data.user)) {
      ws.data.verifiedAt = Date.now()
      return true
    }
    // The upgrade's split (`FJS-1830`): the app's socket refuses a session that
    // is gone, and a raw route's reconnect is anonymous.
    const refused = !fresh && !!ws.data.handlers[SESSION_SOCKET]
    return this._wsEnd(ws, refused ? 4001 : 1001, refused ? 'auth_failed' : 'session changed')
  }

  private _wsEnd(ws: Bun.ServerWebSocket<WsData>, code: number, reason: string): false {
    ws.data.revoked = true
    // A socket already closing throws on a second close.
    try { ws.close(code, reason) } catch {}
    return false
  }

  private _wsReverifyDue(): void {
    const now = Date.now()
    for (const ws of this._sockets) {
      const every = ws.data.bounds.reverifySeconds
      if (!every || !ws.data.credential || ws.data.verifying) continue
      if (now - (ws.data.verifiedAt ?? 0) < every * 1000) continue
      void this._wsReverify(ws)
    }
  }

  // The session cookie under the name `setAuthCookie` gave it. A clear names
  // it too, and a browser refuses a `__Host-` cookie that is not `Secure` with
  // `Path=/`, so both attributes follow the name rather than the write.
  private _asWritten(cookie: [string, string, Record<string, unknown>]): [string, string, Record<string, unknown>] {
    const [name, value, opts] = cookie
    if (!name || name !== this._opts.authCookie) return cookie
    if (!this._opts.authCookieSecure) {
      if (opts.secure) throw new TypeError(
        `The session cookie ${JSON.stringify(name)} is written Secure, so the browser holds __Host-${name}, ` +
        `and it is read as ${name}. Pass setAuthCookie(${JSON.stringify(name)}, { secure: true }) (FJS-D1957).`)
      return cookie
    }
    if ((opts.path ?? '/') !== '/') throw new TypeError(
      `The session cookie ${JSON.stringify(name)} is __Host-${name}, which a browser refuses with Path=${String(opts.path)}.`)
    return [`__Host-${name}`, value, { ...opts, secure: true, path: '/' }]
  }

  // ── A cookie that changed after a socket's upgrade ────────────────
  //
  // A frame's headers are the upgrade's, so a cookie this response sets or
  // clears never reaches an open socket: a cleared link cookie kept reading
  // over it until the tab reloaded (`FJS-1503`). Every socket upgraded with
  // the old value is closed, and its reconnect carries whatever the browser
  // now holds. Only a request holding the old value can name it, so this
  // closes no stranger's socket (`FJS-D548`) — for a value one browser holds.
  // Every visitor holds `theme=dark`, so a cookie written readable to page
  // script, which is no credential, closes nothing. Answers whether any cookie
  // changed, for the header that tells the caller's own client to cycle — a
  // cookie the request did not carry is one no socket can be matched on.
  private _cookiesChanged(ctx: TransportContext, set: Array<[string, string, Record<string, unknown>]>): boolean {
    let changed = false
    const stale: Array<[string, string]> = []
    for (const [name, value, opts] of set) {
      const cleared = value === '' || (typeof opts.maxAge === 'number' && opts.maxAge <= 0)
      const was     = ctx.cookies[name]
      if (!cleared && was === value) continue
      if (cleared && was === undefined) continue
      changed = true
      // A clear says nothing of what it clears, so it always closes.
      const credential = cleared || opts.httpOnly === true || name === this.authCookie
      if (credential && was !== undefined) stale.push([name, was])
    }
    if (!stale.length) return changed
    for (const ws of this._sockets) {
      const jar = parseCookies(ws.data.headers?.cookie ?? '')
      if (!stale.some(([name, was]) => jar[name] === was)) continue
      // A socket already closing throws on a second close.
      try { ws.close(1001, 'credential changed') } catch {}
    }
    return changed
  }

  private _releaseIp(ip: string): void {
    const n = (this._wsPerIp.get(ip) ?? 0) - 1
    // Deleted at zero rather than left at 0: the map is keyed by caller-supplied
    // address space, so a row per IP that ever connected is itself unbounded.
    if (n > 0) this._wsPerIp.set(ip, n)
    else this._wsPerIp.delete(ip)
  }

  private async _wsClose(ws: Bun.ServerWebSocket<WsData>, code: number, reason: string): Promise<void> {
    this.stats.performance.online--
    this._sockets.delete(ws)
    this._releaseIp(ws.data.ip)
    dropSendQueue(ws)
    try {
      await ws.data.opened
      const ctx = this._buildWsContext(ws)
      await ws.data.handlers.close?.(ctx, code, reason)
    } catch (err) { this._wsFailed(err) }
  }

  /** A handler's throw has no response to become, so it is announced the way a stray route error is. */
  private _wsFailed(err: unknown): void {
    try { this._opts.onError?.(err) } catch {}
  }

  private async _wsDrain(ws: Bun.ServerWebSocket<WsData>): Promise<void> {
    // The socket has room again — anything held back goes out first, in order,
    // before any handler gets a chance to write more.
    flushSendQueue(ws)
    const ctx = this._buildWsContext(ws)
    try { await ws.data.handlers.drain?.(ctx) } catch (err) { this._wsFailed(err) }
  }

  // ─── Helpers ──────────────────────────────────────────────────────

  private _notFound(path: string): Response {
    this.stats.response.error++
    return this._errorResponse(new NotFound(`${path} not found`))
  }

  /**
   * `405`, or the default answer to an `OPTIONS`.
   *
   * `Allow` is required on a 405 and is the whole value of the status: without
   * it the caller is told they used the wrong verb and not which one is right.
   * HEAD is listed wherever GET is, because this transport answers it; OPTIONS
   * is listed because this method IS the OPTIONS answer when nothing else
   * claimed the path — a `cors()` app registers `OPTIONS /*` and wins the
   * lookup above, so this only ever runs for an app that installed no CORS.
   */
  private _methodNotAllowed(method: string, allowed: string[]): Response {
    const set = new Set(allowed)
    if (set.has('GET')) set.add('HEAD')
    set.add('OPTIONS')
    const allow = [...set].sort()

    if (method === 'OPTIONS') {
      this.stats.response.empty++
      return new Response(null, { status: 204, headers: { allow: allow.join(', ') } })
    }

    this.stats.response.error++
    return this._errorResponse(new MethodNotAllowed(`${method} is not allowed here`, undefined, undefined, allow))
  }

  // `ctx` is the request a raw route or a middleware threw in: its id is the
  // body's `instance`, which the request store no longer holds by this point.
  private _errorResponse(err: unknown, ctx?: TransportContext): Response {
    return errorResponse(err, undefined, { errorMappers: this._opts.errorMappers },
      (ctx as { requestId?: string } | undefined)?.requestId)
  }

  private _warn(message: string, meta: Record<string, unknown>): void {
    if (this._opts.onWarn) { try { this._opts.onWarn(message, meta) } catch {} }
    else console.warn(`[junction] ${message}`, meta)
  }

  private _trackMethod(method: string): void {
    const m = method.toLowerCase() as keyof typeof this.stats.request
    if (m in this.stats.request)
      (this.stats.request as Record<string, number>)[m]++
  }
}

// ─── Response coercion ────────────────────────────────────────────────────
// Converts whatever a handler returned into a proper Response

function toResponse(result: unknown, ctx: TransportContext): Response {
  if (result instanceof Response) return result
  if (result instanceof Promise) throw new Error('Handler returned a Promise — use async/await')
  if (result === null || result === undefined) return ctx.empty()
  if (typeof result === 'string') return ctx.text(result)
  return ctx.json(result)
}

// ─── Token extraction from headers ───────────────────────────────────────

/**
 * Resolve the session token for a request.
 *
 * Order is deliberate: an explicitly-attached credential always beats an
 * ambiently-attached one, so a Bearer token or an API key wins over the cookie
 * even when both are present. That makes "act as someone else for this one
 * call" possible from a browser that is also holding a session cookie.
 *
 * ── Why the cookie is opt-in (FJS-002) ────────────────────────────────────
 *
 * This used to read only `authorization` and `x-api-key`, so
 * `auth({ auth, cookieAuth: true })` set an httpOnly cookie that
 * nothing ever read back: `ctx.user` stayed null and a cookie-only request to
 * any protected route was 401. The documented mode handed you a session you
 * could not use.
 *
 * It stays OFF unless a cookie name is supplied, and that is a security
 * decision rather than caution about breaking things. A Bearer token has to be
 * attached by script, so a cross-site request cannot forge one. A cookie is
 * attached by the browser automatically, which is what makes CSRF possible at
 * all — so an app only gets that exposure when it asks for it, and asking
 * installs `csrf()` at start (`FJS-D610`). `SameSite=Lax`, which
 * @frontierjs/auth sets, withholds the cookie from a cross-site write, but a
 * cross-site POST to /auth/login carries no cookie and sets one (`FJS-1818`).
 */
function extractToken(
  headers:    Record<string, string>,
  cookieName: string | null = null,
): string | null {
  const auth = headers['authorization']
  if (auth?.startsWith('Bearer ')) return auth.slice(7)

  const apiKey = headers['x-api-key']
  if (apiKey) return apiKey

  // A browser socket's bearer, which cannot ride Authorization (`FJS-D486`).
  const offered = bearerFromProtocols(headers['sec-websocket-protocol'])
  if (offered) return offered

  if (cookieName) {
    const raw = headers['cookie']
    if (raw) {
      const value = parseCookies(raw)[cookieName]
      // An empty cookie is how a logout clears one. Treating '' as a token
      // would send a guaranteed-failing verifySession on every request after
      // sign-out.
      if (value) return value
    }
  }

  return null
}
