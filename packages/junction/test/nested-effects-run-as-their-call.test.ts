// a nested call's afterCommit effects and announcement, drained by an outer
// `transactional:` call, run in the OUTER call's scope ($ and the ambient principal).
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order  { id Int @id @default(autoincrement())  title String   @@gate(4.4.4.4) }
  model Line   { id Int @id @default(autoincrement())  title String   @@gate(0.0.0.0) }
  model Secret { id Int @id @default(autoincrement())  title String   @@gate(5.5.5.5) }`

/** orders.create (transactional or not) whose after hook calls lines.create({title:'line'}, opts). */
async function run(transactional: boolean, o: { token: string; nested: any; line: any; join?: any }) {
  const seen: any = {}
  const services = [
    J.createService({
      name: 'orders', model: 'Order', channel: false, transactional,
      hooks: { after: { create: [async (ctx: any) => { await ctx.app.service('lines').create({ title: 'line' }, o.nested) }] } },
    }),
    J.createService({ name: 'lines', model: 'Line', channel: false, ...o.line(seen) }),
    J.createService({ name: 'secrets', model: 'Secret', channel: false }),
  ]
  const a = await mkApp({ schema: SCHEMA, services, join: o.join })
  await a.db.asSystem().secret.create({ data: { title: 'classified' } })
  const post = async () => {
    const r = await http(a.port, 'POST', '/orders', { token: o.token, body: { title: 'order' } })
    expect(r.status).toBe(201)
    expect(await a.db.asSystem().line.count()).toBe(1)
  }
  return { ...a, seen, post }
}
const effect = (fn: (seen: any, ctx: any) => any) => (seen: any) => ({
  hooks: { after: { create: [(ctx: any) => { ctx.afterCommit(() => fn(seen, ctx)) }] } },
})

test("form a: a nested call's effect reads its own $ and principal, not the outer call's", async () => {
  const line = effect((seen, ctx) => {
    seen.got = { service: J.$.service, title: J.$.data.title, me: J.$.me?.id ?? null, principal: ctx.app.principal()?.id ?? null }
  })
  const should = { service: 'lines', title: 'line', me: null, principal: null }

  const plain = await run(false, { token: 'admin', nested: { user: null }, line })
  await plain.post()
  expect(plain.seen.got).toEqual(should)               // control: no transaction

  const tx = await run(true, { token: 'admin', nested: { user: null }, line })
  await tx.post()
  expect(tx.seen.got).toEqual(should)

  // and with the ordinary nested call that names no principal: same person, still its own call
  const same = await run(true, { token: 'admin', nested: undefined, line })
  await same.post()
  expect(same.seen.got).toEqual({ service: 'lines', title: 'line', me: '1', principal: '1' })
})

test("form b: a call made as nobody cannot read an admin-gated model from its effect", async () => {
  const line = effect(async (seen, ctx) => {
    try { seen.got = (await ctx.app.service('secrets').find({})).data.map((r: any) => r.title) }
    catch (e: any) { seen.got = `refused ${e.code ?? e.status ?? e.statusCode}` }
  })
  const plain = await run(false, { token: 'admin', nested: { user: null }, line })
  // controls: the gate itself is right, and so is the untransacted effect
  expect((await http(plain.port, 'GET', '/secrets')).status).toBe(401)
  expect((await http(plain.port, 'GET', '/secrets', { token: 'admin' })).json.data.length).toBe(1)
  await plain.post()
  expect(plain.seen.got).toBe('refused 401')

  const tx = await run(true, { token: 'admin', nested: { user: null }, line })
  await tx.post()
  expect(tx.seen.got).toBe('refused 401')
})

test("form c: a nested call's live update goes to the person the nested call ran as", async () => {
  const deliver = async (transactional: boolean) => {
    const as6 = { user: { id: '6', userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x', role: 'member' } }
    const a = await run(transactional, {
      token: 'u5', nested: as6,
      line: () => ({ channel: (_row: any, ctx: any) => ctx.app.channel('user:' + J.$.me.id) }),
      join: (app: any, conn: any, s: any) => app.channel('user:' + s.id).join(conn),
    })
    const s5 = await ws(a.port, 'u5'), s6 = await ws(a.port, 'u6')
    await a.post()
    for (let i = 0; i < 200 && !s5.events.length && !s6.events.length; i++) await sleep(10)
    await sleep(100)
    return { u5: s5.events.map(e => e.event), u6: s6.events.map(e => e.event) }
  }
  expect(await deliver(false)).toEqual({ u5: [], u6: ['lines created'] })   // control
  expect(await deliver(true)).toEqual({ u5: [], u6: ['lines created'] })
})
