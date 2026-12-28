// FJS-5027 — a create rule reads the parent the row LANDS under, whichever way
// the payload names it. The rule was graded on the payload before a nested
// connect or create supplied the key, so it read no parent, or the parent a
// stated key named beside the connect, and the row was written under another.

import { describe, it, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createClient } from '../src/index.js'

const schema = (rule: string, opt = '', org = '') => `
model Org { id Int @id  name String  ownerId Int  region String @default("eu")  docs Doc[]
  @@gate(0)  @@allow(create, true)  @@allow(update, ownerId == auth().id)  ${org || '@@allow(read, true)'} }
model Doc { id Int @id @default(autoincrement())  orgId Int${opt}  region String?
  org Org${opt} @relation(fields: [orgId], references: [id])
  @@gate(0)  @@allow(read, true)  ${rule} }`

const CHECK = `@@allow(create, check(org, 'update'))`

async function open(text: string, db = ':memory:') {
  const root: any = await createClient({ db, claims: ['id'], schema: text })
  await root.asSystem().org.createMany({ data: [
    { id: 1, name: 'theirs', ownerId: 9 }, { id: 2, name: 'mine', ownerId: 1 },
  ] })
  return { root, me: root.$setAuth({ id: 1 }), sys: root.asSystem() }
}

const nameOf = async (p: Promise<any>) => p.then(() => 'written', (e: any) => e.name)

describe('a create rule reads the parent a nested write names', () => {
  for (const opt of ['', '?']) {
    for (const rule of [CHECK, '@@allow(create, org.ownerId == auth().id)', '@@deny(create, orgId == 1)  @@allow(create, true)']) {
      it(`${rule} on org${opt}: connect answers as the key does`, async () => {
        const { root, me, sys } = await open(schema(rule, opt))
        const written = async (data: any) => nameOf(me.doc.create({ data }))
        expect(await written({ orgId: 1 })).toBe('AccessDeniedError')
        expect(await written({ org: { connect: { id: 1 } } })).toBe('AccessDeniedError')
        expect(await written({ org: { connect: { name: 'theirs' } } })).toBe('AccessDeniedError')
        expect(await written({ orgId: 2, org: { connect: { id: 1 } } })).toBe('AccessDeniedError')
        expect(await written({ org: { connectOrCreate: { where: { id: 1 }, create: { id: 1, name: 'x', ownerId: 1 } } } })).toBe('AccessDeniedError')
        expect(await sys.doc.count()).toBe(0)

        expect(await written({ orgId: 2 })).toBe('written')
        expect(await written({ org: { connect: { id: 2 } } })).toBe('written')
        expect(await sys.doc.count({ where: { orgId: 2 } })).toBe(2)
        await root.$close()
      })
    }
  }

  it('upsert takes the same answer on its create half', async () => {
    const { root, me, sys } = await open(schema(CHECK, '?'))
    const up = (id: number) => nameOf(me.doc.upsert({ where: { id: 50 + id }, create: { org: { connect: { id } } }, update: { region: 'x' } }))
    expect(await up(1)).toBe('AccessDeniedError')
    expect(await up(2)).toBe('written')
    expect(await sys.doc.count()).toBe(1)
    await root.$close()
  })

  // Over a file the reads have a connection of their own, which does not see
  // the parent until the unit commits.
  it('a parent created in the call is graded, and a refusal takes it back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nested-parent-'))
    const { root, me, sys } = await open(schema(CHECK), join(dir, 'a.db'))
    expect(await nameOf(me.doc.create({ data: { org: { create: { id: 3, name: 'n', ownerId: 1 } } } }))).toBe('written')
    expect(await nameOf(me.doc.create({ data: { org: { create: { id: 4, name: 'n', ownerId: 9 } } } }))).toBe('AccessDeniedError')
    expect((await sys.org.findMany({ orderBy: { id: 'asc' } })).map((o: any) => o.id)).toEqual([1, 2, 3])
    expect(await sys.doc.count()).toBe(1)
    await root.$close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('a parent the caller made and cannot read back is not refused as hidden', async () => {
    const { root, me } = await open(schema('@@allow(create, true)', '', '@@allow(read, ownerId == auth().id)'))
    expect(await nameOf(me.doc.create({ data: { org: { create: { id: 3, name: 'n', ownerId: 9 } } } }))).toBe('written')
    await root.$close()
  })

  it('a hidden parent still answers as a missing one', async () => {
    const { root, me } = await open(schema(CHECK, '?', '@@allow(read, ownerId == auth().id)'))
    const say = (id: number) => me.doc.create({ data: { org: { connect: { id } } } })
      .then(() => 'written', (e: any) => `${e.name}: ${e.message}`.replaceAll(String(id), 'N'))
    expect(await say(1)).toBe(await say(77))
    await root.$close()
  })
})

describe('what else a create fills from its parent', () => {
  it('@default(org.region) copies the connected parent, as it does the keyed one', async () => {
    const { root, sys } = await open(schema('').replace('region String?', 'region String @default(org.region)'))
    expect((await sys.doc.create({ data: { orgId: 1 } })).region).toBe('eu')
    expect((await sys.doc.create({ data: { org: { connect: { id: 1 } } } })).region).toBe('eu')
    await root.$close()
  })

  it('@sequence(scope: orgId) counts in the connected parent', async () => {
    const { root, sys } = await open(schema('').replace('region String?', 'number Int @sequence(scope: orgId)'))
    const numbers = []
    for (const data of [{ orgId: 1 }, { org: { connect: { id: 1 } } }, { org: { connect: { id: 2 } } }])
      numbers.push((await sys.doc.create({ data })).number)
    expect(numbers).toEqual([1, 2, 1])
    await root.$close()
  })
})
