// types.ts
// LitestoneAuthOptions  — passed to createLitestoneAuth(db, opts)
// AuthPluginOptions — passed to auth({ auth, ...opts })

import type { IAuth, SessionContext } from '@frontierjs/junction'
import type { RateLimitHookOptions } from '@frontierjs/junction/hooks'

// ─── A way into an account changed ──────────────────────────────────────────────

/**
 * Every change `onCredentialChanged` is told about — each one an `operation`
 * the audit trail already records under the same name. A value because
 * `test/credential-events.test.ts` reads `auth.ts` for any of these written
 * straight to the trail, which would record the change and tell nobody.
 */
export const CREDENTIAL_EVENTS = [
  'password.changed', 'password.reset', 'email.changed',
  'totp.enabled', 'totp.disabled', 'totp.reset',
  'recoveryCodes.regenerated', 'recovery.used',
  'apikey.created', 'apikey.revoked',
  'oauth.linked', 'oauth.unlinked',
  'support.started', 'registration.attempted',
] as const

export type CredentialEvent = typeof CREDENTIAL_EVENTS[number]

export interface CredentialChange {
  event:   CredentialEvent
  /** Whose account changed. */
  userId:  string
  /**
   * Where to tell them — read from the row when the change happens. For
   * `email.changed` it is the address being REPLACED: that mailbox just lost
   * the account, and the new one is the change itself. Neither address is in
   * `meta`, which the audit trail records and `@personal` keeps addresses out of.
   */
  email:   string
  /** Who made the change: the account itself, or the operator for `totp.reset`, `support.started` and an `apikey.revoked` made through `people`. */
  actorId: string
  at:      string
  meta:    Record<string, unknown>
}

// ─── createLitestoneAuth options ────────────────────────────────────────────────

export interface LitestoneAuthOptions {
  // Required for API key operations — used as the HMAC secret when hashing
  // API keys before storage. Should be the same as your ENCRYPTION_KEY env var.
  // If not provided, createApiKey() and verifyApiKey() will throw at call time.
  encryptionKey?: string

  // How long a session token lives. Default: '30 days'
  sessionTtl?: string

  // The ceiling on a support episode. Default: '30 minutes'.
  //
  // A cap and not a default duration: a caller may ask for less and never for
  // more. The way back is a column rather than a credential, so an operator who
  // walks away mid-episode leaves it open for exactly this long.
  supportTtl?: string

  // How long an authorized app's access token lives. Default: '1 hour'.
  //
  // The token is self-contained, so nothing revokes it before this: removing
  // the authorized app stops its refresh, and the last token runs out here.
  accessTokenTtl?: string

  // How long an authorized app may keep refreshing, from the approval.
  // Default: '30 days'. A refresh does not extend it, as a sign-in's
  // `sessionTtl` is not extended by use; past it the person approves again.
  refreshTokenTtl?: string

  // How long a session's proof of the password stands for the credential
  // changes — the password, the address, the second factor, a connection, a new
  // API key (`FJS-D1209`). Sign-in starts it and `account.reauthenticate`
  // restarts it. Default: '1 hour'.
  reauthenticationWindow?: string

  // What a new password must satisfy, graded at every door that writes one:
  // createUser, confirmPasswordReset and changePassword. `min` is a length in
  // characters. Default: { min: 8 }.
  password?: { min?: number }

  // How long a password reset token lives. Default: '1 hour'
  passwordResetTtl?: string

  // How long an operator's invitation link lives (`createInvitation`). It is a
  // person's first password and is forwarded by hand, so days, not the reset
  // window. Default: '7 days'
  invitationTtl?: string

  // How long an email verification token lives. Default: '24 hours'
  emailVerificationTtl?: string

  // How long a half-finished login lives — the window between a correct
  // password and a second factor. Default: '5 minutes'.
  //
  // Short because the ticket stands in for the password for as long as it
  // exists, and long enough that somebody hunting for their phone does not
  // start again. A lapsed ticket sends them back to the password, never past it.
  loginChallengeTtl?: string

  // How many wrong codes one challenge tolerates before it is spent.
  // Default: 5.
  //
  // Counted on the row, so it survives a redeploy and is shared by every
  // instance. A six-digit code is a million guesses and this is the only thing
  // standing in front of them.
  loginChallengeAttempts?: number

  // Steps either side of now that a TOTP code is accepted at. Default: 1,
  // which is ±30 seconds.
  //
  // Every step allowed multiplies the codes valid at any instant. Raise it for a
  // fleet with bad clocks, knowing what it costs.
  totpDrift?: number

  // What an authenticator app shows above the account name. Default: 'FrontierJS'.
  //
  // Set it to the product's name — a person with several accounts reads this
  // and nothing else to tell them apart.
  totpIssuer?: string

  /**
   * Send the reset link. **Observer tier** (`FJS-D06`): called after the token
   * row is written, which is AFTER `requestPasswordReset` has answered -- an
   * awaited send would put a known address on the clock (FJS-1832) -- and a
   * throw is logged, never returned to the caller. Optional to the type
   * system and required in practice: absent, a reset mails nobody.
   *
   * `token` is the raw value -- build the link from it.
   *
   *   onPasswordResetRequested: async ({ email, token }) => {
   *     await mailer.send({
   *       to:      email,
   *       subject: 'Reset your password',
   *       html:    `<a href="${FRONTIER_APP_URL}/reset/#token=${token}">Reset</a>`,
   *     })
   *   }
   */
  onPasswordResetRequested?: (event: {
    email: string
    token: string
  }) => Promise<void> | void

  /**
   * Send a verification link. **Observer tier** (`FJS-D06`): called after the
   * token row is written, for three purposes -- confirming the account's
   * address, proving a NEW address (`email` is the new one), and registering,
   * where it runs after the route has answered and a throw is logged. At the
   * other two it is awaited and a throw reaches the caller as a failed send,
   * with the row already written: it is told, and decides nothing. Setting it
   * is also what makes register verify-first (`FJS-D1310`).
   *
   *   onEmailVerificationRequested: async ({ email, token }) => {
   *     await mailer.send({
   *       to:      email,
   *       subject: 'Verify your email',
   *       html:    `<a href="${FRONTIER_APP_URL}/verify-email/#token=${token}">Verify</a>`,
   *     })
   *   }
   */
  onEmailVerificationRequested?: (event: {
    email: string
    token: string
  }) => Promise<void> | void

  // Extra fields to put on every SessionContext this instance issues, read off
  // the User row that produced it.
  //
  // The gap it closes: auth OWNS the User model but an app EXTENDS it, and
  // until this existed there was no way to get an app's own column onto the
  // session. The workaround is a wrapper around verifySession that re-reads the
  // user — a third query on the hottest path in the app, forever, for a row
  // this function already has in hand.
  //
  // It is called from one place (toContext), so it covers every path that
  // issues a session: login, verifySession, an API key, createUser.
  //
  // Two kinds of thing belong here:
  //   • STANDING sessionGateLevel() grades on — isAdmin / isOwner /
  //     isSystemAdmin / activatedAt / verifiedAt. This is how an app whose
  //     privileged bit is its own column reaches @@gate at all.
  //   • The app's own keys. They travel on the session object untouched;
  //     nothing in the framework reads them, and an app's hooks can.
  //
  // Returning a key auth itself sets (id, email, authMethod, …) overwrites
  // it. Don't — the caller identity is not the app's to restate.
  sessionFields?: (user: Record<string, any>) => Record<string, unknown>

  // Which accounts must have a second factor (`FJS-D1008`). `true` is every
  // person; a function is asked with the User row (`u => u.role === 'admin'`),
  // and may answer a promise when the answer is a read of its own.
  // An account it names that has no confirmed factor signs in to a session held
  // to enrollment: the plugin refuses every service call but `account.get('me')`
  // / `totpStatus` / `reauthenticate` / `setupTotp` / `confirmTotp` with a 403 whose
  // `data.reason` is `second_factor_required`, until `confirmTotp` clears it.
  // An account that has a factor is unchanged -- it owes its code.
  //
  // Sessions only: an API key is a credential its holder minted on purpose and
  // is not held. Needs `encryptionKey`, which enrollment itself needs.
  requireSecondFactor?: boolean | ((user: Record<string, any>) => boolean | Promise<boolean>)

  // ─── Acting on an auth event ────────────────────────────────────────────
  //
  // Awaited, and A THROW REFUSES — which is what makes lockout and rate
  // limiting possible at the auth layer rather than only in front of the route
  // (`FJS-042`). The cost is stated rather than hidden: an app handler is now a
  // failure mode on the login path, and a slow one slows every sign-in.
  //
  // ONE ORDERING RULE, and it is the whole contract: **a hook runs before the
  // thing it can refuse.** So none of them receives what its refusal would have
  // prevented — `onLogin` has no session id, `onLogout` still has the row —
  // because a hook that both refuses and reports the result of the thing it
  // refused cannot exist. `onRegistered` is the one exception, and it keeps the
  // rule by running inside the write: its throw rolls the row back. What happened afterwards is the audit trail's job:
  // **the hook is the gate, `db.$audit` is the record.**
  //
  // These are single handlers, not a bus: one owner per decision. A second
  // listener to one of these decisions belongs on Junction's `app.events`.
  // `onCredentialChanged` below is not a second listener — it observes changes
  // no hook here decides, and it is the only observer this provider holds.

  /** **Hook tier.** After the password verifies, BEFORE a session is issued. Throw to refuse. */
  onLogin?: (event: { user: SessionContext }) => Promise<void> | void

  /**
   * **Hook tier.** Before the refusal is raised. Throw to replace `InvalidCredentialsError`
   * with your own — a lockout answers 429, not 401.
   *
   * `reason` is 'no-such-user' | 'no-password-credential' | 'bad-password' at
   * the password step, and 'no-such-challenge' | 'challenge-expired' |
   * 'no-such-user' | 'factor-removed' | 'code-replayed' | 'bad-code' at the
   * second, and 'no-such-link' | 'bad-code' | 'no-password-credential' at a
   * magic link. `stage` says which, so an app can lock an account on ten bad
   * codes without counting them against ten bad passwords.
   *
   * `userId` is null when the address matched nobody. `email` is null at the
   * second step, where there is a ticket rather than an address — a hook keying
   * on the address rate-limits the password step and must fall back to `userId`
   * for this one. Do not leak which reason fired: telling a caller whether an
   * address exists is an enumeration oracle.
   */
  onLoginFailed?: (event: {
    email:  string | null
    userId: string | null
    reason: string
    stage:  'password' | 'second-factor' | 'magic-link'
  }) => Promise<void> | void

  /** **Hook tier.** Before the session row is deleted. `sessionId` is null for an unknown token. */
  onLogout?: (event: {
    userId:    string | null
    sessionId: string | null
  }) => Promise<void> | void

  /**
   * **Hook tier** (`FJS-D06`): it may write and it may halt. Inside the
   * registration, AFTER the user row and its credential exist and
   * BEFORE the transaction commits, so a throw rolls back the whole of it
   * (`FJS-D520`). This is the step at which a row-tenanted app gives the person
   * their tenant: create the Account and the membership and write the tenant
   * column, in the same write as the user. It is also where a closed signup
   * refuses -- a blocked domain, a closed list: throw, and no account is left. `db` is the registration's own
   * system client — use it, not the app's, or the writes fall outside the
   * transaction and a throw leaves them behind.
   *
   * It is the one hook here that receives the row, and it may, because its
   * refusal rolls that row back. Every door that makes an account runs it --
   * register, the verification click, a magic link, a provider, `createUser`
   * and an invitation. The session that follows is built from the row as this
   * hook left it.
   */
  onRegistered?: (event: {
    user: Record<string, any>
    db:   any
  }) => Promise<void> | void

  // ─── Telling the person ─────────────────────────────────────────────────

  /**
   * A way into this account changed. **Observer tier** (`FJS-D06`), which is the
   * opposite of the hooks above: called AFTER the write and the audit entry,
   * awaited, and a throw is logged and never refuses — a mail outage must not
   * keep a factor switched on that the person asked to switch off, and by then
   * the write has happened anyway.
   *
   * The place to email the account's owner. NIST SP 800-63B requires it for a
   * factor bound or removed, and a person who did not make the change learns of
   * it here or not at all. Optional to the type system and required in practice,
   * the same shape as `onPasswordResetRequested`.
   *
   * `event` is the audit trail's own `operation` for the same change, so the
   * record and the notification cannot name two different things. `actorId` is
   * the account itself except for `totp.reset`, `support.started` and an
   * `apikey.revoked` made through `people`, where it is the operator. `meta` carries counts and provider names and never a secret, a
   * code or a key.
   *
   * **`support.started` is a way in too**: an operator's token now resolves as
   * this person until `meta.endsAt`, for `meta.reason`. Somebody else acting in
   * the account is the change its owner is least able to find out about any
   * other way, which is the same reason the factor changes are here.
   *
   *   onCredentialChanged: async ({ event, email }) => {
   *     await mailer.send({ to: email, subject: 'Your sign-in settings changed', text: … })
   *   }
   */
  onCredentialChanged?: (event: CredentialChange) => Promise<void> | void

  // ─── OAuth ──────────────────────────────────────────────────────────────
  //
  // Providers live here rather than on the plugin because `clientSecret` is
  // credential material and this is already where `encryptionKey` goes —
  // splitting them would put half the app's secrets in each constructor. The
  // plugin names a provider and never holds one, which is what keeps it to its
  // own contract: it calls IAuth and touches no database.

  /**
   * Keyed by the name that appears in the URL and in `Credential.type`
   * (`oauth:<name>`). Build them with `defineProvider`.
   *
   *   oauthProviders: {
   *     google: defineProvider({ name: 'google', preset: 'google', clientId, clientSecret }),
   *   }
   *
   * Absent means the app does no OAuth, and the routes refuse by name.
   */
  oauthProviders?: Record<string, import('./oauth.ts').OAuthProvider>

  /**
   * How long a person has between being sent to the provider and coming back.
   * Default '10 minutes' — long enough for a password manager and a second
   * factor, short enough that an abandoned flow is not a row somebody can come
   * back to tomorrow.
   */
  oauthFlowTtl?: string

  /**
   * Where the browser may be sent after a flow. Same-origin paths only; an
   * entry ending in `/` covers what is under it.
   *
   * Checked when the flow STARTS, so the value stored on the row is already
   * known good and the callback has nothing left to decide. Empty means no
   * `returnTo` is ever honored, which is the safe default: an open redirector
   * is how an authorization code leaves the building, and RFC 9700 states that
   * as a MUST rather than as hardening.
   */
  oauthReturnToAllow?: string[]

  /**
   * How long a pending link invitation is good for. Default '1 hour' — the same
   * order as a password reset, because it is the same act: proving you control
   * an address.
   */
  oauthLinkTtl?: string

  /**
   * An OAuth identity wants to attach to an account that has NOT proved it owns
   * this address, so the address is being asked to prove itself. Send the link.
   *
   * The token is the raw value; build a URL to `/auth/oauth/{provider}?link=`.
   * The click runs the provider sign-in again, and the identity is attached
   * only when the provider returns the one that asked — so the mail proves the
   * mailbox and the provider proves the identity.
   *
   * REQUIRED for the recovery path to exist at all. Without it the rule still
   * holds — the identity is refused and nothing unsafe happens — but there is
   * no way through, and a person whose address collides can never sign in. This
   * is the same shape as `onPasswordResetRequested`: optional to the type
   * system, a required performer in practice. **Observer tier** (`FJS-D06`).
   *
   *   onOAuthLinkRequested: async ({ email, token, provider }) => {
   *     await mailer.send({
   *       to:      email,
   *       subject: `Connect ${provider} to your account`,
   *       html:    `<a href="${FRONTIER_APP_URL}/auth/oauth/${provider}?link=${token}">Connect</a>`,
   *     })
   *   }
   */
  onOAuthLinkRequested?: (event: {
    email:    string
    token:    string
    provider: string
  }) => Promise<void> | void

  // How long a magic link and its code live. Default: '10 minutes', ASVS's cap on an out-of-band code.
  //
  // Shorter than a reset: a reset ends at a form that still asks for a new
  // password, and this ends at a session.
  magicLinkTtl?: string

  /**
   * Passwordless sign-in by mail. **Setting it is what turns the flow on** —
   * without it `requestMagicLink` and `verifyMagicLink` do not exist and the
   * plugin mounts no `/magic-link/*` route, because a route that answered
   * `{ ok: true }` and mailed nothing is a sign-in that silently never arrives.
   *
   * An Observer (`FJS-D06`): called after `requestMagicLink` has answered, for
   * `requestPasswordReset`'s reason (FJS-1832), and a throw is logged. `token`
   * goes in a link to a web page that POSTs it; `code` is six digits for the
   * person reading the mail on another device. Either one signs in, once.
   *
   * Called for an address nobody holds as well — the click is what creates the
   * account, through `onRegistered`, so a closed signup refuses there. Never
   * called for an account whose only way in is an OAuth provider (FJS-987).
   *
   *   onMagicLinkRequested: async ({ email, token, code }) => {
   *     await mailer.send({
   *       to:      email,
   *       subject: `Your sign-in code is ${code}`,
   *       html:    `<a href="${FRONTIER_APP_URL}/sign-in/link#token=${token}">Sign in</a>`,
   *     })
   *   }
   */
  onMagicLinkRequested?: (event: {
    email: string
    token: string
    code:  string
  }) => Promise<void> | void
}

// ─── createAuthServices options ───────────────────────────────────────

export interface AuthServicesOptions {
  /** Rename the service, or `false` to not register it at all. */
  account?:  string | false
  sessions?: string | false
  apiKeys?:  string | false
  /** Which providers are attached, and detaching one. */
  connections?: string | false
  /**
   * An operator acting on SOMEBODY ELSE's credentials — today, resetting a lost
   * second factor. Refused below SYSADMIN(7), graded by `standingLevel` (else
   * `level`), which it cannot work without: absent, every call is a 403 naming
   * both options (`FJS-D264`).
   */
  accountRecovery?: string | false
  /**
   * An operator reading and ending OTHER people's sessions and API keys, and
   * inviting somebody. Declared at ADMINISTRATOR(5), graded by the app's gate;
   * with `standingLevel` (else `level`) the person must also grade below the
   * operator. Every write is refused over `/mcp` and in a support episode.
   */
  people?: string | false

  /**
   * Grade the caller onto the app's own 0–7 ladder for `account.me`.
   *
   * Opt-in and absent by default, and that is the design rather than an
   * omission: the app owns the role→level mapping (whatever it passed to
   * `GatePlugin({ getLevel })`), and answering with the framework's default
   * resolver would put a SECOND mapping on the wire that disagrees with the
   * one every request is actually graded by — silently, and only for callers
   * near a gate boundary.
   *
   *   level: shopGateLevel
   *
   * On `account.me` a UI reads the answer to decide what to offer, and there it
   * is never a boundary. Where `standingLevel` is absent it IS one — recovery and
   * support grade the operator and the person by it — so a resolver that lets a
   * column somebody below SYSADMIN can write reach 7 hands out the reset with it.
   */
  level?: (session: SessionContext) => number

  /**
   * Where a person stands with no tenant in play — the standing that travels
   * with the user. Falls back to `level`.
   *
   * Asked of BOTH people wherever one acts on another: `accountRecovery` (the
   * operator at SYSADMIN, the person below them) and `/auth/support/start` (the
   * subject at or below the operator). Separate from `level` because that is
   * also what `account.me` publishes and a browser gates its buttons on, and an
   * app whose level is per tenant has no honest single answer there:
   *
   *   standingLevel: basecampGateLevel
   *
   * Handed the person as the gate hands a principal: the session with `id`
   * beside `userId`, which is what a `getLevel` reads.
   *
   * A resolver that answers anything but a finite number refuses the act.
   * `account.me` publishes the caller's own answer as `standing`, for a
   * caller asking whether this person may do something — the ask panel.
   */
  standingLevel?: (session: SessionContext) => number

  /**
   * How many times one account may offer its CURRENT password — to
   * `changePassword`, `setupTotp`, `disableTotp` and `regenerateRecoveryCodes`,
   * one bucket for all four. Default `{ max: 10, window: '15 minutes' }`,
   * login's own budget.
   *
   * Each of those verifies the password for whoever holds the session, so an
   * unbounded one is a guessing oracle for a stolen session — the one caller the
   * re-check exists to stop. Over budget is a 429 and the session stays valid.
   * In-process, like every limiter here: two instances are two budgets.
   */
  reauthenticationRateLimit?: RateLimitHookOptions
}

// ─── auth options ─────────────────────────────────────────

export interface AuthPluginOptions {
  /** The instance the routes sign in through — `createLitestoneAuth(db)`'s. */
  auth: IAuth
  /**
   * SUPPORT MODE — may this operator act as this subject?
   *
   * **Guard tier** (`FJS-D06`): it answers allow/deny and may not shape the
   * call. **Absent refuses**, so impersonation is never something an app
   * acquires by upgrading a dependency — `POST /auth/support/start` answers 403
   * naming this option until somebody writes one.
   *
   * The operator is the caller's own principal. An app whose principal carries
   * a capability set writes one line:
   *
   *   canStartSupport: ({ operator }) => operator.capabilities?.includes('support') ?? false
   *
   * It is not a `@capability` on the column, and the reason is `FJS-519`'s
   * shape: every write to `Session` goes through `asSystem()`, which drops the
   * grid along with every other rule, so a capability declared there would be
   * enforced by nothing. The grant is asked for here, where there is a caller.
   *
   * **It decides who may, never how high.** A subject who stands ABOVE the
   * operator is refused whatever this answers, graded by `services.standingLevel`
   * (else `services.level`) and refused without one — standing in for somebody
   * above you is escalation with a reason attached, and the trail naming you
   * does not take the rung back.
   */
  canStartSupport?: (event: {
    operator:  SessionContext
    subjectId: string
    reason:    string
  }) => boolean | Promise<boolean>

  // Route prefix. Default: '/auth'
  prefix?: string

  // Set session token as an httpOnly cookie instead of returning it in the
  // response body. Default: false — Bearer token in response body.
  cookieAuth?: boolean

  // Session TTL override — only needed if you want the cookie maxAge to differ
  // from the sessionTtl passed to createLitestoneAuth. In most setups you can omit
  // this: the plugin reads _sessionTtl directly from the auth instance.
  // Default: matches createLitestoneAuth sessionTtl, or '30 days' if not set.
  sessionTtl?: string

  // Override default rate limits.
  // Login default:    { max: 100, window: '15 minutes' } per address
  // Register default: { max: 5,   window: '15 minutes' }
  loginRateLimit?:    RateLimitHookOptions
  /**
   * `POST /auth/login` (and `/magic-link/verify` with an email and a code) — a
   * second bucket keyed on the (email, address) pair, beside the per-address
   * `loginRateLimit`. A room of people behind one address shares the loose
   * bucket and each holds a bucket of their own here; a spray at one account
   * from one address stops at this one. Keyed on the email alone it would let a
   * stranger lock a known user out. Default: `{ max: 10, window: '15 minutes' }`.
   * `/login/challenge` takes only the per-address bucket.
   */
  loginAccountRateLimit?: RateLimitHookOptions
  registerRateLimit?: RateLimitHookOptions
  /**
   * `POST /auth/password-reset/request` — the only public route here that sends
   * mail to an address the CALLER names, so its abuse costs the app money and
   * its sending reputation rather than access. Limited harder than login by
   * default: guessing a password is a race the limiter slows, and mailing a
   * stranger is one nobody should win (FJS-992).
   */
  passwordResetRateLimit?: RateLimitHookOptions
  /**
   * `POST /auth/email/verify/request` — sends a mail per call to the signed-in
   * user's own address, and a session is free to mint, so unbounded it is a
   * mail cannon at one inbox (FJS-1853). Default: `{ max: 3, window: '15 minutes' }`.
   */
  emailVerifyRateLimit?: RateLimitHookOptions
  /**
   * `POST /auth/magic-link/request` — mails an address the caller names, so it
   * is limited like a reset and for the same reason. Default:
   * `{ max: 3, window: '15 minutes' }`. `/magic-link/verify` sits behind
   * `loginRateLimit`, since it takes a six-digit code.
   */
  magicLinkRateLimit?: RateLimitHookOptions

  // The three services this plugin registers — `account`, `sessions`,
  // `api-keys`. On by default: they are the other half of the auth surface,
  // and an app that has to opt in to reading its own session has no surface
  // at all until it does.
  //
  //   services: false                     register none of them
  //   services: { apiKeys: false }        the app has its own
  //   services: { sessions: 'devices' }   its own word for it
  //
  // A name already taken by another service is refused at boot, naming this
  // option — the registry is a Map, so the alternative is one of the two
  // silently replacing the other depending on registration order.
  services?: false | AuthServicesOptions

  /**
   * Mount the OAuth routes. Absent = no OAuth surface at all.
   *
   * The providers themselves are `LitestoneAuthOptions.oauthProviders`, not
   * here — `clientSecret` is credential material and belongs beside
   * `encryptionKey`. This block is only what the TRANSPORT needs to know.
   */
  oauth?: OAuthRouteOptions
}

export interface OAuthRouteOptions {
  /**
   * Where a FAILED callback sends the browser. Default `/`.
   *
   * The callback is a browser navigation, not an XHR — every other route in
   * this plugin answers JSON to a `fetch()`, and this one arrives as a redirect
   * from the provider into somebody's address bar. So a refusal cannot be a 400
   * with a JSON body: a person who clicks *Deny*, or comes back to an expired
   * flow, would be looking at `{"error":...}` in the URL bar.
   *
   * The path is sent `?oauth_error=<code>`, where the code is one of
   * `denied` · `state` · `exchange` · `unavailable` · `link_required` —
   * deliberately coarse, and never the provider's own message, which is
   * attacker-influenced text headed for a screen.
   *
   * `link_required` is the one that says something specific: nobody has
   * proved this address yet, and a link to prove it was mailed. It is the same
   * answer whether or not an account holds the address, so it discloses
   * nothing `POST /auth/register` does not.
   */
  errorRedirect?: string

  /**
   * Starting a flow WRITES A ROW, unauthenticated, once per click. Default
   * `{ max: 20, window: '15 minutes' }`.
   */
  rateLimit?: RateLimitHookOptions
}
