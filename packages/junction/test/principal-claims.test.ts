// test/principal-claims.test.ts
//
// `createApp({ principal })` — claims resolved per REQUEST and put on the
// principal before the Data boundary scopes the client from it (`FJS-D361`).
//
// Against a real Litestone client, and it has to be: the whole claim is that a
// tenancy predicate compiled from the schema filters on a value this seam put
// on the principal a moment earlier. A stub would agree with whatever it was
// written to agree with, and the one failure that matters here — a caller
// scoped into a tenant they do not belong to — looks exactly like success.

import { describe, test, expect } from 'bun:test'

import { createClient } from '../../litestone/src/index.js'
import { createApp, createService, membershipClaim, applyClaims, heldClaims, MEMBERSHIP, sessionGateLevel } from '../index.ts'
import type { PrincipalResolver } from '../index.ts'
import type { SessionContext } from '../src/auth/types.ts'
import type { ServiceContext } from '../src/core/context.ts'
import { header } from '../src/core/bearer.ts'
import { $ } from '../index.ts'

/** find() answers the list envelope; the rows are `.data`. */
const rowsOf = (r: unknown): any[] => (r as { data: any[] }).data

// Row tenancy, and a membership model that is deliberately NOT scoped by the
// claim it produces — the read that decides the claim cannot be filtered by it.
const SCHEMA = `
  tenancy { strategy row  column workspaceId  claim workspaceId }

  model Member {
    id          Int    @id @default(autoincrement())
    workspaceId Int
    userId      String
    role        String
    @@tenant(none)
  }

  model Doc {
    id          Int    @id @default(autoincrement())
    workspaceId Int
    title       String
  }
`

// The same shape as SCHEMA, plus the grant column. Separate because a
// `Capability[]` only exists once a model declares `@@capabilities` — the type is
// synthesized from the models that opt in, so an empty grid makes it unwritable.
const GRANTS = `
  tenancy { strategy row  column workspaceId  claim workspaceId }

  model Member {
    id           Int          @id @default(autoincrement())
    workspaceId  String
    userId       String
    role         String
    capabilities Capability[] @default("[]")
    @@tenant(none)
  }

  model Doc {
    id          Int    @id @default(autoincrement())
    workspaceId String
    title       String
    @@capabilities
  }
`

const grantResolver = (tenant: string | null) => membershipClaim({
  tenantFrom:   () => tenant,
  model:        'member',
  subject:      'userId',
  tenant:       'workspaceId',
  standing:     'role',
  standingAs:   'memberRole',
  capabilities: 'capabilities',
})

async function seeded() {
  const db: any = await createClient({ db: ':memory:', schema: SCHEMA })
  const sys = db.asSystem()
  await sys.member.create({ data: { workspaceId: 1, userId: 'u1', role: 'admin' } })
  await sys.doc.create({ data: { workspaceId: 1, title: 'ws one' } })
  await sys.doc.create({ data: { workspaceId: 2, title: 'ws two' } })
  return db
}

/** An app whose one service answers whatever the caller's client can see. */
async function appWith(db: unknown, principal: PrincipalResolver) {
  const seen: { user?: unknown } = {}
  const app = createApp({ db, principal })
  app.services.register(createService({
    name: 'docs',
    async find(ctx: ServiceContext) {
      seen.user = ctx.user
      return ($.db as any).doc.findMany({})
    },
  }))
  return { app, seen }
}

const AS_U1 = { user: { id: 'u1', role: 'user' } as unknown as SessionContext }

describe('createApp({ principal })', () => {

  test('the claim reaches the SQL — a member sees their tenant and nothing else', async () => {
    const db = await seeded()
    const { app } = await appWith(db, async () => ({ workspaceId: 1 }))

    const rows = await rowsOf(await app.service('docs').find({}, AS_U1))
    expect(rows.map(r => r.title)).toEqual(['ws one'])
  })

  test('no claim is a REFUSAL, not an empty list', async () => {
    // `tenantClaimGuard` is installed whenever the schema declares row tenancy,
    // and this is the case it exists for: a signed-in caller carrying no claim
    // matches no row, which is a 200 with nothing in it on every screen and is
    // indistinguishable from a tenant that genuinely has no data. Better than
    // the empty answer this test was first written to expect.
    const db = await seeded()
    const { app } = await appWith(db, async () => ({}))

    await expect(app.service('docs').find({}, AS_U1)).rejects.toThrow(/do not belong to the 'workspaceId'/)
  })

  test('…and the refusal is 403, because the caller DID prove who they are', async () => {
    // A 401 is what a client is built to answer by discarding the token and
    // bouncing to sign-in, so naming a tenant you do not belong to would sign
    // you out of the one you do.
    const db = await seeded()
    const { app } = await appWith(db, async () => ({}))

    const err: any = await app.service('docs').find({}, AS_U1).then(() => null, (e: unknown) => e)
    expect(err.status).toBe(403)
  })

  test('with NO resolver at all the sentence is the app\'s, not the caller\'s', async () => {
    // Two refusals wear the same empty principal and they are not the same
    // sentence: nothing here emits the claim, versus this caller does not hold
    // it. Only the second is about the caller.
    const db = await seeded()
    const app = createApp({ db })
    app.services.register(createService({
      name: 'docs',
      async find(ctx: ServiceContext) { return ($.db as any).doc.findMany({}) },
    }))

    await expect(app.service('docs').find({}, AS_U1)).rejects.toThrow(/carries no 'workspaceId'/)
  })

  test('the claims are on the PRINCIPAL, not only on the client', async () => {
    // `getTable()` re-derives its own scoped copy from ctx.user, so a
    // standing that lived only on $.db is dropped the moment a service
    // touches a model.
    const db = await seeded()
    const { app, seen } = await appWith(db, async () => ({ workspaceId: 1, memberRole: 'admin' }))

    rowsOf(await app.service('docs').find({}, AS_U1))
    expect(seen.user).toMatchObject({ id: 'u1', workspaceId: 1, memberRole: 'admin' })
  })

  test('a FRESH principal — the session handed in is never mutated', async () => {
    // Over WebSocket one session object is resolved at upgrade and handed to
    // every frame. Mutating it leaks one call's tenant into the next call on
    // that socket.
    const db = await seeded()
    const { app } = await appWith(db, async () => ({ workspaceId: 1 }))

    const session = { id: 'u1', role: 'user' }
    await app.service('docs').find({}, { user: session as unknown as SessionContext })
    expect(session).toEqual({ id: 'u1', role: 'user' })
  })

  test('a resolver may not change WHO is calling — refused by name', async () => {
    const db = await seeded()
    const { app } = await appWith(db, async () => ({ id: 'someone-else' }))

    await expect(app.service('docs').find({}, AS_U1)).rejects.toThrow(/may not set 'id'/)
  })

  test('RUNS for an anonymous caller — a guest may hold a claim', async () => {
    // A bearer token is a claim the REQUEST proves, and the population it
    // serves is exactly the one with no `auth().id`: a guest cart, an
    // invitation, an unsubscribe link. Without this the only way to scope
    // those rows is a hook reading them through `asSystem()`, which is the
    // thing Invariant 6 exists to forbid.
    const db = await seeded()
    let saw: unknown = 'never ran'
    const { app } = await appWith(db, async (_ctx, user) => { saw = user; return {} })

    await app.service('docs').find({}, { user: null })
    expect(saw).toBeNull()
  })

  test("a guest's claim scopes the SQL and grants no identity", async () => {
    const db = await seeded()
    const { app } = await appWith(db, async () => ({ workspaceId: 2 }))

    const rows = rowsOf(await app.service('docs').find({}, { user: null }))
    expect(rows.map((r: any) => r.title)).toEqual(['ws two'])
  })

  test('a guest principal does NOT become ctx.user', async () => {
    // The whole of the care this path needs. `sessionGateLevel` grades any
    // object it is handed, and a claims-only principal sets none of
    // isSystemAdmin/isOwner/isAdmin while leaving verifiedAt and activatedAt
    // UNDEFINED — silence, not null — so it falls through to LEVELS.USER.
    // Promoting a guest to a session object would therefore grade every
    // anonymous caller 4, in every app that adopted a resolver, silently.
    const db = await seeded()
    const { app, seen } = await appWith(db, async () => ({ workspaceId: 2 }))

    await app.service('docs').find({}, { user: null })
    expect(seen.user).toBeNull()
    expect(sessionGateLevel(seen.user as never)).toBe(0)
  })

  test('a resolver that claims nothing grants a guest nothing', async () => {
    // `{}` must not re-scope the client to an empty principal — that would be a
    // claim nobody made. The client therefore stays the ROOT one, which is not
    // the same as an unfiltered one: this schema declares row tenancy, so the
    // desugared `@@deny` compares `workspaceId` against a null claim and no row
    // matches. Nothing is the right answer and it is reached honestly.
    const db = await seeded()
    const { app } = await appWith(db, async () => ({}))

    const rows = rowsOf(await app.service('docs').find({}, { user: null }))
    expect(rows.length).toBe(0)
  })

  test('membershipClaim refuses a guest rather than querying for one', async () => {
    // It reads `userId` off the user; with a guest that would become
    // `where: { userId: undefined }`, which matches the first row holding a
    // null column and hands a stranger someone else's standing.
    const db = await seeded()
    const resolver = membershipClaim({
      tenantFrom: () => '1',
      model:      'doc',
      tenant:     'workspaceId',
      subject:    'userId',
      standing:   'title',
    })
    const app = createApp({ db, principal: resolver })
    let claims: unknown
    app.services.register(createService({
      name: 'probe',
      async find(ctx: ServiceContext) { claims = ctx.user; return [] },
    }))

    await app.service('probe').find({}, { user: null })
    expect(claims).toBeNull()
  })

  test('a throw travels — the resolver is Hook tier', async () => {
    const db = await seeded()
    const { app } = await appWith(db, async () => { throw new Error('lookup failed') })

    await expect(app.service('docs').find({}, AS_U1)).rejects.toThrow('lookup failed')
  })
})

describe('membershipClaim()', () => {

  const resolver = (tenant: string | null) => membershipClaim({
    tenantFrom: () => tenant,
    model:      'member',
    subject:    'userId',
    tenant:     'workspaceId',
    standing:   'role',
    standingAs: 'memberRole',
  })

  test('a member gets the claim and the standing', async () => {
    const db = await seeded()
    const { app, seen } = await appWith(db, resolver('1'))

    const rows = await rowsOf(await app.service('docs').find({}, AS_U1))
    expect(rows.map(r => r.title)).toEqual(['ws one'])
    expect(seen.user).toMatchObject({ workspaceId: '1', memberRole: 'admin' })
  })

  test('tenantFrom may answer a promise, and the membership check still runs on what it answers', async () => {
    const db = await seeded()
    const async = (tenant: string) => membershipClaim({
      tenantFrom: async () => tenant, model: 'member', subject: 'userId',
      tenant: 'workspaceId', standing: 'role', standingAs: 'memberRole',
    })
    const { app, seen } = await appWith(db, async('1'))
    expect((await rowsOf(await app.service('docs').find({}, AS_U1))).map(r => r.title)).toEqual(['ws one'])
    expect(seen.user).toMatchObject({ workspaceId: '1', memberRole: 'admin' })

    const other = await appWith(await seeded(), async('2'))
    await expect(other.app.service('docs').find({}, AS_U1)).rejects.toThrow(/do not belong to the 'workspaceId'/)
  })

  test('a NON-member naming a tenant gets no claim, so no rows', async () => {
    // The whole safety of the battery. Hand-written, the version that forgets
    // the membership check emits the claim anyway and every read answers 200
    // over somebody else's rows.
    const db = await seeded()
    const { app, seen } = await appWith(db, resolver('2'))

    // Refused, loudly, rather than answering workspace 2's rows — which is what
    // the hand-written version that forgets the membership check would do.
    await expect(app.service('docs').find({}, AS_U1)).rejects.toThrow(/do not belong to the 'workspaceId'/)
    expect(seen.user).toBeUndefined()
  })

  test('no tenant NAMED is a different refusal from not belonging to one', async () => {
    // Collapsing the two produces a sentence that names nothing: *you do not
    // belong to the workspaceId this request names*, to a request that named
    // none. And the status differs — an incomplete request, not a refused one.
    const db = await seeded()
    const { app } = await appWith(db, resolver(null))

    const err: any = await app.service('docs').find({}, AS_U1).then(() => null, (e: unknown) => e)
    expect(err.message).toMatch(/names no 'workspaceId'/)
    expect(err.status).toBe(400)
  })

  test('…and it quotes how one IS named, which only the resolver knows', async () => {
    const db = await seeded()
    const { app } = await appWith(db, membershipClaim({
      tenantFrom: () => null,
      model:      'member',
      subject:    'userId',
      tenant:     'workspaceId',
      namedBy:    'the X-Workspace-Id header',
    }))

    await expect(app.service('docs').find({}, AS_U1))
      .rejects.toThrow(/name one with the X-Workspace-Id header/)
  })

  test('parks the membership row, so the rest of it costs no second query', async () => {
    const db = await seeded()
    let row: unknown
    const app = createApp({ db, principal: resolver('1') })
    app.services.register(createService({
      name: 'docs',
      async find(ctx: ServiceContext) { row = ctx.locals[MEMBERSHIP]; return [] },
    }))
    rowsOf(await app.service('docs').find({}, AS_U1))
    expect(row).toMatchObject({ userId: 'u1', role: 'admin' })
  })

  test('a grant column reaches the Data boundary\'s grid, per request per tenant', async () => {
    // `FJS-D149`: a capability is always per tenant, so it is read off the
    // MEMBERSHIP row — the same row and the same query the standing comes from,
    // resolved fresh on every request and cached nowhere. The proof is that the
    // same person holds a different set in each workspace and the boundary
    // grades them differently, which is the thing a session-held set cannot do.
    const db: any = await createClient({ db: ':memory:', schema: GRANTS })
    const sys = db.asSystem()
    await sys.member.create({ data: { workspaceId: '1', userId: 'u1', role: 'admin', capabilities: ['Doc.update'] } })
    await sys.member.create({ data: { workspaceId: '2', userId: 'u1', role: 'admin', capabilities: [] } })
    const one = await sys.doc.create({ data: { workspaceId: '1', title: 'a' } })
    const two = await sys.doc.create({ data: { workspaceId: '2', title: 'b' } })

    const editIn = async (tenant: string, id: number) => {
      const app = createApp({ db, principal: grantResolver(tenant) })
      app.services.register(createService({
        name: 'docs',
        methods: ['patch'],
        async patch(ctx: ServiceContext) {
          return ($.db as any).doc.update({ where: { id }, data: { title: 'edited' } })
        },
      }))
      return app.service('docs').patch(String(id), {}, AS_U1)
    }

    // Workspace 1: the membership carries the grant, so the write goes through.
    expect((await editIn('1', one.id) as { title: string }).title).toBe('edited')

    // Workspace 2: same person, same standing, same request shape — and the
    // membership there carries nothing, so the grid refuses by name. Nothing
    // about the session differs between these two calls.
    const err: any = await editIn('2', two.id).then(() => null, (e: unknown) => e)
    expect(err).not.toBeNull()
    expect(err.message).toMatch(/Doc\.update/)
  })

  test('an absent grant column is an empty set, and a non-list is refused by name', async () => {
    // Absent and empty are the same answer and both are legitimate — a fresh
    // viewer holds nothing. A column that is not a list is neither, and coercing
    // it would grade every capability check against a value nobody declared.
    const db: any = await createClient({ db: ':memory:', schema: GRANTS })
    await db.asSystem().member.create({ data: { workspaceId: '1', userId: 'u1', role: 'admin' } })
    const { app, seen } = await appWith(db, grantResolver('1'))
    rowsOf(await app.service('docs').find({}, AS_U1))
    expect(seen.user).toMatchObject({ capabilities: [] })

    const bad = createApp({ db, principal: membershipClaim({
      tenantFrom: () => '1', model: 'member', subject: 'userId',
      tenant: 'workspaceId', capabilities: 'role',   // a String column, not a grant
    }) })
    bad.services.register(createService({ name: 'docs', async find() { return [] } }))
    await expect(bad.service('docs').find({}, AS_U1)).rejects.toThrow(/not a list/)
  })

  test('an accessor that does not exist is refused by name', async () => {
    const db = await seeded()
    const { app } = await appWith(db, membershipClaim({
      tenantFrom: () => '1', model: 'membr', subject: 'userId', tenant: 'workspaceId',
    }))
    // Litestone's own refusal travels: reading an unknown accessor off its
    // client throws, and its message names the model and the schema.
    await expect(app.service('docs').find({}, AS_U1)).rejects.toThrow(/not a table in this schema/)
  })
})

describe('applyClaims()', () => {

  test('re-resolves for a service addressing a different tenant', async () => {
    // A caller who is admin of A must not carry that standing into a request
    // against B — the service whose subject IS the tenant is the usual case.
    const db = await seeded()
    const sys: any = db.asSystem()
    await sys.member.create({ data: { workspaceId: 2, userId: 'u1', role: 'viewer' } })
    await sys.doc.create({ data: { workspaceId: 2, title: 'ws two b' } })

    const app = createApp({ db, principal: async () => ({ workspaceId: 1 }) })
    app.services.register(createService({
      name: 'docs',
      async find(ctx: ServiceContext) {
        applyClaims(ctx, db, { workspaceId: 2 })
        return ($.db as any).doc.findMany({})
      },
    }))

    const rows = await rowsOf(await app.service('docs').find({}, AS_U1))
    expect(rows.map(r => r.title).sort()).toEqual(['ws two', 'ws two b'])
  })
})

// FJS-3833 — an app re-scoping one write reads the claims this request proved
// through `heldClaims`, not through the key they happen to be stored under.
describe('heldClaims()', () => {

  test('names the claims the resolver proved for this call, and {} before any', async () => {
    const db = await seeded()
    const seen: Record<string, unknown>[] = []
    const app = createApp({ db, principal: async () => ({ workspaceId: 1 }) })
    app.services.register(createService({
      name: 'docs',
      async find(ctx: ServiceContext) {
        seen.push(heldClaims(ctx))
        applyClaims(ctx, db, { extra: 'x' })
        seen.push(heldClaims(ctx))
        return []
      },
    }))
    await app.service('docs').find({}, AS_U1)
    expect(seen[0]).toMatchObject({ workspaceId: 1 })
    expect(seen[1]).toMatchObject({ workspaceId: 1, extra: 'x' })
    expect(heldClaims({ locals: {} } as unknown as ServiceContext)).toEqual({})
  })
})

// FJS-1732 / FJS-D1100 — admitted is not a member. A guest on the roster passes
// the schema's tenant deny and is read by `workspaceId == auth().workspaceId`
// as nobody; the app grants the guest something narrower on purpose.
describe('membershipClaim({ guests })', () => {
  const GUESTS = `
    tenancy { strategy row  column workspaceId  claim workspaceId }

    model Member {
      id          Int    @id @default(autoincrement())
      workspaceId Int
      userId      String
      role        String
      @@tenant(none)
    }

    model Doc {
      id          Int    @id @default(autoincrement())
      workspaceId Int
      title       String
      @@allow(read, workspaceId == auth().workspaceId)
    }

    model Note {
      id          Int    @id @default(autoincrement())
      workspaceId Int
      title       String
      @@allow(read, auth().memberRole == 'guest')
    }
  `
  const resolver = (guests?: string[]) => membershipClaim({
    tenantFrom: () => '1', model: 'member', subject: 'userId', tenant: 'workspaceId',
    standing: 'role', standingAs: 'memberRole', ...(guests ? { guests } : {}),
  })

  async function open(role: string, guests?: string[]) {
    const db: any = await createClient({ db: ':memory:', schema: GUESTS, claims: ['memberRole'] })
    const sys = db.asSystem()
    await sys.member.create({ data: { workspaceId: 1, userId: 'u1', role } })
    await sys.doc.create({ data: { workspaceId: 1, title: 'ws one' } })
    await sys.doc.create({ data: { workspaceId: 2, title: 'ws two' } })
    await sys.note.create({ data: { workspaceId: 1, title: 'note one' } })
    await sys.note.create({ data: { workspaceId: 2, title: 'note two' } })
    const app = createApp({ db, principal: resolver(guests) })
    app.services.register(createService({ name: 'docs',  async find(ctx: ServiceContext) { return ($.db as any).doc.findMany({}) } }))
    app.services.register(createService({ name: 'notes', async find(ctx: ServiceContext) { return ($.db as any).note.findMany({}) } }))
    return app
  }

  test('a member row reads the common policy', async () => {
    const app = await open('member', ['guest'])
    expect((await rowsOf(await app.service('docs').find({}, AS_U1))).map(r => r.title)).toEqual(['ws one'])
  })

  test('a guest row passes the tenant deny and is no member to the common policy', async () => {
    const app = await open('guest', ['guest'])
    expect(await rowsOf(await app.service('docs').find({}, AS_U1))).toEqual([])
  })

  test('the narrower rule the app writes for the guest reads their tenant and no other', async () => {
    const app = await open('guest', ['guest'])
    expect((await rowsOf(await app.service('notes').find({}, AS_U1))).map(r => r.title)).toEqual(['note one'])
  })

  test('without `guests` the same row is a member, as before', async () => {
    const app = await open('guest')
    expect((await rowsOf(await app.service('docs').find({}, AS_U1))).map(r => r.title)).toEqual(['ws one'])
  })

  test('`guests` with no `standing` is refused by name', () => {
    expect(() => membershipClaim({ tenantFrom: () => '1', model: 'member', subject: 'userId', tenant: 'workspaceId', guests: ['guest'] }))
      .toThrow(/guests.*standing/)
  })
})

// FJS-3282 / FJS-D1279 — a person is a teacher in course A and a student in B,
// and a course is not a tenant. The scope resolver sits beside the tenant's on
// the same request, so nothing it does may answer the tenant's question.
describe('membershipClaim({ scope })', () => {
  const COURSES = `
    tenancy { strategy row  column workspaceId  claim workspaceId }
    claim courseId
    claim courseRole

    model Member {
      id          Int    @id @default(autoincrement())
      workspaceId String
      userId      String
      role        String
      @@tenant(none)
    }

    model Enrollment {
      id       Int    @id @default(autoincrement())
      courseId String
      userId   String
      role     String
      @@tenant(none)
    }

    model Submission {
      id          Int    @id @default(autoincrement())
      workspaceId String
      courseId    String
      title       String
      @@allow(read, courseId == auth().courseId && auth().courseRole == 'teacher')
    }
  `
  const workspace = (named: string | null) => membershipClaim({
    tenantFrom: () => named, model: 'member', subject: 'userId', tenant: 'workspaceId',
    standing: 'role', standingAs: 'memberRole', namedBy: 'the X-Workspace-Id header',
  })
  const course = (named: string | null) => membershipClaim({
    scopeFrom: () => named, model: 'enrollment', subject: 'userId', scope: 'courseId',
    standing: 'role', standingAs: 'courseRole', namedBy: 'the X-Course header',
  })

  async function open(principal: PrincipalResolver | PrincipalResolver[]) {
    const db: any = await createClient({ db: ':memory:', schema: COURSES, claims: ['memberRole'] })
    const sys = db.asSystem()
    await sys.member.create({ data: { workspaceId: 'w1', userId: 'u1', role: 'member' } })
    // 'w1' is a course too: ids of two nouns may collide, and the job test reads it.
    for (const [courseId, role] of [['a', 'teacher'], ['b', 'student'], ['w1', 'teacher']])
      await sys.enrollment.create({ data: { courseId, userId: 'u1', role } })
    for (const courseId of ['a', 'b', 'c', 'w1'])
      await sys.submission.create({ data: { workspaceId: 'w1', courseId, title: `in ${courseId}` } })
    const seen: { user?: any; row?: any } = {}
    const auth = { sessionFor: async (id: string) => ({ id, userType: 'user', authMethod: 'created' }) } as any
    const app = createApp({ db, auth, principal })
    app.services.register(createService({
      name: 'submissions',
      async find(ctx: ServiceContext) {
        seen.user = ctx.user
        seen.row  = ctx.locals[MEMBERSHIP]
        return ($.db as any).submission.findMany({})
      },
    }))
    const titles = async () => (await rowsOf(await app.service('submissions').find({}, AS_U1))).map(r => r.title)
    return { app, titles, seen }
  }

  test('the standing is the one held in the course the request names', async () => {
    const a = await open([workspace('w1'), course('a')])
    expect(await a.titles()).toEqual(['in a'])
    expect(a.seen.user).toMatchObject({ workspaceId: 'w1', memberRole: 'member', courseId: 'a', courseRole: 'teacher' })

    const b = await open([workspace('w1'), course('b')])
    expect(await b.titles()).toEqual([])
    expect(b.seen.user).toMatchObject({ courseId: 'b', courseRole: 'student' })
  })

  test('a course the caller is not in is no claim, and the tenant still stands', async () => {
    const { titles, seen } = await open([workspace('w1'), course('c')])
    expect(await titles()).toEqual([])
    expect(seen.user.workspaceId).toBe('w1')
    expect(seen.user).not.toHaveProperty('courseId')
    expect(seen.user).not.toHaveProperty('courseRole')
  })

  test('the parked row stays the tenant\'s, in either order', async () => {
    for (const principal of [[workspace('w1'), course('a')], [course('a'), workspace('w1')]]) {
      const { titles, seen } = await open(principal)
      await titles()
      expect(seen.row).toMatchObject({ workspaceId: 'w1', role: 'member' })
    }
  })

  test('the tenant refusal is the tenant\'s, whatever the scope answered', async () => {
    // A 403 for a workspace the caller is not in, not a 400 naming X-Course.
    const stranger = await open([workspace('w2'), course(null)])
    const refused: any = await stranger.titles().then(() => null, (e: unknown) => e)
    expect(refused.status).toBe(403)

    // And a 400 naming the workspace header, not a 403 off the course.
    const unnamed = await open([workspace(null), course('c')])
    const missing: any = await unnamed.titles().then(() => null, (e: unknown) => e)
    expect(missing.status).toBe(400)
    expect(missing.message).toMatch(/the X-Workspace-Id header/)
  })

  test('work queued for a tenant does not name that tenant as its course', async () => {
    const { app, seen } = await open([workspace(null), course(null)])
    const rows = await app.runAs('u1', { tenant: 'w1' }, () => app.service('submissions').find({}))
    expect(await rowsOf(rows)).toEqual([])
    expect(seen.user.workspaceId).toBe('w1')
    expect(seen.user).not.toHaveProperty('courseId')
  })

  test('describes the scope as itself, and passes its header on', () => {
    const named = membershipClaim({
      scopeFrom: header('X-Course'), model: 'enrollment', subject: 'userId', scope: 'courseId', standing: 'role',
    })
    expect(named.describe()).toMatchObject({
      kind: 'membership', tenant: null, scope: 'courseId', claims: ['courseId', 'role'], headers: ['X-Course'],
    })
  })

  test('a mix of the two spellings, half of one, and a tenant-only option are refused by name', () => {
    const base = { model: 'enrollment', subject: 'userId' }
    const from = () => 'a'
    const make = (o: Record<string, unknown>) => () => membershipClaim({ ...base, ...o } as any)
    expect(make({ scope: 'courseId', scopeFrom: from, tenant: 'workspaceId', tenantFrom: from })).toThrow(/tenant.*scope/)
    expect(make({ scope: 'courseId', tenantFrom: from })).toThrow(/scopeFrom/)
    expect(make({ tenant: 'workspaceId' })).toThrow(/tenantFrom/)
    expect(make({ scope: 'courseId', scopeFrom: from, standing: 'role', guests: ['guest'] })).toThrow(/guests/)
    expect(make({ scope: 'courseId', scopeFrom: from, include: ['course'] })).toThrow(/include/)
  })
})
