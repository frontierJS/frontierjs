/*
 * plugin.ts — the agent surface, mounted inside the API that is already running.
 *
 * ── Why a plugin and not a process ───────────────────────────────────────────
 *
 * stdio carries no request, so an MCP server spoken to over stdin has to boot
 * the app itself — and a boot here is not a read-only act. Every plugin's
 * `boot()` runs: Caravan starts a SECOND worker on `jobs.db` and begins claiming
 * the shop's payroll and dunning jobs, the migration differ runs against the
 * database, and any plugin that fails takes the agent surface down with it.
 * Two processes also means two event buses, so a write an agent makes announces
 * to nobody the open browser tabs are listening to, and a session revoked
 * mid-episode closes a socket that this process does not have.
 *
 * Mounted here, none of that is true: one boot, one worker, one bus, the real
 * `Host` header, and the standing re-read per request. It is `FJS-D258`'s
 * one-execution-path argument taken one process further.
 *
 * ── The two traps this file is arranged around ───────────────────────────────
 *
 *   1. The SSE keep-alive outlives the socket. The SDK's default interval is
 *      15s and Bun's idle timeout — junction's `http.idleTimeout` default — is
 *      10s, so the stream is cut five seconds before the frame that would have
 *      held it open. Measured: dead at 12s, alive past 13s with the interval
 *      under the timeout.
 *   2. The standing is the APP's, not this file's. `sessionGateLevel` is the
 *      fallback grader and an app that declares `GatePlugin({ getLevel })` has
 *      its own — measured a whole rung apart on basecamp. `principalGateLevel`
 *      asks the Data boundary, which is the only answer that matches what will
 *      actually refuse the call.
 *
 * Nothing here is a boundary (Invariant 6). Every tool this offers is graded
 * again by Litestone when it runs, so a tool wrongly shown costs a turn and a
 * 403 — never an escalation.
 */

import type { McpServer } from '@modelcontextprotocol/server'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import { BadRequest, CALL_OPTIONS_AT, Forbidden, LEVELS, NotFound, Unauthorized, Unavailable, delegateOf, errorBody, errorResponse, isMethodAllowed, normalizePrefix,principalGateLevel, resultData, scopeRefusal, toDataPrincipal, withholdProtected, setCallDb, TOOL_CLASSES } from '@frontierjs/junction'
import type { App, Plugin, ToolClass } from '@frontierjs/junction'
import { rateLimitHook } from '@frontierjs/junction/hooks'
import { AWAIT_META, JOBS_META, awaitJobs, describeOutcome, type JobsReader } from './await.ts'
import { BREADCRUMBS_META, answersOneRow, breadcrumbsFor, describeBreadcrumbs } from './breadcrumbs.ts'

import { projectTools, schemaViews, CRUD } from './projection.ts'

declare module '@frontierjs/junction' {
  interface AppMcp {
    /** One MCP request answered as `user` — what the route does with the session's. */
    answer(request: Request, user: unknown, opts?: AnswerOptions): Promise<Response>
  }
}

/** What an in-process caller says about itself. Never read off the wire. */
export interface AnswerOptions {
  /**
   * Who relayed the call, written to the trail row as `meta.via` (`FJS-D2439`).
   * Informational: the transport a hook sees stays `'mcp'`. Only this argument
   * sets it, so no client can claim to be another caller.
   */
  via?: string
  /**
   * The tool classes this caller takes (`FJS-D2433`); a tool of any other class
   * is withheld from this answer, absent from `tools/list` and answered as an
   * unknown tool when called, with a `refused` trail row. Absent withholds
   * nothing, which is what every outside client is answered. Like `via` it is
   * only ever this argument, so no client can widen it, and the refusal reads
   * it, never `via` (`FJS-D2439`).
   */
  accept?: readonly ToolClass[]
  /**
   * This caller's own guard, run after the app's `narrow` and before `accept`
   * (`FJS-4765`): `true` keeps `tool` and anything else withholds it from this
   * answer alone, so a tool it removes is absent from `tools/list` and a call
   * to it is an unknown tool with a `refused` row, `meta.withheld: 'caller'`.
   * Lackey's `narrow` arrives here, so the app's `/mcp` route is not narrowed
   * with it. It only removes, and a throw fails the answer, as `narrow` does.
   */
  narrow?: (tool: Tool, principal: unknown) => boolean | Promise<boolean>
  /**
   * What this caller is handed of an answer: the result as a client would read
   * it, returned changed or as it came. For text a person may read and a model
   * may not, which no field rule says, since `@guarded` withholds it from the
   * person too. Run on a done call's result and on a refusal's body, before
   * either is serialized. It fails closed: a throw withholds the whole answer
   * and says the call ran. Only this argument sets it, so the app's `/mcp`
   * route answers unmasked.
   */
  mask?: Mask
  /**
   * Ask what a caller may read, not a call an agent made: only the `read`
   * class is offered, whatever `accept` says, and no trail row is written.
   * For an in-process caller comparing two principals' answers, which must
   * not file a call nobody made.
   */
  probe?: boolean
}

/** `answer()`'s `mask`: a result in, the one this caller may be handed out. */
export type Mask = (result: unknown, tool: Tool, principal: unknown) => unknown | Promise<unknown>

/** What `answer()` knows of the in-process caller, already checked; all null over HTTP. */
interface Caller {
  via:    string | null
  accept: ReadonlySet<ToolClass> | null
  narrow: NonNullable<AnswerOptions['narrow']> | null
  mask:   Mask | null
}
const OUTSIDE: Caller = { via: null, accept: null, narrow: null, mask: null }
const PROBE_ACCEPT: ReadonlySet<ToolClass> = new Set(['read'])
import type { Projection, SchemaViews, ServiceShape, Tool } from './projection.ts'

export interface McpOptions {
  /** Where the endpoint mounts, under the app's own api prefix. */
  path?: string
  /** What the server calls itself to a client. Defaults to the app's name. */
  name?: string
  version?: string
  /**
   * How often the open SSE stream sends a keep-alive frame.
   *
   * Must be UNDER the app's `http.idleTimeout`, which defaults to Bun's 10
   * seconds. The SDK's own default is 15s, which is above it — a stream that
   * dies before its first keep-alive, every time.
   */
  keepAliveMs?: number
  /**
   * The longest a `_meta: { 'frontierjs/await': true }` call is held for its
   * jobs (`FJS-D406`). Past it the call answers with where each job had got to.
   */
  awaitMs?: number
  /**
   * Guard: whether this caller is offered `tool` — `true` offers it and
   * anything else withholds it (`FJS-D407`).
   *
   * For an axis a standing is not: an API key's scopes, a plan's features.
   * The projection grades a LEVEL and a key's declared scopes (`FJS-D916`); a
   * rule an app holds in its own hook is invisible to both, so this is where
   * it withholds what that rule would refuse. It can only REMOVE — a tool it withholds is not registered and
   * cannot be called here, a tool it allows was already graded — so a wrong
   * answer costs an affordance and never a grant. A throw fails the list,
   * since a list after a broken guard is wrong in an unknown direction.
   *
   * A rule that IS a level belongs in `@@gate` or `methods: [{ method, gate }]`,
   * where the boundary enforces it too; restating one here is a second origin.
   */
  narrow?: (tool: Tool, principal: unknown) => boolean | Promise<boolean>
  /**
   * The MCP App views this surface offers a host that renders them (`FJS-D955`).
   *
   * `root` is the directory `fli mcp:build` wrote — one `<Model>.html` per
   * resource file, absolute, read once at boot. Absent, every tool is text-only.
   * A model with no file is offered no view and nothing is said, since text is
   * not wrong; a `root` that is relative or not a directory REFUSES the boot,
   * because the mistake that hides is the whole surface gone in production
   * with every tool still answering.
   */
  ui?: { root: string }
  /**
   * Calls one principal may make in a window, or `false` for none (`FJS-D703`,
   * `FJS-D2183`). Defaults to 120 a minute, keyed by the signed-in user and by
   * address for an anonymous caller.
   *
   * On by default because an agent in a loop does not slow down on errors, and
   * on SQLite its writes queue every other caller's behind them. Counted per
   * process and reset on restart (`FJS-D1193`).
   */
  rateLimit?: { max: number; window: string } | false
}

const DEFAULT_KEEP_ALIVE_MS = 5_000
const DEFAULT_RATE_LIMIT    = { max: 120, window: '1 minute' }
const DEFAULT_AWAIT_MS      = 10 * 60_000
const AWAIT_POLL_MS         = 500

export function mcp(opts: McpOptions = {}): Plugin {
  const path = opts.path ?? '/mcp'

  let views:     SchemaViews | null     = null
  let shapes:    ServiceShape[]         = []
  let trail:     string | null          = null
  let documents: Map<string, string> | null = null
  let signIn = false

  // Devtools' `app.mcp.answer` is not counted: it is a person at the console,
  // already signed in to devtools, not an agent on the wire.
  const limiter = opts.rateLimit === false ? null : rateLimitHook({ ...DEFAULT_RATE_LIMIT, ...opts.rateLimit })

  return {
    name: 'mcp',

    register(app: App) {
      const handler = async (ctx: RouteCtx<typeof app>) => {
        if (!views) throw new Unavailable('The MCP surface is not ready yet.')
        // A connector starts a sign-in only on a 401, and refreshes an expired
        // token only on one, so a Bearer that did not verify is answered the
        // same as none (`FJS-D1924`).
        if (signIn && !ctx.user) {
          const request = (ctx.$raw as { $req: Request }).$req
          throw new Unauthorized('Sign in to use this App over MCP.', null, null, {
            resource_metadata: resourceMetadataUrl(app, request, path),
            ...(ctx.headers.authorization ? { error: 'invalid_token' } : {}),
          })
        }
        limiter?.(ctx as never)
        return answer(app, (ctx.$raw as { $req: Request }).$req, ctx.rawBody, ctx.user ?? null, views, shapes, opts, trail, documents, OUTSIDE)
      }

      // Devtools' `/api/mcp` (the console's `:ask`) answers one request as a
      // declared principal (`FJS-D1428`). It holds no route ctx, so the body
      // is read off a clone and the transport reads the original.
      if (typeof app.own === 'function') app.own('mcp', {
        async answer(request: Request, user: unknown, how: AnswerOptions = {}): Promise<Response> {
          if (!views) return errorResponse(new Unavailable('The MCP surface is not ready yet.'))
          const rawBody = await request.clone().text()
          const via     = typeof how.via === 'string' && how.via ? how.via.slice(0, 40) : null
          return answer(app, request, rawBody, user, views, shapes, opts, how.probe === true ? null : trail, documents, { via, accept: how.probe === true ? PROBE_ACCEPT : acceptOf(how.accept), narrow: narrowOf(how.narrow), mask: maskOf(how.mask) })
        },
      })

      // No `app.all`, so the verbs are listed. DELETE is the client ending a
      // session; in stateless mode the transport answers it without state to
      // drop, and refusing it would read to a client as a broken server.
      app.post(path, handler)
      app.get(path, handler)
      app.delete(path, handler)

      app.get(`${path}/levels`, async (ctx: RouteCtx<typeof app>) => {
        if (!views) throw new Unavailable('The MCP surface is not ready yet.')
        return levels(app, ctx, views, shapes)
      })

      app.get(`${path}/calls`, async (ctx: RouteCtx<typeof app>) => calls(app, ctx, trail))

      // The copy under the prefix is the one 1.1's header names. The root
      // copy is RFC 9728's path-inserted form a client probes with no header,
      // matched at request time because `apiPrefix` can move after
      // `register()` (`FJS-3072`).
      const document = (ctx: RouteCtx<typeof app>, request: Request) => {
        if (!signIn) throw new NotFound()
        return ctx.json(protectedResource(app, request, path))
      }
      app.get(`${WELL_KNOWN}${path}`, (ctx: RouteCtx<typeof app>) => document(ctx, (ctx.$raw as { $req: Request }).$req))
      app.http.router.get(`${WELL_KNOWN}/*`, (ctx: RouteCtx<typeof app>) => {
        const request = (ctx.$raw as { $req: Request }).$req
        const rest    = new URL(request.url).pathname.slice(WELL_KNOWN.length)
        if (rest !== '' && rest !== `${normalizePrefix(app.config.apiPrefix)}${path}`) throw new NotFound()
        return document(ctx, request)
      })
    },

    // Services register during `autoload-services`, which is above `boot-plugins`
    // — so a projection built in `register()` would be built over an empty
    // registry and answer an empty tool list with nothing failing.
    async boot(app: App) {
      // An App with accounts has nothing for a stranger, and an App without
      // them has no sign-in to start.
      signIn    = app._plugins.includes(AUTH_PLUGIN)
      views     = await buildViews(app)
      shapes    = describeAll(app)
      trail     = trailOf((app as { db?: unknown }).db, (await import('@frontierjs/litestone/ddl')).modelToAccessor)
      documents = opts.ui ? readDocuments(opts.ui.root) : null
      if (views) disclose(app, projectTools(shapes, views, 8), documents)
    },

    shutdown() {
      ;(limiter as unknown as { dispose?(): void } | null)?.dispose?.()
    },
  }
}

// ─── what the projection reads ────────────────────────────────────────────────

type RouteCtx<A extends App> = Parameters<Parameters<A['get']>[1]>[0]

/**
 * The three schema views, generated here rather than through `appJsonSchema`.
 *
 * `appJsonSchema` passes `{ mode }` and nothing else, so it cannot ask for the
 * audience or for inlined enums — and the audience is the one option on this
 * path that must never be got wrong. `schemaViews` owns both.
 */
async function buildViews(app: App): Promise<SchemaViews | null> {
  const schema = parsedSchema(app)
  if (!schema) return null

  const { generateJsonSchema, schemaDeclaresAccessRules } = await import('@frontierjs/litestone')
  return schemaViews(schema, generateJsonSchema as never, schemaDeclaresAccessRules as never)
}

/**
 * The parsed schema, from whichever of the two shapes this app has.
 *
 * **`app.db` is absent under `tenancy { strategy database }`** — one
 * `$.db` cannot be many databases, so an app with a tenant registry has
 * no app-wide client at all, and `example` is exactly that shape. Reading only
 * `app.db` answered null there, which this plugin serves as a permanent 503:
 * the flagship app in this repo, and the surface would have been dead on it.
 *
 * `registry.schema` is the declared answer — the parsed schema for a reader that
 * needs declarations and no rows — and it is the right one rather than a
 * fallback: opening a tenant to read `@@gate` off a client would make listing
 * tools CREATE a database file.
 */
function parsedSchema(app: App): unknown {
  const registry = (app as { tenants?: { schema?: unknown } }).tenants
  if (registry?.schema) return registry.schema

  const db = (app as { db?: unknown }).db
  // `in` rather than a property read: a Litestone client THROWS on an unknown
  // property, so the probe is itself a throwing expression (`FJS-673`).
  if (!db || typeof db !== 'object' || !('$schema' in db)) return null
  return (db as { $schema?: unknown }).$schema ?? null
}

function describeAll(app: App): ServiceShape[] {
  const out: ServiceShape[] = []
  for (const name of app.services.list()) {
    const svc = app.services.get(name)
    if (!svc || typeof svc.describe !== 'function') continue
    const d = svc.describe()
    out.push({
      name:        d.name,
      model:       d.model,
      // An agent's call is refused a method declaring transports without mcp.
      methods:     d.methods.filter(m => isMethodAllowed(svc, m, 'mcp')),
      inputs:      d.inputs,
      methodGates: d.methodGates,
      methodClasses: d.methodClasses,
      streamMethods: d.streamMethods,
    })
  }
  return out
}

// ─── where a connector signs in ───────────────────────────────────────────────

/** `@frontierjs/auth`'s plugin name; `mcp` may not import the package. */
const AUTH_PLUGIN = '@frontierjs/auth'

/**
 * Where the protected-resource document is served, on the API's stated origin
 * (`FJS-D1935`); an App that states none is a dev run, answered on the origin
 * it was asked on. Under `apiPrefix` rather than at the root, because a web
 * surface that proxies only the prefix sends the root to its static host, and
 * a connector follows this header before any root probe.
 */
function resourceMetadataUrl(app: App, request: Request, path: string): string {
  return `${originOf(app, request)}${normalizePrefix(app.config.apiPrefix)}${WELL_KNOWN}${path}`
}

const WELL_KNOWN = '/.well-known/oauth-protected-resource'

/**
 * RFC 9728's document. A Claude client refuses a `resource` that is not the
 * MCP URL exactly and reads only the first authorization server, which is
 * the origin alone (`FJS-D1946`) — the same string auth's own document states
 * as its `issuer`.
 */
function protectedResource(app: App, request: Request, path: string) {
  const origin = originOf(app, request)
  return {
    resource:                 `${origin}${normalizePrefix(app.config.apiPrefix)}${path}`,
    authorization_servers:    [origin],
    bearer_methods_supported: ['header'],
  }
}

function originOf(app: App, request: Request): string {
  return app.config.publicUrl ?? new URL(request.url).origin
}

// ─── the SDK ──────────────────────────────────────────────────────────────────

// The SDK and the zod it carries are about a hundred modules, resident for the
// life of every App that mounts this whether or not an agent ever calls, so
// they load on the first request instead of at import.
type Sdk = typeof import('@modelcontextprotocol/server') & typeof import('@modelcontextprotocol/ext-apps/server')
let sdkLoad: Promise<Sdk> | null = null
const loadSdk = (): Promise<Sdk> => sdkLoad ??= Promise.all([
  import('@modelcontextprotocol/server'),
  import('@modelcontextprotocol/ext-apps/server'),
]).then(([server, apps]) => ({ ...server, ...apps }))

// ─── one request ──────────────────────────────────────────────────────────────

async function answer(
  app:     App,
  request: Request,
  rawBody: string | undefined,
  user:    unknown,
  views:  SchemaViews,
  shapes: ServiceShape[],
  opts:   McpOptions,
  trail:  string | null,
  documents: Map<string, string> | null,
  caller: Caller,
): Promise<Response> {
  const sdk   = await loadSdk()
  const level = await standingOf(app, user)
  // Read HERE, in the route, where the request scope is certainly the one the
  // tool call's service calls run in — it is what Caravan stamped on every job
  // they dispatched, and what `--await` looks the jobs up by (`FJS-D406`).
  const correlationId = (app as { correlationId?: () => string | null }).correlationId?.() ?? null
  const { awaiting, renders, called } = readRequest(sdk, rawBody)
  const via = caller.via

  // A key's scopes withhold what the call would refuse, from junction's own
  // reading of them (`FJS-D916`); `narrow` is for a rule the app holds beyond it.
  const projection = projectTools(shapes, views, level)
  const ranked   = dispatchable(projection).tools
  const scoped   = ranked
    .filter(t => scopeRefusal(app.services.get(t.service) ?? {}, t.method, user as { scopes?: string[] } | null) === null)
  const narrowed = opts.narrow ? await narrowTo(scoped, user, opts.narrow) : scoped
  const kept     = caller.narrow ? await narrowTo(narrowed, user, caller.narrow) : narrowed
  const accept   = caller.accept
  const tools    = accept ? kept.filter(t => accept.has(t.class)) : kept

  // The SDK answers a tool it was not handed as unknown and nothing runs, so
  // without this a forged or above-standing call left no trace. The answer on
  // the wire stays the unknown-tool one, so the row is no oracle for which
  // tools exist; a name that exists nowhere writes nothing.
  if (called && !tools.some(t => t.name === called.name)) {
    const found = withheldFrom(called.name, dispatchable({ ...projection, tools: projection.withheld }).tools, ranked, scoped, narrowed, kept)
    if (found) await recordCall(app, { trail, via }, found.tool, called.args, user, { outcome: 'refused', withheld: found.by })
  }

  const name   = opts.name ?? app.config.name
  const server = new sdk.McpServer({ name, version: opts.version ?? '0.0.0' })

  // One answer to *which models have a view here*, read by the resource list
  // and by the tool stamp alike, so a pointer never names a view the same
  // caller is not offered.
  const viewed = documents && renders ? viewedModels(tools, documents) : new Set<string>()
  const call   = { correlationId, awaitMs: opts.awaitMs ?? DEFAULT_AWAIT_MS, offered: tools, defs: views.full, trail, via, renders, mask: caller.mask }
  for (const tool of tools) {
    const view = answersOneRow(tool) && viewed.has(tool.model as string) ? viewUri(name, tool.model as string) : null
    register(sdk, server, app, tool, user, call, view)
  }
  if (documents) offerViews(sdk, server, name, viewed, documents)

  const transport = new sdk.WebStandardStreamableHTTPServerTransport({
    // Stateless: the standing is re-read on every request, so there is nothing
    // worth keeping between two of them. A session here would be a second
    // lifetime beside the app's own, outliving a sign-out.
    sessionIdGenerator: undefined,
    // An awaited call is held open for as long as its jobs run, which is past
    // Bun's idle timeout — so it is answered as a stream, whose keep-alive
    // frames and progress notifications keep the socket alive. Every other
    // call is one JSON answer, as before.
    enableJsonResponse: !awaiting,
    keepAliveMs:        opts.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS,
  })
  await server.connect(transport)

  return transport.handleRequest(request)
}

/**
 * What an agent at each level is offered, and what it is not, with the rule
 * that decided each — `GET {path}/levels`, for an operator's *who can do what*.
 *
 * The same `projectTools` and `dispatchable` the endpoint serves from, over the
 * same `describe()` shapes, so a level's `tools` is the list `tools/list` would
 * answer an agent standing there. Only the app's own services can say what a
 * custom method is and what gate it declared — which is why this is asked of
 * the running app and not worked out from the schema file.
 *
 * `narrow` is not applied: it grades a principal's key or plan, not a level,
 * and an operator asking *what does a USER see* is asking about the level.
 *
 * ADMINISTRATOR and above, since it lays out every rule at every rung and a
 * lower standing has its own list from the endpoint itself. Not a boundary
 * (Invariant 6): it reads declarations, never a row.
 */
async function levels(app: App, ctx: RouteCtx<App>, views: SchemaViews, shapes: ServiceShape[]): Promise<Response> {
  const standing = await standingOf(app, ctx.user ?? null)
  if (standing < LEVELS.ADMINISTRATOR) {
    throw new Forbidden('Only an administrator can see what every level is offered.')
  }

  const out: Projection[] = []
  for (let level = LEVELS.STRANGER; level <= LEVELS.SYSTEM; level++) {
    const p = projectTools(shapes, views, level)
    out.push({ ...p, tools: dispatchable(p).tools })
  }
  return ctx.json({ standing, levels: out })
}

/**
 * What agents did here, newest first — `GET {path}/calls?limit=`, for an
 * operator's *history*. The `mcp.call` entries `recordCall` wrote, read back
 * from the same trail database.
 *
 * ADMINISTRATOR and above, as `/levels` is: it names who called what on which
 * row, across every caller. An app with no trail database records nothing,
 * and says so rather than answering an empty list that reads as *no agent has
 * been here*.
 */
async function calls(app: App, ctx: RouteCtx<App>, trail: string | null): Promise<Response> {
  const standing = await standingOf(app, ctx.user ?? null)
  if (standing < LEVELS.ADMINISTRATOR) {
    throw new Forbidden('Only an administrator can see what every agent did.')
  }
  const limit = Math.min(Math.max(Number(ctx.query.limit) || 100, 1), 500)
  if (!trail) return ctx.json({ recorded: false, calls: [] })
  const rows = await app.withDb(async (db: unknown) => {
    const sys = (db as { asSystem(): Record<string, { findMany(a: unknown): Promise<TrailRow[]> }> }).asSystem()
    return sys[trail]!.findMany({ where: { operation: CALL_OPERATION }, orderBy: { createdAt: 'desc' }, limit })
  })
  return ctx.json({ recorded: true, calls: rows.map(callOf) })
}

/** The tools `narrow` allows, in their order. Only removes. */
async function narrowTo(tools: Tool[], user: unknown, narrow: NonNullable<McpOptions['narrow']>): Promise<Tool[]> {
  const keep = await Promise.all(tools.map(t => narrow(t, user)))
  return tools.filter((_, i) => keep[i] === true)
}

/**
 * What this app grades this caller at.
 *
 * `principalGateLevel` rather than `sessionGateLevel`: an app maps its own
 * standing onto the ladder in `GatePlugin({ getLevel })` and THAT is the mapping
 * every read and write is graded with. Measured on basecamp, a workspace admin
 * is 5 to the schema and 3 to the fallback — a whole rung of tools, offered or
 * withheld wrongly. The principal is passed as an argument rather than read off
 * a scoped client, which is what lets this be asked from a plain route.
 *
 * Under `tenancy { strategy database }` there is no app-wide client to ask, and
 * this falls back to `sessionGateLevel`. That is the right answer for every app
 * that declares no `getLevel` — which is when `$levelOf` is absent and the ask
 * would answer null anyway — and the WRONG one for an app that is both
 * tenant-per-database and declares its own mapping. Named in `PROJECT_STATE.md`
 * rather than papered over: opening a tenant client here to grade a tool LIST
 * would make listing tools create a database file.
 *
 * **The principal is the one the app's resolver answers, not the session.**
 * Under `strategy row` with `createApp({ principal })` the standing is a claim
 * the resolver adds per call — basecamp's `memberRole` — and the session carries
 * none, so every member graded as the same bare sign-in and an owner, an admin
 * and a viewer were offered one identical list. `withDb` runs that resolver.
 */
async function standingOf(app: App, user: unknown): Promise<number> {
  const db = (app as { db?: unknown }).db
  if (!db) return principalGateLevel(db, undefined, toDataPrincipal(user as never), user)
  return app.withDb((scoped, resolved) =>
    principalGateLevel(scoped, undefined, toDataPrincipal((resolved ?? user) as never), resolved ?? user))
}

/**
 * Drop any tool no `ServiceCaller` signature can carry, and name it.
 *
 * `CALL_OPTIONS_AT` is where `CallOptions` sits per method, and a method missing
 * from it is one this Junction has no signature for — `upsert` is the live case.
 * Refused rather than guessed, for `@frontierjs/testing`'s reason: an options
 * object landing one argument early is read as data or as a query and the call
 * runs as STRANGER, which answers an empty result that reads as a correct one.
 */
function dispatchable(p: Projection): { tools: Tool[]; undispatchable: string[] } {
  const ok:  Tool[]   = []
  const bad: string[] = []
  for (const tool of p.tools) {
    if (CRUD.has(tool.method) && CALL_OPTIONS_AT[tool.method] === undefined) bad.push(tool.name)
    else ok.push(tool)
  }
  return { tools: ok, undispatchable: bad }
}

// ─── the views ────────────────────────────────────────────────────────────────

/** The `ui://` URI a host fetches `model`'s view by — one spelling, used by the resource and the tools that point at it. */
export function viewUri(server: string, model: string): string {
  return `ui://${server}/${model}`
}

/**
 * The documents `fli mcp:build` wrote under `root`, by model name.
 *
 * Read whole at boot: the image carries the API and its views from one commit,
 * so a file cannot change under a running server and a read per request would
 * buy nothing. Refused, not defaulted, when `root` is relative (a path resolved
 * from the process's cwd is the derived layout Invariant 3 forbids) or not a
 * directory (`FJS-D955`).
 */
function readDocuments(root: string): Map<string, string> {
  if (!isAbsolute(root)) {
    throw new Error(`mcp: ui.root must be absolute, got '${root}'. fli mcp:build supplies the app's own.`)
  }
  let isDir = false
  try { isDir = statSync(root).isDirectory() } catch { /* answered below */ }
  if (!isDir) {
    throw new Error(`mcp: ui.root '${root}' is not a directory. Run fli mcp:build, or drop the ui option for text-only tools.`)
  }
  const out = new Map<string, string>()
  for (const file of readdirSync(root)) {
    if (!file.endsWith('.html')) continue
    out.set(basename(file, '.html'), readFileSync(join(root, file), 'utf8'))
  }
  return out
}

/**
 * The models this caller is shown a view for: each it holds a one-row tool
 * for AND a document exists for — the projection's answer, read once, after
 * `narrow` and the key's scopes. A model whose every one-row tool is withheld
 * is not in the set, so a standing that cannot call the tool cannot load its
 * screen, and no tool of its points at one.
 */
function viewedModels(tools: Tool[], documents: Map<string, string>): Set<string> {
  return new Set(tools.filter(t => answersOneRow(t) && documents.has(t.model as string)).map(t => t.model as string))
}

/**
 * Register one `ui://` resource per viewed model.
 *
 * `connectDomains` is empty: the view makes no HTTP of its own, every call is
 * the host's `tools/call`. A caller offered no view is answered as a server
 * with no resources — `initialize` declares none and `resources/list` is
 * *method not found* — because the SDK installs the `resources/*` handlers
 * with the first registration and nowhere else; declaring the capability
 * without the handler would tell a host to call what then fails.
 */
function offerViews(sdk: Sdk, server: McpServer, name: string, viewed: Set<string>, documents: Map<string, string>): void {
  for (const model of viewed) {
    const html = documents.get(model) as string
    const uri  = viewUri(name, model)
    sdk.registerAppResource(
      server, model, uri,
      { description: `One ${model}, as its form.`, _meta: { ui: { csp: { connectDomains: [] } } } },
      async () => ({ contents: [{ uri, mimeType: sdk.RESOURCE_MIME_TYPE, text: html }] }),
    )
  }
}

// ─── one tool ─────────────────────────────────────────────────────────────────

interface CallScope {
  correlationId: string | null
  awaitMs:       number
  /** This caller's tool list, which every breadcrumb must name a tool from. */
  offered:       Tool[]
  defs:          SchemaViews['full']
  /** The log model tool calls are recorded in, or null for none. */
  trail:         string | null
  /** The in-process caller that relayed this request, from `answer()`'s third argument; null over HTTP. */
  via:           string | null
  /** Whether the host behind this request renders an MCP App view, as `readRequest` read it. */
  renders:       boolean
  /** The in-process caller's `mask`, or null for the answer as it is. */
  mask:          Mask | null
}

/**
 * What the request's own `_meta` says: whether a `tools/call` asks to be held
 * until its jobs finish, and whether the host renders an MCP App view.
 *
 * The one read of the body, and the capability is read HERE rather than at
 * `oninitialized` (the ext-apps helper's example): a `McpServer` here lives
 * for one HTTP request, so the instance answering `tools/list` never saw
 * `initialize`. The SDK's 2026-07-28 era carries the client's capabilities on
 * every request for that reason; a 2025-era client carries them nowhere a
 * stateless server can read. That silence is UNKNOWN, and unknown is
 * permissive as `x-gate` is in the browser (Invariant 6) — a view is an
 * affordance a host that does not speak the extension ignores, and reading
 * silence as a refusal would make the surface text-only for every host on the
 * older era. A host that declares its capabilities and names no view, or no
 * mime type this server emits, is read as asked.
 */
function readRequest(sdk: Sdk, rawBody: string | undefined): { awaiting: boolean; renders: boolean; called: CalledTool | null } {
  try {
    const body = JSON.parse(rawBody ?? '') as { method?: string; params?: { name?: unknown; arguments?: unknown; _meta?: Record<string, unknown> } }
    const meta = body.params?._meta
    const declared = meta?.[sdk.CLIENT_CAPABILITIES_META_KEY] as Parameters<Sdk['getUiCapability']>[0] | undefined
    const ui = declared === undefined ? undefined : sdk.getUiCapability(declared)
    const name = body.params?.name
    return {
      awaiting: body.method === 'tools/call' && meta?.[AWAIT_META] === true,
      renders:  declared === undefined || (ui !== undefined && (ui.mimeTypes?.includes(sdk.RESOURCE_MIME_TYPE) ?? true)),
      called:   body.method === 'tools/call' && typeof name === 'string'
        ? { name, args: isRecord(body.params?.arguments) ? body.params.arguments : {} }
        : null,
    }
  } catch { return { awaiting: false, renders: true, called: null } }
}

/** The tool a `tools/call` names, as the body says it, before the SDK reads it. */
interface CalledTool {
  name: string
  args: Record<string, unknown>
}

/** Which filter kept a tool from this caller, in the order `answer()` applies them. */
type WithheldBy = 'level' | 'scope' | 'narrow' | 'caller' | 'accept'

/** The tool named `name` that this caller was not offered, and what withheld it; null for a name no tool has. */
function withheldFrom(
  name:     string,
  byLevel:  Tool[],
  ranked:   Tool[],
  scoped:   Tool[],
  narrowed: Tool[],
  kept:     Tool[],
): { tool: Tool; by: WithheldBy } | null {
  const named = (list: Tool[]) => list.find(t => t.name === name)
  const above = named(byLevel)
  if (above) return { tool: above, by: 'level' }
  const tool = named(ranked)
  if (!tool) return null
  return { tool, by: !named(scoped) ? 'scope' : !named(narrowed) ? 'narrow' : !named(kept) ? 'caller' : 'accept' }
}

/** `narrow` as `answer()` reads it: a function, or refused, so a stray value never reads as no guard. */
function narrowOf(narrow: unknown): NonNullable<AnswerOptions['narrow']> | null {
  if (narrow === undefined) return null
  if (typeof narrow !== 'function') throw new TypeError(`[mcp] answer(): narrow is a function (tool, principal) => boolean, got ${typeof narrow}`)
  return narrow as NonNullable<AnswerOptions['narrow']>
}

/** `mask` as `answer()` reads it: a function, or refused, so a stray value never reads as nothing to hide. */
function maskOf(mask: unknown): Mask | null {
  if (mask === undefined) return null
  if (typeof mask !== 'function') throw new TypeError(`[mcp] answer(): mask is a function (result, tool, principal) => result, got ${typeof mask}`)
  return mask as Mask
}

/**
 * One value through the caller's mask. A throw is logged and answered as
 * `null`, never as the unmasked value: the caller asked for something to be
 * hidden and this cannot tell what.
 */
async function masked(app: App, call: CallScope, tool: Tool, user: unknown, value: unknown): Promise<{ value: unknown } | null> {
  if (!call.mask) return { value }
  try {
    return { value: await call.mask(value, tool, user) }
  } catch (err) {
    app.logger.error(`mcp: the caller's mask threw on ${tool.name}, so its answer was withheld: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/**
 * `accept` as `answer()` reads it. A word that is no class is refused rather
 * than dropped: a typo would withhold every tool of the class it meant, and the
 * agent would read the shorter list as everything the app does.
 */
function acceptOf(accept: unknown): ReadonlySet<ToolClass> | null {
  if (accept === undefined) return null
  if (!Array.isArray(accept) || accept.some(c => !(TOOL_CLASSES as readonly unknown[]).includes(c)))
    throw new TypeError(`[mcp] answer(): accept is a list of tool classes (${TOOL_CLASSES.join(', ')}), got ${JSON.stringify(accept)}`)
  return new Set(accept as ToolClass[])
}

/**
 * Register one tool; `view` is the `ui://` URI its answer is shown in, or null
 * for a text-only answer. A viewed tool goes through the extension's wrapper,
 * which mirrors the pointer into the key older hosts read, and `visibility`
 * stays the default: the verbs a view calls back (`patch`) are the model's,
 * offered to the agent as well.
 */
function register(sdk: Sdk, server: McpServer, app: App, tool: Tool, user: unknown, call: CallScope, view: string | null): void {
  const config = {
    description: describeTool(tool),
    // `fromJsonSchema` installs its own default validator when none is passed,
    // so the SDK grades the argument BEFORE this handler runs. That is a
    // second engine over one schema and the two do not agree: `total: "2500"`
    // is refused here and COERCED by the Data boundary, measured. It fails in
    // the safe direction — the surface refuses what the app would have taken,
    // which costs a turn and admits nothing — and the message names the field,
    // so an agent corrects and retries. Passing a pass-through validator is
    // the one-owner answer and is an open question, not an oversight.
    ...(tool.input.schema ? { inputSchema: gradedWhenCalled(sdk, tool.input.schema) } : {}),
    _meta: { [CLASS_META]: tool.class } as Record<string, unknown>,
  }
  const handler = async (args: unknown, ctx: HandlerCtx) => run(app, tool, args, user, call, ctx)
  if (view === null) server.registerTool(tool.name, config, handler as never)
  else sdk.registerAppTool(server, tool.name, { ...config, _meta: { ...config._meta, ui: { resourceUri: view } } }, handler as never)
}

/**
 * `sdk.fromJsonSchema`, compiled when the tool is first called. It compiles as
 * it is built, and every request registers every tool the caller is offered: an
 * App of 300 tools spent 1.5 s of CPU per call grading arguments nobody sent,
 * with the event loop held throughout.
 */
function gradedWhenCalled(sdk: Sdk, schema: Record<string, unknown>): ReturnType<Sdk['fromJsonSchema']> {
  let graded: ReturnType<Sdk['fromJsonSchema']> | null = null
  return { '~standard': {
    version: 1, vendor: 'mcp',
    jsonSchema: { input: () => schema, output: () => schema },
    validate: (data: unknown) => (graded ??= sdk.fromJsonSchema(schema as never))['~standard'].validate(data),
  } } as ReturnType<Sdk['fromJsonSchema']>
}

/** The `_meta` key a listed tool's class rides under (`FJS-D2433`). */
const CLASS_META = 'frontierjs/class'

function describeTool(tool: Tool): string {
  const subject = tool.model ?? tool.service
  const what =
    tool.kind === 'transition'   ? `Runs the '${tool.method}' transition on one ${subject}.` :
    tool.kind === 'custom' ? `Calls '${tool.method}' on the ${tool.service} service.` :
    `${VERB[tool.method] ?? tool.method} ${subject}.`

  // What it takes, in one clause, because a tool with no argument schema is
  // otherwise indistinguishable from one that takes nothing.
  const takes = tool.input.schema
    ? ''
    : ' The seed does not describe this method\'s argument.'
  const frames = tool.stream
    ? ' It answers in frames; this tool waits for them and returns the last.'
    : ''

  return `${what}${takes}${frames}`
}

const VERB: Record<string, string> = {
  find:      'Lists',
  get:       'Reads one',
  create:    'Creates one',
  update:    'Replaces one',
  patch:     'Changes fields on one',
  remove:    'Deletes one',
  restore:   'Restores one deleted',
  aggregate: 'Aggregates over',
}

/**
 * Dispatch one tool call.
 *
 * Through `app.service(name)` and never through `bridge.toContext()`, which is
 * HTTP-shaped: one execution path, or the hook pipeline and the boundary run
 * twice in two arrangements. `{ user }` goes at `CALL_OPTIONS_AT`'s
 * index for the method — absent, the call INHERITS whatever principal is in
 * scope, which in a plugin route is the app's own.
 */
async function run(app: App, tool: Tool, args: unknown, user: unknown, call: CallScope, ctx?: HandlerCtx): Promise<CallResult> {
  const caller = app.service(tool.service) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
  const a      = (args ?? {}) as Record<string, unknown>
  // `'mcp'`, never the `'internal'` an in-process caller defaults to: an agent
  // is outside, and an *is this call from inside* check must say so (`FJS-D609`).
  const opts   = { user, transport: 'mcp' } as Record<string, unknown>
  const since  = Date.now()
  const base   = ctx?.mcpReq?._meta?.[BASE_META]

  try {
    if (base !== undefined) {
      if (!isRecord(base)) throw new BadRequest(`_meta['${BASE_META}'] is the row the writer read, and this is ${Array.isArray(base) ? 'a list' : base === null ? 'null' : typeof base}`)
      opts.base = base
    }
    // `app.service()` is the in-process caller and answers the app whole; an
    // agent is on a wire, so what it is handed is what HTTP would hand it
    // (`FJS-D473`) -- a system write's `@secret` included. Under `strategy
    // database` there is no `app.db`, and with no client the protected list is
    // empty and the row went out whole (`FJS-1835`); `withDb` is the tenant
    // client the call itself just opened, so no database file is created.
    const raw    = await invoke(caller, tool, a, opts)
    const appDb  = (app as { db?: unknown }).db
    const withhold = (db: unknown) => withholdProtected(raw, setCallDb({
      model: (tool.model ?? undefined) as string, service: tool.service,
    }, db))
    const whole  = appDb ? withhold(appDb) : await app.withDb(withhold)
    await recordCall(app, call, tool, a, user, { outcome: 'done', result: whole })
    const shown  = await masked(app, call, tool, user, whole)
    // The call is done and recorded done; only its answer is missing.
    if (!shown) return { content: [{ type: 'text', text: 'The call ran, but its answer could not be prepared and is withheld. Do not repeat it.' }], isError: true }
    const result = shown.value
    const answer: CallResult = { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] }
    // `result` is already the wire shape -- `app.service()` unwrapped it as the
    // socket's `service_result` is unwrapped, a list keeping its envelope and a
    // single being the row -- so a view's relayed call resolves what `forward()`
    // would have, and the client's own `find()`/`get()` read it unchanged.
    // Rebuilding the envelope here would be a second wrap of one answer and
    // would hand `get()` a `{ kind, data }` it never unwraps. The field is an
    // object by the protocol, so a scalar or array answer rides in the text
    // alone; the text stays beside the object for a host that reads only text.
    if (isRecord(result)) answer.structuredContent = result
    if (answersOneRow(tool)) {
      // Read off the row the CALLER was answered, so a foreign key their read
      // withheld names nothing (`FJS-D398`).
      const crumbs = breadcrumbsFor(tool, result, a, call.offered, call.defs as never)
      if (crumbs.length) answer.content.push({ type: 'text', text: describeBreadcrumbs(crumbs) })
      answer._meta = { [BREADCRUMBS_META]: crumbs }
    }
    if (ctx?.mcpReq?._meta?.[AWAIT_META] !== true) return answer
    return await held(app, call, since, ctx, answer)
  } catch (err) {
    const body = await refusalBody(app, tool, err)
    const status = body.status
    await recordCall(app, call, tool, a, user, {
      outcome: status === 401 || status === 403 ? 'refused' : status < 500 ? 'rejected' : 'failed',
      status, ...(status < 500 ? { message: body.detail } : {}),
    })
    // The text is for an agent and the object for a view: the view rebuilds
    // `status`, `errors` and `data` from it as the client does from an HTTP
    // body, and a validation refusal with no `errors` lands nothing under its field.
    const shown = (await masked(app, call, tool, user, body))?.value as typeof body | null | undefined
    if (!shown) return { content: [{ type: 'text', text: 'The call was refused, and the reason is withheld.' }], structuredContent: { status }, isError: true }
    return { content: [{ type: 'text', text: shown.detail }], structuredContent: shown as unknown as Record<string, unknown>, isError: true }
  }
}

/**
 * The refusal body every other wire sends — `errorBody()`, the call's
 * protected values redacted out of `data`, and a 5xx message replaced and
 * logged with the correlation id it is replaced by. A 5xx message can carry a
 * table name or a file path, so it is never re-emitted here on its own.
 *
 * Redaction needs the call's client. When there is none to be had — the
 * tenant would not resolve, which may be the very refusal — `data` goes as
 * null, since a unique violation's `data` can carry the value it collided on.
 */
async function refusalBody(app: App, tool: Tool, err: unknown): Promise<ReturnType<typeof errorBody>> {
  const ctx   = (db: unknown) => setCallDb({ app, model: tool.model ?? undefined, service: tool.service }, db) as never
  const appDb = (app as { db?: unknown }).db
  if (appDb) return errorBody(err, ctx(appDb))
  try {
    return await app.withDb((db: unknown) => errorBody(err, ctx(db)))
  } catch {
    const { data: _held, ...rest } = errorBody(err, ctx(null))
    return rest
  }
}

// ─── the trail ────────────────────────────────────────────────────────────────

/** The one `operation` every tool call is filed under. */
const CALL_OPERATION = 'mcp.call'

type Outcome = 'done' | 'refused' | 'rejected' | 'failed'

interface TrailRow {
  recordId?:  string | null
  actorId?:   string | null
  subjectId?: string | null
  meta?:      Record<string, unknown> | null
  createdAt?: string
}

/**
 * The log model of the app's first trail database — the one `$audit` writes
 * to when no `database` is named — or null when it declares none. A logger
 * database's model is always `<name>Trail`; a SQL one names its own, and the
 * accessor is that model's.
 *
 * Asked of the app-wide client at boot: a scoped client answers `$databases`
 * by throwing. Under `tenancy { strategy database }` there is none, so calls
 * there go unrecorded and `/calls` says so.
 */
function trailOf(db: unknown, accessorOf: (model: string) => string): string | null {
  let dbs: Record<string, { driver?: string, trailModel?: string }> = {}
  // A Litestone client THROWS on an unknown property (`FJS-673`).
  try { dbs = (db as { $databases?: typeof dbs }).$databases ?? {} } catch { return null }
  const found = Object.entries(dbs).find(([, d]) => d?.driver === 'trail' || d?.trailModel)
  if (!found) return null
  const [name, d] = found
  return d.trailModel ? accessorOf(d.trailModel) : `${name}Trail`
}

/**
 * Put one tool call in the app's audit trail: who, which tool, how it ended,
 * and which rows it named. `@@trail` records a write and cannot say it came from
 * an agent, nor see a call that was refused — and the refused call is the one
 * an operator most needs to find.
 *
 * Field NAMES only, never values: an argument can carry anything, and `meta`
 * is written as given with nothing redacting it. Never throws — the call has
 * already been answered, and a trail that cannot be written must not turn a
 * done call into a failed one. It warns instead.
 */
async function recordCall(
  app:   App,
  { trail, via }: Pick<CallScope, 'trail' | 'via'>,
  tool:  Tool,
  a:     Record<string, unknown>,
  user:  unknown,
  how:   { outcome: Outcome; result?: unknown; status?: number; message?: string; withheld?: WithheldBy },
): Promise<void> {
  if (!trail) return
  const data    = tool.method === 'create' ? a : (a.data && typeof a.data === 'object' ? a.data as Record<string, unknown> : {})
  const fields  = Object.keys(data)
  const row     = how.result && typeof how.result === 'object' && !Array.isArray(how.result) ? how.result as { id?: unknown } : null
  const id      = a.id ?? (tool.method === 'create' ? row?.id : undefined)
  const actor   = toDataPrincipal(user as never) as { id?: unknown } | null
  // A bot acting for them made the call, as it makes a write (`FJS-D2589`).
  const acting  = delegateOf(user)
  const key     = (user as { credentialId?: string } | null)?.credentialId
  // Asked of the envelope's owner: a row or a custom answer may hold a `data`
  // array of its own, and counting that would file one answer as a list.
  const rows    = resultData(how.result)
  try {
    await app.withDb(async (db: unknown) => {
      await (db as { $audit(e: Record<string, unknown>): Promise<unknown> }).$audit({
        operation: CALL_OPERATION,
        model:     tool.model ?? tool.service,
        recordId:  id == null ? null : String(id),
        ...(acting ? { actorId: String(acting.id), actorType: acting.type, subjectId: String(actor!.id) }
          : actor?.id != null ? { actorId: String(actor.id), actorType: 'user' } : {}),
        meta: {
          tool: tool.name, kind: tool.kind, method: tool.method, outcome: how.outcome,
          ...(fields.length ? { fields } : {}),
          ...(Array.isArray(rows) ? { count: rows.length } : {}),
          ...(how.status ? { status: how.status } : {}),
          ...(how.message ? { message: how.message } : {}),
          ...(how.withheld ? { withheld: how.withheld } : {}),
          ...(key ? { key } : {}),
          ...(via ? { via } : {}),
        },
      })
    })
  } catch (err) {
    app.logger.warn(`mcp: could not record ${tool.name} in the audit trail: ${(err as Error)?.message}`)
  }
}

/** One trail row as `/calls` answers it. */
function callOf(r: TrailRow) {
  return {
    at:      r.createdAt ?? null,
    actorId: r.actorId ?? null,
    ...(r.subjectId ? { onBehalfOf: r.subjectId } : {}),
    recordId: r.recordId ?? null,
    ...r.meta,
  }
}

interface CallResult {
  content: Array<{ type: 'text'; text: string }>
  /** The first text block, parsed -- present when the answer is an object. */
  structuredContent?: Record<string, unknown>
  isError?: boolean
  _meta?:   Record<string, unknown>
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * The row a write was made against, for `@@sync(field)`'s per-column merge
 * (`FJS-D334`) -- the call option `base`, which no tool argument spells. Sent
 * by an MCP App view's relay (`@frontierjs/sierra/mcp`, which restates the
 * key), and read for any tool as every transport reads it: untrusted input to
 * a comparison, never authority. A host that drops a request's `_meta` sends
 * the write without it, and a moved `@version` then answers 409.
 */
const BASE_META = 'frontierjs/base'

/** The slice of the SDK's handler context this file reads. */
interface HandlerCtx {
  mcpReq?: {
    _meta?:  Record<string, unknown> & { progressToken?: string | number }
    signal?: AbortSignal
    notify?: (n: { method: string; params: Record<string, unknown> }) => Promise<void>
  }
}

/**
 * The call has answered; now wait on the jobs it started, telling the client
 * as each one moves, and answer with where each ended up. A job that is DEAD is
 * reported, not raised: the method did what it was asked, and the second text
 * block is what an agent reading only text is told.
 */
async function held(app: App, call: CallScope, since: number, ctx: HandlerCtx, answer: CallResult): Promise<CallResult> {
  const jobs = ('jobs' in app ? app.jobs : undefined) as Partial<JobsReader> | undefined
  if (!call.correlationId || typeof jobs?.findByCorrelation !== 'function') {
    answer.content.push({ type: 'text', text: 'Nothing to wait on: this app has no job queue this surface can read.' })
    answer._meta = { ...answer._meta, [JOBS_META]: [] }
    return answer
  }

  const token  = ctx.mcpReq?._meta?.progressToken
  const notify = ctx.mcpReq?.notify
  const outcome = await awaitJobs(jobs as JobsReader, call.correlationId, since, {
    timeoutMs: call.awaitMs, pollMs: AWAIT_POLL_MS, signal: ctx.mcpReq?.signal,
    onProgress: token === undefined || !notify ? undefined : (done, total, list) => {
      const moving = list.find(j => j.status !== 'done' && j.status !== 'dead' && j.status !== 'cancelled')
      void notify({ method: 'notifications/progress', params: {
        progressToken: token, progress: done, total,
        message: moving ? `${moving.name}: ${moving.status}` : 'finished',
      } }).catch(() => {})
    },
  })
  answer.content.push({ type: 'text', text: describeOutcome(outcome) })
  answer._meta = { ...answer._meta, [JOBS_META]: outcome.jobs, 'frontierjs/settled': outcome.settled }
  return answer
}

/**
 * A tool's arguments → the service call. An MCP App view builds these
 * arguments in `@frontierjs/sierra/mcp`'s `toolCall()`, which cannot import
 * this, so a shape changed here moves sierra's `test/mcp-relay.test.js` too.
 */
function invoke(
  caller: Record<string, (...a: unknown[]) => Promise<unknown>>,
  tool:   Tool,
  a:      Record<string, unknown>,
  opts:   Record<string, unknown>,
): Promise<unknown> {
  const m = tool.method

  // Every non-CRUD verb is one signature: `call(name, id, data, opts)`. The
  // projection shapes their inputs to match it, which is why a transition carries an
  // id at all.
  if (!CRUD.has(m)) {
    return caller.call(m, (a.id ?? null) as never, (a.data ?? null) as never, opts)
  }

  if (m === 'find') {
    // Directives are an OPTION and never a filter — Invariant 10. Flattened into
    // the query they are refused by name at the bridge, which is the good case;
    // silently treated as a column is the bad one.
    return caller.find((a.query ?? {}) as never, { ...opts, directives: a.directives })
  }
  if (m === 'get' || m === 'remove' || m === 'restore') return caller[m](a.id as never, opts)
  if (m === 'create')                                   return caller.create(a as never, opts)
  if (m === 'patch' || m === 'update')                  return caller[m](a.id as never, (a.data ?? {}) as never, opts)
  return caller[m](a as never, opts)
}

/**
 * Say once, at boot, what this surface could not grade or could not offer.
 *
 * An open tool list and an ungoverned one are the same list to look at, so the
 * three ways this projection can be quietly wrong are stated to the operator
 * rather than left to be noticed: a service whose `model` named no definition
 * (every rule on those rows read as *nothing declared*), two methods that
 * derived one tool name, and a method no `ServiceCaller` signature can carry.
 *
 * At SYSTEM, because these are facts about the app and not about a caller.
 */
function disclose(app: App, p: Projection, documents: Map<string, string> | null): void {
  const warn = (m: string) => app.logger.warn(m)

  // Over no model a verb is graded only by a declared level, so what is worth
  // saying is which verbs declare none — not which services have no model,
  // which a fully declared service like a hub is and should be.
  const open = p.tools.filter(t => t.model === null && t.verdict === 'ungraded').map(t => t.name)
  if (open.length) {
    warn(`mcp: ${open.length} tool(s) on services over no model are graded by nothing: ${open.join(', ')}. ` +
         'Declare a level with methods: [{ method, gate }], or a model: if one exists — a service with no ' +
         '`model:` reports its own name, which is camelCase and plural.')
  }
  for (const clash of p.collisions) {
    warn(`mcp: '${clash.name}' is derived by ${clash.methods.join(' and ')}. Both are withheld — rename one.`)
  }
  const bad = dispatchable(p).undispatchable
  if (bad.length) warn(`mcp: no ServiceCaller signature for ${bad.join(', ')} — withheld.`)

  // A view whose model no tool answers is a file nothing will ever point at —
  // a renamed model, or a build older than the schema.
  const answered = new Set(p.tools.filter(answersOneRow).map(t => t.model))
  const stale    = [...documents?.keys() ?? []].filter(m => !answered.has(m))
  if (stale.length) warn(`mcp: ${stale.map(m => `${m}.html`).join(', ')} name(s) no model a one-row tool answers — rebuild with fli mcp:build.`)
}
