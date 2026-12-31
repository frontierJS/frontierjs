// src/domain/site/cloudflare.ts — the Cloudflare account a workspace's sites
// upload with (`FJS-D1252`): the one its ingress zone names, or the only one it
// holds, with the account id read off that zone, because wrangler uploads under
// `/accounts/<id>/` and is handed the id rather than left to guess it. The token
// travels in the command body to the machine that builds and nowhere else.

import type { App } from '@frontierjs/junction'
import { createSecretResolver } from '../../core/credentials.ts'
import { edgeConnectorFor } from '../../providers/edge/index.ts'
import { targetFor } from '../../providers/compute/index.ts'
import { sendVia, tokenRef } from '../../providers/compute/accounts.ts'

/** Why nothing can be uploaded for this workspace, or the token and account to upload with. */
export async function cloudflareFor(app: App, workspaceId: string):
  Promise<{ token: string, accountId: string } | { refused: string }> {
  const sys = (app.db as any).asSystem()
  const ws  = await sys.workspace.findFirst({
    where: { id: workspaceId }, select: { ingressSecretId: true, ingressZoneId: true },
  }) as { ingressSecretId: string | null, ingressZoneId: string | null } | null
  const accounts = await sys.secret.findMany({
    where: { workspaceId, kind: 'providerKey', providerKind: 'cloudflare' }, select: { id: true, name: true },
  }) as { id: string, name: string }[]

  const chosen = accounts.find(a => a.id === ws?.ingressSecretId) ?? (accounts.length === 1 ? accounts[0] : null)
  if (!chosen) return {
    refused: accounts.length
      ? `this workspace holds ${accounts.length} Cloudflare accounts and its ingress zone names none of them — set the ingress zone on /dns/`
      : 'this workspace holds no Cloudflare account — connect one on /secrets/ to upload its sites',
  }

  const connector = edgeConnectorFor('cloudflare')!
  const send = sendVia(app, targetFor('cloudflare', chosen.id))
  let accountId: string | null
  try {
    const zone = ws?.ingressSecretId === chosen.id && ws.ingressZoneId
      ? await connector.zone(send, ws.ingressZoneId)
      : (await connector.zones(send))[0]
    accountId = zone?.account ?? null
  } catch (err) {
    return { refused: `Cloudflare refused account ${chosen.name}: ${(err as Error).message}` }
  }
  if (!accountId) return { refused: `account ${chosen.name} opens no zone, so its account id is unknown` }

  const token = await createSecretResolver(app.db as any).get(tokenRef(chosen.id))
  if (typeof token !== 'string' || !token) return { refused: `account ${chosen.name} holds no token` }
  return { token, accountId }
}
