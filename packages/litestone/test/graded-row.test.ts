// test/graded-row.test.ts — a grader and the write it speaks for give one answer.
//
// `transitions()` and `$checkWrite` decide which buttons a screen draws. Each
// case asks them and then makes the write, on one row the write admits and one
// it refuses, so a grader that said the same thing to everybody fails here too.

import { describe, test, expect } from 'bun:test'
import { createClient } from '../src/index.js'

const ENC = 'a'.repeat(64)

async function clientFor(owner: string, rules: string, extra: Record<string, unknown> = {}) {
  return createClient({ db: ':memory:', claims: ['id', 'n'], ...extra, schema: `
    enum S { draft  sent }
    model D {
      id    Int @id @default(autoincrement())
      ${owner}
      note  String @default("a")
      s     S @default(draft)
      @@allow(read, true)
      @@allow(create, true)
      ${rules}
      @@transitions(s, go: draft -> sent)
    }` } as any)
}

const ran = (p: Promise<unknown>) => p.then(r => r != null, (e: any) => {
  if (e.constructor.name !== 'AccessDeniedError') throw e
  return false
})

/** What the graders said of row `id`, beside what the writes did. */
async function both(db: any, who: unknown, id: number) {
  const u    = db.$setAuth(who)
  const row  = await u.d.findFirst({ where: { id } })
  const move = (await u.d.transitions(row)).find((m: any) => m.name === 'go')
  const said = { update: (await u.$checkWrite('d', 'update', row)).ok, go: move.allowed, remove: (await u.$checkWrite('d', 'delete', row)).ok }
  const did  = {
    update: await ran(u.d.update({ where: { id }, data: { note: 'b' } })),
    go:     await ran(u.d.transition(id, 'go')),
    remove: await ran(u.d.delete({ where: { id } })),
  }
  return { said, did }
}

const all = (v: boolean) => ({ update: v, go: v, remove: v })

describe('a policy reading a column the caller cannot see is graded on the stored row (FJS-4979)', () => {
  const HIDDEN: Array<[string, string, Record<string, unknown>?]> = [
    ['@guarded',        'owner String? @guarded'],
    ['@omit',           'owner String? @omit'],
    ['@omit(all)',      'owner String? @omit(all)'],
    ['a field @allow',  'owner String? @allow(read, auth().id == "nobody")'],
    ['@guarded @map',   'owner String? @guarded @map("owner_col")'],
    ['@encrypted(deterministic: true)', 'owner String? @encrypted(deterministic: true)', { encryptionKey: ENC }],
  ]
  for (const op of ['update', 'postUpdate'])
    for (const [name, column, opts] of HIDDEN) {
      if (op === 'postUpdate' && opts) continue   // createClient refuses an encoded column there
      test(`${op} over ${name}`, async () => {
        const db = await clientFor(column, `@@allow(${op}, owner == auth().id)\n @@allow(delete, owner == auth().id)`, opts)
        await db.asSystem().d.create({ data: { owner: 'u1' } })
        await db.asSystem().d.create({ data: { owner: 'u2' } })
        const mine   = await both(db, { id: 'u1' }, 1)
        const theirs = await both(db, { id: 'u1' }, 2)
        expect(mine).toEqual({ said: all(true), did: all(true) })
        expect(theirs).toEqual({ said: all(false), did: all(false) })
        await db.$close()
      })
    }

  // The fail-open half: absent reads as null, so a rule asking for null passed.
  for (const op of ['update', 'postUpdate'])
    test(`${op} asking a hidden column to be null refuses the row where it is not`, async () => {
      const db = await clientFor('owner String? @guarded', `@@allow(${op}, owner == null)\n @@allow(delete, owner == null)`)
      await db.asSystem().d.create({ data: { owner: 'u1' } })
      await db.asSystem().d.create({ data: {} })
      expect(await both(db, { id: 'u1' }, 1)).toEqual({ said: all(false), did: all(false) })
      expect(await both(db, { id: 'u1' }, 2)).toEqual({ said: all(true),  did: all(true) })
      await db.$close()
    })

  test('postUpdate over a hidden Boolean', async () => {
    const db = await clientFor('owner Boolean @default(false) @guarded', `@@allow(postUpdate, owner == true)`)
    await db.asSystem().d.create({ data: { owner: true } })
    await db.asSystem().d.create({ data: { owner: false } })
    expect((await both(db, { id: 'u' }, 1)).did.update).toBe(true)
    expect((await both(db, { id: 'u' }, 2)).did.update).toBe(false)
    await db.$close()
  })

  test('postUpdate in a bulk update and an upsertMany', async () => {
    const db = await clientFor('owner String? @guarded', `@@allow(update, true)\n @@allow(postUpdate, owner == auth().id)`)
    await db.asSystem().d.create({ data: { owner: 'u1' } })
    const mine = db.$setAuth({ id: 'u1' }), other = db.$setAuth({ id: 'u2' })
    expect(await ran(mine.d.updateMany({ where: { id: 1 }, data: { note: 'c' } }))).toBe(true)
    expect(await ran(other.d.updateMany({ where: { id: 1 }, data: { note: 'c' } }))).toBe(false)
    const up = (c: any) => c.d.upsertMany({ data: [{ id: 1, note: 'd' }], conflictTarget: ['id'], update: ['note'] })
    expect(await ran(up(mine))).toBe(true)
    await expect(up(other)).rejects.toThrow(/post-update/)
    await db.$close()
  })

  test('the refusing rule still says its own sentence, and the withheld value stays withheld', async () => {
    const db = await clientFor('owner String? @guarded', `@@allow(update, owner == auth().id, "Only the owner edits this")`)
    await db.asSystem().d.create({ data: { owner: 'u1' } })
    const u   = db.$setAuth({ id: 'u2' })
    const row = await u.d.findFirst({ where: { id: 1 } })
    expect(await u.$checkWrite('d', 'update', row)).toEqual({ ok: false, message: 'Only the owner edits this', rule: 'allow' })
    const mine = await db.$setAuth({ id: 'u1' }).d.update({ where: { id: 1 }, data: { note: 'z' } })
    expect('owner' in mine).toBe(false)
    await db.$close()
  })

  test('a row the table does not hold is graded as given', async () => {
    const db = await clientFor('owner String?', `@@allow(update, owner == auth().id)`)
    const u  = db.$setAuth({ id: 'u1' })
    expect((await u.$checkWrite('d', 'update', { owner: 'u1' })).ok).toBe(true)
    expect((await u.$checkWrite('d', 'update', { id: 99, owner: 'u2' })).ok).toBe(false)
    await db.$close()
  })
})

describe('the model\'s update gate is the floor under a move (FJS-4977)', () => {
  const make = async (gate: string, move: string) => {
    const db = await createClient({ db: ':memory:', claims: ['id', 'role', 'isAdmin'], schema: `
      enum S { draft  sent }
      model T {
        id Int @id @default(autoincrement())
        s  S   @default(draft)
        @@gate(${gate})
        @@transitions(s, submit: draft -> sent${move})
      }` } as any)
    await db.asSystem().t.create({ data: {} })
    return db
  }
  const user = { id: 1, role: 'user' }, admin = { id: 2, role: 'user', isAdmin: true }

  for (const move of ['', ' @gate(4)'])
    test(`a move${move || ' with no gate'} under update 5`, async () => {
      const db   = await make('0.1.5.5', move)
      const seen = async (c: any) => (await c.t.transitions(1)).map((m: any) => [m.name, m.allowed, m.refusedBy])
      expect(await seen(db.$setAuth(user))).toEqual([['submit', false, 'gate']])
      expect(await ran(db.$setAuth(user).t.transition(1, 'submit'))).toBe(false)
      expect(await seen(db.$setAuth(admin))).toEqual([['submit', true, null]])
      expect(await seen(db.asSystem())).toEqual([['submit', true, null]])
      expect(await ran(db.$setAuth(admin).t.transition(1, 'submit'))).toBe(true)
      await db.$close()
    })
})
