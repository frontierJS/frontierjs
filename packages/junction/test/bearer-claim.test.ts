// test/bearer-claim.test.ts
//
// `bearerClaim` — the resolver for a caller who has no session and still owns
// rows, and the one form that ships (`FJS-D343`): the grant row is READ, and
// what reaches a policy is the subject it resolved to, never the token.
//
// Against a real Litestone client, because the claim under test is that a
// schema's own `@@allow` filters on a value this seam put on the principal a
// moment earlier — and the failure that matters, a stranger scoped onto
// somebody else's rows, looks exactly like success from a stub.
//
// Every refusal here is PAIRED with the acceptance one argument away: a live
// grant beside a revoked one, the right token beside a near-miss, a digest made
// for another purpose beside the one made for this column.

import { describe, test, expect } from 'bun:test'

import { createClient } from '../../litestone/src/index.js'
import { fingerprint } from '@frontierjs/toolbelt/bearer'
import { createApp, mergeHookMaps, sessionGateLevel } from '../index.ts'
import { bearerClaim, BEARER, header, authorization, cookie } from '../src/core/bearer.ts'
import { buildService } from '../src/core/service.ts'
import { enterRequest } from '../src/core/context.ts'
import { declaredCallHeaders } from '../src/core/litestone.ts'
import type { ServiceContext } from '../src/core/context.ts'
import { $, setCallDb } from '../index.ts'

const KEY = 'test-app-secret'

// A portal: a grant row points at a client, and every row the client owns
// carries that client's id. The policies compare id to id — the token is not
// in this schema at all, which is the property the design turns on.
const SCHEMA = `
  model PortalLink {
    id        Int       @id @default(autoincrement())
    clientId  Int
    scope     String    @default("forms")
    tokenHash String    @unique @guarded
    expiresAt DateTime?
    revokedAt DateTime?
    @@gate(8)
  }

  model FormResponse {
    id       Int    @id @default(autoincrement())
    clientId Int
    answer   String
    @@gate(0)
    @@allow(read,   clientId == auth().portalClientId)
    @@allow(create, clientId == auth().portalClientId)
  }
`

const resolver = bearerClaim({
  from:    header('x-portal-link'),
  model:   'portalLink',
  column:  'tokenHash',
  subject: 'clientId',
  key:     KEY,
  claims:  { portalClientId: 'clientId', portalScope: 'scope' },
  namedBy: 'the x-portal-link header',
})

const digestOf = (token: string) =>
  fingerprint(token, { key: KEY, purpose: 'portalLink.tokenHash' })

async function seeded() {
  const db: any = await createClient({ db: ':memory:', schema: SCHEMA, claims: ['portalClientId', 'portalScope'] })
  const sys = db.asSystem()

  await sys.portalLink.create({ data: { clientId: 1, tokenHash: await digestOf('live-one'), scope: 'full' } })
  await sys.portalLink.create({ data: { clientId: 2, tokenHash: await digestOf('live-two') } })
  await sys.portalLink.create({ data: { clientId: 1, tokenHash: await digestOf('revoked'), revokedAt: new Date().toISOString() } })
  await sys.portalLink.create({ data: { clientId: 1, tokenHash: await digestOf('expired'), expiresAt: '2001-01-01T00:00:00.000Z' } })

  await sys.formResponse.create({ data: { clientId: 1, answer: 'one' } })
  await sys.formResponse.create({ data: { clientId: 2, answer: 'two' } })
  return db
}

/** An app whose one service answers whatever the caller's client can see, and
 *  reports what the seam put on the call. */
async function appWith(db: unknown) {
  const seen: { user?: unknown; grant?: unknown; level?: number } = {}
  const app = createApp({ db, principal: resolver })
  app.services.register(buildService({
    name: 'answers',
    async find(ctx: ServiceContext) {
      seen.user  = ctx.user
      seen.grant = ctx.locals[BEARER]
      seen.level = sessionGateLevel(ctx.user as never)
      return ($.db as any).formResponse.findMany({})
    },
    async create(ctx: ServiceContext) {
      return ($.db as any).formResponse.create({ data: ctx.data })
    },
  }))
  return { app, seen }
}

// A REQUEST, the way one reaches an in-process call: `CallOptions` carries auth,
// transport, locals and directives and no client at all, so a header travels in
// the request store — which is where the transport puts a real one too.
const holding = <T>(token: string | null, fn: () => Promise<T>): Promise<T> =>
  enterRequest({
    origin:  'http',
    headers: token ? { 'x-portal-link': token } : {},
    caller:  { headers: token ? { 'x-portal-link': token } : {} },
  } as never, fn)
const rowsOf  = (r: unknown): any[] => (r as { data: any[] }).data ?? (r as any[])

describe('bearerClaim', () => {

  test('a live token scopes the caller to the subject it resolved to', async () => {
    const db = await seeded()
    const { app } = await appWith(db)

    const rows = rowsOf(await holding('live-one', () => app.service('answers').find({})))
    expect(rows.map(r => r.answer)).toEqual(['one'])

    // The other client's link over the same service is the pair that proves the
    // scoping is the GRANT's and not the schema answering everything.
    const theirs = rowsOf(await holding('live-two', () => app.service('answers').find({})))
    expect(theirs.map(r => r.answer)).toEqual(['two'])
  })

  test('the caller is still a STRANGER — the claim decides rows, never standing', async () => {
    const db = await seeded()
    const { app, seen } = await appWith(db)

    await holding('live-one', () => app.service('answers').find({}))
    // `ctx.user` stays null: a claims-only object handed to the gate grades
    // CREATOR(3), which would promote every guest in the app silently.
    expect(seen.user).toBeNull()
    expect(seen.level).toBe(0)
  })

  test('the resolved grant is parked for the app, and carries its subject', async () => {
    const db = await seeded()
    const { app, seen } = await appWith(db)

    await holding('live-one', () => app.service('answers').find({}))
    expect((seen.grant as any).subject).toBe(1)
    expect((seen.grant as any).id).toBe(1)
    expect((seen.grant as any).row.scope).toBe('full')
  })

  test('a revoked grant and an expired one are refused 401, exactly as an unknown token is', async () => {
    // One sentence for all three on purpose: *this link does not work* is all a
    // bearer may learn, or the refusal is an oracle for which tokens existed.
    // A refusal and not an empty principal (`FJS-1999`): answered as a stranger,
    // a list is 200 of nothing and a write a 403 from the rule, and a page
    // cannot say the link is dead.
    const db = await seeded()
    const { app } = await appWith(db)

    for (const token of ['revoked', 'expired', 'never-minted']) {
      await expect(holding(token, () => app.service('answers').find({}))).rejects.toMatchObject({ status: 401 })
      await expect(holding(token, () => app.service('answers').create({ clientId: 1, answer: 'x' })))
        .rejects.toMatchObject({ status: 401 })
    }

    // The pair: the same schema, the same service, a grant that is live.
    expect(rowsOf(await holding('live-one', () => app.service('answers').find({}))).length).toBe(1)
  })

  test('the grant\'s deadline is read off the client\'s clock, as every other deadline is', async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA, claims: ['portalClientId', 'portalScope'], now: () => new Date('2030-01-01T00:00:00Z') })
    await db.asSystem().portalLink.create({
      data: { clientId: 1, tokenHash: await digestOf('soon'), expiresAt: '2029-06-01T00:00:00.000Z' },
    })
    const { app } = await appWith(db)
    // Live by the wall clock, dead by the database's.
    await expect(holding('soon', () => app.service('answers').find({}))).rejects.toMatchObject({ status: 401 })
  })

  test('a caller carrying no token at all reaches nothing', async () => {
    const db = await seeded()
    const { app } = await appWith(db)
    expect(rowsOf(await holding(null, () => app.service('answers').find({})))).toEqual([])
  })

  test('the token never reaches the Data boundary — the claim is an id', async () => {
    const db = await seeded()
    const { app, seen } = await appWith(db)

    await holding('live-one', () => app.service('answers').find({}))
    // Nothing in the call carries the secret: policies compare ids, so a query,
    // a log line and an error can all be written without redacting anything.
    expect(JSON.stringify(seen.grant)).not.toContain('live-one')
  })

  test('a write is scoped by the same claim', async () => {
    const db = await seeded()
    const { app } = await appWith(db)

    await holding('live-one', () => app.service('answers').create({ clientId: 1, answer: 'mine' }))
    // The create policy admits only the subject's own rows, so the other
    // client's id through the same grant is refused.
    await expect(
      holding('live-one', () => app.service('answers').create({ clientId: 2, answer: 'theirs' })),
    ).rejects.toThrow()
  })

  test('describe() says bearer, and names the model and the claims', async () => {
    const d = (resolver as any).describe()
    expect(d.kind).toBe('bearer')
    expect(d.model).toBe('portalLink')
    expect(d.subject).toBe('clientId')
    expect(d.claims).toEqual(['portalClientId', 'portalScope'])
    expect(d.namedBy).toBe('the x-portal-link header')
  })
})

// The header a declared principal reads is on the source, so the preflight and
// the socket frame allow-list learn it without the app restating it in
// `http.callHeaders` (`FJS-1227`).
describe('the header a principal reads reaches the call-header allow-list', () => {
  test('header() carries its name, and describe() states it', () => {
    expect(header('X-Portal-Link').headerName).toBe('X-Portal-Link')
    expect(resolver.describe().headers).toEqual(['x-portal-link'])
  })

  test('declaredCallHeaders unions the config list with the resolver, once each', async () => {
    const app = createApp({ db: await seeded(), principal: resolver })
    expect(declaredCallHeaders(app, { http: { callHeaders: ['X-Other', 'X-Portal-Link'] } }))
      .toEqual(['X-Other', 'X-Portal-Link'])
    expect(declaredCallHeaders(app, { http: {} })).toEqual(['x-portal-link'])
    expect(declaredCallHeaders(createApp({}), { http: {} })).toEqual([])
  })
})

// A grant whose scope lives on its PARENT: `ShareLink` is `@@tenant(via: page)`,
// the idiomatic child of a scoped model, so the grant row has no workspace
// column of its own. A dotted claim column walks the relation instead of the
// app copying `page.workspaceId` onto every grant (`FJS-1731`).
describe('a claim column may name a relation path', () => {
  const NESTED = `
    model Page {
      id          Int    @id @default(autoincrement())
      workspaceId Int
      title       String
      links       ShareLink[]
      @@gate(0)
    }

    model ShareLink {
      id        Int    @id @default(autoincrement())
      pageId    Int
      page      Page   @relation(fields: [pageId], references: [id])
      tokenHash String @unique @guarded
      @@gate(8)
    }
  `
  const nested = bearerClaim({
    from:    header('x-share-link'),
    model:   'shareLink',
    column:  'tokenHash',
    key:     KEY,
    claims:  { linkPageId: 'pageId', linkWorkspaceId: 'page.workspaceId' },
  })

  test('the claim is read through the relation, and the plain column beside it still is', async () => {
    const db: any = await createClient({ db: ':memory:', schema: NESTED, claims: ['linkPageId', 'linkWorkspaceId'] })
    const sys = db.asSystem()
    await sys.page.create({ data: { workspaceId: 7, title: 'shared' } })
    await sys.shareLink.create({
      data: { pageId: 1, tokenHash: await fingerprint('tok', { key: KEY, purpose: 'shareLink.tokenHash' }) },
    })

    const headers = { 'x-share-link': 'tok' }
    const ctx = setCallDb({ locals: {}, headers, caller: { headers } }, db)
    const claims = await enterRequest({ origin: 'http', headers, caller: { headers } } as never,
      () => (nested as any)(ctx, null))
    expect(claims).toEqual({ linkPageId: 1, linkWorkspaceId: 7 })

    // A token that resolves to nothing reads no claim through the relation either.
    const none = setCallDb({ locals: {}, headers: { 'x-share-link': 'nope' }, caller: { headers: { 'x-share-link': 'nope' } } }, db)
    await expect(enterRequest({ origin: 'http', headers: none.headers, caller: none.caller } as never,
      () => (nested as any)(none, null))).rejects.toMatchObject({ status: 401 })
  })
})

// A grant is what DECIDES this caller's access, so which account the holder
// already belongs to cannot decide whether it is found. Under row tenancy the
// scoped client's asSystem() keeps the tenant, and a signed-in member of
// account 2 holding account 1's link read no claim while the same token signed
// out read it (`FJS-2091`).
describe('a grant is found whoever else the holder is', () => {
  const TENANTED = `
    tenancy { strategy row  column accountId  claim accountId }

    model SurveyGrant {
      id        Int    @id @default(autoincrement())
      accountId Int
      surveyId  Int
      tokenHash String @unique(global) @guarded
      @@gate(8)
    }
  `
  const grant = bearerClaim({
    from:   header('x-survey-token'),
    model:  'surveyGrant',
    column: 'tokenHash',
    key:    KEY,
    claims: { grantSurveyId: 'surveyId', grantAccountId: 'accountId' },
  })

  async function open(as: unknown) {
    const db: any = await createClient({ db: ':memory:', schema: TENANTED, claims: ['grantSurveyId', 'grantAccountId'] })
    await db.asSystem().surveyGrant.create({
      data: { accountId: 1, surveyId: 9, tokenHash: await fingerprint('tok', { key: KEY, purpose: 'surveyGrant.tokenHash' }) },
    })
    const headers = { 'x-survey-token': 'tok' }
    const scoped = as ? db.$setAuth(as) : db
    const ctx = setCallDb({ locals: { ...(as ? { tenantId: String((as as any).accountId) } : {}) }, headers, caller: { headers } }, scoped)
    return enterRequest({ origin: 'http', headers, caller: { headers } } as never, () => (grant as any)(ctx, null))
  }

  test('signed out, the token resolves', async () => {
    expect(await open(null)).toEqual({ grantSurveyId: 9, grantAccountId: 1 })
  })

  test('a member of ANOTHER account holding the token resolves it too', async () => {
    expect(await open({ id: 'u2', accountId: 2 })).toEqual({ grantSurveyId: 9, grantAccountId: 1 })
  })

  test('a member of the grant\'s own account resolves it', async () => {
    expect(await open({ id: 'u1', accountId: 1 })).toEqual({ grantSurveyId: 9, grantAccountId: 1 })
  })
})

// `Authorization: Bearer <token>` carries an API key AND a signed-in person's
// session, so a source reading it raw fingerprinted the scheme along with the
// key and refused every session the auth plugin had just accepted (`FJS-2150`).
// Over a real port, because which of the two a header held is decided by the
// transport's session read before the resolver runs.
describe('a grant presented as Authorization: Bearer', () => {
  const running: Array<{ stop: () => Promise<void> }> = []
  const stopAll = async () => { for (const a of running.splice(0)) await a.stop().catch(() => {}) }

  async function served(from: ReturnType<typeof header>) {
    const db = await seeded()
    const app: any = createApp({
      db,
      logLevel:  'silent',
      config:    { port: 0 },
      principal: bearerClaim({ from, model: 'portalLink', column: 'tokenHash', key: KEY, claims: { portalClientId: 'clientId' } }),
      auth: {
        verifySession: async (token: string) => {
          if (token !== 'session-ana') throw new Error('bad token')
          return { id: 'ana', userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x' }
        },
      },
    })
    app.services.register(buildService({
      name: 'answers',
      async find(ctx: ServiceContext) {
        const rows = await ($.db as any).formResponse.findMany({})
        return [{ user: (ctx.user as any)?.id ?? null, rows: rows.length }]
      },
    }))
    await app.start()
    running.push(app)
    return (authorization: string) => fetch(`http://localhost:${app.http.port}/answers`, { headers: { authorization } })
  }

  test('the key after the scheme resolves, and a session in the same header passes through', async () => {
    try {
      const get = await served(authorization())

      const asKey = await get('Bearer live-one')
      expect(asKey.status).toBe(200)
      const keyBody: any = await asKey.json()
      expect(keyBody.data[0]).toEqual({ user: null, rows: 1 })

      // The pair: a session token is not a grant, so it is not refused as a dead one.
      const asSession = await get('Bearer session-ana')
      expect(asSession.status).toBe(200)
      const sessionBody: any = await asSession.json()
      expect(sessionBody.data[0]).toEqual({ user: 'ana', rows: 0 })

      // A token that is neither is refused, and in the words of what was sent:
      // a machine holding a key reads nothing about a link it never had (`FJS-2161`).
      const dead = await get('Bearer never-minted')
      expect(dead.status).toBe(401)
      expect(((await dead.json()) as any).detail).toBe('This key does not work. It may have expired or been revoked.')
    } finally { await stopAll() }
  })

  test('authorization() names its header for the allow-list', () => {
    expect(authorization().headerName).toBe('authorization')
  })

  test('header(\'authorization\') is refused by name, pointing at authorization()', () => {
    expect(() => header('Authorization')).toThrow(/authorization\(\)/)
    expect(() => header('x-portal-link')).not.toThrow()
  })
})

// A cookie is ambient: the browser sends it on every request to the origin, so
// a seller who once opened a customer's portal link carries that cookie on
// every call of their own session. Once the link is replaced the cookie is
// dead, and a source that read it on a signed-in request refused the seller's
// own session as a dead link for the cookie's whole life (`FJS-2175`).
describe('a grant presented as a cookie', () => {
  const running: Array<{ stop: () => Promise<void> }> = []
  const stopAll = async () => { for (const a of running.splice(0)) await a.stop().catch(() => {}) }

  async function served() {
    const db = await seeded()
    const app: any = createApp({
      db,
      logLevel:  'silent',
      config:    { port: 0 },
      principal: bearerClaim({ from: cookie('portal'), model: 'portalLink', column: 'tokenHash', key: KEY, claims: { portalClientId: 'clientId' } }),
      auth: {
        verifySession: async (token: string) => {
          if (token !== 'session-ana') throw new Error('bad token')
          return { id: 'ana', userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x' }
        },
      },
    })
    app.services.register(buildService({
      name: 'answers',
      async find(ctx: ServiceContext) {
        const rows = await ($.db as any).formResponse.findMany({})
        return [{ user: (ctx.user as any)?.id ?? null, rows: rows.length }]
      },
    }))
    await app.start()
    running.push(app)
    return (headers: Record<string, string>) => fetch(`http://localhost:${app.http.port}/answers`, { headers })
  }

  test('a dead cookie on a signed-in request passes; signed out it is refused', async () => {
    try {
      const get = await served()

      const asSession = await get({ authorization: 'Bearer session-ana', cookie: 'portal=revoked' })
      expect(asSession.status).toBe(200)
      expect(((await asSession.json()) as any).data[0]).toEqual({ user: 'ana', rows: 0 })

      // The pair: the same cookie with no session is the refusal a dead link gets,
      // and a live one with no session resolves.
      expect((await get({ cookie: 'portal=revoked' })).status).toBe(401)
      const asLink = await get({ cookie: 'portal=live-one' })
      expect(asLink.status).toBe(200)
      expect(((await asLink.json()) as any).data[0]).toEqual({ user: null, rows: 1 })
    } finally { await stopAll() }
  })
})

// ─── Minting a grant, redeeming a link ────────────────────────────────────────
//
// Nine apps wrote the same two acts by hand: a create that fills a `@guarded`
// digest it is not allowed to write, and a raw route that trades an emailed
// link for an httpOnly cookie (`FJS-D340`). Every copy either created the row
// as asSystem() — losing the create policy that says who may issue a link — or
// left the digest nullable so the caller's create could run (`FJS-1749`).
describe('a grant is minted by the caller and a link redeemed for the cookie', () => {
  const GRANTS = `
    model Customer {
      id   Int    @id @default(autoincrement())
      name String
      @@gate(0)
      @@allow(read, id == auth().portalCustomerId)
    }
    model PortalLink {
      id         Int       @id @default(autoincrement())
      customerId Int
      tokenHash  String    @unique @guarded @system
      expiresAt  DateTime?
      revokedAt  DateTime?
      lastUsedAt DateTime? @system
      @@gate(4)
      @@allow(create, customerId == auth().customerId)
    }
  `
  const link = bearerClaim({
    from: cookie('portal'), model: 'portalLink', column: 'tokenHash', key: KEY,
    claims: { portalCustomerId: 'customerId' }, subject: 'customerId',
  })
  const SELLER = { id: 7, role: 'member', customerId: 1 }

  async function grants() {
    const db: any = await createClient({ db: ':memory:', schema: GRANTS, claims: ['customerId', 'portalCustomerId'] })
    await db.asSystem().customer.create({ data: { name: 'Acme' } })
    await db.asSystem().customer.create({ data: { name: 'Other' } })
    return db
  }
  /** A raw route's context, the three members the redeem touches. */
  function routeCtx(body: unknown) {
    const cookies: Array<[string, string, Record<string, unknown>]> = []
    const ctx = {
      body,
      user: null,
      setCookie: (name: string, value: string, opts: Record<string, unknown> = {}) => { cookies.push([name, value, opts]) },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } }),
    }
    return { ctx, cookies }
  }
  const asCookie = <T>(value: string | null, fn: () => Promise<T>) =>
    enterRequest({ origin: 'http', headers: value ? { cookie: `portal=${value}` } : {}, caller: { headers: value ? { cookie: `portal=${value}` } : {} } } as never, fn)

  test('mint() runs the caller\'s own create — the policy decides who issues, the digest is written by name', async () => {
    const db = await grants()
    const me = db.$setAuth(SELLER)

    const { token, row } = await link.mint(me, { customerId: 1, expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    expect(typeof token).toBe('string')
    // ASVS V11.5.1: at least 128 random bits. 43 chars of a 64-symbol alphabet is 258 (FJS-3199).
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(row.customerId).toBe(1)
    expect('tokenHash' in row).toBe(false)
    // A cookie bearer's token is a LINK token: stored under the link purpose,
    // so presented as the cookie it matches nothing.
    const stored = await db.asSystem().portalLink.findFirst({ where: { tokenHash: await fingerprint(token, { key: KEY, purpose: 'portalLink.tokenHash.link' }) } })
    expect(stored?.id).toBe(row.id)

    // The pair: the same caller may not issue a link to somebody else's customer.
    await expect(link.mint(me, { customerId: 2 })).rejects.toThrow()
    expect(await db.asSystem().portalLink.count()).toBe(1)
  })

  test('redeem() rotates the digest, sets the httpOnly cookie, answers the subject, and the link dies', async () => {
    const db = await grants()
    const { token, row } = await link.mint(db.$setAuth(SELLER), { customerId: 1 })
    const app = createApp({ db, principal: link })
    app.services.register(buildService({
      name: 'customers',
      async find(ctx: ServiceContext) { return ($.db as any).customer.findMany({}) },
    }))

    // The unredeemed link is not a cookie.
    await expect(asCookie(token, () => app.service('customers').find({}))).rejects.toThrow(/does not work/)

    const redeem = link.redeem(db, { maxAge: 3600 })
    const { ctx, cookies } = routeCtx({ token })
    const res = await redeem(ctx as never)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ subject: 1 })
    expect(cookies).toHaveLength(1)
    const [name, fresh, opts] = cookies[0]
    expect(name).toBe('portal')
    expect(fresh).not.toBe(token)
    expect(opts).toMatchObject({ httpOnly: true, sameSite: 'strict', path: '/', maxAge: 3600 })

    // The cookie's token resolves the grant's claims; the row records the use.
    const rows = rowsOf(await asCookie(fresh, () => app.service('customers').find({})))
    expect(rows.map(r => r.name)).toEqual(['Acme'])
    expect((await db.asSystem().portalLink.findUnique({ where: { id: row.id } })).lastUsedAt).not.toBeNull()

    // A clicked link forwarded on answers as one that never existed (FJS-D696's one sentence).
    const again = await redeem(routeCtx({ token }).ctx as never).then(() => null, (e: any) => e)
    expect(again.status).toBe(401)
    expect(again.message).toBe('This link does not work. It may have expired or been withdrawn.')
    expect(await redeem(routeCtx({}).ctx as never).then(() => null, (e: any) => e.status)).toBe(400)
  })

  // A grant model at @@gate(8) makes db.asSystem() the natural argument, and a
  // system client throws on any name it does not carry (FJS-4662).
  test('redeem() takes a system client: the first use is 200 and the second 401', async () => {
    const db = await grants()
    const { token } = await link.mint(db.asSystem(), { customerId: 1 })
    const redeem = link.redeem(db.asSystem())
    expect((await redeem(routeCtx({ token }).ctx as never)).status).toBe(200)
    const again = await redeem(routeCtx({ token }).ctx as never).then(() => null, (e: any) => e)
    expect(again.status).toBe(401)
  })

  // The session wins over a grant cookie, so a signed-in caller would spend the
  // link for a cookie nothing reads, and its recipient gets a dead one (FJS-D832).
  test('redeem() refuses a signed-in caller before the link is spent, and the same link still opens signed out', async () => {
    const db = await grants()
    const { token } = await link.mint(db.asSystem(), { customerId: 1 })
    const app: any = createApp({
      db, principal: link, logLevel: 'silent', config: { port: 0 },
      auth: {
        verifySession: async (t: string) => {
          if (t !== 'session-ana') throw new Error('bad token')
          return { id: 'ana', userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x' }
        },
      },
    } as any)
    app.http.setAuthCookie('session')
    app.post('/redeem', link.redeem(db))
    await app.start()
    try {
      const origin = `http://localhost:${app.http.port}`
      const post = (t: string, headers: Record<string, string> = {}) => fetch(`${origin}/redeem`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify({ token: t }),
      })
      const sessions: Record<string, string>[] = [{ cookie: 'session=session-ana' }, { authorization: 'Bearer session-ana' }]
      for (const held of sessions) {
        const refused = await post(token, held)
        expect(refused.status).toBe(400)
        expect(refused.headers.get('set-cookie')).toBeNull()
        const { detail } = await refused.json() as any
        expect(detail).toMatch(/signed in, so this link was not opened/)
        // A token that never existed reads the same, so the refusal names no live link.
        expect(((await (await post('forged', held)).json()) as any).detail).toBe(detail)
      }
      const opened = await post(token)
      expect(opened.status).toBe(200)
      expect(opened.headers.get('set-cookie')).toMatch(/^portal=/)
    } finally { await app.stop() }
  })

  test('redeem() is refused on a bearer that reads no cookie', () => {
    expect(() => resolver.redeem({})).toThrow(/reads the x-portal-link header/)
    expect(cookie('portal').cookieName).toBe('portal')
  })

  test('mintOnCreate(): the create is the mint, the answer carries the token once and the broadcast does not', async () => {
    const db = await grants()
    const app = createApp({ db, principal: link })
    const svc = buildService({
      name:  'portalLinks',
      model: 'PortalLink',
      async create(ctx: ServiceContext) {
        return ($.db as any).portalLink.create({ data: ctx.data, system: [...ctx.system] })
      },
    })
    svc.hooks(link.mintOnCreate())
    app.services.register(svc)
    let announced: unknown = undefined
    app.events.on('portalLinks:created', (p: unknown) => { announced = p })

    const made: any = await app.service('portalLinks').create({ customerId: 1 }, { user: SELLER as never })
    expect(typeof made.token).toBe('string')
    expect(made.customerId).toBe(1)
    expect('tokenHash' in made).toBe(false)
    expect(announced).toMatchObject({ customerId: 1 })
    expect('token' in (announced as object)).toBe(false)
    // The row the create wrote holds the link digest of the token the caller was handed.
    const digest = await fingerprint(made.token, { key: KEY, purpose: 'portalLink.tokenHash.link' })
    expect((await db.asSystem().portalLink.findFirst({ where: { tokenHash: digest } }))?.id).toBe(made.id)
  })

  // A service file has no registered service to call .hooks() on (FJS-2270):
  // the definition's own `hooks:` key, merged with the file's other hooks, is the spelling.
  test('mintOnCreate() rides a definition\'s hooks: key, merged with the service\'s own hooks', async () => {
    const db = await grants()
    const app = createApp({ db, principal: link })
    let ownRan = false
    app.services.register(buildService({
      name:  'portalLinks',
      model: 'PortalLink',
      hooks: mergeHookMaps(link.mintOnCreate(), { before: { create: [async () => { ownRan = true }] } }),
      async create(ctx: ServiceContext) {
        return ($.db as any).portalLink.create({ data: ctx.data, system: [...ctx.system] })
      },
    }))

    const made: any = await app.service('portalLinks').create({ customerId: 1 }, { user: SELLER as never })
    expect(typeof made.token).toBe('string')
    expect('tokenHash' in made).toBe(false)
    expect(ownRan).toBe(true)
  })
})

// The option is the ACCESSOR, and a model's name reads as one until the first
// request carrying the header answers 500 (`FJS-1449`).
describe('bearerClaim refuses a model name where the accessor is wanted', () => {
  const opts = { from: header('x-link'), column: 'tokenHash', key: KEY, claims: { id: 'id' } }

  test('`PortalLink` is refused at construction, naming `portalLink`', () => {
    expect(() => bearerClaim({ ...opts, model: 'PortalLink' })).toThrow(/portalLink/)
  })

  test('the accessor is accepted', () => {
    expect(() => bearerClaim({ ...opts, model: 'portalLink' })).not.toThrow()
  })
})

// A request is one caller. A person who also presents a grant is two standings
// under one name, and merged they put the grant's ids on rows the person's own
// rule admitted — an agent of one org opened a thread in their inbox naming
// another org's contact, which naming by hand is a 422 (`FJS-1987`). The
// default refuses; an app whose signed-in callers still hold a grant says so
// (`FJS-D832`).
describe('a session beside a grant', () => {
  const SESSION = { user: { id: 'u1', role: 'user' } as never }

  test('is refused 400 by default, before the grant is read', async () => {
    const db = await seeded()
    const { app, seen } = await appWith(db)

    await expect(holding('live-one', () => app.service('answers').find({}, SESSION)))
      .rejects.toMatchObject({ status: 400 })
    // A dead token beside a session is the same 400: the refusal is about the
    // request's shape and says nothing about whether the token works.
    await expect(holding('never-minted', () => app.service('answers').find({}, SESSION)))
      .rejects.toMatchObject({ status: 400 })
    expect(seen.grant).toBeUndefined()

    // The pair: the same token with no session resolves.
    expect(rowsOf(await holding('live-one', () => app.service('answers').find({}))).map(r => r.answer)).toEqual(['one'])
    // And a session carrying no token is an ordinary signed-in caller.
    expect(rowsOf(await holding(null, () => app.service('answers').find({}, SESSION)))).toEqual([])
  })

  test('session: \'merge\' joins the grant\'s claims to the person', async () => {
    const db = await seeded()
    const merging = bearerClaim({
      from: header('x-portal-link'), model: 'portalLink', column: 'tokenHash', subject: 'clientId',
      key: KEY, claims: { portalClientId: 'clientId', portalScope: 'scope' }, session: 'merge',
    })
    const seen: { user?: any; grant?: unknown } = {}
    const app = createApp({ db, principal: merging })
    app.services.register(buildService({
      name: 'answers',
      async find(ctx: ServiceContext) {
        seen.user  = ctx.user
        seen.grant = ctx.locals[BEARER]
        return ($.db as any).formResponse.findMany({})
      },
    }))

    const rows = rowsOf(await holding('live-one', () => app.service('answers').find({}, SESSION)))
    expect(rows.map(r => r.answer)).toEqual(['one'])
    expect(seen.user.id).toBe('u1')
    expect(seen.user.portalClientId).toBe(1)
    expect((seen.grant as any).subject).toBe(1)
    // A dead token is still a dead token under merge.
    await expect(holding('revoked', () => app.service('answers').find({}, SESSION)))
      .rejects.toMatchObject({ status: 401 })
  })

  test('describe() states which, so the snapshot shows a merge where a reviewer reads it', () => {
    expect((resolver as any).describe().session).toBe('refuse')
    const merging = bearerClaim({ from: header('x'), model: 'portalLink', column: 'tokenHash', key: KEY, claims: {}, session: 'merge' })
    expect((merging as any).describe().session).toBe('merge')
  })

  test('session: is refused over a source that settles it, and describe() says who wins', () => {
    const over = (from: any, session?: 'merge' | 'refuse') =>
      bearerClaim({ from, model: 'portalLink', column: 'tokenHash', key: KEY, claims: {}, session })
    for (const session of ['merge', 'refuse'] as const) {
      expect(() => over(cookie('portal'), session)).toThrow(/passed over when the request is signed in/)
      expect(() => over(authorization(), session)).toThrow(/is the caller even when a session cookie/)
    }
    expect((over(cookie('portal')) as any).describe().session).toBe('session-wins')
    expect((over(authorization()) as any).describe().session).toBe('token-wins')
  })
})

// A key read from a header is used on every request and `redeem()` never runs
// for it, so the resolver stamps `lastUsedAt` itself (`FJS-3080`, `FJS-D1140`):
// when the column is null or older than four minutes, so a hot key costs one
// write per window.
describe('a header bearer stamps lastUsedAt when the row declares it', () => {
  const KEYED = `
    model ApiKey {
      id         Int       @id @default(autoincrement())
      clientId   Int
      tokenHash  String    @unique @guarded
      lastUsedAt DateTime? @system
      @@gate(8)
    }
    model Note {
      id       Int    @id @default(autoincrement())
      clientId Int
      @@gate(0)
      @@allow(read, clientId == auth().portalClientId)
    }
  `
  const keyed = bearerClaim({
    from: header('x-api-key'), model: 'apiKey', column: 'tokenHash', subject: 'clientId',
    key: KEY, claims: { portalClientId: 'clientId' },
  })
  const asKey = <T>(token: string, fn: () => Promise<T>) =>
    enterRequest({ origin: 'http', headers: { 'x-api-key': token }, caller: { headers: { 'x-api-key': token } } } as never, fn)

  test('null stamps, a fresh stamp stays, an old one is renewed', async () => {
    let now = new Date('2026-01-01T00:00:00.000Z')
    const db: any = await createClient({ db: ':memory:', schema: KEYED, claims: ['portalClientId'], now: () => now })
    const made = await db.asSystem().apiKey.create({
      data: { clientId: 1, tokenHash: await fingerprint('k1', { key: KEY, purpose: 'apiKey.tokenHash' }) },
    })
    const app = createApp({ db, principal: keyed })
    app.services.register(buildService({
      name: 'notes',
      async find(ctx: ServiceContext) { return ($.db as any).note.findMany({}) },
    }))
    const stamp = async () => (await db.asSystem().apiKey.findUnique({ where: { id: made.id } })).lastUsedAt
    const use   = () => asKey('k1', () => app.service('notes').find({}))

    expect(await stamp()).toBeNull()
    await use()
    const first = await stamp()
    expect(new Date(first).getTime()).toBe(now.getTime())

    now = new Date(now.getTime() + 3 * 60_000)
    await use()
    expect(await stamp()).toBe(first)

    now = new Date(now.getTime() + 2 * 60_000)
    await use()
    expect(new Date(await stamp()).getTime()).toBe(now.getTime())
  })

  test('a model without the column is read as before', async () => {
    const db = await seeded()
    const { app } = await appWith(db)
    const rows = rowsOf(await holding('live-one', () => app.service('answers').find({})))
    expect(rows.map(r => r.answer)).toEqual(['one'])
  })
})

// A Send: a link opened at most `maxAccessCount` times (FJS-3068, FJS-D1132).
// The resolver never spends; the service method that IS the open spends.
describe('bearerClaim.spend', () => {
  const SEND = `
    model Send {
      id             Int       @id @default(autoincrement())
      tokenHash      String    @unique @guarded
      accessCount    Int       @default(0)
      maxAccessCount Int?
      expiresAt      DateTime?
      @@gate(8)
      @@check("accessCount <= maxAccessCount")
    }
  `
  const sends = bearerClaim({
    from: header('x-send'), model: 'send', column: 'tokenHash', subject: 'id', key: KEY, claims: {},
    namedBy: 'the x-send header',
  })

  async function sendApp(max: number | null, spendOn = (db: any) => db) {
    const db: any = await createClient({ db: ':memory:', schema: SEND })
    await db.asSystem().send.create({ data: { tokenHash: await fingerprint('open-me', { key: KEY, purpose: 'send.tokenHash' }), maxAccessCount: max } })
    const app = createApp({ db, principal: sends })
    app.services.register(buildService({
      name: 'opens',
      async find(ctx: ServiceContext) {
        await sends.spend(spendOn($.db), ctx)
        return [{ opened: true }]
      },
    }))
    const open  = () => enterRequest({ origin: 'http', headers: { 'x-send': 'open-me' }, caller: { headers: { 'x-send': 'open-me' } } } as never,
      () => app.service('opens').find({}))
    const count = async () => (await db.asSystem().send.findFirst({})).accessCount
    return { open, count }
  }

  test('the (max+1)th concurrent open is refused and the count holds at max', async () => {
    const { open, count } = await sendApp(3)
    const out = await Promise.allSettled(Array.from({ length: 6 }, open))
    expect(out.filter(o => o.status === 'fulfilled')).toHaveLength(3)
    const refused = out.filter((o): o is PromiseRejectedResult => o.status === 'rejected')
    expect(refused).toHaveLength(3)
    expect(refused.every(r => r.reason?.status === 401)).toBe(true)
    expect(await count()).toBe(3)
  })

  test('a Send with no maximum counts every open and refuses none', async () => {
    const { open, count } = await sendApp(null)
    await Promise.all(Array.from({ length: 4 }, open))
    expect(await count()).toBe(4)
  })

  test('spend() takes a system client', async () => {
    const { open, count } = await sendApp(1, db => db.asSystem())
    await open()
    expect(await count()).toBe(1)
    await expect(open()).rejects.toThrow('This link does not work.')
  })

  test('a spent grant is refused in the sentence a dead link gets', async () => {
    const { open } = await sendApp(1)
    await open()
    await expect(open()).rejects.toThrow('This link does not work. It may have expired or been withdrawn.')
  })
})

// FJS-1732 / FJS-D1100 — a grant admits its holder to a tenant and makes them no
// member of it. Under row tenancy the grant's tenant claim travels as litestone's
// admission twin, so the schema's tenant deny passes it and a policy reading
// `accountId == auth().accountId` does not.
describe('a grant admits to the tenant and is no member of it', () => {
  const SCHEMA = `
    tenancy { strategy row  column accountId  claim accountId }

    model ShareGrant {
      id        Int    @id @default(autoincrement())
      accountId Int
      scanId    Int
      tokenHash String @unique(global) @guarded
      @@gate(8)
    }

    model Scan {
      id        Int    @id @default(autoincrement())
      accountId Int
      name      String
      @@gate(0)
      @@allow(read, accountId == auth().accountId || id == auth().sharedScanId)
    }
  `
  const grant = bearerClaim({
    from:   header('x-share'),
    model:  'shareGrant',
    column: 'tokenHash',
    key:    KEY,
    claims: { accountId: 'accountId', sharedScanId: 'scanId' },
  })

  async function resolved() {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA, claims: ['sharedScanId'] })
    const sys = db.asSystem()
    await sys.scan.create({ data: { accountId: 1, name: 'shared' } })
    await sys.scan.create({ data: { accountId: 1, name: 'private' } })
    await sys.shareGrant.create({
      data: { accountId: 1, scanId: 1, tokenHash: await fingerprint('tok', { key: KEY, purpose: 'shareGrant.tokenHash' }) },
    })
    const headers = { 'x-share': 'tok' }
    const ctx = setCallDb({ locals: {}, headers, caller: { headers } }, db)
    const claims = await enterRequest({ origin: 'http', headers, caller: { headers } } as never, () => (grant as any)(ctx, null))
    return { db, claims }
  }

  test('the tenant claim is emitted as the admission twin, beside the grant\'s own claims', async () => {
    const { claims } = await resolved()
    expect(claims).toEqual({ accountIdAdmitted: 1, sharedScanId: 1 })
  })

  test('the holder reads the shared row, and the policy\'s same-account branch reads them as nobody', async () => {
    const { db, claims } = await resolved()
    const rows = await db.$setAuth(claims).scan.findMany()
    expect(rows.map((r: any) => r.name)).toEqual(['shared'])
  })
})

// ─── A second factor on the redeem (FJS-3998) ─────────────────────────────────
//
// A share link with a password: the token's digest and the password are one
// lookup, so the URL carries the token alone and every refusal is the one
// sentence of FJS-D696.
describe('redeem({ where }) holds a second factor in the one lookup', () => {
  const SHARES = `
    model ShareLink {
      id           Int       @id @default(autoincrement())
      albumId      Int
      tokenHash    String    @unique @guarded @system
      passwordHash String?   @secret @hashed @system
      expiresAt    DateTime?
      @@gate(4)
    }
  `
  const share = bearerClaim({
    from: cookie('share'), model: 'shareLink', column: 'tokenHash', key: KEY,
    claims: { shareAlbumId: 'albumId' }, subject: 'albumId',
  })
  const SELLER = { id: 7, role: 'member' }
  const DEAD = 'This link does not work. It may have expired or been withdrawn.'
  // The callback is handed string fields only, so an object password is `undefined` here.
  const byPassword = (body: Record<string, string>) => ({ passwordHash: body.password ?? null })

  async function opened(password: string | null) {
    const db: any = await createClient({
      db: ':memory:', schema: SHARES, claims: ['shareAlbumId'], encryptionKey: 'a'.repeat(64),
    })
    const { token } = await share.mint(db.$setAuth(SELLER), { albumId: 3, ...(password ? { passwordHash: password } : {}) }, password ? { system: ['passwordHash'] } : undefined)
    return { db, token }
  }
  function routeCtx(body: unknown) {
    const cookies: string[] = []
    const ctx = {
      body,
      setCookie: (_n: string, v: string) => { cookies.push(v) },
      json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    }
    return { ctx, cookies }
  }
  // A refused redeem is thrown, as every raw route's refusal is, and the transport writes its body.
  const answer = async (pending: Promise<Response>) => {
    try {
      const res = await pending
      return { status: res.status, body: await res.json() as any }
    } catch (e) {
      return { status: (e as { status: number }).status, body: (e as { toJSON(): any }).toJSON() }
    }
  }

  test('a link with a password redeems on the right one and refuses every other with the one sentence', async () => {
    const { db, token } = await opened('open-sesame')
    const redeem = share.redeem(db, { where: byPassword })

    for (const password of [undefined, 'wrong', { not: null }, ['open-sesame']]) {
      const { ctx, cookies } = routeCtx({ token, password })
      const r = await answer(redeem(ctx as never))
      expect(r.status).toBe(401)
      expect(r.body.detail).toBe(DEAD)
      expect(cookies).toEqual([])
    }

    // The refusals left the link unspent.
    const { ctx, cookies } = routeCtx({ token, password: 'open-sesame' })
    const ok = await answer(redeem(ctx as never))
    expect(ok).toEqual({ status: 200, body: { subject: 3 } })
    expect(cookies).toHaveLength(1)
    expect((await answer(redeem(routeCtx({ token, password: 'open-sesame' }).ctx as never))).status).toBe(401)
  })

  test('a link with no password redeems on a body with none, and the callback cannot drop the token', async () => {
    const { db, token } = await opened(null)
    const redeem = share.redeem(db, { where: byPassword })
    expect((await answer(redeem(routeCtx({ token: 'forged' }).ctx as never))).status).toBe(401)
    // A callback naming the token column cannot widen the lookup past the token's own digest.
    const greedy = share.redeem(db, { where: () => ({ tokenHash: { not: null } }) })
    expect((await answer(greedy(routeCtx({ token: 'forged' }).ctx as never))).status).toBe(401)
    expect((await answer(redeem(routeCtx({ token }).ctx as never))).status).toBe(200)
  })
})

// A raw route runs below the service pipeline, so nothing resolves the app's
// principal for it unless it asks: a device key on a stream upload passed in
// silence, dead or alive (`FJS-3977`). `app.principalFor(ctx)` is the asking
// (`FJS-D1856`) — the same hook a service runs, so the two see the same rows.
describe('a raw route asks for its caller with app.principalFor(ctx)', () => {
  async function routed() {
    const db = await seeded()
    const app: any = createApp({
      db,
      logLevel:  'silent',
      config:    { port: 0 },
      principal: bearerClaim({ from: authorization(), model: 'portalLink', column: 'tokenHash', key: KEY, claims: { portalClientId: 'clientId' } }),
    })
    app.services.register(buildService({
      name: 'answers',
      async find() { return ($.db as any).formResponse.findMany({}) },
    }))
    const seen: { pulled?: boolean; claims?: unknown; grant?: unknown } = {}
    app.put('/chunk', async (ctx: any) => {
      const { db: scoped, claims, user } = await app.principalFor(ctx)
      seen.claims = claims
      seen.grant  = user
      const rows = await scoped.formResponse.findMany({})
      await new Response(ctx.body).arrayBuffer()
      return ctx.json({ rows: rows.map((r: any) => r.answer) })
    }, { body: 'stream' })
    await app.start()
    const put = (authorization?: string) => app.http.fetch(new Request('http://localhost/chunk', {
      method:  'PUT',
      headers: { 'content-type': 'application/octet-stream', ...(authorization ? { authorization } : {}) },
      body:    new Uint8Array(8),
    }))
    const service = (authorization: string) => app.http.fetch(new Request('http://localhost/answers', { headers: { authorization } }))
    return { app, put, service, seen }
  }

  test('a live key is read: the route sees the rows its claim reaches, and the claim itself', async () => {
    const { app, put, service, seen } = await routed()
    try {
      const res = await put('Bearer live-one')
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ rows: ['one'] })
      expect(seen.claims).toEqual({ portalClientId: 1 })
      // A grant scopes rows and never becomes a session (`FJS-D361`).
      expect(seen.grant).toBeNull()

      // The pair: the service pipeline answers the same rows for the same key.
      const viaService: any = await (await service('Bearer live-one')).json()
      expect(viaService.data.map((r: any) => r.answer)).toEqual(['one'])
    } finally { await app.stop() }
  })

  // A key is attached by the caller and a cookie by the browser, so the key is
  // who is calling (FJS-D832): live it answers alone, dead it does not fall back.
  test('a key beside a session cookie: the key wins, and a dead one is refused rather than read as the person', async () => {
    const db = await seeded()
    const app: any = createApp({
      db, logLevel: 'silent', config: { port: 0 },
      principal: bearerClaim({ from: authorization(), model: 'portalLink', column: 'tokenHash', key: KEY, claims: { portalClientId: 'clientId' } }),
      auth: {
        verifySession: async (t: string) => {
          if (t !== 'session-ana') throw new Error('bad token')
          return { id: 'ana', userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x' }
        },
      },
    } as any)
    app.http.setAuthCookie('session')
    app.services.register(buildService({
      name: 'answers',
      async find(ctx: ServiceContext) {
        return [{ user: (ctx.user as any)?.id ?? null, rows: (await ($.db as any).formResponse.findMany({})).length }]
      },
    }))
    await app.start()
    try {
      const get = (headers: Record<string, string>) => fetch(`http://localhost:${app.http.port}/answers`, { headers: { cookie: 'session=session-ana', ...headers } })
      expect(((await (await get({})).json()) as any).data[0]).toEqual({ user: 'ana', rows: 0 })
      expect(((await (await get({ authorization: 'Bearer live-one' })).json()) as any).data[0]).toEqual({ user: null, rows: 1 })
      expect((await get({ authorization: 'Bearer never-minted' })).status).toBe(401)
    } finally { await app.stop() }
  })

  test('a dead key is refused 401 in the bearer\'s own words, and no key reaches nothing', async () => {
    const { app, put } = await routed()
    try {
      const dead = await put('Bearer never-minted')
      expect(dead.status).toBe(401)
      expect(((await dead.json()) as any).detail).toBe('This key does not work. It may have expired or been revoked.')

      const none = await put()
      expect(none.status).toBe(200)
      expect(await none.json()).toEqual({ rows: [] })
    } finally { await app.stop() }
  })
})
