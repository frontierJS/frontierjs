// test/passwords-and-options.test.ts
//
// Stored hashes this package did not write, and the options and spellings an
// app hands it. An imported hash is graded two ways: it signs its owner in, and
// refusing it costs what refusing an unknown address costs.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { makeAuth, signedIn, TEST_KEY, type Harness } from './harness.ts'
import { defineProvider, fetchIdentity, isAllowedReturnTo } from '../oauth.ts'
import { DUMMY_HASH, payPasswordCost, verifyPassword } from '../crypto.ts'
import { base32Decode, otpauthUri } from '../totp.ts'

const PW = 'pw-import-1'
let h: Harness
let seq = 0
beforeAll(async () => { h = await makeAuth({ encryptionKey: TEST_KEY }) })
afterAll(() => h.cleanup())

async function imported(value: string) {
  const email = `import-${seq++}@example.com`
  const user  = await h.sys.user.create({ data: { email, isEmailVerified: true } })
  await h.sys.credential.create({ data: { userId: user.id, type: 'password', value } })
  return email
}
const outcome = (p: Promise<unknown>) => p.then(() => 'accepted', (e: Error) => e.constructor.name)

describe('a stored hash from somewhere else', () => {
  test('one Bun cannot read is a wrong password, not a fault', async () => {
    const email = await imported('$scrypt$ln=17,r=8,p=1$c2FsdA$aGFzaA')
    expect(await outcome(h.auth.login(email, PW))).toBe('InvalidCredentialsError')
  })

  test('a bcrypt hash of a password past 72 bytes signs its owner in', async () => {
    const long  = 'a'.repeat(80)
    // What any other bcrypt stores for it: the first 72 bytes.
    const email = await imported(await Bun.password.hash(long.slice(0, 72), { algorithm: 'bcrypt', cost: 12 }))
    signedIn(await h.auth.login(email, long))
    expect(await outcome(h.auth.login(email, 'a'.repeat(71)))).toBe('InvalidCredentialsError')
  })

  test('a hash this package wrote for a long password matches the whole of it only', async () => {
    const long = 'b'.repeat(80)
    const own  = await Bun.password.hash(long, { algorithm: 'bcrypt', cost: 4 })
    expect(await verifyPassword(long, own)).toBe(true)
    expect(await verifyPassword('b'.repeat(81), own)).toBe(false)
    expect(await verifyPassword('b'.repeat(72), own)).toBe(false)
  })

  test('an empty password on a cheap hash is refused like any other', async () => {
    const email = await imported(await Bun.password.hash(PW, { algorithm: 'bcrypt', cost: 4 }))
    expect(await outcome(h.auth.login(email, ''))).toBe('InvalidCredentialsError')
    await payPasswordCost('', DUMMY_HASH)
  })

  test('refusing an argon2 one costs what an unknown address costs', async () => {
    const email = await imported(await Bun.password.hash(PW, { algorithm: 'argon2id' }))
    const floor = async (address: string) => {
      let best = Infinity
      for (let i = 0; i < 5; i++) {
        const at = performance.now()
        await outcome(h.auth.login(address, 'wrong'))
        best = Math.min(best, performance.now() - at)
      }
      return best
    }
    const ghost = await floor('nobody@example.com')
    expect(await floor(email) / ghost).toBeGreaterThan(0.7)
  }, 30_000)
})

describe('a duration', () => {
  test.each(['1h30m', '15 min', '1w', '90', '', '0s', '-5m'])('%j is refused at construction, by option name', async (ttl) => {
    await expect(makeAuth({ sessionTtl: ttl })).rejects.toThrow(/sessionTtl/)
  })

  test.each([['90 minutes', 90], ['12h', 720], ['1 week', 10_080]] as const)('%j is what it says', async (ttl, minutes) => {
    const g = await makeAuth({ sessionTtl: ttl })
    await g.auth.createUser({ email: 't@x.com', password: PW })
    signedIn(await g.auth.login('t@x.com', PW))
    const row = await g.sys.session.findFirst({ where: {} })
    expect(Math.round((Date.parse(row.expiresAt) - Date.now()) / 60_000)).toBe(minutes)
    g.cleanup()
  })
})

describe('an OAuth provider and its landing', () => {
  test('the github preset asks the configured host for the addresses, and only it', async () => {
    const asked: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string) => {
      asked.push(new URL(String(url)).host)
      return String(url).endsWith('/emails')
        ? Response.json([{ email: 'e@corp.test', primary: true, verified: true }])
        : Response.json({ id: 7, login: 'e', name: 'E' })
    }) as any
    try {
      const ghe = defineProvider({
        name: 'ghe', preset: 'github', clientId: 'c', clientSecret: 's',
        authorizeUrl: 'https://ghe.test/a', tokenUrl: 'https://ghe.test/t', userinfoUrl: 'https://ghe.test/api/v3/user',
      })
      const who = await fetchIdentity(ghe, { accessToken: 'secret' } as any)
      expect(who.email).toBe('e@corp.test')
      expect([...new Set(asked)]).toEqual(['ghe.test'])
    } finally { globalThis.fetch = realFetch }
  })

  test('a listed address with a query or a fragment matches itself and nothing beside it', () => {
    const allow = ['/settings?tab=x', '/a#b', '/dash']
    for (const entry of allow) expect(isAllowedReturnTo(entry, allow)).toBe(true)
    for (const other of ['/settings?tab=y', '/settings', '//evil.test/dash', '/dash/../admin'])
      expect(isAllowedReturnTo(other, allow)).toBe(false)
  })

  test('a mailer that throws does not change the answer', async () => {
    const g = await makeAuth({
      oauthProviders: { google: defineProvider({ name: 'google', preset: 'google', clientId: 'c', clientSecret: 's' }) },
      onOAuthLinkRequested: async () => { throw new Error('mail down') },
    })
    const warn = console.warn
    console.warn = () => {}
    try {
      const out = await g.auth.oauthResolve('google', { providerId: '1', email: 'm@x.com', isEmailVerified: false } as any)
      expect(out.outcome).toBe('proof-required')
    } finally { console.warn = warn; g.cleanup() }
  })
})

describe('an authenticator', () => {
  test('a padded secret pasted with a newline decodes', () => {
    expect(Buffer.from(base32Decode('MZXW6===\n')).toString()).toBe('foo')
  })

  test('a space in the issuer is %20, which every app reads as a space', () => {
    expect(otpauthUri({ secret: 'MZXW6', account: 'a b@x.com', issuer: 'My App' })).toContain('issuer=My%20App')
  })
})

describe('the shipped User', () => {
  test('a person cannot write their own id', async () => {
    const { id } = await h.auth.createUser({ email: 'id@x.com', password: PW })
    const mine   = h.db.$setAuth({ id, role: 'user' })
    await expect(mine.user.update({ where: { id }, data: { id: 'somebody-else', name: 'lands' } })).rejects.toThrow(/key does not change/)
    expect((await h.sys.user.findFirst({ where: { email: 'id@x.com' } })).id).toBe(id)
    expect((await mine.user.update({ where: { id }, data: { id, name: 'lands' } })).name).toBe('lands')
  })

  test('nor does an operator, or the application', async () => {
    const { id }   = await h.auth.createUser({ email: 'op@x.com', password: PW })
    const operator = h.db.$setAuth({ id: 'boss', role: 'admin', isAdmin: true })
    for (const db of [operator, h.sys])
      await expect(db.user.update({ where: { id }, data: { id: 'somebody-else' } })).rejects.toThrow(/key does not change/)
  })

  test('a caller does not choose the id of a new account', async () => {
    const operator = h.db.$setAuth({ id: 'boss', role: 'admin', isAdmin: true })
    const data     = { id: 'chosen', email: 'chosen@x.com' }
    await expect(operator.user.create({ data })).rejects.toThrow(/not the caller's to choose/)
    expect((await operator.user.create({ data, system: ['id'] })).id).toBe('chosen')
  })

  test('an operator revoking a key is the actor the change names', async () => {
    const changes: any[] = []
    const g = await makeAuth({ encryptionKey: TEST_KEY, onCredentialChanged: async (e) => { changes.push(e) } })
    const { id } = await g.auth.createUser({ email: 'o@x.com', password: PW })
    const made   = await g.auth.createApiKey!(String(id), { name: 'k' } as any) as any
    await (g.auth as any).revokeApiKey(made.id, { userId: String(id), actorId: 'operator' })
    expect(changes.at(-1)).toMatchObject({ event: 'apikey.revoked', userId: String(id), actorId: 'operator' })
    g.cleanup()
  })
})
