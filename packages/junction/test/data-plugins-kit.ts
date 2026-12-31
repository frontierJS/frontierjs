// Fixtures shared by data-plugins-finish-what-they-start.test.ts.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { createClient }   from '../../litestone/src/index.js'
import { caravan }        from '../../caravan/src/index.ts'
import { createApp }      from '../index.ts'
import { createService }  from '../src/core/service.ts'
import { exporter }       from '../src/plugins/export/index.ts'
import { auditPlugin }    from '../src/plugins/audit/index.ts'
import { backfill }       from '../src/plugins/backfill/index.ts'
import { defineBackfill } from '../src/plugins/backfill/engine.ts'
import { commitments }    from '../src/plugins/commitments/index.ts'

// ─── export ──────────────────────────────────────────────────────────────────

export const EXPORT_SCHEMA = `
model Order {
  id      Int     @id @default(autoincrement())
  ref     String
  cardTok String? @secret
  memo    String? @guarded
  @@gate(1)
  @@export(ndjson)
}
`

export async function exportApp(opts: { rows?: number; maxConcurrent?: number; scopes?: string[] } = {}) {
  const db = await createClient({ databases: ':memory:', schema: EXPORT_SCHEMA, encryptionKey: 'a'.repeat(64) }) as any
  const data = Array.from({ length: opts.rows ?? 2 }, (_, i) => ({ ref: `R-${i}-${'x'.repeat(200)}` }))
  await db.asSystem().order.createMany({ data })
  const app = createApp({ db, logLevel: 'silent' })
  app.setAuth({ verifySession: async () => ({ id: 'u1', userType: 'user', ...(opts.scopes ? { scopes: opts.scopes } : {}) }) as any })
  app.services.register(createService({ name: 'orders', model: 'Order' } as never))
  app.configure(exporter({ maxConcurrent: opts.maxConcurrent }))
  await app._startForTest()
  const get = (path: string) => app.http.fetch(new Request(`http://127.0.0.1${path}`, { headers: { authorization: 'Bearer t' } }))
  return { app, db, get }
}

// ─── audit and backfill ─────────────────────────────────────────────────────

export const TRAIL = `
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
`

export async function auditApp(models: string, service: Record<string, unknown>) {
  const db  = await createClient({ db: ':memory:', schema: TRAIL + models }) as any
  const app = createApp({ db: db as never, logLevel: 'silent' })
  app.services.register(createService(service as never))
  app.configure(auditPlugin({ model: 'AuditEvent' }))
  await app._startForTest()
  const rows = async () => db.asSystem().auditEvent.findMany({ orderBy: { createdAt: 'asc' } })
  return { app, db, rows }
}

const BACKFILL = await Bun.file(new URL('../db/backfill.lite', import.meta.url)).text()

export const schema = (models: string) => `
database main { path "./app.db" }
${models}
${BACKFILL}
`

export const ORDER = `
model Order {
  id        Int       @id @default(autoincrement())
  reference String
  shippedAt DateTime?
  @@db(main)
}
`

export function recorder() {
  const handlers = new Map<string, (ctx: { data: any }) => Promise<void>>()
  const sent: Array<{ name: string; data: any; opts: any }> = []
  const all:  Array<{ name: string; data: any; opts: any }> = []
  const seen = new Set<string>()
  return {
    sent, all,
    jobs: {
      handle(name: string, fn: (ctx: { data: any }) => Promise<void>) { handlers.set(name, fn) },
      async dispatch(name: string, data: any, opts: any) {
        if (opts?.id && seen.has(opts.id)) return opts.id
        if (opts?.id) seen.add(opts.id)
        sent.push({ name, data, opts })
        all.push({ name, data, opts })
        return opts?.id ?? 'x'
      },
    },
    async drain(limit = 50) {
      for (let i = 0; i < limit; i++) {
        const next = sent.shift()
        if (!next) return
        await handlers.get(next.name)?.({ data: next.data }).catch(() => {})
      }
    },
  }
}

export async function mkBackfill(defs: any[], opts: any = {}, models = ORDER) {
  const db  = await createClient({ databases: ':memory:', schema: schema(models) }) as any
  const rec = recorder()
  const owned: Record<string, any> = {}
  const app: any = {
    db, jobs: rec.jobs, logger: { error() {} },
    own: (k: string, v: unknown) => { owned[k] = v },
    registerMetricsSource: () => {},
  }
  const plugin = backfill(defs, { autoStart: true, intervalMs: 100_000, ...opts })
  plugin.register!(app)
  const start = async () => { await plugin.boot!(app); await plugin.work!(app) }
  return { app, db, rec, plugin, start, api: owned.backfills }
}

export const ship = (over: Record<string, unknown> = {}) => defineBackfill({
  name: 'ship', model: 'Order', field: 'shippedAt', chunkSize: 5, duty: 0.5,
  fill: () => new Date('2000-01-01T00:00:00.000Z'),
  ...over,
} as never)

export const seed = async (db: any, n: number) => {
  for (let i = 1; i <= n; i++) await db.asSystem().order.create({ data: { reference: `ORD-${i}` } })
}

export const nulls = (db: any) => db.asSystem().order.count({ where: { shippedAt: null } })
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

export async function queued() {
  const dir = mkdtempSync(join(tmpdir(), 'junction-data-plugins-'))
  const db  = await createClient({ databases: ':memory:', schema: schema(ORDER) }) as any
  await seed(db, 3)
  const jobsPath = join(dir, 'jobs.db')
  const mk = (defs: any[], opts: any = {}) => {
    const app = createApp({ db, logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1' } })
    app.configure(caravan({ db: jobsPath, pollInterval: 30 }) as never)
    app.configure(backfill(defs, opts))
    return app
  }
  const jobs = () => new Database(jobsPath).query('select * from jobs').all() as any[]
  const run  = () => db.asSystem().backfillRun.findFirst({ where: { name: 'ship' } })
  return { db, mk, jobs, run }
}

// ─── commitments ─────────────────────────────────────────────────────────────

export const COMMIT_SCHEMA = `
enum OrderStatus { pending paid cancelled }
model Order {
  id        Int         @id @default(autoincrement())
  status    OrderStatus @default(pending)
  createdAt DateTime    @default(now())
  @@transitions(status,
    pay:     pending -> paid,
    abandon: pending -> cancelled @system)
  @@commitment(abandon, on: createdAt - 1d)
}
model Note {
  id   Int    @id @default(autoincrement())
  text String
}
`
export const client = (schema: string, now = '2026-10-01T00:00:00.000Z') => {
  const clock = { t: Date.parse(now) }
  return createClient({ databases: ':memory:', schema, now: () => new Date(clock.t) })
    .then((db: any) => ({ db, clock }))
}

/** A queue that records what it is handed and drops a repeat of a unique key, as caravan does. */
export function fakeQueue() {
  const jobs: Array<{ name: string, data: any, delay: number, unique: string }> = []
  const handlers = new Map<string, any>()
  const plugin = {
    name: 'caravan',
    register(app: any) {
      app.jobs = {
        handle: (n: string, fn: any) => { handlers.set(n, fn) },
        dispatch: async (name: string, data: any, o: any) => {
          if (!jobs.some(j => j.unique === o.unique)) jobs.push({ name, data, delay: o.delay, unique: o.unique })
          return String(jobs.length)
        },
      }
    },
  }
  return { jobs, handlers, plugin }
}

export async function boot(db: any, opts: Record<string, unknown> = {}) {
  const q = fakeQueue()
  const app = createApp({ db, config: { port: 0 } } as any) as any
  app.configure(q.plugin)
  app.configure(commitments(opts as any))
  await app._startForTest()
  return { app, ...q }
}
