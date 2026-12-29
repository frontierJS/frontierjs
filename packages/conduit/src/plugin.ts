// ============================================================
// Conduit — Junction Plugin
//
// Usage:
//   import { conduit }          from '@frontierjs/conduit'
//   import { createSQLiteStore } from '@frontierjs/conduit/stores/sqlite'
//
//   app.configure(conduit({
//     store:   createSQLiteStore(db),
//     targets: [hetznerTarget, githubTarget],
//   }))
//
//   // Anywhere after configure():
//   const result = await app.conduit.send({ target: 'provider:hetzner', ... })
// ============================================================

import type { App, Plugin } from '@frontierjs/junction'
import { NotFound, createService, errorResponse, fromStatusCode, requestMeta, warnEffectInDrain } from '@frontierjs/junction'
import { createConduit }    from './conduit.ts'
import { createTraceContext, parseTraceparent, traceIdFrom } from './trace.ts'
import type { ConduitOptions, ConduitRequest, CredentialCaller, IConduit } from './types.ts'
import type { Receiver, BrokerReceiver, ReceivedEvent } from './receive.ts'
import { assertClaim } from './mirror.ts'
import type { ClaimedModel } from './mirror.ts'

// ─── App augmentation ────────────────────────────────────────
// Adds app.conduit to Junction's App type across the entire project.

// Augments Junction's `AppConduit` — the interface `App.conduit` points at —
// rather than redeclaring `App.conduit` itself.
//
// Redeclaring the property does not work: declaration merging requires every
// declaration of a property to have an identical type, and Junction already
// declares `conduit?: AppConduit` so its own email plugin can read the field
// without depending on this package. Two conflicting declarations mean the
// augmentation loses and `app.conduit` resolves to `{}` at every call site.
//
// `App.conduit` stays optional on Junction's side, so an app that installs
// this package but never calls configure(conduit()) is still typed honestly.
declare module '@frontierjs/junction' {
  interface AppConduit extends IConduit {}
}

// ─── Trace propagation ───────────────────────────────────────

/**
 * The default `trace`, and the reason there is one.
 *
 * `createTraceContext` shipped with nobody wiring it, so nothing this app sent
 * carried a correlation id or a `traceparent` — measured with a recorder, an
 * inbound request stating both produced an outbound call carrying neither, and
 * a target's logs could not be joined to the request that caused them
 * (`FJS-742`). Every ingredient was already here: junction holds the
 * correlation id on `requestMeta()` and conduit's default correlation header is
 * already `X-Request-Id`. What was missing is that they were never introduced.
 *
 * It is a DEFAULT and not a behavior: `createConduit({ trace, ...opts })`
 * puts it under the caller's, so an app wiring its own tracer replaces this
 * whole thing rather than fighting it, and `trace: () => null` turns it off.
 *
 * It reaches only a target declaring `trace: true`. Junction writes the
 * correlation id on every audit row of the request, so a third party holding
 * it and a user's query holds the join to who typed it (`FJS-1413`, `FJS-D507`).
 *
 * Outside a request — a job, a script, boot — `requestMeta()` answers
 * undefined, and a fresh trace per call is then the correct answer rather than
 * a missing one: there is no inbound request for the call to hang off.
 */
function junctionTrace() {
  return createTraceContext({
    current: () => {
      const meta = requestMeta()
      if (!meta) return null

      // An upstream trace wins over one derived here. Continuing it is the
      // whole point — a derived id would make this process the root of a
      // trace the caller is already in the middle of.
      const upstream = parseTraceparent(meta.traceparent)
      if (upstream) return upstream

      const traceId = traceIdFrom(meta.correlationId)
      return traceId ? { trace_id: traceId } : null
    },
    correlationId: () => requestMeta()?.correlationId,
  })
}

// ─── Whose credential ────────────────────────────────────────

// Whose credential a per-caller target spends (`FJS-D848`): the call in
// progress — the tenant junction scoped it to, or the one Caravan re-bound for
// a job, and the principal — read here and never taken from the caller. A
// request stating its own `who` is refused: a tenant passed as an argument is a
// tenant a bug can choose. Only `grant` is the caller's, since nothing ambient
// says which of an account's logins to a vendor one request means.
function callerOf(app: App, verb: 'send' | 'stream', req: ConduitRequest): CredentialCaller {
  if (req.who !== undefined)
    throw new TypeError(
      `[conduit] app.conduit.${verb}({ target: '${req.target}' }) states \`who\`. Under junction whose credential a ` +
      `${verb} spends is read from the call in progress (app.runAs, or the tenant a job was dispatched for); ` +
      `name one of several logins with \`grant\`.`,
    )
  return {
    tenant:    app.tenant(),
    principal: requestMeta()?.user?.id ?? null,
    grant:     req.grant ?? null,
  }
}

// ─── Plugin factory ──────────────────────────────────────────

export function conduit(opts: ConduitOptions = {}): Plugin {
  // One conduit PER APP, created in register().
  //
  // This used to be created here, at factory time, so a single plugin object
  // configured on two apps gave both the same conduit — and the second
  // register() overwrote the first's app.conduit. boot() worked around that by
  // closing over `instance` rather than reading app.conduit, which made
  // shutdown of one app destroy the other's conduit. The type never said any
  // of this; only a comment did.
  //
  // Creating per app makes reuse actually correct, and lets the lifecycle
  // hooks read the instance off the app they were handed. register() stays
  // synchronous, which is what the factory-time instance was protecting.
  const instances = new WeakMap<App, IConduit>()
  const booted    = new WeakSet<App>()

  const conduitFor = (app: App, phase: string): IConduit => {
    const instance = instances.get(app)
    if (!instance) {
      throw new Error(
        `[conduit] ${phase}() ran for an app that never had register() called. ` +
        `Configure the plugin with app.configure(conduit(...)) before starting.`
      )
    }
    return instance
  }

  return {
    name: 'conduit',

    // register() runs at configure() time — synchronous setup only.
    // Creates this app's conduit, attaches it, wires metrics, and registers
    // the management service.
    register(app: App): void {
      const instance = createConduit({
        trace: junctionTrace(),
        registerReadiness: (name, check) => app.registerReadiness(name, check),
        ...opts,
      })
      instances.set(app, instance)

      // own() rather than `app.conduit = instance`: a second plugin
      // owning the same name used to win silently and leave this one dead.
      // send() warns from an afterCommit effect (FJS-D659); the core stays
      // junction-free, so the plugin is where it learns where it runs.
      const send = instance.send
      instance.send = ((req) => {
        warnEffectInDrain('app.conduit.send()')
        return send({ ...req, who: callerOf(app, 'send', req) })
      }) as IConduit['send']
      // Not itself a generator: a generator's body waits for the first read, and
      // a stream read after its call has ended would then spend nobody's login,
      // or the login of whichever call was reading.
      const stream = instance.stream
      instance.stream = (req) => stream({ ...req, who: callerOf(app, 'stream', req) })
      // The route is mounted here and the order runs in the core, which stays
      // junction-free: `app.post` puts the path under `apiPrefix` like every
      // route the app registers, and the handler runs inside the request scope,
      // so an `apply` that sends through conduit carries the delivery's trace.
      // Refusals and failures are logged with the reason the body withholds.
      // A receiver on a broker target gets no route: its frames arrive on a
      // socket conduit dialed, and a route would let anyone post one.
      const receive = instance.receive as (r: unknown) => void | Promise<void>
      instance.receive = ((receiver: Receiver<unknown, ReceivedEvent, unknown> | BrokerReceiver) => {
        if ('target' in receiver) return receive(receiver)
        receive(receiver)
        app.post(receiver.path, async (ctx) => {
          const received = await instance.accept(receiver.path, {
            method:  ctx.method,
            path:    ctx.path,
            query:   new URL(ctx.$raw.url).search,
            route:   ctx.route ?? {},
            headers: ctx.headers,
            rawBody: ctx.rawBody ?? '',
            body:    ctx.body,
          }, Math.floor(Date.now() / 1000))
          if (received.reason) {
            const line = `[conduit] ${receiver.provider} ${receiver.path} ${received.result} — ${received.reason}`
            if (received.result === 'failed') app.logger.error(line)
            else if (received.result === 'refused') app.logger.warn(line)
          }
          // A refusal leaves through junction's one serializer, as any route's
          // does; the sentence is still the only thing said of why.
          if (received.status >= 400) {
            const sentence = (received.body as { error?: unknown } | null)?.error
            return errorResponse(fromStatusCode(received.status, typeof sentence === 'string' ? sentence : undefined), undefined, app)
          }
          return ctx.json(received.body, received.status)
        })
      }) as IConduit['receive']
      // A claim made before start is checked at boot, against the schema the
      // app booted with; one made after is checked as it is made.
      const mirror = instance.mirror
      instance.mirror = (claim) => {
        if (booted.has(app)) {
          assertClaim(claim)
          refuseClaims(app, Object.entries(claim.models).map(([model, m]) =>
            ({ provider: claim.provider, model, accessor: '', key: m.key })))
        }
        mirror(claim)
      }
      app.own('conduit', instance)

      // Wire into Junction's /metrics endpoint. Called straight rather than
      // behind a presence check: this plugin imports Junction's own App type,
      // so a missing seam is a compile error here instead of metrics that
      // quietly stop appearing.
      app.registerMetricsSource('conduit', () => instance.stats())

      if (opts.management) {
        registerManagementService(app, instance, opts.management)
      }
    },

    // boot() runs during app.start() — safe to do async work here.
    // Initializes the store and loads any static targets from opts.targets.
    async boot(app: App): Promise<void> {
      const instance = conduitFor(app, 'boot')
      await instance.init()
      refuseClaims(app, instance.claimed())
      booted.add(app)
    },

    // ready() fires after the server is listening.
    // Reserved for warming up persistent outbound connections
    // (e.g. WebSocket transport pre-connect) — nothing needed yet.
    ready(_app: App): void {},

    // shutdown() runs during app.stop() — close open WS connections cleanly.
    // Destroys THIS app's conduit, so stopping one app cannot tear down another's.
    async shutdown(app: App): Promise<void> {
      await conduitFor(app, 'shutdown').destroy()
    },
  }
}

// ─── Mirror claims against the schema ────────────────────────

type ParsedModel = { name: string; attributes: Array<{ kind: string; key?: string }> }

function schemaModels(app: App): ParsedModel[] | null {
  // A Litestone client throws on a property it lacks, so every read is `in`-guarded.
  const db = app.db as Record<string, unknown> | undefined
  const fromDb = db && typeof db === 'object' && '$schema' in db ? (db.$schema as { models?: ParsedModel[] }) : undefined
  const fromTenants = (app.tenants as { schema?: { models?: ParsedModel[] } } | undefined)?.schema
  return (fromDb ?? fromTenants)?.models ?? null
}

/**
 * Boot's refusals (`FJS-D1125`), all named in one throw: a claim on a model
 * the schema lacks forwards a write nothing lands; one on a model that is not
 * `@@mirror` would let the Provider overwrite an app's own rows; a key that
 * disagrees with `@@mirror(key:)` matches every answer to no row and inserts
 * a duplicate per write; and `@@transitions` on one is a rule its forward
 * cannot grade.
 */
function refuseClaims(app: App, claimed: ClaimedModel[]): void {
  if (!claimed.length) return
  const models = schemaModels(app)
  const lines: string[] = []
  for (const c of claimed) {
    const at = `mirror claim '${c.provider}' names ${c.model}`
    if (!models) { lines.push(`${at}, and the app has no schema — a mirrored model is a model in db/schema.lite`); continue }
    const model = models.find(m => m.name === c.model)
    if (!model) { lines.push(`${at}, and the schema has no model ${c.model}`); continue }
    const declared = model.attributes.find(a => a.kind === 'mirror')
    if (!declared) { lines.push(`${at}, and ${c.model} is not @@mirror — declare @@mirror(key: ${c.key}) on it, or leave it out of the claim`); continue }
    if (declared.key !== c.key)
      lines.push(`${at} keyed by '${c.key}', and ${c.model} declares @@mirror(key: ${declared.key})`)
    // A forward grades the row policies through `$checkWrite`, which grades no
    // move; a machine on a mirrored row would be the Provider's to refuse.
    if (model.attributes.some(a => a.kind === 'transitions'))
      lines.push(`${at}, and ${c.model} declares @@transitions — a forwarded write grades no move (FJS-D1162). Leave it out of the claim and write its verbs by hand`)
  }
  if (lines.length) throw new Error(`[conduit] ${lines.join('\n  ')}`)
}

// ─── Management service ──────────────────────────────────────
// Registered as a Junction service so it goes through the full
// hook pipeline — auth, logging, error handling all apply.
//
// Exposes:
// Registered as a service, so these sit under the app's `apiPrefix` — which
// Junction defaults to '' (services at /{service}), not '/api':
//   find   → GET    {apiPrefix}/<path>       — list all registered targets
//   get    → GET    {apiPrefix}/<path>/:id   — resolve a single target
//   remove → DELETE {apiPrefix}/<path>/:id   — deregister a target by ID
//
// <path> must be a single path segment — see the check below.
//
// Disabled by default. Enabling it requires saying who may reach it:
//
//   conduit({ management: { gate: 7 } })               // a level on the app's ladder
//   conduit({ management: { hooks: { before: { all: [authenticate()] } } } })
//   conduit({ management: { public: true } })          // deliberate, documented
//
// Descriptors returned here carry credential *refs* only — the secret
// material lives behind the CredentialResolver and is never loaded into
// a descriptor. But these routes still enumerate every target in the
// system and can deregister them, so "forgot to add the hook" must not be
// a silently reachable state.

function registerManagementService(
  app:        App,
  instance:   IConduit,
  management: NonNullable<ConduitOptions['management']>
): void {
  const name = management.path ?? 'conduitTargets'

  // Structural problems first — a path that can never route is worth
  // reporting before a policy decision that only matters once it can.
  //
  // Junction registers service routes as `{apiPrefix}/{service}`, and
  // `{service}` matches exactly one path segment. A name containing a slash
  // registers fine and then never routes — every request 404s with no
  // indication why. Fail at configure() instead, where the stack points at
  // the call site.
  if (name.includes('/')) {
    throw new Error(
      `[conduit] management path '${name}' contains a '/'. Junction service ` +
      `names are a single path segment — use '${name.replace(/\//g, '-')}' instead.`
    )
  }

  // Fail closed, loudly, at configure() — rather than serving an open endpoint.
  if (management.gate === undefined && !management.hooks && !management.public) {
    throw new Error(
      `[conduit] management routes need an access decision. Grade them on the app's ladder:\n` +
      `  conduit({ management: { gate: 7 } })\n` +
      `or attach auth:\n` +
      `  conduit({ management: { hooks: { before: { all: [authenticate()] } } } })\n` +
      `or opt out explicitly if your app already authenticates every service:\n` +
      `  conduit({ management: { public: true } })`
    )
  }

  // Named, so the service answers these three and 405s the rest rather than
  // reaching a base CRUD verb that has no model under it.
  const gate = management.gate
  app.services.register(createService({
    name,
    methods: (['find', 'get', 'remove'] as const).map(method => gate === undefined ? method : { method, gate }),
    ...(management.hooks ? { hooks: management.hooks as never } : {}),

    async find(_ctx) {
      return instance.list()
    },

    async get(ctx) {
      const target = await instance.resolve(String(ctx.id))
      if (!target) throw new NotFound(`Conduit target '${ctx.id}' not found`)
      return target
    },

    async remove(ctx) {
      const target = await instance.resolve(String(ctx.id))
      if (!target) throw new NotFound(`Conduit target '${ctx.id}' not found`)
      await instance.deregister(String(ctx.id))
      return target
    },
  }))
}


