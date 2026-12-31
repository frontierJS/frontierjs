// src/providers/model/anthropic.ts
// A workspace's Anthropic account (`FJS-D2109`): a `Secret` of kind
// `providerKey`, `providerKind: anthropic` (`FJS-D1571`), registered as the
// conduit target `provider:anthropic:<accountId>` by `compute/accounts.ts`. The
// dialect is `@frontierjs/conduit-anthropic`'s.

import { anthropicTarget, bindStream, type Stream } from '@frontierjs/conduit-anthropic'
import { targetFor }              from '../compute/index.ts'
import type { TargetDescriptor }  from '@frontierjs/conduit'
import type { AccountSend }       from '../compute/index.ts'
import type { ProviderKind }      from '#db/schema.d.ts'
import type { App }               from '@frontierjs/junction'

/** The account half every connector shares (`AccountConnector` in
 *  `compute/accounts.ts`); nothing here writes to the vendor. */
export interface ModelConnector {
  kind:  ProviderKind
  label: string
  descriptor(opts: { accountId: string; ref: string; address?: string }): TargetDescriptor
  /** Does Anthropic accept this key? */
  verify(send: AccountSend): Promise<boolean>
}

export const anthropic: ModelConnector = {
  kind:  'anthropic',
  label: 'Anthropic',

  descriptor: ({ accountId, ref, address }) => anthropicTarget({ id: targetFor('anthropic', accountId), ref, address }),

  async verify(send): Promise<boolean> {
    // The cheapest authenticated read: it bills nothing and needs no grant, so
    // a 401 is the key refused and any other client error is a key this
    // account cannot use, which a run would refuse the same way.
    const res = await send({ method: 'GET', path: '/v1/models?limit=1' })
    if (res.error) {
      if (res.status && res.status < 500) return false
      throw new Error(`Anthropic: ${res.error.kind}`)
    }
    return true
  },
}

const CONNECTORS: Partial<Record<ProviderKind, ModelConnector>> = { anthropic }

/** The model connector for a vendor, or null where this app calls no model there. */
export function modelConnectorFor(kind: ProviderKind | null | undefined): ModelConnector | null {
  if (!kind) return null
  return CONNECTORS[kind] ?? null
}

/**
 * Where a run in this workspace is sent, on the workspace's own key, or null
 * where it holds none. Conduit resolves the key as it sends, so no caller sees it.
 *
 * Read as the system, scoped to the workspace: an editor holding a grant on a
 * site is not an administrator and cannot read a `Secret`, and the grant is what
 * authorizes the ask (`gitCredential` reasons the same). Several keys answer in
 * name order, so which one bills is the one that sorts first.
 */
export async function anthropicStream(app: App, workspaceId: string): Promise<Stream | null> {
  const account = await (app.db as any).asSystem().secret.findFirst({
    where:   { workspaceId, kind: 'providerKey', providerKind: 'anthropic' },
    select:  { id: true },
    orderBy: { name: 'asc' },
  }) as { id: string } | null
  return account && bindStream(app.conduit, targetFor('anthropic', account.id))
}
