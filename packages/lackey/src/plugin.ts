// The Junction plugin. It holds the db and the turn state, and refuses a boot
// the five tables are missing from.

import type { App, Plugin } from '@frontierjs/junction'
import { LEVELS } from '@frontierjs/junction'
import { DEFAULT_MODEL } from '@frontierjs/conduit-anthropic'
import { LIMITS, setState, stateOf, type AgentConfig, type LackeyBots, type LackeyMask, type LackeyNarrow } from './state.ts'
import { mcpTools } from './tools.ts'
import { onEvent } from './loop.ts'
import { isProduction, mountDevRoute } from './dev.ts'
import { createLackeyService, DEFAULT_SERVICE_NAMES } from './service.ts'

/** The five models `db/lackey.lite` declares, which `fli lackey:install` appends. */
export const MODELS = ['LackeyThread', 'LackeyMessage', 'LackeyApproval', 'LackeyUsage', 'LackeyTask'] as const

export interface LackeyOptions {
  /** The app's Litestone client. Lackey writes its own rows through `asSystem()`. */
  db: unknown
  /** The agent's name, as the person sees it on screen and the model is told. */
  name?:     string
  /** What the app is, in one sentence the model reads first. */
  about?:    string
  /** The Messages API model id. */
  model?:    string
  /** The IANA zone whose calendar day the model is told is today. */
  timeZone?: string
  /** Noun to page, with `{id}` for the record: `{ invoice: '/invoices/{id}/' }`. The model links records by it. */
  routes?:   Record<string, string>
  /** The panel's service: renamed, or `false` for none (an app that mounts its own). */
  services?: false | { lackey?: string | false }
  /**
   * The standing every method of the service requires. USER by default
   * (`FJS-D2444`): a turn spends the app's Anthropic money, and an app's own
   * resolver decides who grades USER. An app that lets any verified sign-up
   * talk to it lowers this to `LEVELS.CREATOR`.
   */
  gate?:     number
  /**
   * Which of the person's tools Lackey offers (`FJS-4765`): `true` keeps
   * `tool`, anything else withholds it, for Lackey alone. mcp's own `narrow`
   * withholds from every caller, the app's `/mcp` route included; this one is
   * passed on each answer Lackey asks for, both doors, so mcp refuses a call to
   * a tool it removed with a `refused` row (`meta.withheld: 'caller'`). It only
   * removes: a tool the person's standing does not reach is never offered.
   *
   * @example
   * lackey({ db, narrow: tool => ['jobs', 'customers'].includes(tool.service) })
   */
  narrow?:   LackeyNarrow
  /**
   * What the model may read of a tool's answer: the result in, the one it is
   * handed out. For text the person may read on screen and Anthropic may not be
   * sent. mcp runs it on every result and refusal in both doors, before the
   * row is stored, so the thread never holds what it removed. One that throws
   * withholds the answer. What the person types is not passed through it.
   *
   * @example
   * lackey({ db, mask: result => redactCards(result) })
   */
  mask?:     LackeyMask
  /**
   * The bots this person may ask, beside the app's own assistant. Each answers
   * its own conversations, and a call it makes goes through only where both
   * the person and the bot's `User` may make it (`FJS-D2589`). The app's
   * `narrow` and `mask` hold for a bot too.
   *
   * @example
   * lackey({ db, bots: person => person.isAdmin ? [{ id: 'bot-books', name: 'Penny', about: 'You keep the books.' }] : [] })
   */
  bots?:     LackeyBots
}

/**
 * The one channel a person's turn events go to. A frame there is sent
 * ungraded, so the name is the boundary: only that person's own connections
 * are joined to it.
 */
export const channelFor = (userId: string | number) => `lackey:user:${userId}`

function agentOf(opts: LackeyOptions): AgentConfig {
  return {
    name:     opts.name ?? 'Assistant',
    about:    opts.about ?? null,
    model:    opts.model ?? DEFAULT_MODEL,
    timeZone: opts.timeZone ?? 'UTC',
    routes:   opts.routes ?? {},
  }
}

// `'x' in db` is how a Litestone client is probed; `$softDelete` names every
// model, soft-deleting or not.
const hasModel = (db: unknown, model: string) =>
  !!db && model in ((db as { $softDelete?: Record<string, boolean> }).$softDelete ?? {})

// A client opened without tenancy may throw on the read rather than answer null.
const tenancyOf = (db: unknown): { strategy?: string } | null => {
  try { return (db as { $tenancy?: { strategy?: string } | null } | null)?.$tenancy ?? null } catch { return null }
}

/**
 * lackey: the in-app agent's Junction plugin. Configure it after mcp, whose
 * projection is where the agent's tools come from.
 *
 * @example
 * app.configure(mcp({ name: 'shop' }))
 * app.configure(lackey({ db }))
 */
export function lackey(opts: LackeyOptions): Plugin {
  if (opts.narrow !== undefined && typeof opts.narrow !== 'function')
    throw new TypeError(`[lackey] narrow is a function (tool, principal) => boolean, got ${typeof opts.narrow}`)
  if (opts.mask !== undefined && typeof opts.mask !== 'function')
    throw new TypeError(`[lackey] mask is a function (result, tool, principal) => result, got ${typeof opts.mask}`)
  if (opts.bots !== undefined && typeof opts.bots !== 'function')
    throw new TypeError(`[lackey] bots is a function (person) => { id, name, about?, narrow? }[], got ${typeof opts.bots}`)
  const narrow = opts.narrow ?? null
  const mask   = opts.mask ?? null
  return {
    name: 'lackey',
    // Junction refuses a missing or later-configured mcp before any boot(), so
    // the wrong order fails at startup rather than at the first tool call.
    requires: ['mcp'],

    register(app: App) {
      setState(app, {
        db:        opts.db,
        agent:     agentOf(opts),
        limits:    { ...LIMITS },
        tools:     mcpTools(app, () => stateOf(app).limits, { narrow, mask }),
        narrow,
        mask,
        bots:      opts.bots ?? null,
        turns:     new Map(),
        slots:     new Map(),
        inflight:  new Set(),
        listeners: new Set(),
        dev:       { tokens: new Map(), command: 'claude', cwd: null, held: new Map() },
      })
      // A deployed app never answers on the dev door's route, so a leaked token there opens nothing.
      if (!isProduction()) mountDevRoute(app)
    },

    // Notifications skips its push service when PushSubscription is absent,
    // because push is optional. Nothing here runs without its tables, so a
    // missing one refuses the boot: found at the first message, it would be a
    // person's turn that fails.
    async boot(app: App) {
      // A turn's tool calls carry no host or headers to name a tenant by, and
      // every row is written through one client: under per-tenant files one
      // tenant's thread would read another's records (`FJS-D2446`).
      if (tenancyOf(opts.db)?.strategy === 'database') {
        throw new Error(
          '[lackey] this app runs `tenancy { strategy database }`, which Lackey does not support yet: ' +
          'a turn could not tell which tenant\'s database its tool calls belong to. Remove lackey() from this app.'
        )
      }
      const missing = MODELS.filter(model => !hasModel(opts.db, model))
      if (missing.length) {
        throw new Error(
          `[lackey] this app's schema has no ${missing.join(', ')}. ` +
          'Run `fli lackey:install` to append the five Lackey models to db/schema.lite, then migrate.'
        )
      }

      // In boot() so the app's own services all exist and a collision is seen.
      const name = opts.services === false ? false : opts.services?.lackey ?? DEFAULT_SERVICE_NAMES.lackey
      if (name) {
        if (app.services.has(name)) {
          throw new Error(
            `[lackey] service '${name}' is already registered by this app. Rename or drop ` +
            `this package's: lackey({ services: { lackey: 'other-name' | false } }).`
          )
        }
        app.services.register(createLackeyService(app, name, opts.gate ?? LEVELS.USER))
      }

      // An `app.<slot>` no plugin installed throws on read; `in` is the presence test.
      if (!('channels' in app)) {
        // Without a channel nothing reaches the browser while a turn runs: the
        // person sees no progress and no error says why.
        const m = 'lackey: this app has no channels plugin, so a turn\'s progress reaches no browser. Add app.configure(channels()) before lackey().'
        const log = (app as { logger?: { warn?: (m: string) => void } }).logger
        log?.warn ? log.warn(m) : console.warn(`[lackey] ${m}`)
        return
      }
      const live = app as unknown as {
        channels: { on(event: 'connection', fn: (session: unknown, conn: unknown) => void): () => void }
        channel(name: string): { join(conn: unknown): unknown; send(event: string, data: unknown): void }
      }
      // Joined here and not in the app's channels file: a person whose socket
      // nobody joined sees no progress and no error says why.
      live.channels.on('connection', (session, conn) => {
        const id = (session as { id?: unknown } | null)?.id
        if (id != null && id !== '') live.channel(channelFor(String(id))).join(conn)
      })
      // `<service> <verb>` is the frame name the browser client routes to a service's listeners.
      const prefix = name || DEFAULT_SERVICE_NAMES.lackey
      onEvent(app, event => live.channel(channelFor(event.userId)).send(`${prefix} ${event.type}`, event))
    },

    // A turn cut off by the process exiting leaves its tool_use without a
    // result; stopping it first writes the results and the note.
    async shutdown(app: App) {
      const st = stateOf(app)
      for (const turn of st.turns.values()) turn.abort()
      while (st.inflight.size) await Promise.allSettled([...st.inflight])
    },
  }
}
