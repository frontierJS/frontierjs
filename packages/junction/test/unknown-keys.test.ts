// test/unknown-keys.test.ts
//
// A key that names nothing.
//
// `autoValidate` copies the declared properties out of a payload and drops the
// rest, which is mass-assignment protection and is right about most of what it
// drops: `id` on a create, `createdAt`, a `@guarded` column. A client that
// fetches a row, edits one field and PUTs the whole thing back sends all three,
// and refusing them would break every such caller.
//
// It is wrong about the other kind. `{ title, titel: 'typo' }` answered 201
// with the typo gone and nothing said — a write the caller believes happened,
// which is the same harm `FJS-658` named for a dotted key and fixed in the
// other direction.
//
// The two are separated by ONE fact and it is derivable: does the key name a
// field the model declares. `createdAt` does. `titel` does not, and no schema
// change short of adding the column can make it. The set comes off `$schema`
// rather than the generated documents, because `createdAt` and `updatedAt` are
// in NO mode create/update/read emits — measured — so a document-derived set
// would refuse the commonest legitimate echo there is.
//
// Every refusal below is PAIRED with the acceptance of a key that IS a column
// and is dropped in silence (`FJS-351`): a mechanism that refused both would
// look identical from the refused side.

import { describe, test, expect } from 'bun:test'
import { createClient }           from '../../litestone/src/index.js'
import { createApp }              from '../src/core/app.ts'
import { createService }          from '../src/core/service.ts'
import { unknownKeys }            from '../src/core/litestone.ts'

const SCHEMA = `
  type PayOrder { reference String  amount Int @gte(1) }
  type Address  { zip String  city String }
  type Contact  { email String  first String }
  type Start    { key String  contact Contact  property Address?  stops Address[] }

  model Post {
    id        Int      @id
    title     String
    body      String?
    settings  Json?
    secret    String?  @guarded
    draft     String?  @transient
    createdAt DateTime @default(now())
    updatedAt DateTime @updatedAt
    @@gate(0)
  }
`

async function mkApp() {
  const db  = await createClient({ db: ':memory:', schema: SCHEMA })
  const app = createApp({ db: db as never })
  app.services.register(createService({
    name: 'posts', model: 'Post', db: db as never,
    methods: ['find', 'get', 'create', 'update', 'patch',
      { method: 'pay', input: 'PayOrder' }, { method: 'start', input: 'Start' }],
    async pay(ctx: any)   { ctx.dispatch = false; return { got: ctx.data } },
    async start(ctx: any) { ctx.dispatch = false; return { got: ctx.data } },
  } as never))
  await app._startForTest()
  return { app, db }
}

const call = (app: any, method: string, id: unknown, data: unknown) =>
  app.service('posts').call(method, id, data as never)

// ─── the derivation ───────────────────────────────────────────────────────

describe('unknownKeys', () => {
  const fields = new Set(['title', 'settings'])

  test('a key that names a field is not unknown', () => {
    expect(unknownKeys({ title: 'x' }, fields)).toEqual([])
  })

  test('a key that names nothing is', () => {
    expect(unknownKeys({ titel: 'x' }, fields)).toEqual(['titel'])
  })

  test('a dotted key is graded on its HEAD — FJS-658 carries it, the Data boundary answers it', () => {
    expect(unknownKeys({ 'settings.commute': 1 }, fields)).toEqual([])
    expect(unknownKeys({ 'nosuch.deep':      1 }, fields)).toEqual(['nosuch.deep'])
  })

  test('the derivation itself grades against whatever set it is handed', () => {
    // The fail-open for a model this cannot see lives in checkUnknownKeys, not
    // here — asserted below as `a service with no model refuses nothing`.
    expect(unknownKeys({ anything: 1 }, new Set())).toEqual(['anything'])
  })

  test('a non-object is not a payload', () => {
    expect(unknownKeys(null, fields)).toEqual([])
    expect(unknownKeys([{ titel: 1 }], fields)).toEqual([])
  })
})

// ─── the refusal, each paired with an acceptance ──────────────────────────

describe('a key that names nothing is refused', () => {

  test('a typo on create is a 400 naming it', async () => {
    const { app } = await mkApp()
    expect(call(app, 'create', null, { title: 'a', titel: 'x' }))
      .rejects.toThrow(/titel: is not a field of Post/)
  })

  test('…and the same request without it is a 201', async () => {
    const { app } = await mkApp()
    const row = await call(app, 'create', null, { title: 'a' }) as any
    expect(row.title).toBe('a')
  })

  test('a column the caller MAY NOT WRITE is still stripped in silence', async () => {
    // The pair that makes the refusal meaningful. `id` on a create and
    // `createdAt` are both real columns and both absent from every document
    // the generator emits — a client that fetched a row, edited one field and
    // PUT the whole thing back sends them on every write.
    const { app } = await mkApp()
    const row = await call(app, 'create', null,
      { title: 'a', id: 99, createdAt: '2020-01-01T00:00:00Z' }) as any
    expect(row.title).toBe('a')
    expect(row.id).not.toBe(99)
  })

  test('…but a @guarded column is never an echo, so naming one is refused (FJS-1970)', async () => {
    // A @guarded column is never read, so a client cannot have fetched it.
    const { app } = await mkApp()
    expect(call(app, 'create', null, { title: 'a', secret: 'shh' }))
      .rejects.toThrow(/secret: is @guarded on Post/)
  })

  test('a @guarded column a before hook supplied is told to move to validated:, not to leave it out (FJS-1449)', async () => {
    const db  = await createClient({ db: ':memory:', schema: SCHEMA })
    const app = createApp({ db: db as never })
    app.services.register(createService({
      name: 'posts', model: 'Post', db: db as never, methods: ['create'],
      hooks: { before: { create: [(ctx: any) => { ctx.data = { ...ctx.data, secret: 'digest' }; ctx.system.add('secret') }] } },
    } as never))
    await app._startForTest()
    await expect(call(app, 'create', null, { title: 'a' })).rejects.toThrow(/secret: is @guarded on Post.*validated:/)
  })

  test('a @transient key is accepted — it is a declared field', async () => {
    // And it is the escape the refusal names, so this is what makes that
    // sentence true rather than advice.
    const { app } = await mkApp()
    const row = await call(app, 'create', null, { title: 'b', draft: 'd' }) as any
    expect(row.title).toBe('b')
  })

  test('a dotted key into a declared field is carried, per FJS-658', async () => {
    const { app } = await mkApp()
    const made = await call(app, 'create', null, { title: 'c' }) as any
    // Refused by the Data boundary in ITS words, never by this — the point of
    // FJS-658 is that the sentence names the column's type, which only
    // litestone knows.
    await call(app, 'patch', made.id, { 'settings.commute': 1 }).catch(() => {})
    expect(call(app, 'patch', made.id, { 'nosuch.deep': 1 }))
      .rejects.toThrow(/nosuch\.deep: is not a field of Post/)
  })

  test('a declared input type refuses in its own words', async () => {
    const { app } = await mkApp()
    expect(call(app, 'pay', null, { reference: 'r', amount: 1, amont: 2 }))
      .rejects.toThrow(/amont: is not a field of type PayOrder/)
  })

  test('…and accepts exactly what the type declares', async () => {
    const { app } = await mkApp()
    const out = await call(app, 'pay', null, { reference: 'r', amount: 1 }) as any
    expect(out.got).toEqual({ reference: 'r', amount: 1 })
  })

  // A nested type is as much the app's statement of what a caller may send as
  // the top level: a method spreading `...contact` into a model otherwise lets
  // a stranger set every column the type left out (FJS-2075).
  const start = { key: 'k', contact: { email: 'a@b.co', first: 'a' }, stops: [] }

  test('a nested type refuses a key it does not declare, by its path', async () => {
    const { app } = await mkApp()
    await expect(call(app, 'start', null, { ...start, contact: { ...start.contact, stage: 'won' } }))
      .rejects.toThrow(/contact\.stage: is not a field of type Contact/)
    await expect(call(app, 'start', null, { ...start, property: { zip: '1', city: 'c', turfSqft: 9 } }))
      .rejects.toThrow(/property\.turfSqft: is not a field of type Address/)
    await expect(call(app, 'start', null, { ...start, stops: [{ zip: '1', city: 'c' }, { zip: '2', city: 'c', x: 1 }] }))
      .rejects.toThrow(/stops\.1\.x: is not a field of type Address/)
  })

  test('a dotted key is graded against the nested type it reaches into', async () => {
    const { app } = await mkApp()
    await expect(call(app, 'start', null, { ...start, 'contact.stage': 'won' }))
      .rejects.toThrow(/contact\.stage: is not a field of type Contact/)
  })

  test('…and a nested value holding only declared keys is accepted', async () => {
    const { app } = await mkApp()
    const body = { ...start, property: { zip: '1', city: 'c' }, stops: [{ zip: '2', city: 'd' }] }
    const out  = await call(app, 'start', null, body) as any
    expect(out.got).toEqual(body)
  })

  test('a bulk write PARTITIONS rather than failing wholesale', async () => {
    // Per row for the same reason every other row error is: one typo in row
    // ninety must not cost the other ninety-nine.
    const db  = await createClient({ db: ':memory:', schema: SCHEMA })
    const app = createApp({ db: db as never })
    app.services.register(createService({
      name: 'posts', model: 'Post', db: db as never, allowBulk: true,
    } as never))
    await app._startForTest()

    const out = await app.service('posts').call('create', null,
      [{ title: 'ok' }, { title: 'bad', titel: 'x' }] as never) as any
    expect(out.data).toHaveLength(1)
    expect(out.errors).toHaveLength(1)
    expect(out.errors[0].error.message).toMatch(/titel/)
  })

  test('a service with no model refuses nothing — the set is empty and it fails OPEN', async () => {
    const db  = await createClient({ db: ':memory:', schema: SCHEMA })
    const app = createApp({ db: db as never })
    const seen: unknown[] = []
    app.services.register(createService({
      name: 'reports',
      methods: ['run'],
      async run(ctx: any) { seen.push(ctx.data); ctx.dispatch = false; return { ok: true } },
    } as never))
    await app._startForTest()

    await app.service('reports').call('run', null, { anything: 1 } as never)
    expect(seen[0]).toEqual({ anything: 1 })
  })
})

// ─── who the refusal speaks to (FJS-2082) ────────────────────────────────

// The way to accept a key is advice for the app's author. The caller of a
// public gate is a stranger who cannot edit the schema, so the refusal names
// the key and the shape and the way out goes to the server log.
describe('the refusal does not hand the caller the author\'s advice', () => {
  const refusal = async (fn: () => Promise<unknown>): Promise<string> => {
    try { await fn() } catch (e) { return String((e as Error).message) + JSON.stringify((e as { fields?: unknown }).fields ?? (e as { details?: unknown }).details ?? '') }
    throw new Error('expected a refusal')
  }
  const warns = async (fn: () => Promise<unknown>): Promise<string[]> => {
    const seen: string[] = []
    const was = console.warn
    console.warn = (...a: unknown[]) => { seen.push(a.join(' ')) }
    try { await fn() } finally { console.warn = was }
    return seen
  }

  test('an input: type says which key, not how to accept it', async () => {
    const { app } = await mkApp()
    const text = await refusal(() => call(app, 'pay', null, { reference: 'r', amount: 1, amont: 2 }))
    expect(text).toContain('amont')
    expect(text).not.toMatch(/Add it to|in the seed|should accept/)
  })

  test('a nested type likewise', async () => {
    const { app } = await mkApp()
    const body = { key: 'k', contact: { email: 'a@b.co', first: 'a', stage: 'won' }, stops: [] }
    const text = await refusal(() => call(app, 'start', null, body))
    expect(text).toContain('contact.stage')
    expect(text).not.toMatch(/Add it to|in the seed|should accept/)
  })

  test('a model write likewise', async () => {
    const { app } = await mkApp()
    const text = await refusal(() => call(app, 'create', null, { title: 'a', titel: 'x' }))
    expect(text).not.toMatch(/Declare it|@transient/)
  })

  test('the author reads it in the log, naming the schema file', async () => {
    const { app } = await mkApp()
    const out = await warns(() => call(app, 'pay', null, { reference: 'r', amount: 1, amont: 2 }).catch(() => {}))
    expect(out.join('\n')).toMatch(/type PayOrder.*db\/schema\.lite/)
  })

  // A create whose body is not the row (FJS-4237: `{ specId }`, from which a
  // before hook derives a required column) is not answered by @transient,
  // so the log names the declared input that replaces autoValidate too.
  test('a model write names both ways out: @transient and an input: on the verb', async () => {
    const { app } = await mkApp()
    const out = (await warns(() => call(app, 'create', null, { title: 'a', titel: 'x' }).catch(() => {}))).join('\n')
    expect(out).toMatch(/@transient/)
    expect(out).toMatch(/\{ method: 'create', input: /)
  })

  // FJS-4354: a body that names only model columns and leaves out one a
  // handler computes (`path, line` in, the anchor column out) is refused for
  // the missing column, not an unknown key — and said nothing to the author.
  test('a required column left out of an own create names the input: on the verb', async () => {
    const db  = await createClient({ db: ':memory:', schema: SCHEMA })
    const app = createApp({ db: db as never })
    app.services.register(createService({
      name: 'posts', model: 'Post', db: db as never,
      async create(ctx: any) { return ctx.db.post.create({ data: { ...ctx.data, title: 'computed' } }) },
    } as never))
    await app._startForTest()
    const out = (await warns(() => call(app, 'create', null, { body: 'x' }).catch(() => {}))).join('\n')
    expect(out).toMatch(/Post requires\. title:/)
    expect(out).toMatch(/\{ method: 'create', input: /)
  })

  test('…and a plain create missing one says nothing: the caller left it out', async () => {
    const { app } = await mkApp()
    expect(await warns(() => call(app, 'create', null, { body: 'x' }).catch(() => {}))).toEqual([])
  })

  test('…once per shape, so a stranger cannot flood the log', async () => {
    const { app } = await mkApp()
    const out = await warns(async () => {
      for (let i = 0; i < 5; i++) await call(app, 'pay', null, { reference: 'r', amount: 1, ['k' + i]: 2 }).catch(() => {})
    })
    expect(out.length).toBe(1)
  })
})

// ─── a per-viewer field travels under its namespace (`FJS-3571`) ──────────

describe('@scoped / @edge — the namespace is the field the client sends', () => {
  const EDGE = `
    model User { id Int @id; name String; @@auth }
    model Note { id Int @id; body String; readAt DateTime? @scoped; @@gate(0) }
  `
  async function edgeApp() {
    const db  = await createClient({ db: ':memory:', schema: EDGE })
    const app = createApp({ db: db as never })
    app.services.register(createService({
      name: 'notes', model: 'Note', db: db as never, methods: ['find', 'get', 'create', 'update', 'patch'],
    } as never))
    await app._startForTest()
    const ann = await (db as any).asSystem().user.create({ data: { name: 'Ann' } })
    return { app, ann }
  }

  test('the namespace is accepted and the host column name is not', async () => {
    const { app, ann } = await edgeApp()
    const note = await app.service('notes').call('create', null, { body: 'x' } as never) as { id: number }
    const as = { user: { id: ann.id } } as never
    await app.service('notes').call('update', note.id, { mine: { readAt: '2026-01-01T00:00:00.000Z' } } as never, as)
    const read = await app.service('notes').call('get', note.id, null as never, as) as any
    expect(read.mine.readAt).toBe('2026-01-01T00:00:00.000Z')
    const unread = (q: unknown) => app.service('notes').find(q as never, as).then((r: any) => (r.data ?? r) as { id: number }[])
    expect(await unread({ mine: { readAt: null } })).toEqual([])
    expect((await unread({ mine: { readAt: { not: null } } })).map(r => r.id)).toEqual([note.id])
    expect(call2(app, note.id, { readAt: 'x' }, as)).rejects.toThrow(/readAt: is not a field of Note/)
  })

  test('a write of the namespace with no viewer is a 401, not a 500 (FJS-3641)', async () => {
    const { app } = await edgeApp()
    const note = await app.service('notes').call('create', null, { body: 'x' } as never) as { id: number }
    const err = await call2(app, note.id, { mine: { readAt: '2026-01-01T00:00:00.000Z' } }, undefined).catch((e: unknown) => e) as { status?: number }
    expect(err).toBeInstanceOf(Error)
    expect(err.status).toBe(401)
  })

  const call2 = (app: any, id: number, data: unknown, as: unknown) =>
    app.service('notes').call('update', id, data as never, as as never)
})
