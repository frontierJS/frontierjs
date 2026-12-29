// ============================================================
// Conduit — HTTP Transport
// Handles all REST provider communication.
// Hetzner, GitHub, NetBird, Cloudflare etc.
// ============================================================

import { X509Certificate } from 'node:crypto'
import { redactUrl } from '@frontierjs/toolbelt/redact'
import { parseEvents, type ParseState } from '@frontierjs/toolbelt/sse'
import { BaseTransport, type Spent } from './base.ts'
import { encodeBody, CONTENT_TYPE } from './encode.ts'
import type { BodyEncoding, EncodedBody } from './encode.ts'
import type { PinnedRequest } from '@frontierjs/junction/public-url'
import { CredentialError, ConduitStreamError } from '../types.ts'
import { originOf } from '../address.ts'
import type {
  ConduitRequest,
  ConduitResult,
  ConduitErrorResponse,
  ConduitChunk,
  ConduitError,
  CredentialRefusal,
  CredentialResolver,
  Protocol,
  TargetDescriptor
} from '../types.ts'

export const DEFAULT_TIMEOUT_MS   = 10_000
export const DEFAULT_RETRY_LIMIT  = 3
export const DEFAULT_DEADLINE_MS  = 45_000
const RETRY_BACKOFF_MS     = [500, 1500, 1500] // before retry N (1-based)
// The longest wait a timer holds; past it setTimeout fires at once.
export const MAX_TIMER_MS  = 2 ** 31 - 1
export const DEFAULT_MAX_BYTES    = 10 * 1024 * 1024  // 10 MiB

// Equal jitter: half the nominal backoff, plus a random half. Without it,
// N callers hitting the same degraded provider retry in lockstep and
// arrive as a synchronized thundering herd on every wave.
export function backoffWithJitter(attempt: number): number {
  const base = RETRY_BACKOFF_MS[attempt - 1] ?? 1500
  return Math.round(base / 2 + Math.random() * (base / 2))
}

/**
 * `Retry-After` → milliseconds.
 *
 * Two spellings in one header, and both are in the wild: a count of seconds
 * (`7`) and an HTTP-date (`Wed, 21 Oct 2026 07:28:00 GMT`). A caller that reads
 * the raw string handles one of them and is silently wrong about the other, so
 * it is parsed once, here.
 *
 * A date in the past answers 0 rather than a negative wait, and anything
 * unparseable answers undefined — the ladder's own backoff then applies, which
 * is the honest fallback for a header we could not read.
 */
function parseRetryAfter(value: string | undefined): number | undefined {
  if (!value) return undefined

  const seconds = Number(value.trim())
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000))

  const at = Date.parse(value)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, at - Date.now())
}

// Thrown by readBody() when a response exceeds the cap. Local to this
// module — it is translated to an invalid_request result before returning.
class ResponseTooLargeError extends Error {
  constructor(limit: number) {
    super(`Response exceeded ${limit} bytes and was discarded`)
    this.name = 'ResponseTooLargeError'
  }
}

// Methods safe to replay. A retried GET or DELETE lands the caller in the
// same state; a retried POST bills for a second server.
export const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'])

// Failure codes that mean no request reached the target — the connection was
// never established, so nothing can have been applied.
//
// Bun answers `ConnectionRefused` for both a refused port and a name that does
// not resolve; the node spellings are here because this is the one place a
// runtime's own vocabulary leaks in. Certificate failures are a PREFIX, since
// the code space is open (`CERT_HAS_EXPIRED`, `CERT_UNTRUSTED`, …) and every
// one of them is a handshake that failed before a byte of the request was
// written.
//
// Everything else leaves the question open, and the error is on that side
// deliberately: reporting *this may have been applied* when it was not costs a
// caller one check, and the other way round costs a duplicate charge.
const NEVER_DISPATCHED = new Set([
  'ConnectionRefused', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'DNSException',
  // A unix socket path that is not there.
  'ENOENT',
  // Certificate refusals spelled without the prefix. EPROTO is absent on
  // purpose: Bun answers it for a TLS fault after the request went out too.
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
])

// A thrown error's own fields, each string with its URL userinfo removed. Spread
// rather than the error itself: that is what `JSON.stringify` printed already,
// and `declineReplay` reads `.code` from it.
function redactedRaw(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) return redactUrl(err)
  return Object.fromEntries(Object.entries(err).map(([k, v]) => [k, redactUrl(v)]))
}

// Every spelling of `secret` a URL can hold, replaced wherever it appears in a
// string or one level of an object's values.
function scrubber(secrets: readonly string[] | undefined): (v: unknown) => unknown {
  const kept = (secrets ?? []).filter(Boolean)
  if (kept.length === 0) return (v) => v
  const forms = [...new Set(kept.flatMap(secret => [secret, encodeURIComponent(secret), new URLSearchParams({ k: secret }).toString().slice(2)]))]
    .sort((a, b) => b.length - a.length)
  const one   = (v: unknown) => typeof v === 'string' ? forms.reduce((s, f) => s.split(f).join('[redacted]'), v) : v
  return (v) => (typeof v === 'object' && v !== null)
    ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, one(x)]))
    : one(v)
}

// `scrub` over a whole answer: a target can echo the URL it was asked for
// anywhere in one. Bytes and an unread Response pass through as they are.
function scrubDeep(v: unknown, scrub: (v: unknown) => unknown): unknown {
  if (Array.isArray(v)) return v.map(x => scrubDeep(x, scrub))
  if (typeof v === 'object' && v !== null) {
    if (Object.getPrototypeOf(v) !== Object.prototype) return v
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [scrub(k) as string, scrubDeep(x, scrub)]))
  }
  return scrub(v)
}

// The shortest URL-carried value taken out of an answer's own data. A signer
// may put a flag beside its secret, and scrubbing `2` rewrites every digit two
// the target sent.
const MIN_SCRUBBED_IN_DATA = 8

function neverDispatched(code: string | undefined): boolean {
  if (!code) return false
  return NEVER_DISPATCHED.has(code) || code.startsWith('CERT_')
}

/**
 * The answer to a transient fault on a request conduit will not replay.
 *
 * One judgement, one owner: the loop above decided this cannot be sent
 * again, so the flag the caller reads has to say the same thing. It used to
 * be handed back untouched, so an unkeyed POST that timed out came back
 * `retryable: true` — and the layer above conduit acts on that flag, so the
 * charge conduit declined to repeat was repeated by a job (`FJS-733`).
 *
 * `indeterminate` is the fact that flag was standing in for and cannot
 * express: the request went out and nobody knows whether it was applied. It
 * is set for the faults that leave that open and not for the ones that do
 * not — a 429 is the target refusing, and a connection that was never
 * established carried no bytes.
 *
 * Which is why it, and not the refusal to replay, decides the flag. Squashing
 * every declined replay answered `retryable: false` to a 429 and to a refused
 * connection — faults this function has already concluded carried no bytes —
 * and a caravan job reading that drops recoverable work for good. `retryable`
 * is a statement about THIS request, so a fault that was never applied stays
 * whatever its own kind said it was. `sent: false` is that same fact from a
 * transport that knows it never wrote the request.
 */
export function declineReplay(result: ConduitErrorResponse, sent = true): ConduitErrorResponse {
  const err  = result.error
  const code = (err.raw as { code?: string } | undefined)?.code
  const indeterminate = sent &&
    (err.kind === 'timeout' || err.kind === 'aborted' || err.kind === 'server_error' ||
     (err.kind === 'connection_failed' && !neverDispatched(code)))

  return {
    data: null,
    meta: result.meta,
    error: {
      ...err,
      ...(indeterminate ? { retryable: false, indeterminate: true } : {}),
      message: indeterminate
        ? `${err.message} — not replayed: no idempotency key, and the request may already have been applied`
        : `${err.message} — not replayed: no idempotency key`,
    },
  }
}

// A followed redirect is a second request nobody wrote. Bounded so a pair of
// hosts pointing at each other cannot spin.
const MAX_REDIRECT_HOPS = 5

// 303 is deliberately absent: it MEANS "fetch the result with GET", which is a
// method rewrite, and this transport rewrites nothing. 301 and 302 are followed
// only for GET/HEAD, where a rewrite is a no-op.
const PRESERVE_METHOD_STATUSES = new Set([307, 308])
const REDIRECT_STATUSES        = new Set([301, 302, 303, 307, 308])

// A pinned target trusts one certificate. `ca` alone is the pin: Bun then
// verifies against that certificate INSTEAD of the public roots, so anything
// else is refused. The callback is there for the hostname check it replaces —
// a machine reached by bare IP holds a certificate naming no address, and the
// default check refuses it. The obvious spelling, `rejectUnauthorized: false`
// plus a fingerprint callback, accepts every certificate: Bun never calls the
// callback once verification is off (probed on 1.4.2).
function pinFor(pem: string | undefined) {
  if (!pem) return undefined
  const fingerprint = new X509Certificate(pem).fingerprint256
  return {
    ca: pem,
    checkServerIdentity: (_host: string, cert: { fingerprint256?: string }) => cert.fingerprint256 === fingerprint
      ? undefined
      : Object.assign(new Error(`certificate ${cert.fingerprint256} is not the one pinned`), { code: 'CERT_PIN_MISMATCH' }),
  }
}

export class HttpTransport extends BaseTransport {
  readonly protocol: Protocol = 'http'
  private readonly pin = pinFor(this.descriptor.pinned_cert)

  constructor(
    descriptor:  TargetDescriptor,
    credentials: CredentialResolver,
    protected opts: {
      timeout_ms?:         number
      retry_limit?:        number
      deadline_ms?:        number
      max_response_bytes?: number
      onRetry?:            (req: ConduitRequest, err: ConduitError, attempt: number) => void
    } = {}
  ) {
    super(descriptor, credentials)
  }

  send<T>(req: ConduitRequest): Promise<ConduitResult<T>> {
    return this.exchange<T>(req, false)
  }

  /**
   * The body as it arrives. A `text/event-stream` body yields one chunk per
   * event, `{ event, data, id }` from toolbelt's reader; any other body yields
   * its bytes per read, so a recording is passed on without being held whole.
   *
   * Opened through the same ladder as `send()`, so a 429 before the first
   * byte is `rate_limited` with its `retry_after_ms`, a 401 remints once, and
   * an idempotent request is retried — and a failure to open throws the
   * ConduitError `send()` would have answered, with the status on `meta`. The
   * per-attempt timeout covers the wait for headers only: an answer streams as
   * long as it is long, and the caller's `signal` is what bounds it.
   */
  async *stream(req: ConduitRequest): AsyncIterable<ConduitChunk> {
    const opened = await this.exchange<Response | null>(req, true)
    if (opened.error) throw new ConduitStreamError(opened.error, opened.meta)

    const res  = opened.data
    const meta = opened.meta
    if (!res?.body) return

    const fail = (kind: ConduitError['kind'], message: string): ConduitStreamError =>
      new ConduitStreamError({ kind, target: this.descriptor.id, protocol: this.protocol, message, retryable: false }, meta)

    const reader = res.body.getReader()
    const cancel = () => { reader.cancel().catch(() => {}) }
    req.signal?.addEventListener('abort', cancel, { once: true })

    const sse      = isEventStream(res.headers.get('content-type') ?? '')
    const decoder  = new TextDecoder()
    const maxBytes = this.opts.max_response_bytes ?? DEFAULT_MAX_BYTES
    let state: ParseState | undefined, sequence = 0, finished = false

    const chunk = (data: unknown): ConduitChunk => ({ data, sequence: sequence++, timestamp: Date.now(), meta })

    try {
      while (true) {
        let next: Awaited<ReturnType<typeof reader.read>>
        try { next = await reader.read() }
        catch (err) {
          if (req.signal?.aborted) throw fail('aborted', 'Canceled by the caller mid-stream')
          throw fail('stream_error', `The stream died: ${redactUrl((err as Error).message)}`)
        }
        // A cancel on the caller's signal resolves the pending read as done.
        if (req.signal?.aborted) throw fail('aborted', 'Canceled by the caller mid-stream')
        if (next.done) break

        if (!sse) { yield chunk(next.value); continue }

        const parsed = parseEvents(decoder.decode(next.value, { stream: true }), state)
        state = parsed.state
        for (const ev of parsed.events) yield chunk(ev)
        // An event is held until its blank line, so a server that never sends
        // one grows this without bound.
        if (state.held > maxBytes) throw fail('invalid_response', `An event exceeded ${maxBytes} bytes without ending`)
      }
      finished = true

      if (sse) {
        const parsed = parseEvents(decoder.decode(), state)
        for (const ev of parsed.events) yield chunk(ev)
        // A close is the only end SSE has, so a body that stops between two
        // events reads as finished; one that stops inside an event did not.
        if (parsed.state.open) throw fail('stream_error', 'The stream ended inside an event')
      }
    } finally {
      req.signal?.removeEventListener('abort', cancel)
      // A consumer that stops early leaves the body unread, and an unread body
      // holds the connection.
      if (!finished) await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }

  // ─── Private ────────────────────────────────────────────────

  /**
   * The ladder: retries, the one remint, `Retry-After` and the deadline. With
   * `open`, a 2xx answers the unread `Response` in place of its decoded body.
   */
  private async exchange<T>(req: ConduitRequest, open: boolean): Promise<ConduitResult<T>> {
    const tally  = { replays: 0 }
    const result = await this.ladder<T>(req, open, tally)
    result.meta.replays = tally.replays
    return result
  }

  private async ladder<T>(req: ConduitRequest, open: boolean, tally: { replays: number }): Promise<ConduitResult<T>> {
    const retries = this.opts.retry_limit ?? DEFAULT_RETRY_LIMIT
    const deadline = performance.now() + (this.opts.deadline_ms ?? DEFAULT_DEADLINE_MS)
    let   attempt  = 0

    const method = this.resolveMethod(req.method)
    if (method === null) {
      return this.fail('invalid_request', `'${req.method}' is not a valid HTTP method`, {
        retryable: false,
      })
    }

    // A request-addressed target has no address without one, and any other
    // target's address is the registered one or on an origin it declares: a
    // caller cannot redirect it, and its credential goes nowhere undeclared.
    const addressed = this.descriptor.address_from === 'request'
    if (addressed && !req.address) {
      return this.fail('invalid_request', `Target '${this.descriptor.id}' takes its address per send, and none was named`, { retryable: false })
    }
    if (!addressed && req.address !== undefined && !this.declaresOrigin(req.address)) {
      return this.fail('invalid_request',
        `Target '${this.descriptor.id}': '${originOf(req.address)}' is neither its address's origin nor one it declares in origins`,
        { retryable: false })
    }

    // A non-idempotent method is retried only when there is an idempotency key
    // — the caller's assertion that the target collapses duplicates, or the
    // target's own if it declared `idempotency.auto`. Minted once per send()
    // rather than per attempt, or each replay would be a fresh request under a
    // fresh key, which is the duplicate the key exists to prevent.
    const auto = this.descriptor.idempotency?.auto === true
    // An empty key is no key: it is never sent, so it licenses no replay.
    const key  = (req.idempotency_key || undefined)
      ?? (auto && !IDEMPOTENT_METHODS.has(method) ? crypto.randomUUID() : undefined)

    // Every path below sends the key it decided on, including the observer,
    // so what onRetry reports is what went on the wire.
    const sent: ConduitRequest = key === req.idempotency_key ? req : { ...req, idempotency_key: key }

    const replayable = IDEMPOTENT_METHODS.has(method) || key !== undefined || req.replayable === true

    // A refused credential — a 401, or a shape `auth.refusal` declares — is
    // answered once by a fresh one, whatever the method: the
    // target refused the request before acting on it, so the replay is safe
    // where a retry of a POST is not. Not an attempt — a session expiring
    // between pages is not the target failing.
    let reminted = false

    while (attempt <= retries) {
      // Between attempts, including a sleep the signal cut short. Only a
      // replayable request reaches a second attempt, so nothing here is one
      // conduit declined to repeat.
      if (req.signal?.aborted) {
        return this.fail('aborted', `Canceled by the caller before attempt ${attempt + 1}`, {
          retryable: true,
        })
      }

      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        return this.fail('timeout', 'Total deadline exceeded before the request completed', {
          retryable: true,
        })
      }

      // The per-attempt timeout is also capped by what is left of the total
      // budget, so a long tail of retries cannot outlive the deadline.
      tally.replays = attempt
      const spent  = {} as Spent
      const result = this.withoutUrlCredential(await this.attempt<T>(sent, remaining, spent, open), spent)

      if (this.refusedCredential(result) && !reminted && spent.value !== undefined
        && this.invalidateSpent(spent.value, sent.who)) {
        reminted = true
        continue
      }

      if (result.error === null)        return result  // success
      if (!result.error.retryable)      return result  // permanent failure
      // A retryable auth_failed is a mint that failed, and the mint's target
      // ran its own ladder: replaying here multiplies the calls at the token
      // endpoint by this target's retries.
      if (result.error.kind === 'auth_failed') return result
      // Retryable in itself, but the caller has gone — no replay is wanted.
      if (result.error.kind === 'aborted')
        return replayable ? result : declineReplay(result, spent.sent === true)
      // Conduit has decided this must not be sent again, so the error may not
      // say `retryable: true` — that flag is what a caravan job acts on, and
      // the job would then make the replay conduit just refused (`FJS-733`).
      if (!replayable)                  return declineReplay(result, spent.sent === true)
      if (attempt === retries)          return result  // exhausted

      attempt++

      // A stated Retry-After beats our own ladder. Ignoring it and retrying at
      // 400ms against a target that asked for seven seconds is how a rate limit
      // becomes a ban — and it is measured: before this, `Retry-After: 7` was
      // answered at 396ms and 1385ms (`FJS-650`). No jitter on a stated wait:
      // the target chose the instant, and spreading it is our idea rather than
      // theirs. Still capped by the deadline, like any other sleep here.
      const stated = result.error.retry_after_ms
      const wait   = stated !== undefined ? stated : backoffWithJitter(attempt)

      // Don't sleep past the deadline — return the error we already have
      // rather than burning the remaining budget on a wait.
      if (performance.now() + wait >= deadline) return result
      this.opts.onRetry?.(sent, result.error, attempt)
      if (wait > 0) await sleep(wait, req.signal)
    }

    // Unreachable but TypeScript needs it
    return this.fail('server_error', 'Retry loop exhausted')
  }

  private async attempt<T>(req: ConduitRequest, budgetMs = Infinity, spent?: Spent, open = false): Promise<ConduitResult<T>> {
    const maxBytes = this.opts.max_response_bytes ?? DEFAULT_MAX_BYTES
    const timeout  = Math.min(
      req.timeout_ms ?? this.opts.timeout_ms ?? DEFAULT_TIMEOUT_MS,
      budgetMs,
    )

    const controller = new AbortController()
    const timer      = setTimeout(() => controller.abort(), timeout)
    // Joined to the caller's signal, so a cancel closes the socket rather than
    // leaving the attempt to run out its own timer at the provider.
    const cancel     = () => controller.abort()
    req.signal?.addEventListener('abort', cancel, { once: true })
    // The credential has the whole budget rather than one attempt's timeout: a
    // mint runs a ladder of its own, and cut short it cannot say why it failed.
    const patience = AbortSignal.any([
      AbortSignal.timeout(Math.ceil(Math.min(budgetMs, MAX_TIMER_MS))),
      ...(req.signal ? [req.signal] : []),
    ])
    const canceled = () => new DOMException('Aborted', 'AbortError')

    try {
      const url = this.buildUrl(req)
      // A URL somebody else chose, graded before every attempt: a name that
      // resolved to a public address at the first can resolve to a private
      // one by the second (`FJS-1667`). Loaded only by a target that needs it,
      // so a conduit with none never imports junction.
      // The fetch connects to the graded address (`pinned`), so it cannot
      // resolve the name a second time and land somewhere else.
      let pinned: PinnedRequest | undefined
      if (this.descriptor.address_from === 'request') {
        try { pinned = await this.gradeAddress(url) }
        catch (err) {
          return this.fail('invalid_request', `Refused to send: ${(err as Error).message}`, { retryable: false })
        }
        // The credential such a target carries is the row's own (`FJS-D1089`),
        // and the grant is what says which row: without it `withCache` keys on
        // the tenant alone, and the first row's token goes to the second row's
        // address (`FJS-2232` per row).
        const auth = this.descriptor.auth
        if (auth.type !== 'none' && auth.per_caller === true && !req.who?.grant) {
          return this.fail('invalid_request', `Refused to send: target '${this.descriptor.id}' spends the row's own credential at the row's address, so the send names the row with grant`, { retryable: false })
        }
      }
      // send() rejects an unknown verb before reaching here.
      const method = this.resolveMethod(req.method)!

      // Serialize body once so the same bytes go to both the HMAC
      // signer and the fetch body — they must match exactly.
      // GET requests carry no body (params go in the URL).
      //
      // Inside the try: JSON.stringify throws on cyclic structures and on
      // BigInt, and send() must never throw at the caller (§2.4).
      const isGet   = method === 'GET'
      const encoding = this.descriptor.encoding ?? 'json'
      // A key the target reads from the body is written in here, before the
      // bytes are made, so the signer hashes what is sent. A body it cannot be
      // written into is refused: sent without, the retry it licensed would be
      // the duplicate the key exists to prevent.
      const field = this.descriptor.idempotency?.field
      let   body  = req.body
      if (field !== undefined && req.idempotency_key !== undefined && !isGet) {
        const plain = typeof body === 'object' && body !== null && !Array.isArray(body)
        if (body !== undefined && (!plain || encoding === 'binary')) {
          return this.fail('invalid_request', `Target '${this.descriptor.id}' reads its idempotency key from the body field '${field}', and this body is not an object it can be written into`, { retryable: false })
        }
        if (plain && field in (body as object)) {
          return this.fail('invalid_request', `The body already holds '${field}', which is where target '${this.descriptor.id}' reads its idempotency key: pass idempotency_key and leave the field out`, { retryable: false })
        }
        body = { ...(body as object | undefined), [field]: req.idempotency_key }
      }
      const rawBody = (!isGet && body !== undefined)
        ? serialize(body, encoding)
        : undefined

      const { res, url: finalUrl } = await this.dispatch(url, method, async (target) => {
        // Later source wins, and it has to be mergeHeaders rather than a spread:
        // object keys are case-sensitive, header names are not, so a spread keeps
        // both spellings and fetch joins them with a comma (`FJS-656`).
        //
        // Order: our defaults, then the target's constant headers, then the
        // caller's, then auth. Auth is last because any path where user data
        // reaches req.headers must not be able to substitute or strip the
        // target's credential.
        const plain = this.mergeHeaders(
          {
            'Content-Type': CONTENT_TYPE[encoding],
            'Accept':       'application/json',
          },
          req.idempotency_key && field === undefined ? { [this.idempotencyHeader()]: req.idempotency_key } : undefined,
          this.descriptor.headers,
          req.headers,
        )
        assertHeaders(plain)
        // Signed over the same path AND query the URL carries, so a captured
        // signature cannot be replayed against another endpoint — nor against
        // the same endpoint with different parameters, which it could until
        // `FJS-678`: only the pathname was signed, so a captured
        // `?amount=1&to=alice` verified unchanged as `?amount=1000000&to=mallory`.
        const signed = await unlessAborted(patience, this.authorize({
          method,
          path:    new URL(target).pathname,
          query:   new URL(target).search,
          body:    rawBody,
          url:     target,
          headers: plain,
          spent,
          who:     req.who,
        }), () => req.signal?.aborted ? canceled() : this.credentialTimeout(budgetMs))
        let wire: string | undefined
        if (signed.query) {
          const keyed = new URL(pinned?.url ?? target)
          // set, not append: a caller's parameter of the same name is displaced,
          // as a caller's header is by an auth header.
          for (const [k, v] of Object.entries(signed.query)) keyed.searchParams.set(k, v)
          wire = keyed.toString()
          if (spent) spent.inUrl = Object.values(signed.query)
        }
        const init = this.fetchInit({
          method,
          headers: this.mergeHeaders(plain, signed.headers, pinned?.headers),
          // `Uint8Array<ArrayBufferLike>` does not structurally satisfy this
          // lib's `BodyInit` union even though fetch accepts it; the cast is
          // about the type declaration, not about the value.
          body:   signed.body as BodyInit | undefined,
          signal: controller.signal,
          // `fetch` follows redirects by default and re-sends every header it was
          // given except `Authorization` — so an `api_key` header and an HMAC
          // signature both went to whatever host the 3xx named (`FJS-679`).
          redirect: 'manual' as RequestRedirect,
        })
        // The credential came, and too late for this attempt.
        if (controller.signal.aborted)
          throw req.signal?.aborted || this.descriptor.auth.type === 'none' ? canceled() : this.credentialTimeout(timeout)
        if (spent) spent.sent = true
        // biome-ignore lint/suspicious/noTsIgnore: the option is Bun-only and absent from the DOM fetch types
        // @ts-ignore — Bun-specific TLS option
        return { wire: wire ?? pinned?.url, init: pinned?.tls ? { ...init, tls: { ...init.tls, ...pinned.tls } } : init }
      })

      // The timeout deliberately stays armed through the body read below.
      // Clearing it here — as this did previously — leaves the body read
      // entirely untimed, so a server that sends headers and then dribbles
      // a body forever hangs the request indefinitely (§1.5).

      // Read once and pass to every exit below: `Link`, `ETag` and
      // `X-Total-Count` are answers a caller cannot get any other way, and a
      // failure carries them too — `Retry-After` rides a 429 (`FJS-648`).
      const headers  = this.readHeaders(res)
      const meta     = { status: res.status, headers }
      const retryMs  = parseRetryAfter(headers['retry-after'])
      const waits    = retryMs !== undefined ? { retry_after_ms: retryMs } : {}

      // A redirect this target does not follow, or one it may not: its own kind
      // rather than an `ok` at an address nobody declared. `location` is what a
      // caller acts on, and it is answered as the target wrote it plus the
      // resolved absolute form, since a relative `Location` is legal and common.
      if (REDIRECT_STATUSES.has(res.status)) {
        // A hop that keeps the query (http to https) echoes a URL-carried key.
        const location = this.scrub(spent)(headers['location'] ?? '') as string
        if (headers['location'] !== undefined) headers['location'] = location
        if (this.refusedAs('redirect')) {
          return this.fail('auth_failed', `Auth refused: ${res.status} → ${location || '(no Location)'} (auth.refusal 'redirect')`, {
            retryable: false,
            ...waits,
          }, { status: res.status, headers: { ...headers, ...(location ? { location: absolute(location, finalUrl) } : {}) } })
        }
        return this.fail('redirected', `Target answered ${res.status} → ${location || '(no Location)'}`, {
          retryable: false,
          ...waits,
        }, { status: res.status, headers: { ...headers, ...(location ? { location: absolute(location, finalUrl) } : {}) } })
      }

      if (res.status === 401 || res.status === 403) {
        return this.fail('auth_failed', `Auth failed: ${res.status}`, {
          raw: await readBody(res, maxBytes),
          retryable: false,
          ...waits,
        }, meta)
      }

      // A conditional request that succeeded. `If-None-Match` is what the
      // target's own documentation asks a caller to send, and until this every
      // cache hit came back as a failure — the one way a 304 can be answered
      // reported as the target being broken (`FJS-649`). `data` is null and the
      // status says why: the caller serves the copy it already holds.
      if (res.status === 304) return this.ok<T>(null as T, 304, headers)

      // 429 always, and a 503 that named a wait — a 503 without one stays a
      // plain server error, since that is a target in trouble rather than a
      // target pacing us.
      if (res.status === 429 || (res.status === 503 && retryMs !== undefined)) {
        return this.fail('rate_limited', `Rate limited by the target: ${res.status}`, {
          retryable: true,
          raw: await readBody(res, maxBytes),
          ...waits,
        }, meta)
      }

      // The target lacks this function — a feature its license omits, an HTTP
      // version it never speaks. No replay grows it one, and a breaker opened on
      // it would shed the calls the target does serve (`FJS-D2251`).
      if (res.status === 501 || res.status === 505) {
        return this.fail('not_implemented', `Target does not implement this: ${res.status}`, {
          retryable: false,
          raw: await readBody(res, maxBytes),
          ...waits,
        }, meta)
      }

      if (res.status >= 500) {
        return this.fail('server_error', `Server error: ${res.status}`, {
          retryable: true,
          raw: await readBody(res, maxBytes),
          ...waits,
        }, meta)
      }

      // 4xx. The target understood and refused; the same request gets the same
      // answer, and nothing here says the target is unwell — so it is neither
      // retryable nor a breaker fault (`FJS-684`).
      if (!res.ok) {
        return this.fail('client_error', `HTTP ${res.status}`, {
          retryable: false,
          raw: await readBody(res, maxBytes),
          ...waits,
        }, meta)
      }

      // A stream is handed over unread, so a login page answered in place of one
      // is caught by its type or not at all.
      const refusedStream = open && this.refusedAs('markup') && isMarkupType(res.headers.get('content-type') ?? '')
      if (open && !refusedStream) return this.ok<T>(res as T, res.status, headers)

      const bytes = await readBytes(res, maxBytes)

      if (bytes.byteLength === 0 && !refusedStream) return this.ok<T>(null as T, res.status, headers)

      // Neither JSON nor text/* is not text: a PDF or an image decoded as UTF-8
      // is destroyed, so it is handed over as the bytes (`FJS-D585`). An absent
      // content-type stays on the text path and meets the JSON parse below.
      const contentType = res.headers.get('content-type') ?? ''
      if (isBinaryType(contentType)) return this.ok<T>(bytes as T, res.status, headers)

      const text = decodeText(bytes, contentType)

      // A 200 carrying HTML is a captive portal, a proxy interstitial or a
      // provider error page — common in exactly this layer. The connection
      // succeeded, so classifying it as connection_failed { retryable } was
      // both the wrong kind and three wasted attempts (§2.5).
      if (isMarkupType(contentType)) {
        if (this.refusedAs('markup')) {
          return this.fail('auth_failed', `Auth refused: ${res.status} answered '${contentType}' (auth.refusal 'markup')`, {
            retryable: false,
            raw:       text.slice(0, 512),
          }, meta)
        }
        return this.fail('invalid_response', `Expected a payload, got '${contentType}'`, {
          retryable: false,
          raw:       text.slice(0, 512),
        }, meta)
      }

      // Anything else that is not JSON comes back as the text it is. This
      // check used to refuse every non-JSON content type, which is a wider net
      // than the case above needs and made whole classes of target
      // unreachable: **a Slack incoming webhook answers 200 `text/plain: ok`**,
      // so `app.conduit.send()` reported `server_error` for a notification that
      // had been delivered. A target that answers plain text is not a broken
      // target; only markup where a payload was expected is evidence of one.
      if (contentType !== '' && !isJsonType(contentType))
        return this.ok<T>(text as T, res.status, headers)

      try {
        return this.ok<T>(JSON.parse(text) as T, res.status, headers)
      } catch {
        // An empty content-type with a non-JSON body lands here rather than
        // above, and is still a failure: nothing said what this was, and it
        // did not parse.
        return this.fail('invalid_response', 'Response was not valid JSON', {
          retryable: false,
          raw:       text.slice(0, 512),
        }, meta)
      }

    } catch (err) {
      // A target whose credential ref does not resolve fails closed and
      // permanently — retrying will not conjure the secret.
      if (err instanceof CredentialError) {
        return this.fail('auth_failed', err.message, this.credentialFailure(err))
      }

      // Caller's fault, not the target's — retrying sends the same bad request.
      if (err instanceof UnusableRequestError) {
        return this.fail('invalid_request', (err as Error).message, {
          retryable: false
        })
      }

      // The answer is what was unusable, and the request was fine: blaming it
      // on `invalid_request` told a caller to fix a request that was never wrong.
      // Retrying re-buffers the same oversized response.
      if (err instanceof ResponseTooLargeError) {
        return this.fail('invalid_response', (err as Error).message, {
          retryable: false
        })
      }

      if ((err as Error).name === 'AbortError' && req.signal?.aborted) {
        return this.fail('aborted', 'Canceled by the caller', { retryable: true })
      }

      if ((err as Error).name === 'AbortError') {
        return this.fail('timeout', `Request timed out after ${timeout}ms`, {
          retryable: true
        })
      }

      // DNS, refused, TLS and a mid-body reset are one kind — all four are
      // retryable network faults — but they are four different things to
      // whoever is looking at the log, and Bun's `code` is the only thing that
      // separates them. Without it every one of them reads as one sentence and
      // an operator cannot tell a wrong hostname from a certificate (`FJS-710`,
      // `conduit-12`).
      const code = (err as { code?: string }).code
      // Bun's error carries the request URL as `path`, userinfo included, and
      // `raw` reaches logs, stored job results and responses. The host stays:
      // which target refused is the content of the message (`FJS-710`, `conduit-11`).
      // A key carried in the URL is in that message too, and nothing names it.
      const scrub   = this.scrub(spent)
      const message = scrub(redactUrl((err as Error).message)) as string
      const raw     = scrub(redactedRaw(err)) as { path?: unknown } | null | undefined
      // An address the send named is its own credential — a webhook URL is
      // nothing else — so what an observer is handed keeps its origin only.
      if (req.address !== undefined && typeof raw?.path === 'string') raw.path = originOf(raw.path)
      return this.fail('connection_failed', code ? `${message} (${code})` : message, { retryable: true, raw })

    } finally {
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', cancel)
    }
  }

  // Throws for an address that is not public. Answers the address graded, for
  // the fetch to connect to, or undefined where there is nothing to pin.
  protected async gradeAddress(url: string): Promise<PinnedRequest | undefined> {
    const { gradePublicUrl, pinTo } = await import('@frontierjs/junction/public-url')
    const graded = await gradePublicUrl(url, this.descriptor.destinations ?? {})
    return graded.address ? pinTo(graded.url, graded.address) : undefined
  }

  // The target refused the credential itself: a 401, a shape `auth.refusal`
  // declared, or an answer the signer's `refused` names. A 403 is otherwise
  // the credential accepted and the answer no — minting another changes
  // nothing. No status is no answer: a signer that threw after the secret
  // resolved was refused by nobody.
  private refusedCredential(result: ConduitResult<unknown>): boolean {
    const status = result.meta.status
    if (result.error === null || status === undefined) return false
    if (result.error.kind === 'auth_failed' && status !== 403) return true
    const auth    = this.descriptor.auth
    const refused = status >= 400 && auth.type === 'signed' ? this.signers[auth.signer]?.refused : undefined
    if (!refused) return false
    try {
      const body = typeof result.error.raw === 'string' ? result.error.raw : ''
      return refused({ status, headers: result.meta.headers ?? {}, body }) === true
    } catch { return false }
  }

  private withoutUrlCredential<T>(result: ConduitResult<T>, spent: Spent): ConduitResult<T> {
    const secrets = spent.inUrl?.filter(v => v.length >= MIN_SCRUBBED_IN_DATA)
    return secrets?.length ? scrubDeep(result, scrubber(secrets)) as ConduitResult<T> : result
  }

  // Only what was carried in the URL can come back inside one.
  private scrub(spent: Spent | undefined): (v: unknown) => unknown {
    return scrubber(spent?.inUrl)
  }

  private refusedAs(shape: CredentialRefusal): boolean {
    const auth = this.descriptor.auth
    return auth.type !== 'none' && (auth.refusal?.includes(shape) ?? false)
  }

  /**
   * One fetch, and then as many more as this target's `follow_redirects` allows.
   *
   * `redirect: 'manual'` is set by the caller's init, so a 3xx comes back as a
   * response rather than being followed by the runtime with every credential
   * still attached (`FJS-679`). Following is opt-in, and where it happens the
   * headers are rebuilt for the new target — which is why the modes that carry
   * a per-request credential are refused at `register()` rather than handled
   * here: an HMAC signature is bound to one path and query, and an API key
   * belongs to the address the descriptor named.
   *
   * Answers the response and the URL it came from, because a relative
   * `Location` resolves against the hop that sent it, not against the original.
   */
  private async dispatch(
    startUrl: string,
    method:   string,
    // `wire` is the URL fetched when it is not `target`: the key an `api_key`
    // target carries as a query parameter. Only the fetch sees it, so the URL
    // this answers and every redirect judged from it stay keyless.
    init:     (target: string) => Promise<{ init: RequestInit; wire?: string }>,
  ): Promise<{ res: Response; url: string }> {
    const mode = this.descriptor.follow_redirects ?? 'never'
    let   url  = startUrl

    for (let hop = 0; ; hop++) {
      const built = await init(url)
      const res   = await fetch(built.wire ?? url, built.init)

      if (mode === 'never' || !REDIRECT_STATUSES.has(res.status)) return { res, url }

      // Every refusal below answers the 3xx itself, which the caller turns into
      // a `redirected` result naming where the target pointed. Silently
      // stopping at the last hop and reporting a 200 would be a body from an
      // address the descriptor never named.
      if (hop >= MAX_REDIRECT_HOPS - 1) return { res, url }

      const location = res.headers.get('location')
      if (!location) return { res, url }

      // A method rewrite is a request nobody wrote. 301/302/303 permit one, so
      // they are followed only where the rewrite is a no-op.
      if (!PRESERVE_METHOD_STATUSES.has(res.status) && method !== 'GET' && method !== 'HEAD')
        return { res, url }

      const next = safeUrl(location, url)
      // Cross-origin is where the credential leaks, so it is the line rather
      // than a warning: a redirect off this target's own origin is answered,
      // never followed.
      if (!next || next.origin !== new URL(url).origin) return { res, url }

      // The body of a hop we are leaving behind is nobody's, and an unread one
      // holds the connection.
      await res.body?.cancel().catch(() => {})
      url = next.toString()
    }
  }

  // ─── Extension points ───────────────────────────────────────
  // The Unix transport is the same request/response machinery over a
  // different socket. It overrides these two rather than reimplementing
  // auth, headers, method resolution, timeouts, retries and body limits —
  // divergence there is what made the same ConduitRequest mean different
  // things per protocol (§3.1).

  /** Base URL requests are built against. */
  // `exchange()` admitted `req.address` before this is reached.
  protected baseAddress(req?: ConduitRequest): string {
    return req?.address ?? this.descriptor.address
  }

  private declaresOrigin(address: string): boolean {
    const origin = originOf(address)
    return origin === originOf(this.descriptor.address) || (this.descriptor.origins?.includes(origin) ?? false)
  }

  /** Last chance to adjust fetch options before the request goes out. */
  protected fetchInit(init: RequestInit): RequestInit {
    // biome-ignore lint/suspicious/noTsIgnore: the option is Bun-only and absent from the DOM fetch types
    // @ts-ignore — Bun-specific TLS option
    return this.pin ? { ...init, tls: this.pin } : init
  }

  protected buildUrl(req: ConduitRequest): string {
    const base = this.baseAddress(req).replace(/\/$/, '')
    const path = req.path ? `/${req.path.replace(/^\//, '')}` : ''

    // Parsed rather than concatenated: `path` may already carry a query
    // string, and appending a second `?` silently mangles it (§3.2).
    // An address the send named is the caller's to get wrong; the registered
    // one was graded at put().
    if (req.address !== undefined && !URL.canParse(`${base}${path}`))
      throw new UnusableRequestError('Request address is not a URL')
    const url = new URL(`${base}${path}`)

    // GET parameters may be supplied as `body` — kept for the documented
    // shorthand. `query` is the explicit form and is applied after, so it
    // wins on conflict.
    if (this.resolveMethod(req.method) === 'GET' && req.body) {
      for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
        if (v === undefined || v === null) continue
        // Nested objects are JSON-encoded rather than silently
        // producing [object Object].
        url.searchParams.set(k, typeof v === 'object' ? serialize(v, 'json') as string : String(v))
      }
    }

    for (const [k, v] of Object.entries(req.query ?? {})) {
      if (v === undefined || v === null) continue
      url.searchParams.delete(k)
      // append, not set — an array produces repeated keys (?tag=a&tag=b)
      for (const item of Array.isArray(v) ? v : [v]) {
        url.searchParams.append(k, String(item))
      }
    }

    // Last and only where absent: whatever the caller put on the path, in the
    // body shorthand or in `query` is theirs to say.
    for (const [k, v] of Object.entries(this.descriptor.query ?? {})) {
      if (!url.searchParams.has(k)) url.searchParams.set(k, v)
    }

    return url.toString()
  }

  // Maps a ConduitRequest method to a valid HTTP verb, or null if it is not
  // one. ConduitRequest.method is a free string to support non-HTTP protocols
  // ("exec", "logs"), but on an HTTP target an unrecognized verb is a mistake:
  // silently coercing it to POST turned a typo ('GTE') into a live write
  // against a control plane. Callers get invalid_request instead.
  protected resolveMethod(method: string): string | null {
    const upper = method.toUpperCase()
    const verbs = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
    return verbs.includes(upper) ? upper : null
  }
}

/** Resolve a `Location` against the hop that sent it. `null` when it will not parse. */
function safeUrl(location: string, base: string): URL | null {
  try { return new URL(location, base) } catch { return null }
}

/** A `Location` as the caller can act on it — relative ones are legal and common. */
function absolute(location: string, base: string): string {
  return safeUrl(location, base)?.toString() ?? location
}

// Rejects with `why()` as soon as the signal fires. A resolver or signer takes
// no signal, so one that hangs is abandoned rather than awaited.
export function unlessAborted<T>(signal: AbortSignal, work: Promise<T>, why: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(why())
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

// Wakes early on the caller's signal; the retry loop reads it next.
export function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal?.aborted) return resolve()
    const done  = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

// ─── Body handling ────────────────────────────────────────────

// A request that can never be sent, whatever the target is doing: the caller's
// to fix, so never retried and never a breaker fault.
class UnusableRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnusableRequestError'
  }
}

class SerializeError extends UnusableRequestError {
  constructor(cause: Error) {
    super(`Request body could not be serialized: ${cause.message}`)
    this.name = 'SerializeError'
  }
}

// Refused here because fetch's own throw reads as a network fault. The value is
// not quoted: a header may hold a secret.
function assertHeaders(headers: Record<string, string>): void {
  try { new Headers(headers); return } catch { /* named below */ }
  for (const [k, v] of Object.entries(headers)) {
    try { new Headers({ [k]: v }) }
    catch { throw new UnusableRequestError(`Request header ${JSON.stringify(k)} has an invalid name or value`) }
  }
}

// application/json, application/vnd.api+json, text/json, …
// The captive-portal / interstitial / error-page signature. Deliberately just
// markup: a 200 whose body is a web page is evidence that something other than
// the target answered, which is the one case worth failing on.
function isMarkupType(contentType: string): boolean {
  const type = contentType.split(';')[0].trim().toLowerCase()
  return type === 'text/html' || type === 'application/xhtml+xml'
}

function isJsonType(contentType: string): boolean {
  const type = contentType.split(';')[0].trim().toLowerCase()
  return type === 'application/json'
    || type === 'text/json'
    || type.endsWith('+json')
}

// The one place a body becomes bytes. `encodeBody` owns the two grammars; this
// only turns a throw into the error the transport already reports, so a body
// that will not encode fails the same way whichever encoding was asked for —
// JSON.stringify throws on a cycle and on BigInt, and form encoding throws on a
// body that is not an object.
function serialize(body: unknown, encoding: BodyEncoding): EncodedBody {
  try {
    return encodeBody(body, encoding)
  } catch (err) {
    throw new SerializeError(err as Error)
  }
}

// Reads a response body with a hard byte cap, streaming rather than
// buffering blind. res.json()/res.text() have no size limit at all, so a
// single oversized response from any provider can exhaust memory.
//
// The response's abort signal stays live here, so a stalled body read is
// cut off by the request timeout instead of hanging forever.
async function readBytes(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0)

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new ResponseTooLargeError(limit)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const joined = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    joined.set(chunk, offset)
    offset += chunk.byteLength
  }

  return joined
}

// Text is decoded with the charset the content-type names, UTF-8 when it names
// none or one the runtime does not know. A fixed UTF-8 turns every byte of a
// latin-1 body above 0x7F into U+FFFD.
function decodeText(bytes: Uint8Array, contentType: string): string {
  const label = /;\s*charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType)?.[1]
  try {
    return new TextDecoder(label ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder().decode(bytes)
  }
}

// An error's `raw`. A body that is not text is named rather than read: decoded,
// a refused image tile is megabytes of U+FFFD in every log line and stored job
// result `raw` reaches, and read, one past the cap turned a 404 into an
// `invalid_response`. XML is read: an object store's error names which refusal
// it was only in its `<Code>`.
async function readBody(res: Response, limit: number): Promise<string> {
  const contentType = res.headers.get('content-type') ?? ''
  if (isBinaryType(contentType) && !isXmlType(contentType)) {
    await res.body?.cancel().catch(() => {})
    const length = res.headers.get('content-length')
    return `[${contentType.split(';')[0].trim()} body${length ? `, ${length} bytes` : ''}]`
  }
  try {
    return decodeText(await readBytes(res, limit), contentType)
  } catch (err) {
    // The status already says what this answer is; only `raw` is lost to the cap.
    if (err instanceof ResponseTooLargeError) return `[${contentType.split(';')[0].trim() || 'untyped'} body, over ${limit} bytes]`
    throw err
  }
}

// Neither JSON, text/* nor markup. An absent content-type is not binary: it
// stays on the text path and meets the JSON parse.
function isBinaryType(contentType: string): boolean {
  return contentType !== '' && !isJsonType(contentType) && !isTextType(contentType) && !isMarkupType(contentType)
}

function isXmlType(contentType: string): boolean {
  const type = contentType.split(';')[0].trim().toLowerCase()
  return type === 'application/xml' || type.endsWith('+xml')
}

function isTextType(contentType: string): boolean {
  return contentType.split(';')[0].trim().toLowerCase().startsWith('text/')
}

function isEventStream(contentType: string): boolean {
  return contentType.split(';')[0].trim().toLowerCase() === 'text/event-stream'
}
