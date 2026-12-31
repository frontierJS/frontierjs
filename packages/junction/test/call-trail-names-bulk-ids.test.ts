// A bulk call is one row in the call trail, naming the ids it wrote and what it set.
import { test, expect } from 'bun:test'
import { createClient }  from '../../litestone/src/index.js'
import { createApp }     from '../src/core/app.ts'
import { createService } from '../src/core/service.ts'
import { auditPlugin }   from '../src/plugins/audit/index.ts'

const SCHEMA = `
model AuditEvent {
  id           String    @id @default(uuid())
  actorId      String?
  actorType    String
  onBehalfOfId String?
  action       String
  subjectType  String
  subjectId    String
  diff         Json?
  createdAt    DateTime  @default(now())
  @@gate(0)
}
model Server {
  id     Int     @id
  state  String
  token  String? @encrypted
  pass   String? @hashed
  note   String? @guarded
  owner  String? @personal
  draft  String? @opaque
  tag    String? @unique
  @@gate(0)
}
`

async function make(service: Record<string, unknown> = {}) {
  const db  = await createClient({ db: ':memory:', schema: SCHEMA, encryptionKey: 'a'.repeat(64) }) as any
  const app = createApp({ db: db as never, logLevel: 'silent' })
  app.services.register(createService({
    name: 'servers', model: 'Server', methods: ['create', 'patch', 'remove'], allowBulk: true, ...service,
  } as never))
  app.configure(auditPlugin({ model: 'AuditEvent' }))
  await app._startForTest()
  const servers = app.service('servers') as any
  for (const id of [1, 2]) await servers.create({ id, state: 'up' })
  const rows = async () => (await db.asSystem().auditEvent.findMany({ orderBy: { createdAt: 'asc' } }))
    .filter((r: any) => r.subjectId === 'bulk' || r.subjectId === 'unknown')
  return { db, servers, rows }
}

test('a bulk patch and a bulk remove each file one row naming the ids', async () => {
  const t = await make()
  await t.servers.patch({ state: 'up' }, { state: 'down' })
  await t.servers.remove({ state: 'down' })
  const rows = await t.rows()
  expect(rows.map((r: any) => [r.action, r.subjectId, r.diff])).toEqual([
    ['servers.patch',  'bulk', { count: 2, ids: [1, 2], set: { state: 'down' } }],
    ['servers.remove', 'bulk', { count: 2, ids: [1, 2] }],
  ])
})

test('what a bulk patch set is redacted as a single write is', async () => {
  const t = await make()
  await t.servers.patch({ state: 'up' }, { token: 'tok-1', pass: 'pw-1', owner: 'o-1', draft: 'd-1' })
  const [row] = await t.rows()
  expect(row.diff.count).toBe(2)
  expect(row.diff.set).toMatchObject({ token: '[redacted]', pass: '[redacted]', owner: '[personal]' })
  expect(row.diff.set.draft).toStartWith('[opaque:')
  expect(JSON.stringify(row)).not.toMatch(/tok-1|pw-1|o-1|d-1/)
})

test('a bulk patch matching nothing says zero', async () => {
  const t = await make()
  await t.servers.patch({ state: 'gone' }, { state: 'down' })
  expect((await t.rows())[0].diff).toEqual({ count: 0, ids: [], set: { state: 'down' } })
})

test('past the cap the ids are cut and the count is exact', async () => {
  const t = await make({ bulkMax: 2000 })
  for (let id = 3; id <= 1005; id++) await t.db.asSystem().server.create({ data: { id, state: 'up' } })
  await t.servers.patch({ state: 'up' }, { state: 'down' })
  const [row] = await t.rows()
  expect(row.diff.count).toBe(1005)
  expect(row.diff.ids).toHaveLength(1000)
})

test('a row that failed is not named', async () => {
  const t = await make()
  // The second row collides with the first on the unique column.
  await t.servers.patch({ state: 'up' }, { tag: 'one' })
  expect((await t.rows())[0].diff).toEqual({ count: 1, ids: [1], set: { tag: 'one' } })
})

test('a transactional bulk call that fails files no ids', async () => {
  const t = await make({ transactional: true })
  await expect(t.servers.patch({ state: 'up' }, { tag: 'one' })).rejects.toThrow('none were written')
  expect(await t.rows()).toEqual([])
  expect(await t.db.asSystem().server.count({ where: { tag: 'one' } })).toBe(0)
})

test('a bulk create names what it made', async () => {
  const t = await make()
  await t.servers.create([{ id: 3, state: 'up' }, { id: 4, state: 'up' }])
  expect((await t.rows())[0].diff).toEqual({ count: 2, ids: [3, 4] })
})

test('a patch by id still files the before and after', async () => {
  const t = await make()
  await t.servers.patch(1, { state: 'down' })
  const row = (await t.db.asSystem().auditEvent.findMany({ where: { action: 'servers.patch' } }))[0]
  expect(row.subjectId).toBe('1')
  expect(row.diff).toEqual({ state: { before: 'up', after: 'down' } })
})
