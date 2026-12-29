// auth.ts
// createLitestoneAuth(db, opts): IAuth
//
// The data layer. Implements every IAuth method using db.asSystem() directly.
// Never touches HTTP — that is the plugin's job.
// Never sends email — that is the caller's job via the onX callbacks in opts.

import type { IAuth, SignInOrigin, LoginResult, ProofResult, EmailVerificationResult, SessionContext, CreateUserInput, ApiKeyOptions, AuthSessionInfo, ApiKeyInfo } from '@frontierjs/junction'
import { parseTtl } from '@frontierjs/junction'
import { authModelOf } from '@frontierjs/litestone'
import { modelToAccessor } from '@frontierjs/litestone/ddl'
import {
  hashPassword,
  verifyPassword,
  payPasswordCost,
  isBcryptHash,
  passwordNeedsRehash,
  generateApiKey,
  hashApiKey,
  hashHandoff,
  hashAuthCode,
  hashConsent,
  pkceChallenge,
  generateToken,
  generateCode,
  codesMatch,
  generateSessionToken,
  expiresAt,
  API_KEY_PREFIX,
  ACCESS_TOKEN_PREFIX,
  signAccessToken,
  readAccessToken,
  REFRESH_TOKEN_PREFIX,
  generateRefreshToken,
  hashRefreshToken,
} from './crypto.ts'
import type { LitestoneAuthOptions, CredentialEvent } from './types.ts'
import {
  beginFlow, exchangeCode, fetchIdentity, stateMatches, isAllowedReturnTo, OAuthError,
} from './oauth.ts'
import type {
  OAuthIdentity, TokenSet, AuthOAuth, OAuthResolution, OAuthPurpose, OAuthGrantTarget, OAuthGrantEvent,
} from './oauth.ts'
import { createAuthCleanupJobs } from './cleanup.ts'
import { ClientCache, clientHost, type ClientFetchOptions } from './clients.ts'
import { userTenancy }          from './tenancy.ts'
import type { AuthCleanupHandle } from './cleanup.ts'
import {
  generateTotpSecret, otpauthUri, verifyTotp as verifyTotpCode,
  generateRecoveryCodes, normalizeRecoveryCode,
} from './totp.ts'
import {
  InvalidCredentialsError, ReauthenticationFailedError, ReauthenticationRequiredError,
  EmailTakenError, InvalidTokenError,
  UserNotFoundError, AuthConfigError,
  LastCredentialError,
  NoPasswordCredentialError, NotFoundError,
  TotpAlreadyEnabledError, InvalidSecondFactorError, WeakPasswordError, SecondFactorEnrollmentOwedError,
  SupportEpisodeError, InvalidExpiryError, InvalidGrantError,
} from './errors.ts'

// Minimal interface — avoids a hard import of @frontierjs/litestone types
// while still getting type-safe asSystem() usage.
//
// `$databases` is OPTIONAL because reading it is feature detection: an older
// client may not have the property, and a Litestone proxy THROWS on an unknown
// one rather than answering undefined, so the read is guarded at runtime too.
//
// `$schema` is `unknown` for litestone's `AnyLitestoneClient` reason: a client
// from `litestone types` declares its own `$schema`, and naming a shape here
// makes every generated client unassignable (FJS-018, FJS-3161).
interface LitestoneClient {
  asSystem(): any
  $databases?: Record<string, { driver?: string } | undefined>
  readonly $schema: unknown
}
type AuthSchema = { models: Array<{ name: string; attributes?: Array<{ kind: string }> }> }

// Four models here declare `@@expires(expiresAt)`, so the window filters
// WRITES as well as reads: a delete keyed on a person or a purpose means the
// rows in force and not the lapsed ones, which would be left behind for the
// sweep. A purge says so. Deletes of a row just read as in force are bare,
// because there is nothing for them to miss (`FJS-D351`).
const PURGE = { withExpired: true } as const

export function createLitestoneAuth(
  db:   LitestoneClient,
  opts: LitestoneAuthOptions = {}
): IAuth & AuthOAuth & Partial<ConsentVerbs> & Partial<AuthorizedAppVerbs> & { _sessionTtl: string, cleanup: AuthCleanupHandle, clients: ClientFetchOptions } {

  const {
    encryptionKey,
    sessionTtl           = '30 days',
    // A support episode's ceiling, and it is short on purpose: the way back is
    // a column, so an operator who walks away leaves an open door for exactly
    // this long. An app raises it deliberately; nothing lets a caller ask for
    // more than it.
    supportTtl           = '30 minutes',
    accessTokenTtl       = '1 hour',
    refreshTokenTtl      = '30 days',
    reauthenticationWindow = '1 hour',
    password: passwordPolicy = {},
    passwordResetTtl     = '1 hour',
    emailVerificationTtl = '24 hours',
    invitationTtl        = '7 days',
    loginChallengeTtl      = '5 minutes',
    loginChallengeAttempts = 5,
    totpDrift              = 1,
    totpIssuer             = 'FrontierJS',
    onPasswordResetRequested,
    onEmailVerificationRequested,
    sessionFields,
    requireSecondFactor,
    onLogin,
    onLoginFailed,
    onLogout,
    onRegistered,
    onCredentialChanged,
    oauthProviders       = {},
    oauthFlowTtl         = '10 minutes',
    oauthReturnToAllow   = [],
    oauthLinkTtl         = '1 hour',
    onOAuthLinkRequested,
    magicLinkTtl         = '10 minutes',
    onMagicLinkRequested,
  } = opts

  // `parseTtl` reads a spelling it does not know as seconds, so it is refused here.
  for (const [name, ttl] of Object.entries({
    sessionTtl, supportTtl, accessTokenTtl, refreshTokenTtl, reauthenticationWindow, passwordResetTtl,
    emailVerificationTtl, invitationTtl, loginChallengeTtl, oauthFlowTtl, oauthLinkTtl, magicLinkTtl,
  })) {
    if (!/^[1-9]\d{0,8} *(ms|s|m|h|d|(second|minute|hour|day|week)s?)$/i.test(ttl) || !(parseTtl(ttl) < 1e14)) throw new AuthConfigError(
      `${name}: '${ttl}' is not a duration. Write a whole number and a unit, such as '90 minutes', '12h' or '7 days'`)
  }

  const sys = db.asSystem()

  // The person is the model `@@auth` names, picked the way Studio and `--as`
  // pick it. A literal `user` accessor made the schema's word a second owner of
  // the same fact, and an app that called its person Account answered
  // `"user" is not a table` at its first sign-up (FJS-3146).
  const authModel = authModelOf(db.$schema as AuthSchema)
  if (!authModel) throw new AuthConfigError(
    'No model declares @@auth, and none is called User. Mark the model a person signs in as with @@auth')
  // Enrollment mints recovery codes with the key, so a held session would reach
  // `confirmTotp` and throw there: every required account locked out at once.
  if (requireSecondFactor && !encryptionKey) throw new AuthConfigError(
    'requireSecondFactor needs encryptionKey: the enrollment it sends people to mints recovery codes with it')
  const personModel: string = authModel.name
  const person:      string = modelToAccessor(personModel)

  // ─── The audit trail ──────────────────────────────────────────────────────
  //
  // `@@trail(audit)` covers writes, so it covered exactly the auth events that ARE
  // writes and none of the ones an app most wants: a failed login performs no
  // write and left no trace at all, and a successful one left `create:session`
  // with `actorId: null`, because the write goes through `asSystem()` and a
  // system context names no principal (`FJS-276`, `FJS-277`).
  //
  // `db.$audit` is litestone's one owner of "put a row in the audit trail" — the
  // log model is an ordinary accessor and could be written directly, but two
  // writers with no shared definition is how a second `operation` vocabulary
  // starts drifting from the first.
  //
  // TWO deliberate softenings, because this is on the login path:
  //
  //   · An app is not required to declare a trail database. Auth's own schema
  //     fragment does, but an app may bring its own User model — and a login
  //     that throws because there is nowhere to write the record would be a
  //     worse failure than the missing record.
  //   · A failed WRITE does not fail the request. $audit throws by design, and
  //     that is right for a caller whose whole purpose is the record; here the
  //     caller's purpose is the login. It is reported rather than swallowed.
  //
  // An app that wants a sign-in refused when it cannot be recorded has to say so
  // itself — that is a policy decision this package should not make quietly.

  const hasAuditLog = (() => {
    try {
      return Object.values(db.$databases ?? {}).some((d: any) => d?.driver === 'trail' || d?.trailModel)
    } catch {
      // A Litestone client THROWS on an unknown property, so feature-detection
      // is itself a throwing expression on an older client.
      return false
    }
  })()

  async function audit(operation: string, entry: Record<string, unknown> = {}): Promise<void> {
    if (!hasAuditLog) return
    try {
      await sys.$audit({ operation, ...entry })
    } catch (err) {
      console.warn(`[auth] could not record '${operation}' in the audit trail:`, (err as Error)?.message)
    }
  }

  // ─── A way into an account changed ────────────────────────────────────────
  //
  // The trail and `onCredentialChanged` are written through this one function,
  // so the two cannot name different events and a new credential write cannot
  // reach one without the other. `test/credential-events.test.ts` fails on an
  // `audit()` of one of these operations anywhere else in this file.
  //
  // Not gated on `hasAuditLog`: an app with no trail database still owes the
  // person the email. The address is read here rather than passed by each
  // caller, and only when somebody is listening.
  //
  // `address` is for the one change that moves the row's own address: read
  // after the write, it would tell the new mailbox instead of the one that lost
  // the account.
  async function credentialChanged(
    event:   CredentialEvent,
    userId:  string,
    entry:   Record<string, unknown> = {},
    address?: string,
  ): Promise<void> {
    await audit(event, entry)
    if (!onCredentialChanged) return
    try {
      const user = await sys[person].findUnique({ where: { id: userId } })
      if (!user) return
      await onCredentialChanged({
        event,
        userId:  String(userId),
        email:   address ?? user.email,
        actorId: String(entry.actorId ?? userId),
        at:      sys.$now().toISOString(),
        meta:    (entry.meta ?? {}) as Record<string, unknown>,
      })
    } catch (err) {
      console.warn(`[auth] onCredentialChanged failed for '${event}':`, (err as Error)?.message)
    }
  }

  // ─── Internal helpers ─────────────────────────────────────────────────────

  function toContext(user: any, authMethod: SessionContext['authMethod']): SessionContext {
    return {
      id:        user.id,
      // The kind, never the role: the trail files `userType` as `actorType`,
      // so a role named `service` was filed as the app and left out of every
      // author column.
      userType:  user.kind ?? 'user',
      role:      user.role ?? undefined,
      email:     user.email,
      name:      user.name ?? undefined,
      // The claim row tenancy reads off the principal, from the column it
      // stamps — so a session is in the tenant the person's row is in.
      ...tenantClaimOf(user),

      // Verification standing, in the vocabulary sessionGateLevel() grades on.
      // The User model carries a boolean, not a timestamp, so this is
      // deliberately null-or-absent rather than a fabricated date:
      //   isEmailVerified false → null      → VISITOR (1)
      //   isEmailVerified true  → undefined → no objection; grades USER (4)
      // Absence means "nothing holding this user back", never "not yet".
      // A bot or a peer has no mailbox to prove, so it is never held there.
      ...(user.isEmailVerified === false && (user.kind ?? 'user') === 'user' ? { verifiedAt: null } : {}),

      authMethod,

      // Last: an app that states a field wins. Spreading it first would mean
      // adding any key above here silently overrides what the app asked for,
      // which is a breaking change nobody would see.
      ...appSessionFields(user),
    }
  }

  // ─── The person's tenant ────────────────────────────────────────────────

  let placedBy: { column: string, claim: string } | null | undefined
  const tenantOfUser = () => placedBy === undefined ? (placedBy = userTenancy(db)) : placedBy

  function tenantClaimOf(user: Record<string, any>): Record<string, string> {
    const t = tenantOfUser()
    return t && user[t.column] != null ? { [t.claim]: String(user[t.column]) } : {}
  }

  // A tenant this app has no column for is refused, not dropped: a seed that
  // placed a person nowhere and said nothing signs them in to nothing.
  function tenantColumnFor(tenant: string | undefined): Record<string, string> {
    if (tenant == null) return {}
    const t = tenantOfUser()
    if (!t) throw new AuthConfigError(
      `A tenant was given ('${tenant}'), and this schema's row tenancy names no column on ${personModel} to write it to. ` +
      'Declare the column and tenancy { strategy row  column <name> }, or place the person through the app\'s membership row')
    return { [t.column]: tenant }
  }

  // A promise has no own enumerable keys, so an async sessionFields spread to
  // nothing — and took every standing it returned with it, so an administrator
  // graded USER(4) with no error anywhere. A value on another row is the
  // schema's to read, per request: `claim x from Model(userId)`.
  function appSessionFields(user: Record<string, any>): Record<string, unknown> {
    if (!sessionFields) return {}
    const fields = sessionFields(user) as unknown
    if (fields && typeof (fields as { then?: unknown }).then === 'function')
      throw new Error(
        'sessionFields returned a promise. It is called with the user row in hand and must answer synchronously — ' +
        'a value that lives on another row is declared in the schema instead: claim <name> from <Model>(<userIdColumn>)')
    return fields as Record<string, unknown>
  }

  type Ending = 'session' | 'proof'

  // A bot or a peer reaches this app through its API keys only. The refusal is
  // the wrong-password one, so a login form does not tell a stranger which
  // addresses belong to automations.
  async function refuseUnlessPerson(user: any, meta: Record<string, unknown>): Promise<void> {
    if ((user.kind ?? 'user') === 'user') return
    await audit('login.failed', {
      model: personModel, recordId: user.id, actorId: user.id,
      meta:  { ...meta, reason: 'not-a-person', kind: user.kind },
    })
    throw new InvalidCredentialsError()
  }

  // The tail every proven identity shares: the app's veto, a token, the session
  // row, the trail. Password login is one caller and it must not be the only one
  // — a hook that fires for passwords alone is a lockout that OAuth walks past,
  // which is the whole of what `onLogin` exists to prevent.
  //
  // The app's veto, before the row it can refuse exists, so a refusal leaves
  // nothing behind and the hook has no session id to be given. An authorized
  // app's row is minted at /token and not here, so it runs the same veto: a
  // lockout that holds at sign-in and not at an approval is the gap onLogin
  // exists to close.
  async function appVeto(user: any, authMethod: SessionContext['authMethod'], meta: Record<string, unknown>): Promise<void> {
    if (!onLogin) return
    try {
      await onLogin({ user: toContext(user, authMethod) })
    } catch (err) {
      // A veto that leaves no trace is the class of defect FJS-277 was.
      await audit('login.failed', {
        model: personModel, recordId: user.id, actorId: user.id,
        meta:  { ...meta, reason: 'refused-by-app', email: user.email, message: (err as Error)?.message },
      })
      throw err
    }
  }

  // What a caller must have done BEFORE reaching here is prove who this is.
  // Nothing in this function proves anything.
  async function issueSession(
    user:       any,
    authMethod: SessionContext['authMethod'],
    meta:       Record<string, unknown> = {},
    held        = false,
    from:       SignInOrigin = {},
  ): Promise<{ token: string; user: SessionContext }> {
    await refuseUnlessPerson(user, meta)
    await appVeto(user, authMethod, meta)

    const token = generateSessionToken()

    const session = await sys.session.create({
      data: {
        userId:    user.id,
        token,
        expiresAt: expiresAt(sessionTtl, sys.$now()),
        reauthenticatedAt: sys.$now().toISOString(),
        ...(held ? { isEnrollmentOnly: true } : {}),
        ...(from.ipAddress ? { ipAddress: from.ipAddress } : {}),
        ...(from.userAgent ? { userAgent: from.userAgent } : {}),
      }
    })

    // Beside the `create:session` row @@trail(audit) already writes, not instead
    // of it: that one records the WRITE and cannot name the actor, this one
    // records the EVENT and does.
    await audit('login.succeeded', {
      model: 'Session', recordId: session.id, actorId: user.id, actorType: 'user',
      ...(Object.keys(meta).length || held ? { meta: { ...meta, ...(held ? { isEnrollmentOnly: true } : {}) } } : {}),
    })

    return {
      token,
      user: { ...toContext(user, authMethod), sessionId: String(session.id), ...(held ? { isEnrollmentOnly: true } : {}) },
    }
  }

  // The one grade of a new password. Every door that writes one calls it before
  // any token is spent or any row is touched, so a refusal leaves a reset link
  // usable and no half-made account behind.
  const passwordMin = passwordPolicy.min ?? 8
  function requireStrongPassword(candidate: string): void {
    if (typeof candidate !== 'string' || candidate.length < passwordMin) throw new WeakPasswordError(passwordMin)
  }

  // The one place a person comes into being, for a password and for an
  // identity provider alike. The row, its credential and `onRegistered` commit
  // together, so a throw from the app's step leaves no user behind to hit
  // EmailTakenError on the retry. The row is re-read after the hook because the
  // session is built from it and the hook may have written the tenant column.
  async function registerUser(make: (tx: any) => Promise<any>): Promise<any> {
    return sys.$transaction(async (tx: any) => {
      const row = await make(tx)
      if (!onRegistered) return row
      await onRegistered({ user: row, db: tx })
      return (await tx[person].findFirst({ where: { id: row.id } })) ?? row
    })
  }

  // ─── The second factor ────────────────────────────────────────────────────
  //
  // Three credential types carry it and the split is what makes every read here
  // unambiguous:
  //
  //   totp          the live secret. Its EXISTENCE is what makes a login owe a
  //                 code, so nothing writes it until a code has been produced.
  //   totpPending   an enrollment nobody has proved yet. Gates nothing.
  //   recoveryCode  one row per code, value HMAC'd, deleted when spent.

  const TOTP_LIVE    = 'totp'
  const TOTP_PENDING = 'totpPending'
  const RECOVERY     = 'recoveryCode'

  const liveTotp = (userId: string) =>
    sys.credential.findFirst({ where: { userId, type: TOTP_LIVE } })

  /**
   * Recovery codes are HMAC'd with the app secret rather than bcrypt'd, which is
   * the same reasoning `hashApiKey` documents: the value is 49 bits this package
   * generated, not a word a person chose, so there is nothing to slow an attacker
   * down for. It also makes the lookup one indexed read instead of a bcrypt
   * against every code the person holds.
   */
  const recoveryHash = (code: string) =>
    hashApiKey(normalizeRecoveryCode(code), requireEncryptionKey('recovery codes'))

  const matchRecoveryCode = async (userId: string, code: string) => {
    const normalized = normalizeRecoveryCode(code)
    // Length-checked before the HMAC so a six-digit TOTP code that simply failed
    // does not get hashed and looked up as a recovery code on every attempt.
    if (normalized.length !== 10) return null
    return sys.credential.findFirst({
      where: { userId, type: RECOVERY, value: recoveryHash(code) }
    })
  }

  const countRecoveryCodes = (userId: string) =>
    sys.credential.count({ where: { userId, type: RECOVERY } })

  /** Replaces every code this user holds. Returns the plaintext, once. */
  async function issueRecoveryCodes(userId: string): Promise<string[]> {
    requireEncryptionKey('recovery codes')
    const codes = generateRecoveryCodes()

    await sys.$transaction(async (tx: any) => {
      await tx.credential.deleteMany({ where: { userId, type: RECOVERY } })
      for (const code of codes) {
        await tx.credential.create({
          data: { userId, type: RECOVERY, value: recoveryHash(code) }
        })
      }
    })
    return codes
  }

  // Who a proven identity becomes. `session` is a sign-in; `proof` answers the
  // id alone, for a consent screen that must leave no session, no `onLogin` and
  // no `login.succeeded` behind it (`FJS-D1948`). `login.proven` is its trail
  // line, so a password spent at that screen is not missing from the account's
  // history. A held session cannot be held at a screen that issues none, so an
  // account owing enrollment is refused there and sent to finish it.
  async function endProven(user: any, ending: Ending, meta: Record<string, unknown>, held = false, from: SignInOrigin = {}): Promise<LoginResult | ProofResult> {
    if (ending === 'session') return issueSession(user, 'session', meta, held, from)
    await refuseUnlessPerson(user, meta)
    // Not handed to `onLoginFailed`: the password was right, and a lockout
    // counting it would lock out a person for not having enrolled yet.
    if (held) {
      await audit('login.failed', {
        model: personModel, recordId: user.id, actorId: user.id,
        meta:  { ...meta, reason: 'enrollment-owed' },
      })
      throw new SecondFactorEnrollmentOwedError()
    }
    await audit('login.proven', {
      model: personModel, recordId: user.id, actorId: user.id, actorType: 'user',
      ...(Object.keys(meta).length ? { meta } : {}),
    })
    return { userId: String(user.id) }
  }

  // What a proven FIRST factor earns: a session, or a ticket when the account
  // has a second. A password and a magic link both end here, so neither can be
  // the way past the other's code (`FJS-D888`). Whether a ticket is owed is a
  // `totp` credential EXISTING — enrollment writes `totpPending` and only
  // `confirmTotp` promotes it, so an unproven secret never gates a login
  // (`FJS-D261`).
  async function owesSecondFactor(user: any): Promise<boolean> {
    return (user.kind ?? 'user') === 'user' && typeof requireSecondFactor === 'function'
      ? await requireSecondFactor(user) : requireSecondFactor === true
  }

  async function firstFactorProven(user: any, meta?: Record<string, unknown>, ending?: 'session', from?: SignInOrigin): Promise<LoginResult>
  async function firstFactorProven(user: any, meta: Record<string, unknown>, ending: Ending, from?: SignInOrigin): Promise<LoginResult | ProofResult>
  async function firstFactorProven(user: any, meta: Record<string, unknown> = {}, ending: Ending = 'session', from: SignInOrigin = {}): Promise<LoginResult | ProofResult> {
    const totp = await liveTotp(user.id)
    if (!totp) {
      // A session that exists before the factor does (`FJS-D1008`): the plugin
      // holds it to enrollment. A bot or a peer is refused at the ending, so
      // the predicate is only asked about a person.
      return endProven(user, ending, meta, await owesSecondFactor(user), from)
    }

    // One live ticket per person. A second sign-in supersedes the first rather
    // than adding to it: two open tickets are two independent attempt budgets,
    // so the ceiling in `completeLogin` could be walked around by signing in
    // again.
    await sys.loginChallenge.deleteMany({ where: { userId: user.id }, ...PURGE })

    const value = generateToken()
    const row   = await sys.loginChallenge.create({
      data: { userId: user.id, value, expiresAt: expiresAt(loginChallengeTtl, sys.$now()) }
    })

    // Recorded, because a first factor that was accepted and never finished is
    // the shape a stolen password makes: the attacker gets this far every time
    // and no further, and nothing else in the trail would say so.
    await audit('login.challenged', {
      model:   'LoginChallenge',
      recordId: String(row.id),
      actorId: user.id,
      actorType: 'user',
      meta:    { ...meta, factor: 'totp' },
    })

    return { challenge: value, expiresAt: String(row.expiresAt) }
  }

  // ── login ────────────────────────────────────────────────────────────

  async function passwordFirstFactor(email: string, password: string, ending: Ending, from: SignInOrigin = {}): Promise<LoginResult | ProofResult> {
    // Every refusal records the same way and answers the same error. The three
    // branches are distinguishable in the trail by `reason` and nowhere else —
    // telling a caller whether the address exists is an enumeration oracle.
    // Recorded FIRST, then the hook runs. A hook that replaces the error must
    // not also be able to erase the attempt from the trail — the record is
    // what happened, the hook only decides what the caller is told.
    const refuse = async (reason: string, userId: string | null) => {
      await audit('login.failed', {
        model:   personModel,
        recordId: userId || null,
        actorId: userId,
        // The attempted address, on purpose: a spray across many addresses is
        // invisible without it, and it is the only identifier a failed attempt
        // for an unknown user has. Never the attempted password.
        meta:    { reason, email },
      })
      // A throw here REPLACES InvalidCredentialsError — a lockout answers 429,
      // not 401. Returned rather than thrown so the call sites read `throw
      // await refuse(...)` and cannot forget to.
      if (onLoginFailed) await onLoginFailed({ email, userId, reason, stage: 'password' })
      return new InvalidCredentialsError()
    }

    // The two branches that never reach the real comparison pay its cost
    // anyway. Same error, same trail shape, and now the same clock — an early
    // return here answers in a millisecond where a wrong password takes ~220ms,
    // which enumerates users through a message that says nothing.
    const user = await sys[person].findFirst({ where: { email } })
    if (!user) {
      await payPasswordCost(password)
      throw await refuse('no-such-user', null)
    }

    const cred = await sys.credential.findFirst({
      where: { userId: user.id, type: 'password' }
    })
    if (!cred) {
      await payPasswordCost(password)
      throw await refuse('no-password-credential', user.id)
    }

    // A stored hash cheaper than BCRYPT_COST refuses faster than the other
    // branches do, so the refusal pays the shortfall and the success rewrites
    // the hash (FJS-1457). The rewrite is the same password, so it is no
    // credential change and announces nothing.
    // Another algorithm has no shortfall to compute, so the full cost runs beside it.
    const [valid] = await Promise.all([
      verifyPassword(password, cred.value),
      isBcryptHash(cred.value) ? undefined : payPasswordCost(password),
    ])
    if (!valid) {
      await payPasswordCost(password, cred.value)
      throw await refuse('bad-password', user.id)
    }

    let proved = String(cred.value)
    if (passwordNeedsRehash(proved)) {
      // Keyed on the hash that was proved: a change or a reset that landed
      // meanwhile would otherwise be overwritten with the old password.
      const value = await hashPassword(password)
      const { count } = await sys.credential.updateMany({ where: { id: cred.id, value: proved }, data: { value } })
      if (count) proved = value
    }

    const proven = await firstFactorProven(user, {}, ending, from)

    // A password change that landed since the read above ended only the sessions
    // it could see. Read again AFTER the row is written: either that delete took
    // this session, or this read sees the new hash.
    const now   = await sys.credential.findFirst({ where: { userId: user.id, type: 'password' } })
    const holds = now && (now.value === proved || await verifyPassword(password, now.value))
    if (!holds) {
      if ('token' in proven) await sys.session.deleteMany({ where: { id: proven.user.sessionId }, ...PURGE })
      throw await refuse('password-changed', user.id)
    }
    return proven
  }

  // ── The second step ──────────────────────────────────────────────────
  //
  // Everything here answers one error — five different things can be wrong
  // and the caller is told none of them, for `login()`'s reason one layer on.
  // The trail carries the `reason`, and `retryable` carries the only
  // distinction a screen can act on: whether typing again is worth anything.
  //
  // No `payPasswordCost` here, and the asymmetry is deliberate rather than an
  // omission. `login()` pays it because an EMAIL is guessable and the clock
  // would say which addresses have accounts. A ticket is 32 random bytes
  // nobody can enumerate, so there is no oracle to close, and paying a bcrypt
  // per attempt would only hand an attacker a way to cost the server 220ms a
  // request.

  async function secondFactor(challenge: string, code: string, ending: Ending, from: SignInOrigin = {}): Promise<LoginResult | ProofResult> {
    const spend = async (reason: string, row: any, retryable = true) => {
      await audit('login.failed', {
        model:   'LoginChallenge',
        recordId: row ? String(row.id) : null,
        actorId: row ? String(row.userId) : null,
        meta:    { reason, stage: 'second-factor' },
      })
      if (onLoginFailed) {
        await onLoginFailed({
          email:  null,
          userId: row ? String(row.userId) : null,
          reason,
          stage:  'second-factor',
        })
      }
      return new InvalidSecondFactorError(undefined, retryable)
    }

    // `withExpired` because this read WANTS the lapsed row: *this ticket ran
    // out* and *no such ticket* are different lines in the trail and only one
    // of them tells a person to sign in again. Every other read of a windowed
    // model here takes the filter the schema declares.
    const row = await sys.loginChallenge.findFirst({
      where: { value: challenge }, withExpired: true,
    })
    if (!row) throw await spend('no-such-challenge', null, false)

    // Read at resolution, so a lapsed ticket stops working the instant it
    // lapses whether or not the sweep has been anywhere near it.
    if (!sys.$inWindow('loginChallenge', row)) {
      await sys.loginChallenge.deleteMany({ where: { id: row.id }, ...PURGE })
      throw await spend('challenge-expired', row, false)
    }

    const user = await sys[person].findFirst({ where: { id: row.userId } })
    const cred = user ? await liveTotp(row.userId) : null
    // The account was deleted, or the factor was turned off, between the two
    // requests. The ticket dies with it rather than becoming a password-free
    // way in.
    if (!user || !cred) {
      await sys.loginChallenge.deleteMany({ where: { id: row.id } })
      throw await spend(user ? 'factor-removed' : 'no-such-user', row, false)
    }

    if (!await claimAttempt(sys.loginChallenge, row.id)) {
      await sys.loginChallenge.deleteMany({ where: { id: row.id } })
      throw await spend('no-such-challenge', row, false)
    }

    // Every spend below is a write whose WHERE carries the check and whose
    // count is the answer: two requests holding one code both pass a read.
    const spendTicket = async () =>
      (await sys.loginChallenge.deleteMany({ where: { id: row.id } })).count > 0

    const at   = sys.$now()
    const step = verifyTotpCode(cred.value, code, at, totpDrift)

    if (step !== null) {
      // The window is 30 seconds wide and a code is good for all of it, so
      // without this the window IS a replay window. `lt` and not `lte`: the
      // same step is the same code.
      const { count } = await sys.credential.updateMany({
        where: { id: cred.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data:  { totpLastStep: step },
      })
      if (!count) throw await spend('code-replayed', row, await attemptsLeft(sys.loginChallenge, row.id))
      if (!await spendTicket()) throw await spend('no-such-challenge', row, false)
      return endProven(user, ending, { factor: 'totp' }, false, from)
    }

    // Not a TOTP code — a recovery code is the other thing a person types into
    // that box, and they cannot be asked to say which one it is.
    const recovery = await matchRecoveryCode(row.userId, code)
    if (recovery) {
      // Deleted rather than flagged. A spent code that still exists is one
      // column away from being accepted again, and nothing would read wrong.
      const used = await sys.credential.deleteMany({ where: { id: recovery.id } })
      if (!used.count) throw await spend('code-replayed', row, await attemptsLeft(sys.loginChallenge, row.id))
      if (!await spendTicket()) throw await spend('no-such-challenge', row, false)

      const left = await countRecoveryCodes(row.userId)
      await credentialChanged('recovery.used', String(row.userId), {
        model:   'Credential',
        recordId: String(recovery.id),
        actorId: String(row.userId),
        actorType: 'user',
        meta:    { remaining: left },
      })
      return endProven(user, ending, { factor: 'recovery', recoveryCodesRemaining: left }, false, from)
    }

    throw await spend('bad-code', row, await attemptsLeft(sys.loginChallenge, row.id))
  }

  // A provider click is a first factor like a password (FJS-D915). An OAuth
  // branch that called `issueSession` itself would be a way past the code.
  async function oauthFirstFactor(user: any, meta: Record<string, unknown>, from?: SignInOrigin): Promise<OAuthResolution> {
    const result = await firstFactorProven(user, meta, 'session', from)
    return 'token' in result
      ? { outcome: 'signed-in', ...result }
      : { outcome: 'code-required', ...result }
  }

  // Wrong codes against a pending enrollment, by credential id. In memory, unlike
  // the login ticket's `attempts` column: the only caller is a session that
  // already holds the account, and the service limiter in front of it is
  // process-local too.
  const enrollmentMisses = new Map<string, number>()

  /**
   * One guess at a six-digit code, taken BEFORE the code is compared and in one
   * conditional UPDATE. A count read and written back later is read once by a
   * whole burst, so the ceiling never trips (FJS-3185). False is a spent row.
   */
  async function claimAttempt(table: any, id: unknown): Promise<boolean> {
    const { count } = await table.updateMany({
      where: { id, attempts: { lt: loginChallengeAttempts } },
      data:  { attempts: { increment: 1 } },
    })
    return count > 0
  }

  /**
   * Whether typing again is worth anything — re-read after the claim, and it
   * spends the row when it is not. A person left typing into a box that will
   * refuse every future code has been told nothing, which is the whole of what
   * `retryable` is for.
   */
  async function attemptsLeft(table: any, id: unknown): Promise<boolean> {
    const now = await table.findFirst({ where: { id } })
    if (now && Number(now.attempts) < loginChallengeAttempts) return true
    await table.deleteMany({ where: { id } })
    return false
  }

  /**
   * The password, again, inside a live session — `reauthenticate`'s first half.
   * Pays the comparison cost on a user with no password credential for the
   * same reason `login()` does. `via` is the method that asked, for the trail.
   */
  async function requireCurrentPassword(userId: string, password: string, via: string): Promise<any> {
    const user = await sys[person].findFirst({ where: { id: userId } })
    if (!user) throw new UserNotFoundError()

    const cred = await sys.credential.findFirst({ where: { userId, type: 'password' } })
    if (!cred) {
      await payPasswordCost(password)
      await reauthenticationFailed(userId, via, 'no-password')
      throw new NoPasswordCredentialError('This account has no password to confirm with')
    }
    if (!await verifyPassword(password, cred.value)) {
      await reauthenticationFailed(userId, via, 'wrong-password')
      throw new ReauthenticationFailedError()
    }
    return user
  }

  // The in-session sibling of `login.failed`. A wrong current password through
  // a live session is the same guess as one at the front door, made by whoever
  // holds the tab, and the trail is where a lockout policy reads it from.
  async function reauthenticationFailed(userId: string, method: string, reason: string): Promise<void> {
    await audit('reauthentication.failed', {
      model: personModel, recordId: userId,
      actorId: userId, actorType: 'user',
      meta: { method, reason },
    })
  }

  // A change to how the account signs in is made against sessions somebody
  // else may hold, so every other one ends and the one that asked is kept
  // (`FJS-D1208`). An API key has no session to keep, and keeps none.
  async function endOtherSessions(userId: string, keep?: string): Promise<number> {
    const where: Record<string, unknown> = { userId }
    if (keep) where.id = { not: keep }
    await endUnfinished(userId)
    return (await deleteSessions(where, userId)).count
  }

  // What was proved before the change and is not a session yet. A code or a
  // consent ticket becomes one, or an authorized app, when it is spent, and a
  // login challenge when its code is typed. Before the sessions go, so one
  // spent in between is in the delete that follows.
  async function endUnfinished(userId: string): Promise<void> {
    await sys.credential.deleteMany({ where: { userId, type: { in: ['handoff', 'authCode', 'consent'] } } })
    await sys.loginChallenge.deleteMany({ where: { userId }, ...PURGE })
  }

  // A mailed change of address is spent with no session, so ending the sessions
  // of whoever asked for it does not end the link.
  async function endEmailChange(userId: string): Promise<void> {
    await sys.verification.deleteMany({ where: { purpose: 'emailChange', userId }, ...PURGE })
  }

  // A link mailed before a password was set must not replace it afterwards.
  async function endPasswordLinks(email: string): Promise<void> {
    await sys.verification.deleteMany({
      where: { purpose: { in: ['passwordReset', 'invitation'] }, identifier: email }, ...PURGE,
    })
  }

  // The first proof of a never-verified address. Nothing already on the account
  // was shown to belong to the mailbox's holder: a stranger can have made it and
  // left a password, an API key, a second factor or a pending change of address.
  // Every one is a way in or a lockout, so every one goes. A magic link keeps the
  // factor, because a link never stands in for a code (`FJS-D888`); a reset and
  // an identity proved by its provider take it too, or a stranger's factor
  // would lock the holder out for good.
  async function evictUnproven(userId: string, opts: { keepFactor?: boolean } = {}): Promise<number> {
    const where: Record<string, unknown> = { userId }
    if (opts.keepFactor) where.type = { notIn: [TOTP_LIVE, TOTP_PENDING, RECOVERY] }
    const { count: credentials } = await sys.credential.deleteMany({ where })
    await endUnfinished(userId)
    await endEmailChange(userId)
    const { count: sessions } = await deleteSessions({ userId }, userId)
    if (credentials || sessions) await audit('credentials.evicted', {
      model: personModel, recordId: userId, actorId: userId, actorType: 'user',
      meta:  { credentials, sessions },
    })
    return sessions
  }

  // Every delete of sessions a person may have handed to an app goes through
  // here, so an ended authorized app is one `app.revoked` entry each and the
  // trail tells an app revocation from a browser sign-out by operation alone
  // (`FJS-D1950`). The apps are read before the delete because a `deleteMany`
  // entry names no rows; an expired one is not read and not announced.
  async function deleteSessions(where: Record<string, unknown>, actorId: string): Promise<{ count: number, apps: number }> {
    const { count, apps } = await deleteSessionRows(where)
    await auditRevokedApps(apps, actorId)
    return { count, apps: apps.length }
  }

  // The two halves, apart for `deleteUser`: its delete can still be refused, and
  // the trail must not say an app was revoked that was not.
  async function deleteSessionRows(where: Record<string, unknown>): Promise<{ count: number, apps: any[] }> {
    const apps = await sys.session.findMany({ where: { ...where, clientId: { not: null } } })
    const { count } = await sys.session.deleteMany({ where, ...PURGE })
    return { count, apps }
  }

  async function auditRevokedApps(apps: any[], actorId: string): Promise<void> {
    for (const app of apps) await audit('app.revoked', {
      model: 'Session', recordId: String(app.id), actorId, actorType: 'user',
      meta:  { clientId: app.clientId },
    })
  }

  // Registration where the app can mail (`FJS-D1310`). The answer is the same
  // for a held address and a free one, so it goes out before the lookup does,
  // as `requestPasswordReset`'s does (FJS-1832); the password is checked first
  // because a weak one says nothing about the address. A free address gets the
  // verification mail and no row in `User` until the click, so a stranger cannot
  // pre-register somebody's address under a password of their own. A held one
  // gets a mail to its owner instead, through `onCredentialChanged`.
  async function requestRegistration(data: CreateUserInput): Promise<void> {
    if (data.password != null) requireStrongPassword(data.password)
    const address = String(data.email).trim().toLowerCase()
    const name    = data.name ?? null
    const secret  = data.password ?? null

    setTimeout(async () => {
      try {
        const holder = await sys[person].findFirst({ where: { email: address } })
        if (holder) {
          await credentialChanged('registration.attempted', String(holder.id), {
            model: personModel, recordId: String(holder.id), actorId: String(holder.id), actorType: 'user',
          })
          return
        }

        let hashed = secret ? await hashPassword(secret) : null
        // Two live requests that disagree on the password cannot be told apart,
        // so the click makes the account with none and its owner sets one by reset.
        const pending = await sys.verification.findFirst({ where: { purpose: 'registration', identifier: address } })
        if (pending && !(secret && pending.secret && await verifyPassword(secret, pending.secret))) hashed = null
        await sys.verification.deleteMany({
          where: { purpose: 'registration', identifier: address }, ...PURGE,
        })

        const token = generateToken()
        await sys.verification.create({
          data: {
            purpose:    'registration',
            identifier: address,
            value:      token,
            secret:     hashed,
            registrant: name,
            expiresAt:  expiresAt(emailVerificationTtl, sys.$now()),
          }
        })

        // Still in memory -- after this the token is @guarded.
        await onEmailVerificationRequested!({ email: address, token })
      } catch (err) {
        console.warn('[auth] registration request failed after answering:', (err as Error)?.message)
      }
    }, 0)
  }

  /** The click on a `registration` link -- `spendVerification` finds the row and this spends it, making the account. */
  async function confirmRegistration(row: any): Promise<any> {
    // Spent first, by a delete that must find the row, so two clicks make one account.
    const spent = await sys.verification.deleteMany({ where: { id: row.id } })
    if (!spent.count) throw new InvalidTokenError('Invalid or expired verification token')

    const email = String(row.identifier)
    // Somebody may have made the account since the request -- a magic link, a
    // provider. Telling this mailbox so discloses nothing: it holds the address.
    if (await sys[person].findFirst({ where: { email } })) throw new EmailTakenError()

    const made = await registerUser(async tx => {
      const user = await tx[person].create({
        data: { email, name: row.registrant ?? null, isEmailVerified: true },
      })
      if (row.secret) await tx.credential.create({ data: { userId: user.id, type: 'password', value: row.secret } })
      return user
    })
    await audit('registration.confirmed', {
      model: personModel, recordId: String(made.id), actorId: String(made.id), actorType: 'user',
    })
    return made
  }

  // The one spender of a mailed address link. A change of address is the same
  // proof of the same mailbox, so it is spent here rather than at a second
  // route behind a second link. A registration answers the new ROW and
  // `verifyEmail` turns it into the sign-in, so the session is minted by the
  // one caller that hands it back.
  async function spendVerification(token: string, keep?: string): Promise<{ registered: any } | { verified: SessionContext }> {
    // See the note in confirmPasswordReset -- this matched a RESET token
    // without the purpose filter (FJS-476).
    const verification = await sys.verification.findFirst({
      where: {
        purpose: { in: ['emailVerify', 'emailChange', 'registration'] },
        value:   token,
      }
    })
    if (!verification) throw new InvalidTokenError('Invalid or expired verification token')
    if (verification.purpose === 'emailChange')  return { verified: await confirmEmailChange(verification, keep) }
    if (verification.purpose === 'registration') return { registered: await confirmRegistration(verification) }

    const email = verification.identifier
    const user  = await sys[person].findFirst({ where: { email } })
    if (!user) throw new UserNotFoundError()

    await sys[person].update({
      where: { id: user.id },
      data:  { isEmailVerified: true },
    })

    await sys.verification.delete({ where: { id: verification.id } })

    return { verified: toContext({ ...user, isEmailVerified: true }, 'verified') }
  }

  /** The click on an `emailChange` link — `verifyEmail` finds the row and this spends it. */
  async function confirmEmailChange(row: any, keep?: string): Promise<SessionContext> {
    const user = await sys[person].findUnique({ where: { id: row.userId } })
    if (!user) {
      await sys.verification.delete({ where: { id: row.id } })
      throw new UserNotFoundError()
    }

    // Asked again at the click: the address was free when the link was
    // mailed, and somebody may have registered it since.
    const to     = String(row.identifier)
    const holder = await sys[person].findFirst({ where: { email: to } })
    if (holder && String(holder.id) !== String(user.id)) {
      await sys.verification.delete({ where: { id: row.id } })
      throw new EmailTakenError()
    }

    const from    = String(user.email)
    const changed = await sys[person].update({ where: { id: user.id }, data: { email: to, isEmailVerified: true } })
    await sys.verification.delete({ where: { id: row.id } })

    // Every token still in flight for the old address. A magic link to it
    // would otherwise register a fresh account at the click, since the address
    // no longer names this one.
    await sys.verification.deleteMany({ where: { identifier: from }, ...PURGE })
    const sessionsRevoked = await endOtherSessions(String(user.id), keep)

    // The OLD mailbox is told. Whoever changed the address held the session and
    // the password; if that was not the owner, this mail is how they find out.
    await credentialChanged('email.changed', String(user.id), {
      model: personModel, recordId: String(user.id), actorId: String(user.id), actorType: 'user',
      meta: { sessionsRevoked },
    }, from)

    return toContext(changed, 'verified')
  }

  // The one lookup of a session by the token its holder presents. An authorized
  // app's row has a null `token`, and a `where` whose value is null or absent
  // matches rows rather than none, so an empty string or a refresh token never
  // reaches the query.
  async function sessionByToken(token: unknown): Promise<any | null> {
    if (typeof token !== 'string' || !token || token.startsWith(REFRESH_TOKEN_PREFIX)) return null
    return sys.session.findFirst({ where: { token } })
  }

  // Guards for API key operations — encryptionKey is required for these.
  // Using a lazy check so apps that never use API keys don't need to provide it.
  function requireEncryptionKey(operation: string): string {
    if (!encryptionKey) {
      throw new AuthConfigError(
        `LitestoneAuthOptions.encryptionKey is required for ${operation}. ` +
        `Pass { encryptionKey: process.env.ENCRYPTION_KEY } to createLitestoneAuth().`
      )
    }
    return encryptionKey
  }

  // A named function rather than only a method, because verifySession has to
  // call it: the transport resolves every Bearer token through verifySession,
  // so a key that is only reachable via auth.verifyApiKey() is a key nothing
  // ever presents.
  async function verifyApiKeyImpl(rawKey: string): Promise<SessionContext | null> {
    // Issuing is the loud path — createApiKey throws AuthConfigError without a
    // key, which is where a developer finds out. Verifying is the quiet one: it
    // runs on attacker-supplied input on every request, so a missing config
    // answers "not authenticated" rather than throwing a 500 anyone can
    // trigger. verifySession also reaches here as a fallback for any token that
    // missed, and an app with no API keys at all must not pay a throw for that.
    if (!encryptionKey) return null
    const hash = hashApiKey(rawKey, encryptionKey)

    const cred = await sys.credential.findFirst({
      where: { type: 'apiKey', value: hash }
    })
    if (!cred) return null

    // Check credential-level expiry if set
    if (cred.tokenExpiresAt && new Date(cred.tokenExpiresAt) < sys.$now()) return null

    const user = await sys[person].findUnique({ where: { id: cred.userId } })
    if (!user) return null

    return {
      ...toContext(user, 'apiKey'),
      // createApiKey stores the scopes and this dropped them, so a key issued
      // with `servers:read` authenticated with the full standing of its owner
      // and nothing downstream could tell the difference. `scope` is stored
      // space-joined, the same shape OAuth uses.
      ...(cred.scope ? { scopes: cred.scope.split(/\s+/).filter(Boolean) } : {}),
      // Which key this was. An app that records per-key usage, or revokes one
      // key without touching the others, has no other way to ask.
      credentialId: String(cred.id),
    }
  }

  /**
   * Is this session's support episode still running?
   *
   * One owner for the comparison, because two places ask it and they must agree:
   * `verifySession` decides whether the token resolves to the subject, and
   * `startSupport` decides whether a new episode may begin. Reading the column in
   * one and the clock in the other is what made a lapsed episode unclearable.
   */
  function liveEpisode(session: { impersonatingUserId?: unknown; impersonationEndsAt?: unknown }): boolean {
    return Boolean(session.impersonatingUserId)
      && session.impersonationEndsAt != null
      && new Date(session.impersonationEndsAt as string) > sys.$now()
  }

  // ─── Magic link ───────────────────────────────────────────────────────────
  //
  // The mailbox as a first factor (`FJS-D888`). It proves the address and
  // nothing more, so three accounts are answered three ways:
  //   · nobody holds the address — the click creates the account, through
  //     `onRegistered`. Never at the request: a row made before the mailbox
  //     answers squats the address (see `oauthResolve` § 3).
  //   · a second factor is on — the click earns a ticket, as a password does.
  //   · the only way in is an OAuth provider — refused, at the request and
  //     again at the click. The mailbox never secured that account (FJS-987).

  const MAGIC = 'magicLink'
  const MAGIC_META = { method: MAGIC }

  // `confirmPasswordReset`'s test, and for its reason: a password account is
  // already one reset away from its mailbox, a provider-only one is not.
  //
  // A provider attached to an account that already existed is marked `isLinked`
  // and does not count: the mailbox vouched for that account first.
  const securedByProvider = (creds: any[]): boolean =>
    !creds.some(c => c.type === 'password')
    && creds.some(c => String(c.type).startsWith('oauth:') && c.isLinked !== true)

  async function providerOnly(userId: string): Promise<boolean> {
    return securedByProvider(await sys.credential.findMany({ where: { userId } }))
  }

  async function refuseMagicLink(reason: string, userId: string | null, email: string | null, retryable = false): Promise<never> {
    if (!userId && email) userId = (await sys[person].findFirst({ where: { email } }))?.id ?? null
    await audit('login.failed', {
      model:   personModel,
      recordId: userId || null,
      actorId: userId,
      meta:    { ...MAGIC_META, reason, email },
    })
    if (onLoginFailed) await onLoginFailed({ email, userId, reason, stage: 'magic-link' })
    throw new InvalidTokenError('Invalid or expired sign-in link', retryable)
  }

  // Answers before anything that tells a held address from a free one runs —
  // `requestPasswordReset`'s rule (FJS-1832), and this one mails a free address
  // too, so the lookup is all there is to hide.
  async function requestMagicLink(email: string): Promise<void> {
    setTimeout(async () => {
      try {
        // `@lower` reaches a `User` where-clause and not `identifier`, so the
        // row is minted under the address the click will create the user with.
        const address = email.toLowerCase()
        const user    = await sys[person].findFirst({ where: { email: address } })
        if (user && await providerOnly(user.id)) {
          await audit('login.failed', {
            model: personModel, recordId: user.id, actorId: user.id,
            meta:  { ...MAGIC_META, reason: 'no-password-credential', email: address, stage: 'request' },
          })
          return
        }

        await sys.verification.deleteMany({
          where: { purpose: MAGIC, identifier: address }, ...PURGE,
        })

        const token = generateToken()
        const code  = generateCode()
        await sys.verification.create({
          data: {
            purpose:    MAGIC,
            identifier: address,
            value:      token,
            code,
            expiresAt:  expiresAt(magicLinkTtl, sys.$now()),
          }
        })

        // Still in memory — after this both are @guarded.
        await onMagicLinkRequested!({ email: address, token, code })
      } catch (err) {
        console.warn('[auth] magic link request failed after answering:', (err as Error)?.message)
      }
    }, 0)
  }

  async function verifyMagicLink(
    proof: { token: string } | { email: string; code: string },
    from?: SignInOrigin,
  ): Promise<LoginResult> {
    let row: any
    if ('token' in proof) {
      row = await sys.verification.findFirst({ where: { purpose: MAGIC, value: proof.token } })
      if (!row) return refuseMagicLink('no-such-link', null, null)
    } else {
      const address = proof.email.toLowerCase()
      row = await sys.verification.findFirst({ where: { purpose: MAGIC, identifier: address } })
      if (!row) return refuseMagicLink('no-such-link', null, address)

      // The ceiling is `completeLogin`'s: both are six digits standing in
      // front of a session, so one number answers how many guesses that is.
      if (!await claimAttempt(sys.verification, row.id)) {
        await sys.verification.deleteMany({ where: { id: row.id } })
        return refuseMagicLink('no-such-link', null, address)
      }
      if (!codesMatch(proof.code, String(row.code ?? ''))) {
        return refuseMagicLink('bad-code', null, address, await attemptsLeft(sys.verification, row.id))
      }
    }

    // Spent before anything is issued, and by a delete that must find the row,
    // so two clicks that both read it sign in once.
    const spent = await sys.verification.deleteMany({ where: { id: row.id } })
    if (!spent.count) return refuseMagicLink('no-such-link', null, String(row.identifier))

    const email = String(row.identifier)
    const user  = await sys[person].findFirst({ where: { email } })

    if (!user) {
      const made = await registerUser(tx => tx[person].create({ data: { email, isEmailVerified: true } }))
      await audit('magiclink.registered', {
        model: personModel, recordId: String(made.id), actorId: String(made.id), actorType: 'user',
        meta:  MAGIC_META,
      })
      return firstFactorProven(made, MAGIC_META, 'session', from)
    }

    // Re-asked at the click: a provider linked between the mail and the click
    // makes it the account the request would have refused.
    if (await providerOnly(user.id)) return refuseMagicLink('no-password-credential', user.id, email)

    // The click is the same proof `verifyEmail` takes, and the first one here.
    if (user.isEmailVerified !== true) {
      await evictUnproven(String(user.id), { keepFactor: true })
      await sys[person].update({ where: { id: user.id }, data: { isEmailVerified: true } })
    }

    return firstFactorProven({ ...user, isEmailVerified: true }, MAGIC_META, 'session', from)
  }

  // ─── IAuth ────────────────────────────────────────────────────────────────


  // ─── The consent ticket ───────────────────────────────────────────────────
  //
  // What `/authorize`'s consent step carries between the proof and the click.
  // A user id in the form would be a forgery anybody could post; the ticket is
  // spent once, by whichever of Allow or Deny comes first, and only for the
  // client, redirect, resource and PKCE challenge the proof was made under.
  async function issueConsent(opts: ConsentBinding & { userId: string }): Promise<{ ticket: string, expiresAt: string }> {
    const secret = requireEncryptionKey('issueConsent')
    const ticket = generateToken()
    const until  = expiresAt(CONSENT_TTL, sys.$now())
    await sys.credential.create({ data: {
      userId: opts.userId, type: 'consent', value: hashConsent(ticket, opts.challenge, secret),
      label: opts.resource, clientId: opts.clientId, redirectUri: opts.redirectUri, tokenExpiresAt: until,
    } })
    return { ticket, expiresAt: until }
  }

  async function redeemConsent(opts: ConsentBinding & { ticket: string }): Promise<{ userId: string } | null> {
    const secret = requireEncryptionKey('redeemConsent')
    if (typeof opts?.ticket !== 'string' || !opts.ticket || typeof opts.challenge !== 'string') return null
    const row = await sys.credential.findFirst({ where: { type: 'consent', value: hashConsent(opts.ticket, opts.challenge, secret) } })
    if (!row) return null
    const { count } = await sys.credential.deleteMany({ where: { id: row.id, type: 'consent' } })
    if (!count || !row.tokenExpiresAt || new Date(row.tokenExpiresAt) <= sys.$now()) return null
    if (row.clientId !== opts.clientId || row.redirectUri !== opts.redirectUri || row.label !== opts.resource) return null
    return { userId: String(row.userId) }
  }

  // ─── The access token ─────────────────────────────────────────────────────
  //
  // Silent: the route that trades a code or a refresh token for one records
  // the grant, and a verb that also audited would file every issue twice.
  async function issueAccessToken(opts: AccessTokenRequest): Promise<{ token: string, expiresAt: string }> {
    const secret = requireEncryptionKey('issueAccessToken')
    for (const key of ['userId', 'clientId', 'audience'] as const)
      if (typeof opts?.[key] !== 'string' || !opts[key]) throw new AuthConfigError(`issueAccessToken needs ${key}`)
    const now   = sys.$now()
    const until = expiresAt(accessTokenTtl, now)
    const token = signAccessToken({
      sub: opts.userId, cid: opts.clientId, aud: opts.audience,
      iat: Math.floor(now.getTime() / 1000), exp: Math.floor(new Date(until).getTime() / 1000),
      ...(opts.sessionId ? { sid: opts.sessionId } : {}),
    }, secret)
    return { token, expiresAt: until }
  }

  // No row is read: a read-only copy holding the key accepts the token as the
  // primary does. Every miss is anonymous, never a throw, as for an API key.
  async function verifyAccessToken(token: string): Promise<SessionContext | null> {
    if (!encryptionKey) return null
    const claims = readAccessToken(token, encryptionKey)
    if (!claims || claims.exp * 1000 <= sys.$now().getTime()) return null
    const user = await sys[person].findUnique({ where: { id: claims.sub } })
    if (!user) return null
    return {
      ...toContext(user, 'accessToken'),
      authorizedApp: { clientId: claims.cid, audience: claims.aud, ...(claims.sid ? { sessionId: claims.sid } : {}) },
    }
  }

  // ─── The authorized app ───────────────────────────────────────────────────
  //
  // A `Session` row with a `clientId` and no `token` (`FJS-D1927`), made when
  // `/token` spends a code. The refresh token is answered once and kept only
  // as its hash. Every refusal is the one `InvalidGrantError`, so an unknown
  // token, an expired row and another client's token read the same.

  async function accessFor(row: any, audience: string): Promise<Omit<AuthorizedAppTokens, 'refreshToken'>> {
    const { token, expiresAt: until } = await issueAccessToken({
      userId: String(row.userId), clientId: String(row.clientId), audience, sessionId: String(row.id),
    })
    const expiresIn = Math.max(0, Math.round((new Date(until).getTime() - sys.$now().getTime()) / 1000))
    return { accessToken: token, expiresIn, sessionId: String(row.id) }
  }

  async function authorizeApp(opts: AuthorizedAppRequest): Promise<AuthorizedAppTokens> {
    const secret = requireEncryptionKey('authorizeApp')
    for (const key of ['userId', 'clientId', 'audience'] as const)
      if (typeof opts?.[key] !== 'string' || !opts[key]) throw new AuthConfigError(`authorizeApp needs ${key}`)
    // The person was proven at /authorize; a code spent after the account went
    // is a grant with nobody behind it.
    const user = await sys[person].findUnique({ where: { id: opts.userId } })
    if (!user) throw new InvalidGrantError('The approving account no longer exists')
    await appVeto(user, 'accessToken', { clientId: opts.clientId })
    const refreshToken = generateRefreshToken()
    const row = await sys.session.create({ data: {
      userId:       opts.userId,
      clientId:     opts.clientId,
      token:        null,
      refreshToken: hashRefreshToken(refreshToken, secret),
      expiresAt:    expiresAt(refreshTokenTtl, sys.$now()),
      ...(opts.ipAddress ? { ipAddress: opts.ipAddress } : {}),
      ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
    } })
    await audit('app.authorized', {
      model: 'Session', recordId: String(row.id), actorId: opts.userId, actorType: 'user',
      meta:  { clientId: opts.clientId },
    })
    return { ...(await accessFor(row, opts.audience)), refreshToken }
  }

  // The row holds one previous hash. The one a rotation displaces is kept until
  // the app's own expiry, so a token presented two rotations late still revokes
  // the app (`FJS-D1931`) rather than reading as unknown.
  async function retireRefreshToken(app: any): Promise<void> {
    if (!app.previousRefreshToken) return
    await sys.credential.create({ data: {
      userId: app.userId, type: RETIRED_REFRESH, value: app.previousRefreshToken, label: String(app.id),
      clientId: app.clientId, createdAt: app.rotatedAt, tokenExpiresAt: app.expiresAt,
    } })
  }

  // Inside the grace a displaced token is a client that retried twice, which is
  // refused and revokes nothing.
  async function appOfRetiredToken(hash: string, now: Date): Promise<any> {
    const retired = await sys.credential.findFirst({ where: { type: RETIRED_REFRESH, value: hash } })
    if (!retired || now.getTime() - new Date(retired.createdAt).getTime() <= REFRESH_REUSE_GRACE_MS) return null
    const app = await sys.session.findFirst({ where: { id: retired.label } })
    return app ? { ...app, rotatedAt: retired.createdAt } : null
  }

  async function refreshAuthorizedApp(opts: AuthorizedAppRefresh): Promise<AuthorizedAppTokens> {
    const secret = requireEncryptionKey('refreshAuthorizedApp')
    const presented = opts?.refreshToken
    if (typeof presented !== 'string' || !presented.startsWith(REFRESH_TOKEN_PREFIX)) throw new InvalidGrantError(REFRESH_REFUSED)
    if (typeof opts.clientId !== 'string' || !opts.clientId) throw new InvalidGrantError(REFRESH_REFUSED)
    const hash = hashRefreshToken(presented, secret)
    const now  = sys.$now()

    const current = await sys.session.findFirst({ where: { refreshToken: hash } })
    if (current) {
      if (current.clientId !== opts.clientId) throw new InvalidGrantError(REFRESH_REFUSED)
      const next = generateRefreshToken()
      // Keyed on the hash just read: of two refreshes racing on one token, one
      // rotates and the other falls to the previous-token branch below.
      const { count } = await sys.session.updateMany({
        where: { id: current.id, refreshToken: hash },
        data:  { refreshToken: hashRefreshToken(next, secret), previousRefreshToken: hash, rotatedAt: now.toISOString() },
      })
      if (count) {
        await retireRefreshToken(current)
        await audit('app.refreshed', {
          model: 'Session', recordId: String(current.id), actorId: String(current.userId), actorType: 'user',
          meta:  { clientId: opts.clientId },
        })
        return { ...(await accessFor(current, opts.audience)), refreshToken: next }
      }
    }

    const prior = await sys.session.findFirst({ where: { previousRefreshToken: hash } }) ?? await appOfRetiredToken(hash, now)
    if (!prior || prior.clientId !== opts.clientId) throw new InvalidGrantError(REFRESH_REFUSED)

    if (prior.rotatedAt && now.getTime() - new Date(prior.rotatedAt).getTime() <= REFRESH_REUSE_GRACE_MS) {
      // The retry of a refresh whose answer was lost. Only hashes are kept, so
      // the token that answer carried cannot be handed back; a new one replaces
      // it, and `previousRefreshToken` and `rotatedAt` stay, so the window is
      // still measured from the first rotation.
      const next = generateRefreshToken()
      const { count } = await sys.session.updateMany({
        where: { id: prior.id, previousRefreshToken: hash },
        data:  { refreshToken: hashRefreshToken(next, secret) },
      })
      if (!count) throw new InvalidGrantError(REFRESH_REFUSED)
      return { ...(await accessFor(prior, opts.audience)), refreshToken: next }
    }

    await sys.session.deleteMany({ where: { id: prior.id }, ...PURGE })
    await audit('app.reuse-refused', {
      model: 'Session', recordId: String(prior.id),
      meta:  { clientId: opts.clientId, userId: String(prior.userId) },
    })
    throw new InvalidGrantError(REFRESH_REFUSED)
  }

  return {

    // Present only where the app mails them — see `onMagicLinkRequested`.
    ...(onMagicLinkRequested ? { requestMagicLink, verifyMagicLink } : {}),

    // Present only where the app mails a verification -- there is no mailbox to
    // equalize with otherwise, and register keeps createUser + login.
    ...(onEmailVerificationRequested ? { requestRegistration } : {}),

    // Exposed so auth can read it without requiring the caller
    // to pass sessionTtl to both createLitestoneAuth and auth.
    _sessionTtl: sessionTtl,

    // The expired-row sweep. auth starts it in work() and stops it at
    // shutdown, so an app that mounts the plugin prunes without a plugin of its
    // own, and a one-shot boot (junction call, the snapshot tools) sweeps nothing.
    cleanup: createAuthCleanupJobs(db),

    // `/authorize`'s client registry: one cache per auth object, on its clock.
    // A test sets `fetch` and `allowPrivate` here to serve documents itself.
    clients: { now: () => sys.$now(), cache: new ClientCache() },

    // The consent step's ticket needs the key, and `/authorize` mounts only
    // where these exist.
    ...(encryptionKey ? { issueConsent, redeemConsent } : {}),

    // Only an App with a key can sign one, so only that App has the verb.
    ...(encryptionKey ? { issueAccessToken } : {}),
    ...(encryptionKey ? { authorizeApp, refreshAuthorizedApp } : {}),

    // ── verifySession ────────────────────────────────────────────────────
    // Hot path — called on every authenticated request.
    // Two db lookups maximum: session → user.
    // Sessions are not extended on access (no sliding expiry) — the expiresAt
    // set at login is final. Intentional: avoids a write on every request.

    async verifySession(token: string): Promise<SessionContext | null> {
      // An API key is a Bearer token too, and the transport has one door:
      // http.ts calls verifySession and nothing else. Without this branch
      // createApiKey() succeeds and every request carrying the key it returned
      // is anonymous — a key that can be issued and never used. The prefix is
      // ours (crypto.ts), so it routes without costing a session lookup.
      if (token.startsWith(API_KEY_PREFIX)) return verifyApiKeyImpl(token)
      if (token.startsWith(ACCESS_TOKEN_PREFIX)) return verifyAccessToken(token)

      const session = await sessionByToken(token)
      if (session) {
        // ── Support mode ────────────────────────────────────────────────
        //
        // The token is the OPERATOR's and the principal it answers is the
        // SUBJECT's, which is the whole of how an episode is bounded: every
        // layer above this line grades the subject, so an operator cannot
        // exceed what the person they are helping could do and nothing has to
        // remember to check.
        //
        // The expiry is read HERE rather than left to the sweep. A cron makes
        // an episode end eventually; this makes it end.
        //
        // A subject who no longer exists, or an episode that has lapsed, leaves
        // the operator resolving as themselves — the columns are a modifier on
        // their own session and an inapplicable modifier drops away. Answering
        // null instead would sign an operator out of their own account because
        // somebody else was deleted.
        if (liveEpisode(session)) {
          const subject = await sys[person].findUnique({ where: { id: session.impersonatingUserId } })
          if (subject) return {
            // `toContext` and not `sessionFor`, though they build the same
            // thing: `sessionFor` is documented as never being wired to
            // anything a request can name, and keeping that true is worth more
            // than the one line it saves. The id here comes off a stored column
            // that only an authorised start could write, not off the request.
            ...toContext(subject, 'session'),
            sessionId: String(session.id),
            support: {
              operatorId: String(session.userId),
              // The episode IS this session's excursion, so its id is the
              // session's. A minted one would be a second thing to keep in step.
              episodeId:  String(session.id),
              reason:     String(session.impersonationReason ?? ''),
              endsAt:     session.impersonationEndsAt,
            },
          }
        }

        const user = await sys[person].findUnique({ where: { id: session.userId } })
        // The session id travels on the context so a service can tell which of
        // the caller's sessions is the one asking — without ever being handed
        // the token that would let it answer by comparison.
        return user
          ? { ...toContext(user, 'session'), sessionId: String(session.id), ...(session.isEnrollmentOnly ? { isEnrollmentOnly: true } : {}) }
          : null
      }

      // A key issued before the prefix existed, or by an app that generates its
      // own. One extra query, and only on a token that already missed.
      return verifyApiKeyImpl(token)
    },

    // ── sessionFor ───────────────────────────────────────────────────────
    //
    // A session for a caller who is presenting nothing, because there is
    // nothing left to present: deferred work runs long after the request that
    // asked for it, so `app.runAs(userId, …)` has an id and no token.
    //
    // It goes through `toContext` like every other path, which is the point —
    // the standing a job is graded at is built by the same function, from the
    // same row, with the app's own `sessionFields` applied. A parallel builder
    // here would be a second answer to "what standing does this user hold",
    // diverging exactly where it matters least visibly.
    //
    // `authMethod: 'created'` says how this session came to exist: not a
    // session row, not a key, no credential proved. Anything auditing *how* a
    // caller authenticated can tell it apart from one that did.
    //
    // Read fresh, never restored. A user demoted since enqueue is graded at the
    // standing they hold now, and a deleted one answers null.

    async sessionFor(userId: string): Promise<SessionContext | null> {
      const user = await sys[person].findUnique({ where: { id: userId } })
      return user ? toContext(user, 'created') : null
    },

    // ── startSupport / endSupport ────────────────────────────────────────
    //
    // Support mode: an operator acts as somebody else, bounded at that
    // person's own standing and recorded against the operator's name.
    //
    // WHO MAY is not decided here. These take a token that has already been
    // resolved by the caller above them, and the route is where the app's
    // guard runs — this package has no way to grade an operator, and a level
    // hard-coded here would be a second answer to a question the app already
    // answers once. The refusals that ARE here are the ones no app should be
    // able to opt out of: no subject, no reason, no self, no chaining.
    //
    // Both are single writes to the operator's own row. There is nothing to
    // mint and nothing to revoke, which is why there is no way back to lose.

    async startSupport(
      token:   string,
      subjectId: string,
      reason:  string,
      ttl?:    string,
    ): Promise<{ endsAt: string }> {
      const session = await sessionByToken(token)
      if (!session) throw new InvalidTokenError('No live session for this token')

      // Chaining is refused rather than nested. An operator already inside an
      // episode is resolving as the subject, so a second start would record
      // the SUBJECT as the operator of the next one — the trail would name a
      // person who did nothing.
      //
      // **Asked with the CLOCK, the same way `verifySession` asks it.** A lapsed
      // episode leaves its columns set until something clears them, and reading
      // the column alone made a lapse permanent: the session resolves as the
      // operator again — correctly, since resolution reads the clock — and every
      // start after that is refused for an episode nobody is in. There is no way
      // out of that state a person could find (`example`: `verify:support`).
      if (session.impersonatingUserId && liveEpisode(session))
        throw new SupportEpisodeError('Already in a support session — end it before starting another')

      if (String(session.userId) === String(subjectId))
        throw new SupportEpisodeError('Cannot start a support session against yourself')

      if (!reason?.trim()) throw new AuthConfigError('A support session needs a reason')

      const subject = await sys[person].findUnique({ where: { id: subjectId } })
      if (!subject) throw new UserNotFoundError(`No user '${subjectId}'`)

      // The app may ask for less than the ceiling and never for more. A
      // requested ttl is a preference; the cap is the rule, and a ttl that is
      // not a finite positive duration is the cap too — `parseTtl` of twenty
      // digits is a number a Date cannot hold, and its toISOString is a 500.
      const now  = sys.$now()
      const cap  = new Date(expiresAt(supportTtl, now))
      const ms   = ttl && !Number.isNaN(parseInt(ttl, 10)) ? parseTtl(ttl) : NaN
      const want = Number.isFinite(ms) && ms > 0 ? new Date(now.getTime() + ms) : cap
      const endsAt = (Number.isNaN(want.getTime()) || want > cap ? cap : want).toISOString()

      await sys.session.update({
        where: { id: session.id },
        data:  {
          impersonatingUserId: String(subjectId),
          impersonationReason: reason.trim(),
          impersonationEndsAt: endsAt,
        },
      })

      // The trail already has the write — Session carries @@trail(audit), so the
      // stamp above is an entry with `before` and `after`, and the token is
      // @guarded so it is redacted there. This says the same thing in the
      // vocabulary a person reads the trail with, and is what a start that was
      // REFUSED would need if refusals are ever recorded.
      //
      // Through the helper so the SUBJECT is told: somebody else acting in
      // their account is the change they could learn of no other way.
      await credentialChanged('support.started', String(subjectId), {
        model:   'Session',
        recordId: String(session.id),
        actorId: String(session.userId),
        meta:    { subjectId: String(subjectId), reason: reason.trim(), endsAt },
      })

      return { endsAt }
    },

    async endSupport(token: string): Promise<{ ended: boolean }> {
      const session = await sessionByToken(token)
      if (!session?.impersonatingUserId) return { ended: false }

      // An explicit null clears (Invariant 9). Ending twice is a no-op rather
      // than an error: the second call is what a reconnecting tab sends.
      await sys.session.update({
        where: { id: session.id },
        data:  {
          impersonatingUserId: null,
          impersonationReason: null,
          impersonationEndsAt: null,
        },
      })

      await audit('support.ended', {
        model:   'Session',
        recordId: String(session.id),
        actorId: String(session.userId),
        meta:    { subjectId: String(session.impersonatingUserId) },
      })

      return { ended: true }
    },

    async login(email: string, password: string, from?: SignInOrigin): Promise<LoginResult> {
      return passwordFirstFactor(email, password, 'session', from) as Promise<LoginResult>
    },

    async completeLogin(challenge: string, code: string, from?: SignInOrigin): Promise<{ token: string; user: SessionContext }> {
      return secondFactor(challenge, code, 'session', from) as Promise<{ token: string; user: SessionContext }>
    },

    // The same two steps for a screen that must not sign anybody in (`FJS-D1948`).
    async authenticate(email: string, password: string): Promise<ProofResult> {
      return passwordFirstFactor(email, password, 'proof') as Promise<ProofResult>
    },

    async completeAuthenticate(challenge: string, code: string): Promise<{ userId: string }> {
      return secondFactor(challenge, code, 'proof') as Promise<{ userId: string }>
    },

    // ── TOTP: enrollment and the way back ────────────────────────────────
    //
    // Every one of these is reached from a service, so the caller is already
    // authenticated and `userId` is theirs. The service asks
    // `requireReauthenticated` first on the ones that change what the account
    // requires (`FJS-D1209`); nothing here asks for the password.

    async setupTotp(userId: string): Promise<{ secret: string; qr: string }> {
      requireEncryptionKey('setupTotp')
      const user = await sys[person].findUnique({ where: { id: userId } })
      if (!user) throw new UserNotFoundError()

      // Refused rather than replaced. Overwriting would invalidate the secret the
      // person's authenticator holds while their next login still demands a code
      // from it — the account is then locked by a call that answered 200.
      if (await liveTotp(userId)) throw new TotpAlreadyEnabledError()

      // One enrollment in flight. A second `setupTotp` supersedes the first,
      // because a person who scanned the wrong QR code asks again and the
      // abandoned secret must not stay confirmable.
      for (const stale of await sys.credential.findMany({ where: { userId, type: TOTP_PENDING } })) {
        enrollmentMisses.delete(String(stale.id))
      }
      // One transaction, so two calls at once cannot both delete and then both create.
      const secret = generateTotpSecret()
      await sys.$transaction(async (tx: any) => {
        await tx.credential.deleteMany({ where: { userId, type: TOTP_PENDING } })
        await tx.credential.create({ data: { userId, type: TOTP_PENDING, value: secret } })
      })

      return { secret, qr: otpauthUri({ secret, account: user.email, issuer: totpIssuer }) }
    },

    async confirmTotp(userId: string, code: string, opts?: { exceptSessionId?: string }): Promise<{ recoveryCodes: string[] }> {
      requireEncryptionKey('confirmTotp')
      // No freshness asked here: this call is the second half of `setupTotp`,
      // which asked. What it proves is the DEVICE.
      if (await liveTotp(userId)) throw new TotpAlreadyEnabledError()
      const pending = await sys.credential.findFirst({ where: { userId, type: TOTP_PENDING } })
      if (!pending) throw new NotFoundError('No enrollment in progress — call setupTotp first')

      // Counted before the code is compared and with no await between the read
      // and the write, so a burst cannot share one count (FJS-3185).
      const id     = String(pending.id)
      const missed = (enrollmentMisses.get(id) ?? 0) + 1
      enrollmentMisses.set(id, missed)
      const step = missed > loginChallengeAttempts ? null : verifyTotpCode(pending.value, code, sys.$now(), totpDrift)
      if (step === null) {
        const spent  = missed >= loginChallengeAttempts
        await audit('totp.confirm.failed', {
          model: 'Credential', recordId: id,
          actorId: userId, actorType: 'user',
          meta: { attempts: missed, spent },
        })
        if (!spent) throw new ReauthenticationFailedError('Invalid code')
        // Spent like a login ticket: the next try is `setupTotp`, which asks for
        // the password and mints a new secret to guess at from nothing.
        // The count stays: a call that read the row before this must still find it spent.
        await sys.credential.deleteMany({ where: { id: pending.id, type: TOTP_PENDING } })
        throw new ReauthenticationFailedError('Invalid code — too many attempts, start again with setupTotp')
      }
      enrollmentMisses.delete(id)

      // Promoted rather than copied: the row keeps its id and the `totpPending`
      // spelling stops existing, so there is no window where both types answer
      // for this user.
      //
      // `totpLastStep` is set from the confirming code, which spends it. Left
      // null, the very code that switched the factor on would also log the person
      // in for the rest of its window — the replay the column exists to refuse,
      // reachable on the one request where the code is guaranteed to be on screen.
      const { count } = await sys.credential.updateMany({
        where: { id: pending.id, type: TOTP_PENDING },
        data:  { type: TOTP_LIVE, totpLastStep: step }
      })
      if (!count) throw new NotFoundError('No enrollment in progress — call setupTotp first')

      const recoveryCodes = await issueRecoveryCodes(userId)

      // The factor exists, so a session held to enrollment (`FJS-D1008`) is
      // released: the same token carries on, with no second sign-in to type a
      // code that was spent a line ago.
      const sessionsRevoked = await endOtherSessions(userId, opts?.exceptSessionId)
      await sys.session.updateMany({ where: { userId, isEnrollmentOnly: true }, data: { isEnrollmentOnly: false } })

      await credentialChanged('totp.enabled', userId, {
        model: 'Credential', recordId: String(pending.id),
        actorId: userId, actorType: 'user',
        meta: { recoveryCodes: recoveryCodes.length, sessionsRevoked },
      })

      return { recoveryCodes }
    },

    async disableTotp(userId: string, opts?: { exceptSessionId?: string }): Promise<void> {
      const cred = await liveTotp(userId)
      if (!cred) throw new NotFoundError('Two-factor authentication is not enabled')

      // The kept session goes back to enrollment before the factor goes.
      const user = await sys[person].findUnique({ where: { id: userId } })
      if (opts?.exceptSessionId && await owesSecondFactor(user)) {
        await sys.session.updateMany({ where: { id: opts.exceptSessionId, userId }, data: { isEnrollmentOnly: true } })
      }

      // The codes go with it. A recovery code outliving the factor it recovers is
      // a second password nobody remembers having.
      await sys.credential.deleteMany({ where: { userId, type: TOTP_LIVE } })
      await sys.credential.deleteMany({ where: { userId, type: TOTP_PENDING } })
      await sys.credential.deleteMany({ where: { userId, type: RECOVERY } })
      await sys.loginChallenge.deleteMany({ where: { userId }, ...PURGE })
      const sessionsRevoked = await endOtherSessions(userId, opts?.exceptSessionId)

      await credentialChanged('totp.disabled', userId, {
        model: 'Credential', recordId: String(cred.id),
        actorId: userId, actorType: 'user',
        meta: { sessionsRevoked },
      })
    },

    async regenerateRecoveryCodes(userId: string, opts?: { exceptSessionId?: string }): Promise<{ recoveryCodes: string[] }> {
      if (!await liveTotp(userId)) throw new NotFoundError('Two-factor authentication is not enabled')

      const recoveryCodes   = await issueRecoveryCodes(userId)
      const sessionsRevoked = await endOtherSessions(userId, opts?.exceptSessionId)
      await credentialChanged('recoveryCodes.regenerated', userId, {
        model: 'Credential', recordId: null,
        actorId: userId, actorType: 'user',
        meta: { count: recoveryCodes.length, sessionsRevoked },
      })
      return { recoveryCodes }
    },

    // ── resetTotp: an operator removes somebody else's factor ────────────
    //
    // WHO MAY is the service's to decide (`FJS-D264`); this is what a reset IS,
    // whoever asked. Every way the old factor answers goes — the secret, an
    // enrollment in flight, the recovery codes, a half-finished login — and so
    // does every session, because the device that was lost usually holds one.
    // API keys stay: a lost phone is not a leaked key.
    //
    // The two refusals here are the ones no caller may opt out of. Resetting
    // your own is `disableTotp`, behind the reauthentication this skips.

    async resetTotp(userId: string, opts: { actorId: string }): Promise<{ sessionsRevoked: number }> {
      if (!opts?.actorId) throw new AuthConfigError('resetTotp requires the operator it is recorded against')
      if (String(opts.actorId) === String(userId)) {
        throw new ReauthenticationFailedError('Resetting your own second factor is disableTotp, which asks you to confirm your password')
      }

      const user = await sys[person].findUnique({ where: { id: userId } })
      if (!user) throw new UserNotFoundError(`No user '${userId}'`)

      const cred = await liveTotp(userId)
      if (!cred) throw new NotFoundError('Two-factor authentication is not enabled for this account')

      await sys.credential.deleteMany({ where: { userId, type: TOTP_LIVE } })
      await sys.credential.deleteMany({ where: { userId, type: TOTP_PENDING } })
      await sys.credential.deleteMany({ where: { userId, type: RECOVERY } })
      await endUnfinished(userId)
      const { count } = await deleteSessions({ userId }, String(opts.actorId))

      await credentialChanged('totp.reset', userId, {
        model: 'Credential', recordId: String(cred.id),
        actorId: String(opts.actorId), actorType: 'user',
        meta: { subjectId: String(userId), sessionsRevoked: count },
      })
      return { sessionsRevoked: count }
    },

    async totpStatus(userId: string): Promise<{ enabled: boolean; recoveryCodesRemaining: number }> {
      const cred = await liveTotp(userId)
      return {
        enabled: Boolean(cred),
        // Asked only when it is on: the rows are deleted with the factor, so the
        // count would be 0 either way and a screen cannot tell *off* from
        // *out of codes* from one number.
        recoveryCodesRemaining: cred ? Number(await countRecoveryCodes(userId)) : 0,
      }
    },

    /**
     * Does this code verify for this user, right now.
     *
     * Does NOT advance `totpLastStep`, where `completeLogin` does. Consuming the
     * step here would refuse a person who signs in and immediately opens their
     * settings, using the code still on their screen — and the exposure it would
     * buy is a replay by somebody who already holds the session, which is not
     * the attack the column is there for.
     */
    async verifyTotp(userId: string, code: string): Promise<boolean> {
      const cred = await liveTotp(userId)
      if (!cred) return false
      return verifyTotpCode(cred.value, code, sys.$now(), totpDrift) !== null
    },

    // ── OAuth: which providers is this app configured for? ───────────────
    //
    // A sign-in screen has to render one button per provider, and until this
    // existed the only way to know was to hardcode the same list the API was
    // configured with — in a second codebase, with nothing to fail when the two
    // disagreed. A provider that is dropped from the server leaves a button
    // that redirects into `oauth_error=unavailable`; one that is added appears
    // nowhere.
    //
    // NOT secret: these names are on the sign-in page of every site that has
    // one, and the screen that needs them has no session by definition.

    oauthProviderNames(purpose: OAuthPurpose = 'signIn'): string[] {
      return Object.keys(oauthProviders).filter(name => (oauthProviders[name].purpose ?? 'signIn') === purpose)
    },

    // ── OAuth: start a flow ──────────────────────────────────────────────
    //
    // Writes the flow down and answers where to send the browser. The state is
    // returned so the caller can put it in a cookie as well: a flow record found
    // by the state value ALONE is login CSRF — an attacker starts a flow, keeps
    // their own code and state, and hands the callback URL to somebody else, who
    // is then signed in as the attacker in their own browser. RFC 9700 requires
    // the token be bound to the user agent, and a cookie is that binding. PKCE
    // does not cover it: the verifier is ours rather than the browser's.

    async oauthBegin(
      providerName: string,
      args: {
        redirectUri: string
        returnTo?:   string | null
        extra?:      Record<string, string>
        link?:       string | null
        grant?:      OAuthGrantTarget | null
        initiator?:  string | null
      },
    ): Promise<{ authorizeUrl: string; state: string; expiresAt: string }> {
      const provider = oauthProviders[providerName]
      if (!provider) throw new OAuthError(`Unknown OAuth provider '${providerName}'`)

      // A grant provider started without a target is the public begin route
      // turning it into a sign-in; a sign-in provider started with one would
      // land tokens nothing declared a place for.
      const isGrant = provider.purpose === 'grant'
      const grant   = args.grant ?? null
      if (isGrant !== Boolean(grant)) {
        throw new OAuthError(isGrant
          ? `OAuth provider '${providerName}' connects an account and needs a grant target`
          : `OAuth provider '${providerName}' signs in and takes no grant target`)
      }
      if (grant && (typeof grant.model !== 'string' || !grant.model || typeof grant.id !== 'string' || !grant.id)) {
        throw new OAuthError('A grant target is { model, id }, both strings')
      }
      if (grant && args.link) throw new OAuthError('A grant flow answers no oauthLink invitation')

      // Looked up and NOT spent: a mail scanner prefetching the link lands
      // here, and all it may do is reach the provider's sign-in page.
      if (args.link) {
        const pending = await sys.verification.findFirst({
          where: { purpose: 'oauthLink', value: args.link },
        })
        if (!pending || pending.provider !== providerName) {
          throw new InvalidTokenError('Invalid or expired link token')
        }
      }

      // Checked HERE rather than at the callback, so what gets written down is
      // already known good and the way back has nothing left to decide. A
      // rejected value is dropped rather than refused: the person asked to sign
      // in, and where they land afterwards is not worth failing that over.
      const returnTo = isAllowedReturnTo(args.returnTo, oauthReturnToAllow)
        ? args.returnTo!
        : null

      const { authorizeUrl, state, verifier } = beginFlow(provider, args.redirectUri, args.extra)
      const until = expiresAt(oauthFlowTtl, sys.$now())

      await sys.oauthFlow.create({
        data: {
          state,
          provider:  providerName,
          verifier,
          returnTo,
          invitation: args.link ?? null,
          grant:      grant ? { model: grant.model, id: grant.id } : null,
          initiator:  grant ? (args.initiator ?? null) : null,
          expiresAt: until,
        }
      })

      return { authorizeUrl, state, expiresAt: until }
    },

    // ── OAuth: come back from one ────────────────────────────────────────
    //
    // Ends at an IDENTITY and deliberately not at a session. Who that identity
    // IS — link, create, or refuse and ask for proof — is a separate decision
    // with its own rules, and it is the one the published CVEs are about.

    async oauthCallback(
      providerName: string,
      args: { code: string; state: string; cookieState: string | null; redirectUri: string },
    ): Promise<{
      identity:  OAuthIdentity | null
      tokens:    TokenSet
      returnTo:  string | null
      link:      string | null
      grant:     OAuthGrantTarget | null
      initiator: string | null
    }> {
      const provider = oauthProviders[providerName]
      if (!provider) throw new OAuthError(`Unknown OAuth provider '${providerName}'`)

      // FIRST, before any database read. A caller who cannot present the cookie
      // never started this flow, and there is nothing to look up on their behalf
      // — doing the lookup anyway would make the row's existence probeable.
      if (!stateMatches(args.cookieState, args.state)) {
        await audit('oauth.refused', { model: 'OauthFlow', recordId: null, meta: { provider: providerName, reason: 'state-mismatch' } })
        throw new OAuthError('OAuth state did not match')
      }

      const flow = await sys.oauthFlow.findFirst({ where: { state: args.state } })
      if (!flow) {
        await audit('oauth.refused', { model: 'OauthFlow', recordId: null, meta: { provider: providerName, reason: 'no-flow' } })
        throw new OAuthError('OAuth flow has expired or was already used')
      }

      // Claimed before the exchange, so a replay finds nothing. A network
      // failure at the token endpoint therefore costs the person a restart —
      // which is the right side of that trade: the alternative leaves a live
      // flow row behind every failure, and a code is single-use at the provider
      // anyway, so the retry it buys would fail too.
      const { count } = await sys.oauthFlow.deleteMany({ where: { id: flow.id } })
      if (count === 0) {
        await audit('oauth.refused', { model: 'OauthFlow', recordId: flow.id, meta: { provider: providerName, reason: 'no-flow' } })
        throw new OAuthError('OAuth flow has expired or was already used')
      }

      // A flow started for one provider must not be finished with another's
      // code — the state matched and the cookie matched, and the only thing
      // left saying which provider this is, is the URL the browser came back on.
      if (flow.provider !== providerName) {
        await audit('oauth.refused', { model: 'OauthFlow', recordId: flow.id, meta: { provider: providerName, reason: 'provider-mismatch' } })
        throw new OAuthError('OAuth state did not match')
      }

      const tokens   = await exchangeCode(provider, {
        code:        args.code,
        verifier:    flow.verifier,
        redirectUri: args.redirectUri,
      })
      // A sign-in provider cannot be defined without a userinfoUrl, so a null
      // here is a grant provider whose API answers no identity (FJS-4554).
      const identity = provider.userinfoUrl ? await fetchIdentity(provider, tokens) : null

      return {
        identity,
        tokens,
        returnTo:  flow.returnTo ?? null,
        link:      flow.invitation ?? null,
        grant:     (flow.grant as OAuthGrantTarget | null) ?? null,
        initiator: flow.initiator ?? null,
      }
    },

    // ── OAuth: land a grant ──────────────────────────────────────────────
    //
    // Where a sign-in flow goes to `oauthResolve`, a grant flow ends here: no
    // Credential and no session. The app's `onGrant` writes the tokens to its
    // own row, where that model's gate and `@secret` already are.

    async oauthGrant(providerName: string, event: Omit<OAuthGrantEvent, 'provider'>): Promise<void> {
      const provider = oauthProviders[providerName]
      if (!provider || provider.purpose !== 'grant' || !provider.onGrant) {
        throw new OAuthError(`OAuth provider '${providerName}' is not a grant provider`)
      }
      await provider.onGrant({ provider: providerName, ...event })
      await audit('oauth.granted', {
        model:    event.grant.model,
        recordId: event.grant.id,
        meta:     { provider: providerName, initiator: event.initiator },
      })
    },

    // ── OAuth: who is this identity? ─────────────────────────────────────
    //
    // The security core, and the part every published CVE in this area is
    // about. Four branches, and the order is the argument:
    //
    //   1. We have seen this provider account before  → it is them.
    //   2. No address                                 → nothing to match on.
    //   3. Nobody holds the address                   → create.
    //   4. Somebody holds it                          → THREE conditions.
    //
    // Branch 4 is the one that gets written wrong. `CVE-2026-53516` (Better
    // Auth) and `CVE-2026-35511` (Authorizer) are both the same omission: the
    // gate reads the PROVIDER's `isEmailVerified` and never the local row's. The
    // attack is pre-registration — somebody signs up with the victim's address
    // and a password they control, the row is written unverified, the victim
    // later signs in with Google, and the two are fused with the attacker's
    // password still on the account.
    //
    // No token is stored. This is sign-in; holding a third-party access token
    // that nothing refreshes pays the whole security cost of keeping one and
    // buys a capability that expires within the hour.

    async oauthResolve(providerName: string, identity: OAuthIdentity, from?: SignInOrigin): Promise<OAuthResolution> {
      const provider = oauthProviders[providerName]
      if (!provider) throw new OAuthError(`Unknown OAuth provider '${providerName}'`)
      if (provider.purpose === 'grant') throw new OAuthError(`OAuth provider '${providerName}' connects an account and signs nobody in`)

      const type = `oauth:${providerName}`

      // ── 1. Seen before ────────────────────────────────────────────────
      //
      // Keyed on (provider, subject) and never on the address. An address is
      // mutable at the provider and, on some of them, unverified by design —
      // which is the whole of nOAuth.
      const seen = async (): Promise<OAuthResolution | null> => {
        const cred = await sys.credential.findFirst({ where: { type, value: identity.providerId } })
        if (!cred) return null
        const known = await sys[person].findUnique({ where: { id: cred.userId } })
        // The person was removed through the model delete, which leaves this row.
        if (!known) {
          await sys.credential.deleteMany({ where: { id: cred.id } })
          return null
        }
        await audit('oauth.signin', {
          model: personModel, recordId: known.id, actorId: known.id,
          meta:  { provider: providerName },
        })
        return oauthFirstFactor(known, { provider: providerName }, from)
      }
      const before = await seen()
      if (before) return before

      // The read above and the write in branch 3 or 4 are separate awaits, so a
      // second callback for the same subject can land between them. The schema
      // refuses the loser's write (Credential's partial unique, or User.email
      // in branch 3); a loser that finds the winner's row signs in as branch 1
      // would have, and any other conflict is not this race.
      const lostRace = async (err: unknown): Promise<OAuthResolution> => {
        if ((err as any)?.name === 'UniqueConflictError') {
          const won = await seen()
          if (won) return won
        }
        throw err
      }

      // ── 2. No address ─────────────────────────────────────────────────
      //
      // Nothing to match on and nothing to create with — `User.email` is
      // required and unique. GitHub reaches here whenever the account's primary
      // address is unverified, which is a real and ordinary case.
      if (!identity.email) {
        throw new OAuthError(`'${providerName}' returned no verified email address for this account`)
      }

      // `@lower` is a transform applied on WRITE, so the stored value is
      // lowercase and a where-clause carrying the provider's casing matches
      // nothing — which would read as *nobody holds this address* and create a
      // second account for a person who already has one.
      const email    = identity.email.toLowerCase()
      const existing = await sys[person].findFirst({ where: { email } })
      const proven   = provider.trustEmail && identity.isEmailVerified

      // The one answer to an address nobody proved, whether or not a row
      // holds it: mail the address, and act on the click once the provider
      // returns the same subject (`confirmOAuthLink`, FJS-D611/FJS-D612).
      const invite = async (): Promise<OAuthResolution> => {
        // One pending invitation per address: a fresh attempt replaces the last
        // rather than leaving a drawer of live tokens behind it.
        await sys.verification.deleteMany({ where: { purpose: 'oauthLink', identifier: email }, ...PURGE })

        const token = generateToken()
        await sys.verification.create({
          data: {
            purpose:    'oauthLink',
            identifier: email,
            value:      token,
            provider:   providerName,
            subject:    identity.providerId,
            expiresAt:  expiresAt(oauthLinkTtl, sys.$now()),
          }
        })

        // Still in memory — after this it is @guarded and nothing reads it back.
        // An Observer: a failed send is logged and never changes the answer.
        try {
          await onOAuthLinkRequested?.({ email, token, provider: providerName })
        } catch (err) {
          console.warn('[auth] onOAuthLinkRequested failed:', (err as Error)?.message)
        }

        return { outcome: 'proof-required', email }
      }

      // ── 3. Nobody holds it → create, if the address is proven ─────────
      //
      // A row made on an unproven claim squats the address: its holder then
      // gets 409 on register and the FJS-D265 refusal on reset, and a verify
      // mail turns the squat into a verified account under their name.
      if (!existing) {
        if (!proven) return invite()

        let made: any
        try {
          made = await registerUser(async tx => {
            const row = await tx[person].create({
              data: { email, name: identity.name ?? null, isEmailVerified: true },
            })
            await tx.credential.create({ data: { userId: row.id, type, value: identity.providerId } })
            return row
          })
        } catch (err) {
          return lostRace(err)
        }
        await audit('oauth.registered', {
          model: personModel, recordId: made.id, actorId: made.id,
          meta:  { provider: providerName, isEmailVerified: true },
        })
        return oauthFirstFactor(made, { provider: providerName }, from)
      }

      // ── 4. Somebody holds it → three conditions ───────────────────────
      //
      // `existing.isEmailVerified` is the third, and it is the one the CVEs miss.
      // An account that never proved it owns the address is not evidence of
      // anything, so there is nothing here to attach an identity to.
      const linkable =
        provider.trustEmail &&           // this issuer's claim means something
        identity.isEmailVerified &&        // and it made one
        existing.isEmailVerified === true  // and WE already established the same

      if (!linkable) {
        await audit('oauth.link.refused', {
          model: personModel, recordId: existing.id, actorId: existing.id,
          meta: {
            provider:         providerName,
            trustedProvider:  provider.trustEmail,
            providerVerified: identity.isEmailVerified,
            accountVerified:  existing.isEmailVerified === true,
          },
        })
        return invite()
      }

      await refuseUnlessPerson(existing, { provider: providerName })
      try {
        await sys.credential.create({ data: { userId: existing.id, type, value: identity.providerId, isLinked: true } })
      } catch (err) {
        return lostRace(err)
      }
      await credentialChanged('oauth.linked', existing.id, {
        model: personModel, recordId: existing.id, actorId: existing.id,
        meta:  { provider: providerName },
      })
      return oauthFirstFactor(existing, { provider: providerName }, from)
    },

    // ── OAuth: prove the address AND the identity, then attach ───────────
    //
    // The way out of `proof-required`. The token went to the address, so
    // presenting it proves control of the mailbox. It does not prove the
    // presenter holds the identity waiting on the invitation: branch 4 mints
    // one for whoever arrives with an address, so the waiting subject may be an
    // attacker's, and a token-only confirm attached it on the holder's click or
    // a mail scanner's prefetch. So it is reached only from the callback of a
    // flow the mailed link started, and attaches only when the provider
    // returned the subject the invitation stored (FJS-D611).
    //
    // What it does beyond attaching is the other half of the CVE fix. The
    // account being claimed was NEVER VERIFIED, which means nothing already on
    // it was ever shown to belong to whoever owns the address: not the
    // password, and not an identity from some other issuer nobody vouched for.
    // Attaching to it while leaving those in place would hand the person an
    // account somebody else can still open. So every credential that predates
    // the proof is evicted, and every session with it.
    //
    // The cost is real and is the right side of the trade: somebody who made
    // their OWN unverified account and then linked loses their own password
    // too, because an unverified row cannot tell the two apart. They keep the
    // provider as their way in, and no way to a password: a reset refuses an
    // account holding an OAuth credential (FJS-D265).

    async confirmOAuthLink(
      token: string,
      providerName: string,
      identity: OAuthIdentity,
      from?: SignInOrigin,
    ): Promise<LoginResult> {
      const pending = await sys.verification.findFirst({
        where: {
          purpose: 'oauthLink',
          value:   token,
        }
      })
      if (!pending) throw new InvalidTokenError('Invalid or expired link token')

      // Single use, claimed before anything it authorizes — a mismatch spends
      // it too, since the next attempt mints a fresh one.
      const { count } = await sys.verification.deleteMany({ where: { id: pending.id } })
      if (count === 0) throw new InvalidTokenError('Invalid or expired link token')

      if (pending.provider !== providerName || pending.subject !== identity?.providerId) {
        await audit('oauth.link.refused', {
          model: personModel, recordId: null,
          meta:  { provider: providerName, reason: 'subject-mismatch', email: pending.identifier },
        })
        throw new OAuthError('The identity returned is not the one this link was sent for')
      }

      const user = await sys[person].findFirst({ where: { email: pending.identifier } })

      // The subject may have signed in on its own since the invitation was
      // sent. Attaching it again would put one (provider, subject) on two
      // accounts, and branch 1 would answer whichever row it reached first.
      const type  = `oauth:${pending.provider}`
      const taken = await sys.credential.findFirst({ where: { type, value: pending.subject } })
      if (taken && taken.userId !== user?.id) {
        await audit('oauth.link.refused', {
          model: personModel, recordId: user ? user.id : null, actorId: user?.id,
          meta:  { provider: providerName, reason: 'subject-taken' },
        })
        throw new OAuthError('That identity is already connected to another account')
      }

      // The mailbox never secured an account its provider made (FJS-987).
      if (user?.isEmailVerified === true && !taken && await providerOnly(user.id)) {
        await audit('oauth.link.refused', {
          model: personModel, recordId: user.id, actorId: user.id,
          meta:  { provider: providerName, reason: 'provider-only' },
        })
        throw new OAuthError('Sign in with the provider already connected to this account')
      }

      // Branch 3 on an unproven address: the account is made here, now that the
      // mailbox and the identity have both answered.
      if (!user) {
        const made = await registerUser(async tx => {
          const row = await tx[person].create({
            data: { email: pending.identifier, name: identity.name ?? null, isEmailVerified: true },
          })
          await tx.credential.create({ data: { userId: row.id, type: `oauth:${pending.provider}`, value: pending.subject } })
          return row
        })
        await audit('oauth.registered', {
          model: personModel, recordId: made.id, actorId: made.id,
          meta:  { provider: pending.provider, isEmailVerified: true, viaProof: true },
        })
        return firstFactorProven(made, { provider: pending.provider }, 'session', from)
      }

      // Before the eviction: a bot or a peer holds API keys only (FJS-D1198).
      await refuseUnlessPerson(user, { provider: pending.provider })

      const wasUnverified = user.isEmailVerified !== true

      if (wasUnverified) {
        await evictUnproven(String(user.id))
      }

      // Already on this account and not evicted above: nothing to attach.
      if (!taken || wasUnverified) {
        await sys.credential.create({ data: { userId: user.id, type, value: pending.subject, isLinked: true } })
      }

      // The proof IS the verification — this is exactly what the address was
      // asked to demonstrate, and leaving the row unverified would send the
      // next identity round the same loop.
      const verified = await sys[person].update({
        where: { id: user.id },
        data:  { isEmailVerified: true },
      })

      await credentialChanged('oauth.linked', user.id, {
        model: personModel, recordId: user.id, actorId: user.id,
        meta:  { provider: pending.provider, viaProof: true, evictedPriorCredentials: wasUnverified },
      })

      return firstFactorProven(verified, { provider: pending.provider }, 'session', from)
    },

    // ── OAuth: what is attached to this account ──────────────────────────

    async listConnections(userId: string): Promise<Array<{ id: string; provider: string; createdAt: string }>> {
      const rows = await sys.credential.findMany({ where: { userId } })
      return rows
        .filter((c: any) => String(c.type).startsWith('oauth:'))
        .map((c: any) => ({
          id:        String(c.id),
          provider:  String(c.type).slice('oauth:'.length),
          createdAt: c.createdAt,
          // Never `value`. It is the provider's subject for this person — not a
          // secret, but an identifier at a third party that nothing on a
          // settings screen needs and every log it lands in keeps.
        }))
    },

    // ── OAuth: detach one ────────────────────────────────────────────────
    //
    // Refuses to remove the last way in. Not politeness — there is no way back
    // from it: `confirmPasswordReset` refuses an account whose way in is an
    // OAuth credential, so an account holding one cannot gain a password by
    // asking for a reset. Unlinking to zero is a permanent lockout that looks
    // like a button.
    //
    // Which is why the refusal below names ONE remedy and not two. This guard
    // fires only when the single remaining way in is the OAuth credential being
    // removed — so the account has no password by construction, and telling
    // somebody to add one was advice that could not be taken (FJS-987).

    async removeConnection(userId: string, credentialId: string): Promise<{ id: string }> {
      // One transaction, so a second removal counts what the first one left.
      const row = await sys.$transaction(async (tx: any) => {
      const all = await tx.credential.findMany({ where: { userId } })
      const row = all.find((c: any) => String(c.id) === String(credentialId))

      // Scoped by construction: the row had to be among the caller's own, so a
      // credential id belonging to somebody else is NOT FOUND rather than
      // forbidden — the two answers differ, and the second one confirms it
      // exists.
      if (!row || !String(row.type).startsWith('oauth:')) {
        throw new NotFoundError('No such connection')
      }

      // Everything that can open this account, this one included. An API key is
      // not in the count: it authenticates a machine holding a secret this
      // person may not have, and it cannot be used to sign in and re-link.
      const waysIn = all.filter((c: any) =>
        c.type === 'password' || String(c.type).startsWith('oauth:'))

      if (waysIn.length <= 1) {
        throw new LastCredentialError(
          'This is the only way you can sign in. Connect another provider first.'
        )
      }

      // The origin is a fact about the account: a provider still secures it once
      // the row that recorded so is gone (FJS-D1011). Before the delete, so a
      // failure between the two leaves the account refused.
      if (securedByProvider(all)) {
        await sys.credential.updateMany({
          where: { userId, id: { in: waysIn.filter((c: any) => c.id !== row.id).map((c: any) => c.id) } },
          data:  { isLinked: false },
        })
      }

      await tx.credential.delete({ where: { id: row.id } })
      return row
      })
      await credentialChanged('oauth.unlinked', userId, {
        model: personModel, recordId: userId, actorId: userId,
        meta:  { provider: String(row.type).slice('oauth:'.length) },
      })
      return { id: String(credentialId) }
    },

    // ── logout ───────────────────────────────────────────────────────────

    async logout(token: string): Promise<void> {
      // Read before the delete — afterwards there is nothing left to name, and a
      // logout that says which session ended is the half that makes a trail
      // followable. An unknown token is still recorded: it is what a replayed or
      // already-expired token looks like.
      const session = await sessionByToken(token)

      // Before the delete, per the ordering rule — a refusal that has already
      // destroyed the session it refused to destroy is not a refusal.
      if (onLogout) await onLogout({ userId: session?.userId ?? null, sessionId: session?.id ?? null })

      if (session) await sys.session.deleteMany({ where: { id: session.id }, ...PURGE })

      await audit('logout', {
        model:   'Session',
        recordId: session ? session.id : null,
        actorId: session?.userId ?? null,
        meta:    session ? undefined : { reason: 'unknown-session' },
      })
    },

    // ── createUser ───────────────────────────────────────────────────────
    // Admin operation — creates user + password credential.
    // No session is issued here — call login() after to get one.
    // authMethod is 'created' to reflect that: a user record was created,
    // not that a session exists.

    async createUser(data: CreateUserInput): Promise<SessionContext> {
      if (data.password != null) requireStrongPassword(data.password)
      const placed = tenantColumnFor(data.tenant)

      const existing = await sys[person].findFirst({ where: { email: data.email } })
      if (existing) throw new EmailTakenError()

      const hashed = data.password ? await hashPassword(data.password) : null

      const user = await registerUser(async tx => {
        const row = await tx[person].create({
          data: {
            email: data.email,
            name:  data.name  ?? null,
            // An app's User may drop `role`; the column's default stands in.
            ...(data.role != null && { role: data.role }),
            ...placed,
          }
        })
        if (hashed) await tx.credential.create({ data: { userId: row.id, type: 'password', value: hashed } })
        return row
      })

      return toContext(user, 'created')
    },

    // ── createInvitation ─────────────────────────────────────────────────
    // An operator's invitation: the account `createUser` makes with no password,
    // and the token `confirmPasswordReset` turns into its first one (FJS-D265).
    // Returned rather than handed to `onPasswordResetRequested`: an operator
    // asked for it, so there is no enumeration to hide, and an app with no
    // mailer is the case this is for. The role is always the default — standing
    // is the User row's to change afterwards, by someone allowed to.

    async createInvitation(
      email: string, opts: { name?: string, tenant?: string, actorId: string },
    ): Promise<{ userId: string, token: string, expiresAt: string }> {
      const placed = tenantColumnFor(opts.tenant)
      const existing = await sys[person].findFirst({ where: { email } })
      if (existing) throw new EmailTakenError()

      // An invitation is into the tenant of whoever sent it (`FJS-2643`).
      const user = await registerUser(tx => tx[person].create({
        data: { email, name: opts.name ?? null, ...placed },
      }))

      const token = generateToken()
      const until = expiresAt(invitationTtl, sys.$now())
      await sys.verification.create({
        data: { purpose: 'invitation', identifier: user.email, value: token, expiresAt: until },
      })

      await audit('invitation.created', {
        model: personModel, recordId: String(user.id), actorId: opts.actorId, actorType: 'user',
      })
      return { userId: String(user.id), token, expiresAt: new Date(until).toISOString() }
    },

    // ── deleteUser ───────────────────────────────────────────────────────

    async deleteUser(userId: string, opts?: { actorId?: string }): Promise<void> {
      // Fetch the user first so we can clean up email-scoped verification tokens
      const user = await sys[person].findUnique({ where: { id: userId } })

      // One transaction, so a refused delete of the row (something still refers
      // to it) leaves every way in as it was.
      const apps = await sys.$transaction(async () => {
        await sys.credential.deleteMany({ where: { userId } })
        await endUnfinished(userId)
        await endEmailChange(userId)
        const ended = await deleteSessionRows({ userId })

        // Every pending mailed token for this address.
        if (user?.email) await sys.verification.deleteMany({ where: { identifier: user.email }, ...PURGE })

        await sys[person].delete({ where: { id: userId } })
        return ended.apps
      })
      await auditRevokedApps(apps, opts?.actorId ?? userId)

      // Only when somebody else did it: the model's own log files a delete as
      // the system's, which says nothing about who asked.
      if (opts?.actorId) await audit('user.removed', {
        model: personModel, recordId: String(userId), actorId: opts.actorId, actorType: 'user',
      })
    },

    // ── requestPasswordReset ─────────────────────────────────────────────
    // Always resolves — never reveals whether the email is registered, and
    // that includes the clock. Nothing that tells the two apart runs before it
    // answers: the lookup, the writes and the app's mail send all run on a
    // later task, because awaiting them made a known address 20ms slower than
    // an unknown one and the form an enumeration oracle (FJS-1832) — the hole
    // `login()` pays a bcrypt to close. The lookup goes too: a found row costs
    // tens of microseconds a miss does not. A microtask would not do, since it
    // drains before the caller resumes. A failure is logged and never thrown,
    // because a throw only a known address can produce is the same oracle.

    async requestPasswordReset(email: string): Promise<void> {
      setTimeout(async () => {
        try {
          const user = await sys[person].findFirst({ where: { email } })
          if (!user) return

          // `user.email` from here on, never what was typed: every cleanup
          // matches the stored spelling, and a look-alike character that folds
          // to it would send the link to somebody else's mailbox.

          await sys.verification.deleteMany({
            where: { purpose: 'passwordReset', identifier: user.email }, ...PURGE,
          })

          const token = generateToken()

          await sys.verification.create({
            data: {
              purpose:    'passwordReset',
              identifier: user.email,
              value:      token,
              expiresAt:  expiresAt(passwordResetTtl, sys.$now()),
            }
          })

          // Token is still in memory — pass to callback before it becomes @guarded
          await onPasswordResetRequested?.({ email: user.email, token })
        } catch (err) {
          console.warn('[auth] password reset request failed after answering:', (err as Error)?.message)
        }
      }, 0)
    },

    // ── confirmPasswordReset ─────────────────────────────────────────────

    async confirmPasswordReset(token: string, newPassword: string): Promise<void> {
      requireStrongPassword(newPassword)

      // `purpose` is not decoration: without it this matched an EMAIL-VERIFY
      // token too, and what refused it was two steps downstream and accidental
      // (FJS-476). An invitation is the one other purpose spent here: it sets
      // an account's first password, and a reset request leaves it alone.
      const verification = await sys.verification.findFirst({
        where: {
          purpose: { in: ['passwordReset', 'invitation'] },
          value:   token,
        }
      })
      if (!verification) throw new InvalidTokenError('Invalid or expired reset token')

      const email = verification.identifier
      const user  = await sys[person].findFirst({ where: { email } })
      if (!user) throw new UserNotFoundError()

      // BEFORE the hash and before anything destructive, so a refusal burns no
      // token and revokes no session.
      //
      // Three accounts reach here and they are answered differently:
      //   · a password to replace — the ordinary reset.
      //   · NO way in at all — an account an operator made, whose invitation IS
      //     this link. The mailbox is the only thing that has ever vouched for
      //     it, so proving the mailbox is what sets the first password
      //     (`FJS-1099`, `FJS-D265`). Refusing left every invited person
      //     locked out of an account that answered 201.
      //   · an OAuth credential and no password — REFUSED. That account was
      //     secured by its provider and never by its mailbox, and a password
      //     minted from an emailed token would make mailbox access enough to
      //     take it over (`FJS-987`).
      const creds    = await sys.credential.findMany({ where: { userId: user.id } })
      const existing = creds.find((c: any) => c.type === 'password')

      if (securedByProvider(creds)) {
        await audit('password.reset.refused', {
          model: personModel, recordId: user.id, actorId: user.id,
          meta:  { reason: 'no-password-credential' },
        })
        throw new NoPasswordCredentialError(
          'This account has no password. Sign in with a connected provider instead.'
        )
      }

      const hash = await hashPassword(newPassword)

      // Two requests holding one token both pass the read above, so the delete's
      // count decides, before the password is written.
      const { count: spent } = await sys.verification.deleteMany({ where: { id: verification.id } })
      if (!spent) throw new InvalidTokenError('Invalid or expired reset token')

      // A mailed reset can be the first proof of the address. An invitation's
      // token went to an operator and proves no mailbox.
      const firstProof = verification.purpose === 'passwordReset' && user.isEmailVerified !== true
      const evicted    = firstProof ? await evictUnproven(String(user.id)) : 0
      if (firstProof) await sys[person].update({ where: { id: user.id }, data: { isEmailVerified: true } })

      const written = existing && !firstProof
        ? await sys.credential.update({ where: { id: existing.id }, data: { value: hash } })
        : await sys.credential.create({ data: { userId: user.id, type: 'password', value: hash } })

      // Everything somebody holding the old password could still finish.
      await endPasswordLinks(email)
      await endEmailChange(user.id)
      await endUnfinished(user.id)
      const count = evicted + (await deleteSessions({ userId: user.id }, String(user.id))).count

      // The change a person most needs to hear about and the one that recorded
      // nothing: whoever holds the inbox holds the account, and a reset nobody
      // asked for is how they find out.
      await credentialChanged('password.reset', user.id, {
        model: 'Credential', recordId: String(written.id), actorId: user.id, actorType: 'user',
        meta:  { sessionsRevoked: count, firstPassword: !existing },
      })
    },

    // ── requestEmailVerification ─────────────────────────────────────────

    async requestEmailVerification(userId: string): Promise<void> {
      const user = await sys[person].findUnique({ where: { id: userId } })
      if (!user) throw new UserNotFoundError()
      if (user.isEmailVerified) return   // already verified — no-op

      await sys.verification.deleteMany({
        where: { purpose: 'emailVerify', identifier: user.email }, ...PURGE,
      })

      const token = generateToken()

      await sys.verification.create({
        data: {
          purpose:    'emailVerify',
          identifier: user.email,
          value:      token,
          expiresAt:  expiresAt(emailVerificationTtl, sys.$now()),
        }
      })

      // Token is still in memory — pass to callback before it becomes @guarded
      await onEmailVerificationRequested?.({ email: user.email, token })
    },

    // ── requestEmailChange ───────────────────────────────────────────────
    // Two proofs before the address moves: a fresh session, which the service
    // asks before this, and the mailbox, because the address is where a reset
    // goes and one nobody proved hands the account to whoever typed it. The
    // second is the link `verifyEmail` spends; until then the row is untouched
    // and the account still answers to the old address.

    async requestEmailChange(userId: string, newEmail: string): Promise<void> {
      if (!onEmailVerificationRequested) {
        throw new AuthConfigError('requestEmailChange needs onEmailVerificationRequested — the link it mails is the proof')
      }

      const address = newEmail.trim().toLowerCase()
      // Answered now rather than at the click, by the same 409 registering
      // with the address answers anyone, so it discloses nothing new.
      if (await sys[person].findFirst({ where: { email: address } })) throw new EmailTakenError()

      // One change in flight per account: an earlier link naming a different
      // address must not land after the person has moved on from it.
      await sys.verification.deleteMany({ where: { purpose: 'emailChange', userId }, ...PURGE })

      const token = generateToken()
      await sys.verification.create({
        data: {
          purpose:    'emailChange',
          identifier: address,
          userId,
          value:      token,
          expiresAt:  expiresAt(emailVerificationTtl, sys.$now()),
        }
      })

      await onEmailVerificationRequested({ email: address, token })
    },

    // ── verifyEmail ──────────────────────────────────────────────────────
    // The one spender of a mailed address link. A registration's click is the
    // account's first proof of its mailbox, so it signs in (`FJS-D1310`), and
    // through `firstFactorProven` like every first factor (`FJS-D888`): a
    // person who registered and was answered 202 otherwise lands on a sign-in
    // form asking for the password they typed a minute ago.

    async verifyEmail(token: string, opts?: { keepSessionId?: string; from?: SignInOrigin }): Promise<EmailVerificationResult> {
      const spent = await spendVerification(token, opts?.keepSessionId)
      if ('registered' in spent) return { signedIn: await firstFactorProven(spent.registered, { via: 'registration' }, 'session', opts?.from) }
      return spent
    },

    // ── createApiKey ─────────────────────────────────────────────────────
    // Raw key returned once — never stored.
    // HMAC of the raw key (keyed on encryptionKey) stored in credentials.value.

    async createApiKey(userId: string, opts?: ApiKeyOptions): Promise<{ key: string; id: string }> {
      const secret = requireEncryptionKey('createApiKey')
      // Absent means the key never expires. Stated, it is graded against the
      // clock the verifier reads: an Invalid Date is a 500 at the insert, and a
      // past one mints a key `verifyApiKey` refuses from its first use.
      if (opts?.expiresAt != null) {
        const at = opts.expiresAt instanceof Date ? opts.expiresAt : new Date(opts.expiresAt as any)
        if (Number.isNaN(at.getTime())) throw new InvalidExpiryError('expiresAt is not a date')
        if (at <= sys.$now())           throw new InvalidExpiryError('expiresAt is already in the past')
      }
      const rawKey = generateApiKey()
      const hash   = hashApiKey(rawKey, secret)

      const cred = await sys.credential.create({
        data: {
          userId,
          type:           'apiKey',
          value:          hash,
          label:          opts?.name      ?? null,
          tokenExpiresAt: opts?.expiresAt ?? null,
          scope:          opts?.scopes?.join(' ') ?? null,
        }
      })

      // The sibling of `apikey.revoked`. Minting a credential that
      // authenticates as this person indefinitely is at least as worth
      // recording as ending one browser session (FJS-991). The key material is
      // never in the entry — `recordId` is the credential id, and Invariant 7
      // would redact the column regardless.
      await credentialChanged('apikey.created', userId, {
        model: 'Credential', recordId: String(cred.id),
        actorId: userId, actorType: 'user',
      })

      return { key: rawKey, id: String(cred.id) }
    },

    // ── listApiKeys ──────────────────────────────────────────────────────
    // Never the stored value: it is the HMAC a presented key is matched
    // against, and a list that carried it would be a list of working keys.

    async listApiKeys(userId: string): Promise<ApiKeyInfo[]> {
      const creds = await sys.credential.findMany({
        where:   { userId, type: 'apiKey' },
        orderBy: { createdAt: 'desc' },
      })
      return creds.map((c: any) => ({
        id:        String(c.id),
        name:      c.label ?? null,
        scopes:    c.scope ? String(c.scope).split(/\s+/).filter(Boolean) : [],
        createdAt: c.createdAt ?? null,
        expiresAt: c.tokenExpiresAt ?? null,
      }))
    },

    // ── revokeApiKey ─────────────────────────────────────────────────────

    async revokeApiKey(keyId: string, opts: { userId: string, actorId?: string }): Promise<void> {
      // Not Number(keyId). schema.ts ships `Credential.id Int`, but the
      // fragments are a starting point apps edit, and an app whose ids are
      // uuids got Number(uuid) === NaN — a delete that matches nothing and
      // does not throw. Revoke reported success and the key kept working.
      // Litestone coerces a where-value to the column type either way, so
      // passing it through is correct for both shapes.
      // `type: 'apiKey'` as well as the id: revoke must not be able to delete
      // somebody's password because a caller passed the wrong id.
      //
      // `userId` scopes it to one owner, and the api-keys service always passes
      // it: the caller supplies the id, so a delete matching on the id alone
      // revokes any key in the system whose id you can guess. The refusal is
      // the same "no such key" either way — whose key it is is not the
      // caller's to learn.
      // REQUIRED, not `if (opts?.userId)`. The caller supplies the id, so a
      // delete matching on it alone revokes any key in the system whose id you
      // can guess — the same risk `revokeSession` puts in its signature. It was
      // optional here and three of four call sites omitted it, each safe for a
      // different local reason a fourth caller would have had to rediscover
      // (FJS-990).
      if (!opts?.userId) throw new AuthConfigError('revokeApiKey requires the owner it is scoped to')
      const where: Record<string, unknown> = { id: keyId, type: 'apiKey', userId: opts.userId }
      const { count } = await sys.credential.deleteMany({ where })
      if (!count) throw new InvalidTokenError(`No API key with id ${keyId}`)

      // Every other credential mutation here writes one, and this pair is the
      // one that most needs it: an API key outlives a session, carries its own
      // scopes, and is spent by a machine nobody is watching (FJS-991).
      await credentialChanged('apikey.revoked', opts.userId, {
        model: 'Credential', recordId: String(keyId),
        actorId: opts.actorId ?? opts.userId, actorType: 'user',
      })
    },

    // ── issueHandoff / redeemHandoff ─────────────────────────────────────
    // A signed-in person handed to a page on another origin, where this
    // origin's cookie is third-party (`FJS-D1357`): RFC 9700's code with PKCE.
    // The code crosses a redirect, so it lives a minute, is spent by its one
    // redemption, and is stored as the HMAC of code and challenge together.
    // `audience` is the origin the caller vouched for; redeem answers it so the
    // caller can hold the redeeming request to it. What a redemption grants is
    // the caller's to mint: this proves who, for what, and nothing else.

    async issueHandoff(userId: string, opts: { challenge: string, audience: string, scopes?: string[] }): Promise<{ code: string, expiresAt: string }> {
      const secret = requireEncryptionKey('issueHandoff')
      // S256's output, 43 characters; a plain-method challenge is the verifier
      // itself, and a code issued against one is redeemable by anyone who saw it.
      if (typeof opts?.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(opts.challenge))
        throw new InvalidTokenError('challenge must be an S256 PKCE challenge')
      if (typeof opts.audience !== 'string' || !opts.audience) throw new AuthConfigError('issueHandoff needs the audience the code is for')
      const code  = generateToken()
      const until = expiresAt('1m', sys.$now())
      await sys.credential.create({ data: {
        userId, type: 'handoff', value: hashHandoff(code, opts.challenge, secret),
        label: opts.audience, scope: opts.scopes?.join(' ') ?? null, tokenExpiresAt: until,
      } })
      return { code, expiresAt: until }
    },

    async redeemHandoff(code: string, verifier: string): Promise<{ userId: string, audience: string, scopes: string[] } | null> {
      const secret = requireEncryptionKey('redeemHandoff')
      if (typeof code !== 'string' || typeof verifier !== 'string' || !code || verifier.length < 43) return null
      const value = hashHandoff(code, pkceChallenge(verifier), secret)
      const row   = await sys.credential.findFirst({ where: { type: 'handoff', value } })
      if (!row) return null
      // The delete is the spend, and its count says which of two racing
      // redemptions won.
      const { count } = await sys.credential.deleteMany({ where: { id: row.id, type: 'handoff' } })
      if (!count || !row.tokenExpiresAt || new Date(row.tokenExpiresAt) <= sys.$now()) return null
      return { userId: String(row.userId), audience: String(row.label), scopes: row.scope ? String(row.scope).split(/\s+/).filter(Boolean) : [] }
    },

    // ── issueAuthorizationCode / redeemAuthorizationCode ─────────────────
    // `/authorize`'s code (`FJS-D1949`): a handoff's shape, issued to a
    // client rather than a page, so the row also names the client, the
    // redirect and the resource (`label`), and redeem refuses any of them
    // presented differently. Five minutes, because the person may be on a
    // phone getting back from claude.ai. Every refusal is one `InvalidGrantError`
    // and an `authcode.refused` row whose `reason` says which.

    async issueAuthorizationCode(opts: {
      userId: string, clientId: string, redirectUri: string, resource: string, challenge: string,
    }): Promise<{ code: string, expiresAt: string }> {
      const secret = requireEncryptionKey('issueAuthorizationCode')
      if (typeof opts?.challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(opts.challenge))
        throw new InvalidTokenError('challenge must be an S256 PKCE challenge')
      for (const key of ['userId', 'clientId', 'redirectUri', 'resource'] as const)
        if (typeof opts[key] !== 'string' || !opts[key]) throw new AuthConfigError(`issueAuthorizationCode needs ${key}`)

      const code  = generateToken()
      const until = expiresAt('5m', sys.$now())
      const row   = await sys.credential.create({ data: {
        userId: opts.userId, type: 'authCode', value: hashAuthCode(code, opts.challenge, secret),
        label: opts.resource, clientId: opts.clientId, redirectUri: opts.redirectUri, tokenExpiresAt: until,
      } })
      await audit('authcode.issued', {
        model: 'Credential', recordId: String(row.id), actorId: opts.userId, actorType: 'user',
        meta:  { clientId: opts.clientId, resource: opts.resource },
      })
      return { code, expiresAt: until }
    },

    async redeemAuthorizationCode(opts: {
      code: string, verifier: string, clientId: string, redirectUri: string, resource: string,
    }): Promise<{ userId: string, clientId: string, resource: string }> {
      const secret = requireEncryptionKey('redeemAuthorizationCode')
      const refuse = async (reason: string, rowId?: string) => {
        await audit('authcode.refused', {
          model: 'Credential', recordId: rowId || null,
          meta:  { reason, clientId: opts?.clientId ?? null, resource: opts?.resource ?? null },
        })
        return new InvalidGrantError()
      }
      const { code, verifier } = opts ?? {} as typeof opts
      // A wrong verifier hashes to no row, so it is the same miss as a spent code.
      if (typeof code !== 'string' || typeof verifier !== 'string' || !code || verifier.length < 43)
        throw await refuse('unknown-code')
      const value = hashAuthCode(code, pkceChallenge(verifier), secret)
      const row   = await sys.credential.findFirst({ where: { type: 'authCode', value } })
      if (!row) throw await refuse('unknown-code')

      // Spent before any binding is read: a code presented by the wrong client
      // is gone, so the right one cannot be raced to it afterwards.
      const { count } = await sys.credential.deleteMany({ where: { id: row.id, type: 'authCode' } })
      const id = String(row.id)
      if (!count) throw await refuse('unknown-code', id)
      if (!row.tokenExpiresAt || new Date(row.tokenExpiresAt) <= sys.$now()) throw await refuse('expired', id)
      if (row.clientId    !== opts.clientId)    throw await refuse('client-mismatch', id)
      if (row.redirectUri !== opts.redirectUri) throw await refuse('redirect-mismatch', id)
      if (row.label       !== opts.resource)    throw await refuse('resource-mismatch', id)
      return { userId: String(row.userId), clientId: String(row.clientId), resource: String(row.label) }
    },

    // ── Sudo mode (`FJS-D1209`) ──────────────────────────────────────────
    // A session proves the password once — and the code, where a second factor
    // is live — and the credential changes ride that proof for
    // `reauthenticationWindow`. Sign-in stamps it too, since signing in is the
    // same proof. The session id comes from the context the service was
    // handed, never from a payload, and the user id goes into the WHERE so a
    // session of somebody else's is the same miss as none.

    async reauthenticate(
      userId: string, sessionId: string, proof: { password: string; code?: string },
    ): Promise<{ until: string }> {
      const session = await sys.session.findFirst({ where: { id: sessionId, userId } })
      if (!session) throw new InvalidTokenError('No such session')

      await requireCurrentPassword(userId, proof.password, 'reauthenticate')
      const totp = await liveTotp(userId)
      if (totp && (!proof.code || verifyTotpCode(totp.value, proof.code, sys.$now(), totpDrift) === null)) {
        await reauthenticationFailed(userId, 'reauthenticate', proof.code ? 'wrong-code' : 'no-code')
        throw new ReauthenticationFailedError(proof.code ? 'Invalid code' : 'A code from your authenticator is required')
      }

      const now = sys.$now()
      await sys.session.update({ where: { id: session.id }, data: { reauthenticatedAt: now.toISOString() } })
      await audit('reauthenticated', {
        model: 'Session', recordId: String(session.id), actorId: userId, actorType: 'user',
        ...(totp ? { meta: { factor: 'totp' } } : {}),
      })
      return { until: expiresAt(reauthenticationWindow, now) }
    },

    async requireReauthenticated(userId: string, sessionId: string | undefined): Promise<void> {
      const session = sessionId ? await sys.session.findFirst({ where: { id: sessionId, userId } }) : null
      const at = session?.reauthenticatedAt ? new Date(session.reauthenticatedAt).getTime() : NaN
      if (!(sys.$now().getTime() - at < parseTtl(reauthenticationWindow))) throw new ReauthenticationRequiredError()
    },

    // ── changePassword ───────────────────────────────────────────────────
    // The service asks `requireReauthenticated` before this; the session that
    // reaches here proved the current password inside the window.

    async changePassword(userId: string, newPassword: string, opts?: { exceptSessionId?: string }): Promise<void> {
      requireStrongPassword(newPassword)

      const cred = await sys.credential.findFirst({ where: { userId, type: 'password' } })
      if (!cred) throw new NoPasswordCredentialError('This account has no password to change')

      await sys.credential.update({
        where: { id: cred.id },
        data:  { value: await hashPassword(newPassword) },
      })

      const user = await sys[person].findUnique({ where: { id: userId } })
      if (user) await endPasswordLinks(user.email)
      await endEmailChange(userId)
      const count = await endOtherSessions(userId, opts?.exceptSessionId)

      await credentialChanged('password.changed', userId, {
        model: 'Credential', recordId: String(cred.id), actorId: userId, actorType: 'user',
        meta:  { sessionsRevoked: count },
      })
    },

    // ── listSessions ─────────────────────────────────────────────────────
    // Expired rows are left out rather than shown as expired: the question a
    // caller is asking is "where am I signed in", and cleanup.ts is what
    // eventually removes them.

    async listSessions(userId: string): Promise<AuthSessionInfo[]> {
      const rows = await sys.session.findMany({
        where:   { userId },
        orderBy: { createdAt: 'desc' },
      })
      // `current` is decided by the caller — this layer is not told which token
      // presented. The service fills it in; false here means "not known to be".
      return rows.map((s: any) => ({
        id:        String(s.id),
        createdAt: s.createdAt ?? null,
        expiresAt: s.expiresAt ?? null,
        current:   false,
        client:    s.clientId ? { id: String(s.clientId), host: clientHost(String(s.clientId)) } : null,
        userAgent: s.userAgent ?? null,
      }))
    },

    // ── revokeSession ────────────────────────────────────────────────────

    async revokeSession(userId: string, sessionId: string, opts?: { actorId?: string }): Promise<void> {
      // userId in the where, not checked after the read: a delete keyed on the
      // id alone ends anyone's session whose id is guessable, and the id is
      // what a UI hands back from listSessions.
      const actorId = opts?.actorId ?? userId
      const { count, apps } = await deleteSessions({ id: sessionId, userId }, actorId)
      if (!count) throw new InvalidTokenError(`No session with id ${sessionId}`)

      if (!apps) await audit('session.revoked', {
        model: 'Session', recordId: String(sessionId), actorId, actorType: 'user',
      })
    },

    // ── revokeSessions ───────────────────────────────────────────────────

    async revokeSessions(userId: string, opts?: { exceptSessionId?: string, actorId?: string }): Promise<number> {
      const where: Record<string, unknown> = { userId }
      if (opts?.exceptSessionId) where.id = { not: opts.exceptSessionId }

      await endUnfinished(userId)
      const { count } = await deleteSessions(where, opts?.actorId ?? userId)

      await audit('session.revoked', {
        model: 'Session', recordId: null, actorId: opts?.actorId ?? userId, actorType: 'user',
        meta:  { count, keptCurrent: Boolean(opts?.exceptSessionId) },
      })
      return count
    },

    // ── verifyApiKey ─────────────────────────────────────────────────────

    verifyApiKey: verifyApiKeyImpl,
  }
}

// ─── /authorize's consent verbs ───────────────────────────────────────────────

/** Ten minutes: a person reads the consent step, and may be on a phone. */
const CONSENT_TTL = '10m'

/** What a consent ticket is bound to; a redemption presenting any of it differently is a miss. */
export interface ConsentBinding {
  clientId:    string
  redirectUri: string
  resource:    string
  challenge:   string
}

/** What an access token is minted for; `sessionId` is the authorized app's row, once there is one. */
export interface AccessTokenRequest {
  userId:     string
  clientId:   string
  audience:   string
  sessionId?: string
}

/** Thirty seconds after a rotation the previous refresh token still answers (`FJS-D1931`). */
const REFRESH_REUSE_GRACE_MS = 30_000

/** The credential type a displaced refresh-token hash is kept under. */
const RETIRED_REFRESH = 'retiredRefresh'

const REFRESH_REFUSED = 'The refresh token is invalid or has expired'

/** An authorized app being made: who approved it, which client, and the resource its tokens are for. */
export interface AuthorizedAppRequest {
  userId:     string
  clientId:   string
  audience:   string
  ipAddress?: string
  userAgent?: string
}

export interface AuthorizedAppRefresh {
  refreshToken: string
  clientId:     string
  audience:     string
}

/** What `/token` answers; `refreshToken` is the only copy of it there is. */
export interface AuthorizedAppTokens {
  accessToken:  string
  expiresIn:    number
  refreshToken: string
  sessionId:    string
}

/** `/token`'s two verbs, present only where the auth holds an `encryptionKey`. */
export interface AuthorizedAppVerbs {
  authorizeApp(opts: AuthorizedAppRequest): Promise<AuthorizedAppTokens>
  refreshAuthorizedApp(opts: AuthorizedAppRefresh): Promise<AuthorizedAppTokens>
}

export interface ConsentVerbs {
  issueConsent(opts: ConsentBinding & { userId: string }): Promise<{ ticket: string, expiresAt: string }>
  redeemConsent(opts: ConsentBinding & { ticket: string }): Promise<{ userId: string } | null>
}
