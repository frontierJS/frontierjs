// test/audit-provenance.test.ts — WHERE a write came from, on the audit row.
//
// The trail recorded who (`actorId`) and what (`model`, `recordId`, before/after)
// and nothing about the request that carried the write — no correlation id, no
// ip, no user agent, no tenant. So an app log line and the audit row from the
// same request could not be joined by anything, which is the join the whole of
// `$.log` exists to make possible from the other side.
//
// Asserted against a REAL Litestone client and a REAL app, because the seam is
// the crossing: junction hands litestone a closure over its own request store
// and litestone calls it when it builds an entry. Two unit tests, one on each
// side of that closure, both pass with it unwired.

import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join }   from 'path'

import { createClient } from '../../litestone/src/index.js'
import { createApp }    from '../src/core/app.ts'
import { collectMetrics } from '../src/transport/health.ts'
import { createService } from '../src/core/service.ts'
import { enterRequest } from '../src/core/context.ts'
import { bearerClaim, header } from '../src/core/bearer.ts'
import { fingerprint } from '@frontierjs/toolbelt/bearer'
import { auditDatabase } from './audit-trail-model.ts'

// The trail is a table in its own SQLite file, so this one needs a real path.
const SCHEMA = (dir: string) => `
  database main  { path ":memory:" }
  ${auditDatabase(dir)}
  model Order { id Int @id  status String  @@trail(audit)  @@gate(0) }
`

// fireLog defers one tick, so anything after one yield sees the row. There is no timer.
const tick = () => new Promise((r) => setImmediate(r))

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-audit-'))
  const db  = await createClient({ schema: SCHEMA(dir), resolveFrom: dir })
  const app = createApp({ db: db as never })
  app.services.register(createService({ name: 'orders', model: 'Order', db: db as never }))
  await app._startForTest()
  return {
    app, db, dir,
    rows: async () => {
      await tick()
      return (db as any).asSystem().auditTrail.findMany({})
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('an audit row says where the write came from', () => {

  test('it carries the correlation id of the request that caused it', async () => {
    const h = await harness()
    try {
      await h.app.service('orders').create({ id: 1, status: 'new' })
      const [row] = await h.rows()
      expect(typeof row.correlationId).toBe('string')
      expect(row.correlationId.length).toBeGreaterThan(0)
    } finally { h.cleanup() }
  })

  test('two requests write two ids — the id is not a constant', async () => {
    // The negative control. A hardcoded id passes the test above.
    const h = await harness()
    try {
      await h.app.service('orders').create({ id: 1, status: 'new' })
      await h.app.service('orders').create({ id: 2, status: 'new' })
      const rows = await h.rows()
      expect(rows).toHaveLength(2)
      expect(rows[0].correlationId).not.toBe(rows[1].correlationId)
    } finally { h.cleanup() }
  })

  test('`source` is the call, not a URL — one answer for both transports', async () => {
    // A socket frame has no URL and a job has no request at all, which is why
    // this stands where laravel-auditing puts `url`.
    const h = await harness()
    try {
      await h.app.service('orders').create({ id: 1, status: 'new' })
      const [row] = await h.rows()
      expect(row.source).toBe('orders.create')
      expect(row.origin).toBe('internal')
    } finally { h.cleanup() }
  })

  test('a write with NO request behind it answers nulls, not nothing', async () => {
    // A seed, a migration, a job outside a call. The columns stay present so a
    // reader never has to tell "absent" from "not applicable".
    const h = await harness()
    try {
      await (h.db as any).asSystem().order.create({ data: { id: 9, status: 'new' } })
      const [row] = await h.rows()
      expect(row.correlationId).toBeNull()
      expect(row.source).toBeNull()
      expect(row.ip).toBeNull()
      expect(row.tenant).toBeNull()
      // Still a real entry — the write is recorded, only its provenance is not.
      expect(row.operation).toBe('create')
      expect(row.model).toBe('Order')
    } finally { h.cleanup() }
  })

  test('the client ip and user agent ride along', async () => {
    // Entered the way a transport does. `client` is not a CallOptions key and
    // must not be: WHERE a request came from belongs to the request, so it is
    // stated once at the edge and propagates to every call inside it — which
    // is exactly what makes it reachable from an audit row three calls deep.
    const h = await harness()
    try {
      await enterRequest(
        { origin: 'http', caller: { ip: '10.1.2.3', userAgent: 'probe/1', headers: {} } },
        () => h.app.service('orders').create({ id: 1, status: 'new' }),
      )
      const [row] = await h.rows()
      expect(row.ip).toBe('10.1.2.3')
      expect(row.userAgent).toBe('probe/1')
      expect(row.origin).toBe('http')
    } finally { h.cleanup() }
  })

  test('a read inside a support episode is filed under the operator, once per row', async () => {
    // `Order` says nothing about reads, so outside the episode none is filed.
    // The episode id reaches litestone only down this closure (`FJS-D834`).
    const h = await harness()
    try {
      await (h.db as any).asSystem().order.create({ data: { id: 1, status: 'new' } })
      const person  = { id: 'sub-1', userType: 'user', authMethod: 'session' }
      const support = { operatorId: 'op-1', episodeId: 'ep-1', reason: 'ticket', endsAt: new Date(Date.now() + 60_000).toISOString() }
      const reads = async () => (await h.rows()).filter((r: any) => r.operation === 'read')

      await h.app.service('orders').get(1, { user: person } as never)
      await h.app.service('orders').find({}, { user: person } as never)
      expect(await reads()).toEqual([])

      await h.app.service('orders').get(1, { user: { ...person, support } } as never)
      const [row, ...rest] = await reads()
      expect(rest).toEqual([])
      expect(row).toMatchObject({ model: 'Order', recordId: '1', actorId: 'op-1', actorType: 'support', subjectId: 'sub-1', episodeId: 'ep-1', source: 'orders.get' })

      await h.app.service('orders').find({}, { user: { ...person, support } } as never)
      expect(await reads()).toHaveLength(2)
    } finally { h.cleanup() }
  })

  test('a filtered patch the policy refuses files one entry, though it counts before it reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fjs-audit-'))
    const db  = await createClient({ resolveFrom: dir, schema: `
      database main { path ":memory:" }
      ${auditDatabase(dir)}
      model Chart { id Int @id  status String  careId Int  @@trail(audit, reads: true)  @@gate(0)  @@allow(all, careId == auth().id) }
    ` })
    try {
      const sys = (db as any).asSystem()
      await sys.chart.create({ data: { id: 1, status: 'new', careId: 5 } })
      await tick()
      await sys.auditTrail.deleteMany({})
      const out     = (db as any).$setAuth({ id: 9 })
      const service = createService({ name: 'charts', model: 'Chart', db: out as never, allowBulk: true } as never)
      const app     = createApp({ db: out as never })
      app.services.register(service)
      await app._startForTest()
      const res: any = await app.service('charts').patch({ status: 'new' } as never, { status: 'x' })
      expect(res.data ?? res).toEqual([])
      await tick()
      const rows = await sys.auditTrail.findMany({})
      expect(rows.map((r: any) => `${r.operation} ${r.model}`)).toEqual(['denied Chart'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('a bearer\'s write names the GRANT, not nobody', async () => {
    // The end-to-end half of `FJS-D342`. A bearer principal carries no id, so
    // every guest write used to file under a caller with no name; the grant is
    // what a revocation can be investigated from, and it reaches the trail down
    // the same closure the operator does.
    //
    // A real app and a real resolver, because the claim is the CROSSING: the
    // resolver parks the row, `installLogContext` reads it off the call, and
    // litestone builds the entry from that. A unit test on either side passes
    // with the middle unwired.
    const dir = mkdtempSync(join(tmpdir(), 'fjs-audit-bearer-'))
    try {
      const db: any = await createClient({
        resolveFrom: dir,
        claims: ['cartOwner'],
        schema: `
          database main  { path ":memory:" }
          ${auditDatabase(dir)}
          model Grant { id Int @id @default(autoincrement())  cartId Int  tokenHash String @unique @guarded  @@gate(8) }
          model Note  { id Int @id @default(autoincrement())  cartId Int  body String
                        @@gate(0)
                        @@allow(create, cartId == auth().cartOwner)
                        @@allow(read,   cartId == auth().cartOwner)
                        @@trail(audit) }
        `,
      })
      const KEY = 'audit-test-key'
      await db.asSystem().grant.create({
        data: { cartId: 42, tokenHash: await fingerprint('tok', { key: KEY, purpose: 'grant.tokenHash' }) },
      })

      const app = createApp({
        db: db as never,
        principal: bearerClaim({
          from: header('x-cart-token'), model: 'grant', column: 'tokenHash',
          subject: 'cartId', key: KEY, claims: { cartOwner: 'cartId' },
        }),
      })
      app.services.register(createService({ name: 'notes', model: 'Note', db: db as never }))
      await app._startForTest()

      await enterRequest(
        { origin: 'http', headers: { 'x-cart-token': 'tok' }, caller: { headers: { 'x-cart-token': 'tok' } } } as never,
        () => app.service('notes').create({ cartId: 42, body: 'mine' }),
      )
      await tick()
      const [row] = await (db as any).asSystem().auditTrail.findMany({})

      expect(row.actorType).toBe('bearer')
      expect(row.actorId).toBe('1')     // the grant row, as the digits of its key
      expect(row.subjectId).toBe('42')  // what the grant was for
      // And the token is in none of it: what crossed was an id.
      expect(JSON.stringify(row)).not.toContain('tok')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('a nested call records the OUTER request — provenance is request-wide', async () => {
    // The reason `client` propagates at all: an audit hook three calls deep
    // needs the ip of the request that caused the write, and there is no other
    // route to it.
    const h = await harness()
    h.app.services.register(createService({
      name: 'checkout', methods: ['create'],
      async create(ctx: any) { await ctx.app.service('orders').create({ id: 7, status: 'new' }); return { ok: true } },
    } as never))
    try {
      await enterRequest(
        { origin: 'websocket', caller: { ip: '9.9.9.9', headers: {} } },
        () => h.app.service('checkout').create({}),
      )
      const [row] = await h.rows()
      expect(row.ip).toBe('9.9.9.9')
      expect(row.origin).toBe('websocket')
      // The SOURCE is the innermost call — which service actually wrote it —
      // while the request facts are the outermost. The two move at different
      // rates and that is the whole point of holding them in two stores.
      expect(row.source).toBe('orders.create')
    } finally { h.cleanup() }
  })

  test('a provider that throws costs the columns and not the write', async () => {
    // The audit row is a side effect of a write that already succeeded. A
    // provenance function that throws must not take the entry with it, and must
    // not take the WRITE with it either.
    const h = await harness()
    try {
      ;(h.db as any).$logContext(() => { throw new Error('boom') })
      const created = await h.app.service('orders').create({ id: 1, status: 'new' }) as { id: number }
      expect(created.id).toBe(1)
      const [row] = await h.rows()
      expect(row.operation).toBe('create')
      expect(row.correlationId).toBeNull()
    } finally { h.cleanup() }
  })

  test('the trail is counted, so a trail that STOPPED is visible on /metrics', async () => {
    // fireLog is fire-and-forget by design, so a broken trail warns once on
    // stderr and is then indistinguishable from an app doing no work. The
    // counters are what make the absence askable.
    const h = await harness()
    try {
      expect((h.db as any).$logStats().written).toBe(0)
      await h.app.service('orders').create({ id: 1, status: 'new' })
      await h.rows()
      const stats = (h.db as any).$logStats()
      expect(stats.written).toBeGreaterThan(0)
      expect(stats.dropped).toBe(0)
      expect(typeof stats.lastWrittenAt).toBe('string')
      // It is on /metrics through the app's own source registry, not a second
      // reader reaching into the client — `collectMetrics` is the body the
      // route calls, and the devtools console is its other reader.
      const metrics = collectMetrics(h.app as never, Date.now()) as any
      expect(metrics.audit?.written).toBe(stats.written)
    } finally { h.cleanup() }
  })

  test('a DROPPED write is counted and named', async () => {
    // The negative control for the counter above: `written` alone cannot tell a
    // quiet app from a broken trail, so the drop has to be counted separately
    // and has to carry WHY.
    //
    // Broken by dropping the trail table under the open client, so the write
    // fails inside the deferred, swallowed path rather than at the call.
    const h = await harness()
    try {
      await h.app.service('orders').create({ id: 1, status: 'new' })
      await h.rows()
      const before = (h.db as any).$logStats()
      expect(before.written).toBeGreaterThan(0)

      const raw = new Database(join(h.dir, 'audit.db'))
      raw.run('DROP TABLE audit_trail')
      raw.close()
      await h.app.service('orders').create({ id: 2, status: 'new' })
      await tick(); await tick()

      const stats = (h.db as any).$logStats()
      expect(stats.dropped).toBeGreaterThan(0)
      expect(typeof stats.lastError).toBe('string')
      expect(typeof stats.lastDroppedAt).toBe('string')
    } finally { h.cleanup() }
  })

  test('$logContext refuses a non-function rather than silently doing nothing', async () => {
    const h = await harness()
    try {
      expect(() => (h.db as any).$logContext('nope')).toThrow(/expected a function/)
    } finally { h.cleanup() }
  })
})
