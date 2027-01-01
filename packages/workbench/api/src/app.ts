// api/src/app.ts
// Builds Workbench's API and never starts it; api/index.ts is the entry that
// calls start(), so a snapshot tool can import this without binding a port.

import { createApp, health, channels } from '@frontierjs/junction'
import { caravan }           from '@frontierjs/caravan'
import { mcp }               from '@frontierjs/mcp'
import { notifications, ntfy } from '@frontierjs/notifications'
import type { App } from '@frontierjs/junction'
import { createClient } from '@frontierjs/litestone'

import { createWorkbenchAuth, sweepSessions } from './auth.ts'
import { env, DEV_ENCRYPTION_KEY, DEV_WORKBENCH_KEY } from './core/env.ts'
import { migrateAtBoot }                      from './core/migrate.ts'
import { createWorkbench }                    from './domain/workbench/workbench.ts'
import { createResearch, type ResearchOptions } from './domain/research/research.ts'
import { workbenchTerminal }                  from './plugins/workbench-terminal.ts'
import { loginRoute, logoutRoute, meRoute, LOGIN_PATH, LOGOUT_PATH, ME_PATH } from './login.ts'
import { standing }                           from './principal.ts'
import { offeredToAgents, behindTheDoor }   from './plugins/agents.ts'
import { resolvePush }                        from './push.ts'
import { notificationChannelName, CHAT_CHANNELS } from './core/channels.ts'
import { chatProvider }                   from './providers/chat/index.ts'
import { bc3Provider, todosConnectedRoute, TODOS_CONNECTED_PATH } from './providers/bc3/index.ts'
import { profileImageRoute, PROFILE_IMAGE_PATH } from './domain/chat/profiles.ts'
import { fileRoute, uploadRoute, FILE_PATH, FILES_PATH, MAX_UPLOAD_BYTES } from './domain/chat/files.ts'
import { connectedRoute, CONNECTED_PATH } from './domain/capture/connect.ts'
import { captureFileRoute, FILE_PATH as CAPTURE_FILE_PATH } from './domain/capture/files.ts'
import { peerKeys, peerRoute, PEER_PATH }     from './peer.ts'
import { createBasecamp }                     from './domain/peer/basecamp.ts'
import { conduitSend, type SendFor }          from './domain/servers/servers.ts'
import { resolveBasecamp, DEV_BASECAMP, DEV_BASECAMP_ORIGIN } from '@frontierjs/cli/core/basecamps.js'
import './workbench.types.ts'

const SCHEMA = new URL('../../db/schema.lite', import.meta.url).pathname
const MIGRATIONS = new URL('../../db/migrations', import.meta.url).pathname
// The queue's own file, beside the main one, so `db:reset` takes both.
const JOBS_DB = env.JOBS_DATABASE_URL || new URL('../../db/workbench-jobs.db', import.meta.url).pathname

export interface WorkbenchAppOptions {
  /** A Litestone client over db/schema.lite. A test hands its own. */
  db?:   { asSystem: () => any }
  /** The pass-phrase and the session digest's secret. Default `WORKBENCH_KEY`. */
  key?:  string
  port?: number
  /** How a push leaves. A test hands a stub so a report never reaches the real ntfy.sh under the developer's own topic. */
  deliver?: typeof fetch
  /** How the Servers screen reaches a provider. A test hands a stub so a list never dials Hetzner or DigitalOcean. */
  serversSend?: SendFor
  /** The Research screen's seams. A test or drive hands a fetcher, a resolver and a stand-in claude. */
  research?: ResearchOptions
  /** The team chat server's address. Default `CHAT_URL`; absent, chat is off. A drive hands the sink's. */
  chatUrl?: string | null
  /** A room's call address, `{room}` for the channel's name. Default `CALL_URL`; absent, /call is off. */
  callUrl?: string | null
  /** Basecamp, the 37signals product, for a post's to-do. Default `BASECAMP_ACCOUNT_ID`, `BASECAMP_TOKEN`, `BASECAMP_API_ORIGIN`; absent, to-dos are off. A drive hands the sink's. */
  todos?: { apiOrigin?: string | null, tokenOrigin?: string | null }
}

// A machine that never ran `fli basecamp:create` still has the dev Basecamp;
// any other name missing from the index is a typo that
// would otherwise send previews somewhere unintended, so it stops the boot.
function previewBasecamp (name: string): { name: string, url: string, peerKeyId?: string | null } {
  try { return resolveBasecamp(name) } catch (err) {
    if (name === DEV_BASECAMP) return { name, url: DEV_BASECAMP_ORIGIN, peerKeyId: null }
    throw err
  }
}

// A test hands its own client, already on its migrations, and is never migrated under.
async function openMigrated (): Promise<{ asSystem: () => any }> {
  await migrateAtBoot(SCHEMA, MIGRATIONS)
  return await createClient({ path: SCHEMA, resolveFrom: 'schema', encryptionKey: env.ENCRYPTION_KEY }) as { asSystem: () => any }
}

export async function buildWorkbenchApp (opts: WorkbenchAppOptions = {}): Promise<App> {
  if (env.NODE_ENV === 'production' && env.ENCRYPTION_KEY === DEV_ENCRYPTION_KEY)
    throw new Error('Workbench refuses to boot in production on the public dev ENCRYPTION_KEY. Set one: openssl rand -hex 32')
  if (env.NODE_ENV === 'production' && (opts.key ?? env.WORKBENCH_KEY) === DEV_WORKBENCH_KEY)
    throw new Error('Workbench refuses to boot in production on the public dev WORKBENCH_KEY. Set one.')
  const db  = opts.db ?? await openMigrated()
  const key = opts.key ?? env.WORKBENCH_KEY

  const auth = createWorkbenchAuth(db, { key })

  const app = createApp({
    db,
    auth,
    // Stated, not probed: under a test runner the entry file is the test.
    // services/ beside this file, ../config above it (`FJS-D1080`).
    root:      import.meta.url,
    principal: standing(db),
    // Loopback by default: this API can start a shell on the machine.
    config:    { hostname: env.HOST, ...(opts.port !== undefined ? { port: opts.port } : {}) },
  } as Parameters<typeof createApp>[0])

  // One instance for every service that sends to it, as Basecamp's was.
  app.own('workbench', createWorkbench({ dir: env.WORKBENCH_DIR || undefined, bin: env.CLAUDE_BIN, env }))
  // The peer a preview is cut in; the key pair is read on the first call, not here.
  const entry    = previewBasecamp(env.BASECAMP)
  const basecamp = createBasecamp({ name: entry.name, url: entry.url, keyId: entry.peerKeyId ?? null, keys: () => peerKeys() })
  app.own('basecamp', basecamp)
  app.own('research', createResearch(opts.research))
  app.own('servers', { sendFor: opts.serversSend ?? conduitSend })

  const login = loginRoute(db, auth, { key, host: env.HOST })
  app.configure(a => {
    a.post(LOGIN_PATH, login)
    a.get(ME_PATH, meRoute(db))
    a.get(PEER_PATH, peerRoute({ basecampUrl: basecamp.url, keyId: basecamp.keyId }))
    a.post(LOGOUT_PATH, logoutRoute(auth))
  })
  app.configure(health())

  // Phone pings. In-app plus push and no mail: Workbench has no mailer, so the
  // plugin declares none and an `email` formatter is never reached. Nothing
  // above it is resolved by a transport (ntfy is a bare fetch), so its place
  // is only before the jobs that send.
  const push = resolvePush()
  app.own('push', push)
  app.configure(notifications({
    db,
    transports: { push: ntfy({ url: push.url, token: push.token, ...(opts.deliver ? { deliver: opts.deliver } : {}) }) },
  }))

  // The socket. A connection joins its own member's channel and nothing else:
  // the inApp driver publishes `notifications created` to
  // `notifications:user:<id>`, and the bell listens there.
  app.configure(channels((a) => {
    a.channels?.on('connection', (session: unknown, conn) => {
      const s = session as { id?: string } | null
      if (!s?.id) return
      a.channel?.(notificationChannelName(s.id)).join(conn)
      for (const name of CHAT_CHANNELS) a.channel?.(name).join(conn)
    })
  }))

  // Jobs under api/src/jobs register themselves; the app's scheduler arms their crons.
  app.configure(caravan({ db: JOBS_DB }))

  // The team chat (`IDEAS/workbench-messages.md`): after caravan, whose queue
  // the backfill rides and whose workers open each linked member's socket.
  const todos = bc3Provider(app, {
    apiOrigin:   opts.todos?.apiOrigin   !== undefined ? opts.todos.apiOrigin   : env.BC3_API_ORIGIN,
    tokenOrigin: opts.todos?.tokenOrigin !== undefined ? opts.todos.tokenOrigin : env.BC3_TOKEN_ORIGIN,
  })
  chatProvider(app, {
    db, url: opts.chatUrl !== undefined ? opts.chatUrl : env.CHAT_URL,
    callUrl: opts.callUrl !== undefined ? opts.callUrl : env.CALL_URL, alongside: todos,
  })
  app.configure(a => {
    a.get(FILE_PATH, fileRoute(app))
    a.get(PROFILE_IMAGE_PATH, profileImageRoute(app))
    // The share app's browser lands here with no Workbench cookie; the pending state is its proof.
    a.get(CONNECTED_PATH, connectedRoute())
    // Basecamp's sign-in lands here the same way; the waiting sign-in's state is its proof.
    a.get(TODOS_CONNECTED_PATH, todosConnectedRoute(app))
    // A capture's bytes for an <img>, <video> or <audio> the page draws from a blob (graded on the member's bearer).
    a.get(CAPTURE_FILE_PATH, captureFileRoute(app))
    a.post(FILES_PATH, uploadRoute(app), { body: 'stream', maxBodySize: MAX_UPLOAD_BYTES } as any)
  })

  // A shell in a pinned checkout or the home folder, behind the door's one member (plugins/workbench-terminal.ts).
  app.configure(function terminalRoute () { workbenchTerminal(app) })

  // POST /mcp, what the `workbench` command line reads (`FJS-D2653`): the chat,
  // the Cloud tab's runs, and nothing else of this machine. `keepAliveMs` under junction's 10s
  // `http.idleTimeout`, or the stream is cut before its first keep-alive.
  app.configure(behindTheDoor(mcp({ name: 'workbench', version: '1.0.0', keepAliveMs: 5_000, narrow: offeredToAgents,
    // One command is several requests, so the default 120 a minute is a dozen commands.
    rateLimit: { max: 600, window: '1 minute' } }), env.HOST))

  // The app's scheduler is armed by `start-work`, so a one-shot boot ticks nothing.
  app.scheduler.every('1 hour', async () => {
    const expired = await sweepSessions(db)
    if (expired) console.log(`[workbench] retention: ${expired} expired sessions dropped`)
  })
  return app
}
