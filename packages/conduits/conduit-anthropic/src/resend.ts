// src/resend.ts — when a refused request is sent a second time (FJS-D2326).
//
// A 429 and a 529 are the vendor refusing at the door, before anything ran, so
// nothing was billed and one more send is safe. A timeout, a dropped
// connection and a 500 may have run, so none of them is resent. The door
// (`door.ts`) and `streamMessage` both resend through this file; a third
// caller adds here rather than copying the rule.

import type { AnthropicFailure } from './errors.ts'

/** A 429 that carries no `retry-after` is waited out this long before the one resend. */
export const RESEND_WAIT_MS = 1_000
/** Past this the caller is better placed to decide than a call holding the question open. */
export const RESEND_WAIT_CAP_MS = 30_000

/** Refused before it ran, so unbilled and safe to send again. */
export const resendable = (f: AnthropicFailure) => f.status === 429 || f.status === 529 || f.code === 'overloaded_error'

/** Resolves true after `ms`, false if `signal` fires first. */
export function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve(false)
    const finish = (waited: boolean) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(waited) }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(true), ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
