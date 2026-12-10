// src/providers/compute/digitalocean.ts
// Basecamp's DigitalOcean: its policy over `@frontierjs/conduit-digitalocean`.
//
// The vendor's dialect — paths, envelopes, money as minor units, the backup
// windows, a 403's scope — is the connector's, and so is every failure's
// sentence: this file re-wraps none of them (FJS-D2429). What stays here is
// what only basecamp decides: the defaults a wizard offers, the share backups
// add to a bill, how a `MachineMark` is spelled as tags and read back, the
// `ReservedIp.id` it shows, and that a reserved IP carries the egress route.
//
// The token is a REF on the descriptor, resolved at send time by
// `core/credentials.ts`, so it is not in the registry and not on the
// `GET /conduitTargets` answer.

import * as dO from '@frontierjs/conduit-digitalocean'
import { env } from '../../core/env.ts'
import { FLEET } from './index.ts'
import type { AccountSend, ComputeConnector, ComputeMachine, MachineMark, ReservedIp, ReservedIps } from './index.ts'

/** The connector reads conduit's result; an account send answers the status
 *  and headers beside the body. On a refusal the body is the vendor's
 *  `{ id, message }`, which is where the connector reads its sentence from. */
const viaAccount = (send: AccountSend): dO.Send => async req => {
  const res = await send(req as Parameters<AccountSend>[0])
  const meta = { status: res.status, headers: res.headers ?? {} }
  if (!res.error) return { data: res.data, error: null, meta } as never
  const error = res.error as { kind: string; message?: string; retryable?: boolean; raw?: unknown }
  return { data: null, meta, error: { ...error, message: error.message ?? '', retryable: error.retryable ?? false, raw: error.raw ?? res.data } } as never
}

// ─── DO's spelling of a mark ─────────────────────────────────────────────
// Flat tag strings, which is what DO takes. The colon is legal here and is not
// at Hetzner, which is why the caller states a mark and this file states the
// spelling.

const identityTag = (mark: MachineMark) => `${mark.fleet}:server:${mark.serverId}`
const hostTag     = (fleet: string) => `${fleet}:host`
const appTag      = (fleet: string) => `${fleet}:app`

/** What a create applies. The fleet tag always, since a sweep selects on it
 *  and a lookup on the narrower one, and DO's filter is a single exact value. */
const markTags = (mark: MachineMark): string[] => [
  mark.fleet,
  ...(mark.serverId ? [identityTag(mark)] : []),
  ...(mark.basecampHost ? [hostTag(mark.fleet)] : []),
  ...(mark.app ? [appTag(mark.fleet)] : []),
]

/** Which single tag answers this mark. */
const selectorTag = (mark: MachineMark): string =>
  mark.serverId ? identityTag(mark) : mark.basecampHost ? hostTag(mark.fleet)
  : mark.app ? appTag(mark.fleet) : mark.fleet

/** The `Server` a droplet says it is, read back off its tags. Null where
 *  nothing marked it — a droplet somebody made in their own console. */
function markedServer(tags: string[]): string | null {
  const prefix = `${FLEET}:server:`
  const hit    = tags.find(t => t.startsWith(prefix))
  return hit ? hit.slice(prefix.length) || null : null
}

const toMachine = (m: dO.Machine): ComputeMachine => ({
  providerServerId: m.providerServerId,
  status:           m.status,
  ipAddress:        m.ipAddress,
  region:           m.region,
  name:             m.name,
  serverId:         markedServer(m.tags),
  basecampHost:     m.tags.includes(hostTag(FLEET)),
  app:              m.tags.includes(appTag(FLEET)),
  createdAt:        m.createdAt,
})

// ─── Reserved IPs ────────────────────────────────────────────────────────
// DO's handle for a reserved IP is the address itself.

const withId = (r: dO.ReservedIp): ReservedIp => ({ id: r.ip, ...r })

const reservedIps: ReservedIps = {
  async list(send) { return (await dO.reservedIps(viaAccount(send))).map(withId) },
  async get(send, ip) { const r = await dO.reservedIp(viaAccount(send), ip); return r && withId(r) },
  async reserve(send, region) { return withId(await dO.reserveIp(viaAccount(send), region)) },
  assign:  (send, held, machineId) => dO.assignIp(viaAccount(send), held.ip, machineId),
  release: (send, held) => dO.releaseIp(viaAccount(send), held.ip),
  // An allowlist at a mail relay names the address that outlives the box.
  egress:  dO.RESERVED_EGRESS,
}

// ─── The connector ───────────────────────────────────────────────────────

export const digitalOcean: ComputeConnector = {
  kind:  'digitalocean',
  label: 'DigitalOcean',

  // A getter, not a value: a module-level read is captured at import and a test
  // that points this at a stand-in after the first import would be talking to
  // the real DigitalOcean.
  get address() { return env.DIGITALOCEAN_URL || dO.DIGITALOCEAN_ADDRESS },

  defaults: { region: 'nyc3', image: 'ubuntu-24-04-x64', backups: { plan: 'daily', hour: 20 } },
  reservedIps,
  // digitalocean.com/pricing/backups
  backupShare: { weekly: 20, daily: 30 },

  descriptor({ accountId, ref, address }) {
    return dO.digitaloceanTarget({ accountId, ref, address: address || digitalOcean.address })
  },

  catalog:       send => dO.catalog(viaAccount(send)),
  backups:       (send, id) => dO.backups(viaAccount(send), id),
  unheldBackups: dO.unheldBackups,
  setBackups:    (send, id, policy) => dO.setBackups(viaAccount(send), id, policy),
  sshKey:        (send, key) => dO.sshKey(viaAccount(send), key),
  destroy:       (send, id) => dO.destroy(viaAccount(send), id),
  powerOff:      (send, id) => dO.powerOff(viaAccount(send), id),
  verify:        send => dO.verify(viaAccount(send)),

  async machine(send, providerServerId) {
    const m = await dO.machine(viaAccount(send), providerServerId)
    return m && toMachine(m)
  },

  // `user_data` is cloud-init and is what installs the Outpost — the machine
  // reaches this app on its own afterwards, so nothing here opens an SSH
  // connection (`FJS-D241`).
  create: (send, spec) => dO.create(viaAccount(send), {
    name: spec.name, region: spec.region, size: spec.size, image: spec.image, userData: spec.userData,
    tags: markTags(spec.mark), sshKeys: spec.sshKeys, backups: spec.backups,
  }),

  async marked(send, mark) {
    return (await dO.list(viaAccount(send), { tag: selectorTag(mark) })).map(toMachine)
  },

  addMark: (send, providerServerId, mark) => dO.addTags(viaAccount(send), providerServerId, markTags(mark)),
}
