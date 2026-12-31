// api/scripts/cli-key.ts -- a key for the `workbench` command line, on stdout
// and nowhere else: `bun run --silent cli:key | workbench login --api-key -`.
//
// It is a door session that lives a year, for the whole API and not `/mcp`
// alone, and `POST /door/logout` with it as the bearer ends it.

import { createClient } from '@frontierjs/litestone'

import { createWorkbenchAuth } from '../src/auth.ts'
import { env } from '../src/core/env.ts'
import { OWNER } from '../src/login.ts'

const db = await createClient({ path: new URL('../../db/schema.lite', import.meta.url).pathname, resolveFrom: 'schema', encryptionKey: env.ENCRYPTION_KEY }) as any
const sys = db.asSystem()
const member = await sys.member.findFirst({ where: { nick: OWNER }, select: { id: true } })
  ?? await sys.member.create({ data: { nick: OWNER }, select: { id: true } })
const { token, expiresAt } = await createWorkbenchAuth(db, { key: env.WORKBENCH_KEY, ttlDays: 365 }).mint(member.id)
process.stdout.write(token + '\n')
console.error(`expires ${expiresAt.slice(0, 10)}`)
process.exit(0)
