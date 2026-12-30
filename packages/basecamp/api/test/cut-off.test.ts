// cut-off.test.ts — a run whose process died on its last attempt.
//
// Caravan marks that job dead and calls nothing, so the rows a handler would
// have settled are settled by the minute sweep. Each case sits beside a run
// whose job is not dead, which must be left as it is.

import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir }            from 'node:os'
import { join }              from 'node:path'
import { createTestEnv }     from '@frontierjs/testing'
import { GatePlugin }        from '@frontierjs/litestone'
import { basecampGateLevel } from '../src/core/gate.ts'
import { buildBasecampApp }  from '../src/app.ts'
import { env as appEnv }     from '../src/core/env.ts'
import { settleCutOffRuns }  from '../src/domain/job/cut-off.ts'
import { markPreview, previewStatuses } from '../src/domain/site/site-preview.ts'

process.env.BASECAMP_STUB_OUTPOST = '1'

let env: any, sys: any, ws: any
const uniq = () => Math.random().toString(36).slice(2, 8)

beforeAll(async () => {
  env = await createTestEnv({
    schema:        join(import.meta.dir, '..', '..', 'db', 'schema.lite'),
    migrations:    join(import.meta.dir, '..', '..', 'db', 'migrations'),
    encryptionKey: '0'.repeat(64),
    plugins:       [new GatePlugin({ getLevel: basecampGateLevel })],
    api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
  })
  sys = env.system
  const acct = await sys.account.create({ data: { slug: `a-${uniq()}`, displayName: 'A' } })
  ws = await sys.workspace.create({ data: { accountId: acct.id, name: 'Fleet', slug: `f-${uniq()}` } })
})

const machine = (data = {}) => sys.server.create({ data: { workspaceId: ws.id, name: 'm', slug: `m-${uniq()}`, ...data } })
const events  = (serverId: string, kind: string) => sys.serverEvent.findMany({ where: { serverId, kind } })

/** The app with these jobs dead in its queue, and nothing else there. */
const withDead = (...dead: Array<{ name: string, data: object, finished_at?: number }>) => Object.create(env.app, { jobs: { value: {
  list: ({ status }: { status: string }) => status === 'dead' ? dead.map(j => ({ finished_at: Date.now(), ...j, data: JSON.stringify(j.data) })) : [],
} } })

describe('a run cut off with its process', () => {
  test('a patch is failed, and its machine says it may still be drained', async () => {
    const server = await machine()
    const make   = () => sys.maintenanceRun.create({ data: { serverId: server.id, kind: 'patch', status: 'running', startedAt: new Date().toISOString() } })
    const lost = await make(), going = await make()
    const app = withDead({ name: 'server:patch', data: { runId: lost.id } })

    expect(await settleCutOffRuns(app, sys)).toEqual([`maintenance run ${lost.id}`])
    expect(await sys.maintenanceRun.findUnique({ where: { id: lost.id } })).toMatchObject({ status: 'failed', error: expect.stringContaining('interrupted') })
    expect((await sys.maintenanceRun.findUnique({ where: { id: going.id } })).status).toBe('running')
    expect((await events(server.id, 'patchFailed')).map((e: any) => e.message)).toEqual([expect.stringContaining('may still be drained')])

    expect(await settleCutOffRuns(app, sys)).toEqual([])
  })

  test('a provisioning says so once, and the row waits for a person', async () => {
    const lost = await machine({ providerKind: 'hetzner' }), up = await machine()
    await sys.server.transition(lost.id, 'provision')
    const app  = withDead(...[lost, up].map(s => ({ name: 'server:provision', data: { serverId: s.id } })))

    expect(await settleCutOffRuns(app, sys)).toEqual([`provisioning of ${lost.id}`])
    expect(await settleCutOffRuns(app, sys)).toEqual([])
    expect((await sys.server.findUnique({ where: { id: lost.id } })).status).toBe('provisioning')
    expect((await events(lost.id, 'provisionTimeout')).length).toBe(1)
    expect(await events(up.id, 'provisionTimeout')).toEqual([])
  })

  describe('a site preview', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cut-off-'))
    const was = appEnv.SITES_DIR
    beforeAll(() => {
      mkdirSync(join(dir, 'sites'))
      ;(appEnv as Record<string, unknown>).SITES_DIR = join(dir, 'sites')
    })
    afterAll(() => {
      ;(appEnv as Record<string, unknown>).SITES_DIR = was
      rmSync(dir, { recursive: true, force: true })
    })

    test('is failed, unless a save since then queued another build', async () => {
      for (const draft of ['lost', 'saved-again']) markPreview('app1', draft, { state: 'building', commit: 'c1' })
      const app = withDead(
        { name: 'site:preview', data: { appId: 'app1', draft: 'lost' }, finished_at: Date.now() + 1_000 },
        { name: 'site:preview', data: { appId: 'app1', draft: 'saved-again' }, finished_at: Date.now() - 60_000 })

      expect(await settleCutOffRuns(app, sys)).toEqual(['preview of app1 lost'])
      expect(previewStatuses('app1')).toMatchObject({ 'lost': { state: 'failed' }, 'saved-again': { state: 'building' } })
    })
  })
})
