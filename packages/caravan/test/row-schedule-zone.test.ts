import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test'
import { C, cleanup, junction, litestone } from './kit.ts'

afterEach(cleanup)

describe('a zone or tenant on a parent', () => {
// Candidate 28: a schedule bound from a row whose zone or tenant sits on a
// parent the read hides. Bun's fake timers drive the scheduler's 10s interval
// against an owned clock, as caravan's own cron-rows.test.ts does.
process.env.TZ = 'UTC'

const JOB = 'window.open'
const closers: Array<() => unknown> = []
afterEach(async () => {
  jest.useRealTimers()
  for (const c of closers.splice(0).reverse()) await c()
  await cleanup()
})
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)) }

/** An app over `schema`, its clock at 2026-06-01T00:00Z, one job bound from Window rows. */
async function boot(schema: string, timeZone: string, seed: (sys: any) => Promise<void>) {
  const db: any = await (await litestone()).createClient({ db: ':memory:', schema })
  closers.push(() => db.$close())
  await seed(db.asSystem())
  const app: any = (await junction()).createApp({ db, logLevel: 'silent', system: { id: 'system', role: 'system' } })
  let at = new Date('2026-06-01T00:00:00Z')
  const queue: any = C.caravan({ db: ':memory:', pollInterval: 60_000, cronClock: () => at })
  app.configure(queue)
  queue.handle(JOB, async () => {}, { schedules: { model: 'Window', cron: 'rule', timeZone } })
  jest.useFakeTimers()
  await app._startForTest()
  closers.push(() => queue.stop())
  await settle()
  return {
    app, queue, sys: db.asSystem(),
    /** schedule name -> its next fire */
    next: () => Object.fromEntries(queue.nextRuns().map((r: any) => [r.name, r.nextRun?.toISOString()])),
    /** Every fire up to `until`, as [the wall-clock instant it fired at, row id, tenant]. */
    async walk(until: string) {
      const seen = new Map<string, any>()
      while (at < new Date(until)) {
        at = new Date(at.getTime() + 10 * 60_000)
        jest.advanceTimersByTime(10_000)
        await settle()
        for (const r of queue.list({ limit: 50 })) if (r.name === JOB && !seen.has(r.id))
          seen.set(r.id, { at: at.toISOString(), row: JSON.parse(String(r.data)).id, tenant: r.tenant_id })
      }
      return [...seen.values()]
    },
  }
}

const RELATED = (site: string, tz = '', win = '') => `
claim role
model Site {
  id        Int       @id
  tz        String    @zone ${tz}
  windows   Window[]  @keep
  deletedAt DateTime?
  @@gate(0)
  @@softDelete
  ${site}
}
model Window {
  id     Int     @id
  siteId Int?
  site   Site?   @relation(fields: [siteId], references: [id])
  tz     String? @zone ${tz}
  rule   String  @cron
  @@gate(0)
}
`
const MEMBERS = `allow(read, auth().role == 'member')`

test('a zone the app may not read is not taken for "no zone": the row runs in its own zone, or is left unbound with a warning', async () => {
  const wrong: string[] = []
  for (const [how, schema, path] of [
    ['the parent is refused by its read policy', RELATED('@@' + MEMBERS),    'site.tz'],
    ['the parent\'s zone column is withheld',    RELATED('', '@' + MEMBERS), 'site.tz'],
    ['the row\'s own zone column is withheld',   RELATED('', '@' + MEMBERS), 'tz'],
  ]) {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const t = await boot(schema, path, async sys => {
      await sys.site.create({ data: { id: 1, tz: 'Asia/Tokyo' } })
      await sys.window.create({ data: { id: 1, siteId: 1, tz: 'Asia/Tokyo', rule: '0 3 * * *' } })
    })
    const next   = t.next()[`${JOB}[1]`]
    const warned = warn.mock.calls.some(c => c.join(' ').includes(JOB))
    warn.mockRestore()
    jest.useRealTimers()
    // 03:00 in Tokyo is 18:00Z. 03:00Z is the server's clock.
    if (next !== '2026-06-01T18:00:00.000Z' && !(next === undefined && warned))
      wrong.push(`${how}: next fire ${next}, warned ${warned}`)
  }
  expect(wrong).toEqual([])
}, 15_000)

test('removing the parent that holds the zone leaves the live row on its own zone', async () => {
  const t = await boot(RELATED(''), 'site.tz', async sys => {
    await sys.site.create({ data: { id: 1, tz: 'Asia/Tokyo' } })
    await sys.window.create({ data: { id: 1, siteId: 1, rule: '0 3 * * *' } })
    await sys.window.create({ data: { id: 2, siteId: null, rule: '0 5 * * *' } })
  })
  expect(t.next()[`${JOB}[1]`]).toBe('2026-06-01T18:00:00.000Z')
  await t.sys.site.remove({ where: { id: 1 } })
  await settle()
  expect(await t.sys.window.count()).toBe(2)
  // The row that really has no zone is still on the server's clock.
  expect(await t.walk('2026-06-01T19:00:00Z')).toEqual([
    { at: '2026-06-01T05:00:00.000Z', row: 2, tenant: null },
    { at: '2026-06-01T18:00:00.000Z', row: 1, tenant: null },
  ])
}, 15_000)

test('removing the parent that names the tenant leaves the live row firing in that tenant', async () => {
  const t = await boot(`
tenancy { strategy row  column workspaceId  claim workspaceId }
model Site {
  id          Int       @id
  workspaceId String
  windows     Window[]  @keep
  deletedAt   DateTime?
  @@softDelete
}
model Window {
  id     Int    @id
  siteId Int
  site   Site   @relation(fields: [siteId], references: [id])
  tz     String @zone
  rule   String @cron
  @@tenant(via: site)
}
`, 'tz', async sys => {
    await sys.site.create({ data: { id: 1, workspaceId: 'acme' } })
    await sys.window.create({ data: { id: 1, siteId: 1, tz: 'UTC', rule: '0 3 * * *' } })
  })
  await t.sys.site.remove({ where: { id: 1 } })
  await settle()
  const [fire] = await t.walk('2026-06-01T04:00:00Z')
  // What the handler can read, as the queue runs it: the row it was fired for.
  const visible = await t.app.runAs(null, { tenant: fire.tenant }, () =>
    t.app.withDb((db: any) => db.window.findMany({ select: { id: true } })))
  expect({ ...fire, visible }).toEqual({ at: '2026-06-01T03:00:00.000Z', row: 1, tenant: 'acme', visible: [{ id: 1 }] })
}, 15_000)
})
