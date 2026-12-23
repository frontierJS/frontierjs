// A locked child travels with a parent's onDelete: Cascade (FJS-3120, FJS-D1281).
//
// `@@gate delete 9` reads "nothing may remove this row". SQLite's cascade ran
// past it, so deleting the parent removed every locked child and the gate was
// graded against the verb and not the effect. The parent delete is refused,
// as Restrict would, whenever the cascade would take a row of a model that
// grades LOCKED at delete. A parent with no such child row is still deletable.

import { describe, it, expect } from 'bun:test'
import { createClient, ForeignKeyError } from '../src/index.js'

const SCHEMA = `
model User {
  id   Int     @id
  role String?
  @@auth
}

model Incident {
  id      Int              @id
  title   String
  posts   IncidentUpdate[]
  notes   Note[]
  @@gate(0.4.4.4)
}

model IncidentUpdate {
  id         Int      @id
  incident   Incident @relation(fields: [incidentId], references: [id], onDelete: Cascade)
  incidentId Int
  body       String
  @@gate(0.4.9.9)
}

model Note {
  id         Int      @id
  incident   Incident @relation(fields: [incidentId], references: [id], onDelete: Cascade)
  incidentId Int
  body       String
  @@gate(0.4.4.4)
}
`

const USER = { id: 1, role: 'member' }

async function seeded() {
  const db  = await createClient({ schema: SCHEMA, db: ':memory:' })
  const sys = db.asSystem()
  await sys.incident.create({ data: { id: 1, title: 'down' } })
  await sys.incident.create({ data: { id: 2, title: 'quiet' } })
  await sys.incidentUpdate.create({ data: { incidentId: 1, body: 'investigating' } })
  await sys.note.create({ data: { incidentId: 2, body: 'fyi' } })
  return { db, sys }
}

describe('a locked child blocks its parent delete (FJS-3120)', () => {
  it('delete is refused for a gated caller and the child survives', async () => {
    const { db, sys } = await seeded()
    const err = await db.$setAuth(USER).incident.delete({ where: { id: 1 } }).then(() => null, (e: any) => e)
    expect(err).toBeInstanceOf(ForeignKeyError)
    expect(err.message).toContain('IncidentUpdate')
    expect(await sys.incident.count()).toBe(2)
    expect(await sys.incidentUpdate.count()).toBe(1)
  })

  it('asSystem is refused too: 9 is not reachable by anyone', async () => {
    const { sys } = await seeded()
    const err = await sys.incident.delete({ where: { id: 1 } }).then(() => null, (e: any) => e)
    expect(err).toBeInstanceOf(ForeignKeyError)
    expect(await sys.incidentUpdate.count()).toBe(1)
  })

  it('deleteMany is refused and nothing is removed', async () => {
    const { db, sys } = await seeded()
    const err = await db.$setAuth(USER).incident.deleteMany({ where: {} }).then(() => null, (e: any) => e)
    expect(err).toBeInstanceOf(ForeignKeyError)
    expect(await sys.incident.count()).toBe(2)
  })

  it('remove on a parent with no locked child row still goes, cascading the open child', async () => {
    const { db, sys } = await seeded()
    await db.$setAuth(USER).incident.delete({ where: { id: 2 } })
    expect(await sys.incident.count()).toBe(1)
    expect(await sys.note.count()).toBe(0)
  })

  it('a parent that has no children is deletable', async () => {
    const { db, sys } = await seeded()
    await sys.incident.create({ data: { id: 3, title: 'empty' } })
    await db.$setAuth(USER).incident.delete({ where: { id: 3 } })
    expect(await sys.incident.count()).toBe(2)
  })
})

// A soft remove is an UPDATE, but it DELETEs a @hardDelete child itself, so the
// lock is asked there as well (FJS-4924).
const SOFT = `
model User {
  id   Int     @id
  role String?
  @@auth
}

model Site {
  id        Int       @id
  projects  Project[]
  deletedAt DateTime?
  @@softDelete(cascade)
  @@gate(0.4.4.4)
}

model Project {
  id        Int       @id
  site      Site?     @relation(fields: [siteId], references: [id])
  siteId    Int?
  entries   Entry[]   @hardDelete
  drafts    Draft[]   @hardDelete
  notes     Note[]    @hardDelete
  deletedAt DateTime?
  @@softDelete(cascade)
  @@gate(0.4.4.4)
}

/// Locked, and its relation declares no onDelete: the cascade's own DELETE is what would take it.
model Entry {
  id        Int     @id
  project   Project @relation(fields: [projectId], references: [id])
  projectId Int
  @@gate(8.8.9.9)
}

/// Open, with a locked model under its onDelete: Cascade.
model Draft {
  id        Int       @id
  project   Project   @relation(fields: [projectId], references: [id], onDelete: Cascade)
  projectId Int
  receipts  Receipt[]
  @@gate(0.4.4.4)
}

model Receipt {
  id      Int   @id
  draft   Draft @relation(fields: [draftId], references: [id], onDelete: Cascade)
  draftId Int
  @@gate(0.4.9.9)
}

model Note {
  id        Int     @id
  project   Project @relation(fields: [projectId], references: [id], onDelete: Cascade)
  projectId Int
  @@gate(0.4.4.4)
}
`

async function softSeeded() {
  const db  = await createClient({ schema: SOFT, db: ':memory:' })
  const sys = db.asSystem()
  await sys.site.create({ data: { id: 1 } })
  for (const id of [1, 2, 3]) await sys.project.create({ data: { id, siteId: id === 1 ? 1 : null } })
  await sys.entry.create({ data: { id: 10, projectId: 1 } })
  await sys.draft.create({ data: { id: 20, projectId: 2 } })
  await sys.receipt.create({ data: { id: 30, draftId: 20 } })
  for (const id of [1, 2, 3]) await sys.note.create({ data: { id, projectId: id } })
  return { db, sys, user: db.$setAuth(USER) }
}

const refusal = (p: Promise<any>) => p.then(() => null, (e: any) => e)

async function untouched(sys: any) {
  expect(await sys.site.count()).toBe(1)
  expect(await sys.project.count()).toBe(3)
  expect(await sys.entry.count()).toBe(1)
  expect(await sys.draft.count()).toBe(1)
  expect(await sys.receipt.count()).toBe(1)
  expect(await sys.note.count()).toBe(3)
}

describe('a locked @hardDelete child blocks a soft remove (FJS-4924)', () => {
  it('remove is refused and nothing is stamped or deleted', async () => {
    const { sys, user } = await softSeeded()
    const err = await refusal(user.project.remove({ where: { id: 1 } }))
    expect(err).toBeInstanceOf(ForeignKeyError)
    expect(err.message).toContain('Entry')
    // Entry reads at 8, so this caller is told the model and never the id.
    expect(err.message).not.toContain('10')
    await untouched(sys)
  })

  it('asSystem is refused too, and is told which row', async () => {
    const { sys } = await softSeeded()
    const err = await refusal(sys.project.remove({ where: { id: 1 } }))
    expect(err).toBeInstanceOf(ForeignKeyError)
    expect(err.message).toContain('10')
    await untouched(sys)
  })

  it('removeMany is refused whole', async () => {
    const { sys, user } = await softSeeded()
    expect(await refusal(user.project.removeMany({ where: {} }))).toBeInstanceOf(ForeignKeyError)
    await untouched(sys)
  })

  it('a locked row under an open @hardDelete child refuses it', async () => {
    const { sys, user } = await softSeeded()
    const err = await refusal(user.project.remove({ where: { id: 2 } }))
    expect(err).toBeInstanceOf(ForeignKeyError)
    expect(err.message).toContain('Receipt')
    await untouched(sys)
  })

  it('a locked row two soft levels down refuses the root', async () => {
    const { sys, user } = await softSeeded()
    expect(await refusal(user.site.remove({ where: { id: 1 } }))).toBeInstanceOf(ForeignKeyError)
    await untouched(sys)
  })

  it('inside a transaction the caller catches, only the remove is undone', async () => {
    const { sys } = await softSeeded()
    await sys.$transaction(async (tx: any) => {
      await tx.project.create({ data: { id: 4 } })
      expect(await refusal(tx.project.remove({ where: { id: 1 } }))).toBeInstanceOf(ForeignKeyError)
    })
    expect(await sys.project.count()).toBe(4)
    expect(await sys.note.count()).toBe(3)
  })

  it('a parent with no locked row still goes, and takes its open child', async () => {
    const { sys, user } = await softSeeded()
    await user.project.remove({ where: { id: 3 } })
    expect(await sys.project.count()).toBe(2)
    expect(await sys.note.count()).toBe(2)
  })
})

// A soft cascade that would only STAMP a locked child hides it from every read,
// which the child's own remove() is refused for, so the parent's is too.
const STAMP = (rel = '') => `
model User {
  id   Int     @id
  role String?
  @@auth
}

model Folder {
  id        Int       @id
  binders   Binder[]
  deletedAt DateTime?
  @@softDelete(cascade)
  @@gate(0.4.4.4)
}

model Binder {
  id        Int       @id
  folder    Folder?   @relation(fields: [folderId], references: [id])
  folderId  Int?
  records   Record[] ${rel}
  pages     Page[]
  deletedAt DateTime?
  @@softDelete(cascade)
  @@gate(0.4.4.4)
}

model Record {
  id        Int       @id
  binder    Binder    @relation(fields: [binderId], references: [id])
  binderId  Int
  deletedAt DateTime?
  @@softDelete
  @@gate(0.4.4.9)
}

/// Open and soft, with a locked model under an onDelete: Cascade a stamp never fires.
model Page {
  id        Int       @id
  binder    Binder    @relation(fields: [binderId], references: [id])
  binderId  Int
  stamps    Stamp[]
  deletedAt DateTime?
  @@softDelete
  @@gate(0.4.4.4)
}

model Stamp {
  id     Int  @id
  page   Page @relation(fields: [pageId], references: [id], onDelete: Cascade)
  pageId Int
  @@gate(0.4.9.9)
}
`

async function stampSeeded(rel?: string) {
  const db  = await createClient({ schema: STAMP(rel), db: ':memory:' })
  const sys = db.asSystem()
  await sys.folder.create({ data: { id: 1 } })
  await sys.binder.create({ data: { id: 1, folderId: 1 } })
  await sys.binder.create({ data: { id: 2 } })
  await sys.record.create({ data: { id: 10, binderId: 1 } })
  await sys.page.create({ data: { id: 1, binderId: 1 } })
  await sys.page.create({ data: { id: 2, binderId: 2 } })
  await sys.stamp.create({ data: { id: 1, pageId: 2 } })
  return { sys, user: db.$setAuth(USER) }
}

describe('a locked child blocks a soft remove that would stamp it (FJS-D1281)', () => {
  it('remove, removeMany, a soft grandparent and asSystem are all refused, and nothing is stamped', async () => {
    const { sys, user } = await stampSeeded()
    for (const go of [
      () => user.binder.remove({ where: { id: 1 } }),
      () => user.binder.removeMany({ where: {} }),
      () => user.folder.remove({ where: { id: 1 } }),
      () => sys.binder.remove({ where: { id: 1 } }),
    ]) {
      const err = await refusal(go())
      expect(err).toBeInstanceOf(ForeignKeyError)
      expect(err.message).toContain('Record 10')
      expect(await sys.folder.count()).toBe(1)
      expect(await sys.binder.count()).toBe(2)
      expect(await sys.record.count()).toBe(1)
      expect(await sys.page.count()).toBe(2)
    }
  })

  it('a locked child already stamped holds nothing', async () => {
    const { sys } = await stampSeeded()
    await sys.sql`UPDATE record SET "deletedAt" = '2026-01-01T00:00:00.000Z'`
    await sys.binder.remove({ where: { id: 1 } })
    expect(await sys.binder.count()).toBe(1)
  })

  it('a locked row under a stamped child is not reached, so it does not block', async () => {
    const { sys, user } = await stampSeeded()
    await user.binder.remove({ where: { id: 2 } })
    expect(await sys.page.count()).toBe(1)
    expect(await sys.stamp.count()).toBe(1)
  })

  it('@keep on the relation lets the parent go and leaves the child live', async () => {
    const { sys, user } = await stampSeeded('@keep')
    await user.binder.remove({ where: { id: 1 } })
    expect(await sys.binder.count()).toBe(1)
    expect(await sys.record.count()).toBe(1)
  })
})
