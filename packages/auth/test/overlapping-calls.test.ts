// test/overlapping-calls.test.ts
//
// Two calls that both read before either writes. Each row sends the pair with no
// await between them and asks what is left afterwards; the count of what was
// accepted is part of the answer, since a refusal after the write is too late.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { makeAuth, TEST_KEY, type Harness } from './harness.ts'
import { connector, refusedWith, type Connector } from './connector.ts'
import { defineProvider } from '../oauth.ts'
import { totp } from '../totp.ts'

const PW  = 'pw-overlap-1'
const NEW = 'pw-overlap-2'
const ID  = { providerId: 'sub', email: 'x@x.com', isEmailVerified: true, name: 'X' } as any

let h: Harness
let link: any
let seq = 0
const realFetch = globalThis.fetch

beforeAll(async () => {
  h = await makeAuth({
    encryptionKey: TEST_KEY,
    totpDrift: 10,
    oauthProviders: { google: defineProvider({ name: 'google', preset: 'google', clientId: 'c', clientSecret: 's' }) },
    onOAuthLinkRequested: async (m) => { link = m },
  })
})
afterAll(() => { globalThis.fetch = realFetch; h.cleanup() })

const together = async (...calls: Array<Promise<unknown>>) =>
  (await Promise.allSettled(calls)).filter(r => r.status === 'fulfilled').length
const outcome  = (p: Promise<unknown>) => p.then(() => 'accepted', (e: Error) => e.constructor.name)
const rows     = (userId: string, type: string) => h.sys.credential.findMany({ where: { userId, type } })

async function person() {
  const email = `overlap-${seq++}@example.com`
  const { id } = await h.auth.createUser({ email, password: PW })
  return { id: String(id), email }
}

async function enrolled() {
  const u = await person()
  const { secret } = await h.auth.setupTotp!(u.id)
  await h.auth.confirmTotp!(u.id, totp(secret, new Date()))
  return { ...u, secret }
}

describe('a sign-in overlapping a new password', () => {
  // Cost 4 stands in for an imported hash: the sign-in rewrites it at full cost,
  // which is the write that used to put the old password back.
  test.each([12, 4])('at bcrypt cost %d leaves only the new password, and no session from the old', async (cost) => {
    for (const how of ['change', 'reset']) for (const lead of [0, 120]) {
      const u = await person()
      const value = await Bun.password.hash(PW, { algorithm: 'bcrypt', cost })
      await h.sys.credential.updateMany({ where: { userId: u.id, type: 'password' }, data: { value } })
      if (how === 'reset') await h.requestReset(u.email)

      const login  = outcome(h.auth.login(u.email, PW))
      await Bun.sleep(lead)
      const renew  = how === 'reset' ? h.auth.confirmPasswordReset!(h.resetToken(), NEW) : h.auth.changePassword!(u.id, NEW)
      await Promise.all([login, renew])

      expect(await h.sys.session.count({ where: { userId: u.id } })).toBe(0)
      expect(await outcome(h.auth.login(u.email, PW))).toBe('InvalidCredentialsError')
      expect(await outcome(h.auth.login(u.email, NEW))).toBe('accepted')
    }
  }, 30_000)

  // The veto is the app's own code and can take any time, so it is the wide window.
  test('that lands while onLogin runs ends the session it was about to hand out', async () => {
    let entered = () => {}, release = () => {}
    const inside = new Promise<void>(r => { entered = r }), go = new Promise<void>(r => { release = r })
    let hold = true
    const g = await makeAuth({ onLogin: async () => { if (hold) { hold = false; entered(); await go } } })
    try {
      const { id } = await g.auth.createUser({ email: 'v@x.com', password: PW })
      const login = outcome(g.auth.login('v@x.com', PW))
      await inside
      await g.auth.changePassword!(String(id), NEW)
      release()
      expect(await login).toBe('InvalidCredentialsError')
      expect(await g.sys.session.count({ where: { userId: id } })).toBe(0)
    } finally { g.cleanup() }
  })
})

describe('a thing good for one use, spent twice at once', () => {
  test('a reset link sets one password', async () => {
    const u = await person()
    await h.requestReset(u.email)
    const t = h.resetToken()
    expect(await together(h.auth.confirmPasswordReset!(t, 'pw-a'), h.auth.confirmPasswordReset!(t, 'pw-b'))).toBe(1)
    expect(await rows(u.id, 'password')).toHaveLength(1)
  })

  test('a mailed OAuth link signs in once', async () => {
    const u  = await h.sys.user.create({ data: { email: `ov-${seq++}@example.com` } })
    const id = { ...ID, providerId: `s-${u.id}`, email: u.email }
    await h.auth.oauthResolve('google', id)
    const token = link.token
    // Attached already, so nothing unique is written and only the link is left to refuse the second.
    await h.sys.user.update({ where: { id: u.id }, data: { isEmailVerified: true } })
    await h.sys.credential.create({ data: { userId: u.id, type: 'oauth:google', value: id.providerId, isLinked: true } })
    expect(await together(h.auth.confirmOAuthLink(token, 'google', id), h.auth.confirmOAuthLink(token, 'google', id))).toBe(1)
    expect(await h.sys.session.count({ where: { userId: u.id } })).toBe(1)
  })

  test('an OAuth flow reaches the provider once', async () => {
    const { state } = await h.auth.oauthBegin('google', { redirectUri: 'https://a.test/cb', returnTo: null })
    let exchanges = 0
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes('token')) { exchanges++; return Response.json({ access_token: 'at', token_type: 'bearer' }) }
      return Response.json({ sub: 'flow', email: 'flow@x.com', email_verified: true })
    }) as any
    const back = () => h.auth.oauthCallback('google', { code: 'c', state, cookieState: state, redirectUri: 'https://a.test/cb' })
    try { expect(await together(back(), back())).toBe(1) } finally { globalThis.fetch = realFetch }
    expect(exchanges).toBe(1)
  })
})

describe('changes to how an account signs in, sent twice at once', () => {
  test('disconnecting both providers leaves one', async () => {
    const u = await h.sys.user.create({ data: { email: `ov-${seq++}@example.com`, isEmailVerified: true } })
    const ids: string[] = []
    for (const p of ['google', 'github'])
      ids.push(String((await h.sys.credential.create({ data: { userId: u.id, type: `oauth:${p}`, value: `${p}-${u.id}` } })).id))
    expect(await together(...ids.map(id => h.auth.removeConnection(String(u.id), id)))).toBe(1)
    expect(await h.sys.credential.count({ where: { userId: u.id } })).toBe(1)
  })

  test('confirming or regenerating leaves ten recovery codes', async () => {
    const u = await person()
    const { secret } = await h.auth.setupTotp!(u.id)
    const code = totp(secret, new Date())
    expect(await together(h.auth.confirmTotp!(u.id, code), h.auth.confirmTotp!(u.id, code))).toBe(1)
    expect(await rows(u.id, 'recoveryCode')).toHaveLength(10)
    await together(h.auth.regenerateRecoveryCodes!(u.id), h.auth.regenerateRecoveryCodes!(u.id))
    expect(await rows(u.id, 'recoveryCode')).toHaveLength(10)
  })

  test('setting up leaves one enrollment, and one live factor', async () => {
    const u = await person()
    const [a, b] = await Promise.all([h.auth.setupTotp!(u.id), h.auth.setupTotp!(u.id)])
    expect(await rows(u.id, 'totpPending')).toHaveLength(1)
    let confirmed = 0
    for (const { secret } of [a, b])
      if (await outcome(h.auth.confirmTotp!(u.id, totp(secret, new Date()))) === 'accepted') confirmed++
    expect(confirmed).toBe(1)
    expect(await rows(u.id, 'totp')).toHaveLength(1)
  })

  test('a burst of wrong codes spends the enrollment, and the right one behind it is refused', async () => {
    const u = await person()
    const { secret } = await h.auth.setupTotp!(u.id)
    const right = totp(secret, new Date())
    const wrong = right === '000000' ? '000001' : '000000'
    const burst = Array.from({ length: 29 }, () => h.auth.confirmTotp!(u.id, wrong))
    expect(await together(...burst, h.auth.confirmTotp!(u.id, right))).toBe(0)
    expect(await rows(u.id, 'totpPending')).toHaveLength(0)
    expect(await rows(u.id, 'totp')).toHaveLength(0)
  })
})

describe('an authorized app’s refresh token', () => {
  let offset = 0
  let c: Connector
  beforeAll(async () => { c = await connector({ now: () => new Date(Date.now() + offset) }) })
  afterAll(() => c.h.cleanup())
  const first = async () => {
    const a = await c.approve()
    return { ...a, refresh: (await c.exchange(a)).body.refresh_token as string }
  }

  test('presented two rotations late revokes the app', async () => {
    const a  = await first()
    const r1 = (await c.refresh(a.refresh)).body.refresh_token
    offset += 31_000
    const r2 = (await c.refresh(r1)).body.refresh_token
    offset += 31_000
    refusedWith(await c.refresh(a.refresh), 'invalid_grant')
    refusedWith(await c.refresh(r2), 'invalid_grant')
    const reuse = await c.h.sys.auditTrail.findMany({ where: { operation: 'app.reuse-refused' } })
    expect(reuse.some((e: any) => e.meta.userId === a.userId)).toBe(true)
  })

  test('retired hashes are swept with the app', async () => {
    const a  = await first()
    const r1 = (await c.refresh(a.refresh)).body.refresh_token
    await c.refresh(r1)
    const kept = () => c.h.sys.credential.count({ where: { userId: a.userId, type: 'retiredRefresh' } })
    expect(await kept()).toBe(1)
    await (c.h.auth as any).cleanup.sweepNow()
    expect(await kept()).toBe(1)
    offset += 31 * 86_400_000
    await (c.h.auth as any).cleanup.sweepNow()
    expect(await kept()).toBe(0)
  })

  test('just handed out survives a late retry of the one before it', async () => {
    const dead: number[] = []
    // The retry reads the row at a different point for each lead.
    for (let lead = 0; lead < 12; lead++) {
      const a  = await first()
      const call = (refreshToken: string) => (c.h.auth as any).refreshAuthorizedApp({ refreshToken, clientId: a.clientId, audience: 'http://localhost/mcp' })
      const r1 = (await call(a.refresh)).refreshToken
      const retry = call(a.refresh).catch(() => null)
      for (let i = 0; i < lead; i++) await Promise.resolve()
      const next = await call(r1).catch(() => null)
      await retry
      if (next && await outcome(call(next.refreshToken)) !== 'accepted') dead.push(lead)
    }
    expect(dead).toEqual([])
  }, 30_000)
})
