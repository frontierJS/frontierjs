// read-as.test.ts — `$readAs`, the fifth sibling.
//
// `FJS-631`. `@@allow` compiles into a SELECT's WHERE, so a row that reaches a
// caller through a query is filtered by construction and a row that reaches
// them any other way is filtered by nothing. Junction owns the fan-out of a
// broadcast and cannot own the rule — the gate, the row policies and the field
// policies are declared here, and a second implementation of any of them is a
// second answer to who may read.
//
// Every refusal below is paired with the acceptance of the identical row by a
// principal the schema admits, for `FJS-351`'s reason: a function that refuses
// everything is indistinguishable from one that works, from the refused side.

import { test, expect, describe } from 'bun:test'
import { createClient } from '../src/core/client.js'

const SCHEMA = `
database main { path ":memory:" }

model Order {
  id         Int     @id @default(autoincrement())
  reference  String
  total      Int
  margin     Int?    @allow(read, auth().isStaff == true)
  internal   String? @guarded
  userId     String?
  @@gate(1.4.4.5)
  @@allow(read, auth().isStaff == true)
  @@allow(read, userId == auth().id)
}

// Reads at 0, no policy, no field rule — nothing to grade.
model Product {
  id   Int    @id @default(autoincrement())
  name String
  @@gate(0)
}

// Declares nothing in a schema that declares access: system-only (FJS-D1212).
model Bare {
  id   Int    @id @default(autoincrement())
  name String
}

// Gated but unpoliced: the gate alone is a reason to grade.
model Ledger {
  id   Int @id @default(autoincrement())
  memo String
  @@gate(5.8.9.9)
}

// A policy and nothing else. Order carries a gate AND a policy, so a check that
// never read the policy still graded it — this is the model that tells them apart.
model Note {
  id     Int     @id @default(autoincrement())
  userId String?
  @@allow(read, userId == auth().id)
}

model Draft {
  id     Int     @id @default(autoincrement())
  hidden Boolean @default(false)
  @@deny(read, hidden == true)
}

// Read is on the grid and on nothing else: no gate, no policy. Each verb is a
// capability the caller's role holds (FJS-2527).
model Lead {
  id   Int    @id @default(autoincrement())
  name String
  @@capabilities(all)
  @@gate(0)
}

// The grid without \`(all)\`: writes and moves only, so read stays open.
model Memo {
  id   Int    @id @default(autoincrement())
  body String
  @@capabilities
  @@gate(0)
}
`

const client = () => createClient({ schema: SCHEMA, resolveFrom: import.meta.dir })

const ROW = { id: 1, reference: 'ORD-1001', total: 4194, margin: 1200, internal: 'do not show', userId: 'u-owner' }
const staff    = { id: 'u-staff', isStaff: true }
const owner    = { id: 'u-owner', isStaff: false }
const stranger = { id: 'u-other', isStaff: false }

describe('who may see the row at all', () => {
  test('nobody is refused by the gate — the whole answer for a stranger', async () => {
    const db = await client()
    expect(await db.$readAs('order', ROW, null)).toBeNull()
  })

  test('a signed-in caller the row policy excludes is refused', async () => {
    const db = await client()
    expect(await db.$readAs('order', ROW, stranger)).toBeNull()
  })

  test('and the controls — the owner and staff each get the row', async () => {
    const db = await client()
    expect((await db.$readAs('order', ROW, owner))?.id).toBe(1)
    expect((await db.$readAs('order', ROW, staff))?.id).toBe(1)
  })

  test('the gate is asked BEFORE the row policy, as every other layer reads it', async () => {
    // `Ledger` declares a gate and no policy, so a caller below it is refused
    // by a mechanism a policy walk would never reach.
    const db = await client()
    expect(await db.$readAs('ledger', { id: 1, memo: 'x' }, owner)).toBeNull()
    expect((await db.$readAs('ledger', { id: 1, memo: 'x' }, { id: 'a', isAdmin: true }))?.memo).toBe('x')
  })
})

describe('the capability grid, where (all) puts read on it — FJS-2527', () => {
  test('a reader whose grant lacks Model.read is refused the row a query would not have answered', async () => {
    const db = await client()
    const row = { id: 1, name: 'Casey' }
    expect(await db.$readAs('lead', row, { id: 'site', capabilities: ['Lead.create'] })).toBeNull()
    expect(await db.$readAs('lead', row, { id: 'guest' })).toBeNull()
    expect(await db.$readAs('lead', row, null)).toBeNull()
  })

  test('and the control — a reader holding Lead.read gets the row', async () => {
    const db = await client()
    const row = { id: 1, name: 'Casey' }
    expect(await db.$readAs('lead', row, { id: 'closer', capabilities: ['Lead.read'] })).toEqual(row)
  })

  test('a grid that leaves read off grades nothing on read', async () => {
    const db = await client()
    expect(await db.$readAs('memo', { id: 1, body: 'x' }, { id: 'anyone' })).toEqual({ id: 1, body: 'x' })
    expect(db.$readGrading('memo')).toBe('open')
  })

  test('a model whose only read rule is its grid is graded, not open', async () => {
    const db = await client()
    expect(db.$readGrading('lead')).toBe('graded')
  })
})

describe('what of the row they may see', () => {
  test('a field the caller may not read is stripped, and the writer’s copy is not the answer', async () => {
    // The announced row came from a staff write, so it carries `margin`.
    const db = await client()
    const asOwner = await db.$readAs('order', ROW, owner)
    expect(asOwner.margin).toBeUndefined()
    expect(asOwner.reference).toBe('ORD-1001')

    const asStaff = await db.$readAs('order', ROW, staff)
    expect(asStaff.margin).toBe(1200)
  })

  test('a @guarded column is stripped for everybody, staff included', async () => {
    const db = await client()
    expect((await db.$readAs('order', ROW, staff)).internal).toBeUndefined()
    expect((await db.$readAs('order', ROW, owner)).internal).toBeUndefined()
  })

  test('the row handed in is not mutated — the caller may still send it elsewhere', async () => {
    const db = await client()
    await db.$readAs('order', ROW, owner)
    expect(ROW.margin).toBe(1200)
    expect(ROW.internal).toBe('do not show')
  })
})

describe('$readGrading — when the whole pass can be skipped', () => {
  test('a model gated at 0 with no policy and no field rule is open', async () => {
    const db = await client()
    expect(db.$readGrading('product')).toBe('open')
  })

  test('a gate alone makes it graded', async () => {
    const db = await client()
    expect(db.$readGrading('ledger')).toBe('graded')
  })

  test('a policy makes it graded', async () => {
    const db = await client()
    expect(db.$readGrading('order')).toBe('graded')
  })

  test('a policy ALONE makes it graded — an allow, and a deny', async () => {
    // `open` here is an ungraded broadcast: junction skips `$readAs` and sends
    // every row to every subscriber.
    const db = await client()
    expect(db.$readGrading('note')).toBe('graded')
    expect(db.$readGrading('draft')).toBe('graded')
  })

  test('an unknown accessor is graded — the fail-closed direction', async () => {
    // The sibling contract answers `{}` / `[]` for an unknown accessor because
    // *I cannot judge this* is not *this is wrong*. Here it is a permission, so
    // the same uncertainty has to fall the other way.
    const db = await client()
    expect(db.$readGrading('nope')).toBe('graded')
    expect(await db.$readAs('nope', ROW, staff)).toBeNull()
  })

  test('a model that declares no access in a schema that does is graded, and answers no one', async () => {
    const db = await client()
    expect(db.$readGrading('bare')).toBe('graded')
    expect(await db.$readAs('bare', { id: 1, name: 'x' }, null)).toBeNull()
    expect(await db.$readAs('bare', { id: 1, name: 'x' }, staff)).toBeNull()
  })

  test('an open model still answers the row unchanged', async () => {
    const db = await client()
    const p = { id: 1, name: 'Widget' }
    expect(await db.$readAs('product', p, null)).toEqual(p)
  })
})

describe('the sibling contract', () => {
  test('every flavor of client answers identically for the same principal', async () => {
    // $capabilitiesFor's rule: the subject is an ARGUMENT, so which client is
    // asking cannot change the answer. Defaulting to the client's own principal
    // would break exactly that.
    const db = await client()
    const answers = await Promise.all([
      db.$readAs('order', ROW, owner),
      db.asSystem().$readAs('order', ROW, owner),
      db.$setAuth(staff).$readAs('order', ROW, owner),
      db.$setAuth(null).$readAs('order', ROW, owner),
    ])
    const first = JSON.stringify(answers[0])
    for (const a of answers) expect(JSON.stringify(a)).toBe(first)
    // …and it is the OWNER's answer, not the asking client's.
    expect(answers[1].margin).toBeUndefined()
  })

  test('a null row is null, never an empty object', async () => {
    const db = await client()
    expect(await db.$readAs('order', null, staff)).toBeNull()
  })
})

describe('$readReach — which writes can take a row from its reader', () => {
  // A revoked share writes a Share, never the Page, so a reader holding the
  // page is asked again only if the Share is known to decide it (`FJS-1743`).
  const REACH = `
database main { path ":memory:" }

model Workspace {
  id      Int    @id @default(autoincrement())
  ownerId String
  pages   Page[]
  @@allow(read, ownerId == auth().id)
}

model Page {
  id          Int       @id @default(autoincrement())
  workspaceId Int
  workspace   Workspace @relation(fields: [workspaceId], references: [id])
  ownerId     String
  shares      Share[]
  blocks      Block[]
  @@allow(read, ownerId == auth().id || shares.some(userId == auth().id) || workspace.ownerId == auth().id)
}

model Share {
  id     Int    @id @default(autoincrement())
  pageId Int
  page   Page   @relation(fields: [pageId], references: [id])
  userId String
}

model Block {
  id     Int  @id @default(autoincrement())
  pageId Int
  page   Page @relation(fields: [pageId], references: [id])
  @@allow(read, check(page))
}

model Tag {
  id   Int    @id @default(autoincrement())
  name String
}
`
  const reachClient = () => createClient({ schema: REACH, resolveFrom: import.meta.dir })

  test('a path and a .some() reach the models they cross into', async () => {
    const db = await reachClient()
    expect(db.$readReach('page')).toEqual(['Page', 'Share', 'Workspace'])
  })

  test('a check() reaches the delegated model and everything IT reaches', async () => {
    const db = await reachClient()
    expect(db.$readReach('block')).toEqual(['Block', 'Page', 'Share', 'Workspace'])
  })

  test('a model with no policy reaches itself, and an unknown accessor nothing', async () => {
    const db = await reachClient()
    expect(db.$readReach('tag')).toEqual(['Tag'])
    expect(db.$readReach('nope')).toEqual([])
    expect(db.asSystem().$readReach('block')).toEqual(db.$readReach('block'))
  })
})

describe('$fromReach — which writes move a @from value (FJS-2632)', () => {
  const FROM = `
database main { path ":memory:" }

model Shift {
  id          Int          @id @default(autoincrement())
  adults      Int          @from(Assignment, count: true)
  assignments Assignment[]
}

model Assignment {
  id      Int   @id @default(autoincrement())
  shiftId Int
  shift   Shift @relation(fields: [shiftId], references: [id])
  start   Int    @from(shift, id)
}

model Tag {
  id   Int    @id @default(autoincrement())
  name String
}
`
  test('an aggregate reaches its target, a to-one column its parent, a plain model nothing', async () => {
    const db = await createClient({ schema: FROM, resolveFrom: import.meta.dir })
    expect(db.$fromReach('shift')).toEqual(['Assignment'])
    expect(db.$fromReach('assignment')).toEqual(['Shift'])
    expect(db.$fromReach('tag')).toEqual([])
    expect(db.$fromReach('nope')).toEqual([])
    expect(db.asSystem().$fromReach('shift')).toEqual(['Assignment'])
  })

  // FJS-4346 — what the value reads of each reached model, so a write that
  // moves none of it leaves the value alone.
  test('$fromColumns names the key, the aggregated and where: columns, and leaves out what cannot narrow', async () => {
    const db = await createClient({ schema: FROM, resolveFrom: import.meta.dir })
    expect(db.$fromColumns('shift')).toEqual({ Assignment: ['shiftId'] })
    expect(db.$fromColumns('assignment')).toEqual({})
    expect(db.$fromColumns('tag')).toEqual({})
    expect(db.$fromColumns('nope')).toEqual({})
    const SELF = `
database main { path ":memory:" }
model Repo {
  id        Int     @id
  stars     Int     @default(0)
  archived  Boolean @default(false)
  forkOf    Int?
  parent    Repo?   @relation("forks", fields: [forkOf], references: [id])
  forks     Repo[]  @relation("forks")
  forkStars Int     @from(Repo, sum: stars, via: parent, where: archived == false)
  newest    Repo?   @from(Repo, last: true, via: parent)
}
model Org {
  id    Int    @id
  repos Team[]
  open  Int    @from(Team, count: true, where: archived == false)
}
model Team {
  id       Int     @id
  orgId    Int
  org      Org     @relation(fields: [orgId], references: [id])
  archived  Boolean   @default(false)
  deletedAt DateTime?
  @@softDelete
}
`
    const self = await createClient({ schema: SELF, resolveFrom: import.meta.dir })
    // A picked row is read whole, so it takes the model out.
    expect(self.$fromColumns('repo')).toEqual({})
    expect(self.$fromColumns('org')).toEqual({ Team: ['archived', 'deletedAt', 'orgId'] })
    expect(self.asSystem().$fromColumns('org')).toEqual(self.$fromColumns('org'))
  })
})

describe('$readColumns — which columns of a reached model a verdict reads', () => {
  // A heartbeat stamped on a reached row moves nobody's access; only the
  // columns a policy or a join reads can (`FJS-3127`).
  const COLS = `
database main { path ":memory:" }

model Project {
  id      Int     @id @default(autoincrement())
  ownerId String
  runs    Run[]
  @@allow(read, ownerId == auth().id)
}

model Run {
  id          Int       @id @default(autoincrement())
  projectId   Int
  project     Project   @relation(fields: [projectId], references: [id])
  heartbeatAt DateTime?
  chunks      Chunk[]
  @@allow(read, check(project))
}

model Chunk {
  id     Int    @id @default(autoincrement())
  runId  Int
  run    Run    @relation(fields: [runId], references: [id])
  body   String
  @@allow(read, check(run))
}

model Note {
  id        Int       @id @default(autoincrement())
  body      String
  deletedAt DateTime?
  @@softDelete
}

model Doc {
  id     Int  @id @default(autoincrement())
  noteId Int
  note   Note @relation(fields: [noteId], references: [id])
  @@allow(read, note.body != null)
}
`
  const colsClient = () => createClient({ schema: COLS, resolveFrom: import.meta.dir })

  test('a check() chain lists the policy fields and the join keys, not the rest', async () => {
    const db = await colsClient()
    expect(db.$readColumns('chunk')).toEqual({
      Chunk:   ['runId'],
      Project: ['id', 'ownerId'],
      Run:     ['id', 'projectId'],
    })
  })

  test('a model every read filters by soft delete lists its deletedAt', async () => {
    const db = await colsClient()
    expect(db.$readColumns('doc')).toEqual({ Doc: ['noteId'], Note: ['body', 'deletedAt', 'id'] })
  })

  test('every flavor answers alike, and an unknown accessor answers nothing', async () => {
    const db = await colsClient()
    expect(db.asSystem().$readColumns('chunk')).toEqual(db.$readColumns('chunk'))
    expect(db.$readColumns('nope')).toEqual({})
  })
})

// ─── $removalMovesRead (FJS-5154) ───────────────────────────────────────────
//
// A removal that also takes the children a read rule counts cannot be graded
// once it has run: the rule is asked of a row with none. Each true answer is
// paired with the same rule over children the removal leaves alone.

describe('$removalMovesRead — whether a removal takes rows its own read verdict counts', () => {
  const TAKEN = `
    model Team {
      id      Int      @id
      members Member[]
      logs    Log[]
      @@allow(read, members.some(userId == auth().id))
    }
    model Member {
      id     Int  @id
      teamId Int
      team   Team @relation(fields: [teamId], references: [id], onDelete: Cascade)
      userId Int
      @@allow(read, team.id != null)
    }
    model Log {
      id     Int   @id
      teamId Int?
      team   Team? @relation(fields: [teamId], references: [id], onDelete: SetNull)
    }
    model Desk {
      id   Int    @id
      logs Slip[]
      @@allow(read, logs.none(n > 3))
    }
    model Slip {
      id     Int   @id
      deskId Int?
      desk   Desk? @relation(fields: [deskId], references: [id], onDelete: SetNull)
      n      Int   @default(0)
    }
    model Box {
      id        Int       @id
      deletedAt DateTime?
      docs      Doc[]
      @@softDelete(cascade)
      @@allow(all, true)
      @@deny(read, docs.some(n > 3))
    }
    model Doc {
      id        Int       @id
      deletedAt DateTime?
      boxId     Int
      box       Box       @relation(fields: [boxId], references: [id])
      n         Int       @default(0)
      @@softDelete
    }
    model Shelf {
      id    Int    @id
      books Book[]
      @@allow(read, books.some(n > 0))
    }
    model Book {
      id      Int   @id
      shelfId Int
      shelf   Shelf @relation(fields: [shelfId], references: [id])
      n       Int   @default(0)
    }
  `

  test('a cascade, a SetNull and a soft cascade over counted children are true', async () => {
    const db: any = await createClient({ db: ':memory:', schema: TAKEN })
    expect(db.$removalMovesRead('team')).toBe(true)
    expect(db.$removalMovesRead('desk')).toBe(true)
    expect(db.$removalMovesRead('box')).toBe(true)
  })

  test('children a removal leaves, a parent a rule reads, and a rule that counts nothing are false', async () => {
    const db: any = await createClient({ db: ':memory:', schema: TAKEN })
    // Restrict: the delete is refused while a book names the shelf.
    expect(db.$removalMovesRead('shelf')).toBe(false)
    // The rule reads the parent, which removing the child does not write.
    expect(db.$removalMovesRead('member')).toBe(false)
    // Detached by the removal, and read by no rule.
    expect(db.$removalMovesRead('log')).toBe(false)
    expect(db.$removalMovesRead('doc')).toBe(false)
  })

  test('every flavor answers alike, and an unknown accessor answers false', async () => {
    const db: any = await createClient({ db: ':memory:', schema: TAKEN })
    expect(db.asSystem().$removalMovesRead('team')).toBe(true)
    expect(db.$setAuth({ id: 1 }).$removalMovesRead('team')).toBe(true)
    expect(db.$removalMovesRead('nope')).toBe(false)
  })
})

// ─── $listed (FJS-5195) ─────────────────────────────────────────────────────
//
// A row frame says a row belongs on a list, and a list holds no schema. The
// fan-out asks this first, of the row as stored.

describe('$listed — whether a find that states no lifecycle flag lists a row', () => {
  const SCHEMA = `
    model Note {
      id        Int       @id
      title     String
      deletedAt DateTime?
      @@softDelete
    }
    model Plan {
      id       Int     @id
      isPreset Boolean @default(false)
      @@hasTemplates(field: "isPreset")
    }
    model Plain { id Int @id }
  `

  test('a soft-deleted row and a template are not, and a live instance is', async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA })
    const sys = db.asSystem()
    await sys.note.create({ data: { id: 1, title: 'a' } })
    await sys.note.create({ data: { id: 2, title: 'b' } })
    await sys.note.remove({ where: { id: 2 } })
    const gone = await sys.note.findFirst({ where: { id: 2 }, withDeleted: true })
    expect(db.$listed('note', await sys.note.findFirst({ where: { id: 1 } }))).toBe(true)
    expect(db.$listed('note', gone)).toBe(false)
    expect(await sys.note.findMany({})).toHaveLength(1)

    await sys.plan.create({ data: { id: 1 } })
    await sys.plan.create({ data: { id: 2, isPreset: true } })
    const preset = await sys.plan.findFirst({ where: { id: 2 }, withTemplates: true })
    expect(db.$listed('plan', await sys.plan.findFirst({ where: { id: 1 } }))).toBe(true)
    expect(db.$listed('plan', preset)).toBe(false)
  })

  test('a row that does not carry the column is not said, and the caller asks of the stored row', async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA })
    expect(db.$listed('note', { id: 1, title: 'a' })).toBe(null)
    expect(db.$listed('plan', { id: 1 })).toBe(null)
  })

  test('a model with neither lifecycle lists every row, and every flavor answers alike', async () => {
    const db: any = await createClient({ db: ':memory:', schema: SCHEMA })
    expect(db.$listed('plain', { id: 1 })).toBe(true)
    expect(db.$listed('nope', { id: 1 })).toBe(true)
    expect(db.$listed('note', null)).toBe(true)
    expect(db.asSystem().$listed('note', { id: 1, deletedAt: null })).toBe(true)
    expect(db.$setAuth({ id: 1 }).$listed('note', { id: 1, deletedAt: '2026-01-01T00:00:00.000Z' })).toBe(false)
  })
})

