import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

// ── form a ────────────────────────────────────────────────────────────────
const SCHEMA = `
  model Post {
    id       Int    @id @default(autoincrement())
    title    String @length(3, 50)
    authorId Int?
    @@gate(0.4.4.5)
  }`
// The document README § Litestone ORM passes as `schema:` (generateJsonSchema's shape).
const POST_DOC = { $defs: { Post: { type: 'object', required: ['title'], properties: {
  id: { type: 'integer' }, title: { type: 'string', minLength: 3 }, authorId: { type: 'integer' },
} } } }

test('form a: a service that passes schema: still runs its own before.create / before.patch hooks', async () => {
  const mk = (name: string, extra: object) => {
    const ran: string[] = []
    const svc = J.createService({
      name, model: 'Post', ...extra,
      hooks: { before: {
        // a stamp plus a guard on create, a guard on patch
        create: [
          function banned(ctx: any) { ran.push('create'); if (String(ctx.user?.id) === '6') throw new J.Forbidden('banned') },
          function stamp(ctx: any)  { ctx.data.authorId = 42 },
        ],
        patch: [function frozen() { ran.push('patch'); throw new J.Forbidden('posts are frozen') }],
      } },
    })
    return { svc, ran }
  }
  const plain = mk('plain', {}), schemad = mk('schemad', { schema: POST_DOC })
  const { port } = await mkApp({ schema: SCHEMA, services: [plain.svc, schemad.svc] })
  const s6 = await ws(port, 'u6')

  const probe = async (name: string) => {
    const made = await http(port, 'POST', `/${name}`, { token: 'u5', body: { title: 'hello' } })
    return {
      create:      made.status,
      stamped:     made.json?.authorId,
      bannedHttp:  (await http(port, 'POST',  `/${name}`, { token: 'u6', body: { title: 'by banned' } })).status,
      bannedWs:    (await s6.call(name, 'create', { title: 'by banned' })).type,
      patch:       (await http(port, 'PATCH', `/${name}/${made.json?.id}`, { token: 'u5', body: { title: 'changed' } })).status,
      invalid:     (await http(port, 'POST',  `/${name}`, { token: 'u5', body: { title: 'x' } })).status,
      stranger:    (await http(port, 'POST',  `/${name}`, { body: { title: 'hello' } })).status,
    }
  }
  const want = { create: 201, stamped: 42, bannedHttp: 403, bannedWs: 'service_error', patch: 403, invalid: 400, stranger: 401 }
  // control: the same hooks on the same model, no schema:
  expect(await probe('plain')).toEqual(want)
  expect(plain.ran).toContain('patch')
  // the same service with schema: added
  expect(await probe('schemad')).toEqual(want)
})

// ── form b ────────────────────────────────────────────────────────────────
const THING_DOC = { $defs: { thing: { type: 'object', required: ['n'], properties: { n: { type: 'integer', minimum: 5 } } } } }

test('form b: schema: on a model:null service is enforced whether or not hooks: is written', async () => {
  const mk = (name: string, extra: object) => J.createService({
    name, model: null, schema: { $defs: { [name]: THING_DOC.$defs.thing } }, ...extra,
    async create(ctx: any) { return { got: ctx.data } },
  })
  const { port } = await mkApp({ services: [mk('withhooks', { hooks: {} }), mk('bare', {})] })
  const s = await ws(port, 'u5')
  const probe = async (name: string) => ({
    good:   (await http(port, 'POST', `/${name}`, { token: 'u5', body: { n: 7 } })).status,
    bad:    (await http(port, 'POST', `/${name}`, { token: 'u5', body: { n: 1 } })).status,
    badWs:  (await s.call(name, 'create', { n: 1 })).type,
  })
  const want = { good: 201, bad: 400, badWs: 'service_error' }
  expect(await probe('withhooks')).toEqual(want)   // control
  expect(await probe('bare')).toEqual(want)
})
