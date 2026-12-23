// auth/types.ts
// The IAuth interface — every auth provider must implement this. A provider is
// the app's or another package's (`FJS-D153`, `FJS-D215`: the mechanism, never
// the vendor); the rest of the framework imports from here only.

export interface SessionContext {
  /** The principal's id — the key Litestone's `auth().id` reads. The session row is `sessionId`. */
  id:           string
  /** What kind of caller, never a role: `user` · `bot` · `peer` · `service`. The trail's `actorType`. */
  userType:     string
  email?:       string
  name?:        string
  accountId?:   string
  workspaceId?: string
  role?:        string
  scopes?:      string[]
  // `(string & {})` keeps the literals completing: an attester names its own
  // method (`pin`) through `app.runAs(id, { attestedBy })`.
  authMethod:   'session' | 'apiKey' | 'accessToken' | 'oauth' | 'created' | 'verified' | (string & {})

  /**
   * Which session row this token is — set on the `session` path.
   * A caller listing where they are signed in has to be told which row is the
   * one they are asking from, and comparing raw tokens to work that out would
   * mean putting a bearer token in front of application code.
   */
  sessionId?: string

  /**
   * Which credential proved this session — set on the `apiKey` path.
   * An app that records per-key usage, or shows a key's last-used time, has no
   * other way to ask: two keys belonging to one user produce two sessions that
   * are otherwise identical.
   */
  credentialId?: string

  /**
   * This session was issued on a first factor alone, to an account the app
   * requires a second factor of. A provider that sets it also refuses every
   * call but enrollment (`@frontierjs/auth`'s `requireSecondFactor`); a UI reads
   * it to send the person to set one up.
   */
  isEnrollmentOnly?: boolean

  /**
   * SUPPORT MODE — this session resolves to the subject, and an operator is
   * standing behind it.
   *
   * Set by a provider that supports impersonation; absent everywhere else. The
   * principal itself is the subject's, which is what bounds an episode at the
   * subject's own level without anything having to check — so this is the only
   * place the operator survives, and the audit trail reads it through
   * `installLogContext` to record who really acted.
   *
   * `episodeId` is the operator's own session id. Derived rather than minted:
   * an episode is one session's excursion, and a second identifier for it would
   * be a second thing to keep in step.
   *
   * There is no `subjectId` here because this object hangs off the subject's
   * principal — `id` beside it is the answer.
   */
  support?: {
    operatorId: string
    episodeId:  string
    reason:     string
    endsAt:     Date | string
  } | null

  // A BOT ACTING FOR THIS PERSON (`FJS-D2589`) is carried here too, and has no
  // field: it is a symbol-keyed entry `delegated()` in `@frontierjs/toolbelt/gate`
  // adds, so no schema names it, no JSON carries it and no request can state it.
  // `app.withDelegate(session, botId)` is what builds one, and `delegateOf(user)`
  // reads it: `{ id, type, standing }`. The Data boundary, a method's `gate:` and
  // its `claims:` ask both halves. A field read off `ctx.user` in app code is the
  // person's alone, so grade through those. `{ ...user, x }` keeps the bot; a
  // principal built field by field, JSON or `structuredClone` drops it.

  /**
   * AN AUTHORIZED APP — this principal is the person, reached through a client
   * they approved at `/authorize` (`FJS-D1950`) and holding its access token.
   *
   * Set by a provider on the access-token path; absent everywhere else. The
   * principal is the person's own, so the gate grades them as for any session;
   * this is what `refuseDelegated` reads to keep the app from writes that would
   * outlive the approval. `sessionId` is the authorized app's row, where the
   * provider keeps one.
   */
  authorizedApp?: {
    clientId:   string
    audience:   string
    sessionId?: string
  } | null

  // ── Standing, for @@gate ──────────────────────────────────────────────
  // Read by sessionGateLevel() (core/litestone.ts) to grade a caller on
  // Litestone's 0–7 scale. All optional, and the distinction between
  // `undefined` and `null` is the whole design:
  //
  //   undefined → the app does not model this stage. Not an objection.
  //   null      → the app models it and this user has not reached it.
  //
  // So an app with no verification flow leaves verifiedAt unset and its
  // sessions grade as USER; an app that has one sets it to null until the
  // user verifies, and those sessions grade as VISITOR. Absence never means
  // "not yet" — otherwise every app would have to restate a lifecycle it
  // does not have in order to make @@gate usable at all.

  /** When the user verified (email, phone, …). null = modeled, not verified. */
  verifiedAt?:     Date | string | null
  /** When the account became active (plan chosen, invite accepted, …). */
  activatedAt?:    Date | string | null
  /** App-level administrator → ADMINISTRATOR (5). */
  isAdmin?:        boolean
  /** Account/tenant owner → OWNER (6). */
  isOwner?:        boolean
  /** Global super-admin, a real revocable human → SYSADMIN (7). */
  isSystemAdmin?:  boolean
  /** The app acting on its own behalf: set by `createApp({ system })` on that principal alone, read as `auth().isSystem` (`FJS-D1013`). */
  isSystem?:       boolean
}

// ─── Full auth interface ──────────────────────────────────────────────────

/**
 * WHERE the credential arrived, for a provider that needs it to know which
 * database to check it against.
 *
 * One case, and it is the whole reason this exists: `tenancy { strategy
 * database }`, where the tenant IS a file and a session row lives in exactly
 * one of them. Junction resolves the session at the transport, before any hook
 * has run and therefore before `withTenantDb` has resolved a tenant — so a
 * provider handed a bare token has no way to know which shop's users it is
 * being asked about, and an app with per-tenant people could not authenticate
 * anyone at all.
 *
 * Optional, and every existing provider ignores it: `@frontierjs/auth` binds
 * one client at construction and is correct for a single-database app, which
 * is almost every app.
 */
export interface CredentialOrigin {
  /** The request's `Host`, which is what `resolve subdomain` reads. */
  host?:    string | null
  /** Every inbound header, for `resolve header("X-Tenant-Id")`. */
  headers?: Record<string, unknown> | null
}

/**
 * What a password is worth.
 *
 * A union, because an account with a second factor turns one exchange into two
 * and there is no honest single shape for both: the caller either holds a
 * session or holds a ticket and owes a code. A second METHOD would have been the
 * cheaper spelling and the wrong one — a caller picks between two methods by
 * knowing something about the account it cannot know before it asks, and an
 * unused method is refused by nothing. A union is refused by the typechecker at
 * every call site (`FJS-D261`).
 *
 * Discriminate on the key: `'challenge' in result`.
 */
export type LoginResult =
  | { token: string; user: SessionContext }
  | {
      /** Present this to `completeLogin` with the code. Single-use. */
      challenge: string
      /** ISO-8601. After this the caller starts again from the password. */
      expiresAt: string
    }

/**
 * What `authenticate` answers: who proved the password, or a ticket when a
 * second factor is owed. The proof is not a session -- nothing is minted, so a
 * consent screen can ask who is there without signing them in (`FJS-D1948`).
 * Discriminate on the key: `'challenge' in result`.
 */
export type ProofResult =
  | { userId: string }
  | {
      /** Present this to `completeAuthenticate` with the code. Single-use. */
      challenge: string
      /** ISO-8601. After this the caller starts again from the password. */
      expiresAt: string
    }

/**
 * What spending a mailed address link is worth (`FJS-D1310`).
 *
 * A registration's link is the account's first proof of its mailbox, so it
 * answers what `login` does: a session, or a ticket when a second factor is
 * owed. Confirming an address an account already has, or moving it to a new
 * one, signs nobody in -- `verified` is the account as it now stands. One
 * method answers both because one link is spent either way, and a caller that
 * had to pick the method before spending it would have to know which kind of
 * token it holds. Discriminate on the key: `'signedIn' in result`.
 */
export type EmailVerificationResult =
  | { signedIn: LoginResult }
  | { verified: SessionContext }

/**
 * The request a sign-in arrived on, written onto the Session it mints so a
 * person's list of sessions can say where each one is. Passed by whoever holds
 * the request -- the `/auth/*` routes -- because the provider never sees it.
 */
export interface SignInOrigin {
  ipAddress?: string
  userAgent?: string
}

export interface IAuth {
  // Session
  verifySession(token: string, from?: CredentialOrigin): Promise<SessionContext | null>
  login(email: string, password: string, from?: SignInOrigin): Promise<LoginResult>
  logout(token: string):                     Promise<void>

  /**
   * Finish a login that owed a second factor.
   *
   * Optional: a provider with no second factor never answers a challenge, so it
   * never needs this and the route says so by name rather than 500ing.
   *
   * `code` is a TOTP code or a recovery code — one field, because the person
   * typing it is answering one question and a caller cannot be asked to know
   * which kind of string it holds.
   */
  completeLogin?(challenge: string, code: string, from?: SignInOrigin): Promise<{ token: string; user: SessionContext }>

  /**
   * `login` and `completeLogin` that sign nobody in: the same throttle on the
   * ticket, the same refusals and the same trail, answering the proven id
   * instead of a session. Optional, for the reason `completeLogin` is.
   */
  authenticate?(email: string, password: string):           Promise<ProofResult>
  completeAuthenticate?(challenge: string, code: string):   Promise<{ userId: string }>

  // Users
  createUser(data: CreateUserInput):         Promise<SessionContext>
  /** Delete the account and what signs it in. `actorId` is who asked, when that is not the user. */
  deleteUser(userId: string, opts?: { actorId?: string }): Promise<void>

  /**
   * Build a session for a user who is not presenting a credential.
   *
   * The re-resolution `app.runAs(userId, …)` needs, and the only way deferred
   * work can run as the caller who asked for it: a job outlives the request, so
   * by the time it runs there is no token to verify and no session to inherit —
   * only an id that was recorded when it was enqueued.
   *
   * Deliberately not a stored snapshot of the original session. A caller demoted
   * between asking and running must be graded at the standing they hold NOW;
   * replaying yesterday's session is a captured privilege that outlives its own
   * revocation. So this reads the user afresh and grades them afresh.
   *
   * Returns null for a user who no longer exists. **This proves no credential**
   * — it is reached only from code that has already decided whose behalf it acts
   * on, and it must never be wired to anything a request can name.
   */
  sessionFor?(userId: string):               Promise<SessionContext | null>

  // Registration flow (optional — provider may handle differently)
  requestPasswordReset?(email: string):                Promise<void>
  confirmPasswordReset?(token: string, newPassword: string): Promise<void>
  requestEmailVerification?(userId: string):           Promise<void>
  /** `keepSessionId` is the session that posted the click: a confirmed change of
   *  address ends every other one and keeps it. */
  verifyEmail?(token: string, opts?: { keepSessionId?: string; from?: SignInOrigin }): Promise<EmailVerificationResult>

  /**
   * Register through the mailbox: answers before it knows whether the address is
   * held. A free address is mailed a link whose click (`verifyEmail`) makes the
   * account; a held one is told its owner. Optional, and the register route
   * keeps `createUser` + `login` where a provider has no mail to send.
   */
  requestRegistration?(data: CreateUserInput):         Promise<void>

  /**
   * Passwordless sign-in: mail a link and a code, then spend either one.
   *
   * Optional, and the plugin mounts its routes only where both exist. The
   * request answers before it knows whether the address is held. The proof is
   * the mailed token, or the address with its six digits for a person reading
   * the mail on another device. It answers a `LoginResult` because the mailbox
   * is one factor, so an account with a second one still owes its code.
   */
  requestMagicLink?(email: string):                    Promise<void>
  verifyMagicLink?(proof: { token: string } | { email: string; code: string }, from?: SignInOrigin): Promise<LoginResult>

  /**
   * SUPPORT MODE — start an episode on the session this token belongs to.
   *
   * Optional: a provider that cannot impersonate does not implement it, and the
   * route answers 400 by name the way every other optional method does.
   *
   * **It decides nothing about who may.** The token is the OPERATOR's own and
   * stays theirs; the provider refuses only what no app should be able to allow
   * (no reason, yourself, an episode inside an episode). Whether this caller may
   * impersonate that subject is the app's answer, given to the route as a guard.
   */
  startSupport?(token: string, subjectId: string, reason: string, ttl?: string): Promise<{ endsAt: string }>

  /** End the episode on this token. A no-op where there is none, because that is
   *  what a reconnecting tab sends. */
  endSupport?(token: string): Promise<{ ended: boolean }>

  // API Keys
  createApiKey(userId: string, opts?: ApiKeyOptions):  Promise<{ key: string; id: string }>
  revokeApiKey(keyId: string, opts: { userId: string, actorId?: string }): Promise<void>
  verifyApiKey(key: string):                           Promise<SessionContext | null>

  /**
   * A signed-in person handed to a page on another origin (`FJS-D1357`): a
   * one-minute code bound to that page's S256 PKCE challenge, redeemed once
   * with the verifier. Redeem answers who and for what, or null for a code that
   * is spent, lapsed, unknown or presented with the wrong verifier; what the
   * redemption grants is the app's to mint. Optional, like the other flows a
   * provider may not have.
   */
  issueHandoff?(userId: string, opts: { challenge: string; audience: string; scopes?: string[] }): Promise<{ code: string; expiresAt: string }>
  redeemHandoff?(code: string, verifier: string): Promise<{ userId: string; audience: string; scopes: string[] } | null>

  /**
   * `/authorize`'s code (`FJS-D1949`): a handoff bound also to the client, the
   * redirect and the resource it was issued for, living five minutes. Redeem
   * spends it whatever happens and throws (400) on any of the three presented
   * differently, an expired code, or a wrong verifier.
   */
  issueAuthorizationCode?(opts: { userId: string; clientId: string; redirectUri: string; resource: string; challenge: string }): Promise<{ code: string; expiresAt: string }>
  /**
   * An authorized app's access token (`FJS-D1926`): signed claims naming the
   * person, the client and the resource, which `verifySession` resolves with no
   * row read. Present only where the provider holds a signing key.
   */
  issueAccessToken?(opts: { userId: string; clientId: string; audience: string; sessionId?: string }): Promise<{ token: string; expiresAt: string }>
  redeemAuthorizationCode?(opts: { code: string; verifier: string; clientId: string; redirectUri: string; resource: string }): Promise<{ userId: string; clientId: string; resource: string }>

  // ── The caller acting on their own credentials ────────────────────────
  //
  // Optional, because a provider may hold none of it — the services in
  // @frontierjs/auth answer 400 by name for the ones their provider lacks,
  // the same way the /auth routes already do for password reset.
  //
  // Every one takes the userId as its FIRST argument and scopes to it. That is
  // the ownership boundary: these are reached from a service where the caller
  // supplies the id of the thing, and a revoke that only matched on that id
  // would revoke somebody else's.

  /**
   * SUDO MODE. Prove the password again inside a live session — and the code,
   * where a second factor is live — and stamp `sessionId` fresh. Answers when
   * the window closes. Throws if either proof fails.
   */
  reauthenticate?(userId: string, sessionId: string, proof: { password: string; code?: string }): Promise<{ until: string }>

  /**
   * Throws unless `sessionId` proved the password within the provider's window.
   * Asked before every method below that changes how the account signs in,
   * and before minting an API key or removing a connection — none of them takes
   * the password itself.
   */
  requireReauthenticated?(userId: string, sessionId: string | undefined): Promise<void>

  /** Replace the password and revoke every session but `exceptSessionId` — the one that asked. */
  changePassword?(userId: string, newPassword: string, opts?: { exceptSessionId?: string }): Promise<void>

  /**
   * Mail a link to `newEmail`. Changes nothing until `verifyEmail` spends that
   * link — the address a password reset goes to cannot be one nobody has
   * proved they read.
   */
  requestEmailChange?(userId: string, newEmail: string): Promise<void>

  /** The user's live sessions. Never carries the token — see AuthSessionInfo. */
  listSessions?(userId: string):                       Promise<AuthSessionInfo[]>

  /**
   * Revoke one session of this user's. Throws if it is not theirs. `actorId` is
   * who asked when that is not the user: an operator signing somebody out.
   */
  revokeSession?(userId: string, sessionId: string, opts?: { actorId?: string }): Promise<void>

  /** Revoke every session of this user's, optionally keeping the one presenting. */
  revokeSessions?(userId: string, opts?: { exceptSessionId?: string, actorId?: string }): Promise<number>

  /**
   * An operator inviting somebody: an account with no way in, and the raw token
   * that sets its first password at `confirmPasswordReset`. The caller hands
   * the token over — nothing is mailed. Throws if the address is taken.
   */
  createInvitation?(email: string, opts: { name?: string, tenant?: string, actorId: string }): Promise<{ userId: string, token: string, expiresAt: string }>

  /** The user's API keys. Never carries the key — it exists once, at creation. */
  listApiKeys?(userId: string):                        Promise<ApiKeyInfo[]>

  // ── TOTP (optional — provider may not support) ────────────────────────
  //
  // A stolen session that can enroll its own factor has locked the owner out
  // of their own account, and one that can disable theirs has removed the
  // protection without knowing the password — so the caller asks
  // `requireReauthenticated` first. The three that change what a sign-in
  // requires end every session but `exceptSessionId`.

  /**
   * Begin enrollment. Answers the secret and the `otpauth://` URI to render.
   *
   * **Enables nothing.** `confirmTotp` is what does, and the split is the
   * difference between a wrong clock costing a retry and costing the account:
   * enrollment that switched on here would gate the next login on codes the
   * person has never successfully produced.
   */
  setupTotp?(userId: string): Promise<{ secret: string; qr: string }>

  /** Prove the enrollment works, and switch it on. Answers the recovery codes,
   *  which are shown once and never readable again. */
  confirmTotp?(userId: string, code: string, opts?: { exceptSessionId?: string }): Promise<{ recoveryCodes: string[] }>

  /** Switch it off and forget the secret and every recovery code. */
  disableTotp?(userId: string, opts?: { exceptSessionId?: string }): Promise<void>

  /** Fresh recovery codes; the old ones stop working. */
  regenerateRecoveryCodes?(userId: string, opts?: { exceptSessionId?: string }): Promise<{ recoveryCodes: string[] }>

  /** Is it on, and how many ways back are left. What a settings screen reads. */
  totpStatus?(userId: string): Promise<{ enabled: boolean; recoveryCodesRemaining: number }>

  /** An OPERATOR removes somebody else's factor and ends their sessions. No
   *  password: who may call it is decided above the provider, and `actorId` is
   *  who the trail names. Refuses the operator's own account. */
  resetTotp?(userId: string, opts: { actorId: string }): Promise<{ sessionsRevoked: number }>

  /** Does this code verify for this user, right now. Does NOT consume the step —
   *  a re-auth check and a login are different questions. */
  verifyTotp?(userId: string, code: string): Promise<boolean>

  // OAuth (optional)
  getOAuthUrl?(provider: string, redirectUri: string):                   Promise<string>
  handleOAuthCallback?(provider: string, code: string, state: string):  Promise<SessionContext>

  // Multi-tenancy (optional)
  addMember?(workspaceId: string, userId: string, role: string): Promise<void>
  removeMember?(workspaceId: string, userId: string):            Promise<void>
}

/**
 * What JUNCTION requires of an auth provider — which is what Junction CALLS.
 *
 * `verifySession` and nothing else. It is invoked on both inbound paths
 * (`transport/http.ts`, HTTP and the WS upgrade); `sessionFor` is reached only
 * from `app.runAs`, which throws by name when a provider lacks it rather than
 * downgrading the caller to STRANGER(0).
 *
 * `IAuth` declares six required methods and this package invokes two of them —
 * `login`, `logout`, `createUser` and `deleteUser` are called by
 * `@frontierjs/auth`'s own `/auth/*` routes and by nothing here. So an app
 * authenticating against something it already has had to stub four methods
 * that would never run, and a stub that throws cannot be told apart from a
 * provider that works until the day something calls it. `FJS-D10`.
 *
 *   createApp({ auth: { verifySession: t => lookup(t) } })
 *
 * DERIVED from `IAuth` rather than declared beside it, and that is load-bearing
 * twice over. A hand-written member list would drift the moment `IAuth` gained
 * a method. And `Partial<IAuth>` is what makes a FULLER provider assignable:
 * TypeScript's excess-property check rejects an object literal carrying a key
 * the target does not name, so a narrow interface listing only `verifySession`
 * would refuse `{ verifySession, login, … }` — the very providers this exists
 * to accept.
 */
export type SessionVerifier = Pick<IAuth, 'verifySession'> & Partial<IAuth>

// ─── Supporting input types ───────────────────────────────────────────────

export interface CreateUserInput {
  email:        string
  password?:    string
  name?:        string
  role?:        string
  /**
   * The tenant to place the person in, written to the column the app's row
   * tenancy names on `User`. A provider refuses one it has no column for.
   */
  tenant?:      string
  metadata?:    Record<string, unknown>
}

export interface ApiKeyOptions {
  name?:      string
  expiresAt?: Date
  scopes?:    string[]
}

// ─── What the caller may be shown about their own credentials ─────────────
//
// Both are deliberately not the row. A session row holds the bearer token and
// a credential row holds the API key's hash; either one on the wire turns a
// list into a way to take over the account it describes, and a service that
// selected columns by hand would be one `select` away from doing it.

export interface AuthSessionInfo {
  id:         string
  createdAt?: Date | string | null
  expiresAt?: Date | string | null
  /** True for the session that made this request — the one a UI must not offer to revoke without saying so. */
  current:    boolean
  /**
   * The app a person authorized, for a row that is one (`FJS-D1950`): `id` is
   * its client id, the URL of its metadata document, and `host` is that URL's
   * host, the name a screen shows instead of the one the document chose. Null
   * for a browser session.
   */
  client?:    { id: string, host: string } | null
  /**
   * The User-Agent header the sign-in arrived with, as sent; null where none
   * was. The IP address beside it on the row is left out: behind a proxy it is
   * the proxy's, and it says more about the person than a browser name does.
   */
  userAgent?: string | null
}

export interface ApiKeyInfo {
  id:         string
  /** The name the key was issued with — `label` on the Credential row. */
  name:       string | null
  scopes:     string[]
  createdAt?: Date | string | null
  expiresAt?: Date | string | null
}

// ─── Rate limit hook options ──────────────────────────────────────────────
// Lives here so @frontierjs/auth can import it without a circular dep.
// The implementation lives in core/hooks.ts.

export interface RateLimitHookOptions {
  max:      number
  window:   string    // human-readable: '15 minutes', '1 hour', '30 seconds'
  key?:     (ctx: import('../core/context.ts').ServiceContext) => string
  message?: string
}
