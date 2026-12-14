/*
 * fault.js — the words for a failure, and three answers about each.
 *
 * Every layer that may try again asks the same thing of a failure: could the
 * same request succeed, does it say the other side is unwell, and who can do
 * something about it. Conduit asks it of a call it made, caravan of a job that
 * threw, junction of the answer it is about to give. One list, so a kind named
 * by one layer is read the same way by the next (`FJS-D201`, `FJS-D655`).
 *
 * ─── What it does NOT decide ───────────────────────────────────────────────
 *
 * Which kind a given failure IS. Conduit reads a status the target answered,
 * litestone names a kind on each error class, junction reads both. A 404 a
 * target answered is `client_error` and a 404 this app answers is `not_found`:
 * the same status, classified by whoever saw it.
 *
 * `retryable` here is the kind's own answer. One request's answer may be
 * narrower: a timeout on a request that cannot be replayed is not retryable,
 * and the fault a thrown value carries says so (`FJS-D194`).
 */

// ─── the kinds ────────────────────────────────────────────────────────────────
//
// `audience` is who acts: the `caller` is the program that sent the request,
// the `user` is the person behind it, the `operator` runs one of the two ends.

const TABLE = {
  // An answer this app gives a caller (`FJS-D2540`).
  invalid_request:   { retryable: false, tripsBreaker: false, audience: 'caller'   },
  unauthenticated:   { retryable: false, tripsBreaker: false, audience: 'user'     },
  forbidden:         { retryable: false, tripsBreaker: false, audience: 'user'     },
  not_found:         { retryable: false, tripsBreaker: false, audience: 'caller'   },
  contended:         { retryable: true,  tripsBreaker: false, audience: 'caller'   },
  duplicate:         { retryable: false, tripsBreaker: false, audience: 'user'     },
  refused:           { retryable: false, tripsBreaker: false, audience: 'user'     },
  rate_limited:      { retryable: true,  tripsBreaker: false, audience: 'caller'   },
  timeout:           { retryable: true,  tripsBreaker: true,  audience: 'caller'   },
  unavailable:       { retryable: true,  tripsBreaker: true,  audience: 'caller'   },
  not_implemented:   { retryable: false, tripsBreaker: false, audience: 'caller'   },
  internal:          { retryable: false, tripsBreaker: true,  audience: 'operator' },

  // A call this app made to another system. A 4xx is the target answering, so
  // it says nothing of the target's health and stays off the breaker.
  target_not_found:  { retryable: false, tripsBreaker: false, audience: 'operator' },
  connection_failed: { retryable: true,  tripsBreaker: true,  audience: 'operator' },
  auth_failed:       { retryable: false, tripsBreaker: false, audience: 'operator' },
  server_error:      { retryable: true,  tripsBreaker: true,  audience: 'operator' },
  stream_error:      { retryable: false, tripsBreaker: false, audience: 'operator' },
  client_error:      { retryable: false, tripsBreaker: false, audience: 'caller'   },
  invalid_response:  { retryable: false, tripsBreaker: false, audience: 'operator' },
  circuit_open:      { retryable: true,  tripsBreaker: false, audience: 'caller'   },
  overloaded:        { retryable: true,  tripsBreaker: false, audience: 'caller'   },
  redirected:        { retryable: false, tripsBreaker: false, audience: 'operator' },
  aborted:           { retryable: true,  tripsBreaker: false, audience: 'caller'   },
}

for (const row of Object.values(TABLE)) Object.freeze(row)

/** Every kind, each with `{ retryable, tripsBreaker, audience }`. */
export const FAULTS = Object.freeze(TABLE)

/** The kinds, as a list a suite can walk. */
export const FAULT_KINDS = Object.freeze(Object.keys(TABLE))

/** Is this one of the kinds? A string off a wire is not one until asked. */
export function isFaultKind(value) {
  return typeof value === 'string' && Object.hasOwn(TABLE, value)
}

// ─── the fault a thrown value carries ─────────────────────────────────────────

/**
 * The fault of one failure: its kind, and what is true of THIS request.
 *
 * `retryable` is the kind's answer unless `over` narrows it. `indeterminate`
 * says the request left and its outcome is unknown, which is never retryable:
 * sending it again may apply it twice.
 */
export function fault(kind, over = {}) {
  if (!isFaultKind(kind)) throw new TypeError(`fault: '${String(kind)}' is not a fault kind`)
  const indeterminate = over.indeterminate === true
  const out = {
    kind,
    retryable: indeterminate ? false
      : typeof over.retryable === 'boolean' ? over.retryable
      : TABLE[kind].retryable,
    indeterminate,
  }
  if (typeof over.retryAfterMs === 'number' && Number.isFinite(over.retryAfterMs) && over.retryAfterMs > 0) {
    out.retryAfterMs = over.retryAfterMs
  }
  return Object.freeze(out)
}

/**
 * The fault a thrown value carries as `fault`, or null.
 *
 * A `fault` naming a kind this list does not hold answers null, so a reader
 * falls back to its own classification and no unknown word passes through.
 */
export function faultOf(value) {
  const carried = value != null && typeof value === 'object' ? value.fault : undefined
  if (carried == null || typeof carried !== 'object' || !isFaultKind(carried.kind)) return null
  return fault(carried.kind, carried)
}
