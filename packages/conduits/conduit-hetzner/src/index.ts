// @frontierjs/conduit-hetzner — Hetzner Cloud's dialect over conduit.
//
// Extracted from basecamp's compute provider, which is now an adapter over
// this. The second compute dialect, and what it disagreed with DigitalOcean on
// reached the shared shape: a price is per LOCATION, so `prices` is a map; a
// machine is marked with LABELS, a map whose keys are DNS labels (no colon);
// memory is gigabytes as a float; nine state words. A create takes `labels`
// and a list takes `{ labelSelector }`, which is Hetzner's own grammar.
//
// ─── Money ───────────────────────────────────────────────────────────────
// A price is a decimal STRING, twice — `net` and `gross`. `gross` is what the
// account is billed, computed with ITS VAT rate, so it is the number on the
// invoice. EUR, the first currency here that is not USD.

import type { ConduitError, ConduitRequest, ConduitResult, TargetDescriptor } from '@frontierjs/conduit'
import { toMinor as minorOf } from '@frontierjs/toolbelt/units'

export const HETZNER_ADDRESS = 'https://api.hetzner.cloud'
/** Hetzner's maximum, a quarter of DO's. A larger value is accepted and clamped in silence. */
export const PER_PAGE = 50
export const CURRENCY = 'EUR'
/** Hetzner keeps seven backups and rotates the oldest out; it is not a setting and its API states it nowhere. */
export const BACKUPS_KEPT = 7

export type Send = <T>(req: Omit<ConduitRequest, 'target'>) => Promise<ConduitResult<T>>
export function bindSend(conduit: { send<T>(req: ConduitRequest): Promise<ConduitResult<T>> }, target: string): Send {
  return req => conduit.send({ target, ...req })
}

export function hetznerTarget(opts: { accountId: string; ref: string; address?: string }): TargetDescriptor {
  return {
    id: `provider:hetzner:${opts.accountId}`, kind: 'provider', protocol: 'http',
    address: (opts.address ?? HETZNER_ADDRESS).replace(/\/$/, ''),
    auth: { type: 'bearer', ref: opts.ref }, registered_at: Date.now(), last_seen_at: null,
  }
}

export interface Region { slug: string; label: string; available: boolean }
/** `arch` is stated, never defaulted: an amd64 image on an Arm box does not run. */
export type Arch = 'x86' | 'arm'
export interface Size   { slug: string; label: string; vcpu: number; memoryMb: number; diskGb: number; currency: string; arch: Arch; /** location → monthly gross, minor units */ prices: Record<string, number> }
export interface Image  { slug: string; label: string }
export interface Catalog { regions: Region[]; sizes: Size[]; images: Image[] }
export type MachineState = 'running' | 'starting' | 'stopping' | 'off' | 'rebuilding' | 'deleting' | 'unknown'
export interface Machine { providerServerId: string; name: string | null; size: string | null; status: MachineState; ipAddress: string | null; region: string | null; labels: Record<string, string>; createdAt: string | null }
export interface MachineSpec { name: string; region: string; size: string; image: string; userData?: string; labels: Record<string, string>
  /** key NAMES, as `sshKey` answers them */ sshKeys?: string[]
  /** a Primary IP's id: Hetzner assigns one only to a server that is off, so the create is the one way onto a new box */ primaryIp?: string }
/** One plan, daily, at a window Hetzner picks; `hour` and `weekday` are here to be refused. */
export interface BackupPolicy { plan: string; hour?: number | null; weekday?: string | null }

/** `indeterminate` is a create Hetzner accepted without naming the server: it may exist, and only the label finds it. */
export type HzFailureKind = 'gone' | 'refused' | 'capacity' | 'indeterminate' | ConduitError['kind']
export interface HzFailure { kind: HzFailureKind; code?: string; message: string; retryable: boolean; retryAfterMs?: number; rateLimitReset?: number
  /** The request left and its outcome is unknown — a lost create reads `timeout` and this is what says the server may exist. */
  indeterminate?: boolean
  /** A 403 on a write: Hetzner's tokens are Read or Read & Write and nothing finer, so this is what the token lacks. */
  scope?: string }
export class HetznerError extends Error { constructor(public failure: HzFailure) { super(`Hetzner: ${failure.kind}${failure.code ? ` (${failure.code})` : ''} — ${failure.message}${failure.scope ? `; the token needs ${failure.scope}` : ''}`) } }

/** The only scope a Hetzner token has beyond reading. */
export const READ_WRITE = 'Read & Write'

type Row = Record<string, unknown>
const rows = (body: unknown, key: string): Row[] => { const l = (body as Row | null)?.[key]; return Array.isArray(l) ? l as Row[] : [] }
const str = (v: unknown) => typeof v === 'string' ? v : ''
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0

/** Hetzner's `{ error: { code, message } }`, which is not DO's `{ id, message }`. */
export function translate(error: ConduitError, status?: number, headers?: Record<string, string>, scope?: string): HzFailure {
  let body: { error?: { code?: string; message?: string } } | null = null
  try { body = typeof error.raw === 'string' ? JSON.parse(error.raw) : (error.raw as typeof body) } catch { /* not JSON */ }
  const e = body?.error
  const base: HzFailure = { kind: error.kind, message: e?.message ?? error.message, retryable: error.retryable,
    ...(error.indeterminate ? { indeterminate: true } : {}), ...(e?.code ? { code: e.code } : {}), ...(error.retry_after_ms !== undefined ? { retryAfterMs: error.retry_after_ms } : {}),
    ...(headers?.['ratelimit-reset'] ? { rateLimitReset: Number(headers['ratelimit-reset']) } : {}), ...(status === 403 && scope ? { scope } : {}) }
  if (status === 404 || e?.code === 'not_found') return { ...base, kind: 'gone', retryable: false }
  // Also a 423, and it is another action running on the server, not stock: read as capacity it would send a caller shopping elsewhere.
  if (e?.code === 'locked') return { ...base, kind: 'refused', retryable: false }
  // 423: the account's limit or the location's stock. Not now, but not never.
  if (e?.code === 'resource_limit_exceeded' || e?.code === 'resource_unavailable' || status === 423) return { ...base, kind: 'capacity', retryable: false }
  if (error.kind === 'client_error') return { ...base, kind: 'refused', retryable: false }
  return base
}
type Failed = { error: ConduitError; meta: { status?: number; headers?: Record<string, string> } }
const fail = (r: Failed, scope?: string): never => { throw new HetznerError(translate(r.error, r.meta.status, r.meta.headers, scope)) }
const failWrite = (r: Failed): never => fail(r, READ_WRITE)
const noAnswer = (message: string): never => { throw new HetznerError({ kind: 'indeterminate', indeterminate: true, message, retryable: false }) }

export const STATES: Record<string, MachineState> = { initializing: 'starting', starting: 'starting', running: 'running', stopping: 'stopping', off: 'off', deleting: 'deleting', rebuilding: 'rebuilding', migrating: 'rebuilding', unknown: 'unknown' }
/** Hetzner's `architecture` words. One missing here is a size not offered: defaulted to x86 it is a box that cannot run the image. */
export const ARCHES: Record<string, Arch> = { x86: 'x86', arm: 'arm' }

/** `Number('')` is 0 and a size costing nothing would be offered as free, so an
 *  unparseable price is null and the size loses that location. */
export function toMinor(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  try { return minorOf(value, CURRENCY) } catch { return null }
}
/** Null where the architecture is one this file does not know. */
export function toSize(t: Row): Size | null {
  const arch = ARCHES[str(t.architecture)]
  if (!arch) return null
  const prices: Record<string, number> = {}
  for (const p of Array.isArray(t.prices) ? t.prices as Row[] : []) { const loc = str(p.location), m = toMinor((p.price_monthly as Row | undefined)?.gross); if (loc && m !== null) prices[loc] = m }
  return { slug: str(t.name), label: str(t.description) || str(t.name), vcpu: num(t.cores), memoryMb: Math.round(num(t.memory) * 1024), diskGb: num(t.disk), currency: CURRENCY, arch, prices }
}
/** `available` is always true: Hetzner has no per-location flag; what is sold where is `Size.prices`'s keys. */
const toRegion = (l: Row): Region => ({ slug: str(l.name), label: str(l.description) || str(l.name), available: true })
const toImage  = (i: Row): Image  => ({ slug: str(i.name), label: str(i.description) || str(i.name) })
const toMachine = (s: Row, fallback = ''): Machine => ({
  providerServerId: String(s.id ?? fallback), name: str(s.name) || null,
  size: str((s.server_type as Row | undefined)?.name) || null, status: STATES[str(s.status)] ?? 'unknown',
  ipAddress: str(((s.public_net as Row | undefined)?.ipv4 as Row | undefined)?.ip) || null,
  region: str(((s.datacenter as Row | undefined)?.location as Row | undefined)?.name) || null,
  labels: (s.labels ?? {}) as Record<string, string>, createdAt: str(s.created) || null,
})

const LABEL_KEY = /^[a-zA-Z0-9]([-_.a-zA-Z0-9]{0,61}[a-zA-Z0-9])?$/
/** Refused before sending: a key the vendor rejects is a machine never made, and one it accepts but a selector cannot name is an orphan. */
function checkLabels(labels: Record<string, string>): void {
  for (const key of Object.keys(labels)) if (!LABEL_KEY.test(key))
    throw new HetznerError({ kind: 'refused', message: `label key ${JSON.stringify(key)} is not a DNS label; Hetzner refuses it`, retryable: false })
}

export async function catalog(send: Send): Promise<Catalog> {
  const [locations, types, images] = await Promise.all([
    send<Row>({ method: 'GET', path: `/v1/locations?per_page=${PER_PAGE}` }),
    send<Row>({ method: 'GET', path: `/v1/server_types?per_page=${PER_PAGE}` }),
    // `status=available` keeps a deprecated image out of a picker; a create naming one is refused by the vendor.
    send<Row>({ method: 'GET', path: `/v1/images?type=system&status=available&per_page=${PER_PAGE}` }),
  ])
  for (const r of [locations, types, images]) if (r.error) fail(r as never)
  return { regions: rows(locations.data, 'locations').map(toRegion).filter(r => r.slug),
    // A type with no price anywhere is sold nowhere, and one nothing can be quoted for.
    sizes: rows(types.data, 'server_types').map(toSize).filter((s): s is Size => !!s && !!s.slug && Object.keys(s.prices).length > 0),
    images: rows(images.data, 'images').map(toImage).filter(i => i.slug) }
}
/** One machine, or null where the vendor says it is GONE. Any other failure
 *  throws: not knowing must never read as *it is gone*. */
export async function machine(send: Send, providerServerId: string): Promise<Machine | null> {
  const r = await send<Row>({ method: 'GET', path: `/v1/servers/${encodeURIComponent(providerServerId)}` })
  if (r.error) { if (r.meta.status === 404) return null; fail(r as never) }
  const s = (r.data as Row | null)?.server as Row | undefined
  return s ? toMachine(s, providerServerId) : null
}
/** Never keyed: Hetzner has no idempotency key, so a lost answer is `indeterminate` and the label is the way back. */
export async function create(send: Send, spec: MachineSpec): Promise<{ providerServerId: string }> {
  checkLabels(spec.labels)
  const r = await send<Row>({ method: 'POST', path: '/v1/servers', body: { name: spec.name, server_type: spec.size, image: spec.image, location: spec.region, user_data: spec.userData, labels: spec.labels,
    ...(spec.sshKeys?.length ? { ssh_keys: spec.sshKeys } : {}), ...(spec.primaryIp ? { public_net: { ipv4: Number(spec.primaryIp) } } : {}),
    // Without a key and without this, Hetzner answers a root password; nothing here receives one.
    start_after_create: true } })
  if (r.error) failWrite(r as never)
  const s = (r.data as Row | null)?.server as Row | undefined
  if (!s?.id) noAnswer('accepted the create and answered no server id — the machine may exist; reconcile by label')
  return { providerServerId: String(s!.id) }
}
/** True when the vendor accepted the instruction OR has never heard of the id. */
export async function destroy(send: Send, providerServerId: string): Promise<boolean> {
  const r = await send<Row>({ method: 'DELETE', path: `/v1/servers/${encodeURIComponent(providerServerId)}` })
  if (r.meta.status === 404) return true
  if (r.error) failWrite(r as never)
  return true
}
/** Ask for the power off; false where the server is gone. */
export async function powerOff(send: Send, providerServerId: string): Promise<boolean> {
  const r = await send<Row>({ method: 'POST', path: `/v1/servers/${encodeURIComponent(providerServerId)}/actions/poweroff` })
  if (r.meta.status === 404) return false
  if (r.error) failWrite(r as never)
  return true
}
export async function list(send: Send, opts: { labelSelector?: string } = {}): Promise<Machine[]> {
  const r = await send<Row>({ method: 'GET', path: `/v1/servers?per_page=${PER_PAGE}${opts.labelSelector ? `&label_selector=${encodeURIComponent(opts.labelSelector)}` : ''}` })
  if (r.error) fail(r as never)
  return rows(r.data, 'servers').map(s => toMachine(s)).filter(m => m.providerServerId)
}
/** Add labels to a server. An update's `labels` REPLACES the set, so the ones it has are read first. */
export async function addLabels(send: Send, providerServerId: string, labels: Record<string, string>): Promise<void> {
  checkLabels(labels)
  const path = `/v1/servers/${encodeURIComponent(providerServerId)}`
  const got = await send<Row>({ method: 'GET', path })
  if (got.error) fail(got as never)
  const had = (((got.data as Row | null)?.server as Row | undefined)?.labels ?? {}) as Record<string, string>
  const r = await send<Row>({ method: 'PUT', path, body: { labels: { ...had, ...labels } } })
  if (r.error) failWrite(r as never)
}
/** No account endpoint: a one-row list is the cheapest authenticated read, and an empty account still proves the token. */
export async function verify(send: Send): Promise<boolean> {
  const r = await send<Row>({ method: 'GET', path: '/v1/servers?per_page=1' })
  return !r.error && Array.isArray((r.data as Row | null)?.servers)
}

// ─── SSH keys ────────────────────────────────────────────────────────────
// The NAME is the handle: a create's `ssh_keys` takes an id or a name, and a
// name is unique per project where a numeric string would read as an id.

/** `type base64`, without the comment: one key under two comments is one key. */
const keyBody = (publicKey: string) => publicKey.trim().split(/\s+/).slice(0, 2).join(' ')

/** The name of the project key with this body, adding it where none has it. A
 *  DSA key is refused before the project is read: the box's sshd skips it, so
 *  its owner could not open the box. */
export async function sshKey(send: Send, key: { name: string; publicKey: string }): Promise<string> {
  const want = keyBody(key.publicKey)
  if (want.startsWith('ssh-dss ')) throw new HetznerError({ kind: 'refused', message: 'an ssh-dss (DSA) key opens no current machine: OpenSSH has it off since 7.0 and gone in 10.0. Make one with ssh-keygen -t ed25519', retryable: false })
  const listed = await send<Row>({ method: 'GET', path: `/v1/ssh_keys?per_page=${PER_PAGE}` })
  if (listed.error) fail(listed as never)
  const have = rows(listed.data, 'ssh_keys').find(k => keyBody(str(k.public_key)) === want)
  if (have) return str(have.name)
  const made = await send<Row>({ method: 'POST', path: '/v1/ssh_keys', body: { name: key.name, public_key: key.publicKey.trim() } })
  if (made.error) failWrite(made as never)
  const name = str(((made.data as Row | null)?.ssh_key as Row | undefined)?.name)
  if (!name) noAnswer('accepted the SSH key and answered no name')
  return name
}

// ─── Backups ─────────────────────────────────────────────────────────────
// No policy endpoint and one plan: the server's `backup_window` — `"22-02"`,
// UTC, null when off — is the whole policy, and Hetzner picks it.

export interface Backup  { id: string; at: string; sizeGb: number | null }
export interface Backups { enabled: boolean; plan: string | null; hour: number | null; weekday: string | null; windowHours: number | null; retentionDays: number | null
  /** newest first */ taken: Backup[]
  /** an enable or disable Hetzner accepted and has not applied — the server still answers the old window */ pending: boolean }

/** Why Hetzner cannot hold this policy, or null. An hour asked for would be one it never keeps. */
export function unheldBackups(policy: BackupPolicy): string | null {
  if (policy.plan !== 'daily') return `Hetzner backs up daily only, not ${policy.plan}`
  if (policy.hour != null)     return 'Hetzner picks its own backup window; leave the hour empty'
  if (policy.weekday)          return 'a daily Hetzner backup names no day'
  return null
}

/** The policy a server keeps and the backups taken of it; null where the server is gone. */
export async function backups(send: Send, providerServerId: string): Promise<Backups | null> {
  const id = encodeURIComponent(providerServerId)
  const [got, listed, running] = await Promise.all([
    send<Row>({ method: 'GET', path: `/v1/servers/${id}` }),
    send<Row>({ method: 'GET', path: `/v1/images?type=backup&bound_to=${id}&per_page=${PER_PAGE}` }),
    send<Row>({ method: 'GET', path: `/v1/servers/${id}/actions?status=running&per_page=${PER_PAGE}` }),
  ])
  if (got.meta.status === 404 || running.meta.status === 404) return null
  for (const r of [got, listed, running]) if (r.error) fail(r as never)
  const server = (got.data as Row | null)?.server as Row | undefined
  if (!server) return null
  const window = str(server.backup_window).match(/^(\d{1,2})-(\d{1,2})$/)
  const enabled = server.backup_window != null
  return {
    enabled, plan: enabled ? 'daily' : null, hour: window ? Number(window[1]) : null, weekday: null,
    // `"22-02"` is four hours, not minus twenty.
    windowHours: window ? ((Number(window[2]) - Number(window[1]) + 24) % 24) || 24 : null,
    retentionDays: enabled ? BACKUPS_KEPT : null,
    // A backup still `creating` has not been taken yet.
    taken: rows(listed.data, 'images').filter(i => str(i.status) === 'available')
      .map(i => ({ id: String(i.id ?? ''), at: str(i.created), sizeGb: typeof i.image_size === 'number' && Number.isFinite(i.image_size) ? i.image_size : null }))
      .filter(b => b.id && b.at).sort((a, b) => b.at.localeCompare(a.at)),
    pending: rows(running.data, 'actions').some(a => ['enable_backup', 'disable_backup'].includes(str(a.command))),
  }
}

/** Keep this policy, or none. A server backing up already keeps the only
 *  policy there is, so nothing is sent. False where the server is gone. */
export async function setBackups(send: Send, providerServerId: string, policy: BackupPolicy | null): Promise<boolean> {
  const why = policy && unheldBackups(policy)
  if (why) throw new HetznerError({ kind: 'refused', message: why, retryable: false })
  const at = `/v1/servers/${encodeURIComponent(providerServerId)}`
  const now = await send<Row>({ method: 'GET', path: at })
  if (now.meta.status === 404) return false
  if (now.error) fail(now as never)
  const on = ((now.data as Row | null)?.server as Row | undefined)?.backup_window != null
  if (Boolean(policy) === on) return true
  const r = await send<Row>({ method: 'POST', path: `${at}/actions/${policy ? 'enable_backup' : 'disable_backup'}` })
  if (r.meta.status === 404) return false
  if (r.error) failWrite(r as never)
  return true
}

// ─── Primary IPs ─────────────────────────────────────────────────────────
// Bound to a LOCATION and billed whether or not a server holds it.
// `auto_delete: false` is what makes it outlive the server; the address a
// server is given when it names none is deleted with it.

export interface PrimaryIp { id: string; ip: string; region: string; machineId: string | null }
const toPrimary = (p: Row): PrimaryIp => ({ id: String(p.id ?? ''), ip: str(p.ip), region: str((p.location as Row | undefined)?.name), machineId: p.assignee_id == null ? null : String(p.assignee_id) })
const v4 = (list: Row[]) => list.filter(p => str(p.type) === 'ipv4').map(toPrimary).filter(r => r.id && r.ip)

export async function primaryIps(send: Send): Promise<PrimaryIp[]> {
  const r = await send<Row>({ method: 'GET', path: `/v1/primary_ips?per_page=${PER_PAGE}` })
  if (r.error) fail(r as never)
  return v4(rows(r.data, 'primary_ips'))
}
/** The v4 Primary IP with this address, or null. */
export async function primaryIp(send: Send, ip: string): Promise<PrimaryIp | null> {
  const r = await send<Row>({ method: 'GET', path: `/v1/primary_ips?ip=${encodeURIComponent(ip)}` })
  if (r.error) fail(r as never)
  return v4(rows(r.data, 'primary_ips'))[0] ?? null
}
/** A v4 address in this location that outlives any server it is put on. `name` must be unique per project. */
export async function reservePrimaryIp(send: Send, opts: { location: string; name: string; labels?: Record<string, string> }): Promise<PrimaryIp> {
  checkLabels(opts.labels ?? {})
  const r = await send<Row>({ method: 'POST', path: '/v1/primary_ips', body: { name: opts.name, type: 'ipv4', location: opts.location, auto_delete: false, assignee_type: 'server', labels: opts.labels ?? {} } })
  if (r.error) failWrite(r as never)
  const row = (r.data as Row | null)?.primary_ip as Row | undefined
  if (!row || !str(row.ip)) noAnswer('made a Primary IP and answered no address')
  return toPrimary(row!)
}
/** Give the address back; one Hetzner has never heard of is already released. An assigned one is refused by the vendor. */
export async function releasePrimaryIp(send: Send, id: string): Promise<void> {
  const r = await send<null>({ method: 'DELETE', path: `/v1/primary_ips/${encodeURIComponent(id)}` })
  if (r.meta.status === 404) return
  if (r.error) failWrite(r as never)
}
