// test/delegate.test.ts — a bot acts for a person (`FJS-D2589`).
//
// A call goes through only where both may make it. Litestone grades the pair;
// what is junction's is carrying it whole: building it, asking each side what it
// holds, keying on it, and refusing where it would be dropped. Against a real
// client and a real app, and every refusal beside the call that is admitted.

import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createClient, GatePlugin } from '../../litestone/src/index.js'
import { createApp, createService, membershipClaim, heldClaims, applyClaims, sessionGateLevel, refuseDelegated,
         delegateOf, isDelegated, $ } from '../index.ts'
import { callerKey } from '../src/auth/delegation.ts'
import { requireRole } from '../src/core/hooks-builtin.ts'
import { rateLimit }   from '../src/core/hooks-resilience.ts'
import { enterRequest } from '../src/core/context.ts'
import { scopeRefusal } from '../src/core/service.ts'
import { auditPlugin as audit } from '../src/plugins/audit/index.ts'
import { webhooks, createSqliteWebhookStore } from '../src/plugins/webhooks/index.ts'
import { channels }  from '../src/transport/channels.ts'
import { auditDatabase } from './audit-trail-model.ts'

const tick   = () => new Promise(r => setImmediate(r))
const settle = () => new Promise(r => setTimeout(r, 60))
const rowsOf = (r: unknown): any[] => (r as { data: any[] }).data

const USERS: Record<string, Record<string, unknown>> = {
  ada:    { role: 'staff', isAdmin: true },
  mel:    { role: 'staff' },
  office: { userType: 'bot', role: 'staff' },
  boss:   { userType: 'bot', role: 'staff', isAdmin: true },
  junior: { userType: 'bot' },
}
const session = (id: string) => ({ id, userType: 'user', authMethod: 'session', ...USERS[id] }) as any
const auth = (gone: Set<string>) => ({
  async sessionFor(id: string) { return USERS[id] && !gone.has(id) ? { ...session(id), authMethod: 'created' } : null },
  async verifySession(token: string) { return USERS[token] ? session(token) : null },
}) as any

const SCHEMA = (dir: string) => `
  database main { path ":memory:" }
  ${auditDatabase(dir)}

  claim siteId from Employee(userId).siteId
  claim perks

  model User { id String @id  @@auth  @@gate(0) }
  model Employee { id Int @id  userId String @unique  user User @relation(fields: [userId], references: [id])  siteId Int  @@gate(0) }

  model Invoice { id Int @id  total Int   @@gate(5) }
  model Ticket  { id Int @id  title String  ownerId String?  @@trail(audit)  @@gate(4) }
  model Shift   { id Int @id  siteId Int  note String  @@gate(1)  @@allow(read, siteId == auth().siteId) }
  model Perk    { id Int @id  note String  @@gate(1)  @@allow(read, auth().perks == true) }
`

interface Opts { start?: boolean; principal?: any; claims?: any; configure?: (app: any) => void }
async function harness(o: Opts = {}) {
  const dir  = mkdtempSync(join(tmpdir(), 'fjs-delegate-'))
  const gone = new Set<string>()
  const db: any = await createClient({ schema: SCHEMA(dir), resolveFrom: dir, plugins: [new GatePlugin({ getLevel: sessionGateLevel as never })] })
  const sys = db.asSystem()
  for (const id of Object.keys(USERS)) await sys.user.create({ data: { id } })
  let n = 0
  for (const [userId, siteId] of [['ada', 7], ['mel', 7], ['office', 7], ['boss', 9]] as const)
    await sys.employee.create({ data: { id: ++n, userId, siteId } })
  await sys.invoice.create({ data: { id: 1, total: 900 } })
  await sys.ticket.create({ data: { id: 1, title: 'gate', ownerId: 'mel' } })
  await sys.shift.create({ data: { id: 1, siteId: 7, note: 'seven' } })
  await sys.shift.create({ data: { id: 2, siteId: 9, note: 'nine' } })
  await sys.perk.create({ data: { id: 1, note: 'perk' } })
  const app: any = createApp({ db, auth: auth(gone), principal: o.principal, config: { port: 0 }, logLevel: 'silent' } as any)
  for (const [name, model] of [['invoices', 'Invoice'], ['tickets', 'Ticket'], ['shifts', 'Shift'], ['perks', 'Perk']])
    app.services.register(createService({ name, model } as any))
  o.configure?.(app)
  if (o.start) await app.start()
  else await app._startForTest()
  return { app, db, sys, gone, dir, done: () => rmSync(dir, { recursive: true, force: true }) }
}
const within = async (o: Opts, fn: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) => {
  const h = await harness(o)
  try { await fn(h) } finally { h.done() }
}

describe('building the pair', () => {
  test('withDelegate answers the person, frozen, with the bot beside them', () => within({}, async ({ app }) => {
    const pair = await app.withDelegate(session('ada'), 'office')
    expect(pair.id).toBe('ada')
    expect(Object.keys(pair)).toEqual(Object.keys(session('ada')))
    expect(delegateOf(pair)).toMatchObject({ id: 'office', type: 'bot', standing: { id: 'ada', role: 'staff' } })
    expect(Object.isFrozen(pair)).toBe(true)
    expect(isDelegated(JSON.parse(JSON.stringify(pair)))).toBe(false)
  }))

  test('it refuses a bot that is gone, a person, a second bot and a support episode', () => within({}, async ({ app, gone }) => {
    await expect(app.withDelegate(session('ada'), 'nobody')).rejects.toMatchObject({ code: 'PRINCIPAL_MISSING' })
    gone.add('office')
    await expect(app.withDelegate(session('ada'), 'office')).rejects.toMatchObject({ code: 'PRINCIPAL_MISSING' })
    await expect(app.withDelegate(session('ada'), 'mel')).rejects.toMatchObject({ status: 403 })
    const pair = await app.withDelegate(session('ada'), 'boss')
    await expect(app.withDelegate(pair, 'junior')).rejects.toMatchObject({ status: 403 })
    const episode = { ...session('mel'), support: { operatorId: 'ada', episodeId: 'e', reason: 'r', endsAt: 'x' } }
    await expect(app.withDelegate(episode, 'boss')).rejects.toMatchObject({ status: 403 })
    await expect(app.withDelegate(null, 'boss')).rejects.toThrow(/names nobody/)
  }))

  test('runAs takes one for a person alone, and a nested runAs of the same person keeps it', () => within({}, async ({ app }) => {
    const on = (u: any) => delegateOf(u)?.id ?? null
    await app.runAs('ada', { delegate: 'office' }, async (user: any) => {
      expect(on(user)).toBe('office')
      expect(on(app.principal())).toBe('office')
      expect(await app.runAs('ada', on)).toBe('office')
      expect(await app.runAs('ada', { delegate: null }, on)).toBeNull()
      expect(await app.runAs('mel', on)).toBeNull()
    })
    expect(await app.runAs('ada', on)).toBeNull()
    await expect(app.runAs(null, { delegate: 'office' }, on)).rejects.toThrow(/needs a userId/)
    await expect(app.runAs('ada', { delegate: undefined }, on)).rejects.toThrow(/name the bot/)
    await expect(app.runAs('ada', { delegate: 'office', attestedBy: { id: 'k', type: 'device' } }, on)).rejects.toThrow(/attestedBy/)
    await expect(app.runAs(null, { delegate: 'office', operator: { id: 'o', type: 'console' } }, on)).rejects.toThrow(/operator/)
  }))
})

describe('both must allow', () => {
  test('a gate: the person may, the bot may not, and the other way round', () => within({}, async ({ app }) => {
    const read = (user: any) => app.service('invoices').get(1, { user })
    expect((await read(session('ada'))).total).toBe(900)
    expect((await read(await app.withDelegate(session('ada'), 'boss'))).total).toBe(900)
    await expect(read(await app.withDelegate(session('ada'), 'office'))).rejects.toMatchObject({ status: 403 })
    await expect(read(await app.withDelegate(session('mel'), 'boss'))).rejects.toMatchObject({ status: 403 })
  }))

  test('a method gate, over a model and over none, and a role', () => within({ configure: app => {
    for (const [name, extra] of [['books', { model: 'Ticket' }], ['tools', { model: null }]] as const)
      app.services.register(createService({ name, ...extra, methods: [{ method: 'close', gate: 5, read: true }], close: async () => ({ ok: true }) } as any))
    app.services.register(createService({ name: 'desk', methods: ['find'], hooks: { before: { find: [requireRole('staff')] } }, find: async () => [] } as any))
  } }, async ({ app }) => {
    for (const name of ['books', 'tools']) {
      const close = (user: any) => enterRequest({ origin: 'internal', user } as any, () => app.service(name).call('close'))
      expect(await close(await app.withDelegate(session('ada'), 'boss'))).toMatchObject({ ok: true })
      await expect(close(await app.withDelegate(session('ada'), 'office'))).rejects.toMatchObject({ status: 403 })
      await expect(close(await app.withDelegate(session('mel'), 'boss'))).rejects.toMatchObject({ status: 403 })
    }
    const desk = (user: any) => app.service('desk').find({}, { user })
    await desk(await app.withDelegate(session('mel'), 'office'))
    await expect(desk(await app.withDelegate(session('mel'), 'junior'))).rejects.toMatchObject({ status: 403 })
  }))

  test('a scope is asked of each side', async () => {
    const svc  = createService({ name: 'x', methods: [{ method: 'go', scope: 'a' }], go: async () => 1 } as any)
    await within({}, async ({ app }) => {
      const scoped = { ...session('ada'), scopes: ['b'] }
      USERS.keyed = { userType: 'bot', scopes: ['b'] }
      expect(scopeRefusal(svc, 'go', await app.withDelegate(scoped, 'office'))).toMatch(/cannot call it|needs/)
      expect(scopeRefusal(svc, 'go', await app.withDelegate(session('ada'), 'keyed'))).toMatch(/cannot call it|needs/)
      delete USERS.keyed
      expect(scopeRefusal(svc, 'go', await app.withDelegate(session('ada'), 'office'))).toBeNull()
    })
  })
})

describe('what each side holds', () => {
  test('a claim the schema reads off a row is read by each side\'s own id', () => within({}, async ({ app }) => {
    const notes = async (user: any) => rowsOf(await app.service('shifts').find({}, { user })).map(r => r.note)
    expect(await notes(session('ada'))).toEqual(['seven'])
    expect(await notes(await app.withDelegate(session('ada'), 'office'))).toEqual(['seven'])
    // At site 9 itself, and with no employee row: neither shares ada's site.
    expect(await notes(await app.withDelegate(session('ada'), 'boss'))).toEqual([])
    expect(await notes(await app.withDelegate(session('ada'), 'junior'))).toEqual([])
  }))

  test('the app\'s resolver is asked once per side, as that side, and leaves nothing of the bot\'s behind', async () => {
    const asked: any[] = []
    const principal = async (ctx: any, user: any) => {
      asked.push([user?.id, isDelegated(user), ctx.user?.id, ctx.app?.principal()?.id])
      ctx.locals.who = user?.id
      const mine = await ($.db as any).employee.findFirst({ where: { userId: user.id } })
      return { perks: user.id !== 'junior', mine: mine?.siteId ?? null }
    }
    await within({ principal, configure: app => app.services.register(createService({
      name: 'peek', methods: ['find'],
      find: async (ctx: any) => [{ who: ctx.locals.who, me: ctx.user.id, mine: ctx.user.mine, bot: delegateOf(ctx.user)?.standing,
        level: (ctx.user as any).isAdmin, seen: ($.db as any).$auth ? isDelegated(($.db as any).$auth) : null }],
    } as any)) }, async ({ app }) => {
      const pair = await app.withDelegate(session('ada'), 'boss')
      const [row] = rowsOf(await app.service('peek').find({}, { user: pair }))
      expect(asked).toEqual([['ada', false, 'ada', 'ada'], ['boss', false, 'boss', 'boss']])
      expect(row).toMatchObject({ who: 'ada', me: 'ada', mine: 7, bot: { id: 'ada', mine: 9, perks: true } })
      expect(row.seen).toBe(true)

      // The claim itself decides a row for both.
      const perks = async (user: any) => rowsOf(await app.service('perks').find({}, { user })).length
      expect(await perks(pair)).toBe(1)
      expect(await perks(await app.withDelegate(session('ada'), 'junior'))).toBe(0)

      asked.length = 0
      await app.service('peek').find({}, { user: session('ada') })
      expect(asked).toHaveLength(1)
    })
  })

  test('a resolver that throws for the bot refuses the call, and the pair stays on it', async () => {
    const seen: any[] = []
    const principal = async (_: any, user: any) => { if (user.id === 'office') throw new Error('no answer'); return {} }
    await within({ principal }, async ({ app }) => {
      app.hooks({ error: { all: [(ctx: any) => { seen.push(delegateOf(ctx.user)?.id) }] } })
      await app.service('tickets').get(1, { user: session('mel') })
      await expect(app.service('tickets').get(1, { user: await app.withDelegate(session('mel'), 'office') })).rejects.toThrow()
      await app.withDelegate(session('mel'), 'boss').then((user: any) => app.service('tickets').get(1, { user }))
      for (const id of seen) expect(id).toBe('office')
    })
  })

  test('a method\'s claims: must be held by both, and one side\'s claims are not re-scoped by hand', async () => {
    const principal = async (_: any, user: any) => user.id === 'junior' ? {} : { license: 'x' }
    await within({ principal, configure: app => app.services.register(createService({
      name: 'kit', model: null, methods: [{ method: 'use', claims: ['license'], gate: 0, read: true }, { method: 'held', gate: 0 }, { method: 'apply', gate: 0 }],
      use: async () => ({ ok: true }), held: async (ctx: any) => heldClaims(ctx),
      apply: async (ctx: any) => { applyClaims(ctx, $.db, { a: 1 }); return {} },
    } as any)) }, async ({ app }) => {
      const kit = (method: string, user: any) => enterRequest({ origin: 'internal', user } as any, () => app.service('kit').call(method))
      expect(await kit('use', await app.withDelegate(session('ada'), 'office'))).toMatchObject({ ok: true })
      await expect(kit('use', await app.withDelegate(session('ada'), 'junior'))).rejects.toMatchObject({ status: 403 })
      expect(await kit('held', session('ada'))).toMatchObject({ license: 'x' })
      for (const m of ['held', 'apply'])
        await expect(kit(m, await app.withDelegate(session('ada'), 'office'))).rejects.toMatchObject({ status: 403 })
    })
  })
})

describe('row tenancy', () => {
  const TENANTED = `
    tenancy { strategy row  column workspaceId  claim workspaceId }
    model Member  { id Int @id  workspaceId String  userId String  role String  @@tenant(none) }
    model Project { id Int @id  workspaceId String  name String }
  `
  test('a bot outside the workspace is refused by name, and one inside it is not', async () => {
    const db: any = await createClient({ db: ':memory:', schema: TENANTED })
    const sys = db.asSystem()
    let n = 0
    for (const [workspaceId, userId] of [['w1', 'ada'], ['w1', 'office'], ['w2', 'boss'], ['w2', 'ada']])
      await sys.member.create({ data: { id: ++n, workspaceId, userId, role: 'member' } })
    await sys.project.create({ data: { id: 1, workspaceId: 'w1', name: 'one' } })
    await sys.project.create({ data: { id: 2, workspaceId: 'w2', name: 'two' } })
    const app: any = createApp({ db, auth: auth(new Set()), logLevel: 'silent', principal: membershipClaim({
      tenantFrom: () => null, model: 'member', subject: 'userId', tenant: 'workspaceId', standing: 'role' }) } as any)
    app.services.register(createService({ name: 'projects', model: 'Project' } as any))
    await app._startForTest()
    const names = (bot: string | null, tenant: string) => app.runAs('ada', { delegate: bot, tenant }, async () =>
      rowsOf(await app.service('projects').find({})).map(r => r.name))
    expect(await names(null, 'w1')).toEqual(['one'])
    expect(await names('office', 'w1')).toEqual(['one'])
    expect(await names('boss', 'w2')).toEqual(['two'])
    await expect(names('boss', 'w1')).rejects.toThrow(/bot acting for you does not belong/)
    await expect(names('office', 'w2')).rejects.toMatchObject({ status: 403 })
  })
})

describe('what keys on a caller', () => {
  test('a cached answer, an idempotency key and a rate limit are the pair\'s own', async () => {
    let reads = 0, writes = 0
    await within({ configure: app => {
      const limit = rateLimit({ max: 1, window: '1 minute' } as any)
      app.services.register(createService({ name: 'cached', methods: ['find'], cache: true,
        find: async (ctx: any) => [{ n: ++reads, for: callerKey(ctx.user) }] } as any))
      app.services.register(createService({ name: 'keyed', methods: ['find'], cache: { keyBy: (ctx: any) => `cached2:${ctx.user.id}` },
        find: async () => [{ n: ++reads }] } as any))
      app.services.register(createService({ name: 'writes', methods: ['create'], create: async () => ({ n: ++writes }) } as any))
      app.services.register(createService({ name: 'slow', methods: ['find'], hooks: { before: { find: [limit] } }, find: async () => [] } as any))
    } }, async ({ app }) => {
      const mel = session('mel'), pair = await app.withDelegate(mel, 'office'), other = await app.withDelegate(mel, 'boss')
      for (const name of ['cached', 'keyed']) {
        const n = async (user: any) => rowsOf(await app.service(name).find({}, { user }))[0].n
        const [a, b, c] = [await n(mel), await n(pair), await n(other)]
        expect(new Set([a, b, c]).size).toBe(3)
        expect([await n(mel), await n(pair)]).toEqual([a, b])
      }
      const create = async (user: any) => (await enterRequest({ origin: 'http', user, idempotencyKey: 'k' } as any, () => app.service('writes').create({ a: 1 }))).n
      const first = await create(mel)
      expect(await create(mel)).toBe(first)
      expect(await create(pair)).not.toBe(first)

      const slow = (user: any) => app.service('slow').find({}, { user })
      await slow(mel); await slow(pair)
      await expect(slow(mel)).rejects.toMatchObject({ status: 429 })
      await expect(slow(pair)).rejects.toMatchObject({ status: 429 })
    })
  })
})

describe('live frames', () => {
  const socket = () => {
    const frames: any[] = []
    return { frames, readyState: 1, send(s: string) { frames.push(JSON.parse(s)); return s.length }, close() {} }
  }
  const live = async (o: { principal?: any; claims?: any }, model: string, sub: string, event: (h: any) => Promise<unknown>, users: (app: any) => Promise<any[]>) => {
    const got: number[] = []
    await within({ principal: o.principal, configure: app => {
      app.configure(channels(() => {}, { claims: o.claims }))
      app.services.register(createService({ name: sub, model, channel: 'all' } as any))
    } }, async h => {
      const sockets = []
      for (const user of await users(h.app)) {
        const s = socket()
        h.app.channel('all').join(await h.app.channels.handleConnection(s as any, user))
        sockets.push(s)
      }
      await event(h); await settle()
      got.push(...sockets.map(s => s.frames.filter(f => String(f.event ?? '').startsWith(sub)).length))
    })
    return got
  }
  const trio = (bots: string[]) => async (app: any) =>
    [session('ada'), ...await Promise.all(bots.map(b => app.withDelegate(session('ada'), b)))]

  test('row mode: a bot does not share its person\'s cohort, and each side\'s claims decide', async () => {
    const make = (h: any) => h.app.service('crews').create({ id: 9, siteId: 7, note: 'new' }, { user: session('ada') })
    expect(await live({}, 'Shift', 'crews', make, trio(['office', 'boss', 'junior']))).toEqual([1, 1, 0, 0])
    const principal = (_: any, u: any) => { if (u.id === 'office') throw new Error('x'); return { perks: u.id !== 'junior' } }
    const perk = (h: any) => h.sys.perk.create({ data: { id: 9, note: 'n' } })
    // The bot whose resolver throws is sent nothing; the person still is.
    expect(await live({ principal }, 'Perk', 'extras', perk, trio(['office', 'boss', 'junior']))).toEqual([1, 0, 1, 0])
  })

  test('row mode: a channel\'s claims are asked of each side', async () => {
    const claims = (_: string, conn: any) => ({ perks: conn.user.id !== 'junior' })
    const perk = (h: any) => h.sys.perk.create({ data: { id: 9, note: 'n' } })
    expect(await live({ claims }, 'Perk', 'extras', perk, trio(['boss', 'junior']))).toEqual([1, 1, 0])
  })

  test('gate mode: a bulk write names no row, and the lower level decides', async () => {
    const bulk = (h: any) => h.sys.invoice.updateMany({ where: {}, data: { total: 1 } })
    expect(await live({}, 'Invoice', 'bills', bulk, trio(['boss', 'office']))).toEqual([1, 1, 0])
  })

  test('a bot is not its person\'s tab', () => within({ configure: app => app.configure(channels(() => {})) }, async ({ app }) => {
    await app.channels.handleConnection(socket(), await app.withDelegate(session('ada'), 'boss'))
    expect(app.channels.localConnectionsOf('ada')).toHaveLength(0)
    await app.channels.handleConnection(socket(), session('ada'))
    expect(app.channels.localConnectionsOf('ada')).toHaveLength(1)
  }))
})

describe('the trail, and what outlives the call', () => {
  test('a write files the bot as actor and the person as subject', () => within({}, async ({ app, sys }) => {
    await app.runAs('mel', { delegate: 'office' }, () => app.service('tickets').create({ id: 2, title: 'a' }))
    await app.runAs('mel', () => app.service('tickets').create({ id: 3, title: 'b' }))
    await tick(); await tick()
    const rows = await sys.auditTrail.findMany({ where: { actorType: { not: 'system' } }, orderBy: { id: 'asc' } })
    expect(rows.map((r: any) => [r.actorId, r.actorType, r.subjectId]))
      .toEqual([['office', 'bot', 'mel'], ['mel', 'user', null]])
  }))

  test('the audit plugin files the same', async () => {
    const db: any = await createClient({ db: ':memory:', schema: `
      model Note { id Int @id  text String }
      model AuditEvent { id Int @id @default(autoincrement())  actorId String?  onBehalfOfId String?  actorType String
        action String  subjectType String  subjectId String  diff Json?  createdAt DateTime @default(now()) }` })
    const app: any = createApp({ db, auth: auth(new Set()), logLevel: 'silent' } as any)
    app.services.register(createService({ name: 'notes', model: 'Note' } as any))
    app.configure(audit({ model: "AuditEvent" }))
    await app._startForTest()
    await app.runAs('mel', { delegate: 'office' }, () => app.service('notes').create({ id: 1, text: 'a' }))
    await app.runAs('mel', () => app.service('notes').create({ id: 2, text: 'b' }))
    expect((await db.asSystem().auditEvent.findMany({})).map((r: any) => [r.actorId, r.onBehalfOfId, r.actorType]))
      .toEqual([['office', 'mel', 'bot'], ['mel', null, 'user']])
  })

  test('refuseDelegated names the bot, and a webhook is not registered under a pair', () => within({
    configure: app => app.configure(webhooks({ store: createSqliteWebhookStore(new Database(':memory:')), events: [] } as any)) }, async ({ app }) => {
    const pair = await app.withDelegate(session('ada'), 'boss')
    expect(() => refuseDelegated({}, pair, 'mint a key')).toThrow(/Cannot mint a key as a bot acting for somebody/)
    expect(() => refuseDelegated({}, session('ada'), 'mint a key')).not.toThrow()
    const register = (delegate: string | null) => app.runAs('ada', { delegate }, () =>
      // An address, since a name is looked up first and a host with no DNS answers that instead.
      app.webhooks.register('https://1.1.1.1/hook', ['tickets.created']))
    await expect(register('boss')).rejects.toThrow(/register a webhook as a bot/)
  }))
})

describe('nothing a request carries makes a pair', () => {
  test('over HTTP: header, body and query', async () => {
    const seen: any[] = []
    await within({ configure: app => app.services.register(createService({
      name: 'whoami', methods: ['find', 'create'],
      find:   async (ctx: any) => { seen.push(ctx.user); return [] },
      create: async (ctx: any) => { seen.push(ctx.user); return {} },
    } as any)) }, async ({ app }) => {
      const claim = JSON.stringify({ id: 'boss', type: 'bot', standing: { id: 'ada', isAdmin: true } })
      const key   = 'frontierjs.delegate'
      const headers = { authorization: 'Bearer ada', 'content-type': 'application/json', 'x-delegate': 'boss',
        [key]: claim, 'x-frontierjs-delegate': claim }
      const ask = (path: string, init: any = {}) => app.http.fetch(new Request(`http://x${path}`, { headers, ...init }))
      await ask('/whoami?$delegate=boss')
      await ask(`/whoami?delegate=boss&${key}=${encodeURIComponent(claim)}`)
      await ask('/whoami', { method: 'POST', body: `{"delegate":"boss","user":{"id":"ada"},"${key}":${claim},"Symbol(${key})":${claim},"__proto__":{"delegate":"boss"}}` })
      expect(seen.length).toBeGreaterThan(1)
      expect(new Set(seen.map(u => u?.id))).toEqual(new Set(['ada']))
      for (const u of seen) expect([isDelegated(u), delegateOf(u)]).toEqual([false, null])
    })
  })

  test('over a socket frame', async () => {
    const seen: any[] = []
    await within({ start: true, configure: app => {
      app.configure(channels(() => {}))
      app.services.register(createService({ name: 'whoami', methods: ['find'], find: async (ctx: any) => { seen.push(ctx.user); return [] } } as any))
    } }, async ({ app }) => {
      const ws = new WebSocket(`ws://localhost:${app.http.port}/ws`, ['fjs', 'fjs.bearer.ada'])
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no })
      await settle()
      const claim = { id: 'boss', type: 'bot', standing: { id: 'ada' } }
      const base  = { type: 'service_call', id: 'c1', service: 'whoami', method: 'find', query: { delegate: 'boss' } }
      ws.send(JSON.stringify({ ...base, delegate: 'boss', user: { id: 'boss' }, headers: { 'x-delegate': 'boss' }, 'frontierjs.delegate': claim }))
      await settle(); await settle()
      ws.close(); await app.stop?.()
    })
    expect(seen.map(u => u?.id)).toEqual(['ada'])
    expect(isDelegated(seen[0])).toBe(false)
  })
})
