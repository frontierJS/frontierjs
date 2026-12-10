// src/providers/compute/index.ts
// Making and reading MACHINES at a cloud — the boundary, and who speaks it.
//
// Not an entry in `providers/index.ts`. That file holds ten interfaces the app
// resolves to a stub or an adapter at boot; this is a Conduit target, because
// `provider:<kind>` was already how `servers.sync` reached a cloud and a second
// mechanism beside it would be two owners of *talk to a vendor*
// (`docs/provisioning.md` § D1). What lives here is the half a target cannot
// carry: which method and path a vendor wants, and what its answer means.
//
// ─── The target names an ACCOUNT ─────────────────────────────────────────
//
// `provider:<kind>:<accountId>`, never `provider:<kind>`. A vendor token is a
// `Secret` and a `Secret` belongs to a workspace, so a target keyed on the
// vendor alone can hold exactly one DigitalOcean for the whole install — and
// whichever workspace registered it last has its token used to read everybody
// else's machines (`FJS-1020`). `targetFor` is the one place the string is
// built and every caller goes through it.

import type { ConduitError, ConduitRequest, ConduitResult, TargetDescriptor } from '@frontierjs/conduit'
import type { BackupPolicy, ComputeProvider, ProviderKind } from '#db/schema.d.ts'
import { digitalOcean }          from './digitalocean.ts'
import { hetzner }               from './hetzner.ts'

// ─── What a caller gets back ─────────────────────────────────────────────

/**
 * A machine size, as a picker needs it. Money is minor units plus a currency,
 * never a float and never a symbol — the same rule `@money` holds at the Data
 * boundary, because the divisor belongs to the currency.
 *
 * `prices` is a MAP and not one number, and that is Hetzner's doing: it prices
 * a server type per LOCATION, where DigitalOcean prices a size once and lists
 * the regions that have it. A single `priceMinor` would have had to pick one of
 * Hetzner's, and the number it picked is quoted on the wizard's cost line and
 * copied onto `Server.plan` — the two places in this app that may not be
 * casually wrong about money.
 *
 * Its KEYS are the availability list, so there is no second `regions` field to
 * disagree with it. A size is offered where it is priced: DigitalOcean's flat
 * price fills every region it named, and a Hetzner type absent from a location
 * has no entry there, which is the same statement.
 */
export interface ComputeSize {
  slug:      string
  label:     string
  vcpu:      number
  memoryMb:  number
  diskGb:    number
  currency:  string
  /** Region slug → the monthly price there, in minor units. */
  prices:    Record<string, number>
  /** Hetzner sells Arm beside x86 and its Arm types are the cheapest per GB,
   *  so a pick by memory alone buys a box the amd64 image `basecamp:deploy`
   *  ships cannot run on. */
  arch:      'x86' | 'arm'
}

export interface ComputeRegion { slug: string; label: string; available: boolean }
export interface ComputeImage  { slug: string; label: string }

export interface ComputeCatalog {
  regions: ComputeRegion[]
  sizes:   ComputeSize[]
  images:  ComputeImage[]
}

/** Where a size is offered, which is where it has a price. One reader per
 *  question rather than a `regions` field every connector would have to keep in
 *  step with `prices` by hand. */
export function sizeRegions(size: ComputeSize): string[] {
  return Object.keys(size.prices)
}

/** What this size costs in this region, or null where it is not offered there.
 *  Null rather than 0: *not sold here* and *free* are different answers and one
 *  of them is a cost line reading zero. */
export function priceIn(size: ComputeSize, region: string): number | null {
  const minor = size.prices[region]
  return typeof minor === 'number' ? minor : null
}

/** A public key as `<type> <base64>`, without the comment. Two uploads of one
 *  key differ only in the comment, and a vendor refuses the second as a
 *  duplicate, so the comment cannot be part of the match. */
export function keyBody(publicKey: string): string {
  return publicKey.trim().split(/\s+/).slice(0, 2).join(' ')
}

/**
 * What a machine is doing, in ONE vocabulary.
 *
 * Not the vendor's own word. DigitalOcean says `active`, Hetzner says
 * `running`, and `servers.sync` translates a word into a declared MOVE through
 * a single table — so if each connector passed its own dialect through, that
 * table would grow a column per vendor and the one nobody updated would go
 * quiet rather than wrong. Normalizing here means a connector owns its dialect
 * and nothing downstream knows there was one.
 *
 * `unknown` is a real answer and is why this is not a bare string: a vendor
 * that grows a state we have never seen must be RECORDED as unrecognized, not
 * mapped to the nearest thing.
 */
export type MachineState =
  | 'running' | 'starting' | 'stopping' | 'off' | 'rebuilding' | 'deleting' | 'unknown'

/** What a vendor says about one machine, translated. Which MOVE a state makes
 *  is `servers.sync`'s question, and which moves are legal is the schema's. */
export interface ComputeMachine {
  providerServerId: string
  status:           MachineState
  ipAddress:        string | null
  region:           string | null
  /** The name the vendor shows for it — the droplet's or server's own. */
  name:             string | null
  /** The `Server` this machine SAYS it is, read back off the mark this app
   *  wrote when it created it. Null where nothing marked it, which is what
   *  somebody else's machine looks like. It is reconciliation's thread: an
   *  orphan carrying a server id is a row that was deleted on this side, and
   *  one carrying none was never ours. */
  serverId:         string | null
  /** Basecamp itself is installed on it — the mark `fli basecamp:install` adds.
   *  Without it, or `app`, a fleet-marked box with no server id reads as one an
   *  earlier `fli basecamp:create` left behind, and the next create refuses. */
  basecampHost:     boolean
  /** An app was set up on it by `fli deploy:setup`, so it is in use, not
   *  left behind. */
  app:              boolean
  /** When the vendor made it, ISO 8601. Not when it last booted: neither
   *  vendor says that, so a box powered off and on keeps its first date. */
  createdAt:        string | null
}

/**
 * What a vendor says about a machine's OWN backups — its image of the whole
 * disk, taken on its schedule (`VOCABULARY.md` § Machine backup). Not an
 * `AppBackup`: that is this app's archive of one database.
 *
 * `plan` is the vendor's word and is passed through, never mapped to the
 * nearest one Basecamp offers. DigitalOcean has seven plans and five are priced
 * per GiB of disk; a reading that called `custom_daily` *daily* would print
 * 30% of the droplet on the cost line for a plan that does not cost that.
 * Null when backups are off.
 */
export interface MachineBackups {
  enabled:       boolean
  plan:          string | null
  /** The hour of day the window opens, UTC. */
  hour:          number | null
  /** Three capitals, `SUN`, on a weekly plan only; DO's spelling and Hetzner
   *  has no weekly plan. */
  weekday:       string | null
  /** How long the window stays open from `hour` — a length, not its end. */
  windowHours:   number | null
  retentionDays: number | null
  /** Newest first, so `taken[0]` is *last taken*. */
  taken:         TakenBackup[]
  /** A backup action is still running at the vendor, so the policy above may
   *  be the one it is replacing. DigitalOcean answers a change before it
   *  applies it, and `sync` comparing then would push the same change twice. */
  pending:       boolean
}

export interface TakenBackup {
  id:     string
  /** When the vendor took it, ISO 8601. */
  at:     string
  sizeGb: number | null
}

/**
 * What backups add to the machine's monthly bill, or why there is no number.
 * An estimate: the share is the vendor's published percentage and the price is
 * the size's, copied onto `Server.plan` when Basecamp bought the machine.
 */
export type BackupCost =
  | { monthlyMinor: number; currency: string }
  | { unestimated: 'custom plan' | 'size price unknown' }

/** A plan outside `backupShare` is priced some other way (DigitalOcean's five
 *  per-GiB plans), and a guess at it would be a cost line that is wrong. */
export function backupCost(
  connector: Pick<ComputeConnector, 'backupShare'>,
  plan:      string,
  price:     { priceMinor?: unknown; currency?: unknown } | null | undefined,
): BackupCost {
  const share = connector.backupShare[plan]
  if (share === undefined) return { unestimated: 'custom plan' }
  if (typeof price?.priceMinor !== 'number' || typeof price.currency !== 'string')
    return { unestimated: 'size price unknown' }
  return { monthlyMinor: Math.round(price.priceMinor * share / 100), currency: price.currency }
}

/** A taken backup is ordered by when it was taken, whatever order the vendor
 *  listed it in — neither documents one. */
export const newestFirst = (taken: TakenBackup[]): TakenBackup[] =>
  [...taken].sort((a, b) => b.at.localeCompare(a.at))

/** Does the vendor keep this policy? A null `hour` is the vendor's to pick, so
 *  whatever window it chose agrees; `custom_daily` is not `daily`. */
export function keepsPolicy(reading: MachineBackups, policy: BackupPolicy): boolean {
  return reading.enabled
    && reading.plan === policy.plan
    && (policy.hour == null || reading.hour === policy.hour)
    && (policy.plan !== 'weekly' || reading.weekday === policy.weekday)
}

/**
 * What a caller asks for when it wants a machine.
 *
 * `userData` is the whole install — cloud-init, carrying the enrollment token.
 * It is the reason this app needs no SSH at all for a machine it made
 * (`FJS-D241`), and `mark` is the reason a create that succeeded at the vendor
 * and crashed before recording the id is recoverable: the machine is then one
 * nobody here knows about, billing forever, and the mark is the only thread
 * back to it. Every connector must send it.
 *
 * Basecamp's OWN box is the one machine with `sshKeys` and no install in its
 * `userData` (`FJS-D1253`): `install.sh` is served by a Basecamp, so the box it
 * will run on cannot boot from it, and `fli deploy` reaches that box over SSH
 * instead. Its `userData` is at most the reserved IP's egress route.
 */
export interface MachineSpec {
  name:      string
  region:    string
  size:      string
  image:     string
  userData?: string
  /** What `sshKey()` answered — the vendor's own handle for each key. */
  sshKeys?:  string[]
  /** An address the machine takes as its own at create. Only a connector
   *  whose `reservedIps` has no `assign` reads it; one with `assign` attaches
   *  the address after boot instead. */
  reservedIp?: ReservedIp
  /** The machine backups it starts with; absent is none, as both vendors
   *  default (`FJS-D1864`). Only a connector whose vendor takes them at create
   *  sends this; `provision` makes every vendor keep it once the machine runs,
   *  which sends nothing where the create already did. */
  backups?:  BackupPolicy
  mark:      MachineMark
}

// ─── Reserved IPs ────────────────────────────────────────────────────────

/**
 * An address the account holds apart from any machine, so a hostname pointed
 * at it outlives the box. DigitalOcean's reserved IP sits beside the droplet on
 * an anchor and is attached after boot; Hetzner's Primary IP IS the server's
 * own address and can only be given at create or to a server that is off
 * (`FJS-D1480`).
 */
export interface ReservedIp {
  /** The vendor's handle: DigitalOcean's is the address, Hetzner's a number. */
  id:        string
  ip:        string
  region:    string
  /** The machine holding it, or null for a spare. */
  machineId: string | null
}

export interface ReservedIps {
  /** Every IPv4 one at the account. */
  list(send: AccountSend): Promise<ReservedIp[]>
  get(send: AccountSend, ip: string): Promise<ReservedIp | null>
  /** A new spare in the region, billed from this moment. */
  reserve(send: AccountSend, region: string): Promise<ReservedIp>
  /** Attach it to a running machine. Accepted before the address routes, so
   *  the caller reads `get` until the machine holds it. Absent where the vendor
   *  takes it at create through `MachineSpec.reservedIp`. */
  assign?(send: AccountSend, held: ReservedIp, machineId: string): Promise<void>
  /** Only a spare: a vendor refuses, or worse, unassigns one a box holds. */
  release(send: AccountSend, held: ReservedIp): Promise<void>
  /** Cloud-init a box needs before its outbound traffic leaves from the
   *  address. Absent where it already does. */
  egress?: string
}

/** The send half, bound to one ACCOUNT's target. Handed to a connector so a
 *  connector never holds `app` and can be exercised against a function in a
 *  test. An edge connector takes the same one: an account is an account
 *  whichever realm of the vendor's it opens (`providers/edge/index.ts`). */
export type AccountSend = (req: {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path:   string
  body?:  unknown
}) => Promise<{
  /** The answer's body — on an `error`, the vendor's refusal, which is where
   *  it says why. */
  data:   unknown
  /** The HTTP status the target answered with, where it answered at all.
   *  Carried because conduit's `kind` deliberately does not split 4xx by code
   *  — every one of them is `client_error`, since none is retryable and none
   *  says anything about the target's health. Which 4xx it was is the caller's
   *  question, and for a machine read the difference between 404 and 400 is
   *  *the vendor no longer has it* against *we asked wrongly*. */
  status?: number
  /** The answer's headers, lower-cased. GitHub's primary rate limit is a 403
   *  that only `x-ratelimit-remaining: 0` tells from a missing grant. */
  headers?: Record<string, string>
  error?:  { kind: string; message?: string }
}>

/** An account send as a conduit connector reads it. The connector reads
 *  conduit's result where an account send answers the status and headers
 *  beside the body; on a refusal the body is the vendor's own, which is where
 *  the connector reads its sentence from, so the sentence is the connector's. */
export const viaAccount = (send: AccountSend) => async <T>(req: Omit<ConduitRequest, 'target'>): Promise<ConduitResult<T>> => {
  const res = await send(req as Parameters<AccountSend>[0])
  const meta = { status: res.status, headers: res.headers ?? {} }
  if (!res.error) return { data: res.data, error: null, meta } as never
  const error = res.error as { kind: string; message?: string; retryable?: boolean; raw?: unknown }
  return { data: null, meta, error: { ...error, message: error.message ?? '', retryable: error.retryable ?? false, raw: error.raw ?? res.data } as ConduitError } as never
}

/**
 * One cloud's dialect. Everything vendor-specific is behind this and nothing
 * else in the app names a vendor's URL, header or JSON shape.
 */
export interface ComputeConnector {
  kind:    ComputeProvider
  label:   string
  /** Where the vendor is, when nothing overrides it. */
  address: string
  /** What `fli basecamp:create` asks for when it is not told: a US region and
   *  the Ubuntu the enrollment script supports. `backups` is the policy a
   *  machine asked to be backed up starts with — daily, held by this vendor —
   *  so the provision form and fli ask one yes or no and name no vendor rule. */
  defaults: { region: string; image: string; backups: BackupPolicy }
  /** Held addresses, where this app can hold one at this vendor. */
  reservedIps?: ReservedIps
  /** The descriptor this account registers as. The credential is a REF the
   *  resolver reads at send time; the material never reaches the registry. */
  descriptor(opts: { accountId: string; ref: string; address?: string }): TargetDescriptor
  /** Regions, sizes and images, as a picker needs them. */
  catalog(send: AccountSend): Promise<ComputeCatalog>
  /** One machine, or null where the vendor says it is gone. */
  machine(send: AccountSend, providerServerId: string): Promise<ComputeMachine | null>
  /** Its machine backups, or null where the vendor says the machine is gone.
   *  Reading them needs `image:read` at DigitalOcean, which a scoped token may
   *  lack, so a refusal throws rather than reading as *off*; `pending` reads
   *  the machine's actions, `actions:read` there. */
  backups(send: AccountSend, providerServerId: string): Promise<MachineBackups | null>
  /** Plan → the percentage of the machine's price its backups add, from the
   *  vendor's pricing page. */
  backupShare: Record<string, number>
  /**
   * Make the vendor keep this policy, or no backups at all on null. Read
   * first, so a policy the machine already keeps sends nothing and a set can be
   * repeated. Answers whether the vendor accepted it — the reading is a later
   * `backups()` — and false where the vendor has never heard of the machine.
   * A policy the vendor cannot hold — a weekly plan at Hetzner, an hour it
   * would not keep — is refused by name before anything is sent, rather than
   * accepted and kept some other way.
   */
  setBackups(send: AccountSend, providerServerId: string, policy: BackupPolicy | null): Promise<boolean>
  /** Why this vendor cannot hold the policy, or null — `setBackups`' own
   *  refusal, asked before anything is stored, so a policy no vendor keeps is
   *  never the one `sync` pushes. */
  unheldBackups(policy: BackupPolicy): string | null
  /** Does this token work? The call is deliberately the cheapest read the
   *  vendor offers, because it runs when somebody presses Verify. */
  verify(send: AccountSend): Promise<boolean>

  /**
   * Make a machine. Answers the vendor's id for it, which is the only thing
   * that has to survive: with the id the row can be finished later, and
   * without it the machine is an orphan the tag has to find.
   */
  create(send: AccountSend, spec: MachineSpec): Promise<{ providerServerId: string }>

  /**
   * The vendor's handle for this public key, registering it at the account if
   * it is not there yet. Matched on the key itself and never the name: one key
   * uploaded twice under two names is refused by both vendors, so a match by
   * name would answer a different key or fail to find this one.
   */
  sshKey(send: AccountSend, key: { name: string; publicKey: string }): Promise<string>

  /**
   * Unmake one. Answers whether the vendor accepted the instruction — NOT
   * whether the machine is gone, which is a later read. A vendor that has
   * never heard of the id answers true, because *there is nothing to destroy*
   * and *it is destroyed* are the same outcome and a destroy that cannot be
   * retried to completion is worse than one that is idempotent.
   */
  destroy(send: AccountSend, providerServerId: string): Promise<boolean>

  /**
   * Cut a machine's power — a hard stop, not a shutdown asked of the OS.
   * Answers whether the vendor accepted it; the machine reads `off` a few
   * seconds later. One the vendor has never heard of answers false, since a
   * gone machine is not a powered-off one.
   */
  powerOff(send: AccountSend, providerServerId: string): Promise<boolean>

  /**
   * Every machine at this account carrying this mark.
   *
   * The reconciliation read, and the only question that can find what nothing
   * here recorded. It is a LIST rather than a lookup for exactly that reason:
   * an orphan has no id on this side to look up with. A mark with no `serverId`
   * asks about the whole fleet, which is what a sweep has to be able to ask.
   */
  marked(send: AccountSend, mark: MachineMark): Promise<ComputeMachine[]>

  /**
   * Add a mark to a machine that exists, keeping the marks it has. A create
   * marks in the same call; the host mark arrives only once an install has
   * worked, which is after the box was bought.
   */
  addMark(send: AccountSend, providerServerId: string, mark: MachineMark): Promise<void>
}

// ─── The registry ────────────────────────────────────────────────────────

const CONNECTORS: Partial<Record<ComputeProvider, ComputeConnector>> = {
  digitalocean: digitalOcean,
  hetzner,
}

/** The connector for a cloud, or null where this app cannot speak to it.
 *  `custom` is a machine somebody else made and is null by construction. */
export function connectorFor(kind: ProviderKind | null | undefined): ComputeConnector | null {
  if (!kind || kind === 'custom') return null
  return CONNECTORS[kind as ComputeProvider] ?? null
}

/** Every cloud this app can speak to, for a picker. */
export function computeProviders(): { kind: ComputeProvider; label: string }[] {
  return Object.values(CONNECTORS)
    .filter((c): c is ComputeConnector => Boolean(c))
    .map(c => ({ kind: c.kind, label: c.label }))
}

/**
 * The Conduit target for one ACCOUNT at one cloud. The only place this string
 * is built — `servers.sync` used to assemble `provider:${kind}` inline, which
 * is the defect this function exists to make unrepeatable.
 */
export function targetFor(kind: ProviderKind, accountId: string): string {
  return `provider:${kind}:${accountId}`
}

/**
 * How this app marks a machine it made — a STRUCTURE, not a string.
 *
 * It used to be `string[]`, and that was DigitalOcean's shape wearing the
 * boundary's name. DO takes a list of tags and `basecamp:server:<id>` is a
 * legal one. Hetzner has no tags at all: it has labels, a map, whose keys must
 * match a DNS-label grammar that a colon is not in — so the identity mark could
 * not be written there in the spelling the CALLER had already chosen, and a
 * connector handed the flattened string would have had to parse that spelling
 * back out of it. Every connector re-deriving one grammar is how two of them
 * come to disagree, and a machine marked in a spelling reconciliation cannot
 * select on is precisely the orphan a mark exists to prevent.
 *
 * So the caller says what the mark MEANS and each connector says how its vendor
 * writes it. Two facts rather than one, because a sweep and a lookup are
 * different questions and a vendor's filter answers only exact ones — DO's
 * `?tag_name=` and Hetzner's `label_selector` are both matches and neither is a
 * prefix, so an identity mark alone could only be searched for by somebody who
 * already has the id, which is what a sweep does not have.
 */
export interface MachineMark {
  /** Every machine this app made, at any account — what one sweep selects on. */
  fleet:     string
  /** Which `Server` this is. Absent on a sweep, which asks about all of them. */
  serverId?: string
  /** Basecamp itself runs on it. */
  basecampHost?: boolean
  /** An app runs on it, deployed straight over ssh. */
  app?: boolean
}

/** The fleet every machine here belongs to. One word, so a connector's spelling
 *  of it is derived from this and never typed again. */
export const FLEET = 'basecamp'

/** The mark one machine carries. */
export function markFor(serverId: string): MachineMark {
  return { fleet: FLEET, serverId }
}

/** The mark a sweep asks by — the fleet, and no machine in particular. */
export function fleetMark(): MachineMark {
  return { fleet: FLEET }
}

/** The mark a box carries once Basecamp is installed on it. */
export function hostMark(): MachineMark {
  return { fleet: FLEET, basecampHost: true }
}

/** The mark a box carries once `fli deploy:setup` has readied an app on it. */
export function appMark(): MachineMark {
  return { fleet: FLEET, app: true }
}
