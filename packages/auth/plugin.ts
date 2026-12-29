// plugin.ts
// auth(auth, opts): Plugin
//
// The transport layer. Mounts /auth/* routes onto the Junction app.
// Calls IAuth — never touches the database directly.
// Email sending is handled by the onX callbacks in createLitestoneAuth opts.
//
// No error→status mapping here. auth.ts throws domain errors carrying a
// numeric `status` (see errors.ts) and Junction's error boundary reads it, so
// the mapping is global rather than per-route. This file used to wrap all 8
// handlers to translate them — which only covered these routes, and left an
// auth error raised from a SERVICE surfacing as a 500.

import type { IAuth, SignInOrigin, SessionContext, ServiceContext, App, AppOAuth, Plugin, TransportContext } from '@frontierjs/junction'
import { parseTtl, normalizePrefix, Unauthorized, BadRequest, Forbidden, NotFound, refuseDelegated } from '@frontierjs/junction'
import { rateLimitHook } from '@frontierjs/junction/hooks'
import type { AuthPluginOptions }                                  from './types.ts'
import { createAuthServices, gradeForWire, asPrincipal, DEFAULT_SERVICE_NAMES } from './services.ts'
import { API_KEY_PREFIX }                                          from './crypto.ts'
import { SupportEpisodeError }                                     from './errors.ts'
import { OAUTH_STATE_COOKIE }                                      from './oauth.ts'
import type { AuthCleanupHandle }                                 from './cleanup.ts'
import { canAuthorize, mountAuthorize }                         from './authorize.ts'
import { canIssueTokens, mountToken }                          from './token.ts'

/**
 * Where a half-finished login lives in cookie mode.
 *
 * Named like the session cookie rather than after the model, because what a
 * browser holds is a credential in flight and not a row.
 */
const CHALLENGE_COOKIE = 'login_challenge'

/** The calls a session held to enrollment may make; `confirmTotp` ends the hold. A
 *  held session past the reauthentication window reaches `setupTotp` again
 *  through `reauthenticate`. `get` is `me`, which a page restoring the session
 *  asks: refused, the held person reads as signed out on every reload. */
const ENROLLMENT_METHODS = new Set(['get', 'totpStatus', 'reauthenticate', 'setupTotp', 'confirmTotp'])
import type { AuthOAuth, OAuthGrantTarget }                        from './oauth.ts'

declare module '@frontierjs/junction' {
  interface AppOAuth {
    /** Start a grant flow on the plugin's own callback: sets the state cookie on `ctx` and answers where to send the browser. */
    beginGrant(ctx: TransportContext, provider: string, args: {
      grant:      OAuthGrantTarget
      initiator?: string | null
      returnTo?:  string | null
      extra?:     Record<string, string>
    }): Promise<{ authorizeUrl: string }>
  }
}

// Rate limiting is junction's `rateLimitHook`, not a copy of it.
//
// This file used to carry its own, on the stated grounds that the shared hook
// "operates on ServiceContext, which has ctx.params.ip" while these routes hold
// a TransportContext with `ctx.ip`. A ServiceContext has no `params` at all, so
// the premise was wrong and the real gap was one accessor — junction's
// `clientIp()` now answers for both shapes, and the hook reaches `auth`
// optionally because a sign-in route has no principal by definition. The copy
// had already drifted: it returned before checking the limit on a fresh bucket,
// so `max: 0` let one request through (FJS-017).

export function auth(opts: AuthPluginOptions): Plugin {
  const { auth } = opts

  const {
    prefix            = '/auth',
    cookieAuth        = false,
    loginRateLimit    = { max: 100, window: '15 minutes' },
    loginAccountRateLimit = { max: 10, window: '15 minutes' },
    registerRateLimit = { max: 5,  window: '15 minutes' },
    passwordResetRateLimit = { max: 3, window: '15 minutes' },
    magicLinkRateLimit     = { max: 3, window: '15 minutes' },
    emailVerifyRateLimit   = { max: 3, window: '15 minutes' },
    services          = {},
    oauth,
    canStartSupport,
  } = opts

  // sessionTtl: prefer the explicit plugin opt, then read from the auth
  // instance (_sessionTtl is set by createLitestoneAuth), then fall back to default.
  // This ensures the cookie maxAge stays in sync with the DB session expiry
  // without requiring the caller to pass sessionTtl to both call sites.
  const sessionTtl   = opts.sessionTtl ?? (auth as IAuth & { _sessionTtl?: string })._sessionTtl ?? '30 days'
  const cookieMaxAge = Math.floor(parseTtl(sessionTtl) / 1000)

  // The address bucket is loose, because a school or an office is one address.
  // This one holds a single account's guesses from a single address; keyed on the
  // email alone it would let a stranger lock a known user out. Called after the
  // body is read.
  // What a session looks like on the wire, graded. `services: false` is an app
  // with no account service and so no resolver to grade by; its sessions leave
  // ungraded, which is what `me` would have answered had it existed.
  const grade = services === false ? (u: SessionContext) => u : gradeForWire(services)
  // The hook's own default key is the signed-in user first, and a session is free
  // to mint, so these name the address.
  const byAddress = (ctx: unknown) => (ctx as TransportContext).ip
  const loginLimiter    = rateLimitHook({ key: byAddress, ...loginRateLimit })
  const accountLimiter  = rateLimitHook({
    key: ctx => `${(body(ctx as unknown as TransportContext).email ?? '').trim().toLowerCase()}|${(ctx as unknown as TransportContext).ip}`,
    ...loginAccountRateLimit,
  })
  const registerLimiter = rateLimitHook({ key: byAddress, ...registerRateLimit })
  const resetLimiter    = rateLimitHook({ key: byAddress, ...passwordResetRateLimit })
  const magicLimiter    = rateLimitHook({ key: byAddress, ...magicLinkRateLimit })
  // A session is the only gate on this route and a session is free to mint,
  // so each call is a mail the app pays for.
  const verifyLimiter   = rateLimitHook(emailVerifyRateLimit)
  // Starting a flow writes a row, unauthenticated, once per click.
  const oauthLimiter    = rateLimitHook({ key: byAddress, ...(oauth?.rateLimit ?? { max: 20, window: '15 minutes' }) })

  // The auth instance's OAuth half, feature-detected rather than required: a
  // third-party IAuth provider has none, and `oauth:` configured against one is
  // a mistake worth naming at boot rather than a 500 on first click.
  const oauthAuth       = auth as Partial<AuthOAuth>
  const oauthPath       = `${prefix}/oauth`
  // Feature-detected like the OAuth half: a third-party IAuth prunes its own rows.
  const cleanup         = (auth as IAuth & { cleanup?: AuthCleanupHandle }).cleanup

  return {
    name: '@frontierjs/auth',

    work() { cleanup?.start() },

    // Both limiters own a sweep timer. They are unref'd so they never hold the
    // process open, but a test process that builds many apps would otherwise
    // leave one running per app against a live counter map.
    shutdown() {
      cleanup?.stop()
      ;(loginLimiter    as unknown as { dispose?(): void }).dispose?.()
      ;(accountLimiter  as unknown as { dispose?(): void }).dispose?.()
      ;(registerLimiter as unknown as { dispose?(): void }).dispose?.()
      ;(resetLimiter    as unknown as { dispose?(): void }).dispose?.()
      ;(magicLimiter    as unknown as { dispose?(): void }).dispose?.()
      ;(verifyLimiter   as unknown as { dispose?(): void }).dispose?.()
      ;(oauthLimiter    as unknown as { dispose?(): void }).dispose?.()
    },

    // ── The service half ────────────────────────────────────────────
    //
    // In boot() rather than register(), because that is the first phase where
    // the app's OWN services all exist: autoload runs before boot-plugins, so
    // a collision can be seen from here whichever order the two were written
    // in. The registry is a Map — without this check one of the two silently
    // replaces the other and the app serves whichever registered last.
    boot(app: App) {
      // ── Is the URL we hand the provider the URL that is mounted? ──────
      //
      // Asked in boot() and not at registration, because that is the first
      // phase where `junction.config.js` has been read (`FJS-431`) — and
      // `apiPrefix` is exactly the value that would move the route after the
      // fact. Nothing else can catch this: the redirect URI is matched as an
      // exact string BY THE PROVIDER, so a mismatch fails 100% of the time,
      // for everyone, and is visible only on Google's error page.
      if (oauth) {
        const mounted  = (app.http?.router?.routePaths?.('GET') ?? []) as string[]
        const expected = callbackPath(app, prefix, '{provider}')
        if (!mounted.includes(expected)) {
          const found = mounted.filter(p => p.includes('/oauth/') && p.endsWith('/callback'))
          throw new Error(
            `[auth] OAuth callback is mounted at ${found[0] ?? '(nowhere)'} ` +
            `but the redirect URI this app gives its providers resolves to ${expected}. ` +
            `A provider matches that string exactly, so every sign-in would fail. ` +
            `Check apiPrefix and auth's prefix.`
          )
        }
        // A provider matches the redirect URI as an exact string, and behind a
        // proxy the server sees neither its host nor its scheme, so the origin
        // is stated, never derived (`FJS-D1935`).
        if (!app.config.publicUrl) {
          throw new Error(
            `[auth] { oauth } needs the API's public origin to build the redirect URI it ` +
            `gives each provider. Set FRONTIER_API_URL, or app.publicUrl in junction.config.js.`
          )
        }
        // ── OAuth needs cookie mode, and the alternative is silent ────
        //
        // The callback is a browser REDIRECT. It can hand back a cookie, and it
        // has nowhere to put a bearer token — a token on the URL is a thirty-day
        // credential written into browser history, which is refused, and the
        // short-lived-code exchange that would replace it is not built.
        //
        // So without cookieAuth the flow runs perfectly, sets nothing, and
        // redirects a person who is not signed in to a page that will not say
        // why. Refused here rather than discovered there.
        if (!cookieAuth) {
          throw new Error(
            `[auth] { oauth } requires { cookieAuth: true }. The OAuth callback is a browser ` +
            `redirect and can only hand back a session as a cookie — with Bearer sessions the ` +
            `flow would complete and sign nobody in.`
          )
        }

        if (!oauthAuth.oauthBegin) {
          throw new Error(
            `[auth] auth was given { oauth } but this IAuth provider has no OAuth support. ` +
            `Use createLitestoneAuth with { oauthProviders }, or drop the oauth block.`
          )
        }
      }

      if (services === false) return

      for (const svc of createAuthServices(auth, services)) {
        if (app.services?.has?.(svc.name!)) {
          throw new Error(
            `[auth] service '${svc.name}' is already registered by this app. ` +
            `Rename or drop auth's — auth(auth, { services: { ` +
            `${svc.name}: false } }).`
          )
        }
        app.services.register(svc)
      }
    },

    register(app: App) {

      // ── Tell the transport to read the cookie we are about to set ────
      //
      // Without this, `cookieAuth: true` set an httpOnly cookie that nothing
      // ever read back: Junction resolved `ctx.user` from `authorization` and
      // `x-api-key` only, so a cookie-only request to any protected route —
      // including this plugin's own GET /auth/me — was 401. The documented
      // mode handed you a session you could not use (FJS-002).
      //
      // Declared HERE rather than asked of the app, so cookie mode is one
      // switch. Requiring the app to also write `config.auth.cookie` would
      // mean the half-configured state reproduces exactly the bug above.
      //
      // Junction keeps the cookie off by default because a cookie travels
      // automatically and a Bearer token does not — the CSRF exposure is
      // opt-in, and turning it on installs junction's csrf() at start
      // (`FJS-D610`). `SameSite=Lax`, set in respond() below, is not enough on
      // its own: a cross-site form POST to /auth/login carries no cookie and
      // sets one (`FJS-1818`).
      //
      // `secure` is decided here once, because junction names the cookie by it:
      // `__Host-session` when Secure, in what it writes and what it reads
      // (`FJS-D1957`). The writes below leave it to the transport.
      if (cookieAuth) app.http?.setAuthCookie?.('session', { secure: process.env.NODE_ENV === 'production' })
      const sessionCookie = (): string => app.http?.authCookie ?? 'session'

      // ── A session held to enrollment (`FJS-D1008`) ───────────────────
      //
      // `requireSecondFactor` issues a real session to an account with no
      // factor, flagged on its row. Everything but `me` and the calls that END
      // the flag is refused here, in the hook rather than at the data boundary,
      // because it is a fact about the session and no row's gate can see it.
      // A service the plugin does not know is refused as well: the allowance is
      // a list of what may be reached, never of what may not.
      const accountName = services === false ? false : services.account ?? DEFAULT_SERVICE_NAMES.account
      app.hooks({
        before: {
          all: [function secondFactorRequired(ctx: ServiceContext) {
            if (!(ctx.user as SessionContext | null)?.isEnrollmentOnly) return
            if (ctx.service === accountName && ENROLLMENT_METHODS.has(ctx.method)) return
            throw new Forbidden(
              'A second factor is required before this account can do anything else -- set one up with ' +
              'setupTotp and confirmTotp.',
              { reason: 'second_factor_required' },
            )
          }],
        },
      })

      // ── GET /.well-known/oauth-authorization-server ──────────────────
      //
      // RFC 8414 puts the document at the ROOT of the issuer's origin, outside
      // `apiPrefix`, so it goes through the router and not `app.get`. A
      // connector reads it from `publicUrl`; the SPA's host answers that path
      // unless the front door proxies it (`cli/core/edge.js`).
      app.http.router.get(WELL_KNOWN_AS, (ctx: TransportContext) =>
        ctx.json(authorizationServer(app, prefix, (ctx.$raw as { $req: Request }).$req)))

      // ── GET / POST /auth/authorize ───────────────────────────────────
      //
      // A connector's sign-in (`FJS-D1934`), mounted wherever the auth can
      // serve it: the consent ticket and the code are keyed on `encryptionKey`,
      // so without one the path is not there to answer.
      if (canAuthorize(auth)) mountAuthorize(app, { auth, prefix, limiters: { login: loginLimiter, account: accountLimiter } })

      // ── POST /auth/token ─────────────────────────────────────────────
      //
      // The code and the refresh token are guessable secrets, so the login
      // throttle runs before either is read.
      if (canIssueTokens(auth)) mountToken(app, { auth, prefix, limiter: loginLimiter })

      // ── POST /auth/register ──────────────────────────────────────────
      // Plugin-level only — not on IAuth.
      // createUser + login in one step. Issues a session token.
      // Triggers email verification if the IAuth method is implemented.

      app.post(`${prefix}/register`, async (ctx: TransportContext) => {
        registerLimiter(ctx)

        const { email, password, name } = body(ctx)
        if (!email)    throw new BadRequest('email is required')
        if (!password) throw new BadRequest('password is required')

        // Where the app mails a verification the answer is the same for a held
        // address and a free one, and the account is made at the click
        // (`FJS-D1310`). Where it cannot, there is no mailbox to equalize with.
        if (auth.requestRegistration) {
          await auth.requestRegistration({ email, password, name })
          return ctx.json({ ok: true }, 202)
        }

        await auth.createUser({ email, password, name })
        const result = await auth.login(email, password, signInOrigin(ctx))

        // An account created a line ago has no second factor, so this branch is
        // unreachable — asserted rather than assumed, because the alternative is
        // a cast, and a cast here would read `undefined.userId` if a provider ever
        // enrolled a factor at registration.
        if ('challenge' in result) {
          throw new BadRequest('This provider requires a second factor on a new account')
        }

        // Trigger email verification if the IAuth implementation supports it.
        // The email is sent via the onEmailVerificationRequested callback
        // configured in createLitestoneAuth opts — not handled here.
        if (auth.requestEmailVerification) {
          await auth.requestEmailVerification(result.user.id).catch(() => {
            // Non-fatal — user is created and logged in regardless
          })
        }

        await endArrivingSession(auth, ctx, sessionCookie(), result)
        return respond(ctx, result, cookieAuth, cookieMaxAge, grade, 201)
      })

      // ── POST /auth/login ─────────────────────────────────────────────

      app.post(`${prefix}/login`, async (ctx: TransportContext) => {
        loginLimiter(ctx)

        const { email, password } = body(ctx)
        if (!email)    throw new BadRequest('email is required')
        accountLimiter(ctx)
        if (!password) throw new BadRequest('password is required')

        const result = await auth.login(email, password, signInOrigin(ctx))
        await endArrivingSession(auth, ctx, sessionCookie(), result)
        return respond(ctx, result, cookieAuth, cookieMaxAge, grade)
      })

      // ── POST /auth/login/challenge ───────────────────────────────────
      //
      // The second step, and a ROUTE for the same reason `/login` is one: it is
      // what produces a session, so it cannot be gated by holding one
      // (`FJS-D20`). Behind the same limiter as `/login` — a second factor is
      // six digits, and an attempt here costs an attacker the same as an attempt
      // there.

      app.post(`${prefix}/login/challenge`, async (ctx: TransportContext) => {
        loginLimiter(ctx)

        if (!auth.completeLogin) {
          throw new BadRequest('This auth provider does not issue login challenges')
        }

        const { challenge, code } = body(ctx)
        // Cookie mode keeps the ticket out of page JavaScript, so the body has no
        // `challenge` to carry and the cookie is the only place it exists.
        const ticket = cookieAuth ? ctx.cookies?.[CHALLENGE_COOKIE] ?? null : challenge ?? null

        if (!ticket) throw new BadRequest('challenge is required')
        if (!code)   throw new BadRequest('code is required')

        let result
        try {
          result = await auth.completeLogin(ticket, code, signInOrigin(ctx))
        } catch (err) {
          // A refusal that cannot be retried has spent the ticket, and leaving
          // the cookie in place means the next failed password login answers
          // with a stale one still in the jar. A retryable one keeps it: the
          // person is typing the next code against the same ticket.
          if (cookieAuth && (err as { retryable?: boolean })?.retryable === false) clearChallengeCookie(ctx)
          throw err
        }
        // Spent either way: the ticket is single-use.
        if (cookieAuth) clearChallengeCookie(ctx)
        await endArrivingSession(auth, ctx, sessionCookie(), result)
        return respond(ctx, result, cookieAuth, cookieMaxAge, grade)
      })

      // ── POST /auth/logout ────────────────────────────────────────────

      app.post(`${prefix}/logout`, async (ctx: TransportContext) => {
        const token = extractToken(ctx, sessionCookie())
        if (token) await auth.logout(token)
        if (cookieAuth) clearCookie(ctx)
        return ctx.json({ ok: true })
      })

      // GET /auth/me was here. It is `account.get('me')` now — a request that
      // can be refused for want of a session is a service, and as a service it
      // gets the hook pipeline, the audit trail and the WebSocket transport
      // that a hand-rolled route never had (DECISIONS.md § API design).

      // ── POST /auth/password-reset/request ────────────────────────────
      // Always returns ok — never reveals whether the email is registered.

      app.post(`${prefix}/password-reset/request`, async (ctx: TransportContext) => {
        // Before the body is read. This route answers `{ ok: true }` whether or
        // not the address exists — deliberately, against enumeration — which
        // also means nothing about hammering it looks different from use, so
        // the limiter is the only thing standing between a caller and unbounded
        // mail sent from this app's domain to an address they chose (FJS-992).
        resetLimiter(ctx)

        const { email } = body(ctx)
        if (!email) throw new BadRequest('email is required')

        if (auth.requestPasswordReset) {
          await auth.requestPasswordReset(email)
        }

        return ctx.json({ ok: true })
      })

      // ── POST /auth/password-reset/confirm ────────────────────────────

      app.post(`${prefix}/password-reset/confirm`, async (ctx: TransportContext) => {
        const { token, password } = body(ctx)
        if (!token)    throw new BadRequest('token is required')
        if (!password) throw new BadRequest('password is required')

        if (!auth.confirmPasswordReset) {
          throw new BadRequest('Password reset not supported by this auth provider')
        }

        await auth.confirmPasswordReset(token, password)
        return ctx.json({ ok: true })
      })

      // ── POST /auth/magic-link/request · /verify ──────────────────────
      //
      // Mounted only where the provider has both, which `createLitestoneAuth`
      // grants only where the app mails the link: unmounted is a 404 a screen
      // can see, where a mounted route mailing nothing is a sign-in that never
      // arrives. Verify is a POST for `/email/verify`'s reason — a mail
      // scanner's prefetch spends a GET (`FJS-D616`) — and answers what `/login`
      // does, a session or a ticket (`FJS-D888`).

      const { requestMagicLink, verifyMagicLink } = auth
      if (requestMagicLink && verifyMagicLink) {
        app.post(`${prefix}/magic-link/request`, async (ctx: TransportContext) => {
          // Before the body, for `/password-reset/request`'s reason (FJS-992).
          magicLimiter(ctx)

          const { email } = body(ctx)
          if (!email) throw new BadRequest('email is required')

          await requestMagicLink.call(auth, email)
          return ctx.json({ ok: true })
        })

        app.post(`${prefix}/magic-link/verify`, async (ctx: TransportContext) => {
          // `/login`'s limiter: a code here is six digits in front of a session.
          loginLimiter(ctx)

          const { token, email, code } = body(ctx)
          if (email && code) accountLimiter(ctx)
          let result
          if (token)              result = await verifyMagicLink.call(auth, { token }, signInOrigin(ctx))
          else if (email && code) result = await verifyMagicLink.call(auth, { email, code }, signInOrigin(ctx))
          else throw new BadRequest('token, or email and code, is required')

          await endArrivingSession(auth, ctx, sessionCookie(), result)
          return respond(ctx, result, cookieAuth, cookieMaxAge, grade)
        })
      }

      // ── POST /auth/email/verify/request ──────────────────────────────
      // Requires authentication — user must be logged in to request
      // a new verification email.

      app.post(`${prefix}/email/verify/request`, async (ctx: TransportContext) => {
        if (!ctx.user) throw new Unauthorized('Authentication required')
        verifyLimiter(ctx)

        const user = ctx.user as SessionContext
        // Inside an episode `ctx.user` is the subject, so this would mail THEM a
        // fresh token and purge the one they hold, in the operator's name and
        // with the trail naming nobody (`FJS-1854`).
        refuseDelegated(ctx, user, 'request a verification email')

        if (auth.requestEmailVerification) {
          await auth.requestEmailVerification(user.id)
        }

        return ctx.json({ ok: true })
      })

      // ── POST /auth/support/start ─────────────────────────────────────
      //
      // Support mode. A ROUTE and not a service, by `FJS-D20`'s line: it
      // changes who this session resolves to, which is the one thing a service
      // cannot do to itself.
      //
      // **Default refuse.** `canStartSupport` is a Guard (`FJS-D06`) — it
      // answers allow/deny and may not shape the call — and an app that has not
      // written one gets a 403 naming the option. Impersonation is not
      // something to acquire by upgrading a dependency.
      //
      // The guard is handed the OPERATOR, so a start from inside an episode is
      // refused HERE, before the guard and before the subject is looked up:
      // while an episode is live `ctx.user` is the subject, so an app grading
      // it would be asked whether the person being helped may impersonate, and
      // a 404 for the next subject would answer whether an account exists to a
      // call that was going to be refused anyway (`FJS-1851`).

      app.post(`${prefix}/support/start`, async (ctx: TransportContext) => {
        if (!ctx.user) throw new Unauthorized('Authentication required')
        if (!auth.startSupport) throw new BadRequest('Support sessions are not supported by this auth provider')

        const operator = ctx.user as SessionContext
        if (operator.support) throw new SupportEpisodeError('Already in a support session — end it before starting another')
        // A route is outside the hook above, and an episode would swap the held
        // session for the subject's, whose enrollment methods act on the subject.
        if (operator.isEnrollmentOnly) throw new Forbidden('A second factor is required before this account can do anything else', { reason: 'second_factor_required' })
        const { subjectId, reason, ttl } = body(ctx) as { subjectId?: string; reason?: string; ttl?: string }
        if (!subjectId) throw new BadRequest('subjectId is required')
        if (typeof reason !== 'string' || !reason.trim()) throw new BadRequest('reason is required')
        if (subjectId === operator.id) throw new BadRequest('Cannot start a support session against yourself')

        if (!canStartSupport)
          throw new Forbidden('Support sessions are not enabled — the app must supply canStartSupport')
        if (!(await canStartSupport({ operator, subjectId, reason })))
          throw new Forbidden('Not permitted to start a support session for this user')

        // The ceiling is the subject's, so a subject above the operator makes
        // the episode a way UP — the one shape where support mode is god mode
        // with a reason attached. The guard answers who may; this is auth's
        // floor under it, the way `account-recovery` states SYSADMIN, and like
        // it the numbers are the app's and a non-number refuses (`FJS-1559`).
        const standingLevel = services === false ? undefined : (asPrincipal(services.standingLevel) ?? asPrincipal(services.level))
        if (!standingLevel || !auth.sessionFor)
          throw new Forbidden('Support sessions need the app\'s level resolver — pass services: { standingLevel } or services: { level } to auth')
        const subject = await auth.sessionFor(subjectId)
        if (!subject) throw new NotFound(`No user '${subjectId}'`)
        const mine = standingLevel(operator), theirs = standingLevel(subject)
        if (!Number.isFinite(mine) || !Number.isFinite(theirs) || !(theirs <= mine))
          throw new Forbidden('That account stands above yours — acting as it would raise your standing')

        const token = extractToken(ctx, sessionCookie())
        if (!token) throw new Unauthorized('Authentication required')

        // The episode lands on the session that was graded, never on a cookie
        // that rode along beside another credential.
        if ((await auth.verifySession(token))?.sessionId !== operator.sessionId)
          throw new Unauthorized('A support session starts from the operator\'s own session')

        const { endsAt } = await auth.startSupport(token, subjectId, reason, ttl)
        // Both edges close this session's sockets, for the reason django-hijack
        // flushes the session on both: a socket resolved its principal at
        // upgrade and is handed it for every frame after, so without this the
        // operator's open tabs go on acting as whoever they were before the
        // change — as themselves after a start, and as the SUBJECT after an
        // end, which is the episode outliving itself.
        closeSockets(app, operator.sessionId, 'support session started')
        return ctx.json({ ok: true, subjectId, endsAt })
      })

      // ── POST /auth/support/end ───────────────────────────────────────
      //
      // Takes the TOKEN and not `ctx.user`, which during an episode is the
      // subject — ending one by naming who you are acting as would be asking
      // the wrong principal. No guard: getting out is never refused.

      app.post(`${prefix}/support/end`, async (ctx: TransportContext) => {
        const token = extractToken(ctx, sessionCookie())
        if (!token) throw new Unauthorized('Authentication required')
        if (!auth.endSupport) throw new BadRequest('Support sessions are not supported by this auth provider')

        // The operator's own session, which is what holds the sockets. Not
        // `support.episodeId`: that is gone once the episode has run out, and a
        // socket opened in it still resolves as the subject.
        const operatorSession = (ctx.user as SessionContext | null)?.sessionId

        const { ended } = await auth.endSupport(token)
        if (ended) closeSockets(app, operatorSession, 'support session ended')
        return ctx.json({ ok: true, ended })
      })

      // ── POST /auth/email/verify ──────────────────────────────────────
      // A POST, because it spends a single-use token: the mailed link lands on
      // a web page (`FJS-D616`) and that page posts the token. A GET that
      // spent it would be burned by a mail scanner's prefetch before the
      // person clicked, and answering a SessionContext to whoever fetched it.

      app.post(`${prefix}/email/verify`, async (ctx: TransportContext) => {
        const { token } = body(ctx)
        if (!token) throw new BadRequest('token is required')

        if (!auth.verifyEmail) {
          throw new BadRequest('Email verification not supported by this auth provider')
        }

        // A registration's click signs in (`FJS-D1310`) and answers what
        // `/login` does. Confirming an address an account already has signs
        // nobody in. A confirmed CHANGE of address ends every other session of
        // the account (`FJS-D1208`) and keeps the one that posted the click.
        const arrived  = extractToken(ctx, sessionCookie())
        const clicking = arrived ? (await auth.verifySession(arrived))?.sessionId : undefined
        const verified = await auth.verifyEmail(token, { ...(clicking ? { keepSessionId: clicking } : {}), from: signInOrigin(ctx) })
        if (!('signedIn' in verified)) return ctx.json({ ok: true })
        await endArrivingSession(auth, ctx, sessionCookie(), verified.signedIn)
        return respond(ctx, verified.signedIn, cookieAuth, cookieMaxAge, grade)
      })

      // ── GET /auth/oauth ──────────────────────────────────────────────
      //
      // What a sign-in screen has to know before it can draw anything: which
      // providers this app is actually configured for. Mounted whether or not
      // `oauth` is configured, and answering `[]` when it is not, because *this
      // app has no providers* is a real answer and a 404 is not one a screen
      // can render — a client that had to treat "not found" as "none" could not
      // tell it apart from a wrong prefix.
      //
      // Unauthenticated, because the page that asks has no session by
      // definition, and not secret: the same names are on the sign-in page of
      // every site that offers one.

      app.get(oauthPath, async (ctx: TransportContext) =>
        ctx.json({ providers: oauth ? (oauthAuth.oauthProviderNames?.() ?? []) : [] })
      )

      // ── The OAuth pair ───────────────────────────────────────────────
      //
      // Not like the seven above, and the difference is the caller: those
      // answer JSON to a `fetch()`, and these are BROWSER NAVIGATIONS — a link
      // somebody clicks, and a redirect the provider sends their address bar
      // to. So both answer 302s, and a refusal has to be a redirect as well. A
      // 400 with a JSON body would leave a person who clicked *Deny* at Google
      // looking at `{"error":...}` in their URL bar.
      //
      // `{provider}`, not `:provider` — junction's raw routes take braces, and
      // a colon registers as a LITERAL segment which then 404s forever.

      if (oauth) {

        // A grant flow (FJS-D1313) is started from the app's own route, after
        // a service has graded the caller against the row, and ends at the
        // callback below, so the URI and the cookie's Path are this plugin's
        // to answer (FJS-D2317). The route answers `authorizeUrl` to a fetch
        // and the page navigates: a navigation to the route carries no bearer.
        app.own('oauth', {
          async beginGrant(ctx, provider, args) {
            if (!oauthAuth.oauthBegin) throw new Error('[auth] this IAuth has no OAuth flow engine, so no grant can start')
            const { authorizeUrl, state, expiresAt } = await oauthAuth.oauthBegin(provider, {
              redirectUri: callbackUri(app, prefix, provider),
              grant:       args.grant,
              initiator:   args.initiator ?? null,
              returnTo:    args.returnTo ?? null,
              extra:       args.extra,
            })
            setStateCookie(ctx, app, prefix, provider, state, expiresAt)
            return { authorizeUrl }
          },
        } satisfies AppOAuth)

        app.get(`${oauthPath}/{provider}`, async (ctx: TransportContext) => {
          oauthLimiter(ctx)
          const provider = String(ctx.route?.provider ?? '')

          if (!oauthAuth.oauthBegin) return oauthFailure(ctx, oauth, 'unavailable')

          try {
            // `?link=` is the mailed oauthLink invitation. The visit only
            // starts a flow, so a scanner prefetching the mail spends nothing.
            const { authorizeUrl, state, expiresAt } = await oauthAuth.oauthBegin(provider, {
              redirectUri: callbackUri(app, prefix, provider),
              returnTo:    ctx.query?.returnTo ? String(ctx.query.returnTo) : null,
              link:        ctx.query?.link     ? String(ctx.query.link)     : null,
            })

            setStateCookie(ctx, app, prefix, provider, state, expiresAt)
            return ctx.redirect!(authorizeUrl)
          } catch (err) {
            reportOAuthFault('begin', provider, err)
            return oauthFailure(ctx, oauth, 'unavailable')
          }
        })

        app.get(`${oauthPath}/{provider}/callback`, async (ctx: TransportContext) => {
          const provider = String(ctx.route?.provider ?? '')
          const state    = ctx.query?.state ? String(ctx.query.state) : ''
          const code     = ctx.query?.code  ? String(ctx.query.code)  : ''

          // However this ends, the flow is over: the cookie is single use, and
          // leaving it set means the next visit carries a state with no row.
          // Only for a provider the app configured: the begin route set it on
          // that path alone, and the segment here is whatever the URL said --
          // `%3B` would end the Path attribute and start one of the sender's.
          const configured = [
            ...(oauthAuth.oauthProviderNames?.() ?? []),
            ...(oauthAuth.oauthProviderNames?.('grant') ?? []),
          ]
          if (configured.includes(provider)) {
            ctx.setCookie?.(OAUTH_STATE_COOKIE, '', { maxAge: 0, path: callbackPath(app, prefix, provider) })
          }

          // The person clicked Deny, or the provider refused. Not an error on
          // our side, and the most common non-happy path there is.
          if (ctx.query?.error)         return oauthFailure(ctx, oauth, 'denied')
          if (!code || !state)          return oauthFailure(ctx, oauth, 'state')
          if (!oauthAuth.oauthCallback) return oauthFailure(ctx, oauth, 'unavailable')

          let identity, tokens, returnTo, link, grant, initiator
          try {
            const done = await oauthAuth.oauthCallback(provider, {
              code,
              state,
              cookieState: ctx.cookies?.[OAUTH_STATE_COOKIE] ?? null,
              redirectUri: callbackUri(app, prefix, provider),
            })
            ;({ identity, tokens, returnTo, link } = done)
            grant     = done.grant ?? null
            initiator = done.initiator ?? null
          } catch (err) {  // any fault, a defect included, is reported and answered as one refusal
            reportOAuthFault('callback', provider, err)
            // One code for every refusal, deliberately. Which one it was is in
            // the audit trail; telling the browser whether a state existed, or
            // whether an exchange failed, is an oracle handed to whoever can
            // reach the URL.
            return oauthFailure(ctx, oauth, 'state')
          }

          // A grant flow connects an account to the app's row and signs nobody
          // in, so it ends here and never reaches `oauthResolve` (FJS-D1313).
          if (grant) {
            if (!oauthAuth.oauthGrant) return oauthFailure(ctx, oauth, 'unavailable')
            try {
              await oauthAuth.oauthGrant(provider, { tokens, identity, grant, initiator })
            } catch (err) {  // reported, then answered as one refusal
              reportOAuthFault('grant', provider, err)
              return oauthFailure(ctx, oauth, 'exchange')
            }
            return ctx.redirect!(returnTo ?? '/')
          }

          // Only a grant provider may answer no identity, and a sign-in keys on it.
          if (!identity) return oauthFailure(ctx, oauth, 'exchange')

          // A flow the mailed link started ends at the link and nowhere else:
          // an identity that is not the invitation's must not fall through to
          // an ordinary sign-in on the holder's browser.
          if (link) {
            if (!oauthAuth.confirmOAuthLink) return oauthFailure(ctx, oauth, 'unavailable')
            let issued
            try {
              issued = await oauthAuth.confirmOAuthLink(link, provider, identity, signInOrigin(ctx))
            } catch (err) {  // reported, then answered as one refusal
              reportOAuthFault('link', provider, err)
              return oauthFailure(ctx, oauth, 'state')
            }
            if (!('token' in issued)) return oauthCodeRequired(ctx, oauth, issued, returnTo)
            if (cookieAuth && typeof ctx.setCookie === 'function') {
              await endArrivingSession(auth, ctx, sessionCookie(), issued)
              clearChallengeCookie(ctx)
              ctx.setCookie('session', issued.token, {
                httpOnly: true,
                sameSite: 'lax',
                maxAge:   cookieMaxAge,
              })
            }
            return ctx.redirect!(returnTo ?? '/')
          }

          if (!oauthAuth.oauthResolve) return oauthFailure(ctx, oauth, 'unavailable')

          let resolved
          try {
            resolved = await oauthAuth.oauthResolve(provider, identity, signInOrigin(ctx))
          } catch (err) {  // reported, then answered as one refusal
            reportOAuthFault('resolve', provider, err)
            return oauthFailure(ctx, oauth, 'exchange')
          }

          // Nobody has proved this address, so a link went to it. The same
          // code whether or not an account holds it, so it tells the caller
          // nothing about which addresses exist.
          if (resolved.outcome === 'proof-required') {
            return oauthFailure(ctx, oauth, 'link_required')
          }
          if (resolved.outcome === 'code-required') return oauthCodeRequired(ctx, oauth, resolved, returnTo)

          // The same cookie every other route in this plugin sets, through the
          // same options — this is a sign-in and there is no second kind.
          if (cookieAuth && typeof ctx.setCookie === 'function') {
            await endArrivingSession(auth, ctx, sessionCookie(), resolved)
            // Unconditionally: the ticket is SameSite=Strict, so this navigation
            // does not carry it and reading for it finds nothing.
            clearChallengeCookie(ctx)
            ctx.setCookie('session', resolved.token, {
              httpOnly: true,
              sameSite: 'lax',
              maxAge:   cookieMaxAge,
            })
          }

          // `returnTo` was checked against the app's allow-list when the flow
          // STARTED and written down only if it passed, so there is nothing
          // left to decide here.
          return ctx.redirect!(returnTo ?? '/')
        })
      }

    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

// `ctx.body` is `unknown` — it is whatever a caller posted, and these routes are
// upstream of every validator the app has. One reader, so the assertion that it
// is shaped like this is written once rather than at each of the four handlers.
//
// It CHECKS rather than asserts, because these routes have no validator in front
// of them: a service gets `autoValidate` off the model's JSON Schema, and a raw
// route by definition does not. `{ "email": { "contains": "@" } }` was reaching
// `sys.user.findFirst({ where: { email } })` as a Litestone where-operator, so
// the address became a FILTER — with a correct password it signed the caller in
// as the first matching row, and `startsWith` walked the user table without
// knowing a single address (FJS-296).
//
// So a declared field is a string or the request is a 400 naming it, and a key
// not declared here does not travel. Presence is still each handler's own
// question — this one only answers what KIND of thing arrived.
const BODY_FIELDS = ['email', 'password', 'name', 'token', 'subjectId', 'reason', 'ttl', 'challenge', 'code'] as const

interface AuthBody {
  email?:    string
  password?: string
  name?:     string
  token?:    string
  // Support mode. A key that is not declared here does not travel, so a route
  // added without adding its fields reads its whole payload as absent.
  subjectId?: string
  reason?:    string
  ttl?:       string
  // The second step. `challenge` is absent in cookie mode, where the ticket
  // rides an httpOnly cookie instead — see CHALLENGE_COOKIE.
  challenge?: string
  code?:      string
}

function body(ctx: TransportContext): AuthBody {
  const raw = ctx.body
  if (raw === null || raw === undefined) return {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BadRequest('body must be a JSON object')
  }

  const out: AuthBody = {}
  for (const key of BODY_FIELDS) {
    const value = (raw as Record<string, unknown>)[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') throw new BadRequest(`${key} must be a string`)
    out[key] = value
  }
  return out
}

function respond(
  ctx:         TransportContext,
  data:        unknown,
  cookieAuth:  boolean,
  cookieMaxAge: number,
  grade:       (user: SessionContext) => SessionContext,
  status = 200
): Response {
  let payload = data as { token?: string; challenge?: string; expiresAt?: string; user?: SessionContext } | null

  // A session leaves graded, the same shape `account.get('me')` answers, so
  // the browser has `level` with the token and need not ask again.
  if (payload?.user) payload = { ...payload, user: grade(payload.user) }
  data = payload

  // A half-finished login: in cookie mode the ticket leaves the body for
  // `setChallengeCookie`, as the token leaves it for the session cookie.
  if (payload?.challenge && typeof payload.token !== 'string') {
    if (cookieAuth && typeof ctx.setCookie === 'function') {
      setChallengeCookie(ctx, payload.challenge, String(payload.expiresAt))
      const { challenge: _c, ...withoutTicket } = payload
      return ctx.json(withoutTicket, status)
    }
    return ctx.json(data, status)
  }

  // Cookie mode puts the token in an httpOnly cookie INSTEAD of the body —
  // that is what AuthPluginOptions.cookieAuth documents, and the whole point
  // of httpOnly is that page JavaScript cannot read the token. Returning it
  // in the body as well handed it straight back, defeating the opt-in.
  //
  // Only strip it when the cookie was actually set: if a transport has no
  // setCookie, stripping would leave the caller with no token at all.
  if (cookieAuth && payload?.token && typeof ctx.setCookie === 'function') {
    // A session supersedes any half-finished login: the ticket stands in for
    // the password, and a full login that follows one leaves it in the jar
    // until it lapses (`FJS-1855`). Only when the jar had one, and before the
    // session cookie, because a reader that keeps one Set-Cookie keeps the last.
    if (ctx.cookies?.[CHALLENGE_COOKIE]) clearChallengeCookie(ctx)
    ctx.setCookie('session', payload.token, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge:   cookieMaxAge,
    })
    const { token: _token, ...withoutToken } = payload
    return ctx.json(withoutToken, status)
  }

  return ctx.json(data, status)
}

// The optional chains stay although `headers`, `cookies` and `setCookie` are all
// required on a TransportContext: these run against whatever the transport in
// front of them built, and a hand-made context in a test has never had to be a
// whole one.
/**
 * Close every socket this session holds, where the app has channels at all.
 *
 * Silent where it does not: `app.channels` is present only after
 * `app.configure(channels(...))`, and an app with no live layer has nothing to
 * close. Answering nothing is correct there — this is not a probe.
 */
function closeSockets(app: { channels?: { disconnectSession?: (id: string, reason?: string) => number } },
                      sessionId: string | undefined, reason: string): void {
  if (!sessionId || !('channels' in app)) return
  app.channels?.disconnectSession?.(sessionId, reason)
}

// The cookie as the transport names it, `__Host-session` when Secure
// (`FJS-D1957`); `session` where no transport took cookie mode.
// What the Session row records about where it came from. `ctx.ip` is the
// proxied visitor only where the app trusts its proxy; behind an untrusted one
// it is the proxy, which is still the truth about the socket.
function signInOrigin(ctx: TransportContext): SignInOrigin {
  const userAgent = ctx.headers?.['user-agent']
  return {
    ...(ctx.ip    ? { ipAddress: ctx.ip } : {}),
    ...(userAgent ? { userAgent }         : {}),
  }
}

function extractToken(ctx: TransportContext, cookie: string): string | null {
  const header = ctx.headers?.authorization ?? ''
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  // The transport takes a session token in this header too. An API key there is
  // not a session, and must not hide the cookie that is.
  const key = ctx.headers?.['x-api-key']
  if (key && !key.startsWith(API_KEY_PREFIX)) return key
  return ctx.cookies?.[cookie] ?? null
}

/**
 * A login ends the session its request arrived with, so a token planted or
 * stolen before the sign-in does not outlive it (ASVS V7.2.4, `FJS-3196`).
 * A half-finished login (`challenge`) issued no session and ends nothing.
 * A token that names no live session is not an error: the person is signing in.
 */
async function endArrivingSession(auth: IAuth, ctx: TransportContext, cookie: string, result: unknown): Promise<void> {
  const issued = (result as { token?: unknown } | null)?.token
  if (typeof issued !== 'string') return
  const arrived = extractToken(ctx, cookie)
  if (!arrived || arrived === issued) return
  // The new session exists by now, so an `onLogout` that throws keeps the old
  // session and cannot refuse the sign-in.
  try { await auth.logout(arrived) }
  catch (err) { console.error('[auth] the session a sign-in arrived with was not ended:', err) }
}

function clearCookie(ctx: TransportContext): void {
  ctx.setCookie?.('session', '', { maxAge: 0 })
}

// ─── OAuth helpers ────────────────────────────────────────────────────────

const WELL_KNOWN_AS = '/.well-known/oauth-authorization-server'

/**
 * RFC 8414's document. `issuer` is the origin alone, the one string the
 * protected-resource document names in `authorization_servers` (`FJS-D1946`);
 * a client compares the two and refuses a mismatch. The endpoints are named
 * ahead of their routes. Paths are built at request time, because `apiPrefix`
 * can move after `register()` (`FJS-3072`). Only the OIDC form is withheld:
 * its schema demands a JWKS and ID-token fields this server does not have.
 */
function authorizationServer(app: App, prefix: string, request: Request) {
  const origin = app.config.publicUrl ?? new URL(request.url).origin
  const base   = `${origin}${normalizePrefix((app as { config?: { apiPrefix?: string } }).config?.apiPrefix)}${prefix}`
  return {
    issuer:                                origin,
    authorization_endpoint:                `${base}/authorize`,
    token_endpoint:                        `${base}/token`,
    response_types_supported:              ['code'],
    grant_types_supported:                 ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported:      ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
  }
}

/**
 * The redirect URI, exactly as the provider has it on file.
 *
 * Built from `app.config.apiPrefix` at REQUEST time rather than closed over at
 * registration, because a plugin's `register()` runs synchronously inside
 * `configure()` and `junction.config.js` is not loaded until the `load-config`
 * start phase — so a value read at registration is the config as it was BEFORE
 * the file (`FJS-431`). An apiPrefix that arrives from the config file would
 * move the route and leave this string pointing at the old one, and a provider
 * matches it as an exact string.
 */
function callbackPath(app: App, prefix: string, provider: string): string {
  const apiPrefix = normalizePrefix((app as { config?: { apiPrefix?: string } }).config?.apiPrefix)
  return `${apiPrefix}${prefix}/oauth/${provider}/callback`
}

function callbackUri(app: App, prefix: string, provider: string): string {
  // String concatenation and not `new URL(...).pathname`: the boot check asks
  // this for the literal `{provider}`, and URL percent-encodes the braces.
  return `${app.config.publicUrl}${callbackPath(app, prefix, provider)}`
}

/**
 * The browser half of the state. A flow record found by the state value ALONE
 * is login CSRF: an attacker starts a flow, keeps their own code and state, and
 * hands the callback URL to somebody else, who is then signed in as the
 * attacker in their own browser.
 *
 * `lax`, never `strict`: the callback is a cross-site top-level GET navigation
 * from the provider and `strict` withholds the cookie on exactly that.
 *
 * The Path is callbackPath, apiPrefix included: a cookie Path is matched
 * against the URL the browser requests, and scoped anywhere else the cookie is
 * never sent to the callback, so every flow fails the state check the same way
 * a real attack does.
 */
function setStateCookie(ctx: TransportContext, app: App, prefix: string, provider: string, state: string, expiresAt: string): void {
  ctx.setCookie?.(OAUTH_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: 'lax',
    secure:   process.env.NODE_ENV === 'production',
    maxAge:   Math.max(1, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000)),
    path:     callbackPath(app, prefix, provider),
  })
}

// The browser gets one coarse code either way, so a server fault (a missing
// column, a dead database) would otherwise read as an unconfigured provider or
// a forged state. A refusal of the request carries a status under 500
// (errors.ts) and is not logged: it is the caller's, and the audit trail's.
function reportOAuthFault(step: string, provider: string, err: unknown): void {
  const status = (err as { status?: unknown })?.status
  if (typeof status === 'number' && status < 500) return
  console.error(`[auth] OAuth ${step} for '${provider}' failed on the server:`, err)
}

/**
 * Send the browser somewhere it can render a message.
 *
 * The code is coarse on purpose and is never the provider's own text, which is
 * attacker-influenced and headed for a screen.
 */
function oauthFailure(
  ctx:    TransportContext,
  oauth:  { errorRedirect?: string },
  code:   'denied' | 'state' | 'exchange' | 'unavailable' | 'link_required' | 'code_required',
  extra:  Record<string, string> = {},
): Response {
  const target = oauth.errorRedirect ?? '/'
  const join   = target.includes('?') ? '&' : '?'
  const query  = new URLSearchParams({ oauth_error: code, ...extra })
  return ctx.redirect!(`${target}${join}${query}`)
}

// The provider proved the first factor and the account owes its code
// (FJS-D915). A redirect has no body to carry login()'s challenge, so the ticket
// goes where login's goes in cookie mode and the expiry rides the URL, which is
// what the page renders its code box from (sierra's `awaitingCode`).
function oauthCodeRequired(
  ctx:    TransportContext,
  oauth:  { errorRedirect?: string },
  owed:   { challenge: string; expiresAt: string },
  returnTo: string | null,
): Response {
  setChallengeCookie(ctx, owed.challenge, owed.expiresAt)
  return oauthFailure(ctx, oauth, 'code_required', { oauth_expires: owed.expiresAt, ...(returnTo ? { returnTo } : {}) })
}

// A half-finished login. The ticket stands in for the password for as long as
// it lives, so in cookie mode it goes where the token goes and for the same
// reason — httpOnly, out of reach of page JavaScript. `sameSite: 'strict'`
// rather than 'lax': the step that spends it is a same-site POST. A browser
// still stores it from the OAuth callback, a cross-site top-level navigation.
function setChallengeCookie(ctx: TransportContext, challenge: string, expiresAt: string): void {
  ctx.setCookie?.(CHALLENGE_COOKIE, challenge, {
    httpOnly: true,
    sameSite: 'strict',
    secure:   process.env.NODE_ENV === 'production',
    path:     '/',
    // Seconds, from the expiry the provider already decided. Deriving it here
    // from a config value would be a second answer to how long a ticket lives.
    maxAge:   Math.max(1, Math.ceil((new Date(expiresAt).getTime() - Date.now()) / 1000)),
  })
}

// The same Path the set used, or the browser keeps the one it has.
function clearChallengeCookie(ctx: TransportContext): void {
  ctx.setCookie?.(CHALLENGE_COOKIE, '', { maxAge: 0, path: '/' })
}
