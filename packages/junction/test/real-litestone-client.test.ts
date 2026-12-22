// test/real-litestone-client.test.ts
//
// Every other test in this suite builds services over a plain-object fake db.
// That is fast and it is also how the accessor-resolution fix shipped broken:
// a real Litestone client is a Proxy that THROWS on an unknown accessor
// ("posts" is not a table in this schema) instead of returning undefined, so
// probing candidate spellings in order aborted on the first miss. Against
// `{ post: {...} }` the loop worked perfectly; against every real client it
// never reached the second candidate.
//
// These tests use the workspace Litestone client so that class of assumption
// cannot pass again. Keep them here — they are the only place the two packages
// are exercised together.

import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient, parse, generateDDL, splitStatements } from '../../litestone/src/index.js'
import { createLogger } from '../src/core/logger.ts'
import { buildService } from '../src/core/service.ts'
import { gateAuth, autoValidate, liftReservedQuery, resetReservedQueryChecks, withLitestoneDb } from '../src/core/litestone.ts'
import { toFrameworkError } from '../src/core/errors.ts'
import { splitParams } from '@frontierjs/toolbelt/directives'
import type { ServiceContext } from '../src/core/context.ts'
import { createApp, createStubAuth } from '../index.ts'
import { createTestApp, request } from '../src/testing/index.ts'
import { $, setCallDb } from '../index.ts'

type AnyClient = Record<string, never> & {
  asSystem(): Record<string, { create(a: unknown): Promise<unknown> }>
}

async function mkDb(): Promise<AnyClient> {
  return await createClient({
    db: ':memory:',
    schema: `
      model Post {
        id        Int      @id
        title     String   @length(1, 20)
        body      String?
        createdAt DateTime @default(now())

        @@gate(0.4.4.5)
      }
    `,
  }) as unknown as AnyClient
}

function ctx(db: unknown, over: Record<string, unknown> = {}): ServiceContext {
  return setCallDb({
    service: 'posts', method: 'find', id: undefined, data: null,
    params: {}, query: {}, auth: {}, caller: {},
    locals: {}, app: {},
    ...over,
  } as unknown as ServiceContext, db)
}

describe('accessor resolution against a real Litestone client', () => {

  test.each([
    ['explicit singular', { name: 'posts', model: 'post'  }],
    ['plural spelling',   { name: 'posts', model: 'posts' }],
  ])('%s resolves to db.post', async (_label, def) => {
    const db = await mkDb()
    await db.asSystem().post!.create({ data: { id: 1, title: 'Hi' } })

    const out = await buildService(def).find(ctx(db)) as { data: unknown[] }
    expect(out.data).toHaveLength(1)
  })

  test('model omitted — the whole service file is createService({})', async () => {
    const db = await mkDb()
    await db.asSystem().post!.create({ data: { id: 1, title: 'Hi' } })

    // What the autoloader builds from services/posts.service.ts.
    const svc = buildService({ name: 'posts' })
    const out = await svc.find(ctx(db)) as { data: unknown[] }
    expect(out.data).toHaveLength(1)
  })

  test('an unresolvable name reports Junction\'s diagnostic, not a proxy TypeError', async () => {
    const db  = await mkDb()
    const svc = buildService({ name: 'widgets', model: 'widget' })
    const err = await svc.find(ctx(db, { service: 'widgets' })).catch((e: Error) => e) as Error

    expect(err.message).toContain("not found on db client")
    expect(err.message).toContain('PascalCase singular')
    // Object.keys() on the client proxy throws (duplicate ownKeys); the
    // diagnostic must survive that rather than be replaced by it.
    expect(err.message).not.toContain('ownKeys')
  })
})

describe('derived hooks against a real Litestone client', () => {

  test('@@gate(0.4.4.5) — anonymous read allowed, anonymous write rejected', async () => {
    const db = await mkDb()
    expect(() => gateAuth(undefined, 'read')(ctx(db))).not.toThrow()
    expect(() => gateAuth(undefined, 'create')(ctx(db))).toThrow('Authentication required')
  })

  test('field rules become 400s — @length(1, 20) enforced with no model named', async () => {
    const db  = await mkDb()
    const c   = ctx(db, { method: 'create', data: { title: 'x'.repeat(50) } })
    const err = await autoValidate(undefined, 'create')(c).catch((e: Error) => e) as Error

    expect(err.name).toBe('BadRequest')
    expect(err.message).toContain('title')
  })

  test('a valid payload passes validation', async () => {
    const db = await mkDb()
    const c  = ctx(db, { method: 'create', data: { title: 'Fine' } })
    await expect(autoValidate(undefined, 'create')(c)).resolves.toBeUndefined()
  })
})

// ─── The Data realm's per-call options, over the wire ─────────────────────────
//
// `@@hasTemplates` had no wire name at all: `parseDirectives`, `QueryDirectives`
// and the two wire builders each named a fixed set, and none of them named a
// template — so an app declaring the attribute had a template list screen it
// could not build over HTTP or from a browser (FJS-306). The same shape
// FJS-290 had just closed for soft delete.
//
// A fake db cannot grade any of this: it is the real client's filter that has
// to change, and its refusal that has to arrive as a 400.

describe('the template and soft-delete directives reach a real client', () => {

  async function tmplDb(): Promise<AnyClient> {
    const db = await createClient({
      db: ':memory:',
      schema: `model Quote {
        id    Int    @id
        title String
        @@hasTemplates
      }`,
    }) as unknown as AnyClient
    const t = (db as unknown as Record<string, { create(a: unknown): Promise<unknown> }>).quote!
    await t.create({ data: { id: 1, title: 'live' } })
    await t.create({ data: { id: 2, title: 'template', isTemplate: true } })
    return db
  }

  const quotes = () => buildService({ name: 'quotes', model: 'Quote' })

  test('the default read still hides templates', async () => {
    const out = await quotes().find(ctx(await tmplDb(), { service: 'quotes' })) as { data: { id: number }[] }
    expect(out.data.map(r => r.id)).toEqual([1])
  })

  test('$onlyTemplates and $withTemplates reach the WHERE clause', async () => {
    const db = await tmplDb()
    const only = await quotes().find(
      ctx(db, { service: 'quotes', directives: { onlyTemplates: true } })) as { data: { id: number }[] }
    expect(only.data.map(r => r.id)).toEqual([2])

    const both = await quotes().find(
      ctx(db, { service: 'quotes', directives: { withTemplates: true } })) as { data: { id: number }[] }
    expect(both.data.map(r => r.id)).toEqual([1, 2])
  })

  test('the same names travel as `$` params, which is what a browser sends', async () => {
    const db = await tmplDb()
    // What the bridge produces from `?$onlyTemplates=true`: the parse is
    // toolbelt's, and parseListQuery reads only its directives half.
    const out = await quotes().find(
      ctx(db, { service: 'quotes', ...splitParams({ $onlyTemplates: 'true' }) })) as { data: { id: number }[] }
    expect(out.data.map(r => r.id)).toEqual([2])
  })

  // A by-id write dropped the two flags the read had taken, so a template the
  // caller had just listed answered 404 to its own save and its own removal.
  test('a write by id reaches a template when it asks for templates, and not otherwise', async () => {
    const db = await tmplDb()
    const asks = { service: 'quotes', id: 2, ...splitParams({ $withTemplates: 'true' }) }

    const patched = await quotes().patch(ctx(db, { ...asks, method: 'patch', data: { title: 'edited' } })) as { title: string }
    expect(patched.title).toBe('edited')
    const updated = await quotes().update(ctx(db, { ...asks, method: 'update', data: { title: 'replaced' } })) as { title: string }
    expect(updated.title).toBe('replaced')

    const bare = await quotes().patch(ctx(db, { service: 'quotes', id: 2, method: 'patch', data: { title: 'x' } }))
      .catch((e: Error) => e) as Error & { status?: number }
    expect(bare.name).toBe('NotFound')
  })

  test('a remove by id reaches a template when it asks for templates', async () => {
    const db = await tmplDb()
    const removed = await quotes().remove(
      ctx(db, { service: 'quotes', id: 2, method: 'remove', ...splitParams({ $onlyTemplates: 'true' }) })) as { id: number }
    expect(removed.id).toBe(2)
    const left = await quotes().find(ctx(db, { service: 'quotes', directives: { withTemplates: true } })) as { data: { id: number }[] }
    expect(left.data.map(r => r.id)).toEqual([1])
  })

  test('a directive the model cannot satisfy is a 400, not a silent no-op', async () => {
    // FJS-293: this answered the live rows — the opposite of the question —
    // with nothing anywhere saying the flag had not applied.
    const db  = await mkDb()
    const err = await buildService({ name: 'posts', model: 'Post' })
      .find(ctx(db, { directives: { onlyDeleted: true } })).catch((e: Error) => e) as Error & { status?: number }

    expect(err.name).toBe('CapabilityNotDeclaredError')
    expect(err.status).toBe(400)
    expect(err.message).toContain('@@softDelete')
  })

  test('an unreadable $asOf is a 400 on a model with no window, and a readable one answers', async () => {
    // FJS-4790
    const db    = await mkDb()
    const posts = buildService({ name: 'posts', model: 'Post' })
    const err   = await posts.find(ctx(db, { directives: { asOf: 'garbage' } }))
      .catch((e: Error) => e) as Error

    expect(err.name).toBe('ValidationError')
    expect(toFrameworkError(err).status).toBe(400)
    expect(err.message).toContain('asOf')

    const all = await posts.find(ctx(db, {})) as { data: unknown[] }
    const at  = await posts.find(ctx(db, { directives: { asOf: '2020-01-01' } })) as { data: unknown[] }
    expect(at.data).toEqual(all.data)
  })
})

describe('$search answers the list envelope', () => {

  async function ftsDb(): Promise<AnyClient> {
    const db = await createClient({
      db: ':memory:',
      schema: `model Doc {
        id   Int    @id
        body String
        @@fts([body])
        @@label(body)
      }`,
    }) as unknown as AnyClient
    const t = (db as unknown as Record<string, { create(a: unknown): Promise<unknown> }>).doc!
    await t.create({ data: { id: 1, body: 'a blue widget' } })
    await t.create({ data: { id: 2, body: 'nothing here'  } })
    return db
  }

  // Three rows whose id order, rank order and body order all differ, so no
  // assertion below can pass by coincidence.
  async function rankedDb(): Promise<AnyClient> {
    const db = await createClient({
      db: ':memory:',
      schema: `model Doc {
        id   Int    @id
        body String
        @@fts([body])
        @@label(body)
      }`,
    }) as unknown as AnyClient
    const t = (db as unknown as Record<string, { create(a: unknown): Promise<unknown> }>).doc!
    await t.create({ data: { id: 1, body: 'm widget'                 } })
    await t.create({ data: { id: 2, body: 'z widget widget widget'   } })
    await t.create({ data: { id: 3, body: 'a widget widget'          } })
    return db
  }

  test('a match answers rows and a total', async () => {
    // It answered `{"limit":20,"offset":0}` — the branch destructured
    // `{ rows, total }` off the array `search()` returns, so a search that
    // matched came back empty with a 200.
    const out = await buildService({ name: 'docs', model: 'Doc' })
      .find(ctx(await ftsDb(), { service: 'docs', directives: { search: 'widget' } })) as
      { data: { id: number }[]; total: number }

    expect(out.data.map(r => r.id)).toEqual([1])
    expect(out.total).toBe(1)
  })

  test('$orderBy reaches the search and is HONORED, where relevance is the default', async () => {
    // FJS-1044. This branch built `args.orderBy` and handed it to
    // `table.search(query, args)`, whose destructure did not name the option —
    // so the key fell on the floor and the rows came back by BM25 rank under a
    // URL that said otherwise. A dead argument one package hands another, which
    // is why the assertion lives HERE: litestone's own test proves the verb,
    // and only this one proves the crossing.
    //
    // Asserted as a PAIR. Rank is still the default and is a different list, so
    // a boundary that ignored the directive fails the first and one that always
    // sorted fails the second.
    const svc = buildService({ name: 'docs', model: 'Doc' })

    const ordered = await svc.find(ctx(await rankedDb(), {
      service: 'docs', directives: { search: 'widget', orderBy: { body: 'asc' } },
    })) as { data: { id: number }[]; total: number }
    expect(ordered.data.map(r => r.id)).toEqual([3, 1, 2])
    expect(ordered.total).toBe(3)

    const ranked = await svc.find(ctx(await rankedDb(), {
      service: 'docs', directives: { search: 'widget' },
    })) as { data: { id: number }[] }
    expect(ranked.data.map(r => r.id)).toEqual([2, 3, 1])
  })

  test('a sort key the boundary refuses is refused through the search path too', async () => {
    // The guards on `search` were a hand copy of the generic wrapper's list and
    // `checkOrderBy` was not in it, so an unsortable key was a silent no-op
    // here where every other read refused it by name. A wrong sort returns the
    // RIGHT rows in the WRONG order, which nothing downstream can see.
    //
    // The NAME and not a status: `ValidationError` carries none, because
    // turning a thrown value into an HTTP status has exactly one owner and it
    // is the bridge (Invariant 4) — `toFrameworkError` maps by `err.name`. The
    // `@@fts` row below asserts a status because litestone stamps that one
    // itself, which is the difference rather than an inconsistency here.
    const err = await buildService({ name: 'docs', model: 'Doc' })
      .find(ctx(await rankedDb(), {
        service: 'docs', directives: { search: 'widget', orderBy: { nope: 'asc' } },
      })).catch((e: Error) => e) as Error

    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ValidationError')
    expect(err.message).toContain('nope')

    // The control one character away: the same call on a real column answers.
    const ok = await buildService({ name: 'docs', model: 'Doc' })
      .find(ctx(await rankedDb(), {
        service: 'docs', directives: { search: 'widget', orderBy: { body: 'asc' } },
      })) as { data: { id: number }[] }
    expect(ok.data.map(r => r.id)).toEqual([3, 1, 2])
  })

  // FJS-1440. `$search` reached FTS5's MATCH as written, so the ordinary text
  // of a search box was query syntax: each of these answered a 500 whose
  // message named a word of the search. Over HTTP, because the 500 and its
  // logged message were the defect, and against rows each term must FIND.
  test('what a person types is words over HTTP, never FTS5 syntax', async () => {
    const db = await createClient({
      db: ':memory:',
      schema: `model Box {
        id   Int    @id
        name String
        @@fts([name], tokenize: trigram)
        @@label(name)
      }`,
    }) as unknown as Record<string, { createMany(a: unknown): Promise<unknown> }>
    const names = ['mini-redis', 'c++ guide', 'someone@gmail.com', 'rust: the book', '(512) 555-1234', "o'brien"]
    await db.box!.createMany({ data: names.map((name, id) => ({ id, name })) })
    const app = await createTestApp({
      services: [buildService({ name: 'boxes', model: 'Box' })],
      hooks:    { around: { all: [withLitestoneDb(db as never)] } } as never,
    })
    for (const [typed, want] of [
      ['mini-redis', 'mini-redis'], ['c++', 'c++ guide'], ['gmail.com', 'someone@gmail.com'],
      ['rust:', 'rust: the book'], ['(512) 555-1234', '(512) 555-1234'], ["o'brien", "o'brien"],
    ]) {
      const res = await request(app).get('/boxes').query({ $search: typed })
      expect(res.status, typed).toBe(200)
      expect((res.body as { data: { name: string }[] }).data.map(r => r.name), typed).toEqual([want])
    }
  })

  test('a model with no @@fts refuses with a 400, not a 500', async () => {
    // FJS-292. The message always named the fix; the STATUS said the server
    // had broken about a request it understood.
    const err = await buildService({ name: 'posts', model: 'Post' })
      .find(ctx(await mkDb(), { directives: { search: 'x' } })).catch((e: Error) => e) as Error & { status?: number }

    expect(err.name).toBe('CapabilityNotDeclaredError')
    expect(err.status).toBe(400)
    expect(err.message).toContain('@@fts')
  })
})

// ─── @transient — validated, then lifted off the payload ─────────────────────
//
// The wire-only field, declared instead of conventional (`FJS-D23`). Two halves
// have to hold together and only a real client can show it: the value is
// validated by the model's own rules like any other field, and it is GONE from
// ctx.data by the time the write happens — because litestone refuses a
// transient key by name, so a service passing ctx.data on whole would fail the
// write rather than the field.

async function mkChannelDb(): Promise<AnyClient> {
  return await createClient({
    db: ':memory:',
    schema: `
      model Channel {
        id     Int     @id
        name   String  @length(1, 20)
        secret String? @transient @length(4, 64)
      }
    `,
  }) as unknown as AnyClient
}

describe('@transient', () => {

  test('is lifted onto ctx.transients and leaves the payload', async () => {
    const db = await mkChannelDb()
    const c  = ctx(db, { method: 'create', data: { id: 1, name: 'ops', secret: 'hunter2' }, transients: {} })

    await autoValidate('channel', 'create')(c)

    expect(c.transients.secret).toBe('hunter2')
    expect('secret' in (c.data as Record<string, unknown>)).toBe(false)
    expect((c.data as Record<string, unknown>).name).toBe('ops')
  })

  test('and what is left writes cleanly through the real client', async () => {
    // The half a fake db cannot show: a transient key reaching litestone throws.
    const db = await mkChannelDb()
    const c  = ctx(db, { method: 'create', data: { id: 1, name: 'ops', secret: 'hunter2' }, transients: {} })

    await autoValidate('channel', 'create')(c)
    const row = await db.asSystem().channel!.create({ data: c.data as Record<string, unknown> })
    expect((row as { name: string }).name).toBe('ops')

    await expect(db.asSystem().channel!.create({ data: { id: 2, name: 'x', secret: 'hunter2' } }))
      .rejects.toThrow(/is @transient/)
  })

  test('is validated before it is lifted — the rules in the schema are the rules', async () => {
    const db = await mkChannelDb()
    const c  = ctx(db, { method: 'create', data: { id: 1, name: 'ops', secret: 'no' }, transients: {} })

    await expect(autoValidate('channel', 'create')(c)).rejects.toThrow(/secret/i)
  })

  test('a bulk write carrying one is refused by name, never silently dropped', async () => {
    const db = await mkChannelDb()
    const c  = ctx(db, {
      method: 'create',
      data:   [{ id: 1, name: 'a' }, { id: 2, name: 'b', secret: 'hunter2' }],
      transients: {},
    })

    await expect(autoValidate('channel', 'create')(c)).rejects.toThrow(/'secret'/)
    await expect(autoValidate('channel', 'create')(c)).rejects.toThrow(/@transient/)
  })

  test('a model declaring none leaves ctx.transients empty', async () => {
    const db = await mkDb()
    const c  = ctx(db, { method: 'create', data: { id: 1, title: 'Hi' }, transients: {} })

    await autoValidate('post', 'create')(c)
    expect(c.transients).toEqual({})
  })
})


describe('@version survives autoValidate — the patch schema is the UPDATE schema', () => {

  // Litestone's PROPERTY SET is mode-dependent, not just its required[]:
  // `@version` is emitted for update and omitted for create. Junction derived
  // one create-mode document and compiled the patch validator from it, so the
  // version a caller sent was stripped as an unknown key — and the Data
  // boundary then refused the write for not carrying one. The whole feature was
  // unusable through a service, and every existing test called svc.patch()
  // directly, where no hook runs.

  async function mkDocDb(): Promise<AnyClient> {
    return await createClient({
      db: ':memory:',
      schema: `
        model Doc {
          id    Int    @id
          title String
          ver   Int    @version
        }
      `,
    }) as unknown as AnyClient
  }

  test('the version a caller sends reaches ctx.data', async () => {
    const db = await mkDocDb()
    const c  = ctx(db, { service: 'docs', method: 'patch', id: 1, data: { title: 'z', ver: 1 }, transients: {} })

    await autoValidate('doc', 'patch')(c)
    expect((c.data as Record<string, unknown>).ver).toBe(1)
  })

  test('and a patch through the service lands, then conflicts on a stale one', async () => {
    const db  = await mkDocDb()
    await db.asSystem().doc!.create({ data: { id: 1, title: 'a' } })

    const svc = buildService({ name: 'docs', model: 'Doc' }) as never as
      { patch(c: ServiceContext): Promise<Record<string, unknown>> }

    const first = ctx(db, { service: 'docs', method: 'patch', id: 1, data: { title: 'b', ver: 1 }, transients: {} })
    await autoValidate('doc', 'patch')(first)
    expect((await svc.patch(first)).ver).toBe(2)

    // The second editor still holds version 1. Without the fix this was a 400
    // about a missing version rather than a 409 about a moved row, which is a
    // different sentence and a different thing to do next.
    const stale = ctx(db, { service: 'docs', method: 'patch', id: 1, data: { title: 'c', ver: 1 }, transients: {} })
    await autoValidate('doc', 'patch')(stale)
    await expect(svc.patch(stale)).rejects.toThrow(/ver/)
  })

  test('and the id is still stripped — a patch must not rewrite the primary key', async () => {
    // The trap in fixing this: the UPDATE document also carries `@id`, which
    // the create one omits. Litestone writes what it is given — `update({ where:
    // { id: 1 }, data: { id: 99 } })` moves the row and answers 99 — so taking
    // the whole update document would have let any caller rewrite a primary key
    // through a PATCH. Only the version crosses.
    const db = await mkDocDb()
    await db.asSystem().doc!.create({ data: { id: 1, title: 'a' } })

    const c = ctx(db, { service: 'docs', method: 'patch', id: 1, data: { id: 99, title: 'b', ver: 1 }, transients: {} })
    await autoValidate('doc', 'patch')(c)
    expect((c.data as Record<string, unknown>).id).toBeUndefined()
    expect((c.data as Record<string, unknown>).ver).toBe(1)

    const svc = buildService({ name: 'docs', model: 'Doc' }) as never as
      { patch(c: ServiceContext): Promise<Record<string, unknown>> }
    expect((await svc.patch(c)).id).toBe(1)
  })

  // What the browser is left holding. `retryable` says a retry is a strategy and
  // the status says a conflict happened; neither can say WHICH revisions
  // disagreed, and a screen offering *reload* against *overwrite* needs both
  // numbers. They travel on `data`, which the error boundary carries — asserted
  // here against a real thrown VersionConflictError rather than a constructed
  // one, because the question is whether the payload survives the boundary.
  test('the losing editor is told which two revisions disagreed', async () => {
    const db  = await mkDocDb()
    await db.asSystem().doc!.create({ data: { id: 1, title: 'a' } })

    const svc = buildService({ name: 'docs', model: 'Doc' }) as never as
      { patch(c: ServiceContext): Promise<Record<string, unknown>> }

    const first = ctx(db, { service: 'docs', method: 'patch', id: 1, data: { title: 'b', ver: 1 }, transients: {} })
    await autoValidate('doc', 'patch')(first)
    await svc.patch(first)

    const stale = ctx(db, { service: 'docs', method: 'patch', id: 1, data: { title: 'c', ver: 1 }, transients: {} })
    await autoValidate('doc', 'patch')(stale)

    const thrown = await svc.patch(stale).then(() => null, (e: unknown) => e)
    const fe     = toFrameworkError(thrown)

    expect(fe.status).toBe(409)
    expect(fe.retryable).toBe(true)
    expect(fe.data).toEqual({ model: 'Doc', field: 'ver', expected: 1, actual: 2 })
    // And on the wire, not merely on the instance.
    expect(fe.toJSON()).toMatchObject({ status: 409, data: { expected: 1, actual: 2 } })
  })

  test('create still omits it — a caller does not choose the first version', async () => {
    const db = await mkDocDb()
    const c  = ctx(db, { service: 'docs', method: 'create', data: { id: 2, title: 'a', ver: 99 }, transients: {} })

    await autoValidate('doc', 'create')(c)
    expect((c.data as Record<string, unknown>).ver).toBeUndefined()
  })
})

describe('reservedQuery — a reserved key that is also a column', () => {
  test('is refused by name on first use', async () => {
    // Asked of the real client, because this is exactly the shape a fake hides:
    // `$checkWhere` is what knows the model's columns, and a plain-object db
    // has no opinion at all — the check would no-op and the collision ship.
    //
    // Refused rather than resolved: a reservation that shadows a column stops
    // that column filtering with nothing saying so, which is the silent 200
    // autoFilter exists to turn into a 400.
    resetReservedQueryChecks()
    const db = await mkDb()
    const c  = ctx(db, { service: 'posts', query: { title: 'x' } })

    expect(() => liftReservedQuery(c, 'posts', ['title']))
      .toThrow(/reserves 'title'.*is a column on post/s)
  })

  test('a name the model does not have is reserved and lifted', async () => {
    resetReservedQueryChecks()
    const db = await mkDb()
    const c  = ctx(db, { service: 'posts', query: { workspace_id: 'ws_7', title: 'x' } })

    liftReservedQuery(c, 'posts', ['workspace_id'])

    expect(c.reserved).toEqual({ workspace_id: 'ws_7' })
    expect(c.query).toEqual({ title: 'x' })
  })

  test('the column check runs once per service, not once per call', async () => {
    // It costs a $checkWhere round trip, and a reservation cannot change
    // between calls — it is fixed at construction.
    resetReservedQueryChecks()
    const db = await mkDb()
    let asked = 0
    const spy = new Proxy(db as object, {
      get(target, prop, recv) {
        if (prop === '$checkWhere') {
          asked++
          return Reflect.get(target, prop, recv)
        }
        return Reflect.get(target, prop, recv)
      },
    })

    for (let i = 0; i < 3; i++)
      liftReservedQuery(ctx(spy, { service: 'posts', query: { workspace_id: 'w' } }), 'posts', ['workspace_id'])

    expect(asked).toBe(1)
  })
})

// ─── releasing a @unique value a soft-deleted row still holds ─────────────────
//
// `SoftDeletedUniqueError` is a 409 telling a caller their value is held by a
// row they cannot see, and litestone's documented way out is to move the value
// aside: `update({ …, withDeleted: true })`. Every READ passed `$withDeleted`
// through and no WRITE did, so the escape hatch the refusal points at was
// unreachable through a service — a soft-deleted row's reference could never be
// freed by any request an app could make (`FJS-523`).
//
// `remove` is deliberately not covered: against an already-deleted row the only
// remaining action is to stop keeping it, which is a hard delete, and giving
// `DELETE ?$withDeleted=true` that meaning is a decision rather than a
// passthrough. Asserted below as still refused, so making it work is a
// deliberate change and not a side effect.

async function mkSoftDb(): Promise<AnyClient> {
  return await createClient({
    db: ':memory:',
    schema: `
      // No @@gate: what is under test is a directive, and a gated model would
      // refuse these writes at level 0 for a reason that has nothing to do with
      // it. The accessor tests above keep the gated model.
      model Doc {
        id        Int       @id
        code      String    @unique
        title     String?
        deletedAt DateTime?

        @@softDelete
      }
    `,
  }) as unknown as AnyClient
}

describe('$withDeleted on a write', () => {
  const svc = () => buildService({ name: 'docs', model: 'doc' })

  const seedDeleted = async () => {
    const db = await mkSoftDb()
    const t  = (db as unknown as { asSystem(): Record<string, {
      create(a: unknown): Promise<unknown>, remove(a: unknown): Promise<unknown> }> }).asSystem().doc!
    await t.create({ data: { id: 1, code: 'X', title: 'first' } })
    await t.remove({ where: { id: 1 } })
    return db
  }

  test('the deleted row is out of an ordinary read and its code is still taken', async () => {
    const db = await seedDeleted()
    const out = await svc().find(ctx(db, { service: 'docs' })) as { data: unknown[] }
    expect(out.data).toHaveLength(0)

    const err = await svc().create(ctx(db, {
      service: 'docs', method: 'create', data: { id: 2, code: 'X' },
    })).catch((e: Error) => e) as Error
    expect(toFrameworkError(err).status).toBe(409)
  })

  test('a patch by id cannot reach it without the directive', async () => {
    const db  = await seedDeleted()
    const err = await svc().patch(ctx(db, {
      service: 'docs', method: 'patch', id: 1, data: { title: 'nope' },
    })).catch((e: Error) => e) as Error
    expect(toFrameworkError(err).status).toBe(404)
  })

  test('…and does with it, which is what frees the value', async () => {
    const db  = await seedDeleted()
    const row = await svc().patch(ctx(db, {
      service: 'docs', method: 'patch', id: 1,
      data: { code: 'X-archived' }, directives: { withDeleted: true },
    })) as { code: string }
    expect(row.code).toBe('X-archived')

    // The slot is free now, which is the whole point of the exercise.
    const made = await svc().create(ctx(db, {
      service: 'docs', method: 'create', data: { id: 2, code: 'X' },
    })) as { code: string }
    expect(made.code).toBe('X')
  })

  test('update by id honors it the same way', async () => {
    const db  = await seedDeleted()
    const row = await svc().update(ctx(db, {
      service: 'docs', method: 'update', id: 1,
      data: { code: 'X-2', title: 'moved' }, directives: { withDeleted: true },
    })) as { code: string }
    expect(row.code).toBe('X-2')
  })

  test('the row stays deleted — moving a value is not a restore', async () => {
    const db = await seedDeleted()
    await svc().patch(ctx(db, {
      service: 'docs', method: 'patch', id: 1,
      data: { code: 'X-archived' }, directives: { withDeleted: true },
    }))
    const out = await svc().find(ctx(db, { service: 'docs' })) as { data: unknown[] }
    expect(out.data).toHaveLength(0)
  })

  // `softDelete:` on a service is the Junction-side OVERRIDE, for a model whose
  // schema does not declare `@@softDelete`; by default the adapter trusts
  // litestone and its own filter never runs. Both halves have to lift together
  // or the directive works on one kind of service and not the other, so the
  // override is exercised here rather than left to the default path above.
  test('the override path lifts too, and still refuses the column itself', async () => {
    const over = buildService({ name: 'docs', model: 'doc', softDelete: 'deletedAt' } as never)

    const db  = await seedDeleted()
    const err = await over.patch(ctx(db, {
      service: 'docs', method: 'patch', id: 1, data: { deletedAt: null },
    })).catch((e: Error) => e) as Error
    expect(err.message).toContain('use remove()')

    const blind = await over.patch(ctx(db, {
      service: 'docs', method: 'patch', id: 1, data: { title: 'nope' },
    })).catch((e: Error) => e) as Error
    expect(toFrameworkError(blind).status).toBe(404)

    const row = await over.patch(ctx(db, {
      service: 'docs', method: 'patch', id: 1,
      data: { code: 'X-archived' }, directives: { withDeleted: true },
    })) as { code: string }
    expect(row.code).toBe('X-archived')
  })

  // `remove` is the one write the directive does not lift, and the change here
  // is what it says rather than what it does. It refused before too — with a
  // 404 about a row that is plainly there, which reads as the row being gone.
  test('remove refuses the directive by NAME, not by 404ing about the row', async () => {
    const db  = await seedDeleted()
    const err = await svc().remove(ctx(db, {
      service: 'docs', method: 'remove', id: 1, directives: { withDeleted: true },
    })).catch((e: Error) => e) as Error

    expect(toFrameworkError(err).status).toBe(400)
    expect(err.message).toContain('$withDeleted is not honored on remove')
    // The way out is named, or the refusal is a dead end.
    expect(err.message).toContain('PATCH')
  })

  test('…and it is graded on the request, so a LIVE row refuses identically', async () => {
    // Grading it on the row's state would make one request succeed or refuse
    // depending on data the caller cannot see.
    const db = await mkSoftDb()
    await (db as unknown as { asSystem(): Record<string, { create(a: unknown): Promise<unknown> }> })
      .asSystem().doc!.create({ data: { id: 1, code: 'X' } })

    const err = await svc().remove(ctx(db, {
      service: 'docs', method: 'remove', id: 1, directives: { withDeleted: true },
    })).catch((e: Error) => e) as Error
    expect(toFrameworkError(err).status).toBe(400)

    // …and the row is untouched: a refusal that half-wrote would be worse.
    const out = await svc().find(ctx(db, { service: 'docs' })) as { data: unknown[] }
    expect(out.data).toHaveLength(1)
  })

  test('a bulk remove refuses it too — same reason, same sentence', async () => {
    const bulk = buildService({ name: 'docs', model: 'doc', allowBulk: true } as never)
    const db   = await seedDeleted()
    const err  = await bulk.remove(ctx(db, {
      service: 'docs', method: 'remove', query: { code: 'X' }, directives: { withDeleted: true },
    })).catch((e: Error) => e) as Error
    expect(toFrameworkError(err).status).toBe(400)
    expect(err.message).toContain('$withDeleted is not honored on remove')
  })

  test('an ordinary remove is untouched, and so is a model that hides nothing', async () => {
    const db = await seedDeleted()
    await (db as unknown as { asSystem(): Record<string, { create(a: unknown): Promise<unknown> }> })
      .asSystem().doc!.create({ data: { id: 2, code: 'Y' } })
    await svc().remove(ctx(db, { service: 'docs', method: 'remove', id: 2 }))
    expect(((await svc().find(ctx(db, { service: 'docs' }))) as { data: unknown[] }).data).toHaveLength(0)

    // On a model with no @@softDelete the directive changes nothing, so there
    // is nothing to decline: remove is already the hard delete it asks about.
    const plain = await createClient({
      db: ':memory:',
      schema: 'model Note { id Int @id  body String }',
    }) as unknown as AnyClient
    const notes = buildService({ name: 'notes', model: 'note' })
    await (plain as unknown as { asSystem(): Record<string, { create(a: unknown): Promise<unknown> }> })
      .asSystem().note!.create({ data: { id: 1, body: 'b' } })
    await notes.remove(ctx(plain, {
      service: 'notes', method: 'remove', id: 1, directives: { withDeleted: true },
    }))
    expect(((await notes.find(ctx(plain, { service: 'notes' }))) as { data: unknown[] }).data).toHaveLength(0)
  })
})

// FJS-1584 — a by-id restore is the Undo a screen offers, so it answers what
// remove answers: the row, or a 404. It answered litestone's array.
describe('restore by id', () => {
  const svc = () => buildService({ name: 'docs', model: 'doc' })

  test('answers the row it brought back, and a read sees it again', async () => {
    const db = await mkSoftDb()
    await (db as unknown as { asSystem(): Record<string, { create(a: unknown): Promise<unknown>, remove(a: unknown): Promise<unknown> }> })
      .asSystem().doc!.create({ data: { id: 1, code: 'X' } })
    await svc().remove(ctx(db, { service: 'docs', method: 'remove', id: 1 }))

    const row = await svc().restore!(ctx(db, { service: 'docs', method: 'restore', id: 1 })) as { id: number, deletedAt: unknown }
    expect(Array.isArray(row)).toBe(false)
    expect(row).toMatchObject({ id: 1, deletedAt: null })
    expect(((await svc().find(ctx(db, { service: 'docs' }))) as { data: unknown[] }).data).toHaveLength(1)
  })

  test('a row that is not deleted is a 404, not a 200 with nothing in it', async () => {
    const db = await mkSoftDb()
    await (db as unknown as { asSystem(): Record<string, { create(a: unknown): Promise<unknown> }> })
      .asSystem().doc!.create({ data: { id: 1, code: 'X' } })
    for (const id of [1, 99]) {
      const err = await svc().restore!(ctx(db, { service: 'docs', method: 'restore', id })).catch((e: Error) => e) as Error
      expect(toFrameworkError(err).status).toBe(404)
    }
  })
})

// ─── A write key that is a PATH, and the two boundaries it has to cross ──────
//
// `{ 'settings.commute': { source } }` is not supported and never was. What
// made it worth a crossing test is that BOTH boundaries dropped it in silence
// and each was right about the case it was written for: junction's validator
// builds its output from the declared fields, so an undeclared key is simply
// not copied (mass-assignment protection), and litestone's `writeData` strips
// an unknown key for the same reason. The request was a 200 that changed
// nothing, with no throw, no warning and no `errors` array (FJS-658).
//
// The fix is one refusal at the Data boundary and a carry at the API one, and
// neither half can be graded alone: with litestone fixed and junction still
// stripping, every HTTP and WS caller keeps the silence. This is the only test
// that can see that, which is the whole reason it is in this file.
describe('a dot-path write key crosses autoValidate and is refused by the Data boundary', () => {

  async function docDb(): Promise<AnyClient> {
    return await createClient({
      db: ':memory:',
      schema: `
        type Commute { source String? }
        type Settings {
          commute Json? @type(Commute)
          theme   String
        }

        model Account {
          id       Int    @id
          name     String
          settings Json   @type(Settings)
          @@gate(0.0.0.0)
        }
      `,
    }) as unknown as AnyClient
  }

  // The half that was junction's. Before the fix `ctx.data` came out of
  // autoValidate as `{ name: 'a' }` and the path was gone.
  test('autoValidate carries the key rather than stripping it', async () => {
    const db = await docDb()
    const c  = ctx(db, { method: 'patch', data: { name: 'a', 'settings.commute': { source: 'bus' } } })
    await autoValidate('account', 'patch')(c)
    expect(Object.keys(c.data as object)).toContain('settings.commute')
  })

  // The half that was litestone's, reached through the layer above it.
  test('and the write then refuses it by name, naming the column', async () => {
    const db: any = await docDb()
    await db.asSystem().account.create({ data: { id: 1, name: 'a', settings: { commute: { source: 'x' }, theme: 'dark' } } })

    const c = ctx(db, { method: 'patch', data: { 'settings.commute': { source: 'bus' } } })
    await autoValidate('account', 'patch')(c)

    const err: any = await db.asSystem().account
      .update({ where: { id: 1 }, data: c.data })
      .then(() => null, (e: Error) => e)

    expect(err).toBeTruthy()
    expect(err.errors?.[0]?.message).toMatch(/reads as a path into "settings"/)
    // And it lands as a 400 rather than a 500, so a form marks the box —
    // through the error boundary, which adopts the class's own `errors` array
    // ahead of its `data`, so the sentence arrives under the field.
    const mapped: any = toFrameworkError(err)
    expect(mapped.status).toBe(400)
    // The class's own `errors` array is adopted as the payload, so the sentence
    // arrives keyed by the field and lands under the box rather than in a banner.
    expect(mapped.errors?.[0]?.path).toEqual(['settings.commute'])
  })

  // The control. A key with nothing behind it must not be CARRIED — a fix that
  // carried every unknown key would have traded a silent no-op for mass
  // assignment. It is refused rather than stripped since FJS-889: the head
  // names no column, so no schema change short of adding one makes it mean
  // anything, and a 200 that dropped it was the silent write loss.
  test('a key whose head is not a field is refused, naming both', async () => {
    const db = await docDb()
    const c  = ctx(db, { method: 'patch', data: { name: 'a', 'nosuch.deep': 1, alsoUnknown: 2 } })
    await expect(autoValidate('account', 'patch')(c))
      .rejects.toThrow(/nosuch\.deep.*alsoUnknown|alsoUnknown.*nosuch\.deep/s)
  })

  // …and the pair, so the refusal above is not just "it refuses everything".
  test('a payload of nothing but declared fields is untouched', async () => {
    const db = await docDb()
    const c  = ctx(db, { method: 'patch', data: { name: 'a' } })
    await autoValidate('account', 'patch')(c)
    expect(Object.keys(c.data as object).sort()).toEqual(['name'])
  })

  test('an ordinary whole-document write is unaffected end to end', async () => {
    const db: any = await docDb()
    await db.asSystem().account.create({ data: { id: 1, name: 'a', settings: { commute: { source: 'x' }, theme: 'dark' } } })

    const c = ctx(db, { method: 'patch', data: { settings: { commute: { source: 'bus' }, theme: 'dark' } } })
    await autoValidate('account', 'patch')(c)
    const row: any = await db.asSystem().account.update({ where: { id: 1 }, data: c.data })
    expect(row.settings).toEqual({ commute: { source: 'bus' }, theme: 'dark' })
  })
})

// ─── $merge crosses the transport untouched ─────────────────────────────────
//
// The operator is litestone's, and the question this file exists for is whether
// the layer above lets it through. `autoValidate` builds its output from the
// declared fields and validates a Json column's value as a whole — so a payload
// carrying `{ $merge: … }` could plausibly have been stripped (FJS-658's shape)
// or rejected as a document missing its required keys. Measured: neither. It is
// passed through and litestone owns the grading, which is what keeps one owner
// for what a document must look like.
describe('a $merge payload reaches the Data boundary and is graded there', () => {
  async function mergeDb(): Promise<AnyClient> {
    return await createClient({
      db: ':memory:',
      schema: `
        type Settings { theme String  count Int? }
        model Account {
          id  Int  @id
          doc Json @default("{}")
          typ Json @type(Settings)
          @@gate(0.0.0.0)
        }
      `,
    }) as unknown as AnyClient
  }

  test('an undescribed column merges through the pipeline', async () => {
    const db: any = await mergeDb()
    await db.asSystem().account.create({ data: { id: 1, doc: { a: 1 }, typ: { theme: 'd' } } })

    const c = ctx(db, { method: 'patch', data: { doc: { $merge: { b: 2 } } } })
    await autoValidate('account', 'patch')(c)
    const row: any = await db.asSystem().account.update({ where: { id: 1 }, data: c.data })
    expect(row.doc).toEqual({ a: 1, b: 2 })
  })

  test('a described column is graded, and the refusal lands as a 400 under the field', async () => {
    const db: any = await mergeDb()
    await db.asSystem().account.create({ data: { id: 1, typ: { theme: 'd' } } })

    const c = ctx(db, { method: 'patch', data: { typ: { $merge: { theme: null } } } })
    await autoValidate('account', 'patch')(c)

    const err: any = await db.asSystem().account
      .update({ where: { id: 1 }, data: c.data })
      .then(() => null, (e: Error) => e)

    const mapped: any = toFrameworkError(err)
    expect(mapped.status).toBe(400)
    // The path points at the SUB-KEY, not the column — which is what a form
    // needs to mark the right box once a typed column renders as a fieldset.
    expect(mapped.errors?.[0]?.path).toEqual(['typ', 'theme'])
    expect(mapped.errors?.[0]?.message).toMatch(/null would delete 'theme'/)
  })
})

describe('a hook that hands a derived verb the system client', () => {
  // A service that grades a caller itself and reads for them as system — orion's
  // administrator reading somebody else's runs — puts `asSystem()` on
  // `$.db`. The derived `find` probed it with `typeof $setAuth`, which a
  // system client answers by throwing.
  test('the derived find reads through it, and the same find without the hook is the policy', async () => {
    const db: any = await createClient({ db: ':memory:', claims: [], schema: `
      model Note {
        id      Int    @id @default(autoincrement())
        ownerId String
        @@allow(read, ownerId == auth().id)
      }` })
    await db.asSystem().note.create({ data: { ownerId: 'u2' } })
    const app = createApp({ db, auth: createStubAuth({ users: [{ id: 'u1', role: 'member' }] }) })
    let lift = false
    app.services.register(buildService({
      name: 'notes', model: 'Note',
      hooks: { before: { find: [(ctx: ServiceContext) => { if (lift) setCallDb(ctx, ($.db as any).asSystem()) }] } },
    }))
    await app._startForTest()

    const asU1 = () => app.runAs('u1', () => app.service('notes').find({}))
    const rows = (v: any) => Array.isArray(v) ? v : v.data
    expect(rows(await asU1())).toHaveLength(0)
    lift = true
    expect(rows(await asU1())).toHaveLength(1)
  })
})

// FJS-1796: an app over a file that is not its schema's starts and answers
// health, so the start says so. Warned rather than refused: a fresh deploy
// starts before its first `db push`.
describe('start over a database that is not the schema\'s', () => {
  const schema = `
    model Workspace { id Int @id; name String; plan String }
    model Page { id Int @id; title String }
  `

  async function started(db: unknown) {
    const entries: Array<{ level: string; message: string }> = []
    const app = createApp({
      db,
      config: { port: 0 },
      logger: createLogger({ level: 'debug', writers: [(e) => entries.push(e as never)] }),
    } as never)
    await app.start()
    await app.stop()
    return entries.filter(e => e.level === 'warn' && /does not hold this app's schema/.test(e.message))
  }

  test('warns by model for a missing table and a missing column', async () => {
    const file = `${mkdtempSync(join(tmpdir(), 'jn-gaps-'))}/other.db`
    const other = new Database(file)
    other.run('CREATE TABLE workspace (id INTEGER PRIMARY KEY, name TEXT NOT NULL)')
    other.close()

    const warned = await started(await createClient({ schema, db: file }))
    expect(warned).toHaveLength(1)
    expect(warned[0].message).toContain(`Workspace: table 'workspace' lacks plan`)
    expect(warned[0].message).toContain(`Page: no table 'page'`)
  })

  test('says nothing over a database built from the schema', async () => {
    const db: any = await createClient({ schema, db: ':memory:' })
    for (const stmt of splitStatements((generateDDL as (s: unknown, o: unknown) => string)(parse(schema).schema, { foreignKeys: true }))) db.$rawDbs.main.run(stmt)
    expect(await started(db)).toHaveLength(0)
  })
})

// ─── A bulk create is one transaction with a savepoint per row ────────────────
//
// One commit for the request, not one per row (IDEAS/speed-and-footprint.md), and
// partial success kept: a row that fails rolls back alone, announcements included.

describe('bulk create: one transaction, a savepoint per row', () => {
  const items = buildService({ name: 'items', model: 'item', allowBulk: true } as never)
  async function mkItems(): Promise<any> {
    return await createClient({ db: ':memory:', schema: `model Item { id Int @id; name String @length(1, 10) }` })
  }
  const bulk = (db: any, data: unknown[]) =>
    items.create(ctx(db.asSystem(), { service: 'items', method: 'create', data })) as Promise<{ data: unknown[]; errors: unknown[] }>

  test('a row that fails is reported and the rows around it land', async () => {
    const db = await mkItems()
    const out = await bulk(db, [{ id: 1, name: 'a' }, { id: 2, name: 'far too long a name' }, { id: 3, name: 'c' }])
    expect(out.data).toHaveLength(2)
    expect(out.errors).toHaveLength(1)
    expect(await db.asSystem().item.count()).toBe(2)
  })

  test('only the rows that landed are announced', async () => {
    const db = await mkItems()
    const events: unknown[] = []
    db.$tapEvents((e: { event: string; result: { id: number } }) => { if (e.event === 'create') events.push(e.result.id) })
    await bulk(db, [{ id: 1, name: 'a' }, { id: 1, name: 'dup' }, { id: 2, name: 'b' }])
    await new Promise(r => setTimeout(r, 0))
    expect(events).toEqual([1, 2])
  })

  test('another writer waits for the batch rather than landing between its rows', async () => {
    const db = await mkItems()
    const order: string[] = []
    db.$tapEvents((e: { event: string; result: { id: number } }) => { if (e.event === 'create') order.push(e.result.id >= 100 ? 'other' : 'bulk') })
    await Promise.all([
      bulk(db, Array.from({ length: 20 }, (_, i) => ({ id: i + 1, name: 'n' + i }))),
      (async () => { await Promise.resolve(); await db.asSystem().item.create({ data: { id: 100, name: 'other' } }) })(),
    ])
    await new Promise(r => setTimeout(r, 0))
    const at = order.indexOf('other')
    expect(at === 0 || at === order.length - 1).toBe(true)
  })
})
