// test/audit-directives-vectors.test.ts — the Directives spine entry's vectors
// that the implementation answers wrongly today (Fable audit run 4.2).
//
// The draft entry (`IDEAS/specifications.md` 14, with 15 folded in) gives every
// directive a VALUE grammar the table never had: a count is decimal digits, a
// flag is `true`/`1`/`false`/`0`, a text directive is read from the raw text a
// caller sent and never from the typed value the filter parser made of it. The
// table today reads `Number()`, `truthy()` and a two-way ternary, and SQLite is
// the parser of last resort — so `?$limit=1.5` is a 500, `?$withDeleted=1` is
// false on every real wire, and `?$select=` answers rows with no columns.
//
// Each `test.failing` asserts the FIXED behavior and so fails today; drop
// `.failing` when the fix lands. The two controls pass now and stay: they are
// the refusal of an unknown `$`-name (`FJS-D237`), which is the shape every row
// below asks a malformed VALUE to take.

import { describe, test, expect, beforeAll } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createClient }  from '../../litestone/src/index.js'
import { createApp }     from '../src/core/app.ts'
import { createService } from '../src/core/service.ts'
import { bridge }        from '../src/transport/bridge.ts'
import { parseListQuery } from '../src/core/litestone.ts'
import { normalizeOrderBy, normalizeSelect, parsePopulate } from '@frontierjs/toolbelt/query'
import { orderByPair }   from '@frontierjs/toolbelt/directives'
import { request }       from '../src/testing/index.ts'
import type { ServiceContext } from '../src/core/context.ts'

type Row = { id: number, title: string, status: string }
type AnyClient = Record<string, any>

const SCHEMA = `
  model Post {
    id        Int       @id
    title     String
    name      String?
    status    String
    deletedAt DateTime?

    @@softDelete
    @@gate(0.4.4.5)
  }
`

async function appWith() {
  const db  = await createClient({ db: ':memory:', schema: SCHEMA }) as unknown as AnyClient
  const sys = db.asSystem()
  await sys.post.create({ data: { id: 1, title: 'b', status: 'live' } })
  await sys.post.create({ data: { id: 2, title: 'c', status: 'live' } })
  await sys.post.create({ data: { id: 3, title: 'a', status: 'draft' } })
  await sys.post.remove({ where: { id: 3 } })

  const app = createApp({
    db: db as never,
    config: { port: 0 },
  })
  app.services.register(createService({ name: 'posts', model: 'Post' } as never))
  return app
}

const ids  = (body: unknown) => ((body as { data: Row[] }).data).map(r => r.id)
const text = (body: unknown) => String((body as { detail?: string })?.detail ?? '')

describe('a directive VALUE the grammar does not admit is refused by name, as an unknown NAME is', () => {

  test('control: an unknown $-name is refused by name over HTTP', async () => {
    const res = await request(await appWith()).get('/posts?$limit=5&$nope=1')
    expect(res.status).toBe(400)
    expect(text(res.body)).toContain('$nope')
    expect((res.body as { errors: { parameter: string }[] }).errors.map(e => e.parameter)).toEqual(['$nope'])
  })

  test('control: an unknown $-name is refused by name on the internal path', () => {
    expect(() => bridge.internal('posts', 'find', null, { query: { $nope: 1 } }))
      .toThrow(/\$nope/)
  })

  test('a fractional count is a 400 naming $limit, not a 500 from SQLite', async () => {
    const res = await request(await appWith()).get('/posts?$limit=1.5')
    expect(res.status).toBe(400)
    expect(text(res.body)).toContain('$limit')
  })

  test('a count is decimal digits: true, [] and 0x10 are each refused rather than read as 1, 0 and 16', async () => {
    const app = await appWith()
    for (const value of ['true', '[]', '0x10', '1e2', 'lots']) {
      const res = await request(app).get(`/posts?$limit=${value}`)
      expect(res.status).toBe(400)
      expect(text(res.body)).toContain('$limit')
    }
  })

  test('a directive is single-valued: a repeated or list-spelled $limit is refused, not dropped to the default', async () => {
    const app = await appWith()
    for (const qs of ['$limit=5&$limit=6', '$limit[]=5']) {
      const res = await request(app).get(`/posts?${qs}`)
      expect(res.status).toBe(400)
      expect(text(res.body)).toContain('$limit')
    }
    expect(() => bridge.internal('posts', 'find', null, { query: { $limit: [5, 6] } }))
      .toThrow(/\$limit/)
  })

  test('a numeric-looking $after is text and reaches the cursor check, which refuses it by name', async () => {
    const res = await request(await appWith()).get('/posts?$after=123')
    expect(res.status).toBe(400)
    expect(text(res.body)).toMatch(/cursor/)
  })

  test('an empty $select is absent: every readable column, not rows with none', async () => {
    const res = await request(await appWith()).get('/posts?$select=')
    expect(res.status).toBe(200)
    expect(ids(res.body)).toEqual([1, 2])
  })

  test('$withDeleted=1 is true on the real wire, as the table says it is', async () => {
    const res = await request(await appWith()).get('/posts?$withDeleted=1')
    expect(res.status).toBe(200)
    expect(ids(res.body)).toEqual([1, 2, 3])
  })

  test('a flag directive given text that is no flag spelling is refused by name, not read as false', async () => {
    const app = await appWith()
    for (const bad of ['yes', 'on', '2']) {
      const res = await request(app).get(`/posts?$withDeleted=${bad}`)
      expect(res.status).toBe(400)
      expect(text(res.body)).toContain('$withDeleted')
    }
    const off = await request(app).get('/posts?$withDeleted=0')
    expect(ids(off.body)).toEqual([1, 2])
  })

  test('a direction that is not asc/desc/1/-1 is refused, not read as descending', async () => {
    const res = await request(await appWith()).get('/posts?$orderBy[title]=sideways')
    expect(res.status).toBe(400)
    expect(text(res.body)).toContain('sideways')
  })

  // FJS-2465
  test('orderByPair marks the column normalizeOrderBy sorts by, on the bracket-indexed spelling', () => {
    // `{ '0': { name: 'desc' } }` — an object with a field named '0', which the
    // boundary refuses; the header marker must not say `name` where the server
    // says `0`.
    const raw = { '0': { name: 'desc' } }
    const [first] = normalizeOrderBy(raw)
    expect(orderByPair(raw).key).toBe(Object.keys(first)[0])
  })

  test('the internal path refuses a negative count as HTTP does, rather than flooring it to no rows', () => {
    expect(() => bridge.internal('posts', 'find', null, { query: { $limit: -1 } }))
      .toThrow(/\$limit/)
  })

  test('$first and $wrap are flags read by the one splitter: `no` is refused and `0` is false', async () => {
    const app = await appWith()
    const first = await request(app).get('/posts?$first=no')
    expect(first.status).toBe(400)
    expect(text(first.body)).toContain('$first')

    const wrap = await request(app).get('/posts/1?$wrap=0')
    expect(wrap.status).toBe(200)
    expect((wrap.body as Row).id).toBe(1)

    const off = await request(app).get('/posts?$first=0')
    expect(ids(off.body)).toEqual([1, 2])
  })

  test('a bare $first is true, as a bare flag is on the wire', async () => {
    const res = await request(await appWith()).get('/posts?$first')
    expect(res.status).toBe(200)
    expect((res.body as Row).id).toBe(1)
  })

  test('parseListQuery holds no flag grammar of its own: a $-key on query is refused, not read as a third truthy table', () => {
    expect(() => parseListQuery({ $withDeleted: '1' } as never, 20, 100, {})).toThrow(/\$withDeleted/)
  })
})

// ─── The shared vectors ───────────────────────────────────────────────────
//
// `packages/toolbelt/test/fixtures/directive-vectors.json` is one set of cases
// for every reader of the `$` convention (`FJS-D2528`). Toolbelt's spec grades
// the kit against it; this grades the request boundary, which is where a
// refusal is a status and `errors` naming each `parameter`, and where the window the kit
// does not have is declared. A text case goes over HTTP and a typed bag down
// the internal path, so both doors are asked.
//
// A split is read inside a hand-written `find`, the first code past the
// bridge, and what happens after it is not graded here.

interface Vector {
  id:       string
  why:      string
  input?:   string
  bag?:     Record<string, unknown>
  write?:   Record<string, unknown>
  surface?: 'url'
  needs?:   'window'
  refuse?:  { errors: { parameter: string }[], value?: unknown, max?: number }
  split?:   { query: Record<string, unknown>, directives: Record<string, unknown>, flags?: Record<string, boolean> }
}

const vectors = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'toolbelt', 'test', 'fixtures', 'directive-vectors.json'), 'utf8'),
) as { count: number, core: string[], transport: string[], window: { default: number, max: number }, cases: Vector[] }

// A navigation and the write direction are not a request this boundary answers.
const asked = vectors.cases.filter(c => c.surface !== 'url' && !c.write)

const canon = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon((v as Record<string, unknown>)[k])]))
    : v

// The vectors' populate list → the include tree `parsePopulate` answers.
function includeOf(list: { relation: string, select?: string[] }[]): Record<string, unknown> {
  const tree: Record<string, any> = {}
  for (const { relation, select } of list) {
    const path = relation.split('.')
    let level = tree
    for (const hop of path.slice(0, -1)) level = (level[hop] ??= {}).include ??= {}
    level[path.at(-1)!] = select ? { select: Object.fromEntries(select.map(f => [f, true])) } : true
  }
  return tree
}

// `ctx.directives` carries orderBy, select and populate as the wire sent them.
const listForms = (d: Record<string, unknown>) => ({
  ...d,
  ...('orderBy' in d  && { orderBy:  normalizeOrderBy(d.orderBy as never) }),
  ...('select' in d   && { select:   Object.keys(normalizeSelect(d.select as never)) }),
  ...('populate' in d && { populate: parsePopulate(d.populate as never) }),
})

const expectedSplit = (split: NonNullable<Vector['split']>) => canon({
  query:      split.query,
  directives: {
    ...split.directives,
    ...(split.directives.populate ? { populate: includeOf(split.directives.populate as never) } : {}),
  },
})

describe('the shared directive vectors, at the request boundary', () => {
  let app: Awaited<ReturnType<typeof appWith>>
  let seen: { query: unknown, directives: Record<string, unknown> } | null = null

  beforeAll(async () => {
    const db = await createClient({ db: ':memory:', schema: SCHEMA }) as unknown as AnyClient
    app = createApp({ db: db as never, config: { port: 0, paginate: vectors.window } as never })
    app.services.register(createService({ name: 'posts', model: 'Post' } as never))
    const echo = async (c: ServiceContext) => {
      seen = { query: c.query, directives: { ...(c.directives ?? {}) } }
      return []
    }
    // `$first` sends a find to `get`, so the echo answers both.
    app.services.register(createService({ name: 'echo', model: null, find: echo, get: echo } as never))
  })

  test('the file says how many cases it holds, and this boundary is asked all but the navigations and the writes', () => {
    expect(vectors.cases.length).toBe(vectors.count)
    expect(asked.length).toBe(vectors.count - vectors.cases.filter(c => c.surface === 'url' || c.write).length)
    expect(asked.filter(c => c.refuse).length).toBeGreaterThanOrEqual(30)
  })

  for (const c of asked) {
    test(`${c.id}: ${c.input ?? JSON.stringify(c.bag)} → ${c.refuse ? `refuse ${c.refuse.errors.map(e => e.parameter)}` : 'split'}`, async () => {
      seen = null
      let refused: { status: number, body: { errors?: { parameter: string }[], value?: unknown, max?: number, available?: string[] } | null } | null = null

      if (c.bag) {
        try {
          const ctx = bridge.internal('echo', 'find', null, { query: c.bag }) as unknown as ServiceContext
          seen = { query: ctx.query, directives: { ...(ctx.directives ?? {}) } }
        } catch (e) {
          refused = { status: (e as { status?: number }).status ?? 0, body: (e as { toJSON?: () => never }).toJSON?.() ?? null }
        }
      } else {
        // The default find for a refusal, since a bad direction is refused
        // where the ordering is read; the echo for a split.
        const res = await request(app).get(`/${c.refuse ? 'posts' : 'echo'}${c.input}`)
        if (res.status === 400) refused = { status: 400, body: res.body as never }
      }

      if (c.refuse) {
        expect(refused?.status, c.why).toBe(400)
        expect(refused?.body?.errors?.map(e => e.parameter), c.why).toEqual(c.refuse.errors.map(e => e.parameter))
        if (c.refuse.value !== undefined) expect(refused?.body?.value, c.why).toEqual(c.refuse.value)
        if (c.refuse.max !== undefined) expect(refused?.body?.max, c.why).toEqual(c.refuse.max)
        // An unknown name answers the host's whole declared table, sorted.
        if (refused?.body?.available) {
          expect(refused.body.available).toEqual([...refused.body.available].sort())
          expect(refused.body.available).toEqual(expect.arrayContaining([...vectors.core, ...vectors.transport]))
        }
        return
      }

      expect(refused, c.why).toBeNull()
      expect(seen, `${c.id} reached the service`).not.toBeNull()
      expect(canon({ query: seen!.query, directives: listForms(seen!.directives) }), c.why).toEqual(expectedSplit(c.split!))
    })
  }
})
