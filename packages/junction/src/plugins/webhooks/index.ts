// webhooks/index.ts
// At-least-once webhook delivery for Junction.
//
// Architecture:
//   Event bus fires  →  delivery engine writes pending row  →  attempts delivery
//   On failure:  increments attempts, sets next_retry_at
//   Scheduler:   every 60s, picks up overdue failed rows and retries, and
//                pending rows whose process died before recording an outcome
//   Every retry asks again whether its subscriber may read the row, and one
//   that may not is cancelled; the stored payload is what goes out
//   After max attempts: marks dead — stays in table, never retried again
//
// Signing:
//   Every request carries:
//     X-Webhook-Id:        delivery row id
//     X-Webhook-Timestamp: unix seconds
//     X-Webhook-Nonce:     one per delivery — the row id
//     X-Webhook-Event:     event name  e.g. 'orders:created'
//     X-Webhook-Signature: sha256=<hmac>
//   HMAC input: @frontierjs/toolbelt/signature's canonical string —
//     METHOD \n path \n timestamp \n nonce \n sha256(body), newline-joined.
//   A receiver verifies with verifyRequest({ prefix: 'X-Webhook', … }) rather
//   than reimplementing it.
//   Secret is per-registration, shown once on creation.
//
// Receiving — the same scheme read the other way (`FJS-D1087`):
//   A SUBSCRIPTION is the row this app holds to receive from somebody it
//   subscribed to: the secrets they sign under, at
//   POST {apiPrefix}/webhooks/subscriptions/{id}. A subscriber is the far side
//   of our registration; a subscription is our side of theirs. One route, one
//   `receive` the app writes, and the order is verify → receipt → receive →
//   mark applied. Dedupe is on the body's `id` — the SIGNED one, since the
//   `X-Webhook-Id` header is outside the canonical string — and it means
//   APPLIED, not seen: a `receive` that throws leaves the receipt unapplied
//   and answers 500, so the sender's retry applies it.
//   A subscription never mints a principal; `receive` runs as whoever the
//   app says. A counterparty becoming a caller is `createApp({ credentials })`.
//
// Usage:
//   app.configure(webhooks({
//     events: ['orders:created', 'orders:patched', 'users:created'],
//     // or:
//     events: ['*'],
//   }))
//
//   // Register a subscriber
//   await app.webhooks.register('https://partner.com/hooks', ['orders:created'])
//
//   // Manually deliver an event outside the auto-fire path
//   await app.webhooks.deliver('orders:created', { id: 'ord_1', total: 99 })
//
//   // Receive from an app this one subscribed to
//   app.configure(webhooks({ events, store, receive: async (ev) => { …; return 'applied' } }))
//   const sub = await app.webhooks.subscribe({ to: 'shop' })
//   // hand `${origin}${sub.path}` and `sub.secrets[0]` to the far app's register()

import { refusePair, standingsOf } from '../../auth/delegation.ts'
import type { App, Plugin }    from '../../core/app.ts'
import type { Database } from 'bun:sqlite'
import { normalizePrefix }     from '../../core/app.ts'
import { signRequest, verifyRequest, nonceMemory } from '@frontierjs/toolbelt/signature'
import { holdsPlatform, NO_CLAIM, sessionGateLevel, toDataPrincipal } from '../../core/litestone.ts'
import type { NoClaim, ResolvedTenancy, TenantRegistryLike } from '../../core/litestone.ts'
import { currentCall, inheritedCaller } from '../../core/context.ts'
import { assertPublicUrl, gradePublicUrl, pinTo } from '../../core/public-url.ts'
import type { PublicUrlOptions } from '../../core/public-url.ts'
import { boundaryOf, mayStillRead, rowTenancyOf, shapeForSubscriber, sayUnowned, tenantOfEvent } from './payload.ts'
import type { ShapeResult }    from './payload.ts'
import { scopeRefusal }        from '../../core/service.ts'
import { isDevelopmentEnv, BadRequest, Forbidden, GeneralError, NotFound, Unauthorized } from '../../core/errors.ts'

// ─── Retry schedule ────────────────────────────────────────────────────────
// Delays in ms after each failed attempt.
// 6 attempts total before a delivery is marked 'dead'.

const RETRY_DELAYS = [
  60_000,        // 1 min
  300_000,       // 5 min
  1_800_000,     // 30 min
  7_200_000,     // 2 h
  28_800_000,    // 8 h
  86_400_000,    // 24 h
]

const MAX_ATTEMPTS = RETRY_DELAYS.length + 1  // 7 total (1 initial + 6 retries)

// ─── How long one attempt can last ─────────────────────────────────────────
// An attempt is a lookup and then a request, each with a timeout, and what is
// around them is signing and two row writes. Doubled for that remainder and a
// busy event loop. A pending row older than this has no attempt running in any
// process; one younger may, and sending it would deliver the event twice.

const LOOKUP_TIMEOUT_MS  = 3_000
const REQUEST_TIMEOUT_MS = 10_000

const attemptLimitMs = (lookupMs: number): number => 2 * (lookupMs + REQUEST_TIMEOUT_MS)

const TEST_EVENT = 'webhook:test'

// ─── Types ─────────────────────────────────────────────────────────────────

export interface WebhookRegistration {
  id:        string
  url:       string
  events:    string[]        // ['orders:created'] or ['*']
  secret:    string          // shown once on creation; HMAC key
  active:    boolean
  createdAt: number          // unix ms

  /**
   * Who this registration speaks for — the principal that created it.
   *
   * Every delivery is graded as this subscriber (`FJS-D193`). An ID and never a
   * session, so a registrant demoted since is graded at the standing they hold
   * now, which is what caravan already does with the principal at `dispatch()`.
   *
   * `null` is *nobody* — registered by app code outside a request, which is the
   * app acting on its own behalf and resolves through `createApp({ system })`.
   * ABSENT is a different fact: a custom store that does not record a subscriber
   * cannot answer, and its deliveries go out ungraded and say so.
   */
  subscriber?: string | number | null

  /**
   * The tenant this registration was made in: whose admins may manage it
   * (`FJS-D2663`), and whose events it receives. `null` is one made in none, or
   * before a store recorded it. It receives from every tenant, each event graded
   * as its subscriber, and only the app's own operator manages it.
   *
   * Required, so a custom store that keeps no tenant fails its typecheck
   * instead of showing every tenant's registrations to each.
   */
  tenant: string | null
}

/**
 * `dead` is a receiver that never answered, and enough of them in a row turn
 * the registration off. `cancelled` is a retry refused because the subscriber
 * may no longer read the row, which says nothing about the receiver.
 */
export type DeliveryStatus = 'pending' | 'delivered' | 'failed' | 'dead' | 'cancelled'

export interface WebhookDelivery {
  id:          string
  webhookId:   string
  event:       string
  payload:     unknown
  status:      DeliveryStatus
  attempts:    number
  nextRetryAt: number | null   // unix ms
  deliveredAt: number | null   // unix ms
  lastError:   string | null
  createdAt:   number          // unix ms
  /** The tenant the event belongs to, which a retry asks in. Not the
   *  registration's: one made in no tenant receives from every tenant. */
  tenant:      string | null
}

export interface DeliveryQuery {
  webhookId?: string
  /** Only deliveries of registrations made in this tenant. Absent is every one. */
  tenant?:    string
  limit?:     number
  /** Only `delivered` and `dead` ones, the most recently ENDED first. A retry
   *  ladder runs for days, so a delivery that just died is an old row. None that
   *  ended before `setActive` last turned the registration on: counted, one more
   *  failure would switch it straight back off. */
  finished?:  boolean
}

// ─── Receiving ─────────────────────────────────────────────────────────────

/**
 * Our side of somebody else's registration: the app subscribed to a far app's
 * events, and this is what it holds to verify them. `secrets` is a list so a
 * rotation is two valid keys for a while rather than an outage
 * (`verifyRequest({ secrets })`); the first is the one to hand out.
 */
export interface WebhookSubscription {
  id:        string
  /** Who this app subscribed to — a label for the operator, never read by the route. */
  to:        string
  secrets:   string[]
  active:    boolean
  createdAt: number          // unix ms
}

/** One delivery of the scheme's envelope, verified. `id` is the sender's delivery id, stable across its retries. */
export interface ReceivedWebhook {
  id:        string
  event:     string
  timestamp: number          // unix seconds, the sender's
  payload:   unknown
}

/**
 * What the app did with it. `applied` and `ignored` mark the receipt, so a
 * redelivery is a duplicate; `parked` leaves it unapplied for the sender's
 * retry — the subject does not exist here yet. The words are conduit's
 * `Outcome`, so a receiving app learns one vocabulary.
 */
export type ReceiveOutcome = 'applied' | 'ignored' | 'parked'

export interface WebhookReceipt {
  subscriptionId: string
  eventId:        string
  event:          string
  receivedAt:     number          // unix ms
  appliedAt:      number | null
}

export type ReceiveHandler = (
  ev:  ReceivedWebhook,
  ctx: { subscription: WebhookSubscription; receipt: WebhookReceipt },
) => ReceiveOutcome | Promise<ReceiveOutcome>

// ─── IWebhookStore ─────────────────────────────────────────────────────────

export interface IWebhookStore {
  // Receiving
  subscribe(to: string, secrets: string[]): Promise<WebhookSubscription>
  unsubscribe(id: string): Promise<void>
  subscriptions(): Promise<WebhookSubscription[]>
  getSubscription(id: string): Promise<WebhookSubscription | null>
  receipt(subscriptionId: string, eventId: string): Promise<WebhookReceipt | null>
  recordReceipt(receipt: WebhookReceipt): Promise<void>
  markApplied(subscriptionId: string, eventId: string, at: number): Promise<void>

  // Registration
  register(url: string, events: string[], secret?: string,
           subscriber?: string | number | null, tenant?: string | null): Promise<WebhookRegistration>
  unregister(id: string): Promise<void>
  // Stop delivering to a registration without forgetting it — a subscriber
  // that has stopped answering is not the same fact as one nobody wants, and
  // the row is what tells its owner which happened.
  setActive(id: string, active: boolean): Promise<void>
  /** Every registration, inactive ones included, so an owner can see which was turned off. */
  list(): Promise<WebhookRegistration[]>
  getRegistration(id: string): Promise<WebhookRegistration | null>
  findForEvent(event: string): Promise<WebhookRegistration[]>

  // Delivery tracking
  createDelivery(webhookId: string, event: string, payload: unknown, tenant?: string | null): Promise<WebhookDelivery>
  updateDelivery(id: string, updates: Partial<Pick<WebhookDelivery,
    'status' | 'attempts' | 'nextRetryAt' | 'deliveredAt' | 'lastError'>>): Promise<void>
  /**
   * The rows to attempt now: `failed` ones that are due, and `pending` ones an
   * attempt was started for more than `attemptLimitMs` ago and never recorded,
   * which is a process that died. A pending row answered here must not be
   * answered again for another `attemptLimitMs`, to this process or another, so
   * it is claimed in the one statement that selects it. The test ping is
   * one-shot and never answered. Nor is a row of an inactive or missing
   * registration: nothing sends it, so it stays due and would fill every
   * `limit` ahead of the rows that can be sent.
   */
  pendingRetries(now: number, limit?: number, attemptLimitMs?: number): Promise<WebhookDelivery[]>
  /** Newest first, unless `finished`. One object, so a store that has never heard of `tenant` does
   *  not typecheck: the limit is applied here, and a caller cannot narrow after it. */
  getDeliveries(query: DeliveryQuery): Promise<WebhookDelivery[]>
  getDelivery(id: string): Promise<WebhookDelivery | null>
}

// ─── SQLite store ──────────────────────────────────────────────────────────

export function createSqliteWebhookStore(db: Database): IWebhookStore {

  // Schema — idempotent
  db.run(`
    CREATE TABLE IF NOT EXISTS webhooks (
      id         TEXT    PRIMARY KEY,
      url        TEXT    NOT NULL,
      events     TEXT    NOT NULL,
      secret     TEXT    NOT NULL,
      active     INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)

  db.run(`
    CREATE TABLE IF NOT EXISTS webhook_deliveries (
      id            TEXT    PRIMARY KEY,
      webhook_id    TEXT    NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      event         TEXT    NOT NULL,
      payload       TEXT    NOT NULL,
      status        TEXT    NOT NULL DEFAULT 'pending',
      attempts      INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      delivered_at  INTEGER,
      last_error    TEXT,
      created_at    INTEGER NOT NULL
    )
  `)

  // Added after the table shipped, so an existing database needs the column
  // rather than a new CREATE. A row written before it holds NULL, which reads
  // as *registered by nobody* and is graded as a stranger — the fail-closed
  // answer, and the one a delivery that stops arriving points at.
  const hookCols = db.prepare(`PRAGMA table_info(webhooks)`).all() as Array<{ name: string }>
  if (!hookCols.some(c => c.name === 'subscriber_id'))
    db.run(`ALTER TABLE webhooks ADD COLUMN subscriber_id TEXT`)
  // NULL on a row written before it, which no tenant's admin is shown.
  if (!hookCols.some(c => c.name === 'tenant_id'))
    db.run(`ALTER TABLE webhooks ADD COLUMN tenant_id TEXT`)
  if (!hookCols.some(c => c.name === 'activated_at'))
    db.run(`ALTER TABLE webhooks ADD COLUMN activated_at INTEGER`)
  const delCols = db.prepare(`PRAGMA table_info(webhook_deliveries)`).all() as Array<{ name: string }>
  if (!delCols.some(c => c.name === 'tenant_id'))
    db.run(`ALTER TABLE webhook_deliveries ADD COLUMN tenant_id TEXT`)
  if (!delCols.some(c => c.name === 'finished_at'))
    db.run(`ALTER TABLE webhook_deliveries ADD COLUMN finished_at INTEGER`)

  db.run(`CREATE INDEX IF NOT EXISTS wh_del_status ON webhook_deliveries(status, next_retry_at)`)
  db.run(`CREATE INDEX IF NOT EXISTS wh_del_webhook ON webhook_deliveries(webhook_id)`)

  db.run(`
    CREATE TABLE IF NOT EXISTS webhook_subscriptions (
      id         TEXT    PRIMARY KEY,
      to_label   TEXT    NOT NULL,
      secrets    TEXT    NOT NULL,
      active     INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)

  // Keyed per subscription: a sender's delivery id is its own and two senders
  // may mint the same one.
  db.run(`
    CREATE TABLE IF NOT EXISTS webhook_receipts (
      subscription_id TEXT    NOT NULL REFERENCES webhook_subscriptions(id) ON DELETE CASCADE,
      event_id        TEXT    NOT NULL,
      event           TEXT    NOT NULL,
      received_at     INTEGER NOT NULL,
      applied_at      INTEGER,
      PRIMARY KEY (subscription_id, event_id)
    )
  `)

  const stmtInsertSub  = db.prepare(
    `INSERT INTO webhook_subscriptions (id, to_label, secrets, active, created_at) VALUES (?, ?, ?, 1, ?)`
  )
  const stmtDeleteSub  = db.prepare(`DELETE FROM webhook_subscriptions WHERE id = ?`)
  const stmtListSubs   = db.prepare(`SELECT * FROM webhook_subscriptions ORDER BY created_at DESC`)
  const stmtGetSub     = db.prepare(`SELECT * FROM webhook_subscriptions WHERE id = ?`)
  const stmtGetReceipt = db.prepare(`SELECT * FROM webhook_receipts WHERE subscription_id = ? AND event_id = ?`)
  const stmtInsertReceipt = db.prepare(
    `INSERT INTO webhook_receipts (subscription_id, event_id, event, received_at, applied_at) VALUES (?, ?, ?, ?, ?)`
  )
  const stmtMarkApplied = db.prepare(
    `UPDATE webhook_receipts SET applied_at = ? WHERE subscription_id = ? AND event_id = ?`
  )

  // Prepared statements
  const stmtInsertHook = db.prepare(
    `INSERT INTO webhooks (id, url, events, secret, active, created_at, subscriber_id, tenant_id)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?)`
  )
  const stmtDeleteHook = db.prepare(`DELETE FROM webhooks WHERE id = ?`)
  // Stamped only on the way from off to on, or turning on one already on would
  // forgive its failures.
  const stmtSetActive  = db.prepare(
    `UPDATE webhooks
     SET activated_at = CASE WHEN active = 0 AND ?1 = 1 THEN ?3 ELSE activated_at END, active = ?1
     WHERE id = ?2`
  )
  const stmtListHooks     = db.prepare(`SELECT * FROM webhooks ORDER BY created_at DESC`)
  // Find hooks subscribed to this event, or to the wildcard '*'.
  //
  // Uses json_each() for EXACT element equality. This was a LIKE built from
  // the event name — `events LIKE ('%"' || ? || '"%')` — which made the event
  // name a SQL pattern, so its metacharacters matched other registrations:
  //
  //   event 'user_created' → '_' matched any char → delivered to a hook
  //                          subscribed only to 'userXcreated'
  //   event '%'            → matched EVERY registration
  //
  // That is a payload leak: a partner receives, HMAC-signed, an event they
  // never subscribed to. Equality has no metacharacters to escape.
  const stmtFindForEvent  = db.prepare(`
    SELECT * FROM webhooks
    WHERE active = 1
      AND EXISTS (
        SELECT 1 FROM json_each(webhooks.events)
        WHERE json_each.value = ? OR json_each.value = '*'
      )
    ORDER BY created_at DESC
  `)
  const stmtGetHook    = db.prepare(`SELECT * FROM webhooks WHERE id = ?`)

  const stmtInsertDel  = db.prepare(
    `INSERT INTO webhook_deliveries (id, webhook_id, event, payload, status, attempts, next_retry_at, delivered_at, last_error, created_at, tenant_id)
     VALUES (?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, ?)`
  )
  const stmtUpdateDel  = db.prepare(
    `UPDATE webhook_deliveries
     SET status = ?, attempts = ?, next_retry_at = ?, delivered_at = ?, last_error = ?, finished_at = ?
     WHERE id = ?`
  )
  const stmtPendingRetries = db.prepare(
    `SELECT * FROM webhook_deliveries
     WHERE status = 'failed' AND next_retry_at <= ?
       AND webhook_id IN (SELECT id FROM webhooks WHERE active = 1)
     ORDER BY next_retry_at ASC
     LIMIT ?`
  )
  // The claim is next_retry_at, which a pending row otherwise leaves null.
  const stmtClaimInterrupted = db.prepare(
    `UPDATE webhook_deliveries SET next_retry_at = ?1 + ?2
     WHERE id IN (
       SELECT id FROM webhook_deliveries
       WHERE status = 'pending' AND event <> '${TEST_EVENT}'
         AND COALESCE(next_retry_at, created_at + ?2) <= ?1
         AND webhook_id IN (SELECT id FROM webhooks WHERE active = 1)
       ORDER BY created_at ASC
       LIMIT ?3
     )
     RETURNING *`
  )
  const stmtGetDeliveries = db.prepare(
    `SELECT * FROM webhook_deliveries
     WHERE webhook_id = ?
     ORDER BY created_at DESC
     LIMIT ?`
  )
  const stmtAllDeliveries = db.prepare(
    `SELECT * FROM webhook_deliveries
     ORDER BY created_at DESC
     LIMIT ?`
  )
  const stmtTenantDeliveries = db.prepare(
    `SELECT * FROM webhook_deliveries
     WHERE webhook_id IN (SELECT id FROM webhooks WHERE tenant_id = ?1)
       AND (?2 IS NULL OR webhook_id = ?2)
     ORDER BY created_at DESC
     LIMIT ?3`
  )
  const stmtFinishedDeliveries = db.prepare(
    `SELECT * FROM webhook_deliveries
     WHERE status IN ('delivered', 'dead')
       AND (?1 IS NULL OR webhook_id = ?1)
       AND (?2 IS NULL OR webhook_id IN (SELECT id FROM webhooks WHERE tenant_id = ?2))
       AND COALESCE(finished_at, created_at) >= COALESCE(
         (SELECT activated_at FROM webhooks WHERE id = webhook_deliveries.webhook_id), 0)
     ORDER BY COALESCE(finished_at, created_at) DESC
     LIMIT ?3`
  )
  const stmtGetDelivery = db.prepare(`SELECT * FROM webhook_deliveries WHERE id = ?`)

  // Row → object helpers
  type HookRow = {
    id: string; url: string; events: string; secret: string
    active: number; created_at: number; subscriber_id: string | null; tenant_id: string | null
  }
  type DelRow = {
    id: string; webhook_id: string; event: string; payload: string
    status: string; attempts: number; next_retry_at: number | null
    delivered_at: number | null; last_error: string | null; created_at: number; tenant_id: string | null
    finished_at: number | null
  }

  function rowToHook(r: HookRow): WebhookRegistration {
    return {
      id:         r.id,
      url:        r.url,
      events:     JSON.parse(r.events) as string[],
      secret:     r.secret,
      active:     r.active === 1,
      createdAt:  r.created_at,
      subscriber: r.subscriber_id ?? null,
      tenant:     r.tenant_id ?? null,
    }
  }

  function rowToDelivery(r: DelRow): WebhookDelivery {
    return {
      id:          r.id,
      webhookId:   r.webhook_id,
      event:       r.event,
      payload:     JSON.parse(r.payload),
      status:      r.status as DeliveryStatus,
      attempts:    r.attempts,
      nextRetryAt: r.next_retry_at,
      deliveredAt: r.delivered_at,
      lastError:   r.last_error,
      createdAt:   r.created_at,
      tenant:      r.tenant_id ?? null,
    }
  }

  type SubRow     = { id: string; to_label: string; secrets: string; active: number; created_at: number }
  type ReceiptRow = { subscription_id: string; event_id: string; event: string; received_at: number; applied_at: number | null }

  const rowToSubscription = (r: SubRow): WebhookSubscription => ({
    id: r.id, to: r.to_label, secrets: JSON.parse(r.secrets) as string[],
    active: r.active === 1, createdAt: r.created_at,
  })
  const rowToReceipt = (r: ReceiptRow): WebhookReceipt => ({
    subscriptionId: r.subscription_id, eventId: r.event_id, event: r.event,
    receivedAt: r.received_at, appliedAt: r.applied_at,
  })

  return {

    async subscribe(to, secrets): Promise<WebhookSubscription> {
      const id  = crypto.randomUUID()
      const now = Date.now()
      stmtInsertSub.run(id, to, JSON.stringify(secrets), now)
      return { id, to, secrets, active: true, createdAt: now }
    },

    async unsubscribe(id) {
      stmtDeleteSub.run(id)
    },

    async subscriptions(): Promise<WebhookSubscription[]> {
      return (stmtListSubs.all() as SubRow[]).map(rowToSubscription)
    },

    async getSubscription(id): Promise<WebhookSubscription | null> {
      const r = stmtGetSub.get(id) as SubRow | null
      return r ? rowToSubscription(r) : null
    },

    async receipt(subscriptionId, eventId): Promise<WebhookReceipt | null> {
      const r = stmtGetReceipt.get(subscriptionId, eventId) as ReceiptRow | null
      return r ? rowToReceipt(r) : null
    },

    async recordReceipt(receipt) {
      stmtInsertReceipt.run(receipt.subscriptionId, receipt.eventId, receipt.event, receipt.receivedAt, receipt.appliedAt)
    },

    async markApplied(subscriptionId, eventId, at) {
      stmtMarkApplied.run(at, subscriptionId, eventId)
    },

    async register(url, events, secret?, subscriber?, tenant = null): Promise<WebhookRegistration> {
      const id  = crypto.randomUUID()
      const sec = secret ?? generateSecret()
      const now = Date.now()
      const sub = subscriber == null ? null : String(subscriber)
      stmtInsertHook.run(id, url, JSON.stringify(events), sec, now, sub, tenant)
      return { id, url, events, secret: sec, active: true, createdAt: now, subscriber: sub, tenant }
    },

    async unregister(id) {
      stmtDeleteHook.run(id)
    },

    async setActive(id, active) {
      stmtSetActive.run(active ? 1 : 0, id, Date.now())
    },

    async list(): Promise<WebhookRegistration[]> {
      return (stmtListHooks.all() as HookRow[]).map(rowToHook)
    },

    async getRegistration(id): Promise<WebhookRegistration | null> {
      const r = stmtGetHook.get(id) as HookRow | null
      return r ? rowToHook(r) : null
    },

    async findForEvent(event): Promise<WebhookRegistration[]> {
      // SQL-level filter: only loads webhooks that subscribe to this event
      // or the wildcard '*'. Avoids full table scan in JavaScript.
      return (stmtFindForEvent.all(event) as HookRow[]).map(rowToHook)
    },

    async createDelivery(webhookId, event, payload, tenant = null): Promise<WebhookDelivery> {
      const id  = crypto.randomUUID()
      const now = Date.now()
      stmtInsertDel.run(id, webhookId, event, JSON.stringify(payload), now, tenant)
      return {
        id, webhookId, event, payload, status: 'pending',
        attempts: 0, nextRetryAt: null, deliveredAt: null,
        lastError: null, createdAt: now, tenant,
      }
    },

    async updateDelivery(id, updates) {
      const existing = stmtGetDelivery.get(id) as DelRow | null
      if (!existing) return

      // Key presence, not `??`. With `??` an explicit null meant "leave it
      // alone", so a nullable column could never be CLEARED — a delivery that
      // succeeded on retry kept its stale lastError and next_retry_at, and the
      // history showed a 'delivered' row still carrying "HTTP 500".
      type Bindable = string | number | null
      const pick = <K extends keyof typeof updates>(key: K, current: Bindable): Bindable =>
        (key in updates ? updates[key] : current) as Bindable
      const ended = updates.status === 'delivered' || updates.status === 'dead'

      stmtUpdateDel.run(
        pick('status',      existing.status),
        pick('attempts',    existing.attempts),
        pick('nextRetryAt', existing.next_retry_at),
        pick('deliveredAt', existing.delivered_at),
        pick('lastError',   existing.last_error),
        ended ? Date.now() : existing.finished_at,
        id
      )
    },

    async pendingRetries(now, limit = 100, attemptLimitMs): Promise<WebhookDelivery[]> {
      const interrupted = attemptLimitMs === undefined
        ? []
        : stmtClaimInterrupted.all(now, attemptLimitMs, limit) as DelRow[]
      const due = stmtPendingRetries.all(now, limit - interrupted.length) as DelRow[]
      return [...interrupted, ...due].map(rowToDelivery)
    },

    async getDeliveries({ webhookId, tenant, limit = 50, finished }): Promise<WebhookDelivery[]> {
      if (finished)
        return (stmtFinishedDeliveries.all(webhookId ?? null, tenant ?? null, limit) as DelRow[]).map(rowToDelivery)
      if (tenant !== undefined)
        return (stmtTenantDeliveries.all(tenant, webhookId ?? null, limit) as DelRow[]).map(rowToDelivery)
      if (webhookId) {
        return (stmtGetDeliveries.all(webhookId, limit) as DelRow[]).map(rowToDelivery)
      }
      return (stmtAllDeliveries.all(limit) as DelRow[]).map(rowToDelivery)
    },

    async getDelivery(id): Promise<WebhookDelivery | null> {
      const r = stmtGetDelivery.get(id) as DelRow | null
      return r ? rowToDelivery(r) : null
    },
  }
}

// ─── HMAC signing ──────────────────────────────────────────────────────────
//
// `@frontierjs/toolbelt/signature` is the one definition of what a signed
// machine-to-machine request is, and that file's own header names this delivery
// path as one of the three signers it exists to unify. It signed
// `${timestamp}.${body}`, which binds neither the METHOD nor the PATH — so a
// captured signature replays against any other endpoint on the same receiver
// that trusts the same secret, and there is no nonce for a receiver to reject a
// repeat with. Both are things a subscriber has no way to add from its side.
//
// The prefix keeps this plugin's own header names (`X-Webhook-*`), which is what
// the prefix parameter is for: the canonical string is shared, the spelling on
// the wire stays the product's.

function generateSecret(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

// ─── Delivery engine ───────────────────────────────────────────────────────

export interface WebhookDeliveryResult {
  ok:         boolean
  statusCode: number | null
  error:      string | null
  ms:         number
}

async function attemptDelivery(
  registration: WebhookRegistration,
  delivery:     WebhookDelivery,
  targets:      PublicUrlOptions = {},
): Promise<WebhookDeliveryResult> {

  // Re-graded per attempt, not only at registration: a name that resolved to a
  // public address when somebody registered it can resolve to `127.0.0.1` an
  // hour later, and a retry ladder runs for a day. The fetch connects to the
  // address that was graded: a name resolved again by the connect could answer
  // loopback this time.
  let pin: ReturnType<typeof pinTo> | null = null
  try {
    const graded = await gradePublicUrl(registration.url, targets)
    if (graded.address) pin = pinTo(graded.url, graded.address)
  }
  catch (err) {
    return { ok: false, statusCode: null, error: (err as Error).message, ms: 0 }
  }

  const body      = JSON.stringify({
    id:        delivery.id,
    event:     delivery.event,
    timestamp: Math.floor(Date.now() / 1000),
    data:      delivery.payload,
  })

  const timestamp = Math.floor(Date.now() / 1000)
  // The path alone, not the whole URL: a receiver behind a proxy recomputes from
  // the request it was handed, which carries no origin.
  const path   = (() => { try { return new URL(registration.url).pathname } catch { return registration.url } })()
  // Signed since `FJS-678`: a subscriber URL carrying a parameter would verify
  // unchanged against any other value of it.
  const query  = (() => { try { return new URL(registration.url).search } catch { return '' } })()
  const signed = await signRequest({
    secret: registration.secret,
    method: 'POST',
    path,
    query,
    body,
    prefix: 'X-Webhook',
    timestamp,
    // Per ATTEMPT, not per delivery. A nonce is what a receiver refuses a REPLAY
    // by, and this plugin retries the same delivery up to six times — reusing
    // the id would make every legitimate retry indistinguishable from an attack
    // and dead-letter it against any receiver that keeps a nonce store. The
    // identity of the EVENT is `x-webhook-id`, which is stable across attempts
    // and is what a receiver deduplicates on. Two mechanisms, two lifetimes.
    nonce:  crypto.randomUUID()
  })

  const start = Date.now()

  try {
    const res = await fetch(pin?.url ?? registration.url, {
      method:  'POST',
      headers: {
        'content-type':        'application/json',
        'x-webhook-id':        delivery.id,
        'x-webhook-event':     delivery.event,
        ...signed,
        ...pin?.headers,
      },
      body,
      ...(pin?.tls && { tls: pin.tls }),
      // A redirect is a destination this app never graded, and `fetch` follows
      // one by default carrying the signature and the payload with it — so a
      // subscriber who passes the target check can hand both to any host by
      // answering 307. A 3xx is a failed delivery, and the location is in the
      // error so its owner can see what happened.
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })

    const redirected = res.status >= 300 && res.status < 400
    return {
      ok:         res.ok && !redirected,
      statusCode: res.status,
      error:      redirected ? `redirect refused (HTTP ${res.status} → ${res.headers.get('location') ?? 'no location'})`
                : res.ok     ? null
                :              `HTTP ${res.status}`,
      ms:         Date.now() - start,
    }
  } catch (err) {
    return {
      ok:         false,
      statusCode: null,
      error:      (err as Error).message,
      ms:         Date.now() - start,
    }
  }
}

// ─── WebhookManager — public API attached to app.webhooks ─────────────────

export interface WebhookManager {
  // Registration
  //
  // `subscriber` is who the registration speaks for and every delivery is
  // graded as them (`FJS-D193`). Absent, it is the principal in scope — which
  // is the caller for the HTTP route and nobody for app code at boot. State
  // `null` to say *nobody* deliberately.
  //
  // It is made in the tenant in scope. In none, it receives from every tenant
  // and its `subscriber` is looked up in each, so the id must name the same
  // person in all of them: where each tenant keeps its own users, `7` is a
  // different person's rows in every file.
  register:   (url: string, events: string[], secret?: string,
               subscriber?: string | number | null) => Promise<WebhookRegistration>
  unregister: (id: string)  => Promise<void>
  // Off, nothing new is sent and waiting retries hold. On again, those retries
  // go out and the failures that turned it off no longer count (`FJS-D2671`).
  // Null where there is no such registration.
  setActive:  (id: string, active: boolean) => Promise<WebhookRegistration | null>
  list:       ()            => Promise<WebhookRegistration[]>

  // Manual delivery — bypasses the event listener, useful for testing
  deliver: (event: string, payload: unknown) => Promise<void>

  // Retry a specific dead delivery. A subscriber who may no longer read the row
  // is sent nothing: the delivery is `cancelled` and `error` says why.
  retry: (deliveryId: string) => Promise<WebhookDeliveryResult | null>

  // Delivery history
  deliveries: (webhookId?: string, limit?: number) => Promise<WebhookDelivery[]>
  getDelivery: (id: string) => Promise<WebhookDelivery | null>

  // Receiving
  //
  // `subscribe` mints the row this app verifies a far app's deliveries with.
  // `path` is the route under this app's `apiPrefix`; the far app's
  // `register(url, events, secret)` takes `${origin}${path}` and `secrets[0]`.
  // The secret is minted HERE, so the row is complete before anything is
  // registered anywhere; passing `secrets` instead means the far app chose.
  subscribe:     (sub: { to: string; secrets?: string[] }) => Promise<WebhookSubscription & { path: string }>
  unsubscribe:   (id: string) => Promise<void>
  subscriptions: () => Promise<WebhookSubscription[]>

  // Internal — one retry, as the scheduler makes it
  _store: IWebhookStore
  _attemptAndRecord: (registration: WebhookRegistration, delivery: WebhookDelivery) => Promise<void>
}

// ─── Plugin options ────────────────────────────────────────────────────────

export interface WebhookOptions {
  // Which events to fan out. Use ['*'] for everything.
  events: string[]

  // Where registrations and deliveries live — `createSqliteWebhookStore(db)`
  // over a bun:sqlite Database, or any IWebhookStore (e.g. Postgres-backed).
  store: IWebhookStore

  // How often to poll for overdue retries (ms). Default 60 000.
  retryInterval?: number

  // Where a registration may point. Default: https, resolving to a public
  // address — see `core/public-url.ts`. A test with a receiver on localhost turns both
  // off and says so in one place.
  targets?: PublicUrlOptions

  // The gate level a caller needs to manage registrations over HTTP. Default
  // ADMINISTRATOR(5): a registration is a standing grant to receive this app's
  // events, and it hands back an HMAC secret, so *any signed-in caller* is the
  // wrong subscriber (`FJS-681`).
  manage?: number

  // Stop delivering to a registration after this many consecutive deliveries
  // reach 'dead'. Default 3; 0 never deactivates. A dead-lettered delivery is
  // per EVENT, so a receiver that has gone away keeps costing seven attempts
  // per event for ever unless something says stop.
  deactivateAfterDead?: number

  // What to do with a verified delivery from an app this one subscribed to.
  // Absent, the receiving route is not mounted: a subscription with nothing to
  // receive it would be a 500 on every delivery. Runs inside the request scope
  // with no principal — call a service `{ user: SYSTEM }` or as whom
  // the app decides; the route itself never mints one.
  receive?: ReceiveHandler
}

/** The route a subscription is delivered to, under `apiPrefix`. The id is in the PATH so the signature binds it. */
export const SUBSCRIPTION_PATH = '/webhooks/subscriptions/{id}'

// The sender's window is the receiver's: a tighter one refuses real deliveries
// from a laptop that slept, a wider one is a longer replay window for nothing.
const TOLERANCE_SECONDS = 300

// A registration whose subscriber is `undefined` — a custom store that does not
// record one — cannot be keyed by that value beside a real `null`, and Map
// treats the two as distinct keys already. The sentinel is for READING: it makes
// the two cases visible at the call site rather than resting on a Map subtlety.
const UNRECORDED = Symbol('subscriber not recorded')

// ─── webhooks() plugin ─────────────────────────────────────────────────────

export function webhooks(opts: WebhookOptions): Plugin {

  return {
    name: 'webhooks',

    // Synchronous: every await below lives inside a nested handler, not here.
    register(app: App): void {

      const lookupTimeoutMs     = opts.targets?.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS
      const targets             = { ...opts.targets, lookupTimeoutMs }
      const manageLevel         = opts.manage ?? 5           // ADMINISTRATOR
      const deactivateAfterDead = opts.deactivateAfterDead ?? 3

      // ── Resolve store ──────────────────────────────────────────────
      // Stated, never derived from app.db: the client there is the app's
      // schema, and these two tables are in none (`FJS-D641`).
      if (!opts.store) {
        throw new Error(
          '[webhooks] No store. Pass one: ' +
          "webhooks({ store: createSqliteWebhookStore(new Database('webhooks.db')) }), " +
          'or any IWebhookStore.'
        )
      }
      const store: IWebhookStore = opts.store

      // The same read `app.get` makes when it mounts the route, so the path a
      // subscription hands out is the one the signature is checked against.
      const subscriptionPath = (id: string): string =>
        `${normalizePrefix((app.config as { apiPrefix?: string }).apiPrefix)}${SUBSCRIPTION_PATH.replace('{id}', id)}`

      // ── Delivery helper ────────────────────────────────────────────

      /**
       * Records the outcome of ONE attempt: status, attempt count, retry
       * schedule, dead-lettering, and the matching event.
       *
       * Split out so manual retry() shares it. retry() used to write its own
       * status updates and got them wrong — no exhaustion check, so a delivery
       * retried by hand ran past MAX_ATTEMPTS and never dead-lettered, and no
       * nextRetryAt, so it kept its stale one.
       */
      async function recordResult(
        registration: WebhookRegistration,
        delivery:     WebhookDelivery,
        result:       WebhookDeliveryResult
      ): Promise<void> {

        const now = Date.now()

        if (result.ok) {
          await store.updateDelivery(delivery.id, {
            status:      'delivered',
            attempts:    delivery.attempts + 1,
            deliveredAt: now,
            nextRetryAt: null,
            lastError:   null,
          })
          app.events.emit('webhook:delivered', { delivery, result })
          return
        }

        const attempts    = delivery.attempts + 1
        const retryDelay  = RETRY_DELAYS[attempts - 1]
        const isExhausted = attempts >= MAX_ATTEMPTS

        await store.updateDelivery(delivery.id, {
          status:      isExhausted ? 'dead' : 'failed',
          attempts,
          nextRetryAt: isExhausted ? null : now + retryDelay,
          lastError:   result.error,
        })

        app.events.emit(
          isExhausted ? 'webhook:dead' : 'webhook:failed',
          { delivery: { ...delivery, attempts }, result }
        )

        if (!isExhausted || !deactivateAfterDead) return

        // A dead delivery is per EVENT, so a receiver that has gone away keeps
        // costing seven attempts of every event for ever. Counted over the
        // registration's last deliveries to END and reset by any success, so a
        // subscriber that is merely flaky is not turned off. Not the last ones
        // created: under steady traffic those are still on the ladder, and a
        // receiver that has gone away would never be turned off.
        const recent = await store.getDeliveries({ webhookId: registration.id, limit: deactivateAfterDead, finished: true })
        if (recent.length < deactivateAfterDead || !recent.every(d => d.status === 'dead')) return
        await store.setActive(registration.id, false)
        app.events.emit('webhook:deactivated', {
          registration: redact({ ...registration, active: false }),
          reason:       `${deactivateAfterDead} consecutive deliveries dead-lettered`,
        })
      }

      async function attemptAndRecord(
        registration: WebhookRegistration,
        delivery:     WebhookDelivery
      ): Promise<void> {
        await recordResult(registration, delivery, await attemptDelivery(registration, delivery, targets))
      }

      // An attempt that THREW wrote no outcome, so nothing in the table says why.
      // The row is still due and the clock takes it again, a second send of a
      // delivery the partner may already hold.
      function unrecorded(delivery: WebhookDelivery, err: unknown): void {
        app.logger.error(`[webhooks] delivery ${delivery.id} of '${delivery.event}' recorded no outcome, so it will be retried — ${(err as Error)?.message ?? String(err)}`)
      }

      /** Every attempt after the first, whoever asked for it: the clock, a person, or a restart. */
      async function retryDelivery(
        registration: WebhookRegistration,
        delivery:     WebhookDelivery,
      ): Promise<WebhookDeliveryResult> {
        // A ping carries no row, and its event names no service.
        const answer = delivery.event === TEST_EVENT
          ? { send: true as const }
          : await mayStillRead(app, { ...delivery, subscriber: registration.subscriber })

        if (answer.send) {
          const result = await attemptDelivery(registration, delivery, targets)
          await recordResult(registration, delivery, result)
          return result
        }

        const result = { ok: false, statusCode: null, error: answer.reason, ms: 0 }
        // A database that would not open refused nobody, so the ladder goes on.
        if (answer.unanswered) {
          await recordResult(registration, delivery, result)
          return result
        }
        await store.updateDelivery(delivery.id, { status: 'cancelled', nextRetryAt: null, lastError: answer.reason })
        refuse(delivery.event, registration, answer.reason)
        return result
      }

      // ── Fan-out on event bus ───────────────────────────────────────

      const listenEvents = opts.events

      /**
       * @param waitForDelivery await the HTTP attempts before resolving.
       *
       * The event-bus path passes false: a slow partner must never block the
       * emitter, and failures are tracked in the table for the retry scheduler.
       * manager.deliver() passes true — it is documented as "useful for
       * testing", and it used to resolve BEFORE anything was sent, so a caller
       * could not observe the outcome it was calling the method to observe.
       */
      async function handleEvent(
        eventName:       string,
        payload:         unknown,
        waitForDelivery = false,
      ): Promise<void> {
        const scope = tenantKey(app.tenant())
        const found = await store.findForEvent(eventName)
        if (!found.length) return

        const boundary = await boundaryOf(app, eventName)
        if ('reason' in boundary) {
          for (const reg of found) refuse(eventName, reg, boundary.reason)
          return
        }
        let attempts: Promise<void>[]
        try {
          const from = await tenantOfEvent(app, { db: boundary.db, event: eventName, payload, scope })
          const registrations = found.filter(reg => receivesFrom(reg, from))
          attempts = await fanOut(eventName, payload, { db: boundary.db, from, registrations })
        }
        finally { boundary.release() }
        if (waitForDelivery) await Promise.all(attempts)
      }

      const tenantKey = (tenant: unknown): string | null => tenant == null ? null : String(tenant)

      // Here and not in the store, whose own answer could forget to. Another
      // tenant's event is no refusal, or each one would report every tenant.
      function receivesFrom(reg: WebhookRegistration, from: string | null): boolean {
        if (!isTenanted() || reg.tenant === null) return true
        return from !== null && tenantKey(reg.tenant) === from
      }

      function isTenanted(): boolean {
        return !!(app as { tenants?: unknown }).tenants || rowTenancyOf(app.db) !== null
      }

      // Not recorded as pending either: a payload this subscriber may not read
      // must not sit in a retry table for a day waiting to be sent.
      function refuse(event: string, reg: WebhookRegistration, reason: string): void {
        app.events.emit('webhook:refused', { event, webhookId: reg.id, reason })
      }

      /** Shape, record and start every delivery. Answers the attempts, which need no client. */
      async function fanOut(
        eventName: string,
        payload:   unknown,
        { db, from, registrations }: {
          db: unknown; from: string | null; registrations: WebhookRegistration[]
        },
      ): Promise<Promise<void>[]> {
        const attempts: Promise<void>[] = []

        // One shaping per SUBSCRIBER rather than per registration — two
        // destinations registered by one person read the same rows, and
        // `$readAs` is the expensive half. `channels.ts` groups a broadcast the
        // same way and for the same reason.
        //
        // A store that does not record a subscriber answers `undefined`, which
        // is a different key from `null`: *cannot say* against *nobody*.
        const shaped = new Map<unknown, ShapeResult>()

        for (const reg of registrations) {
          const key = reg.subscriber === undefined ? UNRECORDED : reg.subscriber
          let answer = shaped.get(key)
          if (!answer) {
            answer = await shapeForSubscriber({
              db,
              tenant: from,
              app,
              event:      eventName,
              payload,
              subscriber: reg.subscriber,
            })
            shaped.set(key, answer)
          }

          if (!answer.deliver) {
            refuse(eventName, reg, answer.reason)
            continue
          }

          try {
            const delivery = await store.createDelivery(reg.id, eventName, answer.payload, from)
            attempts.push(attemptAndRecord(reg, delivery).catch(err => unrecorded(delivery, err)))
          } catch (err) {
            app.events.emit('webhook:error', { event: eventName, error: err })
          }
        }

        return attempts
      }

      // Subscribe to declared events
      if (listenEvents.includes('*')) {
        // Wildcard — use onAny() so we receive the actual event name
        // without monkey-patching emit. Skips internal webhook: events
        // to avoid infinite loops.
        app.events.onAny((event, data) => {
          if (!event.startsWith('webhook:') && !event.startsWith('__')) {
            handleEvent(event, data).catch(() => {})
          }
        })
      } else {
        for (const event of listenEvents) {
          app.events.on(event, (data) => {
            handleEvent(event, data).catch(() => {})
          })
        }
      }

      // ── Retry scheduler ────────────────────────────────────────────

      const retryInterval = opts.retryInterval ?? 60_000

      app.scheduler.every(
        `${Math.floor(retryInterval / 1000)} seconds`,
        async () => {
          const overdue = await store.pendingRetries(Date.now(), undefined, attemptLimitMs(lookupTimeoutMs))
          if (!overdue.length) return
          // Batch registration lookups: one query per DISTINCT webhook, not
          // one per delivery (the old N+1 did up to `limit` sequential round
          // trips per tick even when every delivery shared one registration).
          const regCache = new Map<string, WebhookRegistration | null>()
          for (const delivery of overdue) {
            let reg = regCache.get(delivery.webhookId)
            if (reg === undefined) {
              reg = await store.getRegistration(delivery.webhookId)
              regCache.set(delivery.webhookId, reg)
            }
            if (!reg || !reg.active) continue
            retryDelivery(reg, delivery).catch(err => unrecorded(delivery, err))
          }
        }
      )

      // ── Whose registration ─────────────────────────────────────────

      /**
       * The tenant work is being done in, or null for none. Never read off a
       * body: a caller naming their own would be naming anybody's.
       *
       * `app.tenant()` answers inside a service call. A raw route has resolved
       * none, since under both strategies the data hook is what does.
       */
      async function tenantInScope(): Promise<string | null> {
        const known = tenantKey(app.tenant())
        if (known !== null) return known

        const caller = app.principal()
        if (!namesTenant(caller)) return null
        return app.withDb((db, user) => tenantKey(app.tenant()) ?? claimedTenant(db, user))
      }

      /**
       * The tenant a management route is limited to, or null for all of them.
       *
       * Naming no tenant is refused rather than read as *every tenant*: a shop's
       * admin only has to leave a header out to do it. `createApp({ tenants })`
       * has no claim that marks an operator, so there it is always refused, by
       * the data hook, and the whole list is `app.webhooks.list()`.
       */
      async function managedTenant(): Promise<string | null> {
        // Nobody passes the guard only in development, in an app with no auth.
        if (!app.principal()) return tenantInScope()
        if (!isTenanted()) return null

        return app.withDb((db, user) => {
          const no      = currentCall()?.locals[NO_CLAIM] as NoClaim | undefined
          const tenancy = rowTenancyOf(db)
          if (!tenancy) {
            if (no) refuseUnnamed(no, 'tenant')
            return tenantKey(app.tenant())
          }

          const held = heldTenants(user, tenancy)
          if (held.length && held.every(tenant => tenant !== null && tenant === held[0])) return held[0]!
          if (held.some(tenant => tenant !== null)) throw new Forbidden(
            `Whoever is acting for you does not belong to the '${tenancy.claim}' this request names. ` +
            `Add them there, or do this yourself.`)

          // One the operator does not belong to is still one they named.
          if (no?.reason !== 'refused' && user && holdsPlatform(user, tenancy)) return null
          return refuseUnnamed(no, tenancy.claim!)
        })
      }

      // 400 where the request is incomplete and 403 where it is refused, as a
      // scoped service answers. Never 401, which a client answers by signing out.
      function refuseUnnamed(no: NoClaim | undefined, claim: string): never {
        if (no?.reason === 'unnamed') throw new BadRequest(
          `This request names no '${claim}', and a webhook belongs to one` +
          (no.namedBy ? ` — name one with ${no.namedBy}.` : '.'))
        if (no) throw new Forbidden(`You do not belong to the '${claim}' this request names, and its webhooks are its own.`)
        throw new Forbidden(`This session carries no '${claim}', and a webhook belongs to one.`)
      }

      /** The tenant each side of this caller holds: one, or two where a bot is acting for somebody. */
      function heldTenants(user: object | null, { claim, admission }: ResolvedTenancy): Array<string | null> {
        if (!user) return []
        const sides = (standingsOf(user) ?? [user]) as Array<Record<string, unknown>>
        return sides.map(side => tenantKey(side[claim!] ?? (admission ? side[admission] : undefined)))
      }

      // The data hook refuses a request that names no tenant of
      // `createApp({ tenants })`, and an operator's names none.
      function namesTenant(caller: unknown): boolean {
        const registry = (app as { tenants?: TenantRegistryLike }).tenants
        if (!registry) return caller !== null
        const headers   = inheritedCaller().headers
        const principal = caller ? toDataPrincipal(caller) : null
        return registry.tenantFor?.({ host: headers.host ?? null, headers, principal }) != null
      }

      // A client the app was handed without `createApp({ db })` has no data hook
      // to lift the claim, and reading that as *no tenant* would show everything.
      function claimedTenant(db: unknown, user: object | null): string | null {
        const tenancy = rowTenancyOf(db)
        return tenancy && user ? heldTenants(user, tenancy)[0] ?? null : null
      }

      const manages = (tenant: string | null, hook: WebhookRegistration): boolean =>
        tenant === null || tenantKey(hook.tenant) === tenant

      // ── Build WebhookManager public API ──────────────────────────

      const manager: WebhookManager = {

        async register(url, events, secret, subscriber) {
          // Graded here rather than in the store, so a custom store cannot
          // arrive without the check — and again before every attempt, since
          // what a name resolves to is not fixed at registration.
          await assertPublicUrl(url, targets)

          // The subscriber is READ from the principal in scope and never taken
          // from a caller's payload. `IAuth.sessionFor` must not be wired to
          // anything a request can name, and a registration whose subscriber the
          // registrant chose is exactly that: level 5 is the bar for making
          // one, and it would then be the bar for receiving anything.
          // A delivery is graded on the subscriber alone, long after the bot has gone.
          const caller = app.principal()
          if (subscriber === undefined || (subscriber !== null && String(subscriber) === String(caller?.id)))
            refusePair(caller, 'register a webhook')
          const who = subscriber === undefined
            ? ((app.principal() as { id?: string | number } | null)?.id ?? null)
            : subscriber

          if (who === null) sayUnowned(url, app.db)

          const tenant = await tenantInScope()
          const made   = await store.register(url, events, secret, who, tenant)
          // A store that dropped it made a registration that receives from every tenant.
          if (tenant !== null && tenantKey(made.tenant) !== tenant) {
            await store.unregister(made.id)
            throw new GeneralError('The webhook store did not record the tenant of a registration')
          }
          return made
        },

        async unregister(id) {
          return store.unregister(id)
        },

        async setActive(id, active) {
          await store.setActive(id, active)
          return store.getRegistration(id)
        },

        async list() {
          return store.list()
        },

        async deliver(event, payload) {
          await handleEvent(event, payload, true)
        },

        async retry(deliveryId) {
          const delivery = await store.getDelivery(deliveryId)
          if (!delivery) return null
          const reg = await store.getRegistration(delivery.webhookId)
          if (!reg) return null
          return retryDelivery(reg, delivery)
        },

        async deliveries(webhookId, limit) {
          return store.getDeliveries({ webhookId, limit })
        },

        async getDelivery(id) {
          return store.getDelivery(id)
        },

        async subscribe({ to, secrets }) {
          if (typeof to !== 'string' || !to)
            throw new TypeError('webhooks.subscribe: `to` names who this app subscribed to')
          if (secrets !== undefined && (!Array.isArray(secrets) || !secrets.length || secrets.some(s => typeof s !== 'string' || !s)))
            throw new TypeError('webhooks.subscribe: secrets is a non-empty list of strings')
          const sub = await store.subscribe(to, secrets ?? [generateSecret()])
          return { ...sub, path: subscriptionPath(sub.id) }
        },

        async unsubscribe(id) {
          return store.unsubscribe(id)
        },

        async subscriptions() {
          return store.subscriptions()
        },

        _store:            store,
        _attemptAndRecord: async (reg, delivery) => { await retryDelivery(reg, delivery) },
      }

      // own() rather than a plain assignment: two plugins owning one
      // name used to be a silent last-write-wins, leaving the loser dead with
      // no error anywhere.
      app.own('webhooks', manager)

      // ── HTTP routes ─────────────────────────────────────────────
      // Powers REPL commands and any management UI the app builds.
      //
      // SECURITY: these routes manage HMAC signing credentials and delivery
      // payloads. They require an authenticated session. Fail-closed rule:
      // if the app has no auth configured, the routes respond 401 in
      // production (never open) and remain open only in development.

      // These sit alongside the service routes wherever the app put them:
      // app.get/post/delete apply apiPrefix themselves (core/app.ts). This
      // used to hand-resolve it here, one of four copies of the same read.
      type RouteCtx = Parameters<Parameters<typeof app.get>[1]>[0]
      // A registration is a standing grant to receive this app's events, and
      // creating one hands back the HMAC secret that signs them. *Signed in*
      // was the whole of the old bar, so any shopper with an account could
      // subscribe to `*` (`FJS-681`) — measured, 201 with the secret in the
      // body. The level is the app's own ladder, read with the same function
      // the Data boundary grades a caller by.
      const guard = (ctx: RouteCtx): void => {
        if (ctx.user) {
          // 403 rather than 404: the route exists and this caller may not use
          // it, which is a different thing from a route that is not there.
          if (sessionGateLevel(ctx.user) < manageLevel) throw new Forbidden()
          // A raw route asks no scope, so without this a key issued for one
          // thing by an administrator could subscribe to every event.
          const refused = scopeRefusal({ name: 'webhooks' }, 'manage', ctx.user)
          if (refused) throw new Forbidden(refused)
          return
        }
        if (!('auth' in app) && isDevelopmentEnv()) return                       // dev convenience only
        throw new Unauthorized()
      }

      // The HMAC secret is shown exactly once — in the POST /webhooks
      // response that created the registration. Every other read path and the
      // bus strip it so a leaked session or a logged response or event can't
      // be used to forge signed deliveries.
      const redact = ({ secret: _secret, ...rest }: WebhookRegistration) => rest

      // Another tenant's row and one that is not there are the same 404, or the
      // status would say which ids exist.
      const managed = async (ctx: RouteCtx, id: string): Promise<WebhookRegistration> => {
        guard(ctx)
        const tenant = await managedTenant()
        const hook   = await store.getRegistration(id)
        if (!hook || !manages(tenant, hook)) throw new NotFound()
        return hook
      }

      const managedDelivery = async (ctx: RouteCtx): Promise<WebhookDelivery> => {
        guard(ctx)
        const tenant   = await managedTenant()
        const delivery = await store.getDelivery(ctx.route.id)
        if (!delivery) throw new NotFound()
        if (tenant === null) return delivery
        const hook = await store.getRegistration(delivery.webhookId)
        if (!hook || !manages(tenant, hook)) throw new NotFound()
        return delivery
      }

      // Registration
      app.get(`/webhooks`, async (ctx) => {
        guard(ctx)
        const tenant = await managedTenant()
        const hooks  = await store.list()
        return ctx.json(hooks.filter(hook => manages(tenant, hook)).map(redact))
      })

      app.post(`/webhooks`, async (ctx) => {
        guard(ctx)
        const body = ctx.body as { url?: string; events?: string[]; secret?: string }
        if (!body?.url)           throw new BadRequest('url required')
        if (!body?.events?.length) throw new BadRequest('events required')
        // Through the manager, which owns the target check AND reads the
        // subscriber off the principal in scope. Registering through the store
        // here instead is how the route came to be the one registration path
        // with no subscriber on it.
        await managedTenant()
        const hook = await manager.register(body.url, body.events, body.secret)
        return ctx.json(hook, 201)   // includes secret — the one and only time
      })

      app.get(`/webhooks/{id}`, async (ctx) => {
        return ctx.json(redact(await managed(ctx, ctx.route.id)))
      })

      // `active` alone: a url or an event list sent here would be answered with a
      // 200 and not saved.
      app.patch(`/webhooks/{id}`, async (ctx) => {
        const hook = await managed(ctx, ctx.route.id)
        const body = (ctx.body ?? {}) as Record<string, unknown>
        const rest = Object.keys(body).filter(key => key !== 'active')
        if (rest.length) throw new BadRequest(`only 'active' can be changed, got ${rest.map(k => `'${k}'`).join(', ')}`)
        if (typeof body.active !== 'boolean') throw new BadRequest('active must be true or false')
        const changed = await manager.setActive(hook.id, body.active)
        if (!changed) throw new NotFound()
        return ctx.json(redact(changed))
      })

      app.delete(`/webhooks/{id}`, async (ctx) => {
        const hook = await managed(ctx, ctx.route.id)
        await store.unregister(hook.id)
        return ctx.empty()
      })

      // Test ping
      app.post(`/webhooks/{id}/test`, async (ctx) => {
        const hook     = await managed(ctx, ctx.route.id)
        const delivery = await store.createDelivery(hook.id, TEST_EVENT, { test: true, ts: Date.now() }, hook.tenant)
        const result   = await attemptDelivery(hook, delivery, targets)
        // A test ping is one-shot and never enters the retry pipeline, so a
        // failure is terminal ('dead'), not 'failed'. Marking it 'failed' with
        // a null next_retry_at left a row that pendingRetries could never
        // select and nothing would ever resolve — neither retried nor final.
        await store.updateDelivery(delivery.id, {
          status:      result.ok ? 'delivered' : 'dead',
          attempts:    1,
          deliveredAt: result.ok ? Date.now() : null,
          nextRetryAt: null,
          lastError:   result.error,
        })
        return ctx.json(result)
      })

      // Delivery history
      app.get(`/webhook-deliveries`, async (ctx) => {
        guard(ctx)
        // A raw route reads the parsed query (`FJS-D125`), so a numeric-looking
        // id arrives as a number and a limit arrives as one already. Both are
        // named rather than assumed: an id is text whatever it looks like.
        const raw        = ctx.query.webhookId
        const webhookId  = raw === undefined || raw === null ? undefined : String(raw)
        const limit      = Number(ctx.query.limit ?? 50) || 50
        const tenant     = await managedTenant() ?? undefined
        const deliveries = await store.getDeliveries({ webhookId, limit, tenant })
        return ctx.json(deliveries)
      })

      app.get(`/webhook-deliveries/{id}`, async (ctx) => {
        return ctx.json(await managedDelivery(ctx))
      })

      // Manual retry
      app.post(`/webhook-deliveries/{id}/retry`, async (ctx) => {
        const delivery = await managedDelivery(ctx)
        const result   = await manager.retry(delivery.id)
        if (!result) throw new NotFound()
        return ctx.json(result)
      })

      // ── Receiving route ─────────────────────────────────────────────
      // Mounted only with a `receive`, and outside `guard`: a delivery has no
      // session, and the signature is its admission. Every refusal is one
      // sentence — which check failed is the log's, since *your clock is out*
      // and *wrong secret* are one 401 to a forger.
      if (opts.receive) {
        const receive = opts.receive
        // Keyed per subscription, kept twice the window (`FJS-1833`), so one
        // sender's nonce cannot refuse another's.
        const seen = nonceMemory()
        // Events inside `receive` right now. The receipt says applied only once
        // it returns, and a sender that timed out sends again before that.
        const applying = new Set<string>()
        const refused = (ctx: RouteCtx, reason: string) => {
          app.logger.warn(`[webhooks] ${ctx.path} refused — ${reason}`)
          throw new Unauthorized('not verified')
        }

        app.post(SUBSCRIPTION_PATH, async (ctx) => {
          const now = Math.floor(Date.now() / 1000)
          const sub = await store.getSubscription(ctx.route.id)
          if (!sub || !sub.active) return refused(ctx, `no active subscription '${ctx.route.id}'`)

          const verdict = await verifyRequest({
            secrets:   sub.secrets,
            method:    ctx.method,
            // As the sender addressed it, prefix included, and the raw search:
            // a signature covers the bytes on the wire (`FJS-678`).
            path:      ctx.path,
            query:     new URL(ctx.$raw.url).search,
            body:      ctx.rawBody ?? '',
            headers:   ctx.headers,
            prefix:    'X-Webhook',
            toleranceSeconds: TOLERANCE_SECONDS,
            now,
            seenNonce: (nonce: string) => seen(`${sub.id}\n${nonce}`, now, 2 * TOLERANCE_SECONDS),
          })
          if (!verdict.ok) return refused(ctx, verdict.reason)

          // The envelope `attemptDelivery` sends. A signed body that is not one
          // is answered 200 and ignored, because a 4xx retries for a day.
          const b = ctx.body as Partial<{ id: string; event: string; timestamp: number; data: unknown }> | null
          if (!b || typeof b.id !== 'string' || !b.id || typeof b.event !== 'string') {
            app.logger.warn(`[webhooks] ${ctx.path} ignored — verified body is not a delivery envelope`)
            return ctx.json({ received: true, outcome: 'ignored' })
          }
          const ev: ReceivedWebhook = { id: b.id, event: b.event, timestamp: Number(b.timestamp) || now, payload: b.data }

          const claim = `${sub.id}\n${ev.id}`
          // Not a 2xx: the first copy may still fail, and the sender would have stopped.
          if (applying.has(claim)) return ctx.json({ received: true, outcome: 'applying' }, 503)
          applying.add(claim)
          try     { return await applyOnce(ctx, sub, ev) }
          finally { applying.delete(claim) }
        })

        async function applyOnce(ctx: RouteCtx, sub: WebhookSubscription, ev: ReceivedWebhook) {
          let receipt = await store.receipt(sub.id, ev.id)
          if (receipt?.appliedAt) return ctx.json({ received: true, outcome: 'duplicate' })
          if (!receipt) {
            receipt = { subscriptionId: sub.id, eventId: ev.id, event: ev.event, receivedAt: Date.now(), appliedAt: null }
            await store.recordReceipt(receipt)
          }

          let outcome: ReceiveOutcome
          try {
            outcome = await receive(ev, { subscription: sub, receipt })
            if (outcome !== 'applied' && outcome !== 'ignored' && outcome !== 'parked')
              throw new TypeError(`receive answered '${String(outcome)}', not applied, ignored or parked`)
          } catch (err) {
            // The receipt stays unapplied, so the sender's retry gets a clean run.
            app.logger.error(`[webhooks] ${ctx.path} ${ev.event} ${ev.id} failed to apply, the sender will retry — ${(err as Error)?.message ?? String(err)}`)
            throw new GeneralError('not applied')
          }
          if (outcome !== 'parked') await store.markApplied(sub.id, ev.id, Date.now())
          // A sender retries on the status and never reads the body, so a 2xx
          // here would lose the event. 503 because some senders give up on a 4xx.
          return ctx.json({ received: true, outcome }, outcome === 'parked' ? 503 : 200)
        }
      }
    },
  }
}

// ─── Note on typing app.webhooks ───────────────────────────────────────────
// Nothing to do: `App.webhooks?: WebhookManager` is already declared in
// core/app.ts, because this plugin ships inside Junction.
//
// This file used to advise users to write
//
//   declare module '@frontierjs/junction' { interface App { webhooks: WebhookManager } }
//
// which is the redeclaration anti-pattern. Declaration merging requires every
// declaration of a property to have an identical type, so redeclaring `webhooks`
// against the existing optional one is TS2717 and the augmentation loses
// silently — exactly what used to happen to `app.conduit`. Out-of-tree plugins
// should augment an empty interface Junction exports (AppConduit / AppJobs /
// AppNotify), never redeclare the property.

// The battery fills its own slot (`FJS-D640`); augment, never redeclare `App.webhooks`.
declare module '../../core/app.ts' {
  interface AppWebhooks extends WebhookManager {}
}
