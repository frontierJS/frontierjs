// What the search, openapi and otlp plugins tell a caller: a page is bounded,
// the spec describes the wire, and telemetry carries what happened.

import { describe, expect, test } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { createApp, createService, defaultConfig } from '../index.ts'
import { createLogger, type LogEntry } from '../src/core/logger.ts'
import { withLitestoneDb } from '../src/core/litestone.ts'
import { v } from '../src/core/schema.ts'
import { openapi, generateOpenAPI } from '../src/plugins/openapi/index.ts'
import { otlp } from '../src/plugins/otlp/index.ts'
import { searchService } from '../src/plugins/search/index.ts'
import { createTestApp, request } from '../src/testing/index.ts'

function mkApp(extra: any = {}, config: any = {}) {
  const entries: LogEntry[] = []
  const logger = createLogger({ level: 'debug', writers: [(e: LogEntry) => { entries.push(e) }] })
  const app: any = createApp({
    logger,
    config: { port: 0, http: { ...defaultConfig.http, drainTimeout: 250 }, ...config },
    ...extra,
  })
  return { app, entries }
}

async function started(app: any) {
  await app.start()
  return (path: string) => fetch(`http://127.0.0.1:${app.http.port}${path}`)
}

async function specOf(app: any): Promise<any> {
  app.configure(openapi({ title: 't', version: '1' }))
  const get = await started(app)
  const spec = await (await get('/openapi.json')).json()
  await app.stop()
  return spec
}

// ─── searchService ────────────────────────────────────────────────────────

async function searchApp(paginate: { default: number, max: number }) {
  const db: any = await createClient({ db: ':memory:', schema: `
    model User { id String @id  @@auth }
    model Issue {
      id      String @id
      ownerId String
      title   String
      @@allow(read, ownerId == auth().id)
      @@fts([title])
      @@label(title)
    }` })
  const sys = db.asSystem()
  await sys.user.create({ data: { id: 'ana' } })
  for (const n of [1, 2, 3]) await sys.issue.create({ data: { id: 'i' + n, ownerId: 'ana', title: 'quasar lattice' } })
  const app = await createTestApp({
    config:   { paginate } as never,
    users:    [{ id: 'ana' }],
    services: [searchService({ models: ['issue'] })],
    hooks:    { around: { all: [withLitestoneDb(db)] } } as never,
  })
  const get = (url: string) => request(app).get(url).auth('test-token-ana')
  return { app, get }
}

const rows = (body: any): unknown[] => Array.isArray(body) ? body : body.data

describe('searchService pages by paginate', () => {
  test('a $limit above paginate.max is refused', async () => {
    const { get } = await searchApp({ default: 2, max: 2 })
    expect((await get('/search?q=quasar&$limit=1000000')).status).toBe(400)
  })

  test('a $limit within the max is served', async () => {
    const { get } = await searchApp({ default: 2, max: 2 })
    const res = await get('/search?q=quasar&$limit=1')
    expect([res.status, rows(res.body).length]).toEqual([200, 1])
  })

  test('an unstated $limit is paginate.default', async () => {
    const { get } = await searchApp({ default: 2, max: 3 })
    expect(rows((await get('/search?q=quasar')).body).length).toBe(2)
  })

  test('an internal call over the max is clamped', async () => {
    const { app } = await searchApp({ default: 2, max: 2 })
    const found = await app.service('search').find({ q: 'quasar' },
      { directives: { limit: 50 }, user: { id: 'ana' } } as never)
    expect(rows(found).length).toBe(2)
  })
})

// ─── openapi ──────────────────────────────────────────────────────────────

describe('the spec', () => {
  test('a 3.1.0 document never uses nullable and keeps the bounds', () => {
    const { app } = mkApp()
    app.services.register(createService({ name: 'things', async create() { return {} } } as never))
    const spec = generateOpenAPI(app, { title: 't', version: '1', schemas: { things: { create: { body: {
      name: v.string({ nullable: true }),
      kind: v.string({ nullable: true, enum: ['a'] }),
      n:    v.number({ exclusiveMin: 0, exclusiveMax: 9 }),
      tags: v.array(v.string(), { minItems: 1, maxItems: 2 }),
    } } } } } as never) as any
    const { properties } = spec.paths['/things'].post.requestBody.content['application/json'].schema
    expect(JSON.stringify(spec.paths)).not.toContain('"nullable"')
    expect(properties.name.type).toEqual(['string', 'null'])
    expect(properties.kind.enum).toEqual(['a', null])
    expect([properties.n.exclusiveMinimum, properties.n.exclusiveMaximum]).toEqual([0, 9])
    expect([properties.tags.minItems, properties.tags.maxItems]).toEqual([1, 2])
  })

  async function findData(schemas: any) {
    const { app } = mkApp()
    app.services.register(createService({ name: 'things', async find() { return [{ name: 'a' }] } } as never))
    app.configure(openapi({ title: 't', version: '1', schemas }))
    const get = await started(app)
    const spec: any = await (await get('/openapi.json')).json()
    await app.stop()
    return spec.paths['/things'].get.responses['200'].content['application/json'].schema.properties.data
  }

  test('find with a row response schema documents data as an array of rows', async () => {
    const data = await findData({ things: { find: { response: { name: v.string() } } } })
    expect([data.type, data.items.properties.name.type]).toEqual(['array', 'string'])
  })

  test('find without a response schema documents an array', async () => {
    expect((await findData({})).type).toBe('array')
  })

  const dangling = (spec: any) => [...JSON.stringify(spec).matchAll(/"\$ref":"(#[^"]+)"/g)]
    .map(m => m[1]!)
    .filter(ref => ref.slice(2).split('/').reduce((n: any, k) => n?.[k], spec) === undefined)

  async function declaredSpec(schema: string, methods: unknown[], extra: any = {}) {
    const db: any = await createClient({ db: ':memory:', schema })
    const { app } = mkApp({ db })
    app.services.register(createService({ name: 'notes', model: 'Note', db, methods, ...extra } as never))
    return specOf(app)
  }

  for (const [label, field] of [['an enum', 'Color'], ['a scalar', 'String']]) {
    test(`every $ref resolves for a declared type naming ${label}`, async () => {
      const spec = await declaredSpec(`
        enum Color { red blue }
        type Pick { color ${field} }
        model Note { id Int @id  title String  @@gate(0) }`,
        ['find', { method: 'paint', input: 'Pick' }], { async paint() { return {} } })
      expect(spec.components.schemas.Pick).toBeDefined()
      expect(dangling(spec)).toEqual([])
    })
  }

  test('every $ref resolves through a type naming a type', async () => {
    const spec = await declaredSpec(`
      enum Color { red blue }
      type Inner { color Color }
      type Outer { inner Json @type(Inner) }
      model Note { id Int @id  title String  @@gate(0) }`,
      ['find', { method: 'paint', output: 'Outer' }], { async paint() { return {} } })
    expect(dangling(spec)).toEqual([])
  })

  for (const [method, path, verb] of [['patch', '/notes/{id}', 'patch'], ['create', '/notes', 'post']] as const) {
    test(`a declared input on ${method} is the documented body`, async () => {
      const spec = await declaredSpec(`
        type NoteIn { reason String }
        model Note { id Int @id  title String  @@gate(0) }`,
        ['find', { method, input: 'NoteIn' }])
      expect(spec.paths[path][verb].requestBody?.content['application/json'].schema)
        .toEqual({ $ref: '#/components/schemas/NoteIn' })
    })
  }

  for (const prefix of ['/v1', 'v1/', '']) {
    test(`under apiPrefix '${prefix}' the docs page asks for a spec that exists`, async () => {
      const { app } = mkApp({}, prefix ? { apiPrefix: prefix } : {})
      app.configure(openapi({ title: 't', version: '1', ui: true }))
      const get = await started(app)
      const html = await (await get(prefix ? '/v1/docs' : '/docs')).text()
      const status = (await get(html.match(/"url":"([^"]+)"/)![1]!)).status
      await app.stop()
      expect(status).toBe(200)
    })
  }
})

// ─── otlp ─────────────────────────────────────────────────────────────────

function collector(handle: (path: string, body: any) => Response) {
  return Bun.serve({ hostname: '127.0.0.1', port: 0,
    async fetch(req) { return handle(new URL(req.url).pathname, await req.json()) } })
}

function otlpApp(port: number | undefined) {
  const { app, entries } = mkApp()
  const exporter = otlp({ endpoint: `http://127.0.0.1:${port}` })
  app.configure(exporter)
  return { app, entries, exporter }
}

describe('otlp', () => {
  async function shipped(data: any) {
    const bodies: any[] = []
    const srv = collector((_p, b) => { bodies.push(b); return Response.json({}) })
    const { app, exporter } = otlpApp(srv.port)
    app.logger.warn('job failed', data)
    await exporter.flush()
    srv.stop(true)
    const records = bodies.flatMap(b => b.resourceLogs?.[0].scopeLogs[0].logRecords ?? [])
    return JSON.stringify(records.find((r: any) => r.body.stringValue === 'job failed').attributes)
  }

  test('a nested Error reaches the collector with its message', async () => {
    expect(await shipped({ err: new Error('boom') })).toContain('boom')
  })

  test('an Error passed directly carries its message', async () => {
    expect(await shipped(new Error('boom'))).toContain('boom')
  })

  /** Five rounds of one call plus a flush against a collector refusing `refused` paths. */
  async function warns(refused: string[]) {
    const srv = collector(p => new Response('{}', { status: refused.includes(p) ? 404 : 200 }))
    const { app, entries, exporter } = otlpApp(srv.port)
    app.services.register(createService({ name: 'fast', async find() { return [] } } as never))
    await app.start()
    app.logger.info('first')
    for (let i = 0; i < 5; i++) { await app.service('fast').find(); await exporter.flush() }
    const said = entries.filter(e => e.message.startsWith('[otlp] export failed')).length
    await app.stop()
    srv.stop(true)
    return said
  }

  test('a collector refusing one signal is warned about once', async () => {
    expect(await warns(['/v1/logs'])).toBe(1)
  })

  test('a collector refusing everything is warned about once', async () => {
    expect(await warns(['/v1/logs', '/v1/traces', '/v1/metrics'])).toBe(1)
  })
})
