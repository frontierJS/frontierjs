// A caller acting for somebody without being them.
//
// Four do: an operator inside a support episode resolves as the subject
// (`SessionContext.support`), an agent over `/mcp` holds the person's session
// (`FJS-D258`), and an authorized app holds an access token the person approved
// (`SessionContext.authorizedApp`, `FJS-D1950`), and a bot a person asked is
// carried on the person's principal (`app.withDelegate`, `FJS-D2589`). Reading through any is what it
// is for. A write that OUTLIVES the episode or the approval is not — a key
// minted, a password changed, a browser subscribed to the person's push —
// because the ceiling it set has then been escaped for good, and the trail
// shows an ordinary write (`FJS-1795`, `FJS-D628`).
//
// One owner, here beside the fields it reads: a hand copy of the test is
// the copy a new door forgets.

import { delegated, delegateOf, isDelegated, standingsOf } from '@frontierjs/toolbelt/gate'
import { Forbidden } from '../core/errors.ts'

export { delegateOf, isDelegated, standingsOf }

/**
 * WHO a cache, an idempotency key or a rate limit belongs to: the caller's id,
 * and the bot's beside it where one is acting for them. A bot is answered less
 * than its person is, so a key holding only the person's id hands each the
 * other's answer. Null for a guest.
 */
export function callerKey(user: { id?: unknown } | null | undefined): string | null {
  const acting = delegateOf(user)
  const id     = user?.id as string | undefined
  return acting ? `${id}\u0000${String(acting.id)}` : id ?? null
}

/** The delegate as itself, its own id back on it: who a resolver is asked about. Null where nobody is acting. */
export function delegateAsItself(user: unknown): Record<string, unknown> | null {
  const acting = delegateOf(user)
  return acting && { ...acting.standing, id: acting.id }
}

/**
 * `user` with claims on it. A pair takes each side's own, and is rebuilt from
 * both: spreading the person's over it would leave the bot graded on none.
 */
export function withClaims(
  user:     object,
  claims:   Record<string, unknown> | null | undefined,
  delegate: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const pair = standingsOf(user)
  if (!pair) return { ...user, ...claims }
  return delegated({ ...pair[0], ...claims }, { ...delegateAsItself(user), ...delegate })
}

/** Throws 403 when a bot is acting for `user`. For work kept past the call, which would run as the person alone. */
export function refusePair(user: unknown, what: string): void {
  const acting = delegateOf(user)
  if (acting) throw new Forbidden(
    `Cannot ${what} as a ${acting.type} acting for somebody — it would go on under the ` +
    'person\'s standing alone. The person can do it themselves.'
  )
}

/**
 * Throws 403 when `user` is a support episode, an authorized app or a person a
 * bot is acting for, or the call came over `/mcp`. `what` completes "Cannot …" for the person refused. A caller
 * who is none of these passes, which is what every test of a refusal asserts beside it (`FJS-351`).
 */
export function refuseDelegated(
  // `user` keeps a TransportContext (which has no `transport`) assignable.
  ctx:  { transport?: string, user?: unknown },
  user: { support?: unknown, authorizedApp?: unknown } | null | undefined,
  what: string,
): void {
  if (user?.support) throw new Forbidden(
    `Cannot ${what} while acting as another user — it would outlive the support ` +
    'session. End the episode first; this account is not yours to change.'
  )
  refusePair(user, what)
  if (user?.authorizedApp) throw new Forbidden(
    `Cannot ${what} from an authorized app — it would outlive the approval the person ` +
    'gave it. The person signed in to the app can do it there.'
  )
  if (ctx.transport === 'mcp') throw new Forbidden(
    `Cannot ${what} from an agent's tool call — it would outlive the session the agent ` +
    'was handed. The person signed in to the app can do it there.'
  )
}
