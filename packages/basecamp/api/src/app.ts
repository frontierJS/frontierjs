// api/src/app.ts
// Basecamp application bootstrap — the construction site.
//
// It BUILDS an app and never starts one; api/index.ts is the entry that calls
// start(). `junction app` and `junction jobs` import this file to describe
// the app, and a describe that binds a port fights the dev server (`FJS-D128`).

import {
  createApp,
  createLogger,
  channels,
  health,
  membershipClaim,
  Forbidden,
  Conflict,
  BadRequest,
  BadGateway,
  Unauthorized,
  Unprocessable,
} from '@frontierjs/junction'
import { metrics } from '@frontierjs/junction/metrics'
import { devtools } from '@frontierjs/junction/devtools'
import { mail as mailPlugin } from '@frontierjs/junction/mail'
import { rmSync } from 'node:fs'

import { conduit }           from '@frontierjs/conduit'
import { createSQLiteStore } from '@frontierjs/conduit/stores/sqlite'
import { caravan }     from '@frontierjs/caravan'
import { orion, DEFAULT_SERVICE_NAMES } from '@frontierjs/orion'
import { mcp }         from '@frontierjs/mcp'

import { env }                       from './core/env.ts'
import { buildProviders }            from './providers/index.ts'
import { machineStream }             from './plugins/machine-stream.ts'
import { appArchiveUpload }          from './plugins/app-archive-upload.ts'
import { appCrash }                  from './plugins/app-crash.ts'
import { appArchivePull }            from './plugins/app-archive-pull.ts'
import { studioRelay }               from './plugins/studio-relay.ts'
import { bucketFromEnv, fetchHubArchive, listHubArchives, readBucket, receiveUpload, restoreStaged, restoreState, scratchTarball, stageHubArchive } from './domain/backup/hub-restore.ts'
import { LEVELS }                                from '@frontierjs/litestone'
import { apply, copyBeforeMigrating }            from '@frontierjs/litestone/migrations'
import type { WriteEvent }                       from '@frontierjs/litestone'
import { createLitestoneAuth, auth as authPlugin, defineProvider } from '@frontierjs/auth'
import { ssoFromEnv }                            from './core/sso-env.ts'
import { createBasecampDb, jobsDatabasePath, SCHEMA_PATH } from './core/db.ts'
import { openSqlite }                    from './core/sqlite.ts'
import { migrateBesideMain }             from './core/migrate.ts'
import { createSecretResolver, hubSigningKeys } from './core/credentials.ts'
import { createConduitMailer, mailProvider, MAIL_TARGET } from './core/mailer.ts'
import { registerPushReceivers } from './plugins/git-push.ts'
import { dependencyTargets }  from './core/dependencies.ts'
import { accountMail }         from './core/account-mail.ts'
import { basecampSiteDrafts }   from './domain/site/site-drafts.ts'
import { registerAllAccounts, retireUnreachableOutposts } from './providers/compute/accounts.ts'
import { registerAllDestinations } from './providers/storage/index.ts'
import { S3_SIGNER, s3Signer }    from '@frontierjs/conduit-s3'
import { enrollTokenMatches, installScript, isCertificate, isSigningPublicKey } from './providers/compute/enrollment.ts'
import { notifications, ntfy } from '@frontierjs/notifications'
import { resolvePush, PUBLIC_NTFY } from './push.ts'
import { peerCredential, outpostCredential, outpostScope, workspaceOrKeys } from './core/hooks.ts'
import { auditPlugin }           from '@frontierjs/junction/audit'
import { grantsFor } from './core/capabilities.ts'
import { basecampSessionFields, ownerOwesSecondFactor, refuseSuspendedLogin, refuseSuspended, refuseUninvited } from './core/session-auth.ts'
import { agentGuard, apiKeyGuard, apiKeyUsage, narrowForAgent } from './domain/api-key/scopes.ts'
import { slugify }                        from './core/resource.ts'
import { basecampGateLevel, roleForLevel, SYSTEM, workspaceClaim } from './core/gate.ts'
import { basecampNodes }                  from './plugins/automations.ts'
import { restoreSchedules }          from './domain/job/job-schedule.ts'
import { isSweepFresh }              from './domain/monitor/sweep-heartbeat.ts'
import { sweepStuckReleases }        from './domain/release/release-record.ts'
import restoreReconcile              from './jobs/restore-reconcile.job.ts'
import { pushAppsOn }                from './jobs/domain-dns.job.ts'
import { syncReplicasOn }            from './jobs/replicate-sync.job.ts'
import { MAX_UPLOAD_BYTES }          from './jobs/backup-run.job.ts'
import { workspaceChannelName, workspaceIdFromChannel, notificationChannelName } from './core/channels.ts'

import type { App }         from '@frontierjs/junction'

/**
 * Build the app.
 *
 * `db` and `dbPath` exist for ONE caller and it is not production: the Testing
 * realm. `@frontierjs/testing` mounts this app over the environment's own
 * Litestone client so that a service test travels the whole request path —
 * principal → SessionContext → sessionGateLevel → toDataPrincipal → the scoped
 * client — instead of stopping at the Data boundary. Handing it a second client
 * on the same file would work and would be wrong: `arrange` writes and
 * `announced()` would then be looking at different connections.
 *
 * `sso` is the same: the variables sign-in providers are read from, so a test
 * turns one on without touching the process environment.
 *
 * All default to what production does, so the entry point calls this with no
 * arguments and nothing about it changes.
 */
export async function buildBasecampApp(
  opts: { db?: unknown; dbPath?: string; sso?: Record<string, string | undefined> } = {},
): Promise<App> {

  // ── Logger ──────────────────────────────────────────────────────────
  const logger = createLogger({
    level:  env.NODE_ENV === 'development' ? 'debug' : 'info',
    format: env.NODE_ENV === 'development' ? 'pretty' : 'json',
    ns:     'basecamp',
  })

  // ── Database ─────────────────────────────────────────────────────────
  // Two handles on ONE SQLite file, each for what it is good at:
  //
  //   rawDb    — the raw bun:sqlite handle (`core/sqlite.ts`). Runs the
  //              migrations and goes to Conduit's store, the health check and
  //              `app.sqlite`, all of which want a Database, not an ORM.
  //   db       — the Litestone client. THE Data boundary: every service,
  //              job and bootstrap path reads and writes through it. It is
  //              what createApp is given, so `app.db` IS this — typed by the
  //              `AppDb` augmentation in basecamp.types.ts rather than by a
  //              second claimed name for the same object (`FJS-532`).
  //
  // Migrations run first, so the Litestone client opens a database whose
  // tables already exist.
  //
  // Applied by LITESTONE's runner, the one migration runner (`FJS-D641`).
  // What a second one got wrong, learned the hard way (FJS-193):
  //
  //   · Migrations live per DATABASE — `db/migrations/main/` — because the
  //     schema declares `database main`. junction's runner globs one level and
  //     is blind to the subdirectory.
  //   · It answers "nothing to do" for a directory it cannot read, so a boot
  //     against a fresh database created no tables and said nothing; the app
  //     then answered `no such table: workspace` on the first request.
  //     Litestone's `apply` separates *no files* from *no files MATCHED*.
  //
  // SQL only here: a JS migration is handed a Litestone client, and the client
  // is built below — against the database these migrations create.
  const migrationsDir = new URL('../../db/migrations/main', import.meta.url).pathname
  // One path for this app's databases, not one per subsystem: the queue's file
  // is derived from it, so a test that redirects the main database and leaves
  // the queue behind would write jobs into the developer's own.
  const dbPath        = opts.dbPath ?? env.DATABASE_URL
  // An archive `/setup` staged is swapped in before anything opens the files it
  // replaces. An injected client already holds them, so it is never swapped under.
  const restored      = opts.db ? null : await restoreStaged(dbPath, logger)
  const rawDb         = openSqlite(dbPath)
  copyBeforeMigrating(rawDb, dbPath, migrationsDir, logger)
  const migrated      = await apply(rawDb, migrationsDir)
  if (migrated.unmatched || migrated.error)
    throw new Error(`[basecamp] ${migrated.message ?? migrated.error} — db/migrations/main`)
  // An injected client has its own trail open, and the declared path here would
  // be the developer's.
  if (!opts.db) await migrateBesideMain(SCHEMA_PATH, new URL('../../db/migrations', import.meta.url).pathname, logger)

  // eslint-disable-next-line -- the injected client is the env's, already typed there
  const db    = (opts.db as Awaited<ReturnType<typeof createBasecampDb>>) ?? await createBasecampDb()

  // ── Auth ─────────────────────────────────────────────────────────────
  // @frontierjs/auth over the Litestone client. It reaches db.user,
  // db.credential, db.session, db.verification and db.oauthFlow through
  // asSystem(), so those names are load-bearing.
  //
  // Four of the five are the package's own models, imported by db/schema.lite
  // and adjusted with `extend model` — this app adds the relation back to its
  // User, @@trail(audit) and @@tenant(none), and owns none of the columns. `User`
  // is the one it does own and declares.
  //
  // `sessionFields` is how this app's OWN User columns reach the session.
  // auth owns the model and knows nothing about `isSystemAdmin`, `status` or
  // `kind`; without this seam the only way to read one per request is to fetch
  // the user again after auth already has. See core/session-auth.ts.
  //
  // Team sign-in: cookie mode and the OAuth block turn on together, exactly
  // when one provider is configured (`FJS-D670`). The callback is a browser
  // redirect and can only hand back a cookie, so a fleet that sets a provider
  // gives up Bearer login; web/config reads the same list for its twin.
  const sso = ssoFromEnv(opts.sso ?? env)
  let built: App | null = null
  const auth = refuseSuspendedLogin(createLitestoneAuth(db, {
    oauthProviders: Object.fromEntries(sso.map(p => [p.name, defineProvider({ name: p.name, preset: p.preset, ...p.opts })])),
    // '/' covers every same-origin path, which is what `?next=` on the login
    // screen already confines itself to.
    oauthReturnToAllow: ['/'],
    encryptionKey: env.ENCRYPTION_KEY,
    sessionTtl:    `${env.SESSION_TTL_HOURS} hours`,
    // An owner with no authenticator signs in to a session held to enrollment
    // rather than being refused: a refusal would leave them no way to set one up.
    requireSecondFactor: ownerOwesSecondFactor(db),
    onRegistered:  refuseUninvited,
    sessionFields: basecampSessionFields,
    totpIssuer:    'Basecamp',
    ...accountMail(() => built, logger),
  }), db)

  // ── Config ───────────────────────────────────────────────────────────
  // Load config but clear database.url — we own the DB, not the framework.
  const { loadConfig, defaultConfig } = await import('@frontierjs/junction')
  // Resolved off THIS FILE rather than the CWD, because a deploy starts the app
  // from the image root and a drive starts it from the package. One `..`: this
  // file is api/src/app.ts, so the surface's config/ is one level up.
  //
  // The catch is why this has to be right rather than merely close. An absent
  // directory resolves to defaultConfig in silence — which is FJS-430, where
  // this app read a config/ that did not exist for its whole life and ran with
  // CORS '*' for everyone while looking configured.
  const loadedConfig = await loadConfig(
    new URL('../config', import.meta.url).pathname
  ).catch(() => defaultConfig)

  const siteEditor  = basecampSiteDrafts(() => built!)
  const corsOrigins = env.CORS_ORIGINS?.split(',').map(o => o.trim()).filter(Boolean)
  const listed = corsOrigins?.length ? corsOrigins : (loadedConfig.http?.cors?.origins as string[] | undefined) ?? []

  const config = {
    ...loadedConfig,
    // An owner's photo arrives as one call, shrunk in the page to at most 2560
    // px (`FJS-D1408`), which junction's 256 KB default refuses. A socket
    // frame carries no file, so it stays at that default rather than following.
    http: { ...loadedConfig.http, maxBodySize: 10 * 1024 * 1024, ws: { ...loadedConfig.http?.ws, maxFrameBytes: 256 * 1024 },
      // A draft's preview is an origin learned at run time, so the list becomes a
      // question (`FJS-D1357`). Credentials stay on for the SPA: the session
      // cookie is SameSite=Lax, so a workers.dev page never sends it.
      cors: { ...loadedConfig.http?.cors,
      // A '*' stays a list, so junction still refuses it beside credentials.
      origins: listed.includes('*') ? listed : (origin: string) => listed.includes(origin) || siteEditor.isPreviewOrigin(origin) } },
    // env wins over the config file for the host. env.ts declared HOST and
    // nothing read it, so the app silently took junction's default. The port is
    // junction's own read (FRONTIER_PORT_BE, else PORT, else the file's 8120),
    // already in `loadedConfig`.
    host:     env.HOST,
    // env.ts defaults it for dev, where junction's own FRONTIER_API_URL read
    // finds nothing set. A provider sign-in's callback is built on it, so at
    // that default it ends on the API's port, which has no screen to land on:
    // trying a provider in dev takes FRONTIER_API_URL set to the SPA's address.
    publicUrl: env.FRONTIER_API_URL,
  }

  // ── Framework app ─────────────────────────────────────────────────────
  // Passing `db` here is what installs withLitestoneDb() as an around-hook, so
  // every service gets a client on $.db already scoped to the caller.
  // Omitting it leaves services running against an unscoped client — an option
  // with exactly one correct answer.
  // `principal:` is what makes this app's tenancy work, and it is the whole of
  // what used to be `withWorkspaceStanding` + `applyStanding` (`FJS-D361`).
  //
  // A workspace is the tenant and a person belongs to several, holding a
  // different role in each — so neither the claim nor the level can sit on the
  // session. Both are resolved per request off the WorkspaceMember row for the
  // workspace this request names, and junction merges them onto a fresh
  // principal and re-scopes the client before any hook or method runs.
  //
  // `membershipClaim` cannot emit a claim it did not verify, which is the whole
  // reason to use it rather than a hand-written resolver: under declared row
  // tenancy, emitting `workspaceId` for a caller with no membership scopes them
  // INTO that workspace and every read answers 200.
  const app = createApp({
    // services/, jobs/, notifications/ beside this file, ../config above (`FJS-D1080`).
    root: import.meta.url,
    config, auth, db, logger,
    // `runAs(null)` runs as this, graded SYSADMIN. It also means a webhook
    // registered with no subscriber would be graded SYSADMIN, not the stranger
    // `FJS-D193` falls back to, should this app ever take the webhooks plugin.
    system: SYSTEM,
    // The peer door first: the outpost one claims every signed request.
    credentials: [peerCredential({ db, logger }), outpostCredential({ db, logger })],
    principal: membershipClaim({
      tenantFrom:  workspaceOrKeys,
      model:       'workspaceMember',
      subject:     'userId',
      tenant:      'workspaceId',
      standing:    'role',
      standingAs:  'memberRole',
      // The grid, read off the same row as the standing and therefore costing
      // no second query. It cannot live on the session: a capability is always
      // per tenant (`FJS-D149`) and the same person holds a different set in
      // each workspace, which is the fact the whole membership row exists for.
      capabilities: 'capabilities',
      // The workspace's own row travels with the membership: its status is one
      // join away from a row already being read, and a second query per request
      // for it is the thing this option exists to avoid.
      include:     ['workspace'],
      // `tenantFrom` is the only thing that knows where a workspace is named,
      // so it says so — a request that named none is refused with the two ways
      // to name one rather than with the fact that it did not.
      namedBy:     'the X-Workspace-Id header or ?workspace_id=',
    }),
  })
  built = app

  // ── One error, translated ─────────────────────────────────────────────
  // A gated move refuses in litestone's own vocabulary: "Transition 'drain' on
  // Server.status requires level 5, user has level 4". That is the right
  // sentence for the package that owns the scale and the wrong one for an
  // operator, who has a ROLE and has never seen a level. The gate is still
  // this app's rule — declared in this app's schema or on a method — so the
  // way back to the word a person recognizes is this app's too.
  //
  // Three refusals carry the two numbers and all three are answered here: a
  // transition (`TransitionGateError`), a CRUD verb at the Data boundary and a
  // custom method's declared `gate:` (both `AccessDeniedError`, the latter
  // thrown by junction in litestone's shape). A capability refusal carries no
  // `required` and keeps its own sentence.
  //
  // A mapper rather than a hook, and app-wide rather than per service: every
  // gated move in the seed goes through it, including the ones nothing has
  // written a screen for yet. It runs AHEAD of the numeric-status read, which
  // is why it can replace a 403 the error class already carries correctly.
  //
  // Matched on `name`, not `instanceof`: the class crosses a package boundary
  // (litestone throws it, junction catches it) and this app resolves its own
  // copy of neither.
  app.errorMapper((err: unknown) => {
    const e = err as { name?: string; transition?: string; operation?: string; required?: number }
    if (e?.name !== 'TransitionGateError' && e?.name !== 'AccessDeniedError') return null
    if (typeof e.required !== 'number') return null

    const role = roleForLevel(e.required)
    // No role reaches it — 7 is standing, 8 is the machine tier. Litestone's
    // own sentence is then the honest one: there is no role to ask for.
    if (!role) return null

    return new Forbidden(`Requires ${role} role in this workspace to ${e.transition ?? e.operation ?? 'make this change'}`)
  })

  // A duplicate under a @@unique is refused by the constraint, and litestone's
  // sentence names columns ("workspaceId + name is already taken"), one of
  // which the caller never wrote. A `…Id` column is the parent the row lives
  // in, whether or not litestone redacted its value, so it becomes that noun:
  // `workspaceId` → "in this workspace". The per-field `errors` ride on through
  // `adopt`, so a form still marks the box.
  app.errorMapper((err: unknown) => {
    const e = err as { name?: string; model?: string; fields?: string[]; values?: unknown[] }
    if (e?.name !== 'UniqueConflictError' || !e.model || !e.fields?.length) return null

    const named: string[] = []
    const scope: string[] = []
    e.fields.forEach((field, i) => {
      const value = e.values?.[i]
      if (field.endsWith('Id')) scope.push(field.slice(0, -2).replace(/[A-Z]/g, c => ` ${c.toLowerCase()}`))
      else named.push(value === undefined ? field : `${field} '${String(value)}'`)
    })
    if (!named.length) return null

    return new Conflict(`${e.model} ${named.join(' + ')} already exists${scope.length ? ` in this ${scope.join(' / ')}` : ''}`)
  })

  // Attach the Basecamp-specific subsystems through `app.own`, which throws on
  // a collision instead of silently last-write-wins. Nothing here assigns over
  // a name Junction owns: `app.db` IS the Litestone client createApp was given
  // and is owned by nobody, and the raw handle takes a name of its own rather
  // than replacing it.
  app.own('sqlite', rawDb)
  app.own('providers', await buildProviders(
    ((config as Record<string, unknown>).providers ?? {}) as Record<string, Record<string, unknown>>
  ))

  // ── Conduit — integrations ────────────────────────────────────────────
  // Plugin augments app with app.conduit, wires /metrics, and registers
  // the management service. It is a Junction service, so it lands at
  // GET|DELETE /conduitTargets — verified, not the /api/conduit/targets this
  // comment used to claim, which never existed.
  // The mail provider is the one target declared at boot rather than registered
  // by a machine checking in — an outpost target arrives with a heartbeat, a
  // provider is configuration. Declared as a list of none where this app has no
  // provider, so `app.mail` is absent rather than present and failing.
  const mail = mailProvider()

  app.configure(conduit({
    targets: [
      ...(mail ? [{
        id:            MAIL_TARGET,
        kind:          'provider' as const,
        protocol:      'http' as const,
        address:       mail.address,
        auth:          { type: 'bearer' as const, ref: mail.ref },
        registered_at: Date.now(),
        last_seen_at:  null,
      }] : []),
      // The npm registry and OSV, which the dependency check reads. Public and
      // keyless, so they are declared whatever else is configured.
      ...dependencyTargets(),
    ],
    store:       createSQLiteStore(rawDb),
    timeout_ms:  10_000,
    retry_limit: 3,
    // Conduit's default resolver reads process.env, which cannot see a
    // credential a person typed into a form five seconds ago. Notification
    // channels put theirs in a Secret (@encrypted), so the ref is `secret:<id>`
    // and the material never leaves the send path — see core/credentials.ts.
    credentials: createSecretResolver(db),
    // The one signed scheme this app speaks: SigV4 for a `BackupDestination`'s
    // bucket. The region rides each target's `auth.params`, so one signer
    // serves every destination (@frontierjs/conduit-s3).
    signers:     { [S3_SIGNER]: s3Signer },
    // Conduit refuses to register management routes without an explicit access
    // decision — GET|DELETE /conduitTargets is an operational endpoint.
    //
    // The registry spans every workspace — each outpost and channel target —
    // so it is the hub tier. Signed in alone let any account list them all and
    // DELETE another workspace's machine out of it (`FJS-1087`). A level and
    // not a hook, so junction enforces it and an agent's tool list reads it
    // (`FJS-D408`).
    management: { gate: LEVELS.SYSADMIN },
    // Observers: they receive and cannot act. `management.hooks` above is the
    // other word and means the other thing — a pipeline that can refuse.
    observers: {
      onRequest:  (req)       => logger.debug('conduit →', { target: req.target, method: req.method }),
      onResponse: (_req, res) => { if (res.error) logger.warn('conduit error', { kind: res.error.kind }) },
      onError:    (req, err)  => logger.error('conduit failed', { target: req.target, kind: err.kind }),
    },
  }))

  // ── Caravan — durable job queue ───────────────────────────────────────
  // Plugin augments app with app.jobs and wires /metrics job stats.
  // `pollInterval` and the queue concurrencies are declared in
  // api/config/junction.config.js — caravan reads that block and an explicit
  // option here would win over it, so a key belongs in exactly one of the two.
  // The database path is not a declaration: it is derived from the resolved one
  // above, so a test that redirects the main database takes the queue with it
  // rather than writing jobs into the developer's own.
  const queue = caravan({
    db: jobsDatabasePath(dbPath),
  })
  app.configure(queue)

  // ── Orion — a workspace's automations ─────────────────────────────────
  // AFTER Caravan: a run is one job, and its handler has to be registered
  // before the queue starts. `basecamp.page` is how a flow reaches a
  // NotificationChannel — through `domain/notification/delivery.ts`, not a copy of it.
  app.configure(orion({ plugins: [basecampNodes(app)] }))

  // ── Mail ──────────────────────────────────────────────────────────────
  // AFTER conduit: the mailer sends through app.conduit, and junction checks
  // plugin order at startup rather than at the first send. Absent where no
  // provider is configured — `app.mail` being undefined is what every caller
  // reads to say so out loud instead of reporting a delivery that never left.
  if (mail) app.configure(mailPlugin({ mailer: createConduitMailer(app, { from: env.MAIL_FROM }) }))

  // ── Notifications ─────────────────────────────────────────────────────
  // Seven kinds have been declared, a preferences screen has honoured them, and
  // nothing in this app had ever sent one (`FJS-967`) — a person could switch
  // off an email they were never going to get, which reads as evidence the
  // delivery exists.
  //
  // AFTER the mailer, because the email transport resolves `app.mail` at
  // registration and junction checks plugin order at startup rather than at the
  // first send. Where there is NO provider the transport is not declared at all
  // and `domain/notification/notify.ts` drops `email` per recipient — a person who asked for it
  // on an app that cannot mail must still get their in-app copy, and `notify()`
  // throws on an undeliverable transport before delivering any of them.
  //
  // `push` is ALWAYS registered: the ladder in `push.ts` always answers a
  // server, public ntfy.sh at worst, and whether a kind pings is `kinds.ts`'s
  // `push` column, read in `domain/notification/notify.ts`. When the hub's own
  // ntfy App is the primary, ntfy.sh is the one retry -- the ping that says the
  // box is down must not die with the box.
  const push = await resolvePush(db)
  app.own('push', push)
  app.configure(notifications({
    db,
    transports: {
      ...(mail ? { email: { mailer: 'default' } } : {}),
      push: ntfy({ url: push.url, token: push.token, fallback: push.rung === 2 ? { url: PUBLIC_NTFY } : undefined }),
    },
  }))

  // ── The site editor ───────────────────────────────────────────────────
  // AFTER caravan, which runs its builds, and notifications, which tell a
  // workspace how a publish ended.
  app.own('siteDrafts', siteEditor)
  app.configure(siteEditor)

  // ── Standard middleware ────────────────────────────────────────────────
  // CORS is not configured here. It is DECLARED in api/config/junction.config.js
  // and junction installs it from the config block at startup — configuring it
  // by hand as well is a second `OPTIONS /*` and a hard refusal at boot.
  //
  // This app did call it by hand, off `config.cors`: a top-level key no config
  // shape defines, so the read could never produce a value and every boot took
  // the `['*']` fallback while looking configured.
  //
  // CORS_ORIGINS is how a deployment names its own origins — the origin an app
  // is served from is a fact about the deployment, not about the app — and it
  // is applied onto the config above rather than at a second install site.

  // ── Health + metrics ──────────────────────────────────────────────────
  // GET /health  → liveness + readiness (503 if DB unreachable; createApp({ db }) registers that check)
  // GET /metrics → conduit + caravan stats merged in via registerMetricsSource
  // `monitor-sweep` fails the readiness answer once the queue has stopped
  // running the sweep, so a stalled queue is visible on /health.
  app.configure(health({ checks: { 'monitor-sweep': () => isSweepFresh() } }))

  // What /metrics says, KEPT. Every source above answers on request, and until
  // this the merged value lived for the duration of one response — so no
  // `AlertRule` in this app was evaluable, because a condition reading "above
  // 80% for five minutes" had no window to read (`FJS-123`, `FJS-956`).
  //
  // AFTER health, because the scrape reads what the sources contributed
  // and a plugin configured before them would take its first reading of an app
  // that had not claimed its sections yet.
  app.configure(metrics())

  // ── The agent surface ─────────────────────────────────────────────────
  //
  //   POST /mcp   —  an MCP client, scoped by the caller's own standing
  //
  // A tool call goes through `app.service(name)`, so the hooks, the membership
  // claim and the boundary are the ones an HTTP call gets (`FJS-D258`). The
  // workspace is the X-Workspace-Id header, as over HTTP; a key that sends none
  // acts in its own (`workspaceOrKeys`).
  //
  // `keepAliveMs` under junction's 10s `http.idleTimeout`, or the stream is cut
  // five seconds before the frame that would have held it open.
  //
  // `narrow`: a key is offered what its scopes reach, not everything its bot's
  // role does — the same reading apiKeyGuard refuses a call by (`FJS-1349`) —
  // and nobody is offered `pages`, which agentGuard refuses.
  app.configure(mcp({ name: 'basecamp', version: '1.0.0', keepAliveMs: 5_000, narrow: narrowForAgent }))

  // ── Devtools ──────────────────────────────────────────────────────────
  // AFTER health and the queue: devtools reads what plugins contributed, so
  // configuring it first would open on an app that has not claimed its sections
  // yet. Nothing is registered on this app's own router — it runs its own
  // server on its own port.
  if (env.DEVTOOLS) app.configure(devtools({ port: env.DEVTOOLS_PORT }))

  // ── Channels — real-time WebSocket push ───────────────────────────────
  //
  // A connection joins every workspace its user belongs to.
  //
  // This used to read `session.workspace_id` and join that one channel. Two
  // things were wrong with it, and together they meant **no client ever
  // received a single channel event**:
  //
  //   1. The field is `workspaceId` (SessionContext, junction/src/auth/types.ts).
  //      `workspace_id` is undefined, so the `if` never fired — the same stale
  //      snake_case idiom that made every service read ctx.params.user.user_id.
  //   2. Even spelled correctly it would be empty: @frontierjs/auth issues the
  //      session and knows nothing about workspaces, so nothing populates it.
  //
  // Membership is the real answer, and it is a query rather than a claim on the
  // token — which also handles the case a single-workspace join could never
  // handle: a person in two workspaces who switches between them mid-session
  // without reconnecting.
  app.configure(channels((a) => {
    a.channels?.on('connection', async (session: unknown, conn) => {
      const s = session as { id?: string } | null
      if (!s?.id) return

      a.channel?.('authenticated').join(conn)
      a.channel?.(notificationChannelName(s.id)).join(conn)
      // Orion's flows and runs broadcast on one channel for every workspace.
      // The resolver below answers no claim for it, and junction grades each
      // row under the workspaces this connection is in (`FJS-1772`).
      a.channel?.(DEFAULT_SERVICE_NAMES.flows).join(conn)
      a.channel?.(DEFAULT_SERVICE_NAMES.runs).join(conn)

      // asSystem(): resolving who may hear what is not a request the caller
      // makes, and WorkspaceMember is not readable through the caller's own
      // scope at connect time — there is no workspace header on an upgrade.
      const memberships = await db.asSystem().workspaceMember.findMany({
        where:  { userId: s.id },
        select: { workspaceId: true },
      })

      for (const m of memberships) a.channel?.(workspaceChannelName(m.workspaceId)).join(conn)
    })
  }, {
    // Which workspace a recipient is acting in, for THIS channel.
    //
    // Every model a service broadcasts is scoped on `workspaceId`, and the
    // tenancy rule desugars into an `@@deny` over `auth().workspaceId`. That
    // claim is resolved per REQUEST by `membershipClaim` off the workspace
    // header; a connection has no request and no header, so a graded broadcast
    // saw no claim at all and the deny fired on UNKNOWN — every subscriber
    // refused, on all eighteen live services, with only a once-per-service
    // warning that reads as *the model is genuinely private* (`FJS-749`).
    //
    // The channel names the workspace, and the membership row is read again on
    // every frame (`FJS-D472`), so this is the claim `membershipClaim` makes for
    // a request: a member removed mid-session stops receiving on the socket
    // they still hold, and `memberRole` reaches the grade — without it every
    // member stood at VISITOR(1) here, below every model gated above it.
    // A person in two workspaces is one principal on one socket and holds a
    // different tenant in each, which is why this is per channel and cannot be
    // put on the connection.
    claims: (channelName, conn) =>
      workspaceClaim(db, workspaceIdFromChannel(channelName) ?? '', (conn.user as { id?: string } | null | undefined)?.id),
  }))

  // ── Services ──────────────────────────────────────────────────────────
  // Not registered here: Junction autoloads `**/*.service.ts` from
  // api/src/services/ and registers each file's default export, a definition
  // that holds no app — a method reaches it as `$.app` at call time, and a
  // default-exported function is refused at load. So a service runs nothing at
  // import: work a service needs at boot (a schedule, a tap, a registration)
  // goes in a plugin's `boot`/`work` in this file. Autoload runs during
  // start(), before compile-hook-pipelines, so the app-level hooks below still
  // reach every service.

  // ── Global hooks ──────────────────────────────────────────────────────
  app.hooks({
    around: {
      all: [
        async (ctx, next) => {
          const t = Date.now()
          await next()
          logger.debug(`${ctx.service}.${ctx.method}`, { ms: Date.now() - t })
        },
      ],
    },
    before: {
      // App level, not per service: a key that is scoped on fifteen services
      // and unscoped on the sixteenth is not scoped. A session passes through
      // untouched — this only has an opinion about authMethod 'apiKey'.
      // agentGuard is the same shape for a call arriving over /mcp, whatever
      // credential the agent holds.
      //
      // refuseSuspended is the second door on the same rule: login refuses a
      // suspended account, this refuses a token issued before the suspension —
      // including an API key, which is a Credential and survives having every
      // Session row deleted. It costs no query, because `status` is on the
      // session already (sessionFields above).
      all: [
        apiKeyGuard(), agentGuard(), refuseSuspended(),
        // The three endpoints a machine calls are exempted from sessionScope
        // because an outpost holds no session. The signature is the credential
        // that replaces one (`credentials` below); this is the grade on the
        // principal it makes, app-level so a new outpost-facing method cannot
        // inherit the exemption without it (`FJS-349`) and a signed machine
        // cannot reach any other method (`FJS-1715`).
        outpostScope(),
      ],
    },
    after: {
      all: [
        // Only fires when apiKeyGuard stamped a key id, so a session request
        // pays nothing for it.
        apiKeyUsage(),
      ],
    },
    error: {
      all: [(ctx) => {
        // A refusal is not a fault, and this hook used to log both at ERROR: an
        // appliance nobody has configured, a stranger's 401 and a role that may
        // not act all arrived in the log looking like the app had broken, and
        // they buried the 500s that had (`FJS-1018`).
        //
        // The status is READ rather than re-derived — junction sets
        // `ctx.error` to a FrameworkError before this runs, and `status` is the
        // HTTP status it decided. Restating that mapping here would be a second
        // answer to a question junction already owns.
        //
        // Two tiers, not three: the app either FAILED (5xx, and somebody has to
        // look) or REFUSED (4xx, and it worked). A ladder finer than that is a
        // judgement about which refusals matter, which belongs on the screen
        // reading the log rather than in the line being written.
        const err    = ctx.error as (Error & { status?: number }) | null
        const status = err?.status ?? 500
        const what   = `${ctx.service}.${ctx.method} failed`
        if (status >= 500) logger.error(what, err ?? undefined)
        else               logger.warn(what, { status, message: err?.message })
      }],
    },
  })

  // ── The call trail ────────────────────────────────────────────────────
  // After the hooks above, so its pre-image is read for a call the guards let
  // through. Every exception is an outpost on a timer: fifty machines reporting
  // their disks every minute buries every action a person took.
  //
  // A null workspace is a claim, not a shrug: the row belongs to no workspace
  // and only the hub reads it (`FJS-D141`). `internalOnly()` methods run outside
  // sessionScope, so the subject's own column answers second, and a Workspace
  // is its own workspace.
  app.configure(auditPlugin({
    model:   'AuditEvent',
    except:  ['servers.heartbeat', 'volumes.report', 'maintenanceRuns.report', 'serverPostures.report'],
    columns: {
      workspaceId: (ctx, subject) => (ctx.locals.workspaceId as string | undefined)
        ?? (ctx.service === 'workspaces' ? subject?.id : subject?.workspaceId),
    },
  }))

  // ── Schedules held in the database ────────────────────────────────────
  // A job file registers its own handler — caravan autoloads `api/src/jobs`.
  // What no file can declare is a schedule that came from a ROW: cron
  // registration is in-process, so every scheduled Job stopped firing at the
  // first restart with the row still reading `scheduled` (`FJS-327`).
  //
  // Not awaited: this runs while the app is being built, and the queue's own
  // database opens on first use. A failure must not take the API down — an
  // unschedulable fleet is worse served by an app that will not boot.
  restoreSchedules(app)
    .then(n => logger.info('schedules restored', { count: n }))
    .catch(err => logger.error('could not restore schedules', { error: (err as Error).message }))

  // A release the last process left in flight with no job behind it is
  // failed now, not a minute after boot (`FJS-3861`).
  sweepStuckReleases(app)
    .then(ids => { if (ids.length) logger.warn('releases failed at boot — no job was left running them', { ids }) })
    .catch(err => logger.error('could not sweep stuck releases', { error: (err as Error).message }))

  // The restored rows are as old as the archive; which replicas the bucket
  // still holds is asked once, off the boot path (`IDEAS/backups.md` 4.5).
  if (restored?.state === 'done')
    app.jobs.dispatch(restoreReconcile, {}, { unique: 'restore:reconcile', actor: null, tenant: null })
      .catch(err => logger.error('could not queue the replica reconcile', { error: (err as Error).message }))

  // ── Custom routes — wrapped in configure() ────────────────────────────
  // Must be inside configure() so they register during start() Phase 1,
  // after CORS has patched the router. Direct app.post() calls made outside
  // a configure() block go onto the un-patched router and never receive
  // CORS headers on preflight requests.

  // @frontierjs/auth mounts /auth/{login,logout,register,…} plus the `account`
  // and `sessions` services — GET /account/me is what /auth/me was. The
  // hand-rolled versions of these are gone — they read password_hash off the
  // user table, a column that moved to Credential when the schema adopted
  // auth's fragments.
  //
  // No /api prefix anywhere: services mount at /{service} (junction's default
  // apiPrefix is ''), so prefixing only these two made the app's own paths
  // disagree with each other and with the browser client, whose needsSetup()
  // asks for `${apiPrefix}/setup/probe` and swallows the 404.
  // `apiKeys: false` because this app already has an `apiKeys` service, and
  // its keys are a WORKSPACE's rather than a person's — a different noun that
  // happens to share a word. The plugin refuses the collision by name rather
  // than one of the two silently replacing the other.
  //
  // No `level`: a level here is per workspace (core/gate.ts), so there is no
  // single number `account.me` could answer with. `applyStanding` resolves it
  // per request instead.
  //
  // `standingLevel` is a different question — where somebody stands when one
  // person acts on another: resetting their second factor, or acting as them
  // in support mode — and `basecampGateLevel` answers it right on a bare
  // session: SYSADMIN for the hub tier, VISITOR for everybody else, STRANGER
  // for a suspended account. So a peer administrator's factor is refused and
  // nobody below the hub reaches it (`FJS-D550`).
  // ── Support mode ──────────────────────────────────────────────────────
  //
  // Who may act as somebody else. Absent, the routes refuse — so this line is
  // the whole of what turns the feature on, and it is the hub tier and nothing
  // below it: `isSystemAdmin` is what `requireSystemAdmin()` reads and what
  // sessionGateLevel grades SYSADMIN(7) on, so impersonation is decided by the
  // same fact as every other hub act rather than by a second one.
  //
  // **A system administrator may not be impersonated.** The ceiling is the
  // SUBJECT's standing, which is the design and is correct — and it is also the
  // one shape where the feature is indistinguishable from god mode, since
  // standing in for an administrator grants administrator. Refusing the pair
  // costs one comparison and leaves the ceiling meaningful for everybody else.
  const supportGuard = async ({ operator, subjectId }: { operator: { isSystemAdmin?: boolean }, subjectId: string }) => {
    if (operator?.isSystemAdmin !== true) return false
    const subject = await db.asSystem().user.findUnique({ where: { id: subjectId } })
    return subject != null && subject.isSystemAdmin !== true
  }

  app.configure(authPlugin({
    auth,
    prefix:   '/auth',
    services: { apiKeys: false, standingLevel: basecampGateLevel },
    canStartSupport: supportGuard,
    cookieAuth: sso.length > 0,
    ...(sso.length ? { oauth: { errorRedirect: '/login/' } } : {}),
  }))

  app.configure(function setupRoutes(a) {
    const sys = db.asSystem()

    // The workspace the UI should select after login. Not part of auth's
    // /auth/login response, so it is its own call.
    a.get('/auth/workspace', async (ctx) => {
      if (!ctx.user) throw new Unauthorized('Not authenticated')
      const member = await sys.workspaceMember.findFirst({
        where:   { userId: (ctx.user as { id: string }).id },
        orderBy: { createdAt: 'asc' },
      })
      return ctx.json({ workspace_id: member?.workspaceId ?? null })
    })

    // GET /setup/probe — first-run detection for the setup wizard
    a.get('/setup/probe', async (ctx) => {
      const [workspaces, users, hub] = await Promise.all([
        sys.workspace.count(),
        sys.user.count({ where: { status: 'active' } }),
        sys.hubConfig.findFirst({ where: { id: 'hub' }, select: { logoUrl: true } }),
      ])
      // `mail` is whether a Forgot password link can reach anybody. The reset
      // route answers ok either way, against enumeration, so this is the only
      // place the sign-in screen can learn it before promising a message.
      // `logo_url` is the one HubConfig column this route may answer: the row
      // is level 7 and every member and the signed-out topbar draw it.
      const needsSetup = workspaces === 0 || users === 0
      const restore    = restoreState(dbPath)
      return ctx.json({ workspaces, users, needs_setup: needsSetup, mail: mailProvider() != null,
        logo_url: hub?.logoUrl ?? null,
        restore: restore?.state ?? null, restore_message: restore && 'message' in restore ? restore.message : null,
        restore_taken_at: restore && 'takenAt' in restore ? restore.takenAt : null,
        ...(needsSetup ? { restore_bucket: bucketFromEnv() } : {}) })
    })

    // ── Restore a hub ───────────────────────────────────────────────────
    // The other way through first run: the old hub's archive, staged here and
    // swapped in by the next boot (domain/backup/hub-restore.ts). Closed once an
    // Account exists, the row boot's own check refuses beside.
    const claimed = async () => await sys.account.count() > 0
    const migrationsRoot = new URL('../../db/migrations', import.meta.url).pathname
    let staging = false

    // POST /setup/restore/archives — the hub archives in a bucket the form names.
    a.post('/setup/restore/archives', async (ctx) => {
      if (await claimed()) throw new Conflict('Basecamp already set up — use /auth/login')
      const bucket = readBucket((ctx.body ?? {}) as Record<string, unknown>)
      if ('error' in bucket) throw new BadRequest(bucket.error)
      const listed = await listHubArchives(bucket)
      if ('error' in listed) throw new BadGateway(listed.error)
      return ctx.json(listed)
    })

    // POST /setup/restore — JSON `{ ...bucket, archive: <key> }` fetches one
    // from the bucket; an `application/gzip` body is the archive itself.
    // Either is checked against its manifest and staged; nothing live moves.
    a.post('/setup/restore', async (ctx) => {
      if (await claimed()) throw new Conflict('Basecamp already set up — use /auth/login')
      if (staging) throw new Conflict('An archive is being staged already')
      staging = true
      const tarball = scratchTarball(dbPath)
      try {
        const type = String(ctx.headers['content-type'] ?? '')
        if (type.startsWith('application/json')) {
          const body   = await new Response(ctx.body as ReadableStream | null).json().catch(() => ({})) as Record<string, unknown>
          const bucket = readBucket(body)
          if ('error' in bucket) throw new BadRequest(bucket.error)
          if (typeof body.archive !== 'string' || !body.archive) throw new BadRequest('archive is the key of the one to restore')
          const failed = await fetchHubArchive(bucket, body.archive, tarball)
          if (failed) throw new BadGateway(failed.error)
        } else {
          const failed = await receiveUpload(ctx.body as ReadableStream<Uint8Array> | null, tarball)
          if (failed) throw new BadRequest(failed.error)
        }
        const staged = await stageHubArchive(tarball, dbPath, { migrationsRoot })
        if ('refused' in staged)
          throw new Unprocessable(staged.refused[0], { reasons: staged.refused })
        logger.warn('hub archive staged; restart to restore it', { takenAt: staged.takenAt })
        return ctx.json({ restore: 'staged', taken_at: staged.takenAt }, 202)
      } finally {
        rmSync(tarball, { force: true })
        staging = false
      }
    }, { body: 'stream', maxBodySize: MAX_UPLOAD_BYTES })

    // POST /setup — first-run bootstrap: account + user + workspace + membership.
    a.post('/setup', async (ctx) => {
      const { workspace_name, name, email, password } =
        (ctx.body ?? {}) as { workspace_name?: string; name?: string; email?: string; password?: string }

      if (!workspace_name?.trim()) throw new BadRequest('workspace_name required')
      if (!name?.trim())           throw new BadRequest('name required')
      if (!email?.trim())          throw new BadRequest('email required')
      if (!password)               throw new BadRequest('password required')

      if (await sys.user.count({ where: { status: 'active' } }) > 0)
        throw new Conflict('Basecamp already set up — use /auth/login')

      const wsName = workspace_name.trim()
      const slug   = slugify(wsName)

      // One transaction: a half-built account is worse than none. The previous
      // version opened with three unconditional DELETEs to clean up after
      // itself — that is what running this without a transaction costs.
      const { account, workspace } = await sys.$transaction(async (tx: any) => {
        const account = await tx.account.create({
          data: { kind: 'organization', status: 'active', slug, displayName: wsName },
        })
        // auth owns User: it hashes the password into a Credential row. Doing
        // it here by hand is what made the old setup route and the old login
        // route disagree about where the hash lived.
        const session = await auth.createUser({ email: email.trim(), name: name.trim(), password })
        // The first user is the system administrator, and this is the only
        // place one is created rather than granted. It has to be: the hub is
        // the screen that grants the flag, its SYSADMIN gate refuses anyone
        // without it, and an app whose only route in is /setup would otherwise
        // ship with a tier nobody could ever reach. Every subsequent one is
        // granted from /hub/users/ by someone who already holds it.
        const user    = await tx.user.update({
          where: { id: session.id },
          data:  { accountId: account.id, status: 'active',
                   isEmailVerified: true, isSystemAdmin: true },
        })
        const workspace = await tx.workspace.create({
          data: { accountId: account.id, name: wsName, slug, kind: 'team' },
        })
        await tx.workspaceMember.create({
          data: { workspaceId: workspace.id, userId: user.id, role: 'owner',
                  capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString() },
        })
        // `fli deploy` enrolls the box into a pointer on this row, so an
        // install that saved no settings would enroll nothing (`FJS-3488`).
        if (!await tx.hubConfig.exists({ where: { id: 'hub' } }))
          await tx.hubConfig.create({ data: { id: 'hub' } })
        return { account, workspace }
      })

      const login = await auth.login(email.trim(), password)
      // An account created two lines ago has no second factor, so a challenge
      // here is unreachable. Named rather than cast: a cast would read
      // `undefined.token` if that ever stopped being true.
      if ('challenge' in login) throw new BadRequest('A second factor cannot be required on a new account')

      return ctx.json({
        token:        login.token,
        user:         login.user,
        workspace_id: workspace.id,
        workspace:    { id: workspace.id, name: wsName, slug },
        account_id:   account.id,
      }, 201)
    })

    // DELETE /setup — dev-only reset
    a.delete('/setup', async (ctx) => {
      if (env.NODE_ENV === 'production')
        throw new Forbidden('Reset not available in production')
      // Outside production this still wipes every account, and it was open to
      // anyone who could reach the port (`FJS-3860`): only a signed-in hub
      // administrator may, and a key is not a sign-in.
      const resetBy = ctx.user as { isSystemAdmin?: boolean; sessionId?: string } | undefined
      if (!resetBy) throw new Unauthorized('Not authenticated')
      if (resetBy.isSystemAdmin !== true || !resetBy.sessionId)
        throw new Forbidden('Only a signed-in system administrator may reset setup')

      // Order matters: children before parents, since FKs are ON.
      // Indexed by name: the accessors are known, the LOOP is what makes this
      // dynamic, so the cast is here rather than a per-accessor branch.
      const byName = sys as unknown as Record<string, { deleteMany(args: object): Promise<unknown> }>
      for (const model of ['workspaceMember', 'session', 'credential', 'verification', 'workspace', 'user', 'account'])
        await byName[model].deleteMany({})

      logger.warn('setup data wiped via DELETE /setup (dev only)')
      return ctx.json({ ok: true, message: 'Setup data cleared — reload to run setup again' })
    })
  })

  // ── Enrollment — a machine claiming its own credential ────────────────
  //
  // A raw route and not a service method, for the reason a webhook is one: the
  // caller is a machine with no session, presenting a credential of a kind
  // nothing else in this app accepts. `gate: 0` on `heartbeat` is the nearest
  // thing and it is already the exception; this is one door further out,
  // because a heartbeat is signed and this is what a machine has INSTEAD of a
  // signature — once, before it has anything to sign with.
  //
  // Everything about it is arranged so a leaked metadata blob is worth nothing
  // tomorrow: the token is single-use, it is burned inside the same statement
  // that reads it, the window is fifteen minutes, and the stored form is a
  // hash. `providers/compute/enrollment.ts` holds the reasoning.
  app.configure(function enrollmentRoutes(a) {
    // `{id}`, not `:id`. Junction's router parses a brace pair and treats
    // anything else as a STATIC segment, so `:id` registers a literal path
    // component nothing ever sends and the route answers 405 forever — with
    // every function behind it correct. Found by the first request that went
    // down real HTTP, which is `FJS-349`'s shape one layer out.
    a.post('/servers/{id}/enroll', async (ctx: any) => {
      const id    = ctx.route?.id
      // `ctx.body`, not `ctx.data`. A raw route's context is the TRANSPORT's,
      // where the parsed body is `body` — `data` is the service pipeline's name
      // for it and is undefined here, which reads as a caller who sent no
      // token and refuses every request identically.
      const { token, cert, publicKey } = (ctx.body ?? {}) as { token?: string; cert?: string; publicKey?: string }

      // The certificate the machine's command port answers with, pinned on its
      // Conduit target: no other certificate reaches it, and a machine that
      // sends none has no way to be sent a command (`FJS-1603`). Checked before
      // the lookup so the answer says nothing about which ids are real, and
      // before the burn so a malformed one does not spend the token.
      if (!isCertificate(cert))
        throw new BadRequest('enrollment needs the command port certificate, as PEM, in `cert`')
      // The public half of the pair the machine made, which every report it
      // signs is verified against (`FJS-D1604`).
      if (!isSigningPublicKey(publicKey))
        throw new BadRequest('enrollment needs the machine\'s Ed25519 public key, base64url, in `publicKey`')

      // asSystem(): there is no principal — the caller is a machine that has
      // never authenticated and is asking for the credential that would let it.
      const sys    = db.asSystem()
      const server = id ? await sys.server.findFirst({ where: { id } }) : null

      // ONE answer for every failure: a wrong token, an expired window, a
      // machine that already enrolled, an id that does not exist. Telling them
      // apart tells an unauthenticated caller which server ids are real.
      const refuse = () => new Unauthorized('enrollment refused')

      if (!server || !enrollTokenMatches(token, server.enrollTokenHash, server.enrollExpiresAt))
        throw refuse()

      // The BURN is the claim. A conditional update on the hash column: two
      // requests carrying the same token race here and exactly one matches,
      // because the first clears it inside the same statement. Reading then
      // writing would let both through, which is a second machine enrolling as
      // the first.
      const claimed = await sys.server.updateMany({
        where: { id, enrollTokenHash: server.enrollTokenHash },
        data:  { enrollTokenHash: null, enrollExpiresAt: null },
      })
      if (!claimed?.count) throw refuse()

      // A machine enrolling AGAIN, reinstalled or its key lost, replaces the
      // key it had: the burned token is the proof of authority, and whoever
      // held the previous pair does not hold this one.
      await sys.server.update({ where: { id }, data: { outpostCert: cert, outpostPublicKey: publicKey }, system: ['outpostCert', 'outpostPublicKey'] })

      logger.info('outpost enrolled', { serverId: id })

      // `hubKey` is the half the machine pins to verify every command it is
      // sent, and `publicUrl` the address the world reaches it at, which the
      // Outpost cannot see and the vendor told this app.
      return ctx.json({
        hubKey:    (await hubSigningKeys()).publicKey,
        publicUrl: server.ipAddress ? `https://${server.ipAddress}:8180` : null,
        serverId:  id,
      })
    })
  })

  // The install script, served to anybody who asks.
  //
  // Unauthenticated on purpose and it is not an oversight: the script carries no
  // credential at all. Its three inputs — where to report, which row, and a
  // single-use enrollment token — arrive as environment variables on the
  // machine, so what is served here is worth nothing to whoever fetches it.
  //
  // Putting the token in this URL instead would put it in an access log, in a
  // proxy's, and in the shell history of whoever pasted the command.
  app.configure(function installRoute(a) {
    a.get('/install.sh', () => new Response(installScript(), {
      headers: { 'content-type': 'text/x-shellscript; charset=utf-8' },
    }))
  })

  // A machine's output as it is written — a container's log today
  // (plugins/machine-stream.ts).
  app.configure(function machineStreamRoute() { machineStream(app) })

  // An app archive a person uploads, behind a link `appBackups.upload` signed
  // (plugins/app-archive-upload.ts).
  app.configure(function appArchiveUploadRoute() { appArchiveUpload(app) })

  // A deployed app's crash report, fanned out to the channels it picked
  // (plugins/app-crash.ts).
  app.configure(function appCrashRoute() { appCrash(app) })

  // A machine-kept app archive, pulled through the hub behind links
  // `appBackups.download` signed (plugins/app-archive-pull.ts).
  app.configure(function appArchivePullRoute() { appArchivePull(app) })

  // A Studio session an administrator opened, relayed to the App's machine
  // and sandboxed on every answer (plugins/studio-relay.ts).
  app.configure(function studioRelayRoute() { studioRelay(app) })

  app.configure(function staticRoutes(a) {
    a.get('/', () => Bun.file(new URL('../../web/index.html', import.meta.url).pathname))
  })

  // ── Cloud accounts as Conduit targets ─────────────────────────────────
  // A `Secret` of kind `providerKey` IS a cloud account, and it becomes an
  // address here. `boot()` and not `register()`: the descriptor goes into
  // conduit's own registry, so this cannot run before that plugin has bound
  // `app.conduit` — which `requires` states rather than leaves to file order.
  //
  // The mail target above is declared in the options list because it is
  // CONFIGURATION — two env vars, known before anything reads a row. An account
  // is a row somebody typed into a form, so it is registered on write
  // (secrets.service) and re-registered for every existing row here.
  app.configure({
    name:     'basecamp-cloud-accounts',
    requires: ['conduit'],
    boot:     async () => {
      const n = await registerAllAccounts(app, db)
      if (n) logger.info('conduit: cloud accounts registered', { count: n })
      const retired = await retireUnreachableOutposts(app)
      if (retired) logger.warn('conduit: outpost targets to machines not on this host dropped — not production and no ALLOW_CLOUD_SPEND', { count: retired })
    },
  })

  // ── Backup destinations as Conduit targets ────────────────────────────
  // A `BackupDestination` row is a bucket, registered on write by its service
  // and re-registered for every existing row here, the accounts pattern.
  app.configure({
    name:     'basecamp-backup-destinations',
    requires: ['conduit'],
    boot:     async () => {
      const n = await registerAllDestinations(app, db)
      if (n) logger.info('conduit: backup destinations registered', { count: n })
    },
  })

  // ── A git push starts a release ───────────────────────────────────────
  // The forge's door: two conduit Receivers (`plugins/git-push.ts`, `FJS-D884`).
  app.configure({
    name:     'basecamp-push',
    requires: ['conduit'],
    boot:     () => registerPushReceivers(app),
  })

  // ── DNS follows the fleet ─────────────────────────────────────────────
  // A machine entering or leaving `online` changes which addresses every App
  // on it should be published at, with no release and no Domain write to say
  // so (`FJS-1614`). Tapped at the write rather than called from each move,
  // because the moves are seven call sites and growing — drain, undrain,
  // reboot, destroy, the reachability sweep, the vendor's own report, a
  // check-in — and the one a future site forgets is the stale record nothing
  // notices. The heartbeat's `checkIn` is a plain update naming `status`, and
  // litestone announces that as a transition too, so it arrives here as well.
  let untapFleet: (() => void) | undefined
  app.configure({
    name: 'basecamp-dns-follows-fleet',
    boot: () => {
      untapFleet = (db as any).$tapEvents((e: WriteEvent) => {
        if (e.event !== 'transition' || e.model !== 'Server') return
        if ((e.from === 'online') === (e.to === 'online')) return
        const row = e.record as { id: string; updatedAt?: string }
        // A machine back online may be a re-enrolled one, whose Litestream
        // config the install wrote as an empty list.
        if (e.to === 'online') void syncReplicasOn(app, [row.id])
        return pushAppsOn(app, row.id, String(e.to), String(row.updatedAt ?? Date.now()))
          .catch(err => logger.warn('dns: fleet move not pushed', { serverId: row.id, error: (err as Error).message }))
      })
    },
    shutdown: () => { untapFleet?.() },
  })

  // ── Graceful shutdown ─────────────────────────────────────────────────
  app.configure({
    name: 'basecamp-cleanup',
    shutdown: async () => {
      rawDb.close()
    },
  })

  return app
}
