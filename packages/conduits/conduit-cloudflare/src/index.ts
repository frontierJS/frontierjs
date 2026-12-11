// @frontierjs/conduit-cloudflare — Cloudflare DNS, a zone's Configuration
// Rules and the Workers an account runs, over conduit.
//
// Lifted from basecamp's `providers/edge/cloudflare.ts` and
// `platform/cloudflare.ts`, which are now adapters over this. What stays in an
// app is the MARK it writes in a record's `comment` and the refusal to touch a
// set it did not mark (FJS-D560), which `setRecords` and `deleteRecords` take as
// an `owns` predicate rather than knowing. Purge cache is not here — nothing
// calls it yet.
//
// A write is ONE batch (`/dns_records/batch`): deletes → patches → posts in a
// transaction that applies nothing if one fails. Cloudflare honors no
// idempotency key on it, so this connector never forwards one and a lost
// response is `indeterminate` — the caller re-reads the zone.

import type { ConduitError, ConduitRequest, ConduitResult, TargetDescriptor } from '@frontierjs/conduit'
import { envelope, translate, type CfFailure } from './errors.ts'
import type { CfEnvelope, CfZone, CfRecord, CfRecordInput, CfRecordRef, CfBatchOps, CfBatchResult, CfAccount, CfTokenStatus, CfTokenCheck, CfWorker, CfWorkerVersion, CfDeployment } from './types.ts'

export * from './types.ts'
export * from './errors.ts'

export const CLOUDFLARE_ADDRESS = 'https://api.cloudflare.com/client/v4'
export const ZONES_PER_PAGE   = 50
export const RECORDS_PER_PAGE = 5000
/** A walk that never ends is a vendor answering `total_pages` wrong, and it
 *  would spend the account's 1,200-per-5-minutes on one screen. */
export const MAX_PAGES = 100
/** Cloudflare pages a Worker's versions at 100 at most. */
export const VERSIONS_PER_PAGE = 100
/** The phase a zone's Configuration Rules live in (FJS-D1422). */
export const CONFIG_PHASE = 'http_config_settings'
/** The grant a Configuration Rule write needs; a token minted for DNS alone answers 403 without naming it. */
export const CONFIG_RULES_GRANT = 'Zone › Config Rules › Edit'

export type Send = <T>(req: Omit<ConduitRequest, 'target'>) => Promise<ConduitResult<T>>
export function bindSend(conduit: { send<T>(req: ConduitRequest): Promise<ConduitResult<T>> }, target: string): Send {
  return req => conduit.send({ target, ...req })
}

/** One target per ACCOUNT (`provider:cloudflare:<accountId>`): a token is a
 *  workspace's, and a target keyed on the vendor alone serves everybody the
 *  last registrant's zones (FJS-1020). An API token is a bearer; the legacy
 *  global key is not accepted. */
export function cloudflareTarget(opts: { accountId: string; ref: string; address?: string }): TargetDescriptor {
  return {
    id:            `provider:cloudflare:${opts.accountId}`,
    kind:          'provider',
    protocol:      'http',
    address:       (opts.address ?? CLOUDFLARE_ADDRESS).replace(/\/$/, ''),
    auth:          { type: 'bearer', ref: opts.ref },
    registered_at: Date.now(),
    last_seen_at:  null,
  }
}

export class CloudflareError extends Error { constructor(public failure: CfFailure) { super(`Cloudflare: ${failure.kind}${failure.code ? ` (${failure.code})` : ''} — ${failure.message}${failure.scope ? `; the token needs ${failure.scope}` : ''}`) } }

type Row = Record<string, unknown>
const str = (v: unknown) => typeof v === 'string' ? v : ''
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0
const opt = (v: unknown) => typeof v === 'string' && v ? v : null

/** The envelope, read whatever carried it. A send that did not run `validate`
 *  hands a 200 saying `success: false` over as data, and reading `result` off
 *  it anyway is an empty zone — plausible, and wrong. */
function answered<T>(r: ConduitResult<CfEnvelope<T>>, scope?: string): CfEnvelope<T> {
  if (r.error) throw new CloudflareError(translate(r.error, r.meta.status, scope))
  const checked = envelope.validate(r.data)
  if (!checked.ok) throw new CloudflareError(translate({ kind: 'invalid_response', message: checked.errors[0] ?? '', retryable: false, raw: r.data } as ConduitError, r.meta.status, scope))
  return r.data
}

async function call<T>(send: Send, req: Omit<ConduitRequest, 'target'>, scope?: string): Promise<{ result: T; totalPages: number }> {
  const data = answered(await send<CfEnvelope<T>>({ ...req, validate: envelope }), scope)
  return { result: data.result, totalPages: num(data.result_info?.total_pages) || 1 }
}

async function walk(send: Send, path: string): Promise<Row[]> {
  const out: Row[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { result, totalPages } = await call<Row[]>(send, { method: 'GET', path: `${path}&page=${page}` })
    if (Array.isArray(result)) out.push(...result)
    if (page >= totalPages) return out
  }
  throw new CloudflareError({ kind: 'refused', message: `${path} still had pages after ${MAX_PAGES}`, retryable: false })
}

const toZone = (z: Row): CfZone => ({ id: str(z.id), name: str(z.name), status: str(z.status), account: str((z.account as Row | undefined)?.id) || null })
const toRecord = (r: Row): CfRecord => ({ id: str(r.id), type: str(r.type), name: str(r.name), content: str(r.content), proxied: r.proxied === true, ttl: num(r.ttl), comment: str(r.comment) || null })

/** Cloudflare answers a name lower-case, no trailing dot, and compares a CNAME target the same way. */
export const host = (name: string) => name.trim().toLowerCase().replace(/\.$/, '')
export const setKey = (type: string, name: string) => `${type.toUpperCase()} ${host(name)}`
const sameContent = (type: string, a: string, b: string) => type.toUpperCase() === 'CNAME' ? host(a) === host(b) : a === b
const PROXIABLE = new Set(['A', 'AAAA', 'CNAME'])

export function toBody(r: CfRecordInput): Row {
  const type = r.type.toUpperCase()
  return { type, name: host(r.name), content: r.content, ttl: r.ttl ?? 1, comment: r.comment ?? null, ...(PROXIABLE.has(type) ? { proxied: r.proxied === true } : {}) }
}

/** Does this token open anything? A 4xx is Cloudflare saying no to THIS token;
 *  anything else is not knowing, and must not mark a working credential broken. */
export async function verify(send: Send): Promise<boolean> {
  const r = await send<CfEnvelope<Row[]>>({ method: 'GET', path: '/zones?per_page=5', validate: envelope })
  if (r.error && r.meta.status && r.meta.status < 500) return false
  const { result } = answered(r)
  return Array.isArray(result) && result.length > 0
}

/** Cloudflare saying no to THIS token. A 408 or 429 is not a no — it is not
 *  knowing, and a throttled check must not read as a bad credential. */
const isNo = (status?: number) => status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429

/** One GET: `null` when Cloudflare says no to this token, a throw for anything else. */
async function ask<T>(send: Send, path: string): Promise<{ result: T } | null> {
  const r = await send<CfEnvelope<T>>({ method: 'GET', path, validate: envelope })
  if (r.error && isNo(r.meta.status)) return null
  return { result: answered(r).result }
}

/** The account's id and name; needs Account Settings Read (or any other account read). Throws on any failure. */
export async function account(send: Send, accountId: string): Promise<CfAccount> {
  const { result } = await call<Row>(send, { method: 'GET', path: `/accounts/${encodeURIComponent(accountId)}` })
  return { id: str(result?.id), name: str(result?.name) }
}

/**
 * Is this token live? An account-owned token is read at
 * `/accounts/{accountId}/tokens/verify`, a user-owned one at
 * `/user/tokens/verify`, which Cloudflare documents as user tokens only: pass
 * `accountId` for the first, none for the second. `null` is the endpoint
 * refusing the token — the wrong kind for it is a refusal too — and anything
 * but a 4xx throws.
 */
export async function tokenStatus(send: Send, accountId?: string): Promise<CfTokenStatus | null> {
  const owner = accountId === undefined ? 'user' : 'account'
  const got = await ask<Row>(send, owner === 'user' ? '/user/tokens/verify' : `/accounts/${encodeURIComponent(accountId!)}/tokens/verify`)
  if (!got) return null
  return { id: str(got.result?.id), status: str(got.result?.status), expiresOn: str(got.result?.expires_on) || null, owner }
}

/**
 * Check a pasted token against ONE account: its name, or why not. The token
 * may be either kind and the caller does not know which, so the account's
 * verify endpoint is tried first and the user's after it. Only a 4xx marks a
 * token bad; a 5xx, a 429 or a dropped connection throws, so a working token
 * is never reported broken because Cloudflare was down.
 *
 * Limit: an account-owned token for a DIFFERENT account is refused by both
 * verify endpoints, so it reads `refused`, not `noAccess`. The message says so.
 */
export async function checkToken(send: Send, accountId: string): Promise<CfTokenCheck> {
  const status = await tokenStatus(send, accountId) ?? await tokenStatus(send)
  if (!status) return { ok: false, reason: 'refused', message: 'Cloudflare does not accept this token for this account. Check that the token is right and the account id is the one it was made in.' }
  if (status.status !== 'active') return { ok: false, reason: 'inactive', message: `This token is ${status.status || 'not active'}. Make a new one in Cloudflare.` }
  const got = await ask<Row>(send, `/accounts/${encodeURIComponent(accountId)}`)
  if (!got) return { ok: false, reason: 'noAccess', message: 'This token works but cannot read this account. Check the account id, and that the token has Account Settings Read.' }
  const name = str(got.result?.name)
  if (!name) throw new CloudflareError({ kind: 'refused', message: `/accounts/${accountId} answered without a name`, retryable: false })
  return { ok: true, accountName: name, owner: status.owner }
}

export const zones   = async (send: Send): Promise<CfZone[]> => (await walk(send, `/zones?per_page=${ZONES_PER_PAGE}`)).map(toZone).filter(z => z.id)
export const zone    = async (send: Send, zoneId: string): Promise<CfZone> => toZone((await call<Row>(send, { method: 'GET', path: `/zones/${encodeURIComponent(zoneId)}` })).result ?? {})
export const records = async (send: Send, zoneId: string): Promise<CfRecord[]> =>
  (await walk(send, `/zones/${encodeURIComponent(zoneId)}/dns_records?per_page=${RECORDS_PER_PAGE}`)).map(toRecord).filter(r => r.id)

/** One batch, or nothing when there is nothing to change. Never keyed. */
export async function batch(send: Send, zoneId: string, ops: CfBatchOps): Promise<CfBatchResult> {
  const empty = { deletes: [], patches: [], posts: [] }
  if (!ops.deletes?.length && !ops.patches?.length && !ops.posts?.length) return empty
  const { result } = await call<Row>(send, { method: 'POST', path: `/zones/${encodeURIComponent(zoneId)}/dns_records/batch`,
    body: { deletes: ops.deletes ?? [], patches: ops.patches ?? [], posts: (ops.posts ?? []).map(toBody) } })
  const list = (k: string) => (Array.isArray(result?.[k]) ? result[k] as Row[] : []).map(toRecord)
  return { deletes: list('deletes'), patches: list('patches'), posts: list('posts') }
}

/**
 * The records of the sets named, refused if one holds a record `owns` does not
 * claim — checked for EVERY set before anything is sent, since a refusal on the
 * second set after the first was written is the half-write the batch exists to
 * prevent. `unguarded` names sets that can match only owned records, so a
 * foreign record beside them is left alone rather than a reason to refuse.
 */
async function ownedSets(send: Send, zoneId: string, keys: Set<string>, owns: (r: CfRecord) => boolean, unguarded = new Set<string>()): Promise<Map<string, CfRecord[]>> {
  const sets = new Map<string, CfRecord[]>([...keys].map(k => [k, []]))
  for (const r of await records(send, zoneId)) sets.get(setKey(r.type, r.name))?.push(r)
  for (const [key, recs] of sets) {
    if (unguarded.has(key)) continue
    const foreign = recs.find(r => !owns(r))
    if (foreign) throw new CloudflareError({ kind: 'refused', message: `${key} holds a record this app did not write (${foreign.id}, ${foreign.comment ? `comment "${foreign.comment}"` : 'no comment'}) — refusing to change it`, retryable: false })
  }
  return sets
}

/**
 * Make the named (type, name) sets hold exactly `wanted`, refusing BEFORE
 * anything is sent if any set holds a record `owns` does not claim — the
 * app's mark is what `owns` reads. A record already holding a wanted value
 * is kept and patched only where ttl, proxied or comment differ.
 */
export async function setRecords(send: Send, zoneId: string, wanted: CfRecordInput[], owns: (r: CfRecord) => boolean): Promise<CfRecord[]> {
  const byKey = new Map<string, CfRecordInput[]>()
  for (const r of wanted) { const k = setKey(r.type, r.name); byKey.set(k, [...(byKey.get(k) ?? []), r]) }
  const sets = await ownedSets(send, zoneId, new Set(byKey.keys()), owns)
  const ops: Required<CfBatchOps> = { deletes: [], patches: [], posts: [] }
  const kept: CfRecord[] = []
  for (const [key, want] of byKey) {
    const have = [...sets.get(key)!]
    for (const w of want) {
      const body = toBody(w)
      const i = have.findIndex(h => sameContent(h.type, h.content, w.content))
      if (i < 0) { ops.posts.push(w); continue }
      const [h] = have.splice(i, 1)
      const stale = h.ttl !== body.ttl || h.comment !== body.comment || ('proxied' in body && h.proxied !== body.proxied)
      if (!stale) { kept.push(h); continue }
      const { type: _t, name: _n, content: _c, ...changed } = body
      ops.patches.push({ id: h.id, ...(changed as Partial<CfRecordInput>) })
    }
    for (const h of have) ops.deletes.push({ id: h.id })
  }
  const done = await batch(send, zoneId, ops)
  return [...kept, ...done.patches, ...done.posts]
}

/**
 * Delete what `refs` names, refusing as `setRecords` does. A ref with a
 * `comment` matches only an owned record carrying exactly it, so a set whose
 * every ref has one is not refused for a foreign record beside it.
 */
export async function deleteRecords(send: Send, zoneId: string, refs: CfRecordRef[], owns: (r: CfRecord) => boolean): Promise<CfRecord[]> {
  const keys = new Set(refs.map(r => setKey(r.type, r.name)))
  const bare = new Set(refs.filter(r => r.comment === undefined).map(r => setKey(r.type, r.name)))
  const sets = await ownedSets(send, zoneId, keys, owns, new Set([...keys].filter(k => !bare.has(k))))
  const gone = new Map<string, CfRecord>()
  for (const ref of refs)
    for (const r of sets.get(setKey(ref.type, ref.name))!)
      if ((ref.content === undefined || sameContent(r.type, r.content, ref.content))
        && (ref.comment === undefined || (owns(r) && r.comment === ref.comment))) gone.set(r.id, r)
  await batch(send, zoneId, { deletes: [...gone.keys()].map(id => ({ id })) })
  return [...gone.values()]
}

/**
 * Origin SSL strict for one host, as a Configuration Rule in the zone's
 * `http_config_settings` entrypoint (FJS-D1422) whose description is the
 * caller's mark. The zone's SSL setting is never written: it covers every host
 * in the zone, and one whose origin has no valid certificate answers 526 the
 * moment it turns strict. A later rule overrides an earlier one for the same
 * setting, so the rule is kept last.
 */
export async function strictOrigin(send: Send, zoneId: string, name: string, description: string): Promise<{ rule: string; changed: boolean }> {
  const zone  = `/zones/${encodeURIComponent(zoneId)}`
  const entry = `${zone}/rulesets/phases/${CONFIG_PHASE}/entrypoint`
  const want  = { expression: `http.host eq "${host(name)}"`, description, action: 'set_config', action_parameters: { ssl: 'strict' }, enabled: true }
  const rulesOf = (r: unknown) => Array.isArray((r as Row)?.rules) ? (r as Row).rules as Row[] : []
  const ours    = (rules: Row[]) => rules.filter(r => r.expression === want.expression && r.description === want.description).pop()
  const write   = async (req: Omit<ConduitRequest, 'target'>) => ({ rule: str(ours(rulesOf((await call<Row>(send, req, CONFIG_RULES_GRANT)).result))?.id), changed: true })

  const got = await send<CfEnvelope<Row>>({ method: 'GET', path: entry, validate: envelope })
  // No entrypoint until something is written to the phase.
  if (got.meta.status === 404) return write({ method: 'PUT', path: entry, body: { rules: [want] } })
  const set   = answered(got, CONFIG_RULES_GRANT).result
  const rules = rulesOf(set)
  const have  = ours(rules)
  const last  = rules[rules.length - 1]
  const right = have && have.enabled !== false && (have.action_parameters as Row | undefined)?.ssl === 'strict'
  if (right && have === last) return { rule: str(have.id), changed: false }

  const rulesPath = `${zone}/rulesets/${encodeURIComponent(str((set as Row).id))}/rules`
  return have
    ? write({ method: 'PATCH', path: `${rulesPath}/${encodeURIComponent(str(have.id))}`, body: { ...want, ...(have === last ? {} : { position: { after: str(last.id) } }) } })
    : write({ method: 'POST', path: rulesPath, body: want })
}

// ─── Workers ────────────────────────────────────────────────────────────
//
// Read with the account-owned token (FJS-D558); `/builds/` answers only a user
// token and is not called (FJS-D1638). A build's deployment reads like a
// laptop's (`source: wrangler`, no message), so nothing here tells them apart.

const scriptsOf = (account: string) => `/accounts/${encodeURIComponent(account)}/workers/scripts`
const scriptOf  = (account: string, name: string) => `${scriptsOf(account)}/${encodeURIComponent(name)}`

function toWorker(s: Row): CfWorker {
  const handlers = Array.isArray(s.handlers) ? s.handlers as unknown[] : []
  return { name: str(s.id), id: str(s.tag) || str(s.id), kind: s.has_assets === true && !handlers.includes('fetch') ? 'site' : 'worker',
    createdAt: str(s.created_on), modifiedAt: str(s.modified_on), lastDeployedFrom: opt(s.last_deployed_from) }
}
function toVersion(v: Row): CfWorkerVersion {
  const meta = (v.metadata ?? {}) as Row, ann = (v.annotations ?? {}) as Row
  return { id: str(v.id), number: num(v.number), createdAt: str(meta.created_on), source: opt(meta.source), author: opt(meta.author_email),
    message: opt(ann['workers/message']), triggeredBy: opt(ann['workers/triggered_by']) }
}
function toDeployment(d: Row): CfDeployment {
  const ann = (d.annotations ?? {}) as Row
  return { id: str(d.id), createdAt: str(d.created_on), source: opt(d.source), author: opt(d.author_email), message: opt(ann['workers/message']),
    versions: (Array.isArray(d.versions) ? d.versions as Row[] : []).map(v => ({ id: str(v.version_id), percent: num(v.percentage) })) }
}

/** Does this token open an account? `/accounts` rather than a token-verify
 *  path: an account-owned token is verified under `/accounts/<id>/`, and the id
 *  is what this finds out. A 4xx is no; anything else is not knowing. */
export async function verifyWorkers(send: Send): Promise<boolean> {
  const r = await send<CfEnvelope<Row[]>>({ method: 'GET', path: '/accounts?per_page=5', validate: envelope })
  if (r.error && r.meta.status && r.meta.status < 500) return false
  const { result } = answered(r)
  return Array.isArray(result) && result.length > 0
}

export const accounts = async (send: Send): Promise<CfAccount[]> =>
  (await walk(send, '/accounts?per_page=50')).map(a => ({ id: str(a.id), name: str(a.name) }))

/** Every Worker on the account. Cloudflare answers the list whole, unpaged;
 *  `GET …/scripts/<name>` answers a script's CODE as multipart, not its settings. */
export async function workers(send: Send, account: string): Promise<CfWorker[]> {
  const { result } = await call<Row[]>(send, { method: 'GET', path: scriptsOf(account) })
  return (Array.isArray(result) ? result : []).map(toWorker)
}

export async function workerVersions(send: Send, account: string, name: string, limit = 20): Promise<CfWorkerVersion[]> {
  const per = Math.min(Math.max(limit, 1), VERSIONS_PER_PAGE)
  const { result } = await call<Row>(send, { method: 'GET', path: `${scriptOf(account, name)}/versions?per_page=${per}` })
  return (Array.isArray(result?.items) ? result.items as Row[] : []).map(toVersion)
}

/** Newest first, as Cloudflare lists them; each names the versions serving traffic and their share. */
export async function workerDeployments(send: Send, account: string, name: string): Promise<CfDeployment[]> {
  const { result } = await call<Row>(send, { method: 'GET', path: `${scriptOf(account, name)}/deployments` })
  return (Array.isArray(result?.deployments) ? result.deployments as Row[] : []).map(toDeployment)
}
