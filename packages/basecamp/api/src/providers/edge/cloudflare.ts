// src/providers/edge/cloudflare.ts
// Basecamp's Cloudflare edge, over `@frontierjs/conduit-cloudflare`. The
// dialect — the `/client/v4` base, the envelope, the walk, the one batch, a
// zone's Configuration Rules, the error sentence — is the connector's. What
// stays here is basecamp's: the MARK it writes in a record's `comment`, and
// that a record without one is somebody else's (`FJS-D560`).
//
// The mark is a comment rather than a tag because tags are Pro and comments
// are on every plan: `basecamp`, `basecamp:domain:<id>`, `basecamp:app:<id>`,
// `basecamp:copy:<id>`.

import * as cf                    from '@frontierjs/conduit-cloudflare'
import type { CfRecord }          from '@frontierjs/conduit-cloudflare'
import { env }                    from '../../core/env.ts'
import { targetFor, FLEET, viaAccount } from '../compute/index.ts'
import type { EdgeConnector, EdgeRecord, EdgeRecordInput, RecordMark } from './index.ts'

function spell(mark: RecordMark): string {
  if (mark.domainId) return `${mark.fleet}:domain:${mark.domainId}`
  if (mark.appId)    return `${mark.fleet}:app:${mark.appId}`
  if (mark.copyOf)   return `${mark.fleet}:copy:${mark.copyOf}`
  return mark.fleet
}

/** The mark a comment carries, or null. `basecamp-ish` and `added by hand` are
 *  not ours: the fleet word must be the whole comment or end at a colon. */
function read(comment: string): RecordMark | null {
  if (comment === FLEET) return { fleet: FLEET }
  const m = comment.match(new RegExp(`^${FLEET}:(domain|app|copy):(.+)$`))
  if (!m) return null
  return m[1] === 'domain' ? { fleet: FLEET, domainId: m[2] }
    : m[1] === 'copy' ? { fleet: FLEET, copyOf: m[2] }
    : { fleet: FLEET, appId: m[2] }
}

const toRecord = (r: CfRecord): EdgeRecord => ({ ...r, mark: r.comment ? read(r.comment) : null })
const owns     = (r: CfRecord) => !!r.comment && read(r.comment) !== null
const marked   = (records: EdgeRecordInput[], mark: RecordMark) => records.map(r => ({ ...r, comment: spell(mark) }))

export const cloudflare: EdgeConnector = {
  kind:  'cloudflare',
  label: 'Cloudflare',

  // A getter: a value is captured at import, and a test pointing this at a
  // stand-in afterwards would reach the real vendor.
  get address() { return env.CLOUDFLARE_URL || cf.CLOUDFLARE_ADDRESS },

  descriptor: ({ accountId, ref, address }) =>
    ({ ...cf.cloudflareTarget({ accountId, ref, address: address || cloudflare.address }), id: targetFor('cloudflare', accountId) }),

  verify:  send => cf.verify(viaAccount(send)),
  zones:   send => cf.zones(viaAccount(send)),
  zone:    (send, zoneId) => cf.zone(viaAccount(send), zoneId),
  records: async (send, zoneId) => (await cf.records(viaAccount(send), zoneId)).map(toRecord),

  appendRecords: async (send, zoneId, mark, records) =>
    (await cf.batch(viaAccount(send), zoneId, { posts: marked(records, mark) })).posts.map(toRecord),
  setRecords: async (send, zoneId, mark, records) =>
    (await cf.setRecords(viaAccount(send), zoneId, marked(records, mark), owns)).map(toRecord),
  deleteRecords: async (send, zoneId, refs) =>
    (await cf.deleteRecords(viaAccount(send), zoneId,
      refs.map(({ mark, ...ref }) => ({ ...ref, ...(mark ? { comment: spell(mark) } : {}) })), owns)).map(toRecord),

  strictOrigin: (send, zoneId, name, mark) => cf.strictOrigin(viaAccount(send), zoneId, name, spell(mark)),
}
