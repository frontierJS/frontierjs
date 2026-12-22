// @frontierjs/conduit-digitalocean — DigitalOcean's dialect over conduit.
//
// Extracted from `packages/basecamp/api/src/providers/compute/digitalocean.ts`.
// The `ComputeConnector` interface, `MachineMark` and the fleet's spelling of
// a tag stay in basecamp; here a create takes `tags: string[]` and a list
// takes `{ tag }`, which is what DO reads.
//
// ─── Money ───────────────────────────────────────────────────────────────
// `price_monthly` is `24.0` — dollars, as a JSON number. It crosses this
// boundary as minor units plus a currency: the divisor belongs to the
// currency, so `* 100` is wrong for the yen by a hundred (`@money`'s rule).

import type { ConduitError, ConduitRequest, ConduitResult, TargetDescriptor } from '@frontierjs/conduit'
import { toMinor } from '@frontierjs/toolbelt/units'

export const DIGITALOCEAN_ADDRESS = 'https://api.digitalocean.com'
/** DO's documented maximum, so a fleet picker gets the whole list in one call. */
export const PER_PAGE = 200
export const CURRENCY = 'USD'

export type Send = <T>(req: Omit<ConduitRequest, 'target'>) => Promise<ConduitResult<T>>
export function bindSend(conduit: { send<T>(req: ConduitRequest): Promise<ConduitResult<T>> }, target: string): Send {
  return req => conduit.send({ target, ...req })
}

/** One target per ACCOUNT, bearer, JSON. */
export function digitaloceanTarget(opts: { accountId: string; ref: string; address?: string }): TargetDescriptor {
  return {
    id: `provider:digitalocean:${opts.accountId}`, kind: 'provider', protocol: 'http',
    address: (opts.address ?? DIGITALOCEAN_ADDRESS).replace(/\/$/, ''),
    auth: { type: 'bearer', ref: opts.ref }, registered_at: Date.now(), last_seen_at: null,
  }
}

// ─── Shapes ──────────────────────────────────────────────────────────────

export interface Region { slug: string; label: string; available: boolean }
/** `arch` is stated, never defaulted: an amd64 image on an Arm box does not run. */
export type Arch = 'x86' | 'arm'
export interface Size   { slug: string; label: string; vcpu: number; memoryMb: number; diskGb: number; currency: string; arch: Arch; /** region → monthly, minor units */ prices: Record<string, number> }
export interface Image  { slug: string; label: string }
export interface Catalog { regions: Region[]; sizes: Size[]; images: Image[] }
export type MachineState = 'running' | 'starting' | 'stopping' | 'off' | 'rebuilding' | 'deleting' | 'unknown'
export interface Machine { providerServerId: string; name: string | null; size: string | null; status: MachineState; ipAddress: string | null; region: string | null; tags: string[]; createdAt: string | null }
/** As DO's `backup_policy` reads it; `weekday` only on a weekly plan. */
export interface BackupPolicy { plan: string; hour?: number | null; weekday?: string | null }
export interface MachineSpec { name: string; region: string; size: string; image: string; userData?: string; tags: string[]; /** fingerprints, as `sshKey` answers them */ sshKeys?: string[]; backups?: BackupPolicy }

/** `indeterminate` is a create DO accepted without naming the machine: it may exist, and only the tag finds it. */
export type DoFailureKind = 'gone' | 'refused' | 'indeterminate' | ConduitError['kind']
export interface DoFailure { kind: DoFailureKind; id?: string; message: string; retryable: boolean; retryAfterMs?: number; /** `RateLimit-Reset`, unix seconds, where sent */ rateLimitReset?: number
  /** The request left and its outcome is unknown — a lost create reads `timeout` and this is what says the machine may exist. */
  indeterminate?: boolean
  /** A custom-scoped token's 403 says only *not authorized*; this is the scope the refused call needed. */
  scope?: string }
export class DigitalOceanError extends Error { constructor(public failure: DoFailure) { super(`DigitalOcean: ${failure.kind}${failure.id ? ` (${failure.id})` : ''} — ${failure.message}${failure.scope ? `; the token needs the ${failure.scope} scope` : ''}`) } }

type Row = Record<string, unknown>
const rows = (body: unknown, key: string): Row[] => { const l = (body as Row | null)?.[key]; return Array.isArray(l) ? l as Row[] : [] }
const str = (v: unknown) => typeof v === 'string' ? v : ''
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0
const priceOf = (v: unknown): number | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  try { return toMinor(v, CURRENCY) } catch { return null }
}

/** DO's `{ id, message }` error body, read for the sentence and the id. */
export function translate(error: ConduitError, status?: number, headers?: Record<string, string>, scope?: string): DoFailure {
  let body: { id?: string; message?: string } | null = null
  try { body = typeof error.raw === 'string' ? JSON.parse(error.raw) : (error.raw as typeof body) } catch { /* not JSON */ }
  const base: DoFailure = { kind: error.kind, message: body?.message ?? error.message, retryable: error.retryable,
    ...(error.indeterminate ? { indeterminate: true } : {}), ...(body?.id ? { id: body.id } : {}), ...(error.retry_after_ms !== undefined ? { retryAfterMs: error.retry_after_ms } : {}),
    ...(headers?.['ratelimit-reset'] ? { rateLimitReset: Number(headers['ratelimit-reset']) } : {}), ...(status === 403 && scope ? { scope } : {}) }
  // The test is the STATUS: conduit answers every 4xx as `client_error` on
  // purpose, so `kind` cannot tell a deleted droplet from a malformed request.
  if (status === 404) return { ...base, kind: 'gone', retryable: false }
  if (error.kind === 'client_error') return { ...base, kind: 'refused', retryable: false }
  return base
}

const fail = (r: { error: ConduitError; meta: { status?: number; headers?: Record<string, string> } }, scope?: string): never => { throw new DigitalOceanError(translate(r.error, r.meta.status, r.meta.headers, scope)) }

export const STATES: Record<string, MachineState> = { new: 'starting', active: 'running', off: 'off', archive: 'deleting' }

export function toSize(s: Row): Size {
  // A missing price read as 0 would offer the size free in every region, so a size with no price is sold nowhere.
  const price = priceOf(s.price_monthly)
  const minor = price ?? 0
  const regions = price === null ? [] : Array.isArray(s.regions) ? (s.regions as unknown[]).map(str).filter(Boolean) : []
  return { slug: str(s.slug), label: str(s.description) || str(s.slug), vcpu: num(s.vcpus), memoryMb: num(s.memory), diskGb: num(s.disk), currency: CURRENCY,
    // DO sells no Arm droplet.
    arch: 'x86',
    // DO states one price and the regions that have it; the map is what makes this and Hetzner's per-location pricing one shape.
    prices: Object.fromEntries(regions.map(r => [r, minor])) }
}
const toRegion = (r: Row): Region => ({ slug: str(r.slug), label: str(r.name) || str(r.slug), available: r.available !== false })
const toImage  = (i: Row): Image  => ({ slug: str(i.slug), label: [str(i.distribution), str(i.name)].filter(Boolean).join(' ') || str(i.slug) })
function publicIp(d: Row): string | null { const v4 = (d.networks as Row | undefined)?.v4; if (!Array.isArray(v4)) return null; const p = (v4 as Row[]).find(n => str(n.type) === 'public'); return p ? str(p.ip_address) || null : null }
const toMachine = (d: Row, fallback = ''): Machine => ({ providerServerId: String(d.id ?? fallback), name: str(d.name) || null, size: str(d.size_slug) || null, status: STATES[str(d.status)] ?? 'unknown', ipAddress: publicIp(d), region: str((d.region as Row | undefined)?.slug) || null, tags: Array.isArray(d.tags) ? (d.tags as unknown[]).map(str) : [], createdAt: str(d.created_at) || null })

export async function catalog(send: Send): Promise<Catalog> {
  const [regions, sizes, images] = await Promise.all([
    send<Row>({ method: 'GET', path: `/v2/regions?per_page=${PER_PAGE}` }),
    send<Row>({ method: 'GET', path: `/v2/sizes?per_page=${PER_PAGE}` }),
    send<Row>({ method: 'GET', path: `/v2/images?type=distribution&per_page=${PER_PAGE}` }),
  ])
  for (const r of [regions, sizes, images]) if (r.error) fail(r as never)
  return { regions: rows(regions.data, 'regions').map(toRegion).filter(r => r.slug), sizes: rows(sizes.data, 'sizes').map(toSize).filter(s => s.slug), images: rows(images.data, 'images').map(toImage).filter(i => i.slug) }
}

/** One machine, or null where the vendor says it is GONE. Any other failure
 *  throws: not knowing must never read as *it is gone*. */
export async function machine(send: Send, providerServerId: string): Promise<Machine | null> {
  const r = await send<Row>({ method: 'GET', path: `/v2/droplets/${encodeURIComponent(providerServerId)}` })
  if (r.error) { if (r.meta.status === 404) return null; fail(r as never) }
  const d = (r.data as Row | null)?.droplet as Row | undefined
  return d ? toMachine(d, providerServerId) : null
}

/** Never keyed: DO ignores `Idempotency-Key`, so a lost response is
 *  `indeterminate` and the tag is the way back to a machine nobody recorded. */
export async function create(send: Send, spec: MachineSpec): Promise<{ providerServerId: string }> {
  const r = await send<Row>({ method: 'POST', path: '/v2/droplets', body: { name: spec.name, region: spec.region, size: spec.size, image: spec.image, user_data: spec.userData, tags: spec.tags, monitoring: true,
    ...(spec.sshKeys?.length ? { ssh_keys: spec.sshKeys } : {}), ...(spec.backups ? { backups: true, backup_policy: policyBody(spec.backups) } : {}) } })
  if (r.error) fail(r as never)
  const d = (r.data as Row | null)?.droplet as Row | undefined
  if (!d?.id) throw new DigitalOceanError({ kind: 'indeterminate', indeterminate: true, message: 'accepted the create and answered no droplet id — the machine may exist; reconcile by tag', retryable: false })
  return { providerServerId: String(d.id) }
}

/** True when the vendor accepted the instruction OR has never heard of the id. */
export async function destroy(send: Send, providerServerId: string): Promise<boolean> {
  const r = await send<null>({ method: 'DELETE', path: `/v2/droplets/${encodeURIComponent(providerServerId)}` })
  if (r.meta.status === 404) return true
  if (r.error) fail(r as never)
  return true
}

export async function list(send: Send, opts: { tag?: string } = {}): Promise<Machine[]> {
  const r = await send<Row>({ method: 'GET', path: `/v2/droplets?per_page=${PER_PAGE}${opts.tag ? `&tag_name=${encodeURIComponent(opts.tag)}` : ''}` })
  if (r.error) fail(r as never)
  return rows(r.data, 'droplets').map(d => toMachine(d)).filter(m => m.providerServerId)
}

export async function verify(send: Send): Promise<boolean> {
  const r = await send<Row>({ method: 'GET', path: '/v2/account' })
  return !r.error && Boolean((r.data as Row | null)?.account)
}

/** Ask for the power off; false where the droplet is gone. */
export async function powerOff(send: Send, providerServerId: string): Promise<boolean> {
  const r = await send<Row>({ method: 'POST', path: `/v2/droplets/${encodeURIComponent(providerServerId)}/actions`, body: { type: 'power_off' } })
  if (r.meta.status === 404) return false
  if (r.error) fail(r as never)
  return true
}

/** Tag an existing droplet. DO answers a tag it has never seen with a 404, so
 *  each is made first; a 422 there is the tag already existing. */
export async function addTags(send: Send, providerServerId: string, tags: string[]): Promise<void> {
  for (const name of tags) {
    const made = await send<Row>({ method: 'POST', path: '/v2/tags', body: { name } })
    if (made.error && made.meta.status !== 422) fail(made as never)
    const r = await send<null>({ method: 'POST', path: `/v2/tags/${encodeURIComponent(name)}/resources`,
      body: { resources: [{ resource_id: String(providerServerId), resource_type: 'droplet' }] } })
    if (r.error) fail(r as never)
  }
}

// ─── SSH keys ────────────────────────────────────────────────────────────
// The FINGERPRINT is the handle, not the numeric id: a create's `ssh_keys`
// reads a string as a fingerprint, so an id passed as a string names no key.

/** `type base64`, without the comment: one key under two comments is one key. */
const keyBody = (publicKey: string) => publicKey.trim().split(/\s+/).slice(0, 2).join(' ')

/** The fingerprint of the account key with this body, adding it where none has
 *  it. A DSA key is refused before the account is read: DO refuses a new one
 *  and still lists old ones, so a match would be a box its owner cannot open. */
export async function sshKey(send: Send, key: { name: string; publicKey: string }): Promise<string> {
  const want = keyBody(key.publicKey)
  if (want.startsWith('ssh-dss ')) throw new DigitalOceanError({ kind: 'refused', message: 'an ssh-dss (DSA) key opens no current machine: OpenSSH has it off since 7.0 and gone in 10.0. Make one with ssh-keygen -t ed25519', retryable: false })
  const listed = await send<Row>({ method: 'GET', path: `/v2/account/keys?per_page=${PER_PAGE}` })
  if (listed.error) fail(listed as never)
  const have = rows(listed.data, 'ssh_keys').find(k => keyBody(str(k.public_key)) === want)
  if (have) return str(have.fingerprint)
  const made = await send<Row>({ method: 'POST', path: '/v2/account/keys', body: { name: key.name, public_key: key.publicKey.trim() } })
  if (made.error) fail(made as never)
  const fingerprint = str(((made.data as Row | null)?.ssh_key as Row | undefined)?.fingerprint)
  if (!fingerprint) throw new DigitalOceanError({ kind: 'indeterminate', indeterminate: true, message: 'accepted the SSH key and answered no fingerprint', retryable: false })
  return fingerprint
}

// ─── Backups ─────────────────────────────────────────────────────────────
// DO's window opens every four hours, and a weekly plan names its day. The
// `weekday` spelling is the one its policy read answers; the spec's own
// `change_backup_policy` example sends `day`.

export const BACKUP_HOURS = [0, 4, 8, 12, 16, 20]
export const WEEKDAYS     = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT']
const BACKUP_ACTIONS      = ['enable_backups', 'change_backup_policy', 'disable_backups']

const policyBody = (policy: BackupPolicy) => ({ plan: policy.plan, hour: policy.hour, ...(policy.plan === 'weekly' && { weekday: policy.weekday }) })
/** Where an absent number is *not stated* rather than zero — a window opening at hour 0 is midnight. */
const numOrNull = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null

/** Why DO cannot hold this policy, or null. */
export function unheldBackups(policy: BackupPolicy): string | null {
  if (policy.plan !== 'daily' && policy.plan !== 'weekly') return `DigitalOcean is asked for daily or weekly backups from here, not ${policy.plan}`
  if (policy.hour == null || !BACKUP_HOURS.includes(policy.hour)) return `DigitalOcean opens a backup window at ${BACKUP_HOURS.join(', ')} UTC, not ${policy.hour ?? 'no hour'}`
  if (policy.plan === 'weekly' && !WEEKDAYS.includes(policy.weekday ?? '')) return `a weekly DigitalOcean backup names its day, one of ${WEEKDAYS.join(' ')}`
  if (policy.plan === 'daily' && policy.weekday) return 'a daily DigitalOcean backup names no day'
  return null
}

export interface Backup  { id: string; at: string; sizeGb: number | null }
export interface Backups { enabled: boolean; plan: string | null; hour: number | null; weekday: string | null; windowHours: number | null; retentionDays: number | null
  /** newest first */ taken: Backup[]
  /** a backup change DO accepted and has not applied — its policy read still answers the old one */ pending: boolean }

/** The policy a droplet keeps and the backups taken of it; null where the droplet is gone. */
export async function backups(send: Send, providerServerId: string): Promise<Backups | null> {
  const droplet = `/v2/droplets/${encodeURIComponent(providerServerId)}`
  const [policy, listed, actions] = await Promise.all([
    send<Row>({ method: 'GET', path: `${droplet}/backups/policy` }),
    send<Row>({ method: 'GET', path: `${droplet}/backups?per_page=${PER_PAGE}` }),
    send<Row>({ method: 'GET', path: `${droplet}/actions?per_page=${PER_PAGE}` }),
  ])
  if ([policy, listed, actions].some(r => r.meta.status === 404)) return null
  for (const [r, scope] of [[policy, 'droplet:read'], [listed, 'image:read'], [actions, 'actions:read']] as const) if (r.error) fail(r as never, scope)
  // An off policy is `{ droplet_id, backup_enabled: false }` and nothing else; a daily plan has no `weekday` key.
  const p = ((policy.data as Row | null)?.policy ?? {}) as Row, plan = (p.backup_policy ?? {}) as Row
  return {
    enabled: p.backup_enabled === true, plan: str(plan.plan) || null, hour: numOrNull(plan.hour), weekday: str(plan.weekday) || null,
    windowHours: numOrNull(plan.window_length_hours), retentionDays: numOrNull(plan.retention_period_days),
    taken: rows(listed.data, 'backups').map(b => ({ id: String(b.id ?? ''), at: str(b.created_at), sizeGb: numOrNull(b.size_gigabytes) }))
      .filter(b => b.id && b.at).sort((a, b) => b.at.localeCompare(a.at)),
    pending: rows(actions.data, 'actions').some(a => str(a.status) === 'in-progress' && BACKUP_ACTIONS.includes(str(a.type))),
  }
}

/** Keep this policy, or none. DO has three actions where a caller states one
 *  policy, so the current policy picks: enable where it keeps none, change
 *  where it keeps another, nothing where it keeps this one. False where the
 *  droplet is gone. */
export async function setBackups(send: Send, providerServerId: string, policy: BackupPolicy | null): Promise<boolean> {
  const why = policy && unheldBackups(policy)
  if (why) throw new DigitalOceanError({ kind: 'refused', message: why, retryable: false })
  const at = `/v2/droplets/${encodeURIComponent(providerServerId)}`
  const now = await send<Row>({ method: 'GET', path: `${at}/backups/policy` })
  if (now.meta.status === 404) return false
  if (now.error) fail(now as never, 'droplet:read')
  const p = ((now.data as Row | null)?.policy ?? {}) as Row, kept = (p.backup_policy ?? {}) as Row, on = p.backup_enabled === true
  if (!policy && !on) return true
  if (policy && on && str(kept.plan) === policy.plan && kept.hour === policy.hour && (str(kept.weekday) || null) === (policy.weekday || null)) return true
  const type = !policy ? 'disable_backups' : on ? 'change_backup_policy' : 'enable_backups'
  const r = await send<Row>({ method: 'POST', path: `${at}/actions`, body: { type, ...(policy && { backup_policy: policyBody(policy) }) } })
  if (r.meta.status === 404) return false
  if (r.error) fail(r as never, 'droplet:update')
  return true
}

// ─── Reserved IPs ────────────────────────────────────────────────────────
// An address beside the droplet on an anchor, attached after boot, regional,
// and billed while no droplet holds it.

export interface ReservedIp { ip: string; region: string; machineId: string | null }
const toReserved = (r: Row): ReservedIp => { const d = r.droplet as Row | null | undefined; return { ip: str(r.ip), region: str((r.region as Row | undefined)?.slug), machineId: d?.id == null ? null : String(d.id) } }

export async function reservedIps(send: Send): Promise<ReservedIp[]> {
  const r = await send<Row>({ method: 'GET', path: `/v2/reserved_ips?per_page=${PER_PAGE}` })
  if (r.error) fail(r as never)
  return rows(r.data, 'reserved_ips').map(toReserved).filter(x => x.ip)
}

/** One address, or null where DO no longer holds it. */
export async function reservedIp(send: Send, ip: string): Promise<ReservedIp | null> {
  const r = await send<Row>({ method: 'GET', path: `/v2/reserved_ips/${encodeURIComponent(ip)}` })
  if (r.meta.status === 404) return null
  if (r.error) fail(r as never)
  const row = (r.data as Row | null)?.reserved_ip as Row | undefined
  return row ? toReserved(row) : null
}

export async function reserveIp(send: Send, region: string): Promise<ReservedIp> {
  const r = await send<Row>({ method: 'POST', path: '/v2/reserved_ips', body: { region } })
  if (r.error) fail(r as never)
  const row = (r.data as Row | null)?.reserved_ip as Row | undefined
  if (!row || !str(row.ip)) throw new DigitalOceanError({ kind: 'indeterminate', indeterminate: true, message: 'reserved an IP and answered no address', retryable: false })
  return toReserved(row)
}

export async function assignIp(send: Send, ip: string, providerServerId: string): Promise<void> {
  const r = await send<Row>({ method: 'POST', path: `/v2/reserved_ips/${encodeURIComponent(ip)}/actions`, body: { type: 'assign', droplet_id: Number(providerServerId) } })
  if (r.error) fail(r as never)
}

/** Give the address back; one DO has never heard of is already released. */
export async function releaseIp(send: Send, ip: string): Promise<void> {
  const r = await send<null>({ method: 'DELETE', path: `/v2/reserved_ips/${encodeURIComponent(ip)}` })
  if (r.meta.status === 404) return
  if (r.error) fail(r as never)
}

/**
 * Cloud-init that sends the box's outbound traffic out its reserved IP, so an
 * allowlist at a mail relay or a third-party API names the address that
 * outlives the box rather than the droplet's own.
 *
 * Read from metadata every 30 seconds rather than written into netplan: the
 * address is assigned after boot, it can be moved or released, and a default
 * route through the anchor gateway with no reserved IP behind it is a box that
 * cannot reach apt, its certificate authority or Basecamp. The two source rules
 * keep a reply leaving by the gateway its request came in on, so ssh to the
 * droplet's own address still answers once the default has moved.
 */
export const RESERVED_EGRESS = `#!/bin/sh
cat > /usr/local/sbin/reserved-egress <<'SH'
#!/bin/sh
md=http://169.254.169.254/metadata/v1
get() { curl -sf --max-time 2 "$md/$1"; }
pub=$(get interfaces/public/0/ipv4/address) || exit 0
pubgw=$(get interfaces/public/0/ipv4/gateway) || exit 0
ip route replace default via "$pubgw" dev eth0 table 100
ip rule show | grep -q "from $pub lookup 100" || ip rule add from "$pub" lookup 100 priority 100
gw=$pubgw src=$pub
anchor=$(get interfaces/public/0/anchor_ipv4/address) && anchorgw=$(get interfaces/public/0/anchor_ipv4/gateway) && {
  ip route replace default via "$anchorgw" dev eth0 table 101
  ip rule show | grep -q "from $anchor lookup 101" || ip rule add from "$anchor" lookup 101 priority 101
  [ "$(get reserved_ip/ipv4/active)" = true ] && gw=$anchorgw src=$anchor
}
ip route replace default via "$gw" dev eth0 src "$src"
SH
chmod 755 /usr/local/sbin/reserved-egress
cat > /etc/systemd/system/reserved-egress.service <<'UNIT'
[Unit]
Description=Route outbound traffic out the reserved IP while one is assigned
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/reserved-egress
UNIT
cat > /etc/systemd/system/reserved-egress.timer <<'UNIT'
[Timer]
OnBootSec=5
OnUnitActiveSec=30
[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now reserved-egress.timer
`
