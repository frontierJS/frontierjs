// server/cloudflare.ts — a site's Cloudflare token, checked against its account
// once, before an app stores it.
//
// An entry of its own (`@frontierjs/site-kit/server/cloudflare`), so an app that
// takes tokens another way installs no conduit-cloudflare for it.
//
// The token is one site's and must not join the app's own credentials, so each
// check builds a conduit in memory whose only credential is this token, and
// drops it when the call ends.

import { createConduit, createStaticResolver } from '@frontierjs/conduit'
import { bindSend, checkToken, CloudflareError, cloudflareTarget } from '@frontierjs/conduit-cloudflare'

export type CloudflareCheck = Awaited<ReturnType<typeof checkToken>>

/** Cloudflare could not be asked: nothing is known about the token, so a good one is never refused for it. */
export class CloudflareUnreachable extends Error {
  constructor(cause: unknown) {
    super(`Cloudflare could not be reached: ${(cause as Error)?.message ?? cause}`)
    this.name = 'CloudflareUnreachable'
  }
}

const REF = 'CLOUDFLARE_TOKEN_TO_CHECK'

/**
 * Whether Cloudflare accepts this token and it reads this account: the
 * account's name, or one reason and a sentence for the person who pasted it.
 * `address` points it at a stand-in.
 */
export async function checkCloudflareToken({ accountId, token, address }: { accountId: string, token: string, address?: string }): Promise<CloudflareCheck> {
  // One retry and a short deadline: a person is waiting on the page.
  const conduit = createConduit({ credentials: createStaticResolver({ [REF]: token }), retry_limit: 1, deadline_ms: 20_000 })
  await conduit.register(cloudflareTarget({ accountId, ref: REF, ...(address ? { address } : {}) }))
  try {
    return await checkToken(bindSend(conduit, `provider:cloudflare:${accountId}`), accountId)
  } catch (err) {
    if (err instanceof CloudflareError) throw new CloudflareUnreachable(err)
    throw err
  }
}
