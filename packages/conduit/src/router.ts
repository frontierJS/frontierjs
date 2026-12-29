// ============================================================
// Conduit — Router
// Resolves a target ID to the correct transport instance.
// Maintains a pool of live transport connections.
// ============================================================

import { HttpTransport }           from './transports/http.ts'
import { WebSocketTransport }      from './transports/websocket.ts'
import { UnixTransport }           from './transports/unix.ts'
import { NotImplementedTransport } from './transports/not_implemented.ts'
import { BrokerTransport }         from './transports/broker.ts'
import { BaseTransport }           from './transports/base.ts'
import type { ConduitStore, CredentialResolver, Signer } from './types.ts'
import { observedRequest }         from './address.ts'
import { createObserverGuard }     from './observe.ts'
import type {
  TargetDescriptor, ConduitObservers, ConduitError, ConduitRequest
} from './types.ts'

export class Router {
  private pool = new Map<string, BaseTransport>()
  // Counts evictions, so a store read that spans one is known to be stale.
  private evictions = 0
  private closed    = false

  constructor(
    private store:       ConduitStore,
    private credentials: CredentialResolver,
    private opts:        {
      timeout_ms?:         number
      retry_limit?:        number
      deadline_ms?:        number
      max_response_bytes?: number
    } = {},
    private observers:   ConduitObservers = {},
    private safe:        (name: string, fn: () => unknown) => void = createObserverGuard(),
    // Fired with every descriptor this router reads out of the store, so the
    // layer above learns a target's resilience at the moment the target becomes
    // reachable — including one another replica registered, which this process
    // never saw a register() for.
    private onDescriptor: (d: TargetDescriptor) => void = () => {},
    // Internal only — not part of ConduitOptions.
    // Use createTestConduit() to inject stubs; do not pass this directly.
    private overrides:   Map<string, BaseTransport> = new Map(),
    private signers:     Record<string, Signer> = {},
  ) {}

  // Async since the store may be networked.
  async resolve(targetId: string): Promise<BaseTransport | null> {
    // Overrides take priority — stubs bypass pool and store entirely
    const override = this.overrides.get(targetId)
    if (override) return override

    const pooled = this.pool.get(targetId)
    if (pooled) return pooled

    // A register(), deregister() or destroy() that ran during the read had no
    // transport here to evict. Pooled anyway, the old descriptor's connection
    // outlives the target it was replaced or removed under.
    let descriptor: TargetDescriptor | null
    let before: number
    do {
      before     = this.evictions
      descriptor = await this.store.get(targetId)
    } while (before !== this.evictions && !this.closed)
    if (!descriptor || this.closed) return null

    // Another resolve() for the same target may have raced ahead while the
    // store read was in flight — keep whichever transport landed first so
    // the pool stays the single owner of a target's connection.
    const raced = this.pool.get(targetId)
    if (raced) return raced

    this.onDescriptor(descriptor)
    const transport = this.createTransport(descriptor)
    transport.signers = this.signers
    this.pool.set(targetId, transport)
    return transport
  }

  evict(targetId: string) {
    this.evictions++
    const transport = this.pool.get(targetId)
    if (transport instanceof WebSocketTransport || transport instanceof BrokerTransport) transport.destroy()
    this.pool.delete(targetId)
  }

  // Terminal: destroy()'s, and nothing is pooled after it.
  evictAll() {
    this.closed = true
    for (const id of this.pool.keys()) this.evict(id)
  }

  // ─── Private ─────────────────────────────────────────────

  private createTransport(descriptor: TargetDescriptor): BaseTransport {
    // Retries happen inside the transport, so the observer has to be handed
    // down — the conduit layer only ever sees the final result.
    // A target's own resilience wins over the conduit's, field by field, so a
    // descriptor that states one number keeps the conduit's answer for the
    // rest. The transport is built once per pooled connection and register()
    // evicts, so changed resilience takes effect on the next resolve.
    const own = descriptor.resilience ?? {}

    const httpOpts = {
      timeout_ms:         own.timeout_ms            ?? this.opts.timeout_ms,
      retry_limit:        own.retry_limit           ?? this.opts.retry_limit,
      deadline_ms:        own.deadline_ms           ?? this.opts.deadline_ms,
      max_response_bytes: own.max_response_bytes    ?? this.opts.max_response_bytes,
      onRetry: (req: ConduitRequest, err: ConduitError, attempt: number) =>
        this.safe('onRetry', () => this.observers.onRetry?.(observedRequest(req), err, attempt)),
    }

    // A broker is a kind, not a protocol: how it is reached is still the
    // protocol slot, and what it is — subscribed to, never sent to — is this.
    if (descriptor.kind === 'broker') return new BrokerTransport(descriptor, this.credentials, httpOpts)

    switch (descriptor.protocol) {
      case 'http':
        return new HttpTransport(descriptor, this.credentials, httpOpts)

      case 'websocket': {
        const ws = new WebSocketTransport(descriptor, this.credentials, {
          timeout_ms:         httpOpts.timeout_ms,
          retry_limit:        httpOpts.retry_limit,
          deadline_ms:        httpOpts.deadline_ms,
          max_response_bytes: httpOpts.max_response_bytes,
          onRetry:            httpOpts.onRetry,
        })
        // Guarded: this fires from a reconnect timer with no caller to
        // catch it, so a throwing observer would surface as an unhandled
        // rejection rather than a failed request.
        ws.onReconnect = (target) => this.safe('onReconnect', () => this.observers.onReconnect?.(target))
        return ws
      }

      case 'unix':
        // Same options as HTTP — the unix transport is the HTTP transport
        // over a socket, so retries, deadline and body caps all apply.
        return new UnixTransport(descriptor, this.credentials, httpOpts)

      case 'ssh':
      case 'nats':
      default:
        return new NotImplementedTransport(
          descriptor, this.credentials, descriptor.protocol
        )
    }
  }
}
