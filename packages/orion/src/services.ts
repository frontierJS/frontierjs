/*
 * services.ts
 *
 * Orion's API: three Junction services over orion's own models. Each is a
 * model service, so a read, a create and a patch are graded by `orion.lite`'s
 * gates and row policies like any other; the methods below are the verbs a row
 * write cannot say.
 *
 *   flows            save a version · activate · pause · archive · unarchive
 *                    run · dryRun · versions · export · import · layout · saveLayout
 *                    nodeTypes · templates · fromTemplate
 *   runs             find · get · steps · definition · cancel · metrics
 *   flowCredentials  the derived verbs alone, at ADMINISTRATOR(5)
 *
 * Who may act on a flow is one test (`FJS-D295`): its owner through
 * their own client, so the schema grades the write; an administrator through the
 * system client once this file has graded them; anybody else is refused. A run
 * started here acts as the flow's owner like every other (`FJS-D276`).
 *
 * `flows` and `runs` broadcast on a channel named for the service; the host
 * joins its connections to it, as it does for its own services.
 *
 * The run metrics are a method on `runs` rather than a `metrics` service,
 * because `/metrics` is junction's own route.
 */

import { BadRequest, Conflict, Forbidden, NotFound, Unauthorized, callerGateLevel, createService, refusePair, $ } from "@frontierjs/junction"
import type { ServiceDefinition, ServiceContext, SessionContext } from "@frontierjs/junction"
import { LEVELS, levelName, levelPasses } from "@frontierjs/toolbelt/gate"

import type { Flow } from "./engine/types"
import type { Runner } from "./runner"

export interface OrionServiceNames {
  flows?:           string | false
  runs?:            string | false
  flowCredentials?: string | false
}

export const DEFAULT_SERVICE_NAMES = { flows: "flows", runs: "runs", flowCredentials: "flowCredentials" } as const

// Every accessor this file reads, on the caller's client and the system's alike.
type Client = any

// What `flows.export` answers and `flows.import` accepts.
export interface FlowFile {
  orion:        1
  name:         string
  description?: string | null
  definition:   Flow
}

// A flow the host ships, which anybody may start a draft from (`FJS-D1360`).
export interface FlowTemplate {
  id:          string
  name:        string
  description: string
  category:    string
  tags:        string[]
  // Compiled by `orion()` at boot, so it carries whatever a flow file's definition does.
  definition:  { nodes: Record<string, unknown>; edges: unknown[]; [key: string]: unknown }
}

export function createOrionServices(deps: {
  runner:     Runner
  names?:     OrionServiceNames
  templates?: FlowTemplate[]
}): ServiceDefinition[] {
  const { runner } = deps
  const templates  = deps.templates ?? []
  const names = { ...DEFAULT_SERVICE_NAMES, ...deps.names }
  const services: ServiceDefinition[] = []

  // ─── who is asking ─────────────────────────────────────────────────────────

  function caller(ctx: ServiceContext): SessionContext {
    const user = ctx.user as SessionContext | null | undefined
    if (!user?.id) throw new Unauthorized("Authentication required")
    return user
  }

  // `$.db` is the call's own client; ctx stays in the signature so every
  // reader below names which call it means.
  const clientOf = (_ctx: ServiceContext): Client => $.db as Client
  // The system client of THIS call's tenant: the caller's own client, lifted.
  // Under row tenancy it keeps the tenant claim, so it still reads and writes
  // one tenant's rows (`FJS-D294`).
  const systemOf = (ctx: ServiceContext): Client => clientOf(ctx).asSystem()
  const tenantOf = (ctx: ServiceContext) => ({ tenant: (ctx.locals.tenantId as string | undefined) ?? null })
  // The app's own mapping, asked of the client its `GatePlugin` grades with
  // (`FJS-D308`). A second copy passed in here graded an administrator one way
  // at the Data boundary and another at the system write (`FJS-1771`).
  const levelOf = (ctx: ServiceContext): number => callerGateLevel(clientOf(ctx), "flow", caller(ctx))

  // ─── who reads ─────────────────────────────────────────────────────────────
  //
  // Every read is the caller's own client. A flow, its versions and layout, a run
  // and its steps are read by their owner and by an administrator, and the row
  // policies say both — `auth().level` is the app's own grade (`FJS-D295`,
  // `FJS-D296`) — so a query, a broadcast and a protected column agree with no
  // help from this file.

  async function readableFlow(ctx: ServiceContext, id: unknown) {
    const flow = await clientOf(ctx).flow.findFirst({ where: { id } })
    if (!flow) throw new NotFound(`No flow '${id}'`)
    return flow
  }

  /**
   * The client a change to this flow is written through: the owner's own, or the
   * system's for an administrator acting on somebody else's (`FJS-D295`). A
   * refusal names both ways in.
   */
  function writerFor(ctx: ServiceContext, flow: { id: string; ownerId: string }, what: string): Client {
    const user = caller(ctx)
    // A flow runs as its owner alone, long after the bot has gone.
    refusePair(user, what)
    if (String(flow.ownerId) === String(user.id)) return clientOf(ctx)
    if (levelPasses(LEVELS.ADMINISTRATOR, levelOf(ctx))) return systemOf(ctx)
    throw new Forbidden(`Only the owner of flow '${flow.id}', or an administrator, may ${what}`)
  }

  // A definition is compiled before it is saved, and a code node needs a caller
  // who could reach the server anyway (`FJS-D272`).
  function assertSavable(ctx: ServiceContext, definition: unknown): Flow {
    if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
      throw new BadRequest("definition must be a flow: an object with nodes and edges")
    }
    const compiled = runner.check(definition)
    if (!compiled.ok) {
      throw new BadRequest(`The flow does not compile: ${compiled.errors.map(e => e.message).join("; ")}`, { errors: compiled.errors })
    }
    const nodes = Object.values((definition as Flow).nodes ?? {})
    const level = levelOf(ctx)
    if (nodes.some(n => n.type === "data.code") && !levelPasses(LEVELS.SYSADMIN, level)) {
      throw new Forbidden(`A flow with a data.code node is saved by ${levelName(LEVELS.SYSADMIN)}(${LEVELS.SYSADMIN}) and above; the caller has level ${level}`)
    }
    return definition as Flow
  }

  // The caller's new draft flow at version 1, in one transaction. A flow file
  // and a template are both made this way.
  function createDraft(ctx: ServiceContext, flow: { name: string; description?: string | null; definition: unknown }) {
    const definition = assertSavable(ctx, flow.definition)
    return clientOf(ctx).$transaction(async (tx: Client) => {
      const created = await tx.flow.create({ data: { name: flow.name, description: flow.description ?? null } })
      await tx.flowVersion.create({ data: { flowId: created.id, version: 1, definition } })
      return tx.flow.update({ where: { id: created.id }, data: { currentVersion: 1 } })
    })
  }

  // Every custom method needs a session, which is what the model's read gate
  // already asks; stated, so a stranger's refusal is a declaration and not the
  // floor junction applies to a method nobody graded.
  function signedIn(...methods: string[]) {
    return methods.map(method => ({ method, gate: LEVELS.USER }))
  }

  // ─── flows ─────────────────────────────────────────────────────────────────

  if (names.flows !== false) services.push(createService({
    name:    names.flows,
    model:   "Flow",
    // Named, so a write made outside this service — an activation another
    // instance polls in, a status the engine moves — reaches a screen. Joining
    // it is the host's decision; a broadcast is graded per recipient.
    channel: names.flows,
    methods: [
      "find", "get", "create", "patch", "remove",
      ...signedIn("save", "versions", "activate", "pause", "archive", "unarchive", "run", "dryRun", "export", "import", "layout", "saveLayout", "nodeTypes", "templates", "fromTemplate"),
    ],

    // A patch moving the status or the version, and a removal, reach this
    // instance's triggers now; the others catch up on their next poll.
    hooks: {
      before: {
        patch:  [(ctx: ServiceContext) => { refusePair(ctx.user, "change a flow") }],
      },
      after: {
        patch:  [async (ctx: ServiceContext) => { await resync(ctx) }],
        remove: [async (ctx: ServiceContext) => { runner.deactivate(String(ctx.id)) }],
      },
    },

    /** A new version of the definition. It becomes current unless the flow is active, which goes through pause and activate. */
    async save(ctx: ServiceContext) {
      const flow       = await readableFlow(ctx, ctx.id)
      const db         = writerFor(ctx, flow, "save a version of it")
      const definition = assertSavable(ctx, (ctx.data as { definition?: unknown } | null)?.definition)

      const system  = systemOf(ctx)
      const last    = await system.flowVersion.findFirst({ where: { flowId: flow.id }, orderBy: { version: "desc" }, select: { version: true } })
      const version = (last?.version ?? 0) + 1
      // Written as system, the version records the administrator who wrote it.
      const byOwner = String(flow.ownerId) === String(caller(ctx).id)
      await db.flowVersion.create({ data: { flowId: flow.id, version, definition, ...(byOwner ? {} : { authorId: caller(ctx).id }) } })

      const current = flow.status !== "active"
      if (current) await db.flow.update({ where: { id: flow.id }, data: { currentVersion: version } })
      ctx.dispatch = await system.flow.findFirst({ where: { id: flow.id } })
      return { flowId: flow.id, version, current }
    },

    /** Every version, newest first, without their definitions. */
    async versions(ctx: ServiceContext) {
      ctx.dispatch = false
      const flow = await readableFlow(ctx, ctx.id)
      return clientOf(ctx).flowVersion.findMany({
        where:   { flowId: flow.id },
        orderBy: { version: "desc" },
        select:  { id: true, version: true, authorId: true, createdAt: true },
      })
    },

    /**
     * Every node type this app's engine knows, each with the JSON Schema its
     * config answers — what an editor offers, and what it builds a node's form
     * from.
     *
     * It is a method on `flows` rather than a service of its own because there
     * is no row: the catalog is the registry's, the same for every caller, and
     * the only thing that varies is which plugins the host installed.
     *
     * Answered whole rather than one type at a time. A screen holding a flow
     * needs the descriptor for every node in it plus every node it may offer,
     * which is the catalog, and 25 small documents down one call beats 25.
     */
    async nodeTypes(ctx: ServiceContext) {
      ctx.dispatch = false
      // A list method answers a list, so the envelope is junction's to add.
      return runner.nodeTypes()
    },

    /**
     * Moves the flow to `active` — graded by the move's own `@gate(5)` on the
     * owner's client — and registers its triggers here. A version that does not
     * compile is refused before the move; a trigger that cannot register, such
     * as a webhook path another flow holds, rolls the move back. The machine
     * has no move from `active` to `draft`, for the system client either
     * (`FJS-D502`), so the move and the registration are one transaction.
     */
    async activate(ctx: ServiceContext) {
      const flow = await readableFlow(ctx, ctx.id)
      const db   = writerFor(ctx, flow, "activate it")
      if (flow.currentVersion === null) throw new Conflict(`Flow '${flow.id}' has no version to activate; save one first`)
      const version = await systemOf(ctx).flowVersion.findFirst({ where: { flowId: flow.id, version: flow.currentVersion } })
      assertCompiles(version?.definition)

      return await db.$transaction(async (tx: Client) => {
        await tx.flow.transition(flow.id, "activate")
        let activation
        try { activation = await runner.activate(flow.id, tenantOf(ctx)) } catch (err) {
          throw new Conflict((err as Error).message)
        }
        const row = await clientOf(ctx).flow.findFirst({ where: { id: flow.id } })
        ctx.dispatch = row
        return { ...row, activation }
      })
    },

    async pause(ctx: ServiceContext)     { return move(ctx, "pause",     "pause it") },
    async archive(ctx: ServiceContext)   { return move(ctx, "archive",   "archive it") },
    async unarchive(ctx: ServiceContext) { return move(ctx, "unarchive", "unarchive it") },

    /** Starts a run by hand, as the flow's owner (`FJS-D295`). The active version must declare a `trigger.manual`. */
    async run(ctx: ServiceContext) {
      ctx.dispatch = false
      const flow = await readableFlow(ctx, ctx.id)
      writerFor(ctx, flow, "run it")
      const payload = (ctx.data as { payload?: unknown } | null)?.payload ?? null
      return { runId: await runner.start(flow.id, { payload, by: caller(ctx).id }, { via: "trigger.manual", ...tenantOf(ctx) }) }
    },

    /** Runs a version as the owner, rolled back and with nothing sent (`FJS-D283`). */
    async dryRun(ctx: ServiceContext) {
      ctx.dispatch = false
      const flow = await readableFlow(ctx, ctx.id)
      writerFor(ctx, flow, "dry-run it")
      const data = (ctx.data ?? {}) as { trigger?: unknown; version?: number }
      const { record, notSent } = await runner.dryRun(flow.id, data.trigger ?? {}, { version: data.version, ...tenantOf(ctx) })
      return { status: record.status, error: record.error ?? null, nodeStates: record.nodeStates, notSent }
    },

    /** A version as a file for review (`FJS-D277`) — the current one unless `data.version` names another. */
    async export(ctx: ServiceContext): Promise<FlowFile> {
      ctx.dispatch = false
      const flow   = await readableFlow(ctx, ctx.id)
      const number = (ctx.data as { version?: number } | null)?.version ?? flow.currentVersion
      const row    = number === null ? null : await clientOf(ctx).flowVersion.findFirst({ where: { flowId: flow.id, version: number } })
      if (!row) throw new NotFound(`Flow '${flow.id}' has no version ${number}`)
      return { orion: 1, name: flow.name, description: flow.description ?? null, definition: row.definition }
    },

    /** A file becomes a new draft flow owned by the caller, at version 1. */
    async import(ctx: ServiceContext) {
      caller(ctx)
      const file = (ctx.data ?? {}) as Partial<FlowFile>
      if (file.orion !== 1) throw new BadRequest("Not an orion flow file: expected { orion: 1, name, definition }")
      if (typeof file.name !== "string" || file.name === "") throw new BadRequest("name is required")
      return createDraft(ctx, { name: file.name, description: file.description, definition: file.definition })
    },

    /** The templates the host registered, without their definitions, each with its node count. */
    async templates(ctx: ServiceContext) {
      ctx.dispatch = false
      return templates.map(({ definition, ...rest }) => ({ ...rest, nodes: Object.keys(definition.nodes).length }))
    },

    /** A new draft flow owned by the caller, from the template `ctx.id`; `name` in the payload renames it. */
    async fromTemplate(ctx: ServiceContext) {
      caller(ctx)
      const template = templates.find(t => t.id === String(ctx.id))
      if (!template) throw new NotFound(`No template '${ctx.id}'`)
      const name = (ctx.data as { name?: unknown } | null)?.name
      return createDraft(ctx, {
        name:        typeof name === "string" && name !== "" ? name : template.name,
        description: template.description,
        definition:  template.definition,
      })
    },

    /** Where the builder drew each node. An empty object for a flow never laid out. */
    async layout(ctx: ServiceContext) {
      ctx.dispatch = false
      const flow = await readableFlow(ctx, ctx.id)
      const row  = await clientOf(ctx).flowLayout.findFirst({ where: { flowId: flow.id } })
      return { flowId: flow.id, layout: row?.layout ?? {} }
    },

    // The row that moved is a FlowLayout, which no subscriber to flows merges.
    async saveLayout(ctx: ServiceContext) {
      ctx.dispatch = false
      const flow   = await readableFlow(ctx, ctx.id)
      const db     = writerFor(ctx, flow, "move its layout")
      const layout = (ctx.data as { layout?: unknown } | null)?.layout
      if (!layout || typeof layout !== "object" || Array.isArray(layout)) throw new BadRequest("layout must be an object")

      const existing = await db.flowLayout.findFirst({ where: { flowId: flow.id } })
      if (existing) await db.flowLayout.update({ where: { id: existing.id }, data: { layout } })
      else          await db.flowLayout.create({ data: { flowId: flow.id, layout } })
      return { flowId: flow.id, layout }
    },
  }))

  function assertCompiles(definition: unknown) {
    const compiled = runner.check(definition)
    if (!compiled.ok) throw new Conflict(`The current version does not compile: ${compiled.errors.map(e => e.message).join("; ")}`, { errors: compiled.errors })
  }

  async function move(ctx: ServiceContext, name: "pause" | "archive" | "unarchive", what: string) {
    const flow = await readableFlow(ctx, ctx.id)
    await writerFor(ctx, flow, what).flow.transition(flow.id, name)
    runner.deactivate(flow.id)
    return clientOf(ctx).flow.findFirst({ where: { id: flow.id } })
  }

  async function resync(ctx: ServiceContext) {
    const data = (ctx.data ?? {}) as Record<string, unknown>
    if (!("status" in data) && !("currentVersion" in data)) return
    try {
      await runner.activate(String(ctx.id), tenantOf(ctx))
    } catch (err) {
      ctx.app?.logger?.warn?.(`[orion] flow "${ctx.id}" is active and did not activate: ${(err as Error).message}`)
    }
  }

  // ─── runs ──────────────────────────────────────────────────────────────────

  if (names.runs !== false) services.push(createService({
    name:    names.runs,
    model:   "Run",
    // Every Run row is written by the engine through the system client, which
    // no service call announces, and junction broadcasts such a write only on a
    // channel the service names. Without it a runs screen never moves.
    channel: names.runs,
    methods: ["find", "get", ...signedIn("steps", "definition", "cancel", "metrics")],

    /** What each node did. Written when the run ends, so a run still going has none. */
    async steps(ctx: ServiceContext) {
      ctx.dispatch = false
      const run = await clientOf(ctx).run.findFirst({ where: { id: ctx.id }, select: { id: true } })
      if (!run) throw new NotFound(`No run '${ctx.id}'`)
      return clientOf(ctx).runStep.findMany({ where: { runId: run.id }, orderBy: { startedAt: "asc" } })
    },

    /** The flow as this run saw it: its version's definition, and where the builder drew the nodes. */
    async definition(ctx: ServiceContext) {
      ctx.dispatch = false
      const db  = clientOf(ctx)
      const run = await db.run.findFirst({ where: { id: ctx.id }, select: { id: true, flowVersionId: true } })
      if (!run) throw new NotFound(`No run '${ctx.id}'`)
      const version = await db.flowVersion.findFirst({ where: { id: run.flowVersionId } })
      if (!version) throw new NotFound(`No version for run '${ctx.id}'`)
      const row = await db.flowLayout.findFirst({ where: { flowId: version.flowId } })
      const layout = (row?.layout as { nodes?: unknown } | null)?.nodes ?? {}
      return { flowId: version.flowId, version: version.version, definition: version.definition, layout }
    },

    /**
     * Ends a run that has not ended, for the flow's owner or an administrator.
     * A running one stops at its next checkpoint (`FJS-1157`).
     */
    async cancel(ctx: ServiceContext) {
      const run = await clientOf(ctx).run.findFirst({
        where:   { id: ctx.id },
        include: { flowVersion: { select: { flow: { select: { id: true, ownerId: true } } } } },
      })
      if (!run) throw new NotFound(`No run '${ctx.id}'`)
      writerFor(ctx, run.flowVersion.flow, "cancel its runs")
      if (!(await runner.cancel(run.id, `cancelled by ${caller(ctx).id}`, tenantOf(ctx)))) {
        throw new Conflict(`Run '${run.id}' has already ended`)
      }
      const row = await clientOf(ctx).run.findFirst({ where: { id: run.id } })
      ctx.dispatch = row
      return row
    },

    /**
     * Runs created in the last `windowMs` (an hour by default), optionally of one
     * flow: how many in each status, the success rate over those that ended
     * completed or failed, and the mean and p95 duration of those that ended.
     * Also `series` (24 equal buckets by `createdAt`), `nodes` (per-node timings,
     * slowest mean first, 20 at most) and `errors` (`Run.error` by message, most
     * frequent first, 10 at most).
     */
    async metrics(ctx: ServiceContext) {
      ctx.dispatch = false
      const data     = (ctx.data ?? {}) as { flowId?: string; windowMs?: number }
      const windowMs = data.windowMs ?? 3_600_000
      if (typeof windowMs !== "number" || !(windowMs > 0)) throw new BadRequest("windowMs must be a positive number")

      const BUCKETS = 24
      const db      = clientOf(ctx)
      const since   = Date.now() - windowMs
      const rows: Array<{ id: string; status: string; createdAt: string; startedAt: string | null; endedAt: string | null; error: string | null }> = await db.run.findMany({
        where:  {
          createdAt: { gte: new Date(since).toISOString() },
          ...(data.flowId ? { flowVersion: { is: { flowId: data.flowId } } } : {}),
        },
        select: { id: true, status: true, createdAt: true, startedAt: true, endedAt: true, error: true },
      })

      const byStatus: Record<string, number> = {}
      for (const row of rows) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1
      const decided   = (byStatus.completed ?? 0) + (byStatus.failed ?? 0)
      const durations = rows
        .filter(r => r.startedAt && r.endedAt)
        .map(r => Date.parse(r.endedAt!) - Date.parse(r.startedAt!))
        .sort((a, b) => a - b)

      const series = Array.from({ length: BUCKETS }, (_, i) => (
        { at: new Date(since + (windowMs / BUCKETS) * i).toISOString(), byStatus: {} as Record<string, number>, total: 0 }
      ))
      for (const row of rows) {
        // A row stamped a hair outside the window is the nearest bucket's.
        const at     = Math.floor(((new Date(row.createdAt).getTime() - since) / windowMs) * BUCKETS)
        const bucket = series[Math.max(0, Math.min(BUCKETS - 1, at))]
        bucket.byStatus[row.status] = (bucket.byStatus[row.status] ?? 0) + 1
        bucket.total++
      }

      const steps: Array<{ nodeId: string; status: string; durationMs: number | null }> = []
      // SQLite refuses a statement with too many bound variables, and a busy
      // window has thousands of runs.
      for (let i = 0; i < rows.length; i += 500) {
        steps.push(...await db.runStep.findMany({
          where:  { runId: { in: rows.slice(i, i + 500).map(r => r.id) } },
          select: { nodeId: true, status: true, durationMs: true },
        }))
      }
      const byNode = new Map<string, { runs: number; failed: number; ms: number[] }>()
      for (const step of steps) {
        const node = byNode.get(step.nodeId) ?? { runs: 0, failed: 0, ms: [] }
        node.runs++
        if (step.status === "failed") node.failed++
        if (step.durationMs != null) node.ms.push(step.durationMs)
        byNode.set(step.nodeId, node)
      }
      const nodes = [...byNode].map(([nodeId, n]) => {
        const ms = n.ms.sort((a, b) => a - b)
        return {
          nodeId,
          runs:          n.runs,
          failed:        n.failed,
          avgDurationMs: ms.length === 0 ? null : Math.round(ms.reduce((a, b) => a + b, 0) / ms.length),
          p95DurationMs: ms.length === 0 ? null : ms[Math.min(ms.length - 1, Math.ceil(ms.length * 0.95) - 1)],
        }
      }).sort((a, b) => (b.avgDurationMs ?? -1) - (a.avgDurationMs ?? -1)).slice(0, 20)

      const byMessage = new Map<string, { message: string; count: number; lastAt: string }>()
      for (const row of rows) {
        if (!row.error) continue
        const at    = new Date(row.endedAt ?? row.createdAt).toISOString()
        const group = byMessage.get(row.error) ?? { message: row.error, count: 0, lastAt: at }
        group.count++
        if (at > group.lastAt) group.lastAt = at
        byMessage.set(row.error, group)
      }
      const errors = [...byMessage.values()].sort((a, b) => b.count - a.count).slice(0, 10)

      return {
        flowId:        data.flowId ?? null,
        windowMs,
        totalRuns:     rows.length,
        byStatus,
        successRate:   decided === 0 ? null : (byStatus.completed ?? 0) / decided,
        avgDurationMs: durations.length === 0 ? null : Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
        p95DurationMs: durations.length === 0 ? null : durations[Math.min(durations.length - 1, Math.ceil(durations.length * 0.95) - 1)],
        series,
        nodes,
        errors,
      }
    },
  }))

  // ─── credentials ───────────────────────────────────────────────────────────

  // Gated at ADMINISTRATOR(5) by the model; the secret is written and never
  // read back below system.
  if (names.flowCredentials !== false) services.push(createService({
    name:  names.flowCredentials,
    model: "FlowCredential",
  }))

  return services
}
