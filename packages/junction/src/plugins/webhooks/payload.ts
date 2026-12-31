// webhooks/payload.ts
// What a subscriber is allowed to receive.
//
// A delivery carries a row, and until this the row was whatever the event bus
// emitted — `ctx.result` for a service event, the row itself for a litestone
// tap — with nothing between there and the wire. Measured: a `users:created`
// payload arrived at the receiver carrying `password`.
//
// This is `FJS-631`'s class one layer over. The mechanism that closed it there
// is `db.$readAs(accessor, row, principal)`, and it does not apply unchanged,
// because a URL is not a principal. What makes it apply is that a REGISTRATION
// had one: the caller who created it. See `FJS-D193`.
//
// The rule is NOT re-implemented here. `$readAs` answers who may read a row at
// the Data boundary, where the gate, the row policies and the field policies
// are declared. This owns which principal to ask about, and what to do when
// there is no question to ask.

import { accessorIfModel, storedForGrading, toDataPrincipal, UNDECIDABLE } from '../../core/litestone.ts'
import type { ResolvedTenancy, TenantRegistryLike } from '../../core/litestone.ts'
import { serviceAccessor } from '../../core/service.ts'

/** Who a registration speaks for. `null` is nobody; `undefined` is a store that cannot say. */
export type WebhookSubscriber = string | number | null | undefined

export type ShapeResult =
  | { deliver: true;  payload: unknown; graded: boolean }
  /** `unanswered` is a rule that could not be asked, which a retry asks again. */
  | { deliver: false; reason: string; unanswered: boolean }

interface GradingApp {
  runAs:     <T>(userId: string | null, opts: { delegate: null; tenant?: string | null }, fn: (user: unknown) => T | Promise<T>) => Promise<T>
  principal: () => unknown
  withDb:    <T>(fn: (db: unknown, user: unknown) => T | Promise<T>) => Promise<T>
  services:  { get(name: string): { model?: string | null; _answers?: Record<string, string> } | undefined }
}

type GradedDb = GradingDb & {
  $readAs:      NonNullable<GradingDb['$readAs']>
  $readGrading: NonNullable<GradingDb['$readGrading']>
}

interface GradingDb {
  $schema?:          { models?: Array<{ name: string }> }
  $readAs?:          (accessor: string, row: unknown, principal: unknown) => Promise<unknown>
  $readGrading?:     (accessor: string) => string
  $protectedFields?: (accessor: string) => Record<string, string>
}

// ─── The floor ────────────────────────────────────────────────────────────
//
// Every column the schema says must never be written down in plain text, by
// NAME, across the whole schema — the same set Invariant 7 redacts from the
// audit trail. It applies on the ungraded path alone, where no model resolved
// and there is therefore nothing to ask `$readAs` about: a name is the only
// handle left. Under grading it would be a second reading of a rule the Data
// boundary has already applied, and would strip a legitimately visible column
// of one model because a different model protects a column of that name.

const _protectedCache = new WeakMap<object, Set<string>>()

/** Every protected column name in the schema, whichever model declares it. */
export function protectedNames(db: unknown): Set<string> {
  if (!db || typeof db !== 'object') return new Set()
  const cached = _protectedCache.get(db as object)
  if (cached) return cached

  const out = new Set<string>()
  const client = db as GradingDb
  // A Litestone client THROWS on an unknown property, so every read here is a
  // guarded one — the trap `FJS-673` and `FJS-749` were both found through.
  try {
    const models = client.$schema?.models
    if (Array.isArray(models) && typeof client.$protectedFields === 'function') {
      for (const m of models) {
        const accessor = m.name.charAt(0).toLowerCase() + m.name.slice(1)
        for (const field of Object.keys(client.$protectedFields(accessor) ?? {})) out.add(field)
      }
    }
  } catch { /* no schema to ask: the floor is empty and the caller says so */ }

  _protectedCache.set(db as object, out)
  return out
}

/** The payload with every protected name removed, at any depth. */
export function stripProtected(value: unknown, names: Set<string>): unknown {
  if (!names.size) return value
  if (Array.isArray(value)) return value.map(v => stripProtected(v, names))
  if (!value || typeof value !== 'object') return value
  // A Date, a Map, a class instance: rebuilding one as a plain object would
  // change what the receiver gets in order to remove keys it does not have.
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return value

  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (names.has(k)) continue
    out[k] = stripProtected(v, names)
  }
  return out
}

/**
 * Is there a rule to ask at all?
 *
 * `in` rather than `typeof db.$readAs`: reading an unknown property off a
 * Litestone client throws, so the probe would be the failure it is testing for
 * (`FJS-673`, and `FJS-749` one seam over).
 */
export function hasDataBoundary(db: unknown): db is GradedDb {
  if (!db || typeof db !== 'object') return false
  if (!('$readAs' in db) || !('$readGrading' in db)) return false
  const c = db as GradingDb
  return typeof c.$readAs === 'function' && typeof c.$readGrading === 'function'
}

// ─── Grading ──────────────────────────────────────────────────────────────

/** `orders:created` → `orders`. The bus joins with a colon; a channel does not. */
export function serviceOf(event: string): string {
  return String(event).split(':')[0] ?? ''
}

/** The model a service's rows belong to, as `db` spells it, or `null` for none. */
function accessorOf(db: unknown, app: GradingApp, service: string): string | null {
  const declared = serviceAccessor({ name: service, model: app.services.get(service)?.model })
  return declared === null ? null : accessorIfModel(db, declared)
}

// Said once per reason, not once per delivery: a fan-out is per registration
// and per event, so a line each would bury the one thing worth reading.
const _said = new Set<string>()
function sayOnce(key: string, message: string): void {
  if (_said.has(key)) return
  _said.add(key)
  console.warn(message)
}

/**
 * A registration that speaks for nobody is graded as a stranger, which is
 * correct — and is also what somebody gets by registering at boot in an app
 * that declares no `system` principal, where the symptom is deliveries that
 * never arrive and no error anywhere.
 *
 * Only where there is a rule to ask: an app with no Data boundary grades
 * nothing, so the line would be advice with no action behind it.
 */
export function sayUnowned(url: string, db: unknown): void {
  if (!hasDataBoundary(db)) return
  sayOnce(`unowned:${url}`,
    `[webhooks] the registration for ${url} speaks for NOBODY, so every delivery ` +
    `is graded as a stranger and a gated model will reach it as nothing. Register ` +
    `inside a request, or declare createApp({ system }) — the app acting on its ` +
    `own behalf is a principal and no principal is not.`)
}

// ─── Whose event ──────────────────────────────────────────────────────────

/** The `tenancy { strategy row }` a client declares, or null. */
export function rowTenancyOf(db: unknown): ResolvedTenancy | null {
  if (!db || typeof db !== 'object' || !('$tenancy' in db)) return null
  const tenancy = db.$tenancy as ResolvedTenancy | null
  return tenancy?.strategy === 'row' && tenancy.claim ? tenancy : null
}

type Row = Record<string, unknown>

interface RowTenancyDb {
  $schema:     { models: Array<{ name: string; fields: Array<{ name: string; type: { name: string }; attributes: Array<{ kind: string; fields?: string[]; references?: string[] }> }> }> }
  $primaryKey: (accessor: string) => string[]
  $tenantPath: (accessor: string) => string[] | null
  asSystem:    () => Record<string, { findFirst: (args: object) => Promise<Row | null> }>
}

/**
 * The tenant an event belongs to, or null where that cannot be known.
 *
 * A scoped row's is the ROW's own, since a job or an operator writes a row of
 * tenant 1 from no tenant or from another. Anything else is the scope's.
 * Null is delivered to registrations made in no tenant and to no other: a guess
 * here hands one tenant's event to another.
 */
export async function tenantOfEvent(
  app: Pick<GradingApp, 'services'>, args: { db: unknown; event: string; payload: unknown; scope: string | null },
): Promise<string | null> {
  const { db, event, payload, scope } = args
  if (!rowTenancyOf(db)) return scope
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return scope

  // A method that answers another model's row is about that row: looked up in
  // the service's own table, its id finds a stranger's.
  const [service = '', what = ''] = event.split(':')
  const answers  = app.services.get(service)?._answers?.[what]
  const accessor = answers ? accessorIfModel(db, answers) : accessorOf(db, app as GradingApp, service)
  const client   = db as RowTenancyDb
  const path     = accessor ? client.$tenantPath(accessor) : null
  if (!accessor || !path) return scope

  const row = payload as Row
  // One regrade speaks for every write of a tick, and is announced in the scope
  // of whichever came first.
  if (what === 'changed' && row.operation === 'regrade') return null
  const key = client.$primaryKey(accessor)
  const column = path.at(-1)!
  if (path.length === 1 && column in row) return asTenant(row[column])
  // Neither its tenant nor its id: a count or a summary, which is about no row.
  if (!key.length || key.some(k => row[k] == null)) return scope

  try {
    const stored = await storedRow(client, accessor, Object.fromEntries(key.map(k => [k, row[k]])))
    return await tenantAlong(client, accessor, { ...row, ...stored }, path)
  } catch (err) {
    // Null rather than the scope: a guess hands one tenant's event to another.
    sayOnce(`tenant:${event}`, `[webhooks] the tenant of '${event}' could not be read, so only registrations ` +
      `made in no tenant receive it: ${(err as Error)?.message ?? err}`)
    return null
  }
}

const asTenant = (value: unknown): string | null => value == null ? null : String(value)

// Whatever a plain read leaves out is still a row somebody was sent.
const storedRow = (client: Pick<RowTenancyDb, 'asSystem'>, accessor: string, where: Row): Promise<Row | null> =>
  client.asSystem()[accessor]!.findFirst({ where, withDeleted: true, withTemplates: true, withExpired: true })

/** Up the parents the generated deny follows, by key, so a removed child still finds the parent that outlived it. */
async function tenantAlong(client: RowTenancyDb, accessor: string, from: Row, path: string[]): Promise<string | null> {
  let at    = accessor
  let row   = from
  for (const hop of path.slice(0, -1)) {
    const model    = client.$schema.models.find(m => m.name.toLowerCase() === at.toLowerCase())
    const field    = model?.fields.find(f => f.name === hop)
    const relation = field?.attributes.find(a => a.kind === 'relation')
    const parent   = field ? accessorIfModel(client, field.type.name) : null
    if (!parent || !relation?.fields?.length || relation.fields.some(f => row[f] == null)) return null
    const held   = row
    const refs   = relation.references ?? client.$primaryKey(parent)
    const stored = await storedRow(client, parent, Object.fromEntries(relation.fields.map((f, i) => [refs[i], held[f]])))
    if (!stored) return null
    at  = parent
    row = stored
  }
  return asTenant(row[path.at(-1)!])
}

// ─── Which database answers ───────────────────────────────────────────────

export type EventBoundary =
  | { db: unknown; tenant: string | null; release: () => void }
  | { reason: string }

/**
 * The client an event's row is graded against, held until `release()`.
 *
 * `createApp({ tenants })` sets no `app.db`, so a grade that reads it finds no
 * Data boundary and sends every row to everybody. The emitting tenant's client
 * is the one that answers, and an event from no tenant has none: it is refused,
 * because ungraded there means across tenants too.
 */
export async function boundaryOf(
  app: { db?: unknown; tenants?: unknown; tenant: () => string | null }, event: string,
): Promise<EventBoundary> {
  const registry = app.tenants as TenantRegistryLike | undefined
  if (!registry) return { db: app.db, tenant: null, release: () => {} }

  const tenant = app.tenant()
  if (tenant === null) return refuseEvent(event,
    'no tenant is in scope, so there is no database to grade it against. ' +
    'Emit it inside app.runAs(actor, { tenant }, fn)')

  try {
    const db = await registry.get(tenant)
    // The pool may evict a client nobody holds while a row is being graded.
    return { db, tenant, release: registry.retain?.(tenant) ?? (() => {}) }
  } catch (err) {
    // Whatever stopped it, there is no database to grade against: refused, and said.
    return refuseEvent(event, `the database of tenant '${tenant}' could not be opened: ${(err as Error)?.message ?? err}`)
  }
}

function refuseEvent(event: string, reason: string): EventBoundary {
  sayOnce(`refused:${event}:${reason}`, `[webhooks] '${event}' is NOT delivered to any subscriber: ${reason}.`)
  return { reason }
}

/** Test seam — the warnings are once per process, which a suite has to reset. */
export function _resetWebhookWarnings(): void { _said.clear() }

/**
 * The payload as this registration's subscriber may read it.
 *
 * Three answers, and the difference between the last two is the whole design.
 *
 *   graded    — a model resolved and `$readAs` answered. What comes back is
 *               the row that principal would have read, protected columns
 *               already stripped by the Data boundary.
 *   ungraded  — grading was never APPLICABLE: no Data boundary on the app, an
 *               event that names no model (`webhook:test`, a custom method's
 *               summary), or a payload that is not a row. Delivered with the
 *               floor applied, and said out loud once.
 *   refused   — grading WAS applicable and could not be answered, or was
 *               answered no. The delivery is not made and not recorded as
 *               pending, because a payload nobody may read must not sit in a
 *               retry table for a day.
 *
 * Conflating the last two is how a fail-closed check becomes fail-open at the
 * first odd shape (`channels.ts` draws the same line for a broadcast).
 */
export async function shapeForSubscriber(args: {
  db:         unknown
  app:        GradingApp
  event:      string
  payload:    unknown
  subscriber: WebhookSubscriber
  /** The tenant the event belongs to, which the subscriber is resolved in. */
  tenant?:    string | null
}): Promise<ShapeResult> {
  const { db, app, event, payload, subscriber, tenant } = args
  const names = protectedNames(db)

  // Said once per REASON, and the key is what separates two different facts. An
  // app with no Data boundary can never grade anything, so that is one line for
  // the process; an event that names no model is a fact about that event, so it
  // is one line per event. Keyed the other way round, a modelless app prints a
  // line per event name for ever and the useful one is buried in it.
  const ungraded = (why: string, once = false): ShapeResult => {
    sayOnce(once ? `ungraded:${why}` : `ungraded:${event}:${why}`,
      once
        ? `[webhooks] this app has no Data boundary, so every delivery goes out ` +
          `UNGRADED: protected columns are stripped by name and no row policy is ` +
          `applied, because there is none to ask.`
        : `[webhooks] '${event}' is delivered UNGRADED (${why}), so every subscriber ` +
          `receives the same payload. Protected columns are stripped by name; a row ` +
          `policy is not applied, because none was applicable.`)
    return { deliver: true, payload: stripProtected(payload, names), graded: false }
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return ungraded('the payload is not a row')

  if (!hasDataBoundary(db)) return ungraded('no Data boundary', true)
  const client = db

  const accessor = accessorOf(client, app, serviceOf(event))
  if (!accessor) return ungraded(`'${serviceOf(event)}' names no model`)
  if (client.$readGrading(accessor) === 'open') return { deliver: true, payload, graded: true }

  if (subscriber === undefined)
    return ungraded('the webhook store does not record who a registration speaks for')

  // The subscriber is an ID and the principal is re-resolved HERE, never restored
  // from a snapshot, so a registrant demoted since is graded at the standing
  // they hold now. `runAs(null)` is `createApp({ system })`, and an app that
  // declares none gets a stranger — which is the fail-closed answer, not an
  // oversight (`FJS-D193`).
  // `delegate: null`: the event may come from a bot's own write, and the
  // subscriber is the person who registered, whoever is acting for them now.
  //
  // The tenant is stated because `runAs` inherits the REQUEST's, and one read off
  // a host is the call's alone; an app may keep its users in that tenant's file.
  //
  // A person is read through `withDb`, which runs the app's principal resolver:
  // `membershipClaim` is what puts the tenant on them, and without it the row
  // policy refused every tenant row to somebody who belongs there. Nobody is not,
  // since `withDb` would hand the app's own principal whichever tenant is stated.
  const scope = tenant == null ? { delegate: null } : { delegate: null, tenant }
  let principal: unknown
  try {
    // Normalized to a string because that is what `sessionFor` is asked with,
    // and what the store wrote.
    principal = subscriber == null
      ? await app.runAs(null, scope, () => app.principal())
      : await app.runAs(String(subscriber), scope, () => app.withDb((_db, user) => user))
  } catch (err) {
    // Deleted or disabled is an answer; an auth provider that is down is none.
    const gone = (err as { code?: string })?.code === 'PRINCIPAL_MISSING'
    return { deliver: false, unanswered: !gone, reason: `the subscriber could not be resolved: ${(err as Error)?.message ?? err}` }
  }

  let visible: unknown
  try {
    visible = await client.$readAs(accessor, payload, principal ? toDataPrincipal(principal as never) : null)
  } catch (err) {
    return { deliver: false, unanswered: true, reason: `the read rule on '${accessor}' could not be answered: ${(err as Error)?.message ?? err}` }
  }
  if (!visible) return { deliver: false, unanswered: false, reason: `the subscriber may not read this ${accessor}` }

  return { deliver: true, payload: visible, graded: true }
}

// ─── Asking again before a retry ──────────────────────────────────────────

export type RetryAnswer =
  | { send: true }
  | { send: false; reason: string; unanswered: boolean }

type RecheckApp = GradingApp & Parameters<typeof boundaryOf>[0]

/**
 * May this subscriber still read the row a stored delivery is about?
 *
 * Answers yes or no and never a payload: what goes out is the stored one, so a
 * receiver is not sent two versions of one event (`FJS-D2663`).
 *
 * The whole question runs in the tenant the event came from. A scheduler tick
 * has none in scope, and a manual retry has its caller's, whose `alice` may be
 * somebody else.
 */
export async function mayStillRead(app: RecheckApp, args: {
  event:      string
  payload:    unknown
  subscriber: WebhookSubscriber
  tenant:     string | null
}): Promise<RetryAnswer> {
  const { event, payload, subscriber } = args
  try {
    return await app.runAs(null, { delegate: null, tenant: args.tenant }, async () => {
      const boundary = await boundaryOf(app, event)
      if ('reason' in boundary) return { send: false, unanswered: true, reason: boundary.reason }
      try {
        const { db } = boundary
        const row = await rowToGrade(db, app, event, payload)
        if (row === UNDECIDABLE) return {
          send: false, unanswered: true,
          reason: 'the row is gone, and the stored payload lacks a column its read rule reads',
        }
        const answer = await shapeForSubscriber({ db, app, event, payload: row, subscriber, tenant: args.tenant })
        return answer.deliver ? { send: true } : { send: false, reason: answer.reason, unanswered: answer.unanswered }
      } finally { boundary.release() }
    })
  } catch (err) {
    // Fails closed, and `unanswered` keeps the retry ladder going.
    return { send: false, unanswered: true, reason: `access could not be checked: ${(err as Error)?.message ?? err}` }
  }
}

/**
 * The row as it stands, since the stored copy still names whoever owned it when
 * the event fired. A row that is gone leaves only the copy, which is what the
 * first delivery of a removal was graded on.
 */
async function rowToGrade(db: unknown, app: GradingApp, event: string, payload: unknown): Promise<unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
  if (!hasDataBoundary(db) || !('asSystem' in db) || !('$primaryKey' in db)) return payload
  const accessor = accessorOf(db, app, serviceOf(event))
  if (!accessor) return payload

  const client = db as unknown as RowTenancyDb
  const copy   = payload as Row
  const key  = client.$primaryKey(accessor)
  if (!key.length || key.some(k => copy[k] == null)) return payload

  const row = await storedRow(client, accessor, Object.fromEntries(key.map(k => [k, copy[k]])))
  if (row) return row

  return await storedForGrading(db, accessor, copy) === UNDECIDABLE ? UNDECIDABLE : payload
}
