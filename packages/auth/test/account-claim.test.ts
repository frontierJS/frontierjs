// test/account-claim.test.ts
//
// Who holds an account once its mailbox is proved, and what a change to how it
// signs in ends. Each row stages somebody who was inside before the owner acted
// (a stranger who made the account first, an intruder holding a session) and
// asks whether anything they left behind still opens it.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { makeAuth, signedIn, TEST_KEY, type Harness } from './harness.ts'
import { connector, refusedWith, type Connector } from './connector.ts'
import { defineProvider } from '../oauth.ts'
import { pkceChallenge } from '../crypto.ts'
import { totp } from '../totp.ts'

const PW  = 'pw-owner-1'
const NEW = 'pw-owner-2'

let h: Harness
let magic: any
let link: any
let seq = 0
let arrived: () => void = () => {}
const nextEmail = () => `claim-${seq++}@example.com`

beforeAll(async () => {
  h = await makeAuth({
    encryptionKey: TEST_KEY,
    oauthProviders: {
      google: defineProvider({ name: 'google', preset: 'google', clientId: 'c', clientSecret: 's' }),
      other:  defineProvider({
        name: 'other', preset: 'oidc', clientId: 'c', clientSecret: 's',
        authorizeUrl: 'https://o.test/a', tokenUrl: 'https://o.test/t', userinfoUrl: 'https://o.test/u',
      }),
    },
    onMagicLinkRequested: async (m) => { magic = m; arrived() },
    onOAuthLinkRequested: async (m) => { link = m },
  })
})
afterAll(() => h.cleanup())

const identity = (providerId: string, email: string) => ({ providerId, email, isEmailVerified: true, name: 'X' }) as any
const outcome  = (p: Promise<unknown>) => p.then(() => 'accepted', (e: Error) => e.constructor.name)
const typesOf  = async (userId: string) =>
  (await h.sys.credential.findMany({ where: { userId } })).map((c: any) => c.type).sort()

async function person(isEmailVerified = true) {
  const email = nextEmail()
  const { id } = await h.auth.createUser({ email, password: PW })
  if (isEmailVerified) await h.sys.user.update({ where: { id }, data: { isEmailVerified } })
  return { id: String(id), email }
}

const sessionOf = async (email: string, password = PW) => signedIn(await h.auth.login(email, password))
const alive     = async (token: string) => (await h.auth.verifySession(token)) !== null

async function magicFor(email: string) {
  const got = new Promise<void>(r => { arrived = r })
  await h.auth.requestMagicLink!(email)
  await got
  return magic
}

/** The reset link for a known address, minted now. */
async function resetFor(email: string, typed = email) {
  await h.requestReset(typed)
  return h.resetToken()
}

describe('an account a stranger made on an address nobody proved', () => {
  async function planted() {
    const u       = await person(false)
    const session = await sessionOf(u.email)
    const { key } = await h.auth.createApiKey!(u.id, { name: 'planted' } as any) as any
    await h.auth.requestEmailChange!(u.id, `thief-${seq++}@example.com`)
    return { ...u, session: session.token, key, change: h.verifyToken() }
  }
  const leftovers = async (p: Awaited<ReturnType<typeof planted>>) => ({
    session:  await alive(p.session),
    apiKey:   await alive(p.key),
    password: await outcome(h.auth.login(p.email, PW)),
    change:   await outcome(h.auth.verifyEmail!(p.change)),
  })
  const NOTHING = { session: false, apiKey: false, password: 'InvalidCredentialsError', change: 'InvalidTokenError' }

  test('a magic link evicts the password, the session, the API key and the email change', async () => {
    const p = await planted()
    const { token } = await magicFor(p.email)
    const mine = signedIn(await h.auth.verifyMagicLink!({ token }))
    expect(await leftovers(p)).toEqual(NOTHING)
    expect(await alive(mine.token)).toBe(true)
  })

  test('a mailed reset evicts all of it, the second factor too, and verifies the address', async () => {
    const p = await planted()
    const { secret } = await h.auth.setupTotp!(p.id)
    await h.auth.confirmTotp!(p.id, totp(secret, new Date()))
    await h.auth.confirmPasswordReset!(await resetFor(p.email), NEW)
    expect(await leftovers(p)).toEqual(NOTHING)
    expect(await alive((await sessionOf(p.email, NEW)).token)).toBe(true)
    expect((await h.sys.user.findUnique({ where: { id: p.id } })).isEmailVerified).toBe(true)
  })

  test('the mailed OAuth link evicts the email change with the rest', async () => {
    const p = await planted()
    await h.auth.oauthResolve('google', identity(`g-${p.id}`, p.email))
    signedIn(await h.auth.confirmOAuthLink(link.token, 'google', identity(`g-${p.id}`, p.email)))
    expect(await leftovers(p)).toEqual(NOTHING)
  })

  test('an account already verified keeps what it has', async () => {
    const u = await person()
    const { key } = await h.auth.createApiKey!(u.id, { name: 'mine' } as any) as any
    const { token } = await magicFor(u.email)
    signedIn(await h.auth.verifyMagicLink!({ token }))
    expect(await alive(key)).toBe(true)
    await h.auth.confirmPasswordReset!(await resetFor(u.email), NEW)
    expect(await alive(key)).toBe(true)
  })
})

describe('two registrations for one address', () => {
  const register = async (email: string, password: string) => {
    const before = h.verifyToken()
    await h.auth.requestRegistration!({ email, password })
    while (h.verifyToken() === before) await Bun.sleep(5)
    return h.verifyToken()
  }

  test('with two passwords, the click makes an account neither opens and a reset sets one', async () => {
    const email = nextEmail()
    await register(email, PW)
    await h.auth.verifyEmail!(await register(email, 'pw-stranger'))
    expect(await outcome(h.auth.login(email, 'pw-stranger'))).toBe('InvalidCredentialsError')
    await h.auth.confirmPasswordReset!(await resetFor(email), NEW)
    await sessionOf(email, NEW)
  })

  test('with one password twice, the click keeps it', async () => {
    const email = nextEmail()
    await register(email, PW)
    await h.auth.verifyEmail!(await register(email, PW))
    await sessionOf(email)
  })
})

describe('an account its provider made', () => {
  async function byGoogle() {
    const email = nextEmail()
    const made  = await h.auth.oauthResolve('google', identity(`sub-${email}`, email)) as any
    return { id: String(made.user.id), email }
  }

  test('a second provider is not attached through the mailbox', async () => {
    const u = await byGoogle()
    expect((await h.auth.oauthResolve('other', identity(`o-${u.id}`, u.email))).outcome).toBe('proof-required')
    expect(await outcome(h.auth.confirmOAuthLink(link.token, 'other', identity(`o-${u.id}`, u.email)))).toBe('OAuthError')
    expect(await typesOf(u.id)).toEqual(['oauth:google'])
  })

  test('is still refused a reset once its first provider is disconnected', async () => {
    const u = await byGoogle()
    await h.sys.credential.create({ data: { userId: u.id, type: 'oauth:other', value: `o-${u.id}`, isLinked: true } })
    const google = (await h.auth.listConnections(u.id)).find((c: any) => c.provider === 'google')!
    await h.auth.removeConnection(u.id, google.id)
    expect(await outcome(h.auth.confirmPasswordReset!(await resetFor(u.email), NEW))).toBe('NoPasswordCredentialError')
  })

  test('one deleted through the model can register again', async () => {
    const u = await byGoogle()
    await h.sys.user.delete({ where: { id: u.id } })
    const again = await h.auth.oauthResolve('google', identity(`sub-${u.email}`, u.email)) as any
    expect(again.outcome).toBe('signed-in')
    expect(String(again.user.id)).not.toBe(u.id)
  })
})

describe('a bot or a peer on an address somebody can read', () => {
  test.each(['bot', 'peer'])('a %s keeps its API key and gains no provider', async (kind) => {
    for (const isEmailVerified of [true, false]) {
      const email = nextEmail()
      const { id } = await h.sys.user.create({ data: { email, isEmailVerified, kind }, system: ['kind'] })
      const { key } = await h.auth.createApiKey!(String(id), { name: 'k' } as any) as any
      const provider = isEmailVerified ? 'google' : 'other'
      const first = await outcome(h.auth.oauthResolve(provider, identity(`b-${id}`, email)))
      if (first === 'accepted') {
        expect(await outcome(h.auth.confirmOAuthLink(link.token, provider, identity(`b-${id}`, email)))).toBe('InvalidCredentialsError')
      } else expect(first).toBe('InvalidCredentialsError')
      expect(await typesOf(String(id))).toEqual(['apiKey'])
      expect(await alive(key)).toBe(true)
    }
  })
})

describe('a new password ends what the old one could still finish', () => {
  const RESETS: Array<[string, (u: { id: string, email: string }) => Promise<void>]> = [
    ['a reset',         async (u) => h.auth.confirmPasswordReset!(await resetFor(u.email), NEW)],
    ['a change',        async (u) => h.auth.changePassword!(u.id, NEW)],
  ]

  test.each(RESETS)('%s cancels a pending email change', async (_name, renew) => {
    const u = await person()
    await h.auth.requestEmailChange!(u.id, `evil-${seq++}@example.com`)
    const change = h.verifyToken()
    await renew(u)
    expect(await outcome(h.auth.verifyEmail!(change))).toBe('InvalidTokenError')
    expect((await h.sys.user.findUnique({ where: { id: u.id } })).email).toBe(u.email)
  })

  test.each(RESETS)('%s ends a sign-in waiting for its code', async (_name, renew) => {
    const u = await person()
    const { secret } = await h.auth.setupTotp!(u.id)
    await h.auth.confirmTotp!(u.id, totp(secret, new Date()))
    const { challenge } = await h.auth.login(u.email, PW) as any
    await renew(u)
    expect(await outcome(h.auth.completeLogin!(challenge, totp(secret, new Date(Date.now() + 30_000))))).toBe('InvalidSecondFactorError')
  })

  test.each(RESETS)('%s ends a handoff code nobody has redeemed', async (_name, renew) => {
    const u = await person()
    const verifier = randomBytes(32).toString('base64url')
    const { code } = await h.auth.issueHandoff!(u.id, { challenge: pkceChallenge(verifier), audience: 'a' })
    await renew(u)
    expect(await h.auth.redeemHandoff!(code, verifier)).toBeNull()
  })

  test('a change ends an older reset link, and a reset an unspent invitation', async () => {
    const u   = await person()
    const old = await resetFor(u.email)
    await h.auth.changePassword!(u.id, NEW)
    expect(await outcome(h.auth.confirmPasswordReset!(old, 'pw-late'))).toBe('InvalidTokenError')

    const email  = nextEmail()
    const invite = await h.auth.createInvitation!(email, { actorId: u.id })
    await h.auth.confirmPasswordReset!(await resetFor(email), NEW)
    expect(await outcome(h.auth.confirmPasswordReset!(invite.token, 'pw-late'))).toBe('InvalidTokenError')
    await sessionOf(email, NEW)
  })

  test('a link asked for in capitals is superseded, and mailed to the stored address', async () => {
    const seen: string[] = []
    let minted = () => {}
    const g = await makeAuth({ onPasswordResetRequested: async ({ email, token }) => { seen.push(email, token); minted() } })
    try {
      await g.auth.createUser({ email: 'mike@x.com', password: PW })
      const ask = async (typed: string) => {
        const done = new Promise<void>(r => { minted = r })
        await g.auth.requestPasswordReset!(typed)
        await done
      }
      await ask('Mike@X.com')
      // U+212A folds to k, and is another mailbox where the mail system keeps it.
      await ask('mi\u212Ae@x.com')
      expect([seen[0], seen[2]]).toEqual(['mike@x.com', 'mike@x.com'])
      expect(await outcome(g.auth.confirmPasswordReset!(seen[1]!, NEW))).toBe('InvalidTokenError')

      const invite = await g.auth.createInvitation!('Ann@X.com', { actorId: 'op' })
      await g.auth.deleteUser!(invite.userId)
      await g.auth.createUser({ email: 'ann@x.com', password: PW })
      expect(await outcome(g.auth.confirmPasswordReset!(invite.token, NEW))).toBe('InvalidTokenError')
    } finally { g.cleanup() }
  })
})

describe('an approval in progress at /authorize', () => {
  let c: Connector
  beforeAll(async () => { c = await connector({ now: () => new Date() }) })
  afterAll(() => c.h.cleanup())

  test.each(['reset', 'change', 'revokeSessions'])('is ended by %s', async (how) => {
    const a = await c.approve()
    if (how === 'reset') {
      await c.h.requestReset(a.email)
      await c.h.auth.confirmPasswordReset!(c.h.resetToken(), NEW)
    } else if (how === 'change') await c.h.auth.changePassword!(a.userId, NEW)
    else await c.h.auth.revokeSessions!(a.userId)
    refusedWith(await c.exchange(a), 'invalid_grant')
    expect(await c.h.sys.session.count({ where: { userId: a.userId } })).toBe(0)
  })
})

describe('switching a factor on and off', () => {
  test('without an encryption key, setup is refused and nothing is switched on', async () => {
    const g = await makeAuth({ encryptionKey: undefined })
    try {
      const { id } = await g.auth.createUser({ email: 'k@x.com', password: PW })
      expect(await outcome(g.auth.setupTotp!(String(id)))).toBe('AuthConfigError')
      expect((await g.auth.totpStatus!(String(id))).enabled).toBe(false)
    } finally { g.cleanup() }
  })

  test('where one is required, disabling it holds the kept session to enrollment again', async () => {
    const g = await makeAuth({ encryptionKey: TEST_KEY, requireSecondFactor: true })
    try {
      const { id } = await g.auth.createUser({ email: 'r@x.com', password: PW })
      const { token } = signedIn(await g.auth.login('r@x.com', PW))
      const sessionId = (await g.auth.verifySession(token))!.sessionId
      const { secret } = await g.auth.setupTotp!(String(id))
      await g.auth.confirmTotp!(String(id), totp(secret, new Date()), { exceptSessionId: sessionId })
      expect((await g.auth.verifySession(token))!.isEnrollmentOnly).toBeFalsy()
      await g.auth.disableTotp!(String(id), { exceptSessionId: sessionId })
      expect((await g.auth.verifySession(token))!.isEnrollmentOnly).toBe(true)
    } finally { g.cleanup() }
  })
})

describe('deleting a person something still refers to', () => {
  test('is refused and leaves every way in', async () => {
    const g = await makeAuth({ encryptionKey: TEST_KEY }, undefined, { schema: `
model Invoice {
  id     Int    @id @default(autoincrement())
  userId String
  user   User   @relation(fields: [userId], references: [id])
  @@gate(4)
}
` })
    try {
      const { id } = await g.auth.createUser({ email: 'd@x.com', password: PW })
      const { token } = signedIn(await g.auth.login('d@x.com', PW))
      const { key } = await g.auth.createApiKey!(String(id), { name: 'k' } as any) as any
      await g.sys.invoice.create({ data: { userId: id } })
      await expect(g.auth.deleteUser!(String(id))).rejects.toThrow()
      expect(await g.auth.verifySession(token)).not.toBeNull()
      expect(await g.auth.verifySession(key)).not.toBeNull()
      signedIn(await g.auth.login('d@x.com', PW))
      await g.sys.invoice.deleteMany({ where: { userId: id } })
      await g.auth.deleteUser!(String(id))
      expect(await g.auth.verifySession(token)).toBeNull()
    } finally { g.cleanup() }
  })
})
