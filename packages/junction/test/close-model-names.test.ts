import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

/** Everything that reached a socket: wait until `until` holds (or 2s), then a settle window for a late leak. */
const settle = async (until: () => boolean) => {
  for (let i = 0; i < 200 && !until(); i++) await sleep(10)
  await sleep(300)
}
const seen = (s: any) => s.events.map((e: any) => ({ event: e.event ?? e.name, data: e.data ?? e.payload }))
const join = (app: any, conn: any) => app.channel('all').join(conn)
const svc = (name: string, model?: string) => J.createService({ name, ...(model ? { model } : {}), channel: 'all' })

const PRIVATE = '@@gate(4.4.4.4)\n @@allow(all, ownerId == auth().id)'
const PUBLIC  = '@@gate(0.4.4.4)'
const model = (name: string, rules: string, col: string) =>
  `model ${name} { id Int @id @default(autoincrement())\n ownerId Int?\n ${col} String?\n ${rules} }\n`

/** u5 creates a private row through `service`; who is told, and who may read it the ordinary way. */
async function leak(schema: string, services: any[], service: string, body: any) {
  const { port } = await mkApp({ schema, services, join })
  const [s5, s6, anon] = [await ws(port, 'u5'), await ws(port, 'u6'), await ws(port)]
  const c = await http(port, 'POST', `/${service}`, { token: 'u5', body })
  expect(c.status).toBe(201)
  await settle(() => s5.events.length > 0)
  // controls: the owner reads it, the other user is shown no row, a stranger is refused
  expect((await http(port, 'GET', `/${service}`, { token: 'u5' })).json.data.length).toBe(1)
  expect((await http(port, 'GET', `/${service}`, { token: 'u6' })).json.data).toEqual([])
  const anonFind = await http(port, 'GET', `/${service}`)
  expect([401, 403]).toContain(anonFind.status)
  // control: the owner's own socket is told
  expect(seen(s5).some((e: any) => e.event === `${service} created`)).toBe(true)
  return { port, anonFind, u6: seen(s6), anon: seen(anon) }
}

const MEDIA = model('Medium', PUBLIC, 'label') + model('Media', PRIVATE, 'url')

test("form a: a private Media row is graded by Media's rules, not by Medium's", async () => {
  const r = await leak(MEDIA, [svc('media', 'media')], 'media', { ownerId: 5, url: 'private.png' })
  // the filter columns are Media's too
  const f = await http(r.port, 'GET', '/media?url=private.png', { token: 'u5' })
  expect({ u6: r.u6, anon: r.anon, filterStatus: f.status, anonFind: r.anonFind.status })
    .toEqual({ u6: [], anon: [], filterStatus: 200, anonFind: 401 })
}, 15000)

test("form b: a private CustomerService row is graded by CustomerService's rules, not by Customer's", async () => {
  const r = await leak(
    model('Customer', PUBLIC, 'name') + model('CustomerService', PRIVATE, 'note'),
    [svc('customerService')], 'customerService', { ownerId: 5, note: 'private note' })
  expect({ u6: r.u6, anon: r.anon }).toEqual({ u6: [], anon: [] })
}, 15000)

test('form c: a private Customer write is not announced by the public service over CustomerService', async () => {
  // Public model declared first, so the resolver of forms a and b is right here and only the announcement is wrong.
  const r = await leak(
    model('CustomerService', PUBLIC, 'note') + model('Customer', PRIVATE, 'name'),
    [svc('customers'), svc('customerService')], 'customers', { ownerId: 5, name: 'private name' })
  expect({ u6: r.u6, anon: r.anon }).toEqual({ u6: [], anon: [] })
}, 15000)

test('form c2: the same with no service over the written model (a background Media write, only Medium served)', async () => {
  const { db, port } = await mkApp({
    schema: MEDIA, services: [svc('mediums', 'medium')], join,
  })
  const anon = await ws(port)
  await db.asSystem().media.create({ data: { ownerId: 5, url: 'private.png' } })
  // control: a Medium write IS announced there
  await db.asSystem().medium.create({ data: { label: 'public' } })
  await settle(() => seen(anon).some((e: any) => e.data?.label === 'public'))
  expect(seen(anon)).toEqual([{ event: 'mediums created', data: expect.objectContaining({ label: 'public' }) }])
}, 15000)

test("form d: model: 'CustomerService' (the model's own name) serves CustomerService, not the Customer table", async () => {
  const { db, port } = await mkApp({
    schema: model('Customer', PUBLIC, 'name') + model('CustomerService', PUBLIC, 'note'),
    // control: the documented PascalCase spelling, on a name with nothing to strip
    services: [svc('tickets', 'CustomerService'), svc('people', 'Customer')], join,
  })
  await db.asSystem().customer.create({ data: { name: 'a customer' } })
  await db.asSystem().customerService.create({ data: { note: 'a ticket' } })
  expect((await http(port, 'GET', '/people')).json.data.map((r: any) => r.name)).toEqual(['a customer'])
  const r = await http(port, 'GET', '/tickets')
  expect(r.status).toBe(200)
  expect(r.json.data).toEqual([expect.objectContaining({ note: 'a ticket' })])
}, 15000)
