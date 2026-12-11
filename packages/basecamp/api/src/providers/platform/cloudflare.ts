// src/providers/platform/cloudflare.ts
// Cloudflare Workers as a platform, over `@frontierjs/conduit-cloudflare`:
// the scripts an account runs, their versions, and which of them serve
// traffic. The endpoints and the envelope are the connector's; what is
// basecamp's is that one project is looked up out of the list.

import * as cf            from '@frontierjs/conduit-cloudflare'
import { viaAccount }     from '../compute/index.ts'
import type { PlatformConnector } from './index.ts'

export const cloudflare: PlatformConnector = {
  kind:  'cloudflare',
  label: 'Cloudflare Workers',

  verify:      send => cf.verifyWorkers(viaAccount(send)),
  accounts:    send => cf.accounts(viaAccount(send)),
  projects:    (send, account) => cf.workers(viaAccount(send), account),
  project:     async (send, account, name) => (await cf.workers(viaAccount(send), account)).find(p => p.name === name) ?? null,
  versions:    (send, account, name, opts = {}) => cf.workerVersions(viaAccount(send), account, name, opts.limit),
  deployments: (send, account, name) => cf.workerDeployments(viaAccount(send), account, name),
}
