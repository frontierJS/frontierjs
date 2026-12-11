// src/providers/compute/hetzner.ts
// Basecamp's Hetzner Cloud: its policy over `@frontierjs/conduit-hetzner`.
//
// The second cloud, here to answer whether `ComputeConnector` is a boundary or
// DigitalOcean's shape wearing a general name (`docs/provisioning.md` § P4,
// `FJS-D153`). The vendor's dialect — per-location gross prices in EUR, memory
// as a float of gigabytes, nine state words, the backup window, Primary IPs, a
// Read token's 403 — is the connector's, and so is every failure's sentence:
// this file re-wraps none of them (FJS-D2429). What stays here is what only
// basecamp decides: the defaults a wizard offers, the share backups add to a
// bill, how a `MachineMark` is spelled as labels and read back, and the name
// and label a held address is made with.

import * as hz from '@frontierjs/conduit-hetzner'
import { env } from '../../core/env.ts'
import { FLEET, viaAccount } from './index.ts'
import type { ComputeConnector, ComputeMachine, MachineMark, ReservedIp, ReservedIps } from './index.ts'

// ─── Hetzner's spelling of a mark ────────────────────────────────────────
// A label key is a DNS label, so `basecamp:server:<id>` is not one Hetzner
// accepts; the identity is one key holding the id. The fleet, host and app
// keys are marks by PRESENCE, so their values are empty — a selector naming a
// bare key matches on existence.

const serverKey = (fleet: string) => `${fleet}.server`
const hostKey   = (fleet: string) => `${fleet}.host`
const appKey    = (fleet: string) => `${fleet}.app`

/** What a create applies. */
const markLabels = (mark: MachineMark): Record<string, string> => ({
  [mark.fleet]: '',
  ...(mark.serverId ? { [serverKey(mark.fleet)]: mark.serverId } : {}),
  ...(mark.basecampHost ? { [hostKey(mark.fleet)]: '' } : {}),
  ...(mark.app ? { [appKey(mark.fleet)]: '' } : {}),
})

/** The selector this mark asks by: `key` is existence, `key==value` equality. */
const markSelector = (mark: MachineMark): string =>
  mark.serverId ? `${serverKey(mark.fleet)}==${mark.serverId}`
  : mark.basecampHost ? hostKey(mark.fleet)
  : mark.app ? appKey(mark.fleet)
  : mark.fleet

const toMachine = (m: hz.Machine): ComputeMachine => ({
  providerServerId: m.providerServerId,
  status:           m.status,
  ipAddress:        m.ipAddress,
  region:           m.region,
  name:             m.name,
  // Null where nothing marked it — a server somebody made in their own console.
  serverId:         m.labels[serverKey(FLEET)] || null,
  basecampHost:     hostKey(FLEET) in m.labels,
  app:              appKey(FLEET) in m.labels,
  createdAt:        m.createdAt,
})

// ─── Primary IPs ─────────────────────────────────────────────────────────
// Hetzner's handle is the numeric id, and it is the one a create names.

const reservedIps: ReservedIps = {
  list: send => hz.primaryIps(viaAccount(send)),
  get:  (send, ip) => hz.primaryIp(viaAccount(send), ip),
  // Unique per project, and nothing reads the name back.
  reserve: (send, region): Promise<ReservedIp> => hz.reservePrimaryIp(viaAccount(send), {
    location: region, name: `${FLEET}-${region}-${Date.now().toString(36)}`, labels: { [FLEET]: '' },
  }),
  // No `assign`: Hetzner assigns only to a server that is off, so the address
  // goes in the create. No `egress`: a Primary IP IS the server's address.
  release: (send, held) => hz.releasePrimaryIp(viaAccount(send), held.id),
}

// ─── The connector ───────────────────────────────────────────────────────

export const hetzner: ComputeConnector = {
  kind:  'hetzner',
  label: 'Hetzner Cloud',

  // A getter: a module-level read is captured at import, and a test pointing
  // this at a stand-in afterwards would be talking to the real Hetzner.
  get address() { return env.HETZNER_URL || hz.HETZNER_ADDRESS },

  // Ashburn keeps the box in the US, as DigitalOcean's nyc3 does.
  defaults: { region: 'ash', image: 'ubuntu-24.04', backups: { plan: 'daily' } },
  reservedIps,
  // hetzner.com/cloud -- Backups, +20% of the server's price
  backupShare: { daily: 20 },

  descriptor({ accountId, ref, address }) {
    return hz.hetznerTarget({ accountId, ref, address: address || hetzner.address })
  },

  catalog:       send => hz.catalog(viaAccount(send)),
  backups:       (send, id) => hz.backups(viaAccount(send), id),
  unheldBackups: hz.unheldBackups,
  setBackups:    (send, id, policy) => hz.setBackups(viaAccount(send), id, policy),
  sshKey:        (send, key) => hz.sshKey(viaAccount(send), key),
  destroy:       (send, id) => hz.destroy(viaAccount(send), id),
  powerOff:      (send, id) => hz.powerOff(viaAccount(send), id),
  verify:        send => hz.verify(viaAccount(send)),

  async machine(send, providerServerId) {
    const m = await hz.machine(viaAccount(send), providerServerId)
    return m && toMachine(m)
  },

  // `user_data` installs the Outpost and the machine enrolls on its own
  // (`FJS-D241`). `spec.backups` has no field here: Hetzner enables backups on
  // a server that exists, so `provision` asks once the machine runs.
  create: (send, spec) => hz.create(viaAccount(send), {
    name: spec.name, region: spec.region, size: spec.size, image: spec.image, userData: spec.userData,
    labels: markLabels(spec.mark), sshKeys: spec.sshKeys, primaryIp: spec.reservedIp?.id,
  }),

  async marked(send, mark) {
    return (await hz.list(viaAccount(send), { labelSelector: markSelector(mark) })).map(toMachine)
  },

  addMark: (send, providerServerId, mark) => hz.addLabels(viaAccount(send), providerServerId, markLabels(mark)),
}
