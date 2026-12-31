import { test, expect, afterEach } from 'bun:test'
import { createApp, createService } from '../index.ts'
import { createClient } from '../../litestone/src/index.js'

const running: Array<{ stop(): Promise<unknown> }> = []
afterEach(async () => { for (const app of running.splice(0)) await app.stop() })

const SCHEMA = `
  model Note {
    id        Int       @id @default(autoincrement())
    body      String
    ownerId   String?
    deletedAt DateTime?
    @@softDelete
    @@gate(4.4.4.4)
    @@allow(all, ownerId == auth().id)
  }`

const session = (id: string) => ({
  id, role: 'member', userType: 'user', authMethod: 'session' as const,
  verifiedAt: 'x', activatedAt: 'x',
})

async function make() {
  const db = await createClient({ db: ':memory:', schema: SCHEMA }) as any
  const app = createApp({ db, logLevel: 'silent' })
  app.services.register(createService({ name: 'notes', model: 'note', methods: ['find', 'get', 'create', 'patch', 'remove', 'restore'] }))
  const theirs = await db.asSystem().note.create({ data: { body: 'theirs', ownerId: '2' } })
  await app._startForTest()
  running.push(app)
  return { app, db, theirs, notes: app.service('notes') }
}

const bodies = (result: unknown) => (result as { data: Array<{ body: string }> }).data.map(r => r.body)

test('every bypass method runs as the caller it is given, and sees only their rows', async () => {
  const { notes } = await make()
  const as = { user: session('1') }
  const made = await notes._create({ body: 'x', ownerId: '1' }, as) as { id: number }
  expect(bodies(await notes._find({}, as))).toEqual(['x'])
  expect(await notes._get(made.id, as)).toMatchObject({ body: 'x' })
  expect(await notes._patch(made.id, { body: 'y' }, as)).toMatchObject({ body: 'y' })
  await notes._remove(made.id, as)
  expect(bodies(await notes._find({}, as))).toEqual([])
  await notes._restore(made.id, as)
  expect(bodies(await notes._find({}, as))).toEqual(['y'])
})

test('every bypass method inside a call inherits that call\'s user', async () => {
  const { app, notes } = await make()
  const seen: unknown[] = []
  app.services.register(createService({
    name: 'other',
    find: async () => {
      const made = await notes._create({ body: 'x', ownerId: '1' }) as { id: number }
      seen.push(bodies(await notes._find()))
      seen.push(((await notes._get(made.id)) as { body: string }).body)
      seen.push(((await notes._patch(made.id, { body: 'y' })) as { body: string }).body)
      await notes._remove(made.id)
      await notes._restore(made.id)
      seen.push(bodies(await notes._find()))
      return []
    },
  }))
  await app.service('other').find({}, { user: session('1') })
  expect(seen).toEqual([['x'], 'x', 'y', ['y']])
})

test('a bypass method outside any call is refused by the gate as a stranger is', async () => {
  const { db, theirs, notes } = await make()
  await expect(notes._create({ body: 'x' })).rejects.toThrow(/access|denied|auth|permission|level/i)
  await expect(notes._find()).rejects.toThrow(/access|denied|auth|permission|level/i)
  await expect(notes._get(theirs.id)).rejects.toThrow()
  await expect(notes._patch(theirs.id, { body: 'z' })).rejects.toThrow()
  await expect(notes._remove(theirs.id)).rejects.toThrow()
  await expect(notes._restore(theirs.id)).rejects.toThrow()
  expect((await db.asSystem().note.findMany()).map((r: any) => r.body)).toEqual(['theirs'])
})

test('a bypass method cannot reach a row the caller\'s policy hides', async () => {
  const { db, theirs, notes } = await make()
  const as = { user: session('1') }
  await expect(notes._get(theirs.id, as)).rejects.toThrow()
  await expect(notes._patch(theirs.id, { body: 'z' }, as)).rejects.toThrow()
  await expect(notes._remove(theirs.id, as)).rejects.toThrow()
  expect((await db.asSystem().note.findMany()).map((r: any) => r.body)).toEqual(['theirs'])
})

test('a bypass method resolves the tenant database as a call does', async () => {
  const asked: string[] = []
  const db = await createClient({ db: ':memory:', schema: 'model Note { id Int @id @default(autoincrement())\n body String }' }) as any
  const app = createApp({
    logLevel: 'silent',
    tenants: { get: async (id: string) => { asked.push(id); return db } } as any,
  })
  app.services.register(createService({ name: 'notes', model: 'note' }))
  await app._startForTest()
  running.push(app)
  await app.service('notes')._create({ body: 'x' }, { locals: { tenantId: 'acme' } })
  expect(bodies(await app.service('notes')._find({}, { locals: { tenantId: 'acme' } }))).toEqual(['x'])
  expect(asked).toEqual(['acme', 'acme'])
  await expect(app.service('notes')._find()).rejects.toThrow(/No tenant/)
})

test('_find from a before hook of another call runs', async () => {
  const { app, notes } = await make()
  let found: unknown = 'not run'
  app.services.register(createService({
    name: 'other',
    find: async () => [],
    hooks: { before: { find: [async () => { found = bodies(await notes._find()) }] } },
  }))
  await app.service('other').find({}, { user: session('2') })
  expect(found).toEqual(['theirs'])
})

test('withDb around a bypass method keeps the principal', async () => {
  const { app, notes } = await make()
  let found: unknown = 'not run'
  app.services.register(createService({
    name: 'other',
    find: async () => { found = bodies(await app.withDb(() => notes._find())); return [] },
  }))
  await app.service('other').find({}, { user: session('2') })
  expect(found).toEqual(['theirs'])
})
