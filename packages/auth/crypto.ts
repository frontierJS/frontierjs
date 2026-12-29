// crypto.ts
// Internal cryptographic utilities.
// Nothing here is exported from the package — all usage is via auth.ts.

import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto'
import { parseTtl }                from '@frontierjs/junction'

// ─── Password hashing ─────────────────────────────────────────────────────
// Bun's native bcrypt — no external dep.

export const BCRYPT_COST = 12

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: 'bcrypt', cost: BCRYPT_COST })
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (await verifies(password, hash)) return true
  // Bun pre-hashes past 72 bytes; every other bcrypt reads the first 72 and
  // stops, so an imported hash of a long password matches only on those.
  const bytes = Buffer.from(password)
  return bytes.length > BCRYPT_BYTES && isBcryptHash(hash) && verifies(bytes.subarray(0, BCRYPT_BYTES), hash)
}

const BCRYPT_BYTES = 72

async function verifies(password: string | Uint8Array, hash: string): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash)
  } catch {
    // Bun throws on a stored value it cannot read (scrypt, pbkdf2), and it matches
    // nothing: a throw here is a 500 only a held address can produce.
    return false
  }
}

// A bcrypt hash of a value nobody holds, at the same cost every stored password
// is written with. Nothing is ever meant to match it; it exists to be compared
// against and thrown away.
//
// A login that bails before the comparison answers in a millisecond where one
// that reaches it answers in ~220ms, and that difference is readable from a
// clock alone — so an identical error message still tells a caller whether an
// address exists. `payPasswordCost` is what the early-bail paths call so every
// refusal costs the same. The remaining difference is a database read, which is
// three orders of magnitude below the bcrypt and not separable from noise.
//
// The cost is asserted against BCRYPT_COST in test/flows.test.ts: raise the
// cost and this literal has to be regenerated, or the gap quietly reopens.
export const DUMMY_HASH = '$2b$12$rbdqjSKMTYmj64JolfD1NOrdSG1SE3VW2XQ25qeYqQsRXuWq1WpYy'

//
// Given `spent`, the stored hash a comparison was just made against, it pays
// only what that comparison fell short of BCRYPT_COST (FJS-1457). An imported
// `$2a$10$` hash, or any hash written before the cost was raised, refuses a
// wrong password in a quarter of the time, and nothing else is slower about a
// real account. bcrypt doubles per cost step, so hashing once at each cost from
// the stored one up to BCRYPT_COST - 1 sums to exactly the missing work.
export async function payPasswordCost(password: string, spent?: string): Promise<void> {
  if (spent === undefined) {
    await verifyPassword(password, DUMMY_HASH)
    return
  }
  const cost = bcryptCost(spent)
  if (cost === null) return
  // verifyPassword compares twice past 72 bytes, so the shortfall is owed twice.
  const times = Buffer.byteLength(password) > BCRYPT_BYTES ? 2 : 1
  for (let k = cost; k < BCRYPT_COST; k++) {
    // Bun refuses to hash an empty string.
    for (let i = 0; i < times; i++) await Bun.password.hash(password || 'x', { algorithm: 'bcrypt', cost: k })
  }
}

// A hash not written by hashPassword as it stands today — another algorithm, or
// bcrypt at another cost. The login that proves the password rewrites it, since
// that is the only moment the plaintext is in hand.
export function passwordNeedsRehash(hash: string): boolean {
  return bcryptCost(hash) !== BCRYPT_COST
}

export function isBcryptHash(hash: string): boolean {
  return bcryptCost(hash) !== null
}

function bcryptCost(hash: string): number | null {
  const m = /^\$2[abxy]\$(\d\d)\$/.exec(hash)
  return m ? Number(m[1]) : null
}

// ─── API key generation + hashing ─────────────────────────────────────────
// Raw key is returned once to the caller — never stored.
// HMAC-SHA256 of the raw key is stored in credentials.value.
// The field is also @guarded so the hash never leaks in API responses.
//
// The HMAC key is the app's encryptionKey from LitestoneAuthOptions — not a
// hardcoded constant. This ensures stored hashes cannot be brute-forced
// without knowing the application secret.

// Both an API key and a session token arrive as a Bearer token, and the
// transport has exactly one door for them (verifySession). The prefix is what
// lets that door route without a wasted session lookup on every machine
// request — so it is a constant here rather than a literal in the template.
export const API_KEY_PREFIX = 'fjs_'

export function generateApiKey(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`
}

export function hashApiKey(rawKey: string, secret: string): string {
  return createHmac('sha256', secret).update(rawKey).digest('hex')
}

// ─── Handoff codes ────────────────────────────────────────────────────────
// A code and the PKCE challenge it was issued for, hashed as one value: a code
// presented with any other verifier hashes to a row that does not exist.

/** RFC 7636's S256: base64url(sha256(verifier)), what the page sent as its challenge. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function hashHandoff(code: string, challenge: string, secret: string): string {
  return createHmac('sha256', secret).update(`handoff:${code}:${challenge}`).digest('hex')
}

// The prefix is the type, so a handoff code and an authorization code never
// hash to each other's row.
export function hashAuthCode(code: string, challenge: string, secret: string): string {
  return createHmac('sha256', secret).update(`authcode:${code}:${challenge}`).digest('hex')
}

// `/authorize`'s consent ticket, under its own prefix for the same reason.
export function hashConsent(ticket: string, challenge: string, secret: string): string {
  return createHmac('sha256', secret).update(`consent:${ticket}:${challenge}`).digest('hex')
}

// An authorized app's refresh token (`FJS-D1927`). Only its HMAC is stored, so
// the `Session` row a reader copies cannot be replayed. Its own prefix keeps a
// refresh token presented as a Bearer off the session lookup: `verifySession`
// answers anonymous for it without a read.
export const REFRESH_TOKEN_PREFIX = 'fjr_'

export function generateRefreshToken(): string {
  return `${REFRESH_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
}

export function hashRefreshToken(token: string, secret: string): string {
  return createHmac('sha256', secret).update(`refresh:${token}`).digest('hex')
}

// ─── Access tokens ────────────────────────────────────────────────────────
//
// What an authorized app presents as a Bearer (`FJS-D1926`): signed claims, so
// it resolves without a `Session` read and a read-only copy holding the same
// key can accept it. `fja_` because verifySession tests `fjs_` first, and a
// token opening with that would be looked up as an API key and answer anonymous.
// Nothing a gate reads is a claim: the level is graded from the user row at
// every call, so a demoted person's token stops reaching what they lost.

export const ACCESS_TOKEN_PREFIX = 'fja_'

export interface AccessTokenClaims {
  /** The user id. */
  sub: string
  /** The client id, which is its metadata document's URL. */
  cid: string
  /** The resource the token was issued for. */
  aud: string
  /** Expiry and issue time, unix seconds. */
  exp: number
  iat: number
  /** The authorized app's `Session` row, once one is written for the grant. */
  sid?: string
}

function signAccessPayload(payload: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(`access:${payload}`).digest()
}

export function signAccessToken(claims: AccessTokenClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${ACCESS_TOKEN_PREFIX}${payload}.${signAccessPayload(payload, secret).toString('base64url')}`
}

/**
 * The claims of a token this key signed, or null. The expiry is NOT read here:
 * the caller grades it on the database's clock, which this module does not hold.
 * Every miss is null rather than a throw, because the input is a stranger's.
 */
export function readAccessToken(token: string, secret: string): AccessTokenClaims | null {
  if (typeof token !== 'string' || !token.startsWith(ACCESS_TOKEN_PREFIX)) return null
  const [payload, sig, extra] = token.slice(ACCESS_TOKEN_PREFIX.length).split('.')
  if (!payload || !sig || extra !== undefined) return null
  const offered  = Buffer.from(sig, 'base64url')
  const expected = signAccessPayload(payload, secret)
  if (offered.length !== expected.length || !timingSafeEqual(offered, expected)) return null
  let claims: any
  try { claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) } catch { return null }
  if (!claims || typeof claims !== 'object') return null
  for (const key of ['sub', 'cid', 'aud'] as const) if (typeof claims[key] !== 'string' || !claims[key]) return null
  if (!Number.isFinite(claims.exp) || !Number.isFinite(claims.iat)) return null
  if (claims.sid !== undefined && typeof claims.sid !== 'string') return null
  return claims as AccessTokenClaims
}

// ─── Verification tokens ──────────────────────────────────────────────────
// Opaque random token — stored as-is in verifications.value.
// The field is @guarded so it never leaks in API responses.

export function generateToken(): string {
  return randomBytes(32).toString('base64url')
}

// ─── Typed codes ──────────────────────────────────────────────────────────
//
// Six digits a person reads off one screen and types into another. Guessable
// by design, so a code is never a lookup key: the caller names the row and the
// code is compared against it, and the row counts the misses.

export function generateCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

export function codesMatch(offered: string, stored: string): boolean {
  const a = Buffer.from(offered)
  const b = Buffer.from(stored)
  return a.length === b.length && timingSafeEqual(a, b)
}

// ─── Session tokens ───────────────────────────────────────────────────────
//
// 32 random bytes as hex, and the alphabet is load-bearing rather than a
// preference.
//
// An API key and a session token both arrive as a Bearer token through one door
// (verifySession), which routes on API_KEY_PREFIX and treats everything else as
// a session. That is unambiguous only because hex CANNOT carry the prefix:
// `j`, `s` and `_` are outside it.
//
// So this must not become `randomBytes(32).toString('base64url')` for symmetry
// with the two above. That alphabet contains every character of the prefix, so
// roughly one session token in 64^4 would open with `fjs_`, route to the API-key
// branch, match no credential row, and resolve as anonymous — a valid session
// silently signed out, about once in 16.7 million logins.
//
// `token-shape` in test/flows.test.ts pins this, so a change here fails loudly
// rather than at that rate.

export function generateSessionToken(): string {
  return randomBytes(32).toString('hex')
}

// ─── TTL helper ───────────────────────────────────────────────────────────
//
// `now` is the client's clock (`sys.$now()`), never `Date.now()`: the four
// windowed models grade this deadline on the client's clock, so a deadline
// minted from the host's lapses on a different clock from the one that reads it.

export function expiresAt(ttl: string, now: Date): string {
  return new Date(now.getTime() + parseTtl(ttl)).toISOString()
}
