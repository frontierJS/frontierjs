/**
 * test/delegated-principal.test.ts — a principal with a delegate acting for it
 * reaches what both may reach (`FJS-D2589`).
 *
 * Every refusal is paired with a call the same pair is allowed, or with the
 * half that may make it alone, because a pair that reached nothing at all would
 * pass every refusal here.
 */

import { describe, test, expect, beforeEach, afterAll } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { createClient, GatePlugin } from '../src/index.js'
import { tenantFrom } from '../src/core/tenancy.js'
import { evalJs } from '../src/core/policy.js'
import { createTestEnv } from '../src/testing.js'
import { drainPendingLogs } from '../src/core/audit-log.js'
import { delegated, standingsOf } from '@frontierjs/toolbelt/gate'

const SCHEMA = `
  database main  { path ":memory:" }
  database audit { path ":memory:" driver trail }

  model User { id Int @id  isField Boolean?  isOffice Boolean?  crew String?  type String?  @@auth }

  // Two claims, either of which one half may lack.
  model Ticket {
    id Int @id  title String  ownerId Int?  status String @default("open")  crew String?
    byId   Int?  @createdBy
    editId Int?  @updatedBy
    crewIn String? @default(auth().crew)
    secret String? @allow(read, auth().isOffice)
    price  Int?    @allow(write, auth().isOffice)
    notes  Note[]
    @@gate(3.3.3.3)
    @@allow(all, auth().isOffice || ownerId == auth().id)
    @@allow(read, status == 'public')
    @@trail(audit)
    @@label(title)
    @@fts([title])
  }
  model Note {
    id Int @id  body String  ticketId Int  ticket Ticket @relation(fields: [ticketId], references: [id])
    crew String?
    @@gate(3.3.3.3)
    @@allow(all, crew == auth().crew)
  }

  // A rule that NEGATES a claim: isField marks the lower tier. A principal
  // merged by intersection drops the bot's isField and the deny stops firing.
  model Invoice { id Int @id  total Int  @@gate(3.3.3.3)  @@deny(read, auth().isField == true)  @@allow(all, true) }

  model Payroll { id Int @id  hours Int  @@gate(5.5.5.5) }
  model Public  { id Int @id  name String  @@gate(0.3.3.3) }
  model Vote    { id Int @id  yes Boolean  @@gate(3.3.3.3)  @@allow(read, true)  @@allow(create, auth().type != 'bot')  @@allow(create, auth().type == null) }
  // The grade itself, asked of each half: the person's five may not be read as the bot's four.
  model Junior  { id Int @id  body String  @@gate(3.3.3.3)  @@allow(read, auth().level < 5) }

  enum JobStatus { open  done  void }
  model Job {
    id Int @id  status JobStatus @default(open)  crew String?
    @@gate(3.3.3.3)
    @@allow(all, true)
    @@transitions(status, finish: open -> done @gate(5), cancel: open -> void @allow(auth().crew == crew))
  }

  model Pay { id Int @id  amount Int  @@gate(3.3.3.3)  @@capabilities(all) }
  model Role { id Int @id  grants Capability[]  @@gate(3.3.3.3) }
`

const PERSON = { id: 1, role: 'user', isOffice: true, crew: 'red' }
const BOT    = { id: 99, type: 'bot', role: 'user', isOffice: true, crew: 'red' }
const pairOf = (p: object = {}, b: object = {}) => delegated({ ...PERSON, ...p }, { ...BOT, ...b })
const DELEGATE = Symbol.for('frontierjs.delegate')

let db: any, sys: any
const as  = (p: object = {}, b: object = {}) => db.$setAuth(pairOf(p, b))
const ids = async (q: Promise<any[]>) => (await q).map(r => r.id).sort()
const denied = (p: Promise<unknown>) => expect(p).rejects.toThrow(expect.objectContaining({ name: 'AccessDeniedError' }) as any)
const refused = async (p: Promise<unknown>) => {
  try { await p } catch (e: any) { return e.constructor.name }
  return null
}

beforeEach(async () => {
  db?.$close()
  db  = await createClient({ schema: SCHEMA, claims: ['type'], plugins: [new GatePlugin()] })
  sys = db.asSystem()
  await sys.user.create({ data: { id: 1 } })
  await sys.ticket.create({ data: { id: 1, title: 'gutter mine',   ownerId: 1, crew: 'red', secret: 's1', price: 1, crewIn: 'x' } })
  await sys.ticket.create({ data: { id: 2, title: 'gutter theirs', ownerId: 2, crew: 'blue', secret: 's2', price: 2, crewIn: 'x' } })
  await sys.ticket.create({ data: { id: 3, title: 'gutter open',   ownerId: 2, status: 'public', secret: 's3', price: 3, crewIn: 'x' } })
  await sys.note.create({ data: { id: 1, body: 'red',  ticketId: 1, crew: 'red' } })
  await sys.note.create({ data: { id: 2, body: 'blue', ticketId: 1, crew: 'blue' } })
  await sys.note.create({ data: { id: 3, body: 'blue', ticketId: 3, crew: 'blue' } })
  await sys.invoice.create({ data: { id: 1, total: 5 } })
  await sys.payroll.create({ data: { id: 1, hours: 5 } })
  await sys.public.create({ data: { id: 1, name: 'x' } })
  await sys.junior.create({ data: { id: 1, body: 'x' } })
  await sys.job.create({ data: { id: 1, crew: 'red' } })
  await sys.pay.create({ data: { id: 1, amount: 1 } })
})
afterAll(() => db?.$close())

describe('a row is read when both may read it', () => {
  test('a row the person reads and the bot is refused, and the reverse', async () => {
    expect(await ids(as().ticket.findMany())).toEqual([1, 2, 3])
    // The bot's own standing owns the person's rows, so those stay readable.
    expect(await ids(as({}, { isOffice: false }).ticket.findMany())).toEqual([1, 3])
    expect(await ids(as({ isOffice: false }, {}).ticket.findMany())).toEqual([1, 3])
    expect(await as({}, { isOffice: false }).ticket.findUnique({ where: { id: 2 } })).toBeNull()
  })

  test('a deny that negates a claim refuses for whichever half carries it', async () => {
    expect(await ids(as({ isField: false }, { isField: false }).invoice.findMany())).toEqual([1])
    expect(await ids(as({ isField: false }, { isField: true }).invoice.findMany())).toEqual([])
    expect(await ids(as({ isField: true }, { isField: false }).invoice.findMany())).toEqual([])
  })

  test('a level read by a policy is each half\'s own', async () => {
    const boss = { isAdmin: true }
    expect(await ids(as().junior.findMany())).toEqual([1])
    expect(await ids(as(boss).junior.findMany())).toEqual([])
    expect(await ids(as({}, boss).junior.findMany())).toEqual([])
  })

  test('include, relation filter, count, aggregate, exists, groupBy and search', async () => {
    const both = as(), narrow = as({}, { crew: 'blue', isOffice: false })
    const notes = async (c: any) => (await c.ticket.findUnique({ where: { id: 1 }, include: { notes: true } })).notes.map((n: any) => n.id)
    expect(await notes(both)).toEqual([1])
    expect(await notes(narrow)).toEqual([])
    expect(await ids(both.ticket.findMany({ where: { notes: { some: { body: { contains: 'e' } } } } }))).toEqual([1])
    expect(await ids(narrow.ticket.findMany({ where: { notes: { some: { body: { contains: 'e' } } } } }))).toEqual([])

    for (const [c, n] of [[both, 3], [narrow, 2]] as const) {
      expect(await c.ticket.count()).toBe(n)
      expect((await c.ticket.aggregate({ _count: true }))._count).toBe(n)
      expect((await c.ticket.search('gutter')).length).toBe(n)
      expect((await c.ticket.groupBy({ by: ['ownerId'], _count: true })).reduce((s: number, g: any) => s + g._count, 0)).toBe(n)
    }
    expect(await narrow.ticket.exists({ where: { id: 2 } })).toBe(false)
  })

  test('a field @allow strips for either half, row by row and hoisted alike', async () => {
    const secretOf = async (c: any) => (await c.ticket.findUnique({ where: { id: 1 } })).secret
    const both = as()
    expect(await secretOf(both)).toBe('s1')
    expect(await secretOf(as({}, { isOffice: false }))).toBeUndefined()
    expect(await secretOf(as({ isOffice: false }))).toBeUndefined()
    // Neither half's hoisted answer is left where the other reads it.
    expect(await secretOf(both)).toBe('s1')
    expect(await ids(as({}, { isOffice: false }).ticket.findMany({ where: { secret: 's1' } }))).toEqual([])
  })
})

describe('the gate takes the lower level', () => {
  test('either half below it refuses, and the public model stays public', async () => {
    const boss = { isAdmin: true }
    expect(await ids(as(boss, boss).payroll.findMany())).toEqual([1])
    await denied(as(boss).payroll.findMany())
    await denied(as({}, boss).payroll.findMany())
    expect(await ids(as().public.findMany())).toEqual([1])
  })
})

describe('a write lands when both may make it', () => {
  test('create', async () => {
    expect((await as().ticket.create({ data: { title: 'a', ownerId: 2 } })).ownerId).toBe(2)
    await denied(as({}, { isOffice: false }).ticket.create({ data: { title: 'a', ownerId: 2 } }))
    await denied(as({ isOffice: false }).ticket.create({ data: { title: 'a', ownerId: 2 } }))
    expect((await as({}, { isOffice: false }).ticket.create({ data: { title: 'a', ownerId: 1 } })).ownerId).toBe(1)
  })

  test('update, updateMany, upsert, upsertMany, delete and deleteMany', async () => {
    const narrow = as({}, { isOffice: false })
    const title  = async (id: number) => (await sys.ticket.findUnique({ where: { id } }))?.title

    expect(await narrow.ticket.update({ where: { id: 2 }, data: { title: 'x' } })).toBeNull()
    expect((await narrow.ticket.update({ where: { id: 1 }, data: { title: 'x' } })).title).toBe('x')
    expect((await narrow.ticket.updateMany({ data: { title: 'y' }, where: {} })).count).toBe(1)
    expect(await title(2)).toBe('gutter theirs')

    await refused(narrow.ticket.upsert({ where: { id: 2 }, create: { id: 2, title: 'z', ownerId: 1 }, update: { title: 'z' }, system: ['id'] }))
    await refused(narrow.ticket.upsertMany({ data: [{ id: 2, title: 'z', ownerId: 1 }], conflictTarget: ['id'], update: ['title'], system: ['id'] }))
    expect(await title(2)).toBe('gutter theirs')
    await as().ticket.upsert({ where: { id: 2 }, create: { id: 2, title: 'z' }, update: { title: 'z' } })
    expect(await title(2)).toBe('z')

    await sys.note.deleteMany({ where: {} })
    await narrow.ticket.delete({ where: { id: 2 } })
    expect(await title(2)).toBe('z')
    await narrow.ticket.deleteMany({ where: {} })
    expect(await ids(sys.ticket.findMany())).toEqual([2, 3])
    await as().ticket.delete({ where: { id: 2 } })
    expect(await ids(sys.ticket.findMany())).toEqual([3])
  })

  test('a field @allow(write) drops the column on create and update', async () => {
    const narrow = as({}, { isOffice: false })
    const priceOf = async (id: number) => (await sys.ticket.findUnique({ where: { id } })).price
    const made = await narrow.ticket.create({ data: { title: 'p', ownerId: 1, price: 7 } })
    expect(await priceOf(made.id)).toBeNull()
    await narrow.ticket.update({ where: { id: 1 }, data: { price: 7 } })
    expect(await priceOf(1)).toBe(1)
    await as().ticket.update({ where: { id: 1 }, data: { price: 7 } })
    expect(await priceOf(1)).toBe(7)
  })

  test('a move is graded by its gate and its @allow for both', async () => {
    const boss = { isAdmin: true }
    expect(await refused(as(boss).job.transition(1, 'finish'))).toBe('TransitionGateError')
    expect(await refused(as({}, boss).job.transition(1, 'finish'))).toBe('TransitionGateError')
    expect(await refused(as({}, { crew: 'blue' }).job.transition(1, 'cancel'))).toBe('TransitionGateError')
    expect(await refused(as({ crew: 'blue' }).job.transition(1, 'cancel'))).toBe('TransitionGateError')
    const offered = async (c: any) => (await c.job.transitions(await c.job.findUnique({ where: { id: 1 } })))
      .filter((m: any) => m.allowed).map((m: any) => m.name)
    expect(await offered(as(boss, { crew: 'blue' }))).toEqual([])
    expect(await offered(as(boss, boss))).toEqual(['finish', 'cancel'])
    expect((await as().job.transition(1, 'cancel')).status).toBe('void')
  })

  test('people only: a rule on the kind of caller refuses the bot', async () => {
    expect(await refused(db.$setAuth({ ...PERSON }).vote.create({ data: { yes: true } }))).toBeNull()
    await denied(as().vote.create({ data: { yes: true } }))
    // The kind is filled in for a delegate that stated none.
    await denied(as({}, { type: undefined }).vote.create({ data: { yes: true } }))
  })

  test('a transaction carries the pair', async () => {
    await as({}, { isOffice: false }).$transaction(async (tx: any) => {
      expect(await ids(tx.ticket.findMany())).toEqual([1, 3])
      await denied(tx.ticket.create({ data: { title: 'a', ownerId: 2 } }))
      expect((await tx.ticket.create({ data: { title: 'a', ownerId: 1 } })).byId).toBe(1)
    })
  })
})

describe('a capability is held when both hold it', () => {
  const caps = (...c: string[]) => ({ capabilities: c })
  test('read, write and grant', async () => {
    const all = caps('Pay.read', 'Pay.update')
    expect(await ids(as(all, all).pay.findMany())).toEqual([1])
    await denied(as(all, caps('Pay.update')).pay.findMany())
    await denied(as(caps('Pay.update'), all).pay.findMany())
    await denied(as(all, caps('Pay.read')).pay.update({ where: { id: 1 }, data: { amount: 2 } }))
    expect((await as(all, all).pay.update({ where: { id: 1 }, data: { amount: 2 } })).amount).toBe(2)

    await denied(as(all, caps('Pay.read')).role.create({ data: { grants: ['Pay.update'] } }))
    expect((await as(all, caps('Pay.read')).role.create({ data: { grants: ['Pay.read'] } })).grants).toEqual(['Pay.read'])
    expect(db.$capabilitiesFor(pairOf(all, caps('Pay.read'))).held).toEqual(['Pay.read'])
  })
})

describe('who the row and the trail name', () => {
  test('a stamp is the person; the trail files the bot as actor and the person as subject', async () => {
    const pair = as({ crew: 'red' }, { crew: 'blue', type: 'bot' })
    const made = await pair.ticket.create({ data: { title: 'stamped', ownerId: 1 } })
    expect([made.byId, made.crewIn]).toEqual([1, 'red'])
    expect((await pair.ticket.update({ where: { id: made.id }, data: { title: 's2' } })).editId).toBe(1)
    await pair.asSystem().ticket.update({ where: { id: 2 }, data: { title: 'by system' } })
    await db.$setAuth({ ...PERSON }).ticket.update({ where: { id: 1 }, data: { title: 'by person' } })
    await pair.$audit({ operation: 'looked', model: 'Ticket' })
    await drainPendingLogs()

    const rows = await sys.auditTrail.findMany({ where: { recordId: { in: [String(made.id), '1', '2'] } } })
    const who  = (rid: string, operation: string) => rows
      .filter((r: any) => r.recordId === rid && r.operation === operation)
      .map((r: any) => [String(r.actorId), r.actorType, r.subjectId == null ? null : String(r.subjectId)]).at(-1)
    expect(who(String(made.id), 'create')).toEqual(['99', 'bot', '1'])
    expect(who(String(made.id), 'update')).toEqual(['99', 'bot', '1'])
    expect(who('2', 'update')).toEqual(['99', 'bot', '1'])
    expect(who('1', 'update')).toEqual(['1', 'user', null])
    const [event] = await sys.auditTrail.findMany({ where: { operation: 'looked' } })
    expect([String(event.actorId), String(event.subjectId)]).toEqual(['99', '1'])
  })

  test('a query event names them the same way, and an ordinary one has no subject', async () => {
    const seen: any[] = []
    const stop = db.$tapQuery((e: any) => seen.push(e))
    await as().public.findMany()
    await db.$setAuth({ ...PERSON }).public.findMany()
    stop()
    expect([seen[0].actorId, seen[0].subjectId]).toEqual([99, 1])
    expect(seen.at(-1).actorId).toBe(1)
    expect('subjectId' in seen.at(-1)).toBe(false)
  })

  test('asSystem() from a pair still bypasses policy', async () => {
    expect(await ids(as({}, { isOffice: false }).asSystem().ticket.findMany())).toEqual([1, 2, 3])
  })
})

describe('asked about somebody else, and carried on', () => {
  test('$readAs, $levelOf, $checkWrite, $scopedBy and a re-scope by spread', async () => {
    const row = await sys.ticket.findUnique({ where: { id: 2 } })
    expect((await db.$readAs('ticket', row, pairOf()))?.id).toBe(2)
    expect(await db.$readAs('ticket', row, pairOf({}, { isOffice: false }))).toBeNull()
    expect(await db.$readAs('ticket', row, pairOf({ isOffice: false }))).toBeNull()
    const open = await sys.ticket.findUnique({ where: { id: 3 } })
    expect((await db.$readAs('ticket', open, pairOf({}, { isOffice: false }))).secret).toBeUndefined()

    expect(db.$levelOf('ticket', pairOf({ isAdmin: true }))).toBe(4)
    expect(db.$levelOf('ticket', pairOf({}, { isAdmin: true }))).toBe(4)
    expect(db.$levelOf('ticket', pairOf({ isAdmin: true }, { isAdmin: true }))).toBe(5)

    const narrow = pairOf({}, { isOffice: false })
    expect((await db.$setAuth(narrow).$checkWrite('ticket', 'update', row)).ok).toBe(false)
    expect((await db.$setAuth(pairOf()).$checkWrite('ticket', 'update', row)).ok).toBe(true)
    expect(await ids(db.$setAuth({ ...narrow, extra: 1 }).ticket.findMany())).toEqual([1, 3])
    expect(await ids(db.$scopedBy({ x: 1 }).$setAuth(narrow).ticket.findMany())).toEqual([1, 3])
  })

  test('a malformed delegate reaches nothing, and never the person alone', async () => {
    const good = pairOf()
    for (const bad of [
      { ...PERSON, [DELEGATE]: undefined }, { ...PERSON, [DELEGATE]: {} }, { ...good, id: 2 },
      { ...PERSON, [DELEGATE]: { id: 99, type: 'bot', standing: { id: 99 } } },
    ]) {
      expect(() => db.$setAuth(bad)).toThrow(/malformed/)
      expect(() => db.$scopedBy({ x: 1 }).$setAuth(bad)).toThrow(/malformed/)
      expect(() => db.$levelOf('public', bad)).toThrow(/malformed/)
      expect(await db.$readAs('public', { id: 1, name: 'x' }, bad)).toBeNull()
      expect(() => db.$capabilitiesFor(bad)).toThrow(/malformed/)
      await denied(db.$claimsFor(bad))
    }
  })

  test('an evaluation that skipped the split is refused', () => {
    const node = { type: 'auth', field: 'isOffice' }
    expect(() => evalJs(node, { auth: pairOf(), shapes: null }, {}, 'X')).toThrow(/did not split/)
  })
})

describe('a tenant', () => {
  const TENANTED = `
    tenancy { strategy row  column accountId  claim accountId }
    model Account { id Int @id  name String  @@tenant(none)  @@gate(0) }
    model User { id Int @id  @@auth  @@tenant(none)  @@gate(0) }
    model Doc  { id Int @id  accountId Int  title String  @@gate(3) }
    view DocTotal { accountId Int  n Int  @@gate(3)  @@tenant(column: "accountId")
      @@sql("SELECT accountId, COUNT(*) AS n FROM doc GROUP BY accountId") }
  `
  test('two standings in two tenants read nothing', async () => {
    const t = await createClient({ schema: TENANTED, db: ':memory:' })
    for (const [id, accountId] of [[1, 1], [2, 2]]) {
      await t.asSystem().account.create({ data: { id, name: 'a' } })
      await t.asSystem().doc.create({ data: { id, title: 'd', accountId } })
    }
    const read = (a: any, b: any) => ids(t.$setAuth(delegated({ id: 1, role: 'u', accountId: a }, { id: 9, role: 'u', accountId: b })).doc.findMany())
    expect(await read(1, 1)).toEqual([1])
    expect(await read(1, 2)).toEqual([])
    expect(await read(2, 1)).toEqual([])
    expect(await read(1, undefined)).toEqual([])
    const totals = (a: any, b: any) => t.$setAuth(delegated({ id: 1, role: 'u', accountId: a }, { id: 9, role: 'u', accountId: b })).docTotal.findMany()
    expect((await totals(1, 1)).map((r: any) => r.n)).toEqual([1])
    expect(await totals(1, 2)).toEqual([])
    const system = t.$setAuth(delegated({ id: 1, accountId: 1 }, { id: 9, accountId: 2 })).asSystem()
    expect(await ids(system.doc.findMany())).toEqual([])
    t.$close()
  })

  test('a registry resolving by claim needs both to name one', () => {
    const by = { kind: 'claim', name: 'shop' }
    const of = (a: any, b: any) => tenantFrom(by, { principal: delegated({ id: 1, shop: a }, { id: 9, shop: b }) })
    expect(of('x', 'x')).toBe('x')
    expect(of('x', 'y')).toBeNull()
    expect(of('x', undefined)).toBeNull()
  })
})

test('a grandparent hidden from the bot alone does not turn the person\'s refusal into a pass', async () => {
  const c = await createClient({ db: ':memory:', schema: `
    model User { id Int @id  isOffice Boolean?  @@auth  @@gate(0) }
    model Site { id Int @id  closedAt String?  crews Crew[]  @@gate(3)  @@allow(read, auth().isOffice) }
    model Crew { id Int @id  siteId Int  site Site @relation(fields: [siteId], references: [id])  shifts Shift[]  @@gate(3) }
    model Shift { id Int @id  crewId Int  crew Crew @relation(fields: [crewId], references: [id])
      @@gate(3)  @@allow(read, true)  @@allow(create, crew.site.closedAt == null) }
  ` })
  await c.asSystem().site.create({ data: { id: 1, closedAt: 'yes' } })
  await c.asSystem().site.create({ data: { id: 2 } })
  for (const id of [1, 2]) await c.asSystem().crew.create({ data: { id, siteId: id } })
  const office = { id: 1, role: 'u', isOffice: true }, bot = { id: 9, role: 'u' }
  const make = (auth: object, crewId: number) => refused(c.$setAuth(auth).shift.create({ data: { crewId } }))
  expect(await make({ ...office }, 1)).toBe('AccessDeniedError')
  expect(await make({ ...bot }, 1)).toBeNull()
  expect(await make(delegated(office, bot), 1)).toBe('AccessDeniedError')
  expect(await make(delegated(office, bot), 2)).toBeNull()
  c.$close()
})

// ─── the property (`IDEAS/bot-principal.md` 1.4) ─────────────────────────────
//
// What a pair reads is what each reads alone, intersected, and what it may do is
// a subset of what each may. The expected answer is each standing run through an
// ordinary client, so nothing the pair's own path does can move it.

function rng(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const accessorOf = (name: string) => name[0].toLowerCase() + name.slice(1)
const ROLLBACK = new Error('rollback')

async function graded(client: any, sys: any, models: any[], rowsOf: Map<string, any[]>, principal: any) {
  const c = client.$setAuth(principal)
  const out = new Map<string, any>()
  const attempt = async (fn: () => Promise<any>) => {
    try { return !!(await fn()) }
    catch (e: any) { if (e.name === 'AccessDeniedError' || e.status === 403 || e.status === 401) return false; throw e }
  }
  for (const m of models) {
    const a = accessorOf(m.name), rows = rowsOf.get(m.name)!, id = m.idField
    // A refusal is the empty set: a gate answers for every row at once.
    const read = new Map<any, string[]>()
    try { for (const r of await c[a].findMany({ orderBy: { [id]: 'asc' } })) read.set(r[id], Object.keys(r).sort()) }
    catch (e: any) { if (e.name !== 'AccessDeniedError') throw e }
    let count = 0
    try { count = await c[a].count() } catch (e: any) { if (e.name !== 'AccessDeniedError') throw e }

    const may: Record<string, boolean> = {}
    for (const row of rows) for (const op of ['create', 'update', 'delete'])
      may[`${op} ${row[id]}`] = (await c.$checkWrite(a, op, row)).ok
    // Two of them for real, each undone.
    const row = rows[0]
    for (const [verb, run] of [
      ['patched', m.patch && ((tx: any) => tx[a].update({ where: { [id]: row[id] }, data: { [m.patch]: row[m.patch] } }))],
      ['removed', async (tx: any) => { await tx[a].delete({ where: { [id]: row[id] } }); return !(await sys[a].findFirst({ where: { [id]: row[id] } })) }],
    ] as const) {
      if (!run) continue
      let did = false
      await c.$transaction(async (tx: any) => { did = await attempt(() => run(tx)).catch(() => false); throw ROLLBACK })
        .catch((e: any) => { if (e !== ROLLBACK) throw e })
      may[verb] = did
    }
    out.set(m.name, { read, count, may })
  }
  return out
}

async function holds(client: any, sys: any, models: any[], rowsOf: Map<string, any[]>, pairs: any[]) {
  const seen = { both: 0, narrowed: 0, did: 0, refused: 0 }
  for (const pair of pairs) {
    const [person, bot] = standingsOf(pair)!
    // The pair first, so no answer it gives is one a half already cached.
    const got = await graded(client, sys, models, rowsOf, pair)
    const p   = await graded(client, sys, models, rowsOf, { ...person })
    const b   = await graded(client, sys, models, rowsOf, { ...bot })
    for (const { name } of models) {
      const [g, x, y] = [got, p, b].map(r => r.get(name)!)
      const at   = `${name} as ${JSON.stringify(person)} through ${JSON.stringify(bot)}`
      const want = [...x.read.keys()].filter(k => y.read.has(k))
      expect([...g.read.keys()], at).toEqual(want)
      expect(g.count, at).toBe(want.length)
      for (const k of want) expect(g.read.get(k), at).toEqual(x.read.get(k)!.filter((f: string) => y.read.get(k)!.includes(f)))
      for (const [what, ok] of Object.entries(g.may)) {
        if (ok) { expect([x.may[what], y.may[what]], `${what} ${at}`).toEqual([true, true]); seen.did++ }
        else if (x.may[what] !== y.may[what]) seen.refused++
      }
      if (want.length) seen.both++
      if (want.length !== x.read.size || want.length !== y.read.size) seen.narrowed++
    }
  }
  return seen
}

const PATCHABLE = new Set(['id', 'unique', 'immutable', 'guarded', 'system', 'computed', 'from', 'derived', 'updatedAt',
  'encrypted', 'secret', 'hashed', 'generated', 'personal', 'sequence'])
const describeModels = (schema: any, accessors: string[]) => schema.models
  .filter((m: any) => accessors.includes(accessorOf(m.name)))
  .map((m: any) => ({
    name:    m.name,
    idField: m.fields.find((f: any) => f.attributes.some((a: any) => a.kind === 'id'))?.name,
    patch:   m.fields.find((f: any) => f.type.kind === 'scalar' && !f.type.array && ['String', 'Int', 'Boolean'].includes(f.type.name) &&
               !f.attributes.some((a: any) => PATCHABLE.has(a.kind)))?.name,
  }))
  .filter((m: any) => m.idField)

describe('what a pair reaches is within what each reaches', () => {
  test('over example\'s models', async () => {
    const env = await createTestEnv({
      schema: join(fileURLToPath(new URL('.', import.meta.url)), '../../../example/db/schema.lite'),
      autoFactories: true, seed: 1, now: '2026-06-01T12:00:00.000Z', encryptionKey: 'deadbeef'.repeat(8),
    }) as any
    const accessors = Object.keys(env.factories).sort()
    await env.setup(async ({ factories }: any) => {
      for (const a of accessors) for (let i = 0; i < 2; i++) { try { await factories[a].createOne() } catch { break } }
    })
    const sys = env.system
    // The factories leave an optional owner empty, and a rule naming one is half of what is graded.
    const users = await sys.user.findMany({ limit: 2 })
    for (const [i, c] of (await sys.customer.findMany()).entries())
      await sys.customer.update({ where: { id: c.id }, data: { userId: users[i % 2].id } })
    const rowsOf = new Map<string, any[]>()
    const models: any[] = []
    for (const m of describeModels(env.schema, accessors)) {
      const rows = await sys[accessorOf(m.name)].findMany({ limit: 3 }).catch(() => [])
      if (rows.length) { rowsOf.set(m.name, rows); models.push(m) }
    }
    expect(models.length).toBeGreaterThan(40)

    const people = [...new Set((await sys.customer.findMany()).map((c: any) => c.userId).filter((v: any) => v != null))]
    const carts  = (await sys.cart.findMany()).map((c: any) => c.id)
    expect(people.length).toBeGreaterThan(1)
    const random = rng(2589)
    const pick   = <T,>(xs: T[]) => xs[Math.floor(random() * xs.length)]
    const claims = () => {
      const out: any = {
        role: pick([undefined, 'user', 'admin']), isStaff: pick([true, true, false, undefined]),
        isAdmin: pick([true, false, undefined]), isSystemAdmin: pick([true, false, false, false]),
        cartId: pick([...carts, undefined]), verifiedAt: pick(['2026-01-01', '2026-01-01', null, undefined]),
      }
      for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
      return out
    }
    const pairs = Array.from({ length: 12 }, () => delegated({ id: pick(people), ...claims() }, { id: 'bot', userType: 'bot', ...claims() }))
    const seen  = await holds(env.db, sys, models, rowsOf, pairs)
    // Neither side of the property was vacuous.
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(20)
    await env.close?.()
  }, 60_000)

  test('over rules that negate a claim, read a level and cross a relation', async () => {
    const rules = [
      `@@deny(all, auth().isField == true)  @@allow(all, true)`,
      `@@allow(all, auth().isField != true)`,
      `@@allow(all, auth().isField == null || ownerId == auth().id)`,
      `@@allow(all, auth().isOffice ? ownerId == auth().id : qty > 1)`,
      `@@allow(all, auth().level < 5)`,
      `@@allow(all, qty in auth().quantities)`,
      `@@allow(all, !(auth().crew == crew))`,
      `@@allow(all, parent.crew == auth().crew)`,
      `@@allow(all, check(parent))`,
      `@@allow(all, kids.some(crew == auth().crew))`,
      `@@allow(all, kids.every(crew != auth().crew))`,
      `@@allow(read, true)  @@allow(all, auth().type != 'bot')`,
    ]
    const schema = `
      model User { id Int @id  isField Boolean?  isOffice Boolean?  crew String?  type String?  quantities Int[]  @@auth  @@gate(0) }
      model Parent { id Int @id  crew String?  isField Boolean?  @@gate(3)  @@allow(all, crew == auth().crew)
        ${rules.map((_, i) => `r${i}s R${i}[]`).join('\n')} }
      ${rules.map((rule, i) => `
        model R${i} { id Int @id  ownerId Int?  qty Int?  crew String?
          hidden String? @allow(read, auth().isField != true || ownerId == auth().id)
          parentId Int?  parent Parent? @relation(fields: [parentId], references: [id])
          kids K${i}[]
          @@gate(3)  ${rule} }
        model K${i} { id Int @id  crew String?  upId Int  up R${i} @relation(fields: [upId], references: [id])  @@gate(3)  @@allow(all, crew != auth().crew) }`).join('\n')}
    `
    const c = await createClient({ schema, db: ':memory:' })
    const s = c.asSystem()
    const random = rng(41)
    const pick   = <T,>(xs: T[]) => xs[Math.floor(random() * xs.length)]
    for (const [id, crew] of [[1, 'red'], [2, 'blue']]) await s.parent.create({ data: { id, crew } })
    for (let i = 0; i < rules.length; i++) for (let id = 1; id <= 6; id++) {
      await s[`r${i}`].create({ data: { id, ownerId: pick([1, 2, null]), qty: pick([1, 2, 3, null]), crew: pick(['red', 'blue', null]), hidden: 'h', parentId: pick([1, 2, null]) } })
      for (let k = 0; k < id % 3; k++) await s[`k${i}`].create({ data: { crew: pick(['red', 'blue']), upId: id } })
    }
    const models = describeModels(c.$schema, Object.keys(Object.fromEntries(c.$schema.models.map((m: any) => [accessorOf(m.name), 1]))))
      .filter((m: any) => m.name !== 'User')
    const rowsOf = new Map<string, any[]>()
    for (const m of models) rowsOf.set(m.name, (await s[accessorOf(m.name)].findMany()).slice(0, 6))
    const claims = () => {
      const out: any = { role: 'u', isField: pick([true, false, undefined]), isOffice: pick([true, false, undefined]), isAdmin: pick([true, false]),
        crew: pick(['red', 'blue', undefined]), quantities: pick([[1], [2, 3], []]) }
      for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
      return out
    }
    const pairs = Array.from({ length: 20 }, () => delegated({ id: pick([1, 2]), ...claims() }, { id: 99, type: pick(['bot', 'peer']), ...claims() }))
    const seen  = await holds(c, s, models, rowsOf, pairs)
    for (const n of Object.values(seen)) expect(n).toBeGreaterThan(50)
    c.$close()
  }, 60_000)
})
