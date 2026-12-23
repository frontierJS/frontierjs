// @ts-check
// delegation.js — a principal with a delegate, graded as the two callers it is.
//
// `delegated(person, bot)` in `@frontierjs/toolbelt/gate` puts the pair on one
// principal. A question is asked whole of the person, then whole of the bot's
// standing under the person's id, and both must pass (`FJS-D2589`). The split is
// made at the outermost entry point, so nothing below it knows there are two; a
// policy evaluated without it is refused in `claimValue`, or it would answer for
// the person alone.
//
// Its own module with no driver beneath it, as from-gate.js is: plugins/gate.js
// imports it and is loaded under Node.

import { isDelegated, standingsOf } from '@frontierjs/toolbelt/gate'
import { AccessDeniedError } from './plugin.js'

/**
 * The two principals behind `auth`, or null where it is an ordinary one. A
 * malformed delegate is refused, never read as the person alone.
 * @param {any} auth
 * @returns {any[] | null}
 */
export function standings(auth) {
  if (!isDelegated(auth)) return null
  try { return standingsOf(auth) }
  catch { throw new AccessDeniedError('The delegate on this principal is malformed, so it reaches nothing', {}) }  // the one thing it throws for
}

// The two halves of a flavor, each its own object: the gate's levels and the
// hoisted field answers are cached on `_flavor`, and a half sharing the pair's
// would read the other's (`FJS-722`).
/** @type {WeakMap<object, { auth: any, halves: { auth: any }[] }>} */
const HALVES = new WeakMap()

/**
 * This ctx as each of its two standings, or null where the caller is one.
 * @param {any} ctx
 * @returns {any[] | null}
 */
export function standingCtxs(ctx) {
  const auth = ctx.auth
  if (!isDelegated(auth)) return null
  const home = ctx._flavor ?? ctx
  let hit = HALVES.get(home)
  if (!hit || hit.auth !== auth)
    HALVES.set(home, hit = { auth, halves: /** @type {any[]} */ (standings(auth)).map(a => ({ auth: a })) })
  return hit.halves.map(half => Object.create(ctx, {
    auth:    { value: half.auth, enumerable: true },
    _flavor: { value: half },
  }))
}

/**
 * Does every standing this caller has pass? One ask for an ordinary caller.
 * @param {any} ctx
 * @param {(ctx: any) => boolean} ask
 */
export function everyStanding(ctx, ask) {
  const pair = standingCtxs(ctx)
  return pair ? pair.every(ask) : ask(ctx)
}

/**
 * The tenant both standings name. `undefined` where they disagree, which is no
 * tenant at all rather than *none in scope*. A standing naming none disagrees,
 * except under `asSystem()`, which a claim scopes only where there is one.
 * @param {any} auth
 * @param {string} claim
 * @param {boolean} [system]
 */
export function sharedClaim(auth, claim, system = false) {
  const pair = standings(auth)
  if (!pair) return auth?.[claim] ?? null
  const [a, b] = pair.map(p => p[claim] ?? null)
  if (system && (a == null || b == null)) return a ?? b
  return a === b || (a != null && b != null && String(a) === String(b)) ? a : undefined
}
