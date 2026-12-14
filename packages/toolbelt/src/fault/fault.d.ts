/*
 * fault.d.ts — the kit's types, hand-written.
 *
 * `FaultKind` is a union of literals, which the generator cannot derive from a
 * frozen table, and junction and conduit both narrow on it.
 */

/** A kind of failure. The list is `FAULT_KINDS`. */
export type FaultKind =
  | 'invalid_request' | 'unauthenticated' | 'forbidden' | 'not_found'
  | 'contended' | 'duplicate' | 'refused' | 'rate_limited' | 'timeout'
  | 'unavailable' | 'not_implemented' | 'internal'
  | 'target_not_found' | 'connection_failed' | 'auth_failed' | 'server_error'
  | 'stream_error' | 'client_error' | 'invalid_response' | 'circuit_open'
  | 'overloaded' | 'redirected' | 'aborted'

/** Who can do something about a failure. */
export type FaultAudience = 'caller' | 'user' | 'operator'

/** A kind's three answers. */
export interface FaultColumns {
  /** Could the same request succeed if sent again. */
  readonly retryable:    boolean
  /** Does it say the side that answered is unwell. */
  readonly tripsBreaker: boolean
  readonly audience:     FaultAudience
}

/** Every kind, each with its three answers. */
export const FAULTS: Readonly<Record<FaultKind, FaultColumns>>

/** The kinds, as a list a suite can walk. */
export const FAULT_KINDS: readonly FaultKind[]

/** Is this one of the kinds? */
export function isFaultKind(value: unknown): value is FaultKind

/** The fault of one failure. */
export interface Fault {
  readonly kind:          FaultKind
  /** True of THIS request, which may be narrower than the kind's answer. */
  readonly retryable:     boolean
  /** The request left and its outcome is unknown. Never retryable. */
  readonly indeterminate: boolean
  /** The earliest the other side will take the work again. */
  readonly retryAfterMs?: number
}

/**
 * The fault of one failure. `retryable` is the kind's answer unless `over`
 * narrows it, and `indeterminate` makes it false. Throws on a kind the list
 * does not hold.
 */
export function fault(
  kind:  FaultKind,
  over?: { retryable?: boolean, indeterminate?: boolean, retryAfterMs?: number },
): Fault

/** The fault a thrown value carries as `fault`, or null when it names none. */
export function faultOf(value: unknown): Fault | null
