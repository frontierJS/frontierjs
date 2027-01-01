// framework/client/index.ts
// ─────────────────────────────────────────────────────────────────────────
// Junction Browser Client
//
// Works in the browser with no bundler — import as ESM or compile to a
import { BUILD_HEADER, BUILD_FIELD } from '../core/build-id.ts'
import { WS_PROTOCOL, WS_BEARER, WS_TOKEN_SAFE, CREDENTIAL_HEADER, CREDENTIAL_CHANGED } from '../core/ws-auth.ts'
// single file with `bun build framework/client/index.ts --outfile hub/ui/public/junction-client.js`
//
// Usage:
//   const client = createJunctionClient({ url: 'http://localhost:3001' })
//   await client.auth.signIn('admin@acme.com', 'secret')
//
//   const servers = client.service('servers')
//   const list    = await servers.find({ query: { status: 'online' } })
//   await servers.patch('srv_1', { role: 'build' })
//
//   servers.on('created', s => console.log('new server', s))
//   servers.on('patched', s => updateRow(s))
//
// ─────────────────────────────────────────────────────────────────────────

// Two imports, and both are here for one reason: what the server means is
// shared with it rather than re-described here, and both modules are pure and
// dependency-free, so they bundle into the browser build without pulling
// anything else in. The envelope is the shape the server sends — re-describing
// it is precisely how the two ends drifted before. `orderBy` is the same story
// one field along: the client places a pushed row in a list it cannot re-query,
// so it must read the caller's `-createdAt` the way the server compiles it.
import { EntryRegistry, entryKey, type EntryView } from './entries.ts'
import { encodeQueryString } from '@frontierjs/toolbelt/query'
import { directiveParams as toDirectiveParams } from '@frontierjs/toolbelt/directives'
import { isListResult, isServiceResult, wrapResult, ResultShapeError, type ListResult, type ServiceResult } from '../core/envelope.ts'
import type { QueryDirectives } from '../core/directives.ts'
import { comparatorFor } from '@frontierjs/toolbelt/query'
import { parseEvents, type ParseState } from '@frontierjs/toolbelt/sse'
export type { ListResult, ServiceResult }
export { ResultShapeError }

// ─── The service type registry ────────────────────────────────────────────
//
// Empty here, filled by the app. This is what carries the schema's types past
// the server: `litestone types --audience client --augment junction` writes the
// row types AND
//
//   declare module '@frontierjs/junction/client' {
//     interface ServiceTypes extends GeneratedServiceTypes {}
//   }
//
// after which `client.service('posts')` answers a `ServiceProxy<Post>` with no
// type argument, and a column the model does not declare is a compile error in
// the browser. Declaration merging on an exported interface is how a slot an app
// fills is typed here (Invariant 5) — the alternative, a type parameter on the
// client, has to be restated at every call site, which is the hand-written type
// this replaces.
//
// An app that generates nothing keeps exactly what it had: with nothing
// augmented `keyof ServiceTypes` is `never`, so the inferring overload matches
// no call and every one falls to the open second overload.
export interface ServiceTypes {}

/** The service names the app has declared a row type for. `never` until one is. */
export type KnownService = Extract<keyof ServiceTypes, string>

/**
 * The row a declared service answers.
 *
 * The mapping is not decoration. A proxy is generic over
 * `T extends Record<string, unknown>`, and an INTERFACE — which is what
 * `litestone types` emits and what an app hand-writes — does not satisfy that:
 * only a type alias of an object type gets TypeScript's implicit index
 * signature. Passing the interface straight through therefore failed the
 * constraint and fell back to the open shape, so every call compiled and
 * nothing was typed. Mapping the members produces an anonymous object type
 * that satisfies it, while an undeclared column is still an error.
 */
export type ServiceRow<K extends KnownService> = { [P in keyof ServiceTypes[K]]: ServiceTypes[K][P] }

// ─── The method answer registry ───────────────────────────────────────────
//
// A custom method's declared `output:` names a `type` in the seed, but WHICH
// service answers WHICH method is in the app's `methods:` arrays, and
// `litestone types` reads only the seed. So the map is the app's to state, in
// the same slot shape as ServiceTypes (Invariant 5):
//
//   declare module '@frontierjs/junction/client' {
//     interface ServiceMethods { posts: { search: SearchResult } }
//   }
//
// after which `client.service('posts').invoke('search')` answers a
// `SearchResult`. A method not listed, and every app that lists nothing, keeps
// answering `unknown`: with nothing augmented `KnownMethod` is `never`, so the
// typed overload matches no call and each falls to the open one.
export interface ServiceMethods {}

/** The methods a service has a declared answer for. `never` until one is. */
export type KnownMethod<N extends string> =
  N extends keyof ServiceMethods ? Extract<keyof ServiceMethods[N], string> : never

/** What `method` on service `N` answers; `unknown` when the app declared none. */
export type MethodAnswer<N extends string, M extends string> =
  N extends keyof ServiceMethods
    ? M extends keyof ServiceMethods[N] ? ServiceMethods[N][M] : unknown
    : unknown

// ─── Types ────────────────────────────────────────────────────────────────

export interface JunctionClientOptions {
  url?: string // base URL, default = window.location.origin
  token?: string // pre-set token (e.g. from localStorage)
  workspaceId?: string // pre-set workspace
  // Caller-varied headers this client puts on EVERY call, over either
  // transport. `setCallHeader` is the same thing after construction.
  //
  // The workspace was the only value that had ever needed this, so it was
  // built as one hardcoded name on both sides; a guest basket needs the same
  // shape and there was no second way in. Over HTTP these are real headers;
  // over the socket they ride the frame and the server merges them into
  // `ctx.caller.headers`, but ONLY the names the app declared in
  // `http.callHeaders` — a frame that could name its own header could name
  // Authorization, and the identity belongs to the upgrade.
  callHeaders?: Record<string, string>

  /**
   * The build this client was shipped as — what it compares the server's
   * against. Sierra's build stamps it into the page; an app may state it.
   *
   * Absent, nothing is compared and no `stale` event ever fires, which is the
   * right behavior for a dev server and for an app that does not build one in.
   */
  build?: string
  timeout?: number // request timeout ms, default 30_000
  reconnectDelay?: number // initial WS reconnect delay ms, default 1_000
  reconnectMax?: number // max reconnect delay ms, default 30_000
  // URL prefix for service routes. MUST match the server's `apiPrefix` config.
  // Default '' — the server default, which registers services at /{service}.
  // Set to '/api' or '/api/v1' only when the app sets apiPrefix to the same.
  apiPrefix?: string
  // The auth plugin's own prefix, default '/auth' — RELATIVE to apiPrefix, the
  // same way the plugin's `prefix` option is, because every route an app
  // registers is mounted under apiPrefix. Match the plugin's option and leave
  // apiPrefix to say where the app lives.
  authPrefix?: string
  // Where the session token is kept between page loads. Absent = nowhere, and
  // the token lives for the life of the object.
  //
  // This is here rather than in the UI layer because the token has one owner:
  // Sierra used to write localStorage in its own login() while the client held
  // the token in memory, so signing in through the client left storage empty
  // and writing storage by hand left the socket unauthenticated. Both halves
  // now hang off setToken().
  tokenStorage?: TokenStore
  // The names the auth plugin registered its three services under. Only needed
  // when the server renamed them — see AuthPluginOptions.services.
  authServices?: AuthServiceNames
  // MUST match `auth({ auth, cookieAuth: true })` on the server.
  //
  // In cookie mode the session lives in an httpOnly cookie the browser will not
  // let this object read, so `token` is empty BY DESIGN and its emptiness stops
  // meaning "nobody is signed in". Anything deciding whether to ask the server
  // who the caller is has to read this instead — see `hasCredential`.
  cookieAuth?: boolean
  // How long a row's entry lingers after the last view lets go of it, ms.
  // Default 30_000; `0` drops it the moment nothing holds it.
  //
  // A TTL rather than a reference count the application maintains: Apollo and
  // Relay both ship retain/release and it is the most-complained-about part of
  // either. It is also what makes list -> detail -> back warm (`FJS-D138`).
  entryTtlMs?: number
  // Hand every service call to whoever holds the connection instead of
  // opening one — for a context that cannot keep a socket, like an extension
  // page whose connection lives in its service worker. The holder makes each
  // call with `forward()` and hands pushes back through `receive()`. A call
  // only HTTP can carry (a file, a filtered bulk write, a findFirst) is
  // refused by name: there is no origin here to send it to.
  relay?: (call: RelayedCall) => Promise<unknown>
  // The search the socket's upgrade carries — `/ws?room=tavern` — for an app
  // whose `channels.on('connection')` decides membership from it. It is state
  // of the connection rather than of one open, so a reconnect after a drop
  // asks for the same thing; `setSocketQuery` changes it. Never a credential:
  // that rides the subprotocol list (`FJS-D486`).
  socketQuery?: Record<string, string>
}

/**
 * One service call as the socket would have framed it — what a relayed client
 * hands over, and what the holding client makes with `forward()`. `query` is
 * already in wire spelling, filters and `$`-directives in one bag, exactly as
 * the frame carries it.
 */
export interface RelayedCall {
  service: string
  method:  string
  id:      string | number | null
  data:    Record<string, unknown> | null
  query:   Record<string, unknown> | null
  opts?:   CallOptions
}

/**
 * Somewhere to keep the session token between page loads.
 *
 * `clear()` rather than `set(null)`: a store backed by a cookie or a keychain
 * deletes differently from how it writes, and every implementation of this has
 * had to say so.
 */
export interface TokenStore {
  get():   string | null
  set(token: string): void
  clear(): void
}

/** localStorage, guarded — a server render and a locked-down browser both answer null. */
export function localTokenStore(key: string = 'junction_token'): TokenStore {
  const ls = () => (typeof localStorage !== 'undefined' ? localStorage : null)
  return {
    get()      { try { return ls()?.getItem(key) ?? null } catch { return null } },
    set(token) { try { ls()?.setItem(key, token) } catch {} },
    clear()    { try { ls()?.removeItem(key) } catch {} },
  }
}

/** What the auth plugin's three services are called. Defaults match its own. */
export interface AuthServiceNames {
  account?:  string
  sessions?: string
  apiKeys?:  string
  connections?: string
}

/**
 * How to SHAPE the answer — never which records. The second argument to every
 * read on this client, and the same fields `ctx.directives` carries on the
 * server, from the same declaration (`core/directives.ts`).
 *
 * It used to be a `QueryDirectives` that also held `query`, which made the container
 * both halves of a split the rest of the framework keeps apart (Invariant 10) —
 * and it declared five of them, so `$search`, `$withDeleted` and
 * `$onlyDeleted` had a server that read them, a URL grammar that carried them
 * and no way for a caller here to ask (`FJS-290`). A `.lite` declaring
 * `@@softDelete` gave an app a restore flow it could not build a list screen
 * for.
 *
 *   servers.find({ status: 'online' }, { limit: 20, orderBy: '-name' })
 *   servers.find({}, { onlyDeleted: true })          // the restore screen
 *   servers.find({}, { onlyTemplates: true })        // the template screen
 *   servers.find({}, { search: 'acme' })             // FTS5
 *
 * Filters are the FIRST argument. Always.
 */
export type { QueryDirectives } from '../core/directives.ts'


export type ServiceEvent = 'created' | 'patched' | 'removed' | 'find' | 'get' | string

// ─── EventEmitter ─────────────────────────────────────────────────────────

class EventEmitter {
  private _handlers: Map<string, Set<Function>> = new Map()

  on(event: string, handler: Function): () => void {
    if (!this._handlers.has(event)) this._handlers.set(event, new Set())
    this._handlers.get(event)!.add(handler)
    return () => this.off(event, handler)
  }

  off(event: string, handler: Function): void {
    this._handlers.get(event)?.delete(handler)
  }

  once(event: string, handler: Function): () => void {
    const wrapper = (...args: unknown[]) => {
      handler(...args)
      this.off(event, wrapper)
    }
    return this.on(event, wrapper)
  }

  emit(event: string, ...args: unknown[]): void {
    this._handlers.get(event)?.forEach((h) => {
      try { h(...args) } catch {}
    })
    // Synthetic 'connection' event — fires on any connection state change
    if (event === 'connect' || event === 'disconnect' || event === 'reconnecting' || event === 'reconnected') {
      this._handlers.get('connection')?.forEach((h) => {
        try { h(event, ...args) } catch {}
      })
    }
    // Wildcard '*' listeners
    if (event !== '*') {
      this._handlers.get('*')?.forEach((h) => {
        try { h(event, ...args) } catch {}
      })
    }
  }

  removeAllListeners(event?: string): void {
    if (event) this._handlers.delete(event)
    else this._handlers.clear()
  }
}

/**
 * The option as an HTTP header, and the only place that spelling is written.
 * The socket path builds the same name into `meta.headers`, so a rename is one
 * edit rather than two that can disagree.
 */
const _callHeader = (opts?: CallOptions): { header?: Record<string, string>, callHeaders?: Record<string, string> } => {
  const header = {
    ...(opts?.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
    ..._madeAtHeaders(opts),
  }
  return {
    ...(Object.keys(header).length ? { header } : {}),
    ...(opts?.callHeaders ? { callHeaders: opts.callHeaders } : {}),
  }
}

/**
 * A held write's made-at, and this device's clock as it sends (`FJS-D469`).
 * The second is read now rather than stored with the entry: the server reads
 * the device's offset from it, and only a reading taken at the send measures
 * the clock the made-at was read off.
 */
const _madeAtHeaders = (opts?: CallOptions): Record<string, string> => {
  if (opts?.madeAt == null) return {}
  const made = new Date(opts.madeAt)
  if (Number.isNaN(made.getTime()))
    throw new TypeError(`madeAt must be an instant — a Date, epoch ms or an ISO string. Got ${String(opts.madeAt)}.`)
  return { 'x-frontier-made-at': made.toISOString(), 'x-frontier-sent-at': new Date().toISOString() }
}

/**
 * A custom method's answer: awaited it is the answer, iterated it is each frame a
 * method declared `stream: true` sends, as it arrives (`FJS-D1031`). The last
 * frame is the answer. A method that sends no frames yields its answer once, so
 * a loop does not need to know which kind it called.
 */
export type FramedCall<T> = Promise<T> & AsyncIterable<T>

/**
 * The error a refused call throws: the body's members, flat (`FJS-D2536`).
 * `status`, `kind` and `retryable` say what happened, `errors` is the list a
 * form renders, and `data` is the payload the refusal declared.
 */
export interface CallError extends Error {
  status:     number
  kind?:      string
  retryable?: boolean
  title?:     string
  type?:      string
  instance?:  string
  errors?:    ({ pointer: string, detail: string } | { parameter: string, detail: string })[]
  value?:     unknown
  max?:       number
  available?: string[]
  data?:      unknown
}

const PROBLEM_MEMBERS = ['type', 'title', 'kind', 'retryable', 'instance', 'errors', 'value', 'max', 'available', 'data'] as const

// One reader for every wire, so a form sees the same error over HTTP, a socket
// frame and a stream. A body that is not this API's (a raw route's own JSON, a
// proxy's page) is kept whole under `data`, and its sentence is still said.
function refusal(body: unknown, status: number, fallback: string): CallError {
  const b       = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null
  const problem = b !== null && typeof b.status === 'number' && typeof b.title === 'string'
  const said    = b?.detail ?? b?.message ?? b?.error
  const err     = new Error(typeof said === 'string' && said ? said : fallback) as CallError
  err.status = status
  if (!problem) {
    if (body !== null && body !== undefined && body !== '') err.data = body
    return err
  }
  for (const key of PROBLEM_MEMBERS) if (b![key] !== undefined) (err as unknown as Record<string, unknown>)[key] = b![key]
  return err
}

/** A stream's `frame` events to `onFrame`; its `result` is the answer and its `error` throws. */
async function _readFrames(body: ReadableStream<Uint8Array>, onFrame: (frame: unknown) => void): Promise<unknown> {
  const reader  = body.getReader()
  const decoder = new TextDecoder()
  let state: ParseState | undefined
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const read = parseEvents(decoder.decode(value, { stream: true }), state)
    state = read.state
    for (const e of read.events) {
      if (e.event === 'frame') onFrame(e.data)
      else if (e.event === 'result') { reader.cancel().catch(() => {}); return e.data }
      else if (e.event === 'error') {
        const body = e.data as Record<string, unknown> | null
        reader.cancel().catch(() => {})
        throw refusal(body, typeof body?.status === 'number' ? body.status : 500, 'Service error')
      }
    }
  }
  throw Object.assign(new Error('The stream ended before the call answered'), { status: 502 })
}

function _framed<T>(start: (onFrame: (frame: unknown) => void) => Promise<T>): FramedCall<T> {
  const frames: unknown[] = []
  let framed  = false
  let settled = false
  let wake: (() => void) | null = null
  const answer = start((frame) => { framed = true; frames.push(frame); wake?.() })
  answer.then(() => { settled = true; wake?.() }, () => { settled = true; wake?.() })
  return Object.assign(answer, {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (frames.length) { yield frames.shift() as T; continue }
        if (settled) break
        await new Promise<void>((r) => { wake = r })
        wake = null
      }
      const last = await answer
      if (!framed) yield last
    },
  })
}

/** A custom method's call: the method rides beside the per-call header, never instead of it. */
const _methodCall = (method: string, opts?: CallOptions) => {
  const call = _callHeader(opts)
  return { ...call, header: { 'X-Service-Method': method, ...call.header } }
}

/**
 * The write envelope, and the only place its flag is spelled.
 *
 * A base is a ROW and a write's body already IS its data, so a call carrying
 * one flags the body and puts both inside (`FJS-D338`). With no base the body
 * is the data exactly as before, so nothing already on the wire changes.
 */
const _envelope = (
  data: unknown,
  opts?: CallOptions,
): { body: unknown, extra: Record<string, unknown> } => {
  const call = _callHeader(opts)
  // The envelope is JSON, where a File is written as {}.
  if (opts?.base && _hasFiles(data)) throw Object.assign(
    new TypeError('junction client: a patch cannot carry both a base and a file; send the file in a patch of its own'),
    { status: 400 }
  )
  return opts?.base
    ? { body:  { data, base: opts.base },
        extra: { ...call, header: { ...call.header, 'X-Frontier-Write': 'enveloped' } } }
    : { body: data, extra: call }
}

/**
 * What a caller states about ONE call, as opposed to about the data or the
 * query — so it is a third parameter rather than a key on `QueryDirectives`,
 * which is the closed `$`-table and describes what to fetch.
 *
 * `idempotencyKey` is claimed by `callService` on the server, which answers the
 * FIRST call's result without running the pipeline — no hook, no write, no
 * announcement. That is what makes a write safe to send again when nobody can
 * say whether the first one arrived: a socket that has not noticed the network
 * is gone carries a call that lands minutes later, and a caller that re-sends
 * without a key writes the row twice.
 */
export interface CallOptions {
  idempotencyKey?: string

  /**
   * The row as this caller READ it, for `@@sync(field)`'s per-column merge
   * (`FJS-D334`). Only a patch by id reads one — a base is ONE row, so a bulk
   * patch refuses it by name.
   *
   * It cannot travel as a header, because a row with a text column goes past
   * what a header may hold: over HTTP the body becomes `{ data, base }` under
   * `X-Frontier-Write: enveloped`, over the socket it rides the `meta` slot a frame
   * already carries its extras in (`FJS-D338`).
   */
  base?: Record<string, unknown> | null

  /**
   * The call headers this call was MADE under, sent in place of the live set
   * (`client.callHeaders()`). A write held offline is sent again after its
   * author may have switched workspace, and the live set would grade and stamp
   * it in the one they are in now (`FJS-1300`). Replaces rather than merges:
   * a header set since would otherwise ride a call made before it existed.
   */
  callHeaders?: Record<string, string>

  /**
   * When this write was MADE, where that is not now — a write held offline and
   * sent after the network came back. The server dates `@default(now())` and
   * `@updatedAt` with it rather than with the moment the call landed, having
   * corrected it for this device's clock (`FJS-D469`).
   */
  madeAt?: Date | number | string
}

// ─── ServiceProxy ─────────────────────────────────────────────────────────
// Generic T = the model type. Defaults to Record<string,unknown> for JS users.
// Usage: client.service<Lead>('leads')

export class ServiceProxy<
  T extends Record<string, unknown> = Record<string, unknown>,
  N extends string = string
> extends EventEmitter {
  readonly name: string
  private _client: JunctionClient

  constructor(name: string, client: JunctionClient) {
    super()
    this.name = name
    this._client = client
  }

  /**
   * Collection path for this service.
   *
   * Every route below used to hardcode an `/api` prefix, which matches the
   * server only when the app sets `apiPrefix: '/api'`. Junction's default is ''
   * (see registerServiceRoutes in core/app.ts) — so against a default app every
   * one of these requests 404'd. The prefix is now the client's, supplied once
   * at construction and normalized the same way the server normalizes its own.
   */
  private get _base(): string {
    return `${this._client._apiPrefix}/${this.name}`
  }

  // The id is one segment. Sierra hands a page its route params decoded, so a
  // raw id of `../../auth/logout` sends the caller's request wherever a link
  // chose, and `?` or `#` injects a query. `.` and `..` stay dot segments
  // however they are encoded, so they are refused (FJS-3188).
  private _at(id: string | number): string {
    const segment = String(id)
    if (segment === '.' || segment === '..') {
      throw new TypeError(`junction client: id ${JSON.stringify(segment)} cannot be sent as a path segment`)
    }
    return `${this._base}/${encodeURIComponent(segment)}`
  }

  // `invoke(name, id, data)` takes the id second, so `invoke('file', { path })`
  // puts the payload in the id slot. Sent, it is `[object Object]` over HTTP
  // and a refused frame over the socket; either way the caller learns nothing
  // about its own argument order.
  private _checkId(method: string, id: unknown): void {
    if (id == null || typeof id === 'string' || typeof id === 'number') return
    throw Object.assign(
      new TypeError(`${this.name}.${method}: id must be a string or a number, got ${Array.isArray(id) ? 'an array' : typeof id}; the id comes before the data`),
      { status: 400 }
    )
  }

  // `typeof null` is 'object', so a missing id reads as a query with no filter:
  // get answers whichever row comes first and a write reaches every row.
  private _checkRow(method: string, idOrQuery: unknown): void {
    if (idOrQuery != null) return
    throw Object.assign(
      new TypeError(`${this.name}.${method}: id must be a string, a number or a query object, got ${idOrQuery}`),
      { status: 400 }
    )
  }

  // ── CRUD ────────────────────────────────────────────────────────────
  // Prefer WS when connected. Files always use HTTP.

  /**
   * find(query?, params?) → the LIST ENVELOPE, not a bare array.
   *
   *   const res = await client.service('posts').find()
   *   res.data      // the rows
   *   res.total     // with limit/offset, enough to build a paginated table
   *
   * Matches HTTP and app.service() exactly: a list keeps its envelope, a
   * single unwraps to the record.
   *
   * Throws `ResultShapeError` if the server answered anything that is not a list.
   */
  async find(
    query?: Record<string, unknown>,
    directives?: QueryDirectives,
    opts?: CallOptions
  ): Promise<ListResult<T>> {
    // Normalize whatever arrived into one shape, so callers see one shape:
    // an envelope passes through, and everything else goes to the SAME
    // wrapResult the service layer uses, asked as `find`. This used to be a
    // hand-copy of that rule — array, then { total, data }, then an invented
    // empty list for anything else — which is how "no rows" and "not a list at
    // all" became one answer (FJS-144) and how a list carrying a summary lost
    // it at both ends rather than one (FJS-140). One rule, one function, both
    // sides of the wire; wrapResult throws ResultShapeError for the rest.
    const asEnvelope = (res: unknown): ListResult<T> =>
      isListResult<T>(res) ? res : wrapResult(res, this.name, 'find') as ListResult<T>

    if (this._client._wsReady) {
      // Filters AND directives, flattened into one bag on ctx.query — the same
      // shape the HTTP query string produces, because the bridge splits both
      // the same way. Previously only the raw filter object was sent (as the
      // DATA field, not the query), so pagination, ordering and select were
      // silently dropped over WebSocket.
      return asEnvelope(await this._client._wsCall(
        this.name, 'find', null, null, buildWsQuery(query, directives), opts
      ))
    }

    const qs = buildQueryString(query, directives)
    return asEnvelope(await this._client._request('GET', `${this._base}${qs}`, undefined, _callHeader(opts)))
  }

  /** find() but just the rows — for callers that don't need total/limit/offset. */
  async findData(query?: Record<string, unknown>, directives?: QueryDirectives): Promise<T[]> {
    return (await this.find(query, directives)).data
  }

  // get(id, params?) → T   /   get(query, params?) → T (findFirst via $first)
  async get(
    idOrQuery: string | number | Record<string, unknown>,
    params?: QueryDirectives,
    /**
     * Already-`$`-spelled wire parameters, forwarded verbatim.
     *
     * One caller: the WebSocket→HTTP fallback, whose frame carries directives
     * in wire spelling because that is how they arrived. Parsing them back into
     * a QueryDirectives so this method could re-emit them would be a second
     * translation of the `$` convention on the client, where the whole point of
     * `@frontierjs/toolbelt/directives` is that there is one per boundary.
     */
    _wire?: Record<string, unknown>,
    // A replayed read states the workspace its write was made in (`FJS-1372`).
    opts?: CallOptions
  ): Promise<T> {
    this._checkRow('get', idOrQuery)
    if (typeof idOrQuery === 'object') {
      // findFirst — pass $first=true
      const qs = buildQueryString(idOrQuery, params, { $first: true })
      return this._client._request('GET', `${this._base}${qs}`, undefined, _callHeader(opts)) as Promise<T>
    }
    // params travels on a by-id get too. It used to be accepted and dropped on
    // both transports, so `get(id, { populate: 'customer' })` — the shape a
    // detail page wants most — silently answered the bare row.
    if (this._client._wsReady) {
      return this._client._wsCall(
        this.name, 'get', idOrQuery, null, params ? buildWsQuery(null, params) : undefined, opts
      ) as Promise<T>
    }
    const qs = (params || _wire) ? buildQueryString(_wire, params) : ''
    return this._client._request('GET', `${this._at(idOrQuery)}${qs}`, undefined, _callHeader(opts)) as Promise<T>
  }

  // create(data, params?) → T
  async create(
    data: Partial<T> & Record<string, unknown>,
    params?: QueryDirectives,
    opts?: CallOptions,
    /** Wire-spelled parameters from the WebSocket→HTTP fallback, as on `get`. */
    _wire?: Record<string, unknown>
  ): Promise<T> {
    if (this._client._wsReady && !_hasFiles(data)) {
      return this._client._wsCall(
        this.name, 'create', null, data, params ? buildWsQuery(null, params) : null, opts
      ) as Promise<T>
    }
    return this._client._request(
      'POST', `${this._base}${buildQueryString(_wire, params)}`, data, _callHeader(opts)
    ) as Promise<T>
  }

  // patch(id, data, params?)    → T
  // patch(query, data, params?)  → ListResult<T>, `errors` per rejected row
  //
  // A filtered patch is a BULK write and answers the bulk envelope — the rows
  // it wrote in `data`, and one `{ data, error }` per row it could not, because
  // it writes them individually so that `@@transitions` and `@version` apply.
  // These overloads used to promise `T[]` against a server that answered
  // `{ count }`, so the declared type described a shape nothing ever sent.
  async patch(
    id: string | number,
    data: Partial<T> & Record<string, unknown>,
    params?: QueryDirectives,
    opts?: CallOptions,
    _wire?: Record<string, unknown>
  ): Promise<T>
  async patch(
    query: Record<string, unknown>,
    data: Partial<T> & Record<string, unknown>,
    params?: QueryDirectives,
    opts?: CallOptions
  ): Promise<ListResult<T>>
  async patch(
    idOrQuery: string | number | Record<string, unknown>,
    data: Partial<T> & Record<string, unknown>,
    params?: QueryDirectives,
    opts?: CallOptions,
    _wire?: Record<string, unknown>
  ): Promise<T | ListResult<T>> {
    this._checkRow('patch', idOrQuery)
    if (typeof idOrQuery === 'object') {
      // A base is one row. Sent without it, the write would overwrite what the
      // caller asked to have merged.
      if (opts?.base) throw Object.assign(
        new TypeError(`${this.name}.patch: a base names one row, so a filtered patch cannot carry one`),
        { status: 400 }
      )
      const qs = buildQueryString(idOrQuery, params)
      return this._client._request(
        'PATCH', `${this._base}${qs}`, data, _callHeader(opts)
      ) as Promise<ListResult<T>>
    }
    // params travels on a by-id write as it does on a by-id get: dropped, a
    // template read with `$withTemplates` answered 404 to its own save.
    if (this._client._wsReady && !_hasFiles(data)) {
      return this._client._wsCall(
        this.name, 'patch', idOrQuery, data, params ? buildWsQuery(null, params) : null, opts
      ) as Promise<T>
    }
    const { body, extra } = _envelope(data, opts)
    return this._client._request(
      'PATCH',
      `${this._at(idOrQuery)}${buildQueryString(_wire, params)}`,
      body,
      extra
    ) as Promise<T>
  }

  // remove(id, params?)    → T
  // remove(query, params?)  → ListResult<T>, the removed ROWS
  //
  // Rows, not ids: a filtered remove deletes one row at a time and each one
  // answers itself, so a subscriber has the record it lost rather than a key to
  // go and look one up that is no longer there.
  async remove(
    id: string | number, params?: QueryDirectives, opts?: CallOptions, _wire?: Record<string, unknown>
  ): Promise<T>
  async remove(
    query: Record<string, unknown>, params?: QueryDirectives, opts?: CallOptions
  ): Promise<ListResult<T>>
  async remove(
    idOrQuery: string | number | Record<string, unknown>,
    params?: QueryDirectives,
    opts?: CallOptions,
    _wire?: Record<string, unknown>
  ): Promise<T | ListResult<T>> {
    this._checkRow('remove', idOrQuery)
    if (typeof idOrQuery === 'object') {
      const qs = buildQueryString(idOrQuery, params)
      return this._client._request(
        'DELETE', `${this._base}${qs}`, undefined, _callHeader(opts)
      ) as Promise<ListResult<T>>
    }
    if (this._client._wsReady) {
      return this._client._wsCall(
        this.name, 'remove', idOrQuery, null, params ? buildWsQuery(null, params) : null, opts
      ) as Promise<T>
    }
    return this._client._request(
      'DELETE', `${this._at(idOrQuery)}${buildQueryString(_wire, params)}`, undefined, _callHeader(opts)
    ) as Promise<T>
  }

  // restore(id, params?) → T
  // restore(query, params?) → T[]
  async restore(
    id: string | number, params?: QueryDirectives, opts?: CallOptions, _wire?: Record<string, unknown>
  ): Promise<T>
  async restore(
    query: Record<string, unknown>, params?: QueryDirectives, opts?: CallOptions
  ): Promise<T[]>
  async restore(
    idOrQuery: string | number | Record<string, unknown>,
    params?: QueryDirectives,
    opts?: CallOptions,
    _wire?: Record<string, unknown>
  ): Promise<T | T[]> {
    this._checkRow('restore', idOrQuery)
    if (typeof idOrQuery === 'object') {
      const qs = buildQueryString(idOrQuery, params)
      return this._client._request('PUT', `${this._base}${qs}`, undefined,
        _methodCall('restore', opts)) as Promise<T[]>
    }
    // Prefer the socket, like find/get/create/patch/remove. This was the one
    // CRUD method that always used HTTP, contradicting the documented rule —
    // "CRUD methods prefer WebSocket when connected, fall back to HTTP
    // automatically" (README). The bulk form above stays HTTP: a query-shaped
    // restore travels in the URL.
    if (this._client._wsReady) {
      return this._client._wsCall(
        this.name, 'restore', idOrQuery, null, params ? buildWsQuery(null, params) : null, opts
      ) as Promise<T>
    }
    return this._client._request('PUT', `${this._at(idOrQuery)}${buildQueryString(_wire, params)}`, undefined,
      _methodCall('restore', opts)) as Promise<T>
  }

  // upsert — client-side convenience: data.id != null → patch, else → create
  async upsert(data: Partial<T> & Record<string, unknown>, params?: QueryDirectives): Promise<T> {
    if (data.id != null) {
      return this.patch(data.id as string | number, data, params) as Promise<T>
    }
    return this.create(data as T & Record<string, unknown>, params)
  }

  // ── Custom methods ──────────────────────────────────────────────────
  // Same transport rule as CRUD: the socket when one is connected, HTTP when it
  // is not. Over WS that is a service_call frame naming the method (no URL
  // involved); over HTTP it is POST /{id} with an X-Service-Method header,
  // which keeps the URL space flat.
  //
  // Named for what it does rather than for a category: a service has methods,
  // and this calls one the client has no typed shortcut for.
  //
  // The answer is what the method returned -- an array as the array, an object
  // as the object (`FJS-D937`). Only the bulk partial-write protocol
  // `{ data, errors }` arrives as the list envelope.

  invoke<M extends KnownMethod<N>>(
    name: M,
    id?: string | number | null,
    data?: Record<string, unknown> | null,
    query?: Record<string, unknown>,
    opts?: CallOptions
  ): FramedCall<MethodAnswer<N, M>>
  invoke(
    name: string,
    id?: string | number | null,
    data?: Record<string, unknown> | null,
    query?: Record<string, unknown>,
    opts?: CallOptions
  ): FramedCall<unknown>
  invoke(
    name: string,
    id?: string | number | null,
    data?: Record<string, unknown> | null,
    query?: Record<string, unknown>,
    opts?: CallOptions
  ): FramedCall<unknown> {
    return _framed((onFrame) => this._invoke(name, id, data, query, opts, onFrame))
  }

  async _invoke(
    name: string,
    id: string | number | null | undefined,
    data: Record<string, unknown> | null | undefined,
    query: Record<string, unknown> | undefined,
    opts: CallOptions | undefined,
    onFrame: (frame: unknown) => void
  ): Promise<unknown> {
    // Same rule as CRUD: the socket when it is there, HTTP when it is not.
    // This used to be unconditionally HTTP, which made a custom method the only
    // service call that ignored a live connection — and the WS path dispatches
    // any method name generically, so there was never a reason for it.
    //
    // Files are the documented exception: multipart cannot travel over the
    // socket, so a payload carrying one goes over HTTP exactly as create and
    // patch do.
    this._checkId(name, id)
    if (this._client._wsReady && !_hasFiles(data ?? {})) {
      return this._client._wsCall(this.name, name, id ?? null, data ?? null, query, opts, onFrame)
    }
    // A COLLECTION-level call — `id` omitted or null — posts to the service
    // root. The server has always supported it: the bridge dispatches on the
    // X-Service-Method header before it looks at `params.id`, so a method that
    // is about the whole collection needs no id and never did. This client
    // interpolated `id` unconditionally, so the only way to reach one was to
    // invent a throwaway id and post to `/{service}/null` — found writing
    // basecamp's fleet-wide event feed, where there IS no subject row.
    const path = id == null ? this._base : this._at(id)
    // A plain filter map, NOT QueryDirectives — so it is serialized plainly rather
    // than through buildQueryString, which exists to turn {limit, orderBy, …}
    // into the `$`-prefixed directive syntax. A custom method declares its own query
    // vocabulary; the bridge still splits `$` keys off as directives if the
    // caller uses them.
    return this._client._request(
      'POST',
      `${path}${_plainQuery(query)}`,
      data ?? {},
      { ..._methodCall(name, opts), onFrame }
    )
  }

  // ── Explicit WS call ─────────────────────────────────────────────────

  call<M extends KnownMethod<N>>(
    method: M,
    id?: string | number | null,
    data?: Record<string, unknown> | null,
    opts?: CallOptions
  ): Promise<MethodAnswer<N, M>>
  call(
    method: string,
    id?: string | number | null,
    data?: Record<string, unknown> | null,
    opts?: CallOptions
  ): Promise<unknown>
  async call(
    method: string,
    id?: string | number | null,
    data?: Record<string, unknown> | null,
    opts?: CallOptions
  ): Promise<unknown> {
    this._checkId(method, id)
    return this._client._wsCall(this.name, method, id ?? null, data ?? null, null, opts)
  }

  /**
   * Hear the socket come back after a drop. Observer.
   *
   * A component handed this proxy alone has no other way to learn it missed
   * events. It is a method and not an event on this emitter: `on()` here
   * carries the service's own frame types, which an app names, so a service
   * event called `reconnected` would answer the same listener.
   */
  onReconnected(fn: (gap: { downMs: number }) => void): () => void {
    return this._client.on('reconnected', fn)
  }

  // ── Internal: receive push events from WS ────────────────────────────

  _receive(method: string, data: unknown): void {
    this.emit(method, data)
  }
}

// ─── AuthClient — client.auth ───────────────────────────────────────────────
//
// The browser half of `@frontierjs/auth`, and the reason it lives here rather
// than there: this is the client that holds the token, opens the socket and
// knows both prefixes, and an app that wrote its own sign-in against `fetch`
// had to reproduce all three. Both dogfood apps did, differently, and neither
// ever called POST /auth/logout — so a sign-out dropped the token locally and
// left the session row alive until it expired.
//
// The split it speaks is the server's own (DECISIONS.md § API design):
// establishing a session is a ROUTE under /auth, everything the caller does to
// their own credentials afterwards is a SERVICE. Both halves are here because
// to the person signing in that is one subject.

export class AuthClient {
  constructor(
    private _c:      JunctionClient,
    private _prefix: string,
    private _names:  Required<AuthServiceNames>
  ) {}

  /**
   * The ticket from a sign-in that owes a second factor, in token mode.
   *
   * Held here rather than handed back for the caller to thread through a form's
   * state, because in COOKIE mode there is nothing to thread — the ticket is an
   * httpOnly cookie no script can read — and a screen that had to write both
   * arrangements would be writing the cookie one blind. The client already holds
   * a credential for the life of a session; this holds one for five minutes.
   *
   * Not persisted. A reload in token mode loses it and the person starts from the
   * password, which is the honest outcome: a ticket in storage is a password
   * substitute sitting where a token would be.
   */
  private _pendingChallenge: string | null = null
  private _userId: unknown = null

  // ── Establishing a session — the routes ────────────────────────────

  /**
   * Sign in.
   *
   * Answers a session, or a challenge when the account has a second factor —
   * discriminate on `'challenge' in result`. A challenge stores no token, opens
   * no socket and emits no `authenticated`: nothing has been authenticated yet,
   * and a client that emitted it would have every listener treat a password as
   * the whole answer.
   */
  async signIn(email: string, password: string): Promise<SignInResult> {
    // Dropped before the request, not after: a second attempt must not leave the
    // previous account's ticket redeemable by this one's code.
    this._pendingChallenge = null

    return this._signedIn(await this._c._request(
      'POST', `${this._prefix}/login`, { email, password }, { skipAuth: true }
    ))
  }

  /**
   * Mail a sign-in link and code. Answers the same whether or not the address
   * has an account — the click makes one where it does not.
   */
  async requestMagicLink(email: string): Promise<void> {
    await this._c._request('POST', `${this._prefix}/magic-link/request`, { email }, { skipAuth: true })
  }

  /**
   * Sign in with what the mail carried: the link's `token`, or the address and
   * its six-digit `code` on another device. Answers what `signIn` does — a
   * challenge when the account has a second factor, finished by `completeSignIn`.
   */
  async signInWithMagicLink(proof: { token: string } | { email: string; code: string }): Promise<SignInResult> {
    this._pendingChallenge = null
    return this._signedIn(await this._c._request(
      'POST', `${this._prefix}/magic-link/verify`, proof, { skipAuth: true }
    ))
  }

  // A session, or a ticket that owes a code — what both first factors answer.
  private _signedIn(answer: unknown): SignInResult {
    const raw = answer as Record<string, unknown>

    if (raw && 'challenge' in raw) {
      this._pendingChallenge = String(raw.challenge)
      return raw as unknown as AuthChallenge
    }
    // Cookie mode answers the challenge in the cookie and the body carries only
    // the expiry, so the KEY the transport strips is the one that decides this.
    if (raw && 'expiresAt' in raw && !('token' in raw) && !('user' in raw)) {
      return raw as unknown as AuthChallenge
    }

    return this._adopt(raw)
  }

  /**
   * Finish a sign-in that owed a second factor.
   *
   * `code` is a TOTP code or a recovery code — the person typing it is answering
   * one question and cannot be asked which kind of string they hold.
   *
   * The ticket comes from the `signIn` that returned it, or from the httpOnly
   * cookie in cookie mode. Pass `challenge` only when neither is true — a flow
   * that navigated away and kept it.
   */
  async completeSignIn(code: string, challenge?: string): Promise<AuthResult> {
    const ticket = challenge ?? this._pendingChallenge
    const body   = ticket ? { challenge: ticket, code } : { code }

    const result = this._adopt(
      await this._c._request('POST', `${this._prefix}/login/challenge`, body, { skipAuth: true })
    )
    // Single-use on the server, so holding it after this could only ever produce
    // a refusal the caller cannot read the reason for.
    this._pendingChallenge = null
    return result
  }

  /** Is a sign-in waiting on a code. What a screen renders the box from. */
  get awaitingSecondFactor(): boolean {
    return this._pendingChallenge !== null
  }

  // ── Support mode ───────────────────────────────────────────────────
  //
  // The operator's own token does not change and is not replaced: an episode is
  // three columns on their session row, so there is no second credential to
  // store and none to lose. What changes is who that token RESOLVES to, which
  // is why both calls end with the socket closed by the server and reopened
  // here — a connection resolved its principal at upgrade and would otherwise
  // go on answering as whoever it was before.
  //
  // Reopened HERE, before the call resolves, and not left to the server's
  // close: that close is sent after the answer, on another connection, and a
  // browser can read the answer first. A call made in between — the "who am I
  // now?" every screen asks next — went into the old socket and was answered
  // as the old principal or rejected "WebSocket closed", which a session
  // refresh reads as silence and keeps the identity it remembered
  // (`FJS-2651`).
  //
  // Neither returns the new principal. Who the caller is now is
  // `account.get('me')`, which is the same question it always was, asked of the
  // same place — a second answer here would be one more thing to keep in step.

  /**
   * Act as another user, bounded at THEIR standing and recorded against yours.
   *
   * Refused unless the app supplied `canStartSupport`, and refused with no
   * reason. `ttl` is a request: the server's `supportTtl` is the ceiling and a
   * longer one is capped rather than honored.
   */
  async startSupport(subjectId: string, reason: string, ttl?: string): Promise<{ subjectId: string; endsAt: string }> {
    const res = await this._c._request(
      'POST', `${this._prefix}/support/start`, { subjectId, reason, ...(ttl ? { ttl } : {}) }
    ) as { subjectId: string; endsAt: string }
    // Before the socket cycles, or it announces the operator's name as the subject.
    this._c._presenceForget()
    this._c._principalChanged()
    this._c.emit('support:started', res)
    return res
  }

  /** Stop acting as anybody. A no-op where no episode is running, because that
   *  is what a reconnecting tab sends. */
  async endSupport(): Promise<{ ended: boolean }> {
    const res = await this._c._request('POST', `${this._prefix}/support/end`, {}) as { ended: boolean }
    if (res?.ended) {
      this._c._presenceForget()
      this._c._principalChanged()
    }
    this._c.emit('support:ended', res)
    return res
  }

  // ── OAuth — a navigation, not a request ───────────────────────────
  //
  // Every other method here is a `fetch()`. These are not, and cannot be: the
  // provider answers by redirecting the BROWSER, so the flow has to own the
  // page. An XHR to the start route would follow the redirect to Google and
  // hand back Google's HTML, which is not a sign-in and not an error either.
  //
  // The session arrives as a cookie the callback sets. Nothing is returned here
  // and nothing needs to be — after the round trip the app boots again and the
  // ordinary session restore answers who the caller is.

  /**
   * Where a sign-in with this provider begins. Build it, then navigate to it.
   *
   * `returnTo` is checked against the app's allow-list ON THE SERVER when the
   * flow starts, and dropped if it does not pass — so a value here is a request
   * rather than an instruction.
   */
  /**
   * Which providers this app is configured for, in the order it declared them.
   *
   * What a sign-in screen has to ask before it can draw anything. Without it
   * the buttons are a second copy of the server's `oauthProviders` list, in a
   * different codebase, with nothing to fail when the two disagree — a dropped
   * provider leaves a button that redirects into `oauth_error=unavailable`, and
   * an added one appears nowhere.
   *
   * `[]` for an app with no OAuth, which is an answer rather than a failure.
   * Unauthenticated: the page that asks has no session yet.
   */
  async providers(): Promise<string[]> {
    const res = await this._c._request(
      'GET', `${this._prefix}/oauth`, undefined, { skipAuth: true }
    ) as { providers?: string[] } | null
    return res?.providers ?? []
  }

  oauthUrl(provider: string, opts: { returnTo?: string } = {}): string {
    const base  = `${this._c.origin}${this._prefix}/oauth/${encodeURIComponent(provider)}`
    const query = opts.returnTo ? `?returnTo=${encodeURIComponent(opts.returnTo)}` : ''
    return `${base}${query}`
  }

  /**
   * Start one. Leaves the page — nothing after this call runs.
   *
   * Throws outside a browser rather than doing nothing, because the failure it
   * replaces is a button that silently does not work.
   */
  signInWithProvider(provider: string, opts: { returnTo?: string } = {}): void {
    if (typeof location === 'undefined') {
      throw new Error('signInWithProvider needs a browser — it navigates the page. Use oauthUrl() to build the link.')
    }
    location.assign(this.oauthUrl(provider, opts))
  }

  /**
   * Register. Where the app mails no verification the plugin's /register makes
   * the account and signs in, in one call. Where it does, the answer is
   * `{ ok: true }` for every address and the account is made at the mailed
   * link (`FJS-D1310`), so there is nothing to adopt: discriminate on `'user' in result`.
   */
  async signUp(data: { email: string; password: string; name?: string }): Promise<AuthResult | RegistrationPending> {
    const raw = await this._c._request('POST', `${this._prefix}/register`, data, { skipAuth: true })
    return (raw as { user?: unknown } | null)?.user ? this._adopt(raw) : { ok: true }
  }

  /**
   * Sign out — at the server first, then here.
   *
   * The server call is what actually ends the session: dropping the token
   * locally leaves the row valid until it expires, so a token that leaked is
   * still a session. A failure to reach the server does NOT keep the caller
   * signed in — the local half runs regardless, and the error is reported on
   * the returned object rather than thrown, because the thing the person
   * asked for (be signed out here) did happen.
   */
  async signOut(): Promise<{ revoked: boolean; error?: Error }> {
    let error: Error | undefined
    // `hasCredential`, not `token`: in cookie mode the credential is an httpOnly
    // cookie no script can read, so a token gate skips the one call that ends
    // the session and still answers `{ revoked: true }` — the person is told the
    // session was revoked while it stays valid in the jar (FJS-787).
    if (this._c.hasCredential) {
      try {
        await this._c._request('POST', `${this._prefix}/logout`, {})
      } catch (err) {
        error = err as Error
      }
    }
    const bearer = this._c.token
    this._userId = null
    this._c.setToken(null)
    // A cookie client holds no token to change, so nothing above said the
    // caller is gone and their rows would stay for the next person.
    if (!bearer) this._c._identityChanged()
    this._pendingChallenge = null
    this._c.emit('logout')
    return error ? { revoked: false, error } : { revoked: true }
  }

  // ── Recovery — routes, because none of them can hold a session ──────

  async requestPasswordReset(email: string): Promise<void> {
    await this._c._request('POST', `${this._prefix}/password-reset/request`, { email }, { skipAuth: true })
  }

  async confirmPasswordReset(token: string, password: string): Promise<void> {
    await this._c._request('POST', `${this._prefix}/password-reset/confirm`, { token, password }, { skipAuth: true })
  }

  /** Send the verification mail again. Needs a session — it is the caller's own address. */
  async requestEmailVerification(): Promise<void> {
    await this._c._request('POST', `${this._prefix}/email/verify/request`, {})
  }

  /**
   * Spend a mailed address link. No session is needed: the link is the proof.
   *
   * A registration's link makes the account and signs in (`FJS-D1310`), so it
   * answers what `signIn` does and the session is adopted here -- a challenge
   * when the account owes a second factor, finished by `completeSignIn`.
   * Confirming or changing an existing account's address signs nobody in and
   * answers `{ ok: true }`. Discriminate on `'user' in result`.
   *
   * The session this client holds rides along as a header rather than as its
   * credential: a confirmed change of address ends every OTHER session and
   * keeps the one that posted the click (`FJS-D1208`), and a 401 here is about
   * the link, which must not sign the person out.
   */
  async verifyEmail(token: string): Promise<SignInResult | EmailVerified> {
    this._pendingChallenge = null
    const held = this._c.token
    const raw = await this._c._request(
      'POST', `${this._prefix}/email/verify`, { token },
      { skipAuth: true, ...(held ? { header: { Authorization: `Bearer ${held}` } } : {}) }
    ) as Record<string, unknown> | null
    if (raw?.ok === true) return { ok: true }
    return this._signedIn(raw)
  }

  // ── The caller's own account — services ────────────────────────────

  /** Who this token is. Answers the SessionContext the server built, not a User row. */
  async me(): Promise<Record<string, unknown>> {
    return this._c.service(this._names.account).get('me') as Promise<Record<string, unknown>>
  }

  /**
   * SUDO MODE. Prove the password again — and the code, where a second factor
   * is on — so the credential changes below go through until `until`. Each of
   * them answers 403 with `data.reason === 'reauthentication_required'` past
   * it; a screen asks for the password then, calls this, and retries.
   */
  async reauthenticate(password: string, code?: string): Promise<{ until: string }> {
    return this._c.service(this._names.account).invoke('reauthenticate', 'me', { password, ...(code ? { code } : {}) }) as Promise<{ until: string }>
  }

  async changePassword(newPassword: string): Promise<void> {
    await this._c.service(this._names.account).invoke('changePassword', 'me', { newPassword })
  }

  /** Mail a link to `newEmail`; the address changes when that link is opened. */
  async requestEmailChange(newEmail: string): Promise<void> {
    await this._c.service(this._names.account).invoke('requestEmailChange', 'me', { newEmail })
  }

  // ── The second factor — also the account's ────────────────────────
  //
  // The method names are the provider's, so the header a screen sends is the
  // key `need()` reads on the server. Three of the four writes need a session
  // that reauthenticated within the window: they change what the account
  // requires to sign in, and a session left open on a shared machine is not
  // the account holder.

  /** Whether signing in owes a code, and how many ways back remain. */
  async totpStatus(): Promise<TotpStatus> {
    return this._c.service(this._names.account).invoke('totpStatus', 'me', {}) as Promise<TotpStatus>
  }

  /**
   * Begin enrolling. Answers the secret and the `otpauth://` URI an
   * authenticator scans; drawing that as a QR code is the screen's. Nothing is
   * required of a sign-in until `confirmTotp` proves the device holds it.
   */
  async setupTotp(): Promise<{ secret: string; qr: string }> {
    return this._c.service(this._names.account).invoke('setupTotp', 'me', {}) as Promise<{ secret: string; qr: string }>
  }

  /**
   * Prove the device, switch the factor on. The recovery codes are shown ONCE, here.
   *
   * On a session held to enrollment this releases the hold, so the token
   * resolves to a different principal and the server closes the socket on the
   * next frame, rejecting whatever call rode it (`FJS-2651`'s shape). Cycled
   * here, before the answer is handed back, as `startSupport` cycles it.
   */
  async confirmTotp(code: string): Promise<{ recoveryCodes: string[] }> {
    const res = await this._c.service(this._names.account).invoke('confirmTotp', 'me', { code }) as { recoveryCodes: string[] }
    this._c._principalChanged()
    return res
  }

  async disableTotp(): Promise<void> {
    await this._c.service(this._names.account).invoke('disableTotp', 'me', {})
  }

  /** Replaces every unused recovery code. The old ones stop working at once. */
  async regenerateRecoveryCodes(): Promise<{ recoveryCodes: string[] }> {
    return this._c.service(this._names.account).invoke('regenerateRecoveryCodes', 'me', {}) as Promise<{ recoveryCodes: string[] }>
  }

  /** Every live session of this caller's, the one making the request marked `current`. */
  async sessions(): Promise<AuthSessionInfo[]> {
    const list = await this._c.service(this._names.sessions).find()
    return (list.data ?? []) as unknown as AuthSessionInfo[]
  }

  async revokeSession(id: string): Promise<void> {
    await this._c.service(this._names.sessions).remove(id)
  }

  /** Sign out everywhere else, keeping this one. */
  async revokeOtherSessions(): Promise<{ revoked: number }> {
    return this._c.service(this._names.sessions).invoke('revokeOthers') as Promise<{ revoked: number }>
  }

  async apiKeys(): Promise<ApiKeyInfo[]> {
    const list = await this._c.service(this._names.apiKeys).find()
    return (list.data ?? []) as unknown as ApiKeyInfo[]
  }

  /** The raw key comes back ONCE, here. Nothing can read it afterwards. */
  async createApiKey(opts: { name?: string; scopes?: string[]; expiresAt?: string | Date } = {}): Promise<{ id: string; key: string }> {
    return this._c.service(this._names.apiKeys).create(opts as Record<string, unknown>) as Promise<{ id: string; key: string }>
  }

  async revokeApiKey(id: string): Promise<void> {
    await this._c.service(this._names.apiKeys).remove(id)
  }

  // ── Which providers are attached ──────────────────────────────────

  /** The OAuth identities on this account. Never the provider's subject. */
  async connections(): Promise<OAuthConnection[]> {
    const list = await this._c.service(this._names.connections).find()
    return (list.data ?? []) as unknown as OAuthConnection[]
  }

  /**
   * Detach one.
   *
   * Answers 409 when it is the last way in — there is no way back from
   * unlinking to zero, because a password reset updates a password credential
   * and does not create one.
   */
  async removeConnection(id: string): Promise<void> {
    await this._c.service(this._names.connections).remove(id)
  }

  // ── Internal ───────────────────────────────────────────────────────

  private _adopt(raw: unknown): AuthResult {
    const r = raw as AuthResult
    const userId = r?.user?.id ?? null
    const another = userId === null || userId !== this._userId
    this._userId = userId
    // Both before the token moves: that re-reads every open view, which must
    // not ask for this person's rows in the last one's workspace.
    if (another) {
      this._c._dropAdoptedWorkspace()
      this._c._presenceForget()
    }
    if (r?.workspaceId) this._c._adoptWorkspace(r.workspaceId)
    // cookieAuth mode answers no token — the browser holds an httpOnly cookie
    // it cannot read, and setToken(null) would close a socket that is
    // authenticated by that cookie at upgrade. So the change of caller is said
    // here, and only for another person: clearing on the same one blanks their
    // own screens.
    if (r?.token) this._c._setToken(r.token)
    else if (another) this._c._identityChanged()
    this._c.emit('authenticated', r)
    return r
  }
}

/** What `signUp` answers where a mailed link makes the account: the same for a held address and a free one. */
export interface RegistrationPending {
  ok: true
}

/** What `verifyEmail` answers for a link that confirmed an address and signed nobody in. */
export interface EmailVerified {
  ok: true
}

export interface AuthResult {
  token?:       string
  user:         Record<string, unknown>
  workspaceId?: string | null
}

/**
 * A password accepted, a code still owed.
 *
 * `challenge` is absent in cookie mode, where the ticket is an httpOnly cookie —
 * so a caller must not read it to decide anything except *is there a ticket I can
 * pass back*. `awaitingSecondFactor` is the question a screen actually has.
 */
export interface AuthChallenge {
  challenge?: string
  /** ISO-8601. After this the caller starts again from the password. */
  expiresAt:  string
}

/** What `signIn` answers. Discriminate on `'challenge' in result` — or, in cookie
 *  mode where the ticket never reaches the page, on the absence of `user`. */
export type SignInResult = AuthResult | AuthChallenge

export interface TotpStatus {
  enabled:                boolean
  recoveryCodesRemaining: number
}

// Re-declared rather than imported from ../auth/types.ts: this file is the
// BROWSER bundle and that module is the server's IAuth contract, which pulls
// in ServiceContext and the transport types behind it. The two shapes are
// pinned against each other in test/client-auth.test.ts.
export interface OAuthConnection {
  id:        string
  /** The name the app configured the provider under — `google`, `okta`. */
  provider:  string
  createdAt: string
}

export interface AuthSessionInfo {
  id:         string
  createdAt?: string | null
  expiresAt?: string | null
  current:    boolean
  client?:    { id: string, host: string } | null
  userAgent?: string | null
}

export interface ApiKeyInfo {
  id:         string
  name:       string | null
  scopes:     string[]
  createdAt?: string | null
  expiresAt?: string | null
}

// ─── PresenceClient — client.presence ───────────────────────────────────────
//
// The client half of the channel presence protocol. Two verbs and no state of
// its own: the meta lives on the client, because the thing that invalidates it
// is a reconnect.
//
// It is deliberately NOT called subscribe/unsubscribe even though those are the
// frame types on the wire. `subscribe` does not subscribe — the server owns
// channel membership and says so at transport/channels.ts, and `unsubscribe` is
// a no-op there. Exposing the wire words as the public verbs would name the
// one thing this cannot do.

class PresenceClient {
  constructor(private _client: JunctionClient) {}

  /**
   * Set this connection's meta for a channel, and ask for its roster.
   *
   * Queued while the socket is down and re-sent on every connect, because a
   * component that wants presence is mounted long before — and long after —
   * any one socket. The answer comes back as a `presence:sync` event.
   *
   * The roster is entitled by CHANNEL MEMBERSHIP, which the app decides in its
   * own `channels()` setup: a connection this app never joined to the channel
   * is answered with nothing, and an anonymous connection is not tracked at
   * all. Nothing here can widen that. On a room (`channels({ rooms })`) this
   * asks for the join, graded at the Data boundary as the server's own is
   * (`FJS-D974`).
   */
  set(channelId: string, meta: Record<string, unknown> = {}): void {
    this._client._presenceSet(channelId, meta)
  }

  /** Clear this connection's meta for a channel. Membership is not this client's to drop. */
  clear(channelId: string): void {
    this._client._presenceClear(channelId)
  }
}

// ─── JunctionClient ─────────────────────────────────────────────────────────

export class JunctionClient extends EventEmitter {
  // Public state
  token: string | null = null
  workspaceId: string | null = null

  /**
   * Might this client be carrying a session — by any mechanism?
   *
   * `token` answers that only in Bearer mode. In cookie mode the credential is
   * an httpOnly cookie no script can read, so `token` is null for a signed-in
   * caller and null for a stranger alike, and code that branches on it treats
   * every cookie-mode visitor as anonymous. Sierra's boot restore did exactly
   * that, so a cookie-mode app rendered signed out on every cold load with a
   * valid session in the jar (FJS-474).
   *
   * False here means *there is definitely no credential*, which is the only
   * safe reason to skip asking the server. True means *ask* — it is not a claim
   * that the session is valid, and only the server can answer that.
   */
  get hasCredential(): boolean {
    return this._cookieAuth || !!this.token
  }

  /**
   * The API origin this client talks to, normalized to http(s).
   *
   * Public because a browser sometimes has to NAVIGATE to the API rather than
   * fetch it — an OAuth sign-in is a full-page redirect, so the URL has to be
   * built rather than requested.
   */
  get origin(): string {
    return this._url
  }
  /** Lowercased, because HTTP header names are case-insensitive and the WS
   *  side merges into a map that is keyed lowercase. */
  private _callHeaders: Record<string, string> = {}

  // ── which build this client is, and which one the server is on ────────────
  //
  // The server STATES its build — a response header, and a field on the socket's
  // `connected` frame — and the comparison happens here, because the side
  // holding the stale code is the side that can do something about it. A server
  // that diffed per request would answer a question that changes at most once
  // per deploy, twice, once per transport.
  //
  // `stale` fires ONCE. A person is told a new version is available; being told
  // again on every subsequent call is the same fact turned into noise, and the
  // reload that resolves it is theirs to make whenever they choose.
  private _build:       string | null = null
  private _serverBuild: string | null = null
  private _staleFired = false

  // Whether a socket has ever reached `connected`, and when the current outage
  // began. Together they separate a first connection — which has missed
  // nothing, because there was nothing to miss — from a RE-connection, which
  // by construction has (`FJS-701`).
  private _everConnected = false
  private _downSince: number | null = null

  /**
   * The socket is up and the server has finished registering it.
   *
   * **A reconnect is a GAP, and it used to be a silent one.** The server
   * queues nothing for an absent socket, so every write between the drop and
   * this frame reached this client and nobody else's copy of it — and
   * `resource.stale`, which exists to count exactly this, read 0 with nothing
   * on screen saying anything was missing (`FJS-701`).
   *
   * **There is no sequence number in the frames and this deliberately does not
   * add one.** A seq would let a client that missed nothing skip the reload,
   * and the case where that matters most is a DEPLOY — where the server
   * restarted and every counter reset, so everybody reloads anyway. What it
   * would cost is a stamp on six encode paths including the per-cohort graded
   * one, where getting it wrong is a gap reported as no gap. A reconnect is
   * rare; a reload is one query.
   *
   * Extracted from the socket's own `onmessage` so it can be driven without a
   * server: the branch it came from is unreachable in a test, which is why the
   * silent half of this went unnoticed.
   */
  _noteConnected(msg: Record<string, unknown> = {}): void {
    this._wsReady = true
    this._noteServerBuild(msg[BUILD_FIELD])
    // A reconnect is a NEW connection to the server, with no presence meta and
    // no membership carried over, so all the meta this client has set has to
    // be sent again. Before `connect` fires, so a listener that reads a
    // roster is not reading the previous socket's.
    this._presenceSend()
    this._visibilitySend()
    this.emit('connect')

    if (this._everConnected) {
      this.emit('reconnected', { downMs: this._downSince ? Date.now() - this._downSince : 0 })
    }
    this._everConnected = true
    this._downSince     = null
  }

  /** The outage started. `??=` so a retry that fails does not restart the clock. */
  _noteDisconnected(): void {
    this._downSince ??= Date.now()
  }

  /** The build this client was shipped as, or null if nothing stamped one. */
  get build(): string | null { return this._build }

  /** The build the server last said it was serving, or null. */
  get serverBuild(): string | null { return this._serverBuild }

  /** Has the server moved to a build this client is not on? */
  get stale(): boolean {
    return !!(this._build && this._serverBuild && this._build !== this._serverBuild)
  }

  /**
   * Record what the server says it is serving, from either transport.
   *
   * Inert unless BOTH sides know their build: a client with none cannot be
   * stale, and a server with none has not been deployed by anything that stamps
   * one. Emits `stale` at most once, with both ids, so a screen can say which.
   */
  /**
   * A response changed a cookie, which the open socket's upgrade did not carry:
   * a link redeemed for a cookie read nothing over it until the tab reloaded
   * (`FJS-1503`). Cycled the way `setToken` cycles it, so the reconnect's
   * upgrade carries what the browser now holds (`FJS-D548`). A client with no
   * socket and none pending has nothing stale to cycle, and one the app
   * disconnected stays disconnected.
   */
  private _noteCredential(value: string | null): void {
    if (value !== CREDENTIAL_CHANGED) return
    if (this._intentionalClose || (!this._ws && !this._reconnectTimer)) return
    this._disconnect()
    this._openWs()
  }

  /**
   * The token is the same and who it resolves to is not: a support episode
   * began or ended, or a hold to enrollment was released. Cycled as a changed cookie is, before the call that
   * crossed the edge resolves, so nothing after it rides the socket that
   * resolved the old principal (`FJS-2651`).
   */
  _principalChanged(): void {
    this._noteCredential(CREDENTIAL_CHANGED)
    this._identityChanged()
  }

  // Bumped on every change of who this client is. A read sent under one value
  // and answered under another is the previous caller's row.
  private _identity = 0
  private _identityViews: Set<() => void> = new Set()

  /**
   * Every row this client holds was read as somebody else: emptied before
   * anything hears of the change, so a `record(id)` asked for in a `token`
   * listener fetches rather than answering the previous caller's row
   * (`FJS-3388`). A view still open reads again as the new caller, so a socket
   * opened as the previous one is finished before this is called: a read sent
   * on it is lost with it.
   *
   * `identity` is the one event for a changed caller, since a cookie sign-out
   * and a workspace switch move no token. It is emitted before the views read
   * again, so a listener clearing its own rows cannot empty the new ones.
   */
  _identityChanged(): void {
    this._identity++
    this.entries.clear()
    this.emit('identity')
    for (const reread of [...this._identityViews]) reread()
  }

  private _noteServerBuild(id: unknown): void {
    if (typeof id !== 'string' || !id) return
    this._serverBuild = id
    if (this._staleFired || !this.stale) return
    this._staleFired = true
    this.emit('stale', { client: this._build, server: id })
  }
  connected: boolean = false

  private _url: string
  private _timeout: number
  private _reconnectDelay: number
  private _reconnectMax: number
  // Read by ServiceProxy._base. Normalized at construction, never re-derived.
  _apiPrefix: string
  private _authPrefix: string
  private _tokens: TokenStore | null
  private _auth: AuthClient | null = null
  private _authNames: Required<AuthServiceNames>
  private _cookieAuth: boolean

  /**
   * The cookie never leaves for another origin on fetch's default
   * (`same-origin`), so a cookie-mode client on a different origin signed in and
   * then called as a stranger (FJS-3291). Only that pairing opts in; a Bearer
   * client sends no cookie and a same-origin one needs no flag.
   */
  private _credentialsInit(): { credentials?: 'include' } {
    if (!this._cookieAuth) return {}
    const here = typeof location !== 'undefined' ? location.origin : null
    return here && here !== this._url ? { credentials: 'include' } : {}
  }

  private _services: Map<string, ServiceProxy<Record<string, unknown>>> = new Map()

  /**
   * The presence meta this connection has set, per channel.
   *
   * Held here rather than by the caller because the thing that invalidates it
   * is a RECONNECT, which no caller sees: the server keys presence by
   * connection id, so a new socket is a new connection with no meta and no
   * roster, and whatever set it is long past the call that did.
   */
  private _presenceMeta: Map<string, Record<string, unknown>> = new Map()
  private _presenceApi: PresenceClient | null = null
  private _visibilityBound = false

  /**
   * One entry per row, keyed by model — the synced truth every view points at.
   *
   * Public because it is the answer to *is this the same row*: two resources
   * over one model share these, a record view is a subscription to one, and
   * the devtools panel counts them. Views write through it; nothing else does.
   */
  readonly entries: EntryRegistry

  private _ws: WebSocket | null = null
  _wsReady: boolean = false
  private _wsCallMap: Map<string, { resolve: Function; reject: Function; frame?: (frame: unknown) => void }> = new Map()
  private _wsCallSeq: number = 0
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private _socketQuery: Record<string, string> = {}
  private _reconnectAttempts: number = 0
  private _intentionalClose: boolean = false
  private _relay: ((call: RelayedCall) => Promise<unknown>) | null = null

  constructor(opts: JunctionClientOptions = {}) {
    super()
    const raw = (
      opts.url ??
      (typeof location !== 'undefined' ? location.origin : 'http://localhost:3001')
    ).replace(/\/$/, '')
    // Normalize to http(s):// so HTTP requests always work.
    // Callers may pass ws:// or wss:// — convert those too.
    this._url = raw.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://')
    this.entries = new EntryRegistry({ ttlMs: opts.entryTtlMs })
    this._timeout = opts.timeout ?? 30_000
    this._reconnectDelay = opts.reconnectDelay ?? 1_000
    this._reconnectMax = opts.reconnectMax ?? 30_000
    this._apiPrefix = _normalizePrefix(opts.apiPrefix, '')
    // Auth routes are registered with app.post(), which applies apiPrefix like
    // every other route — so the two prefixes compose here rather than the auth
    // one standing alone (FJS-012).
    this._authPrefix = this._apiPrefix + _normalizePrefix(opts.authPrefix, '/auth')
    this._tokens = opts.tokenStorage ?? null
    this._authNames = {
      account:  opts.authServices?.account  ?? 'account',
      sessions: opts.authServices?.sessions ?? 'sessions',
      apiKeys:  opts.authServices?.apiKeys  ?? 'apiKeys',
      connections: opts.authServices?.connections ?? 'connections',
    }
    this._cookieAuth = opts.cookieAuth ?? false
    // A stated token wins over a stored one: a caller passing `token` is saying
    // who this client is, and reading storage over the top would answer with
    // whoever used this browser last.
    this.token = opts.token ?? this._tokens?.get() ?? null
    this.workspaceId = opts.workspaceId ?? null
    for (const [k, v] of Object.entries(opts.callHeaders ?? {})) this.setCallHeader(k, v)
    this._build = opts.build?.trim() || null
    this._socketQuery = { ...opts.socketQuery }
    // Every proxy method picks the frame path on `_wsReady`, and a relayed
    // client has no other path, so it is ready for its whole life.
    if (opts.relay) {
      this._relay   = opts.relay
      this._wsReady = true
    }
  }

  // ── Auth ────────────────────────────────────────────────────────────
  //
  // Everything sign-in shaped is on `client.auth` — see AuthClient above.
  // Lazy, so a client that never authenticates never builds one.

  get auth(): AuthClient {
    if (!this._auth) this._auth = new AuthClient(this, this._authPrefix, this._authNames)
    return this._auth
  }

  /**
   * Presence — who else is on this channel, and what this connection says
   * about itself.
   *
   * Socket-only and it has no HTTP fallback: presence is a fact about a live
   * connection, and a request that opens and closes one has nothing to be
   * present in.
   */
  get presence(): PresenceClient {
    if (!this._presenceApi) this._presenceApi = new PresenceClient(this)
    return this._presenceApi
  }

  /**
   * Send this connection's meta for one channel, or for every channel it has
   * set.
   *
   * The server's `subscribe` frame does NOT join a channel — the app decides
   * membership — so this is *here is my meta, send me the roster*, and a frame
   * naming a channel this connection is not in is dropped there in silence.
   * A channel `channels({ rooms })` binds to a row is the exception: there the
   * frame asks for the graded join (`FJS-D974`), and a refusal is silent too.
   */
  _presenceSend(channelId?: string): void {
    if (!this._wsReady || !this._ws) return
    const ids = channelId === undefined ? [...this._presenceMeta.keys()] : [channelId]
    for (const id of ids) {
      if (!this._presenceMeta.has(id)) continue
      this._ws.send(JSON.stringify({
        type: 'subscribe', channel: id, meta: this._presenceMeta.get(id),
      }))
    }
  }

  /**
   * Whether this tab is on screen, for the server's `visible` on the
   * connection: a push driver skips a user who has one (`FJS-D1627`). Sent on
   * every `connected`, since a reconnect is a connection that has reported
   * nothing, and the server takes one that never reported as hidden.
   */
  _visibilitySend(): void {
    if (typeof document === 'undefined' || !this._wsReady || !this._ws) return
    this._ws.send(JSON.stringify({ type: 'visibility', visible: document.visibilityState === 'visible' }))
  }

  _presenceSet(channelId: string, meta: Record<string, unknown>): void {
    this._presenceMeta.set(channelId, meta)
    this._presenceSend(channelId)
  }

  _presenceClear(channelId: string): void {
    if (!this._presenceMeta.delete(channelId)) return
    if (this._wsReady && this._ws) {
      this._ws.send(JSON.stringify({ type: 'unsubscribe', channel: channelId }))
    }
  }

  // The workspace a sign-in answered with, which leaves with that person. One
  // the app passed or set is the app's and stays.
  private _adoptedWorkspace: string | null = null

  _adoptWorkspace(id: string): void {
    if (this.workspaceId) return
    this.workspaceId = this._adoptedWorkspace = id
  }

  _dropAdoptedWorkspace(): void {
    if (this._adoptedWorkspace && this.workspaceId === this._adoptedWorkspace) this.workspaceId = null
    this._adoptedWorkspace = null
  }

  // Meta is what one person said about themselves, and a reconnect re-sends it:
  // kept past them, the next person's socket announces the last one's name.
  _presenceForget(): void {
    this._presenceMeta.clear()
  }

  setToken(token: string | null): void {
    // A token handed in over another says nothing about whose it is.
    if (!token || (this.token && token !== this.token)) this._presenceForget()
    this._setToken(token)
  }

  /** `setToken` for a caller that knows whose token this is, as a sign-in does. */
  _setToken(token: string | null): void {
    const changed = token !== this.token
    this.token = token
    // Persisted here rather than at the call sites, because there are four of
    // them (sign in, sign up, an app restoring by hand, a 401 clearing) and a
    // stored token that outlives the client's is a session the socket cannot
    // open and the next boot trusts.
    if (this._tokens) token ? this._tokens.set(token) : this._tokens.clear()
    if (!token) this._dropAdoptedWorkspace()
    if (!changed) return
    // An open socket was upgraded as the previous caller, so it is cycled. With
    // none open, a token still opens one (a first sign-in).
    const open = !!this._ws && this._ws.readyState < 2
    if (open) this._disconnect()
    // Who this client is has changed. Anything cached as the previous caller
    // — Sierra's prefetch, an app's own store — is now somebody else's data.
    this._identityChanged()
    this.emit('token', token)
    if (open || token) this.connect()
  }

  /**
   * Change what the socket's upgrade asks for, and cycle an open socket so the
   * server reads it — the way `setToken` cycles for a new principal. A door in
   * an app that joins rooms at the upgrade is this call. A socket not open yet
   * is left closed: it opens with this query when something opens it.
   */
  setSocketQuery(query: Record<string, string>): void {
    if (this._relay) throw new Error('A relayed client has no socket of its own; the holder of the connection decides what its upgrade asks for')
    const next = new URLSearchParams(query).toString()
    if (next === new URLSearchParams(this._socketQuery).toString()) return
    this._socketQuery = { ...query }
    if (this._ws && this._ws.readyState < 2) {
      this._disconnect()
      this._openWs()
    }
  }

  setWorkspace(id: string): void {
    const moved = id !== this.workspaceId
    this.workspaceId = id
    this._adoptedWorkspace = null
    // A row is held under its model and id alone, so one read in the last
    // workspace would answer in this one.
    if (moved) this._identityChanged()
    this.emit('workspace', id)
  }

  /**
   * Set (or clear, with null) a header that rides every call.
   *
   * For a value that identifies the CALL rather than the caller — a guest
   * basket's token, a tenant, an experiment arm. The session token is not one
   * of these: it belongs to `setToken`, which also cycles the socket, because
   * the identity is established at upgrade and cannot be restated per frame.
   */
  setCallHeader(name: string, value: string | null): void {
    const key = name.toLowerCase()
    if (value == null) delete this._callHeaders[key]
    else               this._callHeaders[key] = value
    this.emit('call-header', { name: key, value })
  }

  /**
   * The per-call headers as they go on the wire — the app's own, plus the
   * workspace, which is one of these and was only ever spelled separately
   * because it was the first.
   */
  callHeaders(): Record<string, string> {
    return this.workspaceId
      ? { ...this._callHeaders, 'x-workspace-id': this.workspaceId }
      : { ...this._callHeaders }
  }

  // ── Service proxy ────────────────────────────────────────────────────

  // A name in the registry types itself; anything else behaves as it always
  // has. The order matters — the inferring overload has to be offered first,
  // and an explicit `service<Foo>('x')` fails its constraint and falls through
  // to the second rather than erroring.
  service<K extends KnownService>(name: K): ServiceProxy<ServiceRow<K>, K>
  service<K extends Extract<keyof ServiceMethods, string>>(name: K): ServiceProxy<Record<string, unknown>, K>
  service<T extends Record<string, unknown> = Record<string, unknown>>(name: string): ServiceProxy<T>
  service<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string
  ): ServiceProxy<T> {
    if (!this._services.has(name)) {
      this._services.set(name, new ServiceProxy<Record<string, unknown>>(name, this))
    }
    return this._services.get(name) as ServiceProxy<T>
  }

  // ── Resource ─────────────────────────────────────────────────────────
  // Convenience wrapper that returns a service proxy, a reactive Tether,
  // and a load() function together. The tether wires up to real-time WS
  // events automatically — created → upsert, patched → upsert, removed → remove.
  //
  // The tether is scoped to the query its last load() ran with: given a `match`
  // (see ResourceOptions) a record outside that query is not added, and one that
  // has just left it is removed. Without a match every event applies, which is
  // the old behavior and still what a caller passing nothing gets.
  //
  // Usage — `createResource`'s shape, every option named (`FJS-D1316`):
  //   const { service, tether, load } = client.resource('leads', { idField: 'id' })
  //   await load()                          // populate from server
  //   tether.subscribe(leads => render(leads))
  //   await service.create({ name: 'Acme' }) // tether updates via WS

  resource<K extends KnownService>(
    name: K,
    opts?: ResourceOptions<ServiceRow<K>>
  ): ResourceResult<ServiceRow<K>>
  resource<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    opts?: ResourceOptions<T>
  ): ResourceResult<T>
  resource<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    opts: ResourceOptions<T> = {}
  ): ResourceResult<T> {
    if (opts === null || typeof opts !== 'object') {
      throw new TypeError(`[junction] client.resource('${name}', opts) takes an options object — ` +
        `the row key is { idField: ${JSON.stringify(opts)} }`)
    }
    const idField = opts.idField === undefined ? 'id' : opts.idField
    const svc = this.service<T>(name)
    const tether = new Tether<T>()

    // Which rows these are. Two services over one model are one row, so the
    // model is what the entries are keyed by — the service name only when the
    // caller did not say, which is junction used on its own (`FJS-D138`).
    const model    = opts.model ?? name
    const registry = this.entries
    // `idField: null` says these rows have no identity, which is a PROJECTION —
    // a `view` declares columns and no key, so there is nothing to key an entry
    // by. An unbound tether holds the list as it arrives, which is the whole of
    // what such a resource can offer: no per-row push, no dedupe, no placement.
    //
    // Declared rather than sniffed. Bound, the tether drops every row that
    // carries no id — correctly, because a `select` that omitted the key is a
    // row it cannot place — so a projection went in as three rows and came out
    // as none, with `load()` answering 3 (`FJS-998`).
    if (idField !== null) tether.bind({ registry, model, idField, onGone: (id) => {
      note({ [idField]: id } as T, true)
      drop(null, id)
    } })

    // Open the socket. Everything below wires push events into the tether, and
    // none of it fires unless the socket exists — resource() promised "the
    // tether wires up to real-time WS events automatically" while leaving
    // connect() to the caller, and the usage example above never calls it. The
    // result was a tether that populated once via load() and then went stale
    // in silence, with no error to notice.
    //
    // connect() is idempotent (returns early if the socket is open or opening),
    // so calling resource() for several services opens exactly one socket.
    this.connect()

    // ── Per-row push needs a row identity ───────────────────────────────
    //
    // `place`, `upsert` and `remove` are all lookups by key, and a projection
    // has no key — so for a keyless resource there is no question these could
    // answer: `created` cannot be placed, `removed` names nothing, `patched`
    // has no row to patch. Such a resource is a list `load()` replaces
    // wholesale, which is what a `view` IS: its rows move when the projection
    // refreshes, never one at a time. `changed` is the exception and stays
    // wired below — it carries a count rather than a row, so it means the same
    // thing here as anywhere.
    const key = idField ?? ''

    // Wire WS push events → tether mutations.
    // A push carries the record (events are about one row), but normalize
    // anyway so a server that sends an envelope still works. The old version
    // took `.data` off ANY object that had it — including a record with a
    // column named `data`, which it would silently replace with that column.
    const unwrap = (raw: unknown): T =>
      isServiceResult<T>(raw)
        ? raw.data as T
        : raw as T

    // ── The query the tether means ──────────────────────────────────────────
    // A push is an announcement about a ROW; the tether is the answer to a
    // QUERY. Applying every event to it unconditionally is what put a draft in
    // a list loaded `{ status: 'active' }`, and — worse, because it looks like
    // an update — left a row that had just been patched OUT of the filter
    // sitting in the list with its new values (`FJS-011`).
    //
    // `match` decides; without one nothing has changed. It answers `null` for a
    // record it cannot judge — a `select` dropped the filtered column, the
    // filter names a relation — and the only honest response to that is to ask
    // the server the same question again.
    //
    // Set with the rows rather than when the load is issued, so the tether's
    // contents and the query they answer move together: a superseded load must
    // not leave its query behind any more than it leaves its rows.
    let lastQuery: Record<string, unknown> | null = null
    let lastParams: QueryDirectives = {}
    // A REFETCH asks the query the tether is moving to, which is the newest one
    // issued rather than the newest one answered. Re-asking the answered query
    // while a newer load was in flight made the superseded question the newest
    // load, so it won the tether (`FJS-1419`).
    let issuedQuery: Record<string, unknown> | null = null
    let issuedParams: QueryDirectives = {}

    // A list that judges rows is judged by the question it asked, answered or
    // not, and holds no pushed row before it has asked one: judged by nothing,
    // a list filtered to one member took in every member's row (FJS-4425).
    const asked = (): Record<string, unknown> | null => lastQuery ?? issuedQuery
    const verdict = (record: T): boolean | null => {
      const query  = asked()
      const params = lastQuery ? lastParams : issuedParams
      if (!opts.match || query === null) return true
      try {
        return opts.match(record, query, params)
      } catch {
        return null
      }
    }

    // One refetch per burst — each answers the whole list, so N events landing
    // together are one question, not N.
    //
    // It re-asks the WINDOW, not the load's first page (`FJS-2612`): a list
    // `more()` had grown to 1,154 rows held 100 after one undecidable push. Only
    // a change of filter or order resets a window (`FJS-D145`), and a refetch is
    // neither. The extent is carried only while the tether answers the issued
    // question — a newer load in flight has a window of one page.
    let refetchQueued = false
    let disposed = false
    // Every listener this resource put on the client or the service, so a
    // resource built for one view can be let go of with the view.
    const offs: Array<() => void> = []
    const refetch = (delayMs = 0): void => {
      if (disposed || refetchQueued || issuedQuery === null) return
      refetchQueued = true
      setTimeout(() => {
        refetchQueued = false
        if (disposed) return
        const extent = issuedQuery === lastQuery && issuedParams === lastParams ? tether.members().length : 0
        void answer(issuedQuery ?? {}, issuedParams, extent).catch(() => {})
      }, delayMs)
    }

    // ── A reconnect reloads, and it is JITTERED ────────────────────────────
    // The server queues nothing for an absent socket, so a list that was live
    // across a drop is missing whatever happened in the window and has no way
    // to learn what (`FJS-701`). `refetch` is the same answer this tether
    // already gives `changed` and an undecidable record — *some unknown rows
    // moved* — and it is the only sound one, since nothing here knows what it
    // did not receive.
    //
    // The jitter is not politeness. A reconnect storm is exactly the event this
    // fires on: a deploy drops every socket at once, so an unjittered reload is
    // every client in the fleet querying in the same tick, which is `FJS-703`'s
    // shape one layer up. Up to 2s, which is short against a person noticing
    // and long against a herd.
    offs.push(this.on('reconnected', () => refetch(Math.random() * 2000)))

    // ── Where in the list, and whether this list can say ────────────────────
    // Membership is only half the question (`FJS-011`); a row also has a
    // POSITION, and appending ignored it — a list loaded `orderBy: '-createdAt'`
    // received new rows at the bottom, and one loaded `limit: 20` grew past 20
    // (`FJS-270`). The row was genuinely in the query; it was in the wrong place
    // in it, which is the same silent-wrong-data class one step along.
    //
    // Sorting is answerable here: `orderBy` is the caller's own, and
    // `@frontierjs/toolbelt/query` reads it the way the server does. **Paging is not.**
    // Nothing in a browser can know whether a new row belongs on page 3 without
    // asking, so a list past the first page does not guess: the row is refused
    // and `stale` counts it, for a view to render as *3 new — refresh*. A list
    // that is quietly wrong past the fold is the outcome this exists to avoid.
    //
    // Read off the ENVELOPE rather than the params, because the effective limit
    // is the server's — a caller that named none still got one.
    let limit:  number | null = null
    let offset = 0
    let total:  number | null = null
    // The window's far edge, and whether there is anything past it
    // (`FJS-D145`). `endCursor` is opaque and is handed back verbatim — this
    // client never constructs one, which is the whole of what opacity buys.
    let endCursor: string | null = null
    let more:      boolean       = false
    // The server said `hasMore: false` in so many words. `more` false is also
    // what an answer with no pagination metadata leaves, and that is not an end.
    let ended:     boolean       = false

    const stale = new Stale()

    const orderOf = (): ((a: T, b: T) => number) | null =>
      comparatorFor(lastParams.orderBy as Parameters<typeof comparatorFor>[0], opts.collations) as ((a: T, b: T) => number) | null

    // `total` is the query's row count as of the last load, kept in step with
    // the tether so `hasMore()` keeps meaning what it meant then. Two of the
    // adjustments are exact — a row that left the query, a row that entered it
    // — and one is not: a row arriving into page 1 may be new to the query or
    // may have moved up from page 2, and nothing here can tell. It counts as
    // new, which errs towards reporting a gap that is not there rather than
    // hiding one that is. An offered refresh is cheap; a list that looks
    // complete and is not is the whole defect.
    // The keyset path runs no COUNT, so `total` is null there and the server's
    // own answer is the only one — it fetched one row past the window and knows.
    const hasMore = (): boolean =>
      total === null ? more : total > offset + tether.members().length

    // A window that holds the query's last row has no page 2 for an overflow
    // row to move to (`FJS-2617`). Trimming one there lost it for good, and
    // left `hasMore()` true against a `more()` with no cursor to ask — a
    // load-everything loop then spun on resolved promises. An ordered window
    // there grows by the row instead; an unordered one keeps `FJS-D466`'s bound.
    const holdsEnd = (): boolean =>
      total !== null ? total <= offset + tether.members().length : ended

    // Every id `total` already includes. A row off the page is announced again
    // on each write to it, and was one more row every time.
    const counted = new Set<string>()

    // Would this row fall past the window rather than into it?
    const pastWindow = (record: T): boolean => {
      if (offset > 0) return true
      const held = tether.members()
      if (limit === null || held.length < limit) return false
      const cmp  = orderOf()
      const last = held[held.length - 1]
      return !cmp || !last || cmp(record, last) >= 0
    }

    // `replayed` is a push that arrived while the answer now held was in flight.
    // The answer counted it or not, and only a row it had room to show says
    // which: past a window with more rows behind it, it is taken as counted,
    // and the list says it is behind, since an answer read before the row was
    // written left the count one short with nothing to show for it (FJS-5204).
    const insert = (record: T, replayed = false): void => {
      const atEnd   = holdsEnd()
      const had     = counted.has(entryKey(record[key]))
      const guessed = !had && replayed && !atEnd && pastWindow(record)
      if (total !== null && !had && !guessed) total++
      counted.add(entryKey(record[key]))

      // Not the first page: this row may belong before it, and putting it here
      // would push a row off the end that belongs here.
      if (offset > 0) { stale.bump(); return }

      const cmp = orderOf()
      if (!cmp) {
        // No order to place it by, so nothing here can know whether this row
        // belongs on the page at all — which is the position page 2 is already
        // in, and it takes the same answer: count it, do not guess.
        //
        // Appending unconditionally is what this did, and a live list then grew
        // without bound — measured, 3000 pushes into a `load({}, { limit: 20 })`
        // reached 3003 rows and took the process from 107 MB to 221 MB
        // (`FJS-766`). Trimming instead would drop a server row chosen at
        // random, which is worse than not showing it.
        //
        // It bounds GROWTH and nothing else. A row already on this page took
        // the `present` branch in `apply` and never reaches here, so a patch to
        // one still applies at any page size; and a page that is not yet full
        // still appends, so the row the caller just created shows on the
        // ordinary short list.
        if (limit !== null && tether.members().length >= limit) { stale.bump(); return }
        tether.upsert(record, key)
        return
      }

      // Sorted insertion, and the overflow row genuinely moved to the next
      // page — page 1 of an ordered list IS its first `limit` rows.
      if (limit !== null && atEnd) limit++
      tether.place(record, key, cmp, limit ?? undefined)
      if (guessed) stale.bump()
    }

    const drop = (record: T | null, id: unknown, keyOnly = false): void => {
      if (!tether.members().some((r) => r[key] === id)) {
        // Not one of this page's rows. Page 1's contents do not depend on a row
        // further down the query, but a later page's window does — every row
        // behind it shifts by one. Whether this row was ahead of the page is
        // not known here: a removal frame carries only the key (FJS-D2418), and
        // a row patched out of the filter no longer says where it sat
        // (FJS-5199). So the page counts it and the count is left to the answer.
        if (offset > 0) stale.bump()
        return
      }

      // Before the remove: the tether's subscribers read total as it notifies,
      // so a count moved after it reads one too high (FJS-4412).
      if (total !== null) total--
      counted.delete(entryKey(id))
      tether.remove(id, key)
      // A row left a page with rows behind it, so one should slide up and only
      // the server knows which.
      if (hasMore()) stale.bump()
    }

    // ── What moved while an answer was in flight ────────────────────────────
    // The server read the rows at some moment before the answer arrives, so a
    // push landing in between may be newer than what it says: a patch was undone
    // by it, a removed row came back and a created one was lost. The last thing
    // announced about each row is kept until nothing is in flight, and put back
    // over the answer. Not a re-ask, since a busy list has a push inside every
    // read and would never stop asking.
    let inFlight = 0
    const moves = new Map<string, { at: number; record: T; removed: boolean }>()
    const note = (record: T, removed: boolean): void => {
      if (inFlight === 0 || !_hasId(record, key)) return
      const id = entryKey(record[key])
      // Deleted first, so the map stays in the order the last moves happened.
      moves.delete(id)
      moves.set(id, { at: registry.tick(), record, removed })
    }
    const landed = (): void => {
      inFlight--
      if (inFlight === 0) moves.clear()
    }
    const replay = (asked: number): void => {
      for (const { at, record, removed } of [...moves.values()]) {
        if (at < asked) continue
        if (removed) { drop(record, record[key], true); continue }
        // The entry's row, which a later answer may have moved past the push.
        const entry = registry.peek(model, record[key])
        if (entry && entry.committed() === null) continue
        settle((entry?.committed() ?? record) as T, true)
      }
    }

    const apply = (raw: unknown): void => {
      const record = unwrap(raw)

      // The entry first, and the list afterwards. A row this list has never
      // held is still a row somebody else is looking at — a detail screen, a
      // second list with a different filter — and the announcement is the only
      // thing that will ever tell them. Doing this inside the membership
      // branches below would update exactly the views that already knew.
      const was = _hasId(record, key) ? registry.peek(model, record[key])?.committed() as T | null | undefined : null
      registry.write(model, record, key)
      note(record, false)
      if (opts.match && asked() === null) return
      settle(record, false, was)
    }

    // A row the entry already holds, against this list's own question. `was` is
    // the row as the entry held it before this push, where there was one.
    const settle = (record: T, replayed = false, was?: T | null): void => {
      const answer = verdict(record)
      if (answer === false) {
        // Out of the filter: not "do not add it" but "take it out" — a patch is
        // how a row leaves a list, and there is no removal event for that.
        drop(record, record?.[key])
        return
      }
      if (answer !== true) { refetch(); return }

      const present = tether.members().some((r) => r[key] === record?.[key])
      // A row already on this page is this page's row whatever the paging says;
      // reposition it, since the patch may have moved its sort key.
      if (present) {
        const cmp = orderOf()
        if (!cmp) { tether.upsert(record, key); return }
        tether.place(record, key, cmp)
        // A row whose sort key moved to an edge of the window may belong past
        // it, and a row from the far side in its place. Only the server knows
        // which, and the page held the row with nothing said (FJS-5202).
        if (was && cmp(was, record) === 0) return
        const rows = tether.members()
        const last = !holdsEnd() && rows[rows.length - 1]?.[key] === record[key]
        if (last || (offset > 0 && rows[0]?.[key] === record[key])) stale.bump()
        return
      }
      insert(record, replayed)
    }

    // Server auto-events use past-tense names: created / patched / removed
    // (see AUTO_EVENT_MAP server-side). Match those exactly.
    // Only where a row can be identified — see `const key` above.
    if (idField !== null) {
      offs.push(svc.on('created',  apply))
      offs.push(svc.on('patched',  apply))
      offs.push(svc.on('removed',  (raw: unknown) => {
        const record = unwrap(raw)
        registry.markRemoved(model, record?.[key])
        note(record, true)
        drop(record, record?.[key], true)
      }))
    }

    // ── A change with no record ────────────────────────────────────────────
    // Every other event names a row. `changed` cannot: it is what a bulk write
    // or a `select: false` write announces, and it carries a count instead
    // (FJS-307). That is the same position `verdict` reports as `null` — the
    // list cannot decide from what it was given — so it takes the same answer,
    // and `refetch` already collapses a burst into one request.
    //
    // Not `stale`: a counter is for a gap this list knows the shape of. This is
    // *some unknown rows moved*, which a number on a banner cannot describe.
    offs.push(svc.on('changed', () => refetch()))

    // Custom method events (e.g. 'moved', 'archived') — treat as patches. The
    // server publishes them with the updated record, and a row can leave the
    // filter through one exactly as it can through a patch.
    offs.push(svc.on('*', (method: unknown, raw: unknown) => {
      if (method === 'created' || method === 'patched' || method === 'removed') return
      // Handled above, and it carries a count rather than a record — applying
      // it would upsert the count object into the tether as a row.
      if (method === 'changed') return
      apply(raw)
    }))

    // load() keeps returning rows — the tether holds records, not envelopes,
    // and a view subscribing to it wants something it can map over.
    // Pagination metadata is reachable via service.find() when a caller needs it.
    //
    // A load is stamped when it is ISSUED, and only the newest stamp may write
    // the tether. Without that, two overlapping loads landed in arrival order: a
    // search box typed `ac` then `acme` showed the results for `ac` whenever the
    // first request was the slower one, and stayed wrong until the next
    // keystroke, with nothing thrown and nothing logged (`FJS-082`).
    //
    // The superseded request is not cancelled — its caller awaited those rows
    // and still receives them. Only the SHARED tether has an ordering problem.
    let issued = 0
    // A question the server did not answer is asked again on the socket's
    // backoff while it is still the newest one: nothing else re-asks it, and
    // the socket's first connect is not a reconnect, so a list whose load went
    // unanswered while the API booted held only rows pushed after it
    // (`FJS-4437`). A status the server chose is an answer and is not re-asked.
    let retries = 0
    let retry: ReturnType<typeof setTimeout> | null = null
    const unanswered = (e: unknown): boolean => {
      const status = (e as { status?: unknown } | null)?.status
      return typeof status !== 'number' || status === 408 || status === 429 || status >= 500
    }
    // `extent` is how many rows the answer must reach before it replaces the
    // tether. It is walked by cursor rather than asked as one `$limit`, because
    // the server clamps a limit to its `paginate.max` and a window past it
    // would come back one page long. The tether is set once, at the end, so a
    // screen never reads the first page of a window it is re-asking.
    //
    // `loading` is the newest answer still out, settled either way.
    let loading: Promise<void> | null = null
    const answer = (
      query: Record<string, unknown>,
      params: QueryDirectives,
      extent: number
    ): Promise<T[]> => {
      const rows = ask(query, params, extent)
      const done = (): void => { if (loading === mine) loading = null }
      const mine: Promise<void> = rows.then(done, done)
      loading = mine
      return rows
    }
    const ask = async (
      query: Record<string, unknown>,
      params: QueryDirectives,
      extent: number
    ): Promise<T[]> => {
      const stamp  = ++issued
      const asked  = registry.tick()
      const caller = this._identity
      // The newest question, and asked as whoever this client still is: rows
      // read for the previous caller are not the next one's (`FJS-3388`).
      const current = (): boolean => stamp === issued && caller === this._identity
      inFlight++
      issuedQuery  = query
      issuedParams = params
      let first: Awaited<ReturnType<typeof svc.find>>
      let res:   typeof first
      let rows:  T[]
      try {
        first = await svc.find(query, params)
        res   = first
        rows  = first.data
        while (current() && rows.length < extent && res.hasMore === true && typeof res.endCursor === 'string') {
          res = await svc.find(query, { ...params, after: res.endCursor })
          if (!res.data.length) break
          rows = [...rows, ...res.data]
        }
      } catch (e) {
        if (stamp === issued && unanswered(e)) {
          if (retry !== null) clearTimeout(retry)
          retry = setTimeout(() => {
            retry = null
            if (stamp === issued) refetch()
          }, Math.min(this._reconnectDelay * Math.pow(1.5, retries), this._reconnectMax))
          retries++
        }
        landed()
        throw e
      }
      if (current()) {
        retries = 0
        lastQuery  = query
        lastParams = params
        // The envelope's, not the params': the effective limit is the server's
        // — a caller naming none still got one — and a service that answers no
        // pagination metadata leaves `limit` unknown, which turns the trimming
        // off rather than inventing a page size. A re-paged window grows it by
        // what the slices added, as `more()` does.
        limit  = typeof first.limit  === 'number' ? first.limit  : (params.limit ?? null)
        if (limit !== null && res !== first) limit += rows.length - first.data.length
        offset = typeof first.offset === 'number' ? first.offset : (params.offset ?? 0)
        total  = typeof first.total  === 'number' ? first.total  : null
        endCursor = typeof res.endCursor === 'string' ? res.endCursor : null
        more      = res.hasMore === true
        ended     = res.hasMore === false
        counted.clear()
        for (const row of rows) counted.add(entryKey(row[key]))
        tether.set(rows, asked)
        // This answer is current by definition; whatever the list could not
        // account for before it has just been accounted for.
        stale.reset()
        replay(asked)
      }
      landed()
      return rows
    }
    const load = (
      query: Record<string, unknown> = {},
      params: QueryDirectives = {}
    ): Promise<T[]> => answer(query, params, 0)

    // ── A row the clock takes out ──────────────────────────────────────────
    // Expiry's transition is the CLOCK, not a write, so it announces nothing:
    // a row whose window closes while this list holds it stays for ever, the
    // server right and the list stale with no frame that could correct it
    // (`FJS-1274`). The list holds the rows, so it holds the clock — ONE timer,
    // for the soonest edge, re-armed whenever the rows change (`FJS-D489`).
    let tick: ReturnType<typeof setTimeout> | null = null
    let dropping = false
    const regrade = (): void => {
      if (dropping) return
      if (tick !== null) { clearTimeout(tick); tick = null }
      const until = opts.until
      if (!until || idField === null) return
      const now = Date.now()
      let soonest = Infinity
      const lapsed: T[] = []
      for (const row of tether.get()) {
        const at = until(row, lastParams)
        if (at == null) continue
        if (at <= now) lapsed.push(row)
        else if (at < soonest) soonest = at
      }
      if (lapsed.length) {
        // A drop notifies the subscription below; one pass drops them all and
        // re-arms once, after.
        dropping = true
        try { for (const row of lapsed) drop(row, row[key]) } finally { dropping = false }
        regrade()
        return
      }
      if (soonest !== Infinity) {
        // setTimeout's ceiling is 2^31-1 ms; past it the timer fires at once.
        tick = setTimeout(regrade, Math.min(soonest - now, 2 ** 31 - 1))
      }
    }
    if (opts.until) tether.subscribe(regrade)

    // ── One row, live ──────────────────────────────────────────────────────
    // A view of ONE, over the same entries the list is a view of. It is sugar
    // rather than a second mechanism, which is the shape Meteor's cursors,
    // Convex and Zero all arrived at — and it is what makes a detail screen
    // live at all (`FJS-518`).
    //
    // The fetch happens when the entry is cold and only then, so a caller
    // coming from a list it has already loaded pays nothing. `ready` is the
    // first read for anyone who has to wait for it — a form reading the
    // `@version` it is about to send back, above all.
    const record = (id: unknown, ropts: RecordOptions<T> = {}): RecordResult<T> => {
      const entry = registry.entry<T>(model, id)

      // What `load` answers is the row PLUS what hangs off it — an `include:`,
      // a `withWidgets()`, a count assembled per call. The entry holds ONE shape
      // and a push carries the row alone, so the entry cannot be the value here:
      // adopting a push would drop the children silently, which is what four of
      // basecamp's five composed reads did when this was first adopted
      // (`FJS-533`). In composed mode the entry is the TRIGGER — it says the row
      // moved — and the answer is read again.
      const composed = ropts.composed === true

      // *Gone* is this view's own state and never the entry's. Clearing the
      // shared entry would shorten every list holding the row before that list
      // ran its own removal accounting — and two resources over one service
      // share a proxy, so the handlers run in registration order and whichever
      // is second reads a list the first has already changed. A list owns its
      // membership; this owns whether the row it is showing still exists.
      //
      // A row already announced removed is gone from the start: the entry may
      // still hold it for a list, and a fresh view answered the deleted row.
      let gone = entry._removed
      // The registry's clock at the newest answer or removal this view heard. A
      // read asked for before it is older news and changes nothing.
      let heard = 0
      const subs = new Set<(v: T | null) => void>()
      const emit = (v: T | null): void => { for (const fn of subs) fn(v) }

      // Composed mode's own value, and the coalescing state under it. A burst
      // of pushes about one row is one re-read: `dirty` is what makes the reply
      // to the last of them the one that is kept, rather than N requests racing
      // to write the same view in arrival order.
      let own:     T | null = null
      let running: Promise<T | null> | null = null
      let dirty = false

      const value = (): T | null => (gone ? null : composed ? own : entry.get())

      // WHY there is no row, beside the row (`FJS-D695`). `null` from `get()` is
      // one answer for a 403 and a 404, and a screen that cannot tell them apart
      // can only say "it may not exist, or you may not have access to it". It
      // lives on the view rather than on `ready` because a view outlives its
      // first read: a refresh or a `changed` re-read can be refused later.
      let failure: RecordError | null = null
      const reasonOf = (e: unknown): RecordError => {
        const err    = e as { status?: unknown; kind?: unknown } | null
        const status = typeof err?.status === 'number' ? err.status : 0
        const kind   = typeof err?.kind === 'string' ? err.kind : status ? 'internal' : 'connection_failed'
        return { status, kind }
      }
      const fail = (e: unknown): void => { failure = reasonOf(e) }

      // A revoke sends no frame (`FJS-1738`), so a re-read the server answers
      // 404 for a row this view held is the only way the view learns the row
      // is no longer its reader's. That is `removed`'s answer, not "whatever
      // it last knew". Never on the first read: nothing was held, and gone
      // would keep a row created later off the screen.
      const refusedAsGone = (e: unknown, held: boolean): void => {
        if (!held || reasonOf(e).status !== 404) return
        gone = true
      }

      const readComposed = async (): Promise<T | null> => {
        if (running) { dirty = true; return running }
        const wasGone = gone
        let caller = this._identity
        let asked  = 0
        running = (async () => {
          try {
            do {
              dirty  = false
              caller = this._identity
              asked  = registry.tick()
              try {
                const row = ropts.load
                  ? await ropts.load()
                  : await svc.get(id as string | number)
                // Read for the previous caller, or before the row was removed.
                if (caller !== this._identity || asked < heard) continue
                heard = asked
                own = row ?? null
                if (own != null) gone = false
                failure = null
              } catch (e) {
                if (caller !== this._identity || asked < heard) continue
                // A refused or missing row is not a crash: this answers whatever
                // it last knew, exactly as the entry-backed path does, and says
                // why. A row that moved meanwhile is still read again.
                heard = asked
                fail(e)
                refusedAsGone(e, own != null)
              }
            } while (dirty)
          } finally {
            running = null
          }
          if (!wasGone || !gone) emit(value())
          return value()
        })()
        return running
      }

      const removed = (): void => {
        gone = true
        heard = registry.tick()
        failure = { status: 404, kind: 'not_found' }
        emit(null)
      }

      const offEntry = entry.watch((v) => {
        if (gone) {
          // Restored: a row written since the removal this view heard. An
          // overlay or an older answer moves the entry too, and is not one.
          if (v == null || entry._removed || entry._syncedAt <= heard) return
          if (!composed) { gone = false; failure = null }
        }
        // The row moved. In composed mode the pushed row is the row and not the
        // shape this screen is showing, so it is a signal to read again; a
        // removal is the `removed` handler's, below.
        if (composed) { if (v != null) void readComposed() ; return }
        emit(v)
      }, removed)
      const offGone = svc.on('removed', (raw: unknown) => {
        // The same key the entry is filed under: this view may have been asked
        // for by a URL, where the id is a string, about a row whose id is a
        // number.
        if (entryKey(unwrap(raw)?.[key]) !== entryKey(id)) return
        removed()
      })

      // A change with no record. `changed` is what a bulk write or a
      // `select: false` write announces and it carries a count, so nothing here
      // can tell whether this row was in it — which is the same position the
      // list is in, and it takes the same answer (`FJS-307`). Without it a
      // watched row goes stale under exactly the writes that say least.
      const offChanged = svc.on('changed', () => { if (!gone) void fetch() })

      // A reconnect is a gap this view cannot see into, and a revoke sent no
      // frame into it (`FJS-1740`). It re-reads as the list does, jittered for
      // the same herd (`FJS-701`); a read the server now refuses with a 404
      // ends the view.
      let reread: ReturnType<typeof setTimeout> | null = null
      const offReconnected = this.on('reconnected', () => {
        if (gone || reread) return
        reread = setTimeout(() => { reread = null; void fetch() }, Math.random() * 2000)
      })

      // The caller changed under an open view. The entry is already empty;
      // gone and the failure were answers to the previous caller (`FJS-3388`).
      const onIdentity = (): void => {
        gone = false
        failure = null
        if (composed) { own = null; emit(null) }
        void fetch()
      }
      this._identityViews.add(onIdentity)

      // `shared` is the cold first read only. A refresh asks for newer than
      // anything in flight, so it never joins one.
      const read = async (shared: boolean): Promise<T | null> => {
        if (composed) return readComposed()
        const wasGone = gone
        const caller  = this._identity
        const asked   = registry.tick()
        try {
          const row = ropts.load
            ? await ropts.load()
            // One in flight for a removed row was sent before the removal.
            : shared && !entry._removed
            ? await coldRead(entry, caller, () => svc.get(id as string | number))
            : await svc.get(id as string | number)
          // Asked as somebody else, or before something this view already heard.
          if (caller !== this._identity || asked < heard) return value()
          heard = asked
          failure = null
          if (row == null) return null
          // Before the write, which is what tells this view's subscribers.
          gone = false
          if (registry.write(model, row, key, asked)) return row
          if (wasGone) emit(value())
          return value()
        } catch (e) {
          if (caller !== this._identity || asked < heard) return value()
          heard = asked
          // A refused or missing row is not a crash here: the view answers
          // whatever it last knew, and the caller awaiting `ready` sees null
          // with `error()` saying why. Subscribers hear it too, since a push
          // cannot.
          fail(e)
          refusedAsGone(e, entry.get() != null)
          if (!wasGone) emit(value())
          return null
        }
      }
      const fetch = (): Promise<T | null> => read(false)

      return {
        id,
        // A composed read always runs: an entry another view filled holds the row
        // alone, which is not what this view answers.
        ready:     !composed && !gone && entry.get() != null ? Promise.resolve(entry.get()) : read(true),
        get:       value,
        error:     () => failure,
        subscribe: (fn) => {
          subs.add(fn)
          fn(value())
          return () => { subs.delete(fn) }
        },
        refresh:   fetch,
        // `watch` is itself the hold, so letting it go is what starts the TTL.
        release:   () => {
          offEntry(); offGone(); offChanged(); offReconnected()
          this._identityViews.delete(onIdentity)
          if (reread) clearTimeout(reread)
          reread = null
          subs.clear()
        },
      }
    }

    // ── A write that shows before it lands ─────────────────────────────────
    // The overlay sits on the row's entry, so every view of that row moves at
    // once — a list, a detail screen, a second list with a different filter —
    // and an intent that changes a sort key re-places the row in an ordered
    // list with nothing taught about it.
    //
    // What is stored is the INTENT and never the value it produced. It costs
    // nothing today and it is what a rebase would need: Replicache and Zero
    // replay pending mutations on top of each new server state, and a replay
    // needs something to replay.
    //
    // Settled against the MUTATION, not the row. A second writer patching the
    // same row while this is in flight moves the truth underneath — correctly,
    // the overlay still applies on top — and must not clear an intent nobody
    // has answered for yet.
    const mutate = async (
      id: unknown,
      intent: Partial<T> | null,
      run: () => Promise<T | null>
    ): Promise<T | null> => {
      const handle = registry.entry<T>(model, id).overlay(intent)
      try {
        const row = await run()
        if (intent === null) handle.gone()
        else handle.settle(row ?? null)
        return row ?? null
      } catch (err) {
        // Nothing to put back: the truth never moved, so dropping the intent
        // IS the rollback.
        handle.settle()
        throw err
      }
    }

    // ── Growing the window ─────────────────────────────────────────────────
    // A live list pages by growing, not by stepping: `limit` is the window and
    // this raises it (`FJS-D145`). It is a KEYSET scan — the server resumes
    // from the edge of what this list already has — so it cannot skip a row or
    // serve one twice the way an offset does under a list that is being
    // written to, which is the case this framework is best at and was worst for.
    //
    // Answers the rows it added, `[]` when there is nothing past the window.
    // The window's own query and directives are the last `load()`'s: growing is
    // not a chance to ask a different question, and one that wants a different
    // filter or a different order is a `load()`, because a cursor minted under
    // one ordering names no position in another.
    const more_ = async (): Promise<T[]> => {
      if (lastQuery === null) throw new Error(
        `[Junction] ${name}.more() before load() — a window has to be opened before it can grow.`)
      // A re-ask of this same window may be out. Its rows are this window's, so
      // the slice waits and grows what it answers.
      const samePage = (): boolean => issuedQuery === lastQuery && issuedParams === lastParams
      while (loading !== null && samePage()) await loading
      if (!endCursor || !more) return []

      // The same stamp a load() takes, so a load() during a more() — or a
      // second more() — supersedes this slice: it belongs to a window that is
      // gone, and appending it would put rows from one question into the
      // answer to another.
      //
      // A load() already out for a DIFFERENT question supersedes this slice from
      // the start. A stamp taken here would discard that load instead, and the
      // list kept the old query's rows. The slice is still asked for, so a loop
      // on `hasMore()` waits on the network rather than spinning.
      const superseded = loading !== null
      const stamp  = superseded ? issued : ++issued
      const asked  = registry.tick()
      const caller = this._identity
      inFlight++
      let res: Awaited<ReturnType<typeof svc.find>>
      try {
        res = await svc.find(lastQuery, { ...lastParams, after: endCursor })
      } catch (e) {
        landed()
        throw e
      }
      if (superseded || stamp !== issued || caller !== this._identity) { landed(); return res.data }

      const rows = res.data
      endCursor  = typeof res.endCursor === 'string' ? res.endCursor : null
      more       = res.hasMore === true
      ended      = res.hasMore === false
      // Appended, not placed: the server answered them in the window's own
      // order and they sort after everything already in it, which is what a
      // keyset scan means. `limit` grows with the window so the trim that
      // guards page 1 does not now cut off what was just fetched.
      if (rows.length) {
        if (limit !== null) limit += rows.length
        for (const row of rows) counted.add(entryKey(row[key]))
        tether.set([...tether.members(), ...rows], asked)
        replay(asked)
      }
      landed()
      return rows
    }

    const dispose = (): void => {
      disposed = true
      for (const off of offs.splice(0)) off()
      if (tick !== null) { clearTimeout(tick); tick = null }
      if (retry !== null) { clearTimeout(retry); retry = null }
      tether.release()
    }

    return { service: svc, tether, load, stale, record, mutate, more: more_, hasMore, total: () => total, dispose }
  }

  // ── HTTP request ─────────────────────────────────────────────────────

  async _request(
    method: string,
    path: string,
    body?: unknown,
    opts: {
      skipAuth?: boolean; header?: Record<string, string>; callHeaders?: Record<string, string>
      onFrame?: (frame: unknown) => void
    } = {}
  ): Promise<unknown> {
    if (this._relay) {
      throw new Error(
        `${method} ${path} cannot be relayed — this client hands its calls to the context holding the connection, ` +
        `and only a call the socket can frame crosses it. A file, a filtered bulk write, a findFirst and an /auth route ` +
        `travel as HTTP: make them where the connection is.`)
    }
    const url = this._url + path
    const fileUpload = body !== undefined && _hasFiles(body)

    // Don't set Content-Type for multipart — the browser sets it automatically
    // with the correct boundary. JSON requests always get application/json.
    const headers: Record<string, string> = fileUpload
      ? {}
      : { 'Content-Type': 'application/json' }

    if (this.token && !opts.skipAuth) {
      headers['Authorization'] = `Bearer ${this.token}`
    }
    Object.assign(headers, opts.callHeaders ?? this.callHeaders())
    if (opts.header) {
      Object.assign(headers, opts.header)
    }
    // Only a method declared stream: true answers in frames; every other
    // answers JSON whatever this says.
    if (opts.onFrame) headers['Accept'] = 'application/json, text/event-stream'

    // File values → multipart/form-data so they cross the wire correctly.
    // JSON.stringify({ avatar: File }) silently drops the file — FormData doesn't.
    const fetchBody =
      body === undefined
        ? undefined
        : fileUpload
        ? _toFormData(body as Record<string, unknown>)
        : JSON.stringify(body)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this._timeout)
    // A 401 for a token since replaced says nothing about the session held now.
    const sentToken = this.token

    try {
      const res = await fetch(url, {
        method,
        headers,
        body: fetchBody,
        signal: controller.signal,
        ...this._credentialsInit()
      })

      clearTimeout(timer)

      this._noteServerBuild(res.headers.get(BUILD_HEADER))
      this._noteCredential(res.headers.get(CREDENTIAL_HEADER))

      if (opts.onFrame && res.ok && res.body && /^text\/event-stream/i.test(res.headers.get('content-type') ?? ''))
        return await _readFrames(res.body, opts.onFrame)

      const text = await res.text()
      let data: unknown
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        data = text
      }

      if (res.status === 401) {
        // `unauthorized` means the credential this client holds is not a session,
        // and every listener answers it by signing the person out. A `skipAuth`
        // request presented no credential — it is a sign-in, a code, a register —
        // so its 401 is about what was typed, and emitting would close a code box
        // whose ticket is still good (FJS-1088).
        if (!opts.skipAuth && this.token === sentToken) this.emit('unauthorized')
        // The server's own sentence, so a sign-in page can say "wrong email or
        // password" without re-mapping the status.
        throw refusal(data, 401, 'Unauthorized')
      }

      if (!res.ok) throw refusal(data, res.status, `HTTP ${res.status}`)

      return data
    } catch (err: unknown) {
      clearTimeout(timer)
      if ((err as Error).name === 'AbortError') {
        throw Object.assign(new Error(`Request timed out: ${method} ${path}`), { status: 408 })
      }
      throw err
    }
  }

  /**
   * A raw route, with this client's credentials: the `Response` as it came.
   *
   * A raw route is how a server hands over a file — a PDF, a CSV, an `@@export`
   * stream — and a link cannot carry a bearer token. Every call here sends one;
   * this is the one way for a page to reach a raw route with the same identity,
   * workspace and call headers, rather than reading `client.token` into a
   * hand-built `fetch` that the next change to how a call is authenticated
   * leaves behind.
   *
   * `path` is the route as the server registered it, so the api prefix is
   * added here: `client.fetch('/exports/orders')` for `app.get('/exports/…')`.
   * A failure throws what a call throws, so a caller reads a body only from
   * a response that is a file.
   */
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    if (this._relay) {
      throw new Error(`${path} cannot be relayed — a raw route is HTTP, and this client's connection is held elsewhere. Fetch it where the connection is.`)
    }
    const headers = new Headers(init.headers)
    const sentToken = this.token
    if (sentToken && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${sentToken}`)
    for (const [k, v] of Object.entries(this.callHeaders())) if (!headers.has(k)) headers.set(k, v)

    const res = await fetch(this._url + this._apiPrefix + path, { ...this._credentialsInit(), ...init, headers })
    this._noteServerBuild(res.headers.get(BUILD_HEADER))
    this._noteCredential(res.headers.get(CREDENTIAL_HEADER))
    if (res.ok) return res

    const text = await res.text()
    let data: unknown
    try { data = text ? JSON.parse(text) : null } catch { data = text }
    if (res.status === 401 && this.token === sentToken) this.emit('unauthorized')
    throw refusal(data, res.status, `HTTP ${res.status}`)
  }

  // ── WebSocket ────────────────────────────────────────────────────────

  connect(): void {
    if (this._relay) return // the holder owns the socket
    if (this._ws && this._ws.readyState < 2) return // already open or connecting
    this._openWs()
  }

  /**
   * A frame the connection delivered — `connected`, or a push `event`.
   *
   * The socket's own handler calls this for both, and a relayed client is fed
   * through it by whoever holds the connection, so the two cannot answer one
   * frame differently. A `connected` after the first is a reconnect and emits
   * `reconnected`, which is what reloads a live list across the gap.
   */
  receive(msg: Record<string, unknown>): void {
    if (msg.type === 'connected') {
      this._noteConnected(msg)
      return
    }
    if (msg.type !== 'event') return

    // Format: { type: 'event', event: 'servers patched', data: {...} }
    const eventName = msg.event as string
    const data = msg.data
    this.emit('event', eventName, data)

    const parts = typeof eventName === 'string' ? eventName.split(' ') : []
    if (parts.length === 2) {
      const [serviceName, method] = parts
      this._services.get(serviceName)?._receive(method, data)
    }
  }

  /**
   * Make a call another client relayed here, on whichever transport this one
   * has — the socket when it is up, HTTP when it is not.
   */
  forward(call: RelayedCall): Promise<unknown> {
    // The page is answered once, so a stream's frames have nowhere to go. The
    // method has already run by the first one, and refusing then would throw its
    // answer away and invite a second run.
    let warned = false
    return this._wsCall(
      call.service, call.method, call.id ?? null, call.data ?? null, call.query ?? null, call.opts,
      () => {
        if (warned) return
        warned = true
        console.warn(`[junction client] ${call.service}.${call.method} streams, and a relayed call carries only its ` +
          'answer: the frames are dropped. Call it where the connection is to read them.')
      }
    )
  }

  disconnect(): void {
    this._disconnect()
  }

  private _openWs(): void {
    // A backoff still pending would open a second socket over this one, and
    // every event would arrive twice.
    clearTimeout(this._reconnectTimer ?? undefined)
    this._reconnectTimer = null
    this._intentionalClose = false
    // `new WebSocket` resolves a relative address against the page's path, not
    // its origin as fetch does with a leading slash.
    const absolute = /^https?:/.test(this._url) || typeof location === 'undefined'
      ? this._url
      : new URL(this._url || '/', location.origin).href.replace(/\/$/, '')
    const proto = absolute.startsWith('https') ? 'wss' : 'ws'
    const host = absolute.replace(/^https?/, '')
    // The token rides the subprotocol list, never the URL a log records (`FJS-D486`).
    const token = this.token
    if (token && !WS_TOKEN_SAFE.test(token)) {
      throw new Error('This session token cannot open a socket: a WebSocket subprotocol carries only RFC 7230 token characters, and it has others')
    }
    const search = new URLSearchParams(this._socketQuery).toString()
    const ws = new WebSocket(`${proto}${host}/ws${search ? `?${search}` : ''}`, token ? [WS_PROTOCOL, WS_BEARER + token] : [WS_PROTOCOL])
    this._ws = ws
    if (!this._visibilityBound && typeof document !== 'undefined') {
      this._visibilityBound = true
      document.addEventListener('visibilitychange', () => this._visibilitySend())
    }

    ws.onopen = () => {
      // TCP/WS handshake complete, but the server's open handler is still running
      // (it awaits verifySession + registers the connection in connMap).
      // Don't set _wsReady yet — wait for the server's 'connected' message so
      // service calls don't fire before auth is resolved on the server side.
      this._reconnectAttempts = 0
      this.connected          = true
    }

    ws.onclose = (e) => {
      // If a newer socket has already been opened, this is a stale close event.
      // Don't touch shared state or schedule a reconnect — the new socket owns everything now.
      if (this._ws !== null && this._ws !== ws) return

      this._wsReady = false
      this._ws = null
      this.connected = false
      this._noteDisconnected()
      this.emit('disconnect', e.code)

      // The server's close names its reason (1009 frame_too_large, 1008 for a
      // crossed bound); a bare 'WebSocket closed' reads as the network.
      const closed = e.reason ? `WebSocket closed: ${e.reason} (${e.code})` : 'WebSocket closed'
      this._failCalls(closed, { closeCode: e.code, closeReason: e.reason || null })

      if (this._intentionalClose) return
      if (e.code === 4001) {
        // auth failed — don't reconnect
        this.emit('unauthorized')
        return
      }

      // Exponential backoff reconnect
      const delay = Math.min(
        this._reconnectDelay * Math.pow(1.5, this._reconnectAttempts),
        this._reconnectMax
      )
      this._reconnectAttempts++
      this.emit('reconnecting', { attempt: this._reconnectAttempts, delay })
      this._reconnectTimer = setTimeout(() => this._openWs(), delay)
    }

    ws.onerror = () => {
      this.emit('error', new Error('WebSocket error'))
    }

    ws.onmessage = (e) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(String(e.data))
      } catch {
        return
      }

      const type = msg.type as string

      // ── Server ready, and push events ─────────────────────────────
      // `connected` is sent at the end of _wsOpen, after verifySession and
      // connMap registration are complete. Only then is it safe to send
      // service calls — the server has the auth context for this socket.
      if (type === 'connected' || type === 'event') {
        this.receive(msg)
        return
      }

      // ── Keepalive ─────────────────────────────────────────────────
      // The SERVER drives liveness (transport/channels.ts): it pings an idle
      // socket and evicts one that has said nothing. Answering here rather
      // than from a timer is what keeps a backgrounded tab connected —
      // browsers throttle timers to ~1/min in a hidden tab, which is slower
      // than any eviction window, but a message handler is not throttled.
      if (type === 'ping') {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'pong' }))
        return
      }
      if (type === 'pong') return

      // ── Auth error ────────────────────────────────────────────────
      if (type === 'error' && msg.code === 401) {
        this.emit('unauthorized')
        return
      }

      // ── Refused frame ─────────────────────────────────────────────
      // The server names the call it refused (`invalid_id`), and a call nobody
      // answers is a 408 after the whole timeout. A refusal with no id was
      // about no call, so there is nothing to settle.
      if (type === 'protocol_error' && msg.id != null) {
        const pending = this._wsCallMap.get(String(msg.id))
        if (pending) {
          this._wsCallMap.delete(String(msg.id))
          const err = msg.error as Record<string, unknown> | undefined
          pending.reject(
            Object.assign(new Error(String(err?.message ?? 'Frame refused')), { status: 400, data: err })
          )
        }
        return
      }

      if (type === 'service_frame') {
        this._wsCallMap.get(String(msg.id))?.frame?.(msg.frame)
        return
      }

      // ── WS service call response ──────────────────────────────────
      if (type === 'service_result' || type === 'service_error') {
        const id = msg.id as string
        const pending = this._wsCallMap.get(id)
        if (pending) {
          this._wsCallMap.delete(id)
          if (type === 'service_result') {
            pending.resolve(msg.result)
          } else {
            // The socket is the default transport, so the error a form sees
            // in production is this one: read by the reader HTTP uses.
            const body = msg.error as Record<string, unknown> | null
            pending.reject(refusal(body, typeof body?.status === 'number' ? body.status : 500, 'Service error'))
          }
        }
        return
      }
    }
  }

  private _disconnect(): void {
    this._intentionalClose = true
    clearTimeout(this._reconnectTimer ?? undefined)
    this._ws?.close()
    this._ws = null
    this._wsReady = false
    this.connected = false
    // The close event of a socket already replaced is ignored, so a call sent
    // on it would otherwise wait out its whole timeout.
    this._failCalls('WebSocket closed')
  }

  private _failCalls(message: string, extra: Record<string, unknown> = {}): void {
    for (const [, { reject }] of this._wsCallMap) reject(Object.assign(new Error(message), extra))
    this._wsCallMap.clear()
  }

  // ── WS service call ──────────────────────────────────────────────────
  // Calls a service method over the socket. Falls back to HTTP if socket
  // is not connected.

  _wsCall(
    service: string,
    method: string,
    id: string | number | null,
    data: Record<string, unknown> | null,
    query?: Record<string, unknown> | null,
    opts?: CallOptions,
    onFrame?: (frame: unknown) => void
  ): Promise<unknown> {
    if (this._relay) {
      // The holder sends its own call headers unless the call states them, so
      // this client's travel in the options as they would have in the frame.
      const callHeaders = opts?.callHeaders ?? this.callHeaders()
      const carried = Object.keys(callHeaders).length ? { ...opts, callHeaders } : opts
      return this._relay({ service, method, id, data, query: query ?? null, ...(carried ? { opts: carried } : {}) })
    }
    // Fall back to HTTP if WS is not ready
    if (!this._wsReady || !this._ws) {
      return this._httpFallback(service, method, id, data, query ?? null, opts, onFrame)
    }

    return new Promise((resolve, reject) => {
      const callId = String(++this._wsCallSeq)

      const expire = () => {
        this._wsCallMap.delete(callId)
        reject(
          Object.assign(new Error(`WS call timed out: ${service}.${method}`), { status: 408 })
        )
      }
      let timer = setTimeout(expire, this._timeout)

      this._wsCallMap.set(callId, {
        // The timeout is for a call that went silent, and a frame is not silence.
        ...(onFrame ? { frame: (f: unknown) => { clearTimeout(timer); timer = setTimeout(expire, this._timeout); onFrame(f) } } : {}),
        resolve: (v: unknown) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e: unknown) => {
          clearTimeout(timer)
          reject(e)
        }
      })

      // Extras ride `meta` — that is the field WSMessage declares and the only
      // one the server reads. This used to send `params`, which the server
      // never looked at, so ctx.id was always null and every patch/remove was
      // treated as a bulk operation.
      const meta: Record<string, unknown> = {}
      if (id != null)                                meta.id    = id
      if (query && Object.keys(query).length > 0)    meta.query = query

      // Per-call headers travel per CALL, not per connection.
      //
      // Over HTTP they are ordinary headers. Over the socket there is no
      // per-call header — the server sees only the headers of the UPGRADE
      // request — so without this anything the app varies per call silently
      // disappears the moment the socket connects. An app that scopes by
      // header then works until the connection comes up and breaks with a
      // refusal that points at the app rather than at the transport that
      // dropped the value.
      //
      // The identity is NOT among these: it stays with the connection,
      // authenticated at upgrade. The server merges only the names the app
      // declared in `http.callHeaders`, so a frame naming Authorization
      // changes nothing.
      // The per-call key goes in with them, and the server takes it whether or
      // not the app declared any call headers: `idempotency-key` is one of
      // Junction's own protocol headers, always mergeable.
      const extraHeaders = {
        ...(opts?.callHeaders ?? this.callHeaders()),
        ...(opts?.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {}),
        ..._madeAtHeaders(opts),
      }
      if (Object.keys(extraHeaders).length > 0)      meta.headers = extraHeaders
      // No envelope here: a frame already has a slot for what describes a call
      // rather than being part of it, which is the thing HTTP lacks.
      if (opts?.base)                                meta.base    = opts.base

      this._ws!.send(
        JSON.stringify({
          type: 'service_call',
          id: callId,
          service,
          method,
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
          ...(data != null ? { data } : {})
        })
      )
    })
  }

  private _httpFallback(
    service: string,
    method: string,
    id: string | number | null,
    data: Record<string, unknown> | null,
    query: Record<string, unknown> | null = null,
    opts?: CallOptions,
    onFrame?: (frame: unknown) => void
  ): Promise<unknown> {
    const svc = this.service(service)
    switch (method) {
      case 'find':
        // Thread the caller's query through — previously the fallback
        // fetched the entire unfiltered collection.
        return svc.find(query ?? undefined, undefined, opts)
      case 'get':
        // Same thread-through as find above. The frame's query holds the
        // directives ($populate, $select) already in WIRE spelling, so it is
        // forwarded verbatim rather than parsed back and re-emitted.
        return svc.get(id!, undefined, query ?? undefined, opts)
      case 'create':
        return svc.create(data ?? {}, undefined, opts, query ?? undefined)
      case 'patch':
        return svc.patch(id!, data ?? {}, undefined, opts, query ?? undefined)
      case 'remove':
        return svc.remove(id!, undefined, opts, query ?? undefined)
      case 'restore':
        return svc.restore(id!, undefined, opts, query ?? undefined)
      default:
        // Anything else is a custom method, and invoke() is the HTTP form of
        // one. This used to call svc.call(), which is _wsCall() — and _wsCall
        // routes here when the socket is down, so a custom method with no
        // connection recursed between the two forever. Async recursion, so no
        // stack overflow to tell you: the call simply never settled.
        return svc._invoke(method, id!, data, query ?? undefined, opts, onFrame ?? (() => {}))
    }
  }

  // ── Heartbeat ────────────────────────────────────────────────────────

  // Optional. The server pings an idle socket and any frame answers it, so a
  // client that does nothing still holds its connection. This is for a client
  // whose server predates that, or one that wants a shorter leash; the
  // interval must be well under the server's heartbeatTimeout (40s).
  startHeartbeat(intervalMs = 15_000): () => void {
    const timer = setInterval(() => {
      if (this._wsReady && this._ws) {
        this._ws.send(JSON.stringify({ type: 'ping' }))
      }
    }, intervalMs)
    return () => clearInterval(timer)
  }

  // ── Convenience: check if Hub needs first-run setup ──────────────────

  async needsSetup(): Promise<boolean> {
    try {
      const r = (await this._request('GET', `${this._apiPrefix}/setup/probe`, undefined, {
        skipAuth: true
      })) as { needs_setup: boolean }
      return r.needs_setup
    } catch {
      return false
    }
  }
}

// ─── Factory ─────────────────────────────────────────────────────────────

export function createJunctionClient(opts: JunctionClientOptions = {}): JunctionClient {
  return new JunctionClient(opts)
}

// ─── Helpers ─────────────────────────────────────────────────────────────

// Normalize a URL prefix to '' or '/segment[/segment…]'.
//
// This is deliberately the same transform registerServiceRoutes() applies to
// `apiPrefix` server-side (core/app.ts): strip any surrounding slashes, re-add
// a single leading one. So 'api', '/api', '/api/' and 'api/' all reach the same
// place the server put the route, and '' stays '' — Junction's default, which
// registers services at /{service}.
function _normalizePrefix(value: string | undefined, fallback: string): string {
  const raw = value ?? fallback
  const stripped = raw.replace(/^\/|\/$/g, '')
  return stripped ? `/${stripped}` : ''
}

// Flatten QueryDirectives into the wire query shape the server expects on
// ctx.query — same keys the HTTP query string uses ($limit, $offset,
// $orderBy, $select + raw filters). Used for the WebSocket path.
/**
 * Every directive → its `$` name on the wire.
 *
 * One table, read by both builders. The client prefers the socket whenever one
 * is up, so a directive emitted on one path only is a difference nothing can
 * see from the call site — `$populate` was exactly that once.
 *
 * **The table is `@frontierjs/toolbelt/directives`, the same one the bridge
 * strips by**, rather than the field-by-field copy that used to sit here.
 * `parseDirectives` and `directiveParams` are one row each, so a Data-realm
 * feature that grows a per-call option cannot arrive wired in one direction
 * (Invariant 10, `FJS-306`). Values stay in their own types: a structure
 * travels AS a structure, because `encodeQueryString` and the transport's
 * parser are inverses by construction (`FJS-D125`) and a JSON string is not —
 * the reader takes `$orderBy` as-is, so `[{"sortOrder":"asc"}]` arrived as
 * text, was split on commas and refused as a column name, making every
 * non-string orderBy from this client a 400 (`FJS-962`).
 */
function directiveParams(d: QueryDirectives | null | undefined): Record<string, unknown> {
  return toDirectiveParams(d)
}

function buildWsQuery(
  query: Record<string, unknown> | null | undefined,
  d: QueryDirectives | null | undefined,
): Record<string, unknown> {
  const q: Record<string, unknown> = { ...(query ?? {}) }
  for (const [key, value] of Object.entries(directiveParams(d))) q[key] = value
  return q
}

/** A filter map → `?a=1&b=2`, or '' when there is nothing to say. Same encoder
 *  as `buildQueryString`, so a filter means the same thing on every path out. */
function _plainQuery(query?: Record<string, unknown> | null): string {
  return encodeQueryString(query ?? {})
}

/**
 * A filter map + directives → the search string.
 *
 * **The socket was always the correct half and HTTP was the broken one.**
 * `buildWsQuery` spreads the filters into a JSON frame, so `{ live: true }`
 * arrives as a boolean and `{ id: { in: [1,2] } }` as an object. This side used
 * to `String()` every scalar and `JSON.stringify` every container, and nothing
 * on the far side turned either back — so the same call answered rows over the
 * socket and nothing over HTTP, which is what an app sees the moment a
 * connection drops and the client falls back. `null` was dropped outright, so
 * *where the column is null* asked for every row instead.
 *
 * `@frontierjs/toolbelt/query` is the encoder and Junction's own transport is
 * the decoder, so the two are inverses by construction (`FJS-D125`).
 */
function buildQueryString(
  query?: Record<string, unknown> | null,
  d?: QueryDirectives | null,
  extra?: Record<string, unknown>,
): string {
  // Directives are already scalars with a known parse on the other side, and
  // `extra` is transport-only text ($first, $wrap) — neither is a filter, so
  // neither goes through the quoting rule.
  const merged: Record<string, unknown> = {
    ...(query ?? {}),
    ...directiveParams(d),
    ...(extra ?? {}),
  }
  return encodeQueryString(merged)
}

// ─── Tether<T> ────────────────────────────────────────────────────────────
// The rows one query answers, kept in sync by pushes. Holds the current list and
// notifies subscribers on every change.
//
// Compatible with any reactive system:
//   Svelte:  leadsTether.subscribe(v => leads = v)
//   Plain:   leadsTether.subscribe(list => render(list))

export interface TetherBinding {
  registry: EntryRegistry
  model:    string
  idField:  string
  /** A confirmed removal of a held row, for an owner that keeps a count. */
  onGone?:  (id: unknown) => void
}

/**
 * An ordered list, and — once bound — a VIEW over entries rather than a copy of
 * rows (`FJS-D138`).
 *
 * Bound, the list holds ids and the values come from the registry, so a row
 * this list has never heard about being patched somewhere else still reaches
 * it, and two views of one row cannot disagree. `get()` still answers
 * materialized rows, which is what sierra's `tethered()` subscribes to.
 *
 * UNBOUND it is what it always was — rows, held here, no registry — and that
 * is not a compatibility shim: a `Tether` is constructible on its own and the
 * standalone behavior is what the membership and placement rules were written
 * and tested against.
 */
export class Tether<T extends Record<string, unknown> = Record<string, unknown>> {
  private _rows: T[]
  private _ids:  unknown[] = []
  private _bind: TetherBinding | null = null
  private _subs: Set<(data: T[]) => void> = new Set()

  // Held so an entry written by ANOTHER view refreshes this list. Released as
  // soon as an id leaves, which is what lets the entry's TTL start running.
  private _watches: Map<unknown, () => void> = new Map()
  // Materialized rows, rebuilt on demand. Cached so repeated get() calls answer
  // the same array — a Mesa signal compares what it is handed.
  private _cache: T[] | null = null
  // An entry write during _replace would otherwise re-enter notify while the list
  // is still being assembled.
  private _syncing = false

  constructor(initial: T[] = []) {
    this._rows = initial
  }

  /**
   * Point this list at a registry. Everything it already holds is written
   * through, so binding after a load is not a data loss.
   */
  bind(binding: TetherBinding): void {
    if (this._bind) return
    this._bind = binding
    const rows = this._rows
    this._rows = []
    this._replace(rows, false)
  }

  /** Current snapshot — safe to call outside a reactive context. */
  get(): T[] {
    if (!this._bind) return this._rows
    if (this._cache) return this._cache
    const out: T[] = []
    for (const id of this._ids) {
      const v = this._bind.registry.peek(this._bind.model, id)?.get() as T | null | undefined
      if (v != null) out.push(v)
    }
    this._cache = out
    return out
  }

  /**
   * Every row this list holds, including one an unconfirmed removal is hiding
   * from `get()`, which is shown here as last synced. Membership and window
   * arithmetic read this: a list built from `get()` forgets a hidden row, and a
   * refused removal then has nowhere to put it back.
   */
  members(): T[] {
    if (!this._bind) return this._rows
    const out: T[] = []
    for (const id of this._ids) {
      const entry = this._bind.registry.peek(this._bind.model, id)
      const v = (entry?.get() ?? entry?.committed()) as T | null | undefined
      if (v != null) out.push(v)
    }
    return out
  }

  /** Subscribe to changes. Emits current value immediately. Returns unsubscribe fn. */
  subscribe(fn: (data: T[]) => void): () => void {
    this._subs.add(fn)
    fn(this.get())
    return () => this._subs.delete(fn)
  }

  /**
   * Let go of the registry and keep the rows as they are now. A list still
   * watching its entries after its view is gone moves on every push and holds
   * each row past the TTL.
   */
  release(): void {
    if (!this._bind) return
    this._rows = this.get()
    this._bind = null
    this._ids  = []
    this._cache = null
    for (const off of this._watches.values()) off()
    this._watches.clear()
  }

  /**
   * Replace the entire list. `asked` is the registry's `tick()` from when a read
   * was sent, so a row already held newer than the answer keeps its value.
   */
  set(data: T[], asked?: number): void {
    this._replace(data, true, asked)
  }

  /**
   * Upsert a single record by id field.
   *
   * A record with no id is REFUSED. `findIndex` on `undefined` matches nothing,
   * so an id-less payload used to be appended as a phantom row — a heartbeat
   * answering `{ ok, server_id, status }` put junk in every subscriber's list
   * and nothing said so (`FJS-020`). The server now announces the row instead,
   * but this is the last line before a tether: a payload from `channel.send()`
   * never passed through that check at all.
   */
  upsert(record: T, idField = 'id'): void {
    if (!_hasId(record, idField)) { _warnNoId(idField); return }
    const rows = this.members()
    const idx  = rows.findIndex((r) => r[idField] === record[idField])
    this._replace(
      idx === -1
        ? [...rows, record]
        : [...rows.slice(0, idx), record, ...rows.slice(idx + 1)]
    )
  }

  /**
   * Put a record at the position `cmp` gives it, moving it if it was already
   * here — a patch can change a sort key, and leaving the row where it was is
   * as wrong as never adding it.
   *
   * `max` trims the tail afterwards. That is only correct for an ORDERED list,
   * where the row pushed off the end genuinely belongs to the next page, so the
   * caller decides; this does what it is told, in one notification.
   */
  place(
    record: T,
    idField = 'id',
    cmp: (a: T, b: T) => number,
    max?: number
  ): void {
    if (!_hasId(record, idField)) { _warnNoId(idField); return }
    const rest = this.members().filter((r) => r[idField] !== record[idField])
    let at = rest.findIndex((r) => cmp(record, r) < 0)
    if (at === -1) at = rest.length
    rest.splice(at, 0, record)
    this._replace(max !== undefined && rest.length > max ? rest.slice(0, max) : rest)
  }

  /** Remove a record by its id value. */
  remove(id: unknown, idField = 'id'): void {
    this._replace(this.members().filter((r) => r[idField] !== id))
  }

  // ── The one write ──────────────────────────────────────────────────────────
  // Every mutator above works on a materialized array and hands the result
  // here, so the membership and placement rules are the same lines they were
  // before entries existed and only the ends changed.
  private _replace(rows: T[], notify = true, asked?: number): void {
    if (!this._bind) {
      this._rows = rows
      if (notify) this._notify()
      return
    }
    const { registry, model, idField } = this._bind
    this._syncing = true
    try {
      const ids: unknown[] = []
      const keep = new Set<unknown>()
      // Every row keyless is a different mistake from some rows keyless: the
      // second is a `select` that dropped the key, the first is a resource bound
      // to something that has no key at all. Said once, because the alternative
      // is a screen that renders nothing while `load()` reports success.
      if (rows.length && !rows.some(r => _hasId(r, idField)))
        _warnKeyless(this._bind!.model, idField, rows.length)
      for (const row of rows) {
        if (!_hasId(row, idField)) continue
        // A list is a set of ids in an order, so one row cannot be in it twice.
        // Growing a window is where this shows: the server resumes from the
        // edge, but a row can arrive on the socket in between and be in both
        // the list and the slice. First occurrence wins — that is where the
        // list already had it.
        if (keep.has(row[idField])) continue
        // Only rows that came from OUTSIDE become truth. Every mutator here
        // works on a materialized array, so most of what arrives is this
        // tether's own view of an entry — and once an entry carries an unconfirmed
        // mutation, writing that view back would commit the optimistic value as
        // if the server had sent it. Reference is the test: an entry answers the
        // same folded object until something changes it.
        const entry = registry.entry(model, row[idField])
        if (entry.get() !== row) entry._write(row, asked)
        ids.push(row[idField])
        keep.add(row[idField])
      }
      for (const [id, release] of [...this._watches]) {
        if (keep.has(id)) continue
        release()
        this._watches.delete(id)
      }
      for (const id of keep) {
        if (this._watches.has(id)) continue
        this._watches.set(id, registry.entry(model, id).watch(
          () => this._entryMoved(),
          () => this._entryGone(id)))
      }
      this._ids  = ids
      this._cache = null
    } finally {
      this._syncing = false
    }
    if (notify) this._notify()
  }

  private _entryMoved(): void {
    this._cache = null
    if (this._syncing) return
    this._notify()
  }

  private _entryGone(id: unknown): void {
    const { onGone, idField } = this._bind!
    if (onGone) onGone(id)
    else this.remove(id, idField)
  }

  private _notify(): void {
    const data = this.get()
    for (const fn of this._subs) fn(data)
  }
}

/**
 * Said once per model, and only for the shape that is a wiring mistake rather
 * than a partial read: a bound tether handed a set where NOT ONE row carries the
 * key. It renders as an empty screen while `load()` answers a count, which is
 * the failure mode with no error attached to it (`FJS-998`).
 */
const _keylessWarned = new Set<string>()
function _warnKeyless(model: string, idField: string, count: number): void {
  if (_keylessWarned.has(model)) return
  _keylessWarned.add(model)
  console.warn(
    `[junction] resource '${model}' received ${count} row(s) and none carries '${idField}', ` +
    `so the tether kept none of them. A projection (a \`view\`) declares no key — ` +
    `pass idField: null to hold it as a plain list.`)
}

function _hasId(record: unknown, idField: string): boolean {
  return record != null && (record as Record<string, unknown>)[idField] != null
}

function _warnNoId(idField: string): void {
  console.warn(
    `[Junction] ignored an update with no ${idField} — it cannot be matched to a row. ` +
    `An announcement carries the record it is about: a custom method whose answer is a report ` +
    `names the row to announce with $.dispatch = row, or announces nothing with $.dispatch = false.`
  )
}

// ─── Stale ───────────────────────────────────────────────────────────────────
// How many changes this list could not account for.
//
// A live list can answer *is this row in the query* and *where does it go*; it
// cannot answer *which row from page 2 slides up now*, or *does this new row
// belong on page 1 at all* — those need the server. Guessing produces a list
// that is quietly wrong past the fold, which is the failure the whole live path
// exists to avoid, so the count is surfaced instead and a view renders it:
//
//   const { tether, stale, load } = client.resource('orders')
//   stale.subscribe(n => { banner.hidden = n === 0; banner.textContent = `${n} new — refresh` })
//   refresh.onclick = () => load(query, params)   // clears it
//
// Same `{ get, subscribe }` shape as Tether, so anything that bridges one to a
// UI signal bridges this one unchanged.

export class Stale {
  private _n = 0
  private _subs: Set<(n: number) => void> = new Set()

  get(): number { return this._n }

  subscribe(fn: (n: number) => void): () => void {
    this._subs.add(fn)
    fn(this._n)
    return () => this._subs.delete(fn)
  }

  bump(by = 1): void {
    this._n += by
    this._notify()
  }

  reset(): void {
    if (this._n === 0) return
    this._n = 0
    this._notify()
  }

  private _notify(): void {
    for (const fn of this._subs) fn(this._n)
  }
}

export interface ResourceOptions<T extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * The column a row is keyed by, default `'id'`. `null` says the rows have no
   * identity — a projection, held as the list arrives, with no per-row push.
   */
  idField?: string | null

  /**
   * Does this pushed record belong in what the last `load()` asked for?
   *
   * `true` → upsert, `false` → take it out of the list, `null` → cannot be
   * decided from the record alone, so the tether reloads instead of guessing.
   * Without one every event is applied, which is the pre-`FJS-011` behavior.
   *
   * Sierra supplies `matchesQuery(fields, …)` from the model's own schema; this
   * package holds no schema, which is why the decision is passed in.
   */
  match?: (
    record: T,
    query: Record<string, unknown>,
    params: QueryDirectives
  ) => boolean | null

  /**
   * Which MODEL these rows are, so two services over one model share entries.
   *
   * Junction holds no schema, so it cannot derive this — the same reason
   * `match` is passed in. Absent, the service name is used, which keeps a
   * junction-only caller working and is wrong only in the case sierra covers
   * (`FJS-D138`).
   */
  model?: string

  /**
   * When does this record leave the query by the clock alone — epoch ms, or
   * `null` for never? The tether drops it then, since no frame will (`FJS-1274`).
   *
   * Sierra supplies `leavesAt(x-effective, …)` from the model's own schema, for
   * `match`'s reason: this package holds no schema.
   */
  until?: (record: T, params: QueryDirectives) => number | null

  /**
   * Column → its `@collate` (`nocase`, `rtrim`), or `numeric` for a `@big`
   * column, for the order a pushed row is placed in. Absent, every column is
   * BINARY and a `@collate(nocase)` list re-sorts wrong when a write lands.
   *
   * Sierra supplies it from the model's `x-collate` and `x-big`, for `match`'s reason: this
   * package holds no schema.
   */
  collations?: Record<string, string>
}

export interface ResourceResult<T extends Record<string, unknown> = Record<string, unknown>> {
  /** ServiceProxy for CRUD calls — the same row the tether holds */
  service: ServiceProxy<T>
  /** Reactive tether — auto-synced via real-time WS events */
  tether: Tether<T>
  /** Fetch current list from the server and populate the tether */
  load: (query?: Record<string, unknown>, params?: QueryDirectives) => Promise<T[]>
  /**
   * Changes the list could not account for on its own — a row that may belong
   * on an earlier page, a gap left where a row was removed from a full one.
   * `0` means the list is as current as a push can make it. Cleared by `load()`.
   */
  stale: Stale
  /**
   * One row, live — a VIEW of one, running the same path a list does.
   *
   * `service.get(id)` answers a plain object no announcement can reach, which
   * is why every detail screen in this repo went stale the moment somebody
   * else wrote the row (`FJS-518`). This subscribes to the row's entry instead,
   * fetching it if nothing has read it yet, so a push moves the screen.
   *
   *   const row = orders.record(id)
   *   row.subscribe(o => render(o))
   *   await row.ready          // the first read, if you need to wait for it
   *
   * `service.get(id)` stays raw and stays dead, exactly as `service.find()`
   * stays raw and does not touch the tether.
   */
  record: (id: unknown, opts?: RecordOptions<T>) => RecordResult<T>
  /**
   * Show a write before it lands, and take it back if it does not.
   *
   *   await orders.mutate(id, { status: 'paid' }, () => orders.service.invoke('pay', id))
   *
   * `intent` is a partial applied over the row, or `null` to say the row is
   * going. Every view of that row moves at once, and a throw puts it back —
   * the truth never moved, so dropping the intent IS the rollback.
   */
  mutate: (
    id: unknown,
    intent: Partial<T> | null,
    run: () => Promise<T | null>
  ) => Promise<T | null>
  /**
   * Grow the window — the live list's answer to paging (`FJS-D145`).
   *
   * A keyset scan resuming from the edge of what this list already holds, so
   * it cannot skip a row or serve one twice the way an offset does under a
   * list that is being written to. Answers the rows it added, `[]` when there
   * is nothing past the window. Growing is not a chance to ask a different
   * question: the query and the directives are the last `load()`'s.
   */
  more: () => Promise<T[]>
  /** Is there anything past the window? */
  hasMore: () => boolean
  /**
   * Stop listening. A resource made for one view — a list over its own filter —
   * is let go of with the view, or its handlers stay on the client for the life
   * of the tab. The tether keeps what it holds and stops moving.
   */
  dispose: () => void
  /**
   * How many rows the query matches, as of the last `load()` and kept in step
   * with the tether. Null before any answer, and when the service reported none.
   */
  total: () => number | null
}

export interface RecordOptions<T extends Record<string, unknown> = Record<string, unknown>> {
  /**
   * How to read the row when nothing has read it yet. Default `service.get`.
   *
   * Sierra passes its own `_call('get', id)` so the resource's hooks, its
   * coercion and the `@version` it must hand back on the next patch all come
   * from the same place a `load()` gets them. Junction keeps the rule about
   * WHEN to read — a row a list already put in the entry is not read again.
   */
  load?: () => Promise<T | null>

  /**
   * What `load` answers is the row plus what hangs off it, not the row.
   *
   * An entry holds ONE shape and a push carries the row alone, so a view
   * that adopted the entry would drop an `include:`, a `withWidgets()` or a
   * per-call count at the first announcement, silently (`FJS-533`). Declaring
   * it makes the entry the TRIGGER instead: the row moved, so the composed
   * answer is read again, coalesced per burst.
   *
   * The composed row is deliberately NOT written to the entry — every list over
   * that model is a view of it, and one screen's children are not the shape a
   * list asked for. The cost is a request per announcement, which is what the
   * screens that hand-rolled this were already paying.
   */
  composed?: boolean
}

export interface RecordError {
  /** The HTTP status the read was answered with; `0` when nothing answered. */
  status: number
  /** The refusal's fault kind; `connection_failed` when nothing answered. */
  kind:   string
}

export interface RecordResult<T extends Record<string, unknown> = Record<string, unknown>>
  extends EntryView<T> {
  /** The id this view is of. */
  id: unknown
  /** The first read — resolves with the row, or `null` if it could not be had. `error()` says why. */
  ready: Promise<T | null>
  /**
   * Why there is no row: `{ status: 403 }` is a refusal, `{ status: 404 }` is a
   * row that is not there, `{ status: 0 }` is no answer at all. `null` while
   * the last read succeeded. `code` is the server's error name (`Forbidden`).
   */
  error: () => RecordError | null
  /** Ask the server again. */
  refresh: () => Promise<T | null>
  /** Stop watching. The entry lingers for the client's TTL, then goes. */
  release: () => void
}

// ─── File upload helpers ──────────────────────────────────────────────────────
// Used by _request to transparently switch to multipart/form-data when any
// value in the request body is a File or Blob.
//
// Mesa component usage — nothing special needed:
//   userService.create({ name: 'Jordan', avatar: loadedFile })
//   // loadedFile is a native browser File from a file input — just pass it.

// ─── one cold read per entry ─────────────────────────────────────────────────
// Two `record(id)` views of one row in one tick both find the entry cold, and
// the warm-entry skip only helps after the first read lands. The in-flight
// promise is held per entry so the second view waits on it; each view still
// writes the entry and records its own failure from what the promise settles.
// A read in flight for the previous caller is not joined (`FJS-3388`).
const _coldReads = new WeakMap<object, { asked: number; p: Promise<unknown> }>()

function coldRead<R>(entry: object, asked: number, load: () => Promise<R>): Promise<R> {
  const held = _coldReads.get(entry)
  if (held?.asked === asked) return held.p as Promise<R>
  const p = load().finally(() => { if (_coldReads.get(entry)?.p === p) _coldReads.delete(entry) })
  _coldReads.set(entry, { asked, p })
  return p
}

const _isFile = (v: unknown): v is Blob => v instanceof File || v instanceof Blob

// A File[] column's value is a list, so a file is looked for one level down too:
// looked for at the top only, `{ files: [a, b] }` went as JSON and each File
// became `{}` (FJS-4247).
function _hasFiles(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  return Object.values(body as Record<string, unknown>).some(
    (v) => _isFile(v) || (Array.isArray(v) && v.some(_isFile))
  )
}

// A multipart text part is only a string, so a value that is not one travels
// in a single `$json` part that the server parses back over the text fields
// (MULTIPART_JSON in transport/body.ts). Sent as a string, `tags: []` arrived
// as the text "[]" and was refused as not an array, a Date arrived with its
// JSON quotes, and a null (clearing a column) was dropped: every write that
// carried a file beside a list, a Json value or a cleared field (FJS-1897).
function _toFormData(body: Record<string, unknown>): FormData {
  const fd = new FormData()
  const typed: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(body)) {
    if (val instanceof File) {
      // Preserve the original filename so Junction's body parser surfaces it correctly
      fd.append(key, val, val.name)
    } else if (val instanceof Blob) {
      fd.append(key, val)
    } else if (typeof val === 'string' && !/[\r\n]/.test(val)) {
      // Multipart encoding rewrites every newline to CRLF, so a multiline
      // string travels in `$json` with the typed values.
      fd.append(key, val)
    } else if (Array.isArray(val) && val.some(_isFile)) {
      // Each file of a list is its own part named `key[i]`, which the bridge
      // puts back at index i; the rest of the list (a ref a patch carries
      // forward) travels in `$json` with a null where each file goes, so a
      // one-file list stays a list and a mixed one keeps its order (FJS-4247).
      val.forEach((item, i) => {
        if (_isFile(item)) fd.append(`${key}[${i}]`, item, item instanceof File ? item.name : undefined)
      })
      if (!val.every(_isFile)) typed[key] = val.map((item) => (_isFile(item) ? null : item))
    } else if (val !== undefined) {
      typed[key] = val
    }
  }
  if (Object.keys(typed).length) fd.append('$json', JSON.stringify(typed))
  return fd
}

// ─── Browser global ──────────────────────────────────────────────────────
// When loaded as a <script> tag, exposes JunctionClient on window.

if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).JunctionClient = JunctionClient
  ;(window as unknown as Record<string, unknown>).createJunctionClient = createJunctionClient
}

export default createJunctionClient
