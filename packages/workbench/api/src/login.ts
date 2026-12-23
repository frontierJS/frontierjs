// api/src/login.ts
// POST /door/login -- the pass-phrase (`WORKBENCH_KEY`) in, a session token
// out. The member is the one person whose machine this is; the row is made at
// the first login. The comparison is constant-time and a refusal says nothing
// about which half was wrong.
//
// The token it answers is a shell on this machine, so a page from anywhere else
// is refused before the key is read, and guesses are counted.

import { timingSafeEqual } from 'node:crypto'
import { BadRequest, Forbidden, Unauthorized } from '@frontierjs/junction'
import { rateLimitHook } from '@frontierjs/junction/hooks'
import type { TransportContext } from '@frontierjs/junction'

import type { WorkbenchAuth } from './auth.ts'
import { hostRefusal, originRefusal } from './domain/local/local-page.ts'

type Db = { asSystem: () => any }

/** The one member's nick. */
export const OWNER = 'owner'

export const LOGIN_PATH = '/door/login'

/** Tries at the key in a minute, right or wrong. */
export const LOGINS_PER_MINUTE = 10

const same = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// profileExternalId is who the member is linked to in the team chat; the Messages
// screen filters on it, and a page that never heard it would show an unlinked prompt.
const DOOR_MEMBER = { id: true, nick: true, profileExternalId: true } as const

export function loginRoute (db: Db, auth: WorkbenchAuth, opts: { key: string, host: string }) {
  // One bucket for the whole door: every caller on this machine has the one
  // address, and the right key is counted too, or a guesser would never wait.
  const limitGuesses = rateLimitHook({
    max: LOGINS_PER_MINUTE, window: '1 minute', key: () => 'door',
    message: 'Too many tries at the key. Wait a minute and try again.',
  })

  return async (ctx: TransportContext): Promise<Response> => {
    // Before the count: a page elsewhere can send a login it cannot read the
    // answer to, and would otherwise spend the owner's tries.
    const refused = hostRefusal(ctx.headers.host, opts.host) ?? originRefusal(ctx.headers.origin, 'sign in to this machine')
    if (refused) throw new Forbidden(refused)
    limitGuesses(ctx as never)

    const body = (ctx.body ?? {}) as { key?: unknown }
    if (typeof body.key !== 'string' || !body.key) throw new BadRequest('A login is { key }, the pass-phrase in WORKBENCH_KEY.')
    if (!same(body.key, opts.key)) throw new Unauthorized('That is not this machine\'s key.')

    const sys = db.asSystem()
    const member = await sys.member.findFirst({ where: { nick: OWNER }, select: DOOR_MEMBER })
      ?? await sys.member.create({ data: { nick: OWNER }, select: DOOR_MEMBER })

    const { token, expiresAt } = await auth.mint(member.id)
    return ctx.json({ token, expiresAt, member }, 200)
  }
}

export const ME_PATH     = '/door/me'
export const LOGOUT_PATH = '/door/logout'

/** GET /door/me -- who the bearer is, or 401. The page's restore on a reload. */
export function meRoute (db: Db) {
  return async (ctx: TransportContext): Promise<Response> => {
    if (!ctx.user) throw new Unauthorized('Not signed in.')
    const member = await db.asSystem().member.findFirst({ where: { id: Number(ctx.user.id) }, select: DOOR_MEMBER })
    if (!member) throw new Unauthorized('Not signed in.')
    return ctx.json(member, 200)
  }
}

/** POST /door/logout -- revokes the bearer's session. */
export function logoutRoute (auth: WorkbenchAuth) {
  return async (ctx: TransportContext): Promise<Response> => {
    const token = /^Bearer (.+)$/i.exec(ctx.headers.authorization ?? '')?.[1]
    if (token) await auth.logout(token)
    return ctx.json({ revoked: !!token }, 200)
  }
}
