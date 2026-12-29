// test/sign-in-routes.test.ts
//
// What the raw routes do with the credentials a request ARRIVES carrying: which
// one is read, which session a sign-in ends, and what a limiter keys on. Over
// `app.http.fetch`, so the cookies and headers are the transport's own.

import { describe, test, expect, beforeAll, afterAll, afterEach } from 'bun:test'
import { channels, createApp, createService } from '@frontierjs/junction'
import { auth as authPlugin } from '../plugin.ts'
import { defineProvider, OAUTH_STATE_COOKIE } from '../oauth.ts'
import { totp } from '../totp.ts'
import { makeAuth, signedIn, TEST_KEY, type Harness } from './harness.ts'
import { appWith, json, raw, cookieOf, cookieValue } from './audit-routes-http.ts'

const PW         = 'pw-routes-1'
const PUBLIC_URL = 'http://localhost'
const bearer     = (token: string) => ({ authorization: `Bearer ${token}` })

let h: Harness
let app: any
let magic: any
let seq = 0
let arrived: () => void = () => {}
const failures: any[] = []
const realFetch = globalThis.fetch

beforeAll(async () => {
  h = await makeAuth({
    encryptionKey: TEST_KEY,
    oauthFlowTtl: '30 minutes',
    oauthReturnToAllow: ['/dash'],
    oauthProviders: { google: defineProvider({ name: 'google', preset: 'google', clientId: 'cid', clientSecret: 'sec' }) },
    onMagicLinkRequested: async (m) => { magic = m; arrived() },
    onLoginFailed: async (e) => { failures.push(e) },
  })
  app = await appWith(h.auth, {
    cookieAuth: true,
    canStartSupport: ({ operator }) => String(operator.email).startsWith('admin'),
    services: { standingLevel: () => 5 },
    oauth: { errorRedirect: '/sign-in', rateLimit: { max: 10_000, window: '15 minutes' } },
  }, { publicUrl: PUBLIC_URL })
})
afterEach(() => { globalThis.fetch = realFetch })
afterAll(() => h.cleanup())

async function person(tag = 'p', env = h) {
  const email = `${tag}-${seq++}@example.com`
  const { id } = await env.auth.createUser({ email, password: PW })
  await env.sys.user.update({ where: { id }, data: { isEmailVerified: true } })
  const { token } = signedIn(await env.auth.login(email, PW))
  return { id: String(id), email, token }
}
const alive = async (token: string, env = h) => (await env.auth.verifySession(token)) !== null

/** One whole provider round trip in one browser, arriving with `cookies`. */
async function oauthSignIn(email: string, cookies = '', query = '') {
  const begun = await raw(app, 'GET', `/auth/oauth/google${query}`)
  const state = cookieValue(begun, OAUTH_STATE_COOKIE)!
  globalThis.fetch = (async (url: string) => String(url).includes('token')
    ? Response.json({ access_token: 'at', token_type: 'bearer' })
    : Response.json({ sub: `sub-${email}`, email, email_verified: true, name: 'X' })) as any
  const res = await raw(app, 'GET', `/auth/oauth/google/callback?code=c&state=${state}`, {
    headers: { cookie: `${OAUTH_STATE_COOKIE}=${state}${cookies ? `; ${cookies}` : ''}` },
  })
  return { begun, res }
}

describe('a sign-in ends the session it arrived with', () => {
  test('by a magic link', async () => {
    const u   = await person()
    const got = new Promise<void>(r => { arrived = r })
    await h.auth.requestMagicLink!(u.email)
    await got
    const res = await json(app, 'POST', '/auth/magic-link/verify', { token: magic.token }, bearer(u.token))
    expect(res.status).toBe(200)
    expect(await alive(u.token)).toBe(false)
  })

  test('by a provider, clearing a half-finished login too', async () => {
    const u = await person()
    const { res } = await oauthSignIn(u.email, `session=${u.token}`)
    expect(cookieValue(res, 'session')).toBeTruthy()
    expect(await alive(u.token)).toBe(false)
    expect(cookieOf(res, 'login_challenge')).toMatch(/^login_challenge=;.*Max-Age=0/)
  })

  test('by a registration', async () => {
    const u   = await person()
    const res = await json(app, 'POST', '/auth/register', { email: `new-${seq++}@example.com`, password: PW }, { cookie: `session=${u.token}` })
    expect(res.status).toBe(201)
    expect(await alive(u.token)).toBe(false)
  })

  test('and an onLogout that throws does not refuse the sign-in', async () => {
    const g = await makeAuth({ onLogout: async () => { throw new Error('hook down') } })
    const error = console.error
    console.error = () => {}
    try {
      const on  = await appWith(g.auth)
      const u   = await person('p', g)
      const res = await json(on, 'POST', '/auth/login', { email: u.email, password: PW }, bearer(u.token))
      expect(res.status).toBe(200)
      expect(typeof res.body.token).toBe('string')
    } finally { console.error = error; g.cleanup() }
  })
})

describe('a session token in x-api-key', () => {
  test('is the session logout ends, ahead of the cookie', async () => {
    const [a, b] = [await person(), await person()]
    expect((await raw(app, 'POST', '/auth/logout', { headers: { 'x-api-key': a.token, cookie: `session=${b.token}` } })).status).toBe(200)
    expect([await alive(a.token), await alive(b.token)]).toEqual([false, true])
  })

  test('an API key there is no session, so logout ends the cookie’s', async () => {
    const u = await person()
    const { key } = await h.auth.createApiKey!(u.id, { name: 'k' } as any) as any
    await raw(app, 'POST', '/auth/logout', { headers: { 'x-api-key': key, cookie: `session=${u.token}` } })
    expect([await alive(u.token), await alive(key)]).toEqual([false, true])
  })
})

describe('support mode', () => {
  const start = (data: object, headers: Record<string, string>) => json(app, 'POST', '/auth/support/start', data, headers)

  test('an operator’s API key does not turn somebody else’s session into an episode', async () => {
    const [admin, low, subject] = [await person('admin'), await person('low'), await person()]
    const { key } = await h.auth.createApiKey!(admin.id, { name: 'k' } as any) as any
    const res = await start({ subjectId: subject.id, reason: 'r' }, { 'x-api-key': key, cookie: `session=${low.token}` })
    expect(res.status).toBe(401)
    expect((await h.auth.verifySession(low.token))!.id).toBe(low.id)
  })

  test('a blank reason is a 400, and an unreadable ttl is the cap', async () => {
    const [admin, subject] = [await person('admin'), await person()]
    expect((await start({ subjectId: subject.id, reason: '   ' }, bearer(admin.token))).status).toBe(400)
    const res = await start({ subjectId: subject.id, reason: 'r', ttl: 'abc' }, bearer(admin.token))
    expect(Math.round((Date.parse(res.body.endsAt) - Date.now()) / 60_000)).toBe(30)
  })

  test('ending an episode that already lapsed closes the socket opened in it', async () => {
    let offset = 0
    const g  = await makeAuth({ encryptionKey: TEST_KEY }, { now: () => new Date(Date.now() + offset) })
    const on: any = createApp({ db: g.db, auth: g.auth as any, config: { port: 0 }, logLevel: 'silent' } as never)
    on.configure(authPlugin({ auth: g.auth, canStartSupport: () => true, services: { standingLevel: () => 5 } }))
    on.configure(channels(() => {}))
    const warn = console.warn
    console.warn = () => {}
    await on.start()
    console.warn = warn
    const [op, subject] = [await person('admin', g), await person('p', g)]
    await g.auth.startSupport!(op.token, subject.id, 'r')
    const ws = new WebSocket(`ws://localhost:${on.http.port}/ws`, ['fjs', `fjs.bearer.${op.token}`])
    try {
      const closed = new Promise<string>(r => { ws.onclose = () => r('closed') })
      await new Promise<void>((r, no) => { ws.onmessage = () => r(); ws.onerror = () => no(new Error('no socket')) })
      offset = 60 * 60_000
      const res = await fetch(`http://localhost:${on.http.port}/auth/support/end`, { method: 'POST', headers: bearer(op.token) })
      expect(((await res.json()) as any).ended).toBe(true)
      expect(await Promise.race([closed, Bun.sleep(2_000).then(() => 'still open')])).toBe('closed')
    } finally { ws.close(); await on.stop?.(); g.cleanup() }
  })
})

describe('the per-address limits', () => {
  test('hold for a caller that carries a fresh session each time', async () => {
    const g = await makeAuth()
    try {
      const on = await appWith(g.auth, {
        registerRateLimit:      { max: 5, window: '15 minutes' },
        passwordResetRateLimit: { max: 3, window: '15 minutes' },
      })
      const registered: number[] = [], reset: number[] = []
      let headers: Record<string, string> = {}
      for (let i = 0; i < 7; i++) {
        const res = await json(on, 'POST', '/auth/register', { email: `rl-${i}@example.com`, password: PW }, headers)
        registered.push(res.status)
        const { token } = signedIn(await g.auth.login('rl-0@example.com', PW))
        headers = bearer(token)
        reset.push((await json(on, 'POST', '/auth/password-reset/request', { email: 'rl-0@example.com' }, headers)).status)
      }
      expect(registered).toEqual([201, 201, 201, 201, 201, 429, 429])
      expect(reset.filter(s => s === 429)).toHaveLength(4)
    } finally { g.cleanup() }
  })
})

describe('a session held to enrollment', () => {
  test('is refused the app’s own `account` service where auth’s is off', async () => {
    const g = await makeAuth({ encryptionKey: TEST_KEY, requireSecondFactor: true })
    try {
      const on = await appWith(g.auth, { services: { account: false } })
      on.services.register(createService({ name: 'account', model: null, async get() { return { balance: 4200 } } } as any))
      const u   = await person('p', g)
      const res = await raw(on, 'GET', '/account/1', { headers: bearer(u.token) })
      expect(res.status).toBe(403)
    } finally { g.cleanup() }
  })
})

describe('the OAuth routes', () => {
  test('the state cookie lives as long as the flow', async () => {
    const begun = await raw(app, 'GET', '/auth/oauth/google')
    const age   = Number(/Max-Age=(\d+)/i.exec(cookieOf(begun, OAUTH_STATE_COOKIE)!)![1])
    expect(age).toBeGreaterThan(29 * 60)
    expect(age).toBeLessThanOrEqual(30 * 60)
  })

  test('a sign-in that owes a code still says where the person was going', async () => {
    const u = await person()
    const { secret } = await h.auth.setupTotp!(u.id)
    await h.auth.confirmTotp!(u.id, totp(secret, new Date()))
    const { res } = await oauthSignIn(u.email, '', '?returnTo=/dash')
    const to = new URL(res.headers.location!, 'http://x')
    expect(to.searchParams.get('oauth_error')).toBe('code_required')
    expect(to.searchParams.get('returnTo')).toBe('/dash')
  })
})

describe('what a caller may send', () => {
  test('an API key name that is not text is a 400', async () => {
    const u = await person()
    for (const name of [['a'], 5, true, {}])
      expect((await json(app, 'POST', '/apiKeys', { name }, bearer(u.token))).status).toBe(400)
    expect((await json(app, 'POST', '/apiKeys', { name: 'ok' }, bearer(u.token))).status).toBe(201)
  })

  test('an email change to text that is no address is a 400', async () => {
    const u    = await person()
    const post = (newEmail: string) =>
      json(app, 'POST', '/account/me', { newEmail }, { ...bearer(u.token), 'x-service-method': 'requestEmailChange' })
    for (const bad of ['nope', 'a@b.com\r\nbcc: v@x.com', 'a b@x.com']) expect((await post(bad)).status).toBe(400)
    expect((await post(`moved-${seq++}@example.com`)).status).toBe(200)
  })

  test('a wrong magic-link code names the account it was tried on', async () => {
    const u   = await person()
    const got = new Promise<void>(r => { arrived = r })
    await h.auth.requestMagicLink!(u.email)
    await got
    failures.length = 0
    await json(app, 'POST', '/auth/magic-link/verify', { email: u.email, code: magic.code === '000000' ? '000001' : '000000' })
    expect(failures.map(f => f.userId)).toEqual([u.id])
  })
})
