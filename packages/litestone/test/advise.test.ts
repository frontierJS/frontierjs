// test/advise.test.ts
//
// Every rule here fires on a schema the PARSER accepts — measured, not assumed:
// each case below parses clean and is still wrong, which is the whole reason the
// rule exists. A rule that could never fire is decoration, and a rule that fires
// on a correct schema is worse than none, so both directions are asserted.

import { describe, test, expect } from 'bun:test'
import { parse } from '../src/core/parser.js'
import { checkRules, RULES, VISIBILITY, visibilityFor, PER_CALLER } from '../src/core/advise.js'
import { CATALOG } from '../src/core/catalog.js'
import { spawnSync } from 'child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const findings = (src: string, id?: string) => {
  const out = parse(src)
  expect(out.valid).toBe(true)          // the point: the parser is happy
  const all = checkRules(out.schema)
  return id ? all.filter(f => f.id === id) : all
}

describe('the visibility table', () => {
  test('names all eight combinations', () => {
    expect(VISIBILITY.length).toBe(8)
    for (const stored of [true, false])
      for (const callerWrites of [true, false])
        for (const callerReads of [true, false])
          expect(visibilityFor({ stored, callerWrites, callerReads })).not.toBeNull()
  })

  test('every word it names is a real field attribute', () => {
    for (const row of [...VISIBILITY, PER_CALLER]) {
      if (!row.word) continue
      expect(CATALOG.find(r => r.level === 'field' && r.word === row.word)).toBeTruthy()
    }
  })

  test('it agrees with the parser own table', () => {
    // @computed  no column,  caller does not write, caller reads
    // @transient no column,  caller writes,         caller does not read
    // @system    column,     caller does not write, caller reads
    // @guarded   column,     caller does not write, caller does not read
    expect(visibilityFor({ stored: false, callerWrites: false, callerReads: true  })!.word).toBe('computed')
    expect(visibilityFor({ stored: false, callerWrites: true,  callerReads: false })!.word).toBe('transient')
    expect(visibilityFor({ stored: true,  callerWrites: false, callerReads: true  })!.word).toBe('system')
    expect(visibilityFor({ stored: true,  callerWrites: false, callerReads: false })!.word).toBe('guarded')
  })

  test('a row with no word says why rather than answering nothing', () => {
    for (const row of VISIBILITY)
      if (!row.word) expect(row.answer.length).toBeGreaterThan(0)
  })
})

describe('required-guarded-uncreatable', () => {
  test('fires on a required @guarded column below level 8', () => {
    const f = findings(`
      model Thing {
        id    Int    @id
        token String @guarded
        @@gate(2.4.4.5)
      }`, 'required-guarded-uncreatable')
    expect(f.length).toBe(1)
    expect(f[0].field).toBe('token')
    expect(f[0].severity).toBe('error')
  })

  test('silent when the column is optional, defaulted, or the gate is already system-only', () => {
    for (const body of [
      'token String? @guarded',
      'token String  @guarded @default("x")',
    ]) expect(findings(`model Thing { id Int @id  ${body}  @@gate(2.4.4.5) }`, 'required-guarded-uncreatable')).toEqual([])

    expect(findings(`model Thing { id Int @id  token String @guarded  @@gate(8) }`,
      'required-guarded-uncreatable')).toEqual([])
  })

  // FJS-D1133: a minted column is spelt @guarded @system, which the app fills
  // by naming it, so it is graded as a @system column rather than uncreatable.
  test('a @guarded @system column falls to required-system-unfilled', () => {
    const schema = `model Thing { id Int @id  token String @guarded @system  @@gate(2.4.4.5) }`
    expect(findings(schema, 'required-guarded-uncreatable')).toEqual([])
    expect(findings(schema, 'required-system-unfilled').map((f: any) => f.field)).toEqual(['token'])
  })
})

describe('required-system-unfilled', () => {
  test('fires on a required @system column', () => {
    const f = findings(`model Order { id Int @id  trackingCode String @system }`, 'required-system-unfilled')
    expect(f.length).toBe(1)
    expect(f[0].message).toContain("system: ['trackingCode']")
  })

  // FJS-3981: advise reads the schema alone, so a column a bearer's mintOnCreate() or a hook fills
  // still fires; the message names the rule that can see the code.
  test('points at fli check, the half that reads the code that fills the column', () => {
    const f = findings(`model Order { id Int @id  trackingCode String @system }`, 'required-system-unfilled')
    expect(f[0].message).toContain('fli check required-system-unfilled')
  })

  test('silent when it is optional or defaulted', () => {
    expect(findings(`model Order { id Int @id  t String? @system }`, 'required-system-unfilled')).toEqual([])
    expect(findings(`model Order { id Int @id  t String @system @default("") }`, 'required-system-unfilled')).toEqual([])
  })

  // FJS-2044: an array column is NOT NULL DEFAULT '[]', so a create that never names it succeeds.
  test('silent on a scalar array, which already defaults to the empty list', () => {
    expect(findings(`model Job { id Int @id  ids String[] @system }`, 'required-system-unfilled')).toEqual([])
    expect(findings(`model Thing { id Int @id  ids String[] @guarded  @@gate(2.4.4.5) }`,
      'required-guarded-uncreatable')).toEqual([])
  })
})

describe('gate-over-own-standing', () => {
  // Only two shapes let litestone say the model IS the standing: @@auth, and —
  // under row tenancy — the model carrying the claim column that also declares
  // @@tenant(none), which is the membership row rather than a row inside a
  // tenant. Everything else is a name, and a name was wrong on basecamp: the
  // same `role` is a privilege ladder on WorkspaceMember and a machine's job on
  // Server, and calling both an error is how a rule set stops being read.
  test('is an error on the @@auth model', () => {
    const f = findings(`
      model User {
        id      Int     @id
        isAdmin Boolean @default(false)
        @@auth
        @@gate(4.4.4.5)
      }`, 'gate-over-own-standing')
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('error')
    expect(f[0].message).toContain('@@auth model')
  })

  test('is an error on the model the tenancy claim is read from', () => {
    const f = findings(`
      tenancy { strategy row  column workspaceId }
      model Workspace { id String @id  @@tenant(none) }
      model WorkspaceMember {
        id          String @id
        workspaceId String
        role        String @default("viewer")
        @@tenant(none)
        @@gate(1.5)
      }`, 'gate-over-own-standing')
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('WorkspaceMember')
    expect(f[0].severity).toBe('error')
    expect(f[0].message).toContain('tenancy claim is read from')
  })

  test('a model merely SCOPED by the tenant is a warning, not an error', () => {
    const f = findings(`
      tenancy { strategy row  column workspaceId }
      model Workspace { id String @id  @@tenant(none) }
      model Server {
        id          String @id
        workspaceId String
        role        String @default("general")
        @@gate(2.4.4.5)
      }`, 'gate-over-own-standing')
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Server')
    expect(f[0].severity).toBe('warn')
    expect(f[0].message).toContain('question rather than a finding')
    expect(f[0].message).toContain('declare @@auth')
  })

  test('a row policy alone is not enough, and the message says which half is missing', () => {
    const f = findings(`
      model User {
        id      Int     @id
        isAdmin Boolean @default(false)
        @@auth
        @@gate(4.4.4.5)
        @@allow(update, id == auth().id)
      }`, 'gate-over-own-standing')
    expect(f.length).toBe(1)
    expect(f[0].message).toContain('WHICH columns')
  })

  test('silent once the column itself carries a write policy', () => {
    expect(findings(`
      model User {
        id      Int     @id
        isAdmin Boolean @default(false) @allow(write, auth().isAdmin)
        @@auth
        @@gate(4.4.4.5)
        @@allow(update, id == auth().id)
      }`, 'gate-over-own-standing')).toEqual([])
  })

  test('silent on a column no caller can move after create — @immutable or @system', () => {
    for (const attr of ['@immutable', '@system'])
      expect(findings(`
        model User {
          id      Int     @id
          isAdmin Boolean @default(false) ${attr}
          @@auth
          @@gate(4.4.4.5)
        }`, 'gate-over-own-standing')).toEqual([])
  })

  // haven's Member.role (FJS-3816): no caller below asSystem() writes the column at all.
  test('silent on a column only the system writes — @guarded or @secret', () => {
    for (const attr of ['@guarded', '@secret'])
      expect(findings(`
        model User {
          id   Int     @id
          role String? ${attr}
          @@auth
          @@gate(3.8.3.8)
          @@allow(update, id == auth().id)
        }`, 'gate-over-own-standing')).toEqual([])
  })

  // Both are writable while the row is a draft, so another draft row's column still moves.
  test('still fires on @immutable(after: …) and on bare @immutable on a sealing model', () => {
    const states = `enum DocState { draft  issued  paid }`
    const sealing = findings(`${states}
      model Assignment {
        id    Int      @id
        state DocState @default(draft)
        role  String   @immutable
        @@gate(2.4.4.5)
        @@transitions(state, issue: draft -> issued @seals, settle: issued -> paid)
      }`, 'gate-over-own-standing')
    const after = findings(`${states}
      model Assignment {
        id    Int      @id
        state DocState @default(draft)
        role  String   @immutable(after: settle)
        @@gate(2.4.4.5)
        @@transitions(state, issue: draft -> issued, settle: issued -> paid)
      }`, 'gate-over-own-standing')
    expect(sealing.map(f => f.field)).toEqual(['role'])
    expect(after.map(f => f.field)).toEqual(['role'])
  })

  test('the fix names @immutable as the other answer', () => {
    const f = findings(`model User { id Int @id  isAdmin Boolean @default(false)  @@auth  @@gate(4.4.4.5) }`,
      'gate-over-own-standing')
    expect(f[0].message).toContain('@immutable')
  })

  test('silent when the model is system-only for update', () => {
    expect(findings(`model User { id Int @id  isAdmin Boolean @default(false)  @@auth  @@gate(2.4.8.8) }`,
      'gate-over-own-standing')).toEqual([])
  })
})

describe('guarded-and-encrypted-is-secret', () => {
  test('fires on the pair written by hand', () => {
    const f = findings(`model K { id Int @id  key String @guarded @encrypted }`, 'guarded-and-encrypted-is-secret')
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('info')
  })

  test('silent on @secret itself, which expands into exactly that pair', () => {
    expect(findings(`model K { id Int @id  key String @secret }`, 'guarded-and-encrypted-is-secret')).toEqual([])
  })
})

describe('declared-and-unreferenced', () => {
  test('fires on an enum nothing uses', () => {
    const f = findings(`enum Plan { free pro }\nmodel M { id Int @id }`, 'declared-and-unreferenced')
    expect(f.map(x => x.model)).toEqual(['Plan'])
  })

  test('silent once a field names it, including a field inside a type', () => {
    expect(findings(`enum Plan { free pro }\nmodel M { id Int @id  plan Plan }`,
      'declared-and-unreferenced')).toEqual([])
    expect(findings(`enum Plan { free pro }\ntype Sub { plan Plan }\nmodel M { id Int @id  s Json @type(Sub) }`,
      'declared-and-unreferenced')).toEqual([])
  })

  test('an unreferenced TYPE is reported as a half-answer, because a service input is invisible here', () => {
    const f = findings(`type Payload { note String }\nmodel M { id Int @id }`, 'declared-and-unreferenced')
    expect(f.length).toBe(1)
    expect(f[0].external).toBe(true)
    expect(f[0].message).toContain('input:')
  })
})

describe('fts-over-a-column-search-cannot-read', () => {
  const ID = 'fts-over-a-column-search-cannot-read'

  test('an @encrypted column in @@fts is an error — the index holds ciphertext', () => {
    const f = findings(`
      model Doc {
        id    Int    @id
        title String
        body  String @encrypted
        @@fts([title, body])
        @@label(title)
      }`, ID)
    expect(f.map(x => [x.field, x.severity])).toEqual([['body', 'error']])
  })

  test('@hashed too, for the same reason in one direction', () => {
    const f = findings(`
      model Doc { id Int @id  title String  body String @hashed  @@fts([title, body])  @@label(title) }`, ID)
    expect(f.map(x => x.severity)).toEqual(['error'])
  })

  test('@guarded is the other half and grades lower — it matches and is then stripped', () => {
    const f = findings(`
      model Doc { id Int @id  title String  body String? @guarded  @@fts([title, body])  @@label(title) }`, ID)
    expect(f.map(x => x.severity)).toEqual(['warn'])
    expect(f[0].message).toContain('snippet')
  })

  test('@secret is both and answers with the half that makes search impossible', () => {
    const f = findings(`
      model Doc { id Int @id  title String  body String? @secret  @@fts([title, body])  @@label(title) }`, ID)
    expect(f.map(x => x.severity)).toEqual(['error'])
  })

  test('a Json column is indexed as its serialized document, so the keys are searchable words', () => {
    const f = findings(`
      model Doc { id Int @id  name String  title Json  @@fts([name, title])  @@label(name) }`, ID)
    expect(f.map(x => [x.field, x.severity])).toEqual([['title', 'warn']])
    expect(f[0].message).toContain('keys')
  })

  test('silent on an ordinary column', () => {
    expect(findings(`model Doc { id Int @id  title String  body String  @@fts([title, body])  @@label(title) }`, ID))
      .toEqual([])
  })
})

describe('validator-on-a-column-no-caller-writes', () => {
  const ID    = 'validator-on-a-column-no-caller-writes'
  const LINES = `model OrderLine { id Int @id  orderId Int  order Order @relation(fields: [orderId], references: [id])  amount Int }`

  // The shape the gap analysis reached for: *an Order has at least one line*.
  // It parses, it reads back `lineCount: 0` on an Order with no lines, and
  // nothing between the two says the rule was never asked.
  test('a minimum on a @from count is an error', () => {
    const f = findings(`
      model Order {
        id        Int @id
        total     Int
        lineCount Int @from(OrderLine, count: true) @gte(1)
        lines     OrderLine[]
      }
      ${LINES}`, ID)
    expect(f.map(x => [x.field, x.severity])).toEqual([['lineCount', 'error']])
    expect(f[0].message).toContain('@gte')
  })

  test('the other three kinds no caller writes, for the same reason', () => {
    const f = findings(`
      model Order {
        id      Int     @id
        total   Int
        label   String  @computed @length(3, 10)
        urgency Boolean @derived(total > 5) @gte(1)
        stamp   Int     @generated("total + 1") @gte(1)
      }`, ID)
    expect(f.map(x => x.field)).toEqual(['label', 'urgency', 'stamp'])
  })

  test('names every rule it found, not just the first', () => {
    const f = findings(`
      model Order { id Int @id  code String @computed @length(2, 4) @startsWith("x") }`, ID)
    expect(f[0].message).toContain('@length and @startsWith')
  })

  // @transient is validated with the model's own rules before it is lifted onto
  // ctx.transients, and @system when the application names the column on the
  // write — both measured against a real client, so neither is in the set.
  test('silent on @transient and @system, whose validators do run', () => {
    expect(findings(`
      model Order {
        id   Int     @id
        note String? @transient @length(2, 5)
        code String  @system @length(5, 10)
      }`, ID)).toEqual([])
  })

  // `priceFrom Int @from(ProductVariant, min: price) @money(USD)` is in the
  // shop and is correct: @money says what the column holds and how a reader
  // renders it, which is a statement about the READ.
  test('silent on @money over a @from, which is what the shop writes', () => {
    expect(findings(`
      model Product {
        id        Int @id
        priceFrom Int @from(Variant, min: price) @money(USD)
        variants  Variant[]
      }
      model Variant { id Int @id  productId Int  product Product @relation(fields: [productId], references: [id])  price Int @money(USD) }`, ID))
      .toEqual([])
  })

  test('silent on an ordinary column carrying the same rule', () => {
    expect(findings(`model Order { id Int @id  total Int @gte(1) }`, ID)).toEqual([])
  })

  // The parser refuses an @@exclude range end read through @from unless it
  // carries its kind, so flagging the kind here made the one legal spelling an error.
  test('silent on @time over a @from, the kind an @@exclude range needs', () => {
    expect(findings(`
      model Shift { id Int @id  startLocal String @time  endLocal String @time  assignments Assignment[] }
      model Assignment {
        id         Int    @id
        shiftId    Int
        shift      Shift  @relation(fields: [shiftId], references: [id])
        startLocal String @time @from(shift, startLocal)
        endLocal   String @time @from(shift, endLocal)
      }`, ID)).toEqual([])
  })
})

describe('value-rule-on-a-relation', () => {
  const ID   = 'value-rule-on-a-relation'
  const LINE = `model OrderLine { id Int @id  orderId Int  order Order @relation(fields: [orderId], references: [id])  amount Int }`

  test('a value rule on a collection is an error, and the message names the two that count', () => {
    const f = findings(`
      model Order { id Int @id  lines OrderLine[] @gte(1) }
      ${LINE}`, ID)
    expect(f.map(x => [x.field, x.severity])).toEqual([['lines', 'error']])
    expect(f[0].message).toContain('@minItems/@maxItems')
  })

  test('on a to-one relation it points at the question mark instead', () => {
    const f = findings(`
      model Order { id Int @id  custId Int  cust Cust @relation(fields: [custId], references: [id]) @length(1, 4) }
      model Cust { id Int @id  orders Order[] }`, ID)
    expect(f.map(x => x.field)).toEqual(['cust'])
    expect(f[0].message).toContain("its own '?'")
  })

  // The pair this rule exists to point AT must not be what it fires on.
  test('silent on @minItems/@maxItems, which count the relation', () => {
    expect(findings(`
      model Order { id Int @id  lines OrderLine[] @minItems(1) @maxItems(50) }
      ${LINE}`, ID)).toEqual([])
  })

  test('silent on a Json array carrying the same rules', () => {
    expect(findings(`model Doc { id Int @id  tags Json @minItems(1) @gte(2) }`, ID)).toEqual([])
  })
})

describe('validator-on-the-wrong-type', () => {
  const ID = 'validator-on-the-wrong-type'
  const on = (field: string) => findings(`enum Role { a b }\nmodel T { id Int @id  ${field} }`, ID)

  test.each([
    'flag Boolean @gte(1)',
    'name String @gte(1)',
    'n Int @length(2, 5)',
    'at DateTime @lt(10)',
    'role Role @gt(0)',
    'price Int @email',
    'name String @minItems(1)',
    'flag Boolean @uniqueItems',
  ])('fires on %s', field => {
    const f = on(field)
    expect(f.map(x => [x.field, x.severity])).toEqual([[field.split(' ')[0], 'error']])
  })

  test.each([
    'qty Int @gte(1) @lte(9)',
    'ratio Float @lt(1)',
    'price Int @money(USD) @gte(0)',
    'name String @length(2, 5) @regex("^a") @email',
    'at DateTime @date',
    'doc Json @gte(1) @length(1, 4) @minItems(1)',
    'tags String[] @minItems(1) @length(1, 4)',
    'scores Int[] @gte(0) @maxItems(3)',
  ])('silent on %s', field => {
    expect(on(field)).toEqual([])
  })

  test('a relation is the other rule, not this one', () => {
    expect(findings(`
      model Order { id Int @id  lines OrderLine[] @gte(1) }
      model OrderLine { id Int @id  orderId Int  order Order @relation(fields: [orderId], references: [id]) }`, ID))
      .toEqual([])
  })
})

describe('foreign-key-without-index', () => {
  const ID  = 'foreign-key-without-index'
  const REL = `model User { id Int @id }\n`

  test('fires on a foreign key nothing indexes', () => {
    const f = findings(REL + `
      model Post {
        id       Int  @id
        authorId Int
        author   User @relation(fields: [authorId], references: [id])
      }`, ID)
    expect(f.map(x => `${x.model}.${x.field}`)).toEqual(['Post.authorId'])
  })

  test('silent where an index leads with it, or the column is @unique', () => {
    expect(findings(REL + `
      model Post { id Int @id  authorId Int  author User @relation(fields: [authorId], references: [id])
        @@index([authorId]) }`, ID)).toEqual([])
    expect(findings(REL + `
      model Post { id Int @id  authorId Int @unique  author User @relation(fields: [authorId], references: [id]) }`,
      ID)).toEqual([])
  })

  const SOFT = (attrs: string, column = '') => REL + `
    model Post {
      id        Int @id
      authorId  Int
      slug      String
      deletedAt DateTime? ${column}
      author    User @relation(fields: [authorId], references: [id])
      ${attrs}
    }`

  test('a partial unique over the @@softDelete predicate covers it, as any @@index there would', () => {
    expect(findings(SOFT('@@softDelete  @@unique([authorId, slug], where: deletedAt == null)'), ID)).toEqual([])
    expect(findings(SOFT('@@softDelete  @@unique([authorId, slug], where: deletedAt == null)', '@map("deleted_at")'), ID)).toEqual([])
  })

  test('a partial unique over any other rows does not', () => {
    expect(findings(SOFT('@@softDelete  @@unique([authorId, slug], where: deletedAt != null)'), ID)).toHaveLength(1)
    expect(findings(SOFT('@@unique([authorId, slug], where: deletedAt == null)'), ID)).toHaveLength(1)
  })

  test('a composite that does not LEAD with it does not cover it', () => {
    // The half a naive check gets wrong, and the shape basecamp is full of:
    // @@unique([workspaceId, userId]) leaves userId unindexed, so "which
    // workspaces is this person in" scans the table.
    const f = findings(REL + `
      model Member {
        id          Int  @id
        workspaceId Int
        userId      Int
        user        User @relation(fields: [userId], references: [id])
        @@unique([workspaceId, userId])
      }`, ID)
    expect(f.map(x => x.field)).toEqual(['userId'])
  })

  // FJS-1939: a composite foreign key is ONE key. Reading it a column at a time
  // asks for an index on `day` alone, which no query through the relation uses.
  const CREW = `model Crew { id Int @id  day String  @@unique([id, day]) }\n`
  const DAILY = (extra: string) => CREW + `
    model Daily {
      id     Int @id
      crewId Int
      day    String
      crew   Crew @relation(fields: [crewId, day], references: [id, day])
      ${extra}
    }`

  test('silent where an index leads with the composite key, in any column order', () => {
    expect(findings(DAILY('@@index([crewId, day])'), ID)).toEqual([])
    expect(findings(DAILY('@@index([day, crewId])'), ID)).toEqual([])
    expect(findings(DAILY('@@index([crewId, day, id])'), ID)).toEqual([])
    expect(findings(DAILY('@@unique([crewId, day])'), ID)).toEqual([])
  })

  test('fires once for the key when the leading columns are not all of it', () => {
    const none = findings(DAILY(''), ID)
    expect(none.map(x => x.model)).toEqual(['Daily'])
    expect(none[0].message).toContain('@@index([crewId, day])')
    expect(findings(DAILY('@@index([crewId])'), ID)).toHaveLength(1)
    expect(findings(DAILY('@@index([crewId, id, day])'), ID)).toHaveLength(1)
    expect(findings(DAILY('@@index([day])'), ID)).toHaveLength(1)
  })

  // FJS-3823: a @from aggregate runs one correlated subquery per parent row, so an
  // unindexed key costs 7.1 ms per 100 rows against 56 µs indexed, so the finding
  // names each @from that pays it.
  const COUNTED = (extra = '') => `
    model Order { id Int @id  lineCount Int @from(OrderLine, count: true)  lines OrderLine[] }
    model OrderLine {
      id      Int   @id
      orderId Int
      order   Order @relation(fields: [orderId], references: [id])
      ${extra}
    }`

  test('names the @from that reads through a key nothing indexes', () => {
    const f = findings(COUNTED(), ID)
    expect(f.map(x => `${x.model}.${x.field}`)).toEqual(['OrderLine.orderId'])
    expect(f[0].message).toContain('Order.lineCount')
    expect(f[0].message).toContain('@@index([orderId])')
  })

  test('says nothing of @from where no @from reads through the key', () => {
    const f = findings(REL + `model Post { id Int @id  authorId Int  author User @relation(fields: [authorId], references: [id]) }`, ID)
    expect(f[0].message).not.toContain('@from')
  })

  test('silent once the @from key is indexed', () => {
    expect(findings(COUNTED('@@index([orderId])'), ID)).toEqual([])
  })
})

describe('transition-to-a-state-nothing-reaches', () => {
  const ID = 'transition-to-a-state-nothing-reaches'

  test('fires on an enum value no move ends at', () => {
    const f = findings(`
      enum S { draft paid shipped orphan }
      model Order {
        id     Int @id
        status S   @default(draft)
        @@transitions(status, draft -> paid, paid -> shipped)
      }`, ID)
    expect(f.map(x => x.message.match(/'(\w+)'/)![1])).toEqual(['orphan'])
  })

  test('the default is reached by being created, not by a move', () => {
    expect(findings(`
      enum S { draft paid }
      model Order { id Int @id  status S @default(draft)  @@transitions(status, draft -> paid) }`,
      ID)).toEqual([])
  })
})

describe('label-column-that-may-be-null', () => {
  test('fires on an optional @@label column', () => {
    const f = findings(`model Person { id Int @id  name String?  @@label(name) }`,
      'label-column-that-may-be-null')
    expect(f.map(x => x.field)).toEqual(['name'])
  })

  test('silent when the column is always there', () => {
    expect(findings(`model Person { id Int @id  name String  @@label(name) }`,
      'label-column-that-may-be-null')).toEqual([])
  })
})

describe('unique-on-an-optional-column', () => {
  test('fires, because SQLite counts NULLs as distinct', () => {
    const f = findings(`model U { id Int @id  externalId String? @unique }`, 'unique-on-an-optional-column')
    expect(f.map(x => x.field)).toEqual(['externalId'])
  })

  test('silent on a required unique column', () => {
    expect(findings(`model U { id Int @id  email String @unique }`, 'unique-on-an-optional-column'))
      .toEqual([])
  })
})

describe('index-another-index-already-covers', () => {
  const ID = 'index-another-index-already-covers'

  test('fires on an index duplicating what @unique already built', () => {
    expect(findings(`model U { id Int @id  email String @unique  @@index([email]) }`, ID).length).toBe(1)
  })

  test('fires on a prefix of a longer index', () => {
    const f = findings(`model U { id Int @id  a Int  b Int  @@index([a])  @@index([a, b]) }`, ID)
    expect(f.length).toBe(1)
    expect(f[0].message).toContain('prefix')
  })

  test('a @@softDelete model is exempt — there the two are not the same index', () => {
    // ddl.js appends WHERE deletedAt IS NULL to every @@index and to no UNIQUE,
    // so the short one is the smaller partial index over the rows an ordinary
    // read wants. Without this, the rule told basecamp to delete nine of those.
    expect(findings(`
      model U {
        id        Int @id
        a         Int
        b         Int
        deletedAt DateTime?
        @@index([a])
        @@unique([a, b])
        @@softDelete
      }`, ID)).toEqual([])
  })

  test('silent where neither is a prefix of the other', () => {
    expect(findings(`model U { id Int @id  a Int  b Int  @@index([a])  @@index([b, a]) }`, ID)).toEqual([])
  })
})

// ─── what the warning says about a lone @@deny ───────────────────────────────
//
// The parser warns about a model with a @@deny and no @@allow, and the warning
// used to say the deny "won't restrict access unless you add @@allow rules".
// That is false and it reads as *this declaration is inert*, which invites
// deleting a rule that is working. Driven here rather than asserted as a string,
// because the claim is about behavior.

describe('a @@deny with no @@allow', () => {
  test('restricts the operation it names', async () => {
    const { createClient } = await import('../src/index.js')
    const db = await createClient({
      schema: `model Doc { id Int @id  ownerId Int  title String  @@deny(update, ownerId == auth().id) }`,
      db: ':memory:',
    })
    await db.asSystem().doc.create({ data: { id: 1, ownerId: 7, title: 'orig' } })

    // The owner is denied; anyone else is not, because nothing else is declared.
    await db.$setAuth({ id: 7 }).doc.update({ where: { id: 1 }, data: { title: 'mine' } })
    expect((await db.asSystem().doc.findUnique({ where: { id: 1 } })).title).toBe('orig')

    await db.$setAuth({ id: 8 }).doc.update({ where: { id: 1 }, data: { title: 'theirs' } })
    expect((await db.asSystem().doc.findUnique({ where: { id: 1 } })).title).toBe('theirs')
    db.$close()
  })

  test('and says what is actually open, rather than that it does nothing', () => {
    const out = parse(`model Doc { id Int @id  ownerId Int  @@deny(update, ownerId == auth().id) }`)
    const w = out.warnings.find((x: string) => x.includes('@@deny and no @@allow'))
    expect(w).toBeTruthy()
    expect(w).toContain('restricts the operations it names')
    expect(w).not.toContain("won't restrict")
  })
})

// ─── an @@allow(all, …) beside an @@allow(update, …) ─────────────────────────
//
// `all` covers postUpdate and `update` does not, so the update rule's caller
// passes the WHERE and is rolled back by the all rule graded after the write
// (FJS-4381, FJS-D2222).

describe('an @@allow(all, …) beside an @@allow(update, …) and no postUpdate rule', () => {
  const SIGNUP = (extra = '') => `
    model Signup {
      id       Int @id
      memberId Int
      note     String?
      @@allow(all, auth().organizerRole != null)
      @@allow(update, memberId == auth().memberId)
      ${extra}
    }`
  const warningOf = (src: string) =>
    parse(src).warnings.find((x: string) => x.includes('@@allow(all') && x.includes('postUpdate'))

  test('rolls the update caller back, which is what the warning is for', async () => {
    const { createClient } = await import('../src/index.js')
    const db = await createClient({ schema: SIGNUP(), db: ':memory:' })
    await db.asSystem().signup.create({ data: { id: 1, memberId: 7 } })
    await expect(db.$setAuth({ id: 7, memberId: 7 }).signup.update({ where: { id: 1 }, data: { note: 'x' } }))
      .rejects.toThrow(/post-update policy/)
    db.$close()
  })

  test('warns at parse time, naming the postUpdate rule that fixes it', () => {
    const w = warningOf(SIGNUP())
    expect(w).toBeTruthy()
    expect(w).toContain("Model 'Signup'")
    expect(w).toContain('@@allow(postUpdate, memberId == auth().memberId)')
  })

  test('is silent once a postUpdate rule is declared, and the update caller is admitted', async () => {
    const fixed = SIGNUP('@@allow(postUpdate, memberId == auth().memberId)')
    expect(warningOf(fixed)).toBeUndefined()
    const { createClient } = await import('../src/index.js')
    const db = await createClient({ schema: fixed, db: ':memory:' })
    await db.asSystem().signup.create({ data: { id: 1, memberId: 7 } })
    await db.$setAuth({ id: 7, memberId: 7 }).signup.update({ where: { id: 1 }, data: { note: 'x' } })
    expect((await db.asSystem().signup.findUnique({ where: { id: 1 } })).note).toBe('x')
    db.$close()
  })

  test('is silent on an all rule alone and an update rule alone', () => {
    expect(warningOf(`model S { id Int @id  @@allow(all, auth() != null) }`)).toBeUndefined()
    expect(warningOf(`model S { id Int @id  o Int  @@allow(update, o == auth().id) }`)).toBeUndefined()
  })
})

describe('sync-reference-to-a-server-assigned-id', () => {
  const ID = 'sync-reference-to-a-server-assigned-id'

  const pair = (parentId: string, childSync = '@@sync(server)') => `
    model Session {
      ${parentId}
      lines  Line[]
      @@sync(server)
    }
    model Line {
      id        Int     @id
      sessionId String
      session   Session @relation(fields: [sessionId], references: [id])
      ${childSync}
    }`

  test('fires when both are syncable and the parent id is the server to assign', () => {
    const out = findings(pair('id String @id'), ID)
    expect(out.length).toBe(1)
    expect(out[0].model).toBe('Session')
    expect(out[0].field).toBe('id')
    expect(out[0].severity).toBe('warn')
    // The message has to name the column there is nothing to put in, or a
    // reader has the diagnosis and not the place.
    expect(out[0].message).toContain('sessionId')
  })

  test('every generated id default clears it', () => {
    for (const fn of ['uuid()', 'ulid()', 'cuid()', 'nanoid()'])
      expect(findings(pair(`id String @id @default(${fn})`), ID)).toEqual([])
  })

  test('a parent that is not syncable is silent — it cannot be made offline at all', () => {
    expect(findings(`
      model Session {
        id    String @id
        lines Line[]
      }
      model Line {
        id        Int     @id
        sessionId String
        session   Session @relation(fields: [sessionId], references: [id])
        @@sync(server)
      }`, ID)).toEqual([])
  })

  test('a model held with @@sync(read) is silent on either side — nothing is written to need a key', () => {
    // Paired with the firing case above: the same shape, one word changed.
    const held = pair('id String @id').replace('@@sync(server)', '@@sync(read)')
    expect(findings(held, ID).length).toBe(0)
    expect(findings(pair('id String @id', '@@sync(read)'), ID).length).toBe(0)
  })

  test('a syncable model with no child referencing it is silent', () => {
    expect(findings(`
      model Movement {
        id       Int @id
        quantity Int
        @@sync(server)
      }`, ID)).toEqual([])
  })

  test('the back-reference does not fire a second time', () => {
    // Session.lines is the same relation from the end that carries no foreign
    // key, so a walk that read both sides would report one problem twice.
    expect(findings(pair('id String @id'), ID).length).toBe(1)
  })
})

describe('the two rules a File on a syncable model earns', () => {
  const FILE_KEYLESS = 'sync-file-with-no-key-to-attach-to'
  const FILE_REQUIRED = 'sync-required-file'

  test('bytes with no key to attach to — the write is not held at all', () => {
    // The bytes replay as a patch NAMING the row, and offline there is no row
    // and no id. Nothing here is a syntax error and the model works perfectly
    // on a network, which is why it is a rule and not a refusal.
    const out = findings(`
      model Count { id Int @id  damage File?  @@sync(server) }`, FILE_KEYLESS)
    expect(out.length).toBe(1)
    expect(out[0].field).toBe('damage')
    expect(out[0].message).toContain('@default(uuid())')
  })

  test('a mintable key clears it', () => {
    expect(findings(`
      model Count { id String @id @default(uuid())  damage File?  @@sync(server) }`,
      FILE_KEYLESS)).toEqual([])
  })

  test('without @@sync it is silent — nothing is replayed', () => {
    expect(findings('model Count { id Int @id  damage File? }', FILE_KEYLESS)).toEqual([])
  })

  test('a required File cannot survive a replay', () => {
    // The row half goes without its bytes, so the create arrives with nothing
    // in the column — which is the whole reason the two halves are separable.
    const out = findings(`
      model Count { id String @id @default(uuid())  damage File  @@sync(server) }`, FILE_REQUIRED)
    expect(out.length).toBe(1)
    expect(out[0].field).toBe('damage')
  })

  test('optional is the spelling that works, and is silent', () => {
    expect(findings(`
      model Count { id String @id @default(uuid())  damage File?  @@sync(server) }`,
      FILE_REQUIRED)).toEqual([])
  })

  test('a required File on a model that is not syncable is nobody\'s business', () => {
    expect(findings('model Count { id Int @id  damage File }', FILE_REQUIRED)).toEqual([])
  })

  // vellum's Asset (FJS-3055): the row is created by an upload and only a
  // favorite is toggled offline, so no create replays without its bytes and
  // no patch waits on a key the server has not assigned.
  test('a model whose offline writes are patches only earns neither', () => {
    const asset = `model Asset { id Int @id  file File  isFavorite Boolean @default(false)  @@sync(server, on: update) }`
    expect(findings(asset, FILE_REQUIRED)).toEqual([])
    expect(findings(asset, FILE_KEYLESS)).toEqual([])
  })

  test('listing create brings both back', () => {
    const asset = `model Asset { id Int @id  file File  @@sync(server, on: [create, update]) }`
    expect(findings(asset, FILE_REQUIRED).length).toBe(1)
    expect(findings(asset, FILE_KEYLESS).length).toBe(1)
  })
})

describe('the rule set', () => {
  test('every rule has an id, a severity and a title', () => {
    for (const r of RULES) {
      expect(r.id).toMatch(/^[a-z0-9-]+$/)
      expect(['error', 'warn', 'info']).toContain(r.severity)
      expect(r.title.length).toBeGreaterThan(10)
    }
  })

  test('ids are unique', () => {
    expect(new Set(RULES.map(r => r.id)).size).toBe(RULES.length)
  })

  test('a clean schema trips nothing', () => {
    expect(findings(`
      enum Plan { free pro }
      model User {
        id      Int     @id
        plan    Plan    @default(free)
        isAdmin Boolean @default(false) @allow(write, auth().isAdmin)
        secret  String? @guarded
        @@gate(2.4.4.5)
        @@allow(update, id == auth().id || auth().isAdmin)
      }`)).toEqual([])
  })
})

// ─── a JSON path read into a column ───────────────────────────────────────────
//
// Three ways a path extraction is legal, builds, and answers nothing. All three
// were measured against SQLite before the rules were written: `->` stores the
// quoted form and an index over it is USED and still matches no row; a typo'd
// member is NULL for every row for the life of the table; and an index over the
// document itself cannot serve a path lookup at all.

const TYPED = `type Addr { city String  n Int }`

describe('a @generated column that reads a JSON path', () => {
  test('`->` is reported — it keeps the quotes, so nothing matches', () => {
    const f = findings(`${TYPED}
      model P {
        id   Int    @id
        addr Json   @type(Addr)
        city String @generated("addr -> '$.city'")
      }`, 'json-arrow-answers-json')
    expect(f).toHaveLength(1)
    expect(f[0].field).toBe('city')
    expect(f[0].message).toContain('->>')
  })

  test('`->>` and json_extract are both silent', () => {
    for (const expr of [`addr ->> '$.city'`, `addr ->> 'city'`, `json_extract(addr, '$.city')`])
      expect(findings(`${TYPED}
        model P {
          id   Int    @id
          addr Json   @type(Addr)
          city String @generated("${expr}")
        }`, 'json-arrow-answers-json')).toHaveLength(0)
  })

  test('a member the type does not declare is reported, and the real members are named', () => {
    const f = findings(`${TYPED}
      model P {
        id   Int    @id
        addr Json   @type(Addr)
        city String @generated("addr ->> 'citty'")
      }`, 'json-path-outside-the-declared-type')
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain("no member 'citty'")
    expect(f[0].message).toContain('city, n')
  })

  test('a member declared Int, extracted into a String column, is a warning about ORDER', () => {
    const f = findings(`${TYPED}
      model P {
        id   Int    @id
        addr Json   @type(Addr)
        n    String @generated("addr ->> 'n'")
      }`, 'json-path-outside-the-declared-type')
    expect(f).toHaveLength(1)
    expect(f[0].severity).toBe('warn')
    expect(f[0].message).toContain('10 before 9')
  })

  test('the matching declaration says nothing', () => {
    expect(findings(`${TYPED}
      model P {
        id   Int    @id
        addr Json   @type(Addr)
        city String @generated("addr ->> 'city'")
        n    Int    @generated("addr ->> 'n'")
      }`, 'json-path-outside-the-declared-type')).toHaveLength(0)
  })

  test('an untyped Json column is not graded — it declares no members to be wrong about', () => {
    expect(findings(`model P {
        id   Int    @id
        addr Json
        city String @generated("addr ->> 'anything'")
      }`, 'json-path-outside-the-declared-type')).toHaveLength(0)
  })

  test('a deeper path is not followed, and says nothing rather than guessing', () => {
    expect(findings(`${TYPED}
      model P {
        id   Int    @id
        addr Json   @type(Addr)
        deep String @generated("addr ->> '$.city.sub'")
      }`, 'json-path-outside-the-declared-type')).toHaveLength(0)
  })

  test('a TEMPLATE is a string being built, not a path being read', () => {
    const all = findings(`model P {
        id   Int    @id
        a    String?
        b    String?
        both String? @generated(\`{a} {b}\`)
      }`)
    expect(all.filter(x => x.id.startsWith('json-'))).toHaveLength(0)
  })
})

describe('an index over a Json column', () => {
  test('@@index over the document is reported', () => {
    const f = findings(`${TYPED}
      model P {
        id   Int  @id
        addr Json @type(Addr)
        @@index([addr])
      }`, 'index-over-a-json-document')
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain('json_extract()')
  })

  test('@@unique over the document is reported as the constraint it is', () => {
    const f = findings(`${TYPED}
      model P {
        id   Int  @id
        addr Json @type(Addr)
        @@unique([addr])
      }`, 'index-over-a-json-document')
    expect(f).toHaveLength(1)
    expect(f[0].message).toContain('may be what was meant')
  })

  test('an index over the EXTRACTED column is the shape it is asking for, and is silent', () => {
    expect(findings(`${TYPED}
      model P {
        id   Int    @id
        addr Json   @type(Addr)
        city String @generated("addr ->> 'city'")
        @@index([city])
      }`, 'index-over-a-json-document')).toHaveLength(0)
  })
})

describe('check-without-an-operation-in-a-write-rule', () => {
  // FJS-1940: a bare check() takes the operation of the rule it sits in, so
  // @@allow(create, check(inbox)) asks whether the caller may create an INBOX
  // — and the writer of it almost always meant "may see the inbox".
  const schema = (rules: string) => `
    model Inbox {
      id   Int    @id
      name String
      @@allow(read, auth() != null)
      @@allow(create, auth().isAdmin == true)
    }
    model Message {
      id      Int   @id
      inbox   Inbox @relation(fields: [inboxId], references: [id])
      inboxId Int
      ${rules}
    }`

  test('fires on a bare check() in a create, update, delete, write or all rule', () => {
    for (const op of ['create', 'update', 'delete', 'write', 'all']) {
      const f = findings(schema(`@@allow(${op}, check(inbox))`), 'check-without-an-operation-in-a-write-rule')
      expect(f.length).toBe(1)
      expect(f[0].model).toBe('Message')
      expect(f[0].message).toContain(`check(inbox, 'read')`)
    }
  })

  test('fires inside a larger expression and on a deny', () => {
    expect(findings(schema(`@@allow(update, auth() != null && check(inbox))`),
      'check-without-an-operation-in-a-write-rule').length).toBe(1)
    expect(findings(schema(`@@deny(delete, !check(inbox))`),
      'check-without-an-operation-in-a-write-rule').length).toBe(1)
  })

  test('is silent on a read rule and on a check() that names its operation', () => {
    expect(findings(schema(`
      @@allow(read, check(inbox))
      @@allow(create, check(inbox, 'read'))
      @@allow(update, check(inbox, 'update'))`), 'check-without-an-operation-in-a-write-rule')).toEqual([])
  })
})

describe('write-policy-reads-a-parent-without-post-update', () => {
  // FJS-1438: an `update` policy compiles to a WHERE over the row as it IS, so a
  // PATCH moving the foreign key into somebody else's parent is graded against
  // the parent the row is leaving. Only `post-update` reads the row as it WOULD BE.
  const ID = 'write-policy-reads-a-parent-without-post-update'
  const schema = (rules: string, fkAttrs = '') => `
    model Collection {
      id      Int @id
      ownerId Int
      @@allow(read, true)
    }
    model Bookmark {
      id           Int        @id
      ownerId      Int
      collection   Collection? @relation(fields: [collectionId], references: [id])
      collectionId Int?       ${fkAttrs}
      ${rules}
    }`

  test('fires on an update policy reading the parent through a writable key', () => {
    const f = findings(schema(`@@allow(update, ownerId == auth().id && collection.ownerId == auth().id)`), ID)
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Bookmark')
    expect(f[0].field).toBe('collectionId')
    expect(f[0].message).toContain('postUpdate')
  })

  test('fires on a create policy reading the parent beside a plain update policy', () => {
    expect(findings(schema(`
      @@allow(create, collection.ownerId == auth().id)
      @@allow(update, ownerId == auth().id)`), ID).length).toBe(1)
  })

  test('fires on a check() into the parent in an update policy', () => {
    expect(findings(schema(`@@allow(update, check(collection, 'update'))`), ID).length).toBe(1)
  })

  test('is silent once a post-update policy sits beside it, and on "all"', () => {
    expect(findings(schema(`
      @@allow(update, collection.ownerId == auth().id)
      @@allow(postUpdate, collection.ownerId == auth().id)`), ID)).toEqual([])
    expect(findings(schema(`@@allow(all, collection.ownerId == auth().id)`), ID)).toEqual([])
  })

  test('is silent where no caller can move the key, or no policy reads the parent', () => {
    expect(findings(schema(`@@allow(update, collection.ownerId == auth().id)`, '@immutable'), ID)).toEqual([])
    expect(findings(schema(`@@allow(update, collection.ownerId == auth().id)`, '@system'), ID)).toEqual([])
    expect(findings(schema(`@@allow(update, ownerId == auth().id)`), ID)).toEqual([])
    expect(findings(schema(`@@allow(read, collection.ownerId == auth().id)`), ID)).toEqual([])
  })

  // FJS-3836: both forms stay writable while the row is a draft.
  test('still fires on @immutable(after: …) and on bare @immutable on a sealing model', () => {
    const run = (fk: string, transitions: string) => findings(`
      enum DocState { draft  issued  paid }
      model Collection {
        id Int @id
        ownerId Int
        @@allow(read, true)
      }
      model Bookmark {
        id           Int        @id
        ownerId      Int
        state        DocState   @default(draft)
        collection   Collection? @relation(fields: [collectionId], references: [id])
        collectionId Int?       ${fk}
        @@allow(update, collection.ownerId == auth().id)
        @@transitions(state, ${transitions})
      }`, ID)
    const sealing = run('@immutable', 'issue: draft -> issued @seals, settle: issued -> paid')
    const after   = run('@immutable(after: settle)', 'issue: draft -> issued, settle: issued -> paid')
    expect(sealing.map(f => f.field)).toEqual(['collectionId'])
    expect(after.map(f => f.field)).toEqual(['collectionId'])
  })
})

// Spawned, because the exit code IS the assertion: the Charter grader read a
// default-mode 0 as clean over a required @system column (FJS-1825).
describe('advise --strict', () => {
  const CLI = resolve(import.meta.dir, '..', 'src', 'tools', 'cli.js')
  const exitOf = (src: string, ...args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'advise-strict-'))
    try {
      writeFileSync(join(dir, 'schema.lite'), src)
      return spawnSync('bun', [CLI, 'advise', '--schema', join(dir, 'schema.lite'), ...args], { encoding: 'utf8' }).status
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  const WARNS = `model Project {\n  id Int @id\n  apiToken String @system\n}\n`
  const SUGGESTS = `model Note {\n  id Int @id\n  deletedAt DateTime?\n}\n`

  test('exits 1 on a warn rule, as text and as json', () => {
    expect(exitOf(WARNS, '--strict')).toBe(1)
    expect(exitOf(WARNS, '--strict', '--json')).toBe(1)
  })

  test('without it, the same finding exits 0', () => {
    expect(exitOf(WARNS)).toBe(0)
  })

  test('a suggestion alone never fails', () => {
    expect(exitOf(SUGGESTS, '--strict')).toBe(0)
  })

  // A gate out of order is refused by parse() itself (FJS-2948), so advise
  // never reaches createClient with it.
  const UNRUNNABLE = `model Thing {\n  id Int @id\n  @@gate(6.4.5.6)\n}\n`

  test('a schema parse refuses exits 1 with no flag', () => {
    expect(parse(UNRUNNABLE).valid).toBe(false)
    expect(exitOf(UNRUNNABLE)).toBe(1)
    expect(exitOf(UNRUNNABLE, '--json')).toBe(1)
  })

  // @@auth makes the claim set active, so a policy naming a claim no row, tenancy
  // or `claim` declaration supplies is refused at boot (FJS-1936).
  const UNDECLARED_CLAIM = (decl: string) =>
    `${decl}model User {\n  id Int @id\n  @@auth\n}\n` +
    `model Contact {\n  id Int @id\n  @@allow(read, id == auth().contactId)\n}\n`

  test('a policy naming an undeclared claim under @@auth exits 1', () => {
    expect(parse(UNDECLARED_CLAIM('')).valid).toBe(true)
    expect(exitOf(UNDECLARED_CLAIM(''))).toBe(1)
    expect(exitOf(UNDECLARED_CLAIM('claim contactId\n'))).toBe(0)
  })

  test('an @encrypted field is not a refusal when no key is in the environment', () => {
    expect(exitOf(`model Vault {\n  id Int @id\n  secret String @encrypted\n}\n`)).toBe(0)
  })
})

// FJS-2101
describe('anonymous-create-auth-default', () => {
  const rule = 'anonymous-create-auth-default'

  test('fires on a public create with a required auth().id column', () => {
    const f = findings(`
      model Note {
        id      Int    @id
        ownerId Int    @default(auth().id)
        @@gate(0.0.0.0)
      }`, rule)
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('warn')
    expect(f[0].model).toBe('Note')
    expect(f[0].field).toBe('ownerId')
    expect(f[0].message).toContain('auth().id')
  })

  test('fires where only the create position is 0', () => {
    expect(findings(`
      model Note {
        id      Int @id
        ownerId Int @default(auth().id)
        @@gate(3.0.3)
      }`, rule).length).toBe(1)
  })

  test('stays quiet when create needs a signed-in level', () => {
    expect(findings(`
      model Note {
        id      Int @id
        ownerId Int @default(auth().id)
        @@gate(0.1.1)
      }`, rule)).toEqual([])
  })

  test('stays quiet when the column is optional', () => {
    expect(findings(`
      model Note {
        id      Int  @id
        ownerId Int? @default(auth().id)
        @@gate(0.0.0)
      }`, rule)).toEqual([])
  })

  test('stays quiet with no gate declared', () => {
    expect(findings(`
      model Note {
        id      Int @id
        ownerId Int @default(auth().id)
      }`, rule)).toEqual([])
  })

  // FJS-4235
  test('stays quiet when the default reads a bearer claim, which a visitor carries', () => {
    expect(findings(`
      claim shareVersionId bearer
      model Approval {
        id            Int    @id
        specVersionId String @default(auth().shareVersionId)
        @@gate(0.0.9.8)
      }`, rule)).toEqual([])
  })

  test('still fires on a bare claim, which a visitor may not carry', () => {
    expect(findings(`
      claim shareVersionId
      model Approval {
        id            Int    @id
        specVersionId String @default(auth().shareVersionId)
        @@gate(0.0.9.8)
      }`, rule).length).toBe(1)
  })
})

describe('create-reaches-unpickable-relation', () => {
  // FJS-1672, FJS-D303
  const SCHEMA = (allow: string, read = '') => `
    model User { id String @id  @@auth }
    model Schedule { id String @id  hostId String  host User @relation(fields: [hostId], references: [id]) ${read} }
    model Booking {
      id String @id
      scheduleId String
      schedule Schedule @relation(fields: [scheduleId], references: [id])
      ${allow}
    }`

  test('fires on a create conjunct the derivation cannot state', () => {
    const f = findings(SCHEMA(`@@allow(create, schedule.hostId == auth().id || auth().isAdmin)`), 'create-reaches-unpickable-relation')
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Booking')
    expect(f[0].field).toBe('scheduleId')
    expect(f[0].message).toContain('Schedule')
  })

  test('silent when the shape is derived into x-pick-where', () => {
    expect(findings(SCHEMA(`@@allow(create, schedule.hostId == auth().id)`), 'create-reaches-unpickable-relation')).toEqual([])
  })

  test('silent when the related model narrows its own read', () => {
    expect(findings(SCHEMA(`@@allow(create, schedule.hostId == auth().id || auth().isAdmin)`,
      `@@allow(read, hostId == auth().id)`), 'create-reaches-unpickable-relation')).toEqual([])
  })
})

describe('create-allow-blind-to-a-read-ruled-parent', () => {
  // FJS-4359: a foreign key is a read (FJS-D576), so the create rule a
  // runner passes is refused by the Repository it cannot read.
  const SCHEMA = (allow: string, { read = '@@gate(1.1.1.1)  @@allow(read, ownerId == auth().id)', stamp = '' } = {}) => `
    model User { id Int @id  runnerId Int?  repositoryId Int?  @@auth }
    model Repository { id Int @id  ownerId Int  ${read} }
    model WorkflowJob { id Int @id  runnerId Int  @@gate(1.1.1.1) }
    model CommitStatus {
      id           Int @id
      repositoryId Int ${stamp}
      repository   Repository  @relation(fields: [repositoryId], references: [id])
      jobId        Int
      job          WorkflowJob @relation(fields: [jobId], references: [id])
      ${allow}
    }`
  const RULE = 'create-allow-blind-to-a-read-ruled-parent'

  test('a runner the rule admits is refused as naming no Repository, which is what the finding is for', async () => {
    const { createClient } = await import('../src/index.js')
    const db  = await createClient({ schema: SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`), db: ':memory:' })
    const sys = db.asSystem()
    await sys.repository.create({ data: { id: 78, ownerId: 1 } })
    await sys.workflowJob.create({ data: { id: 5, runnerId: 9 } })
    await expect(db.$setAuth({ id: 2, runnerId: 9 }).commitStatus.create({ data: { id: 1, repositoryId: 78, jobId: 5 }, system: ['id'] }))
      .rejects.toThrow(/repositoryId 78 names no Repository/)
    db.$close()
  })

  test('fires naming the key, the parent and the rule that does not read it', () => {
    const f = findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`), RULE)
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('CommitStatus')
    expect(f[0].field).toBe('repositoryId')
    expect(f[0].message).toContain('@@allow(create, job.runnerId == auth().runnerId)')
    expect(f[0].message).toContain('Repository')
    expect(f[0].message).toContain('asSystem()')
  })

  test('fires on a disjunct that does not read the parent beside one that does', () => {
    const f = findings(SCHEMA(`@@allow(create, check(repository, 'update') || job.runnerId == auth().runnerId)`), RULE)
    expect(f.map(x => x.field)).toEqual(['repositoryId'])
  })

  test('fires when the key is compared to another row, which asks nothing about the caller', () => {
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId && repositoryId == job.runnerId)`), RULE)
      .map(x => x.field)).toEqual(['repositoryId'])
  })

  test('silent when the key is pinned to a claim, which names the caller\'s own parent', () => {
    expect(findings(SCHEMA(`@@allow(create, repositoryId == auth().repositoryId && job.runnerId == auth().runnerId)`), RULE)).toEqual([])
  })

  test('silent on an optional key, which only a caller choosing a parent names', () => {
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`).replace('repositoryId Int ', 'repositoryId Int? ')
      .replace('repository   Repository ', 'repository   Repository? '), RULE)).toEqual([])
  })

  test('silent when the parent\'s read rule is true, which filters nothing', () => {
    // Workbench's Profile: @@gate(3.8.8.8) @@allow(read, true), named by every Post.
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`, { read: '@@gate(1.1.1.1)  @@allow(read, true)' }), RULE)).toEqual([])
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`,
      { read: '@@gate(1.1.1.1)  @@allow(read, true)  @@deny(read, ownerId == 0)' }), RULE).map(x => x.field)).toEqual(['repositoryId'])
  })

  test('fires when the parent declares no gate and no rule, so only the system reads it', () => {
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`, { read: '' }), RULE)
      .map(x => x.field)).toEqual(['repositoryId'])
  })

  test('silent when the create rule reads that parent too', () => {
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId && repository.ownerId == auth().id)`), RULE)).toEqual([])
    expect(findings(SCHEMA(`@@allow(create, check(repository) && job.runnerId == auth().runnerId)`), RULE)).toEqual([])
  })

  test('silent when the parent\'s gate is its whole read rule', () => {
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`, { read: '@@gate(1.1.1.1)' }), RULE)).toEqual([])
  })

  test('silent when the engine stamps the key, which is not graded', () => {
    expect(findings(SCHEMA(`@@allow(create, job.runnerId == auth().runnerId)`, { stamp: '@default(auth().repositoryId)' }), RULE)).toEqual([])
  })
})

// FJS-2234 — under row tenancy a read @@allow is the whole of who reads, so one written
// for a bearer claim hides the model from every member of the tenant.
describe('rule: read-allow-hides-tenant-members', () => {
  const head = `
    tenancy { strategy row  column agencyId  claim agencyId }
    claim memberRole
    claim sharedScanId
  `
  const model = (allows: string, tenant = '') => `${head}
    model Scan { id String @id  agencyId String  ${allows}  ${tenant} }`
  const rule = (src: string) => findings(src, 'read-allow-hides-tenant-members')

  test('fires when the only read allow compares a row to a claim members do not carry', () => {
    const f = rule(model(`@@allow(read, id == auth().sharedScanId)`))
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Scan')
    expect(f[0].message).toContain('sharedScanId')
  })

  test('is quiet once a branch lets the tenant\'s members in', () => {
    expect(rule(model(`@@allow(read, auth().memberRole != null || id == auth().sharedScanId)`))).toEqual([])
    expect(rule(model(`@@allow(read, agencyId == auth().agencyId || id == auth().sharedScanId)`))).toEqual([])
    expect(rule(model(`@@allow(read, id == auth().sharedScanId)
      @@allow(read, auth().memberRole != null)`))).toEqual([])
  })

  test('is quiet where the model is not scoped by the tenant, or has no read allow', () => {
    expect(rule(model(`@@allow(read, id == auth().sharedScanId)`, '@@tenant(none)'))).toEqual([])
    expect(rule(model(`@@allow(update, id == auth().sharedScanId)`))).toEqual([])
  })
})

// FJS-1954 — a row policy only a claims-only caller can satisfy, under a gate above 0
// for that operation, is dead: a bearer is STRANGER(0) and refused before the policy runs.
describe('rule: allow-needs-bearer-claim-under-gate', () => {
  const model = (gate: string, allows: string, claim = 'claim contactId bearer') => `
    ${claim}
    model Message { id String @id  senderContactId String  kind String
      @@gate(${gate})  ${allows} }`
  const rule = (src: string) => findings(src, 'allow-needs-bearer-claim-under-gate')

  test('fires when every create allow reads only a bearer claim and create is gated above 0', () => {
    const f = rule(model('0.4', `@@allow(create, kind == 'incoming' && senderContactId == auth().contactId)`))
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Message')
    expect(f[0].message).toContain('contactId')
  })

  test('is quiet when the operation is open, a branch reads auth().id, or a branch reads no claim', () => {
    expect(rule(model('0.0', `@@allow(create, senderContactId == auth().contactId)`))).toEqual([])
    expect(rule(model('0.4', `@@allow(create, senderContactId == auth().contactId || senderContactId == auth().id)`))).toEqual([])
    expect(rule(model('0.4', `@@allow(create, senderContactId == auth().contactId)
      @@allow(create, kind == 'note')`))).toEqual([])
    expect(rule(model('0.4', `@@allow(read, senderContactId == auth().contactId)`))).toEqual([])
  })
  // FJS-D1134: a membershipClaim resolver emits bare claims advise cannot see,
  // and reading every bare claim as a bearer's warned on members it admits.
  test('is quiet on a bare claim, which may be a signed-in member from a resolver', () => {
    expect(rule(model('0.4', `@@allow(create, senderContactId == auth().contactId)`, 'claim contactId'))).toEqual([])
  })

  test('a claim read off a row cannot be a bearer claim, refused by name', () => {
    const r = parse(`model User { id Int @id  @@auth }
      model Contact { id Int @id  userId Int @unique }
      claim contactId from Contact(userId) bearer
      model M { id Int @id }`)
    expect(r.valid).toBe(false)
    expect(r.errors.join('\n')).toMatch(/a claim read off a row is a signed-in caller's[\s\S]*claim contactId bearer/)
  })
})

// FJS-3063 — an @@deny fires on UNKNOWN, so a compare that reads a column which can
// be NULL refuses every row where it is. Measured: `lastCheckOk == false` on a
// never-probed (null) component refuses the update.
describe('rule: deny-reads-nullable-column', () => {
  const model = (deny: string) => `
    model Component { id Int @id  name String  lastCheckOk Boolean?  attempts Int
      ${deny} }`
  const rule = (src: string) => findings(src, 'deny-reads-nullable-column')

  test('fires on a compare against a nullable column with no null branch', () => {
    const f = rule(model(`@@deny(update, lastCheckOk == false)`))
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Component')
    expect(f[0].message).toContain('lastCheckOk')
    expect(rule(model(`@@deny(update, !(lastCheckOk == true))`)).length).toBe(1)
  })

  test('is quiet once the rule says what null does, or the column is required', () => {
    expect(rule(model(`@@deny(update, lastCheckOk != null && lastCheckOk == false)`))).toEqual([])
    expect(rule(model(`@@deny(update, lastCheckOk == null || lastCheckOk == false)`))).toEqual([])
    expect(rule(model(`@@deny(update, lastCheckOk == null)`))).toEqual([])
    expect(rule(model(`@@deny(update, attempts > 3)`))).toEqual([])
    expect(rule(model(`@@allow(update, lastCheckOk == false)`))).toEqual([])
  })
})

// FJS-1386
describe('anonymous-beside-logged', () => {
  const rule  = 'anonymous-beside-logged'
  const TRAIL = 'database audit { path "./audit/" driver trail }\n'
  const BALLOT = `model Ballot { id String @id @default(uuid())  rating Int  @@anonymous }\n`

  test('fires once on the anonymous model, naming every model that logs writes', () => {
    const f = findings(`${TRAIL}${BALLOT}
      model Roster { id Int @id  person String  answered Boolean @default(false)  @@trail(audit) }
      model Vault  { id Int @id  pin String @secret }
      model Note   { id Int @id  text String }`, rule)
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Ballot')
    expect(f[0].message).toContain('Roster')
    expect(f[0].message).toContain('Vault')
    expect(f[0].message).not.toContain('Note')
  })

  // FJS-3706
  test('names first the logged models that share a parent with the anonymous one, and notes the rest', () => {
    const f = findings(`${TRAIL}
      model Survey   { id Int @id  title String  responses Response[]  roster Eligibility[]  @@trail(audit) }
      model Response { id String @id @default(uuid())  surveyId Int  survey Survey @relation(fields: [surveyId], references: [id])  @@anonymous }
      model Eligibility { id Int @id  surveyId Int  survey Survey @relation(fields: [surveyId], references: [id])  answered Boolean @default(false)  @@trail(audit) }
      model Session  { id Int @id  token String  @@trail(audit) }
      model Org      { id Int @id  name String  @@trail(audit) }`, rule)
    expect(f.length).toBe(1)
    const [head, note] = f[0].message.split(' Also logged: ')
    expect(head).toContain('Eligibility')
    expect(head).not.toContain('Session')
    expect(head).not.toContain('Org')
    expect(note).toContain('Session')
    expect(note).toContain('Org')
  })

  test('a logged model holding a relation to the anonymous one itself is named first', () => {
    const f = findings(`${TRAIL}
      model Vote   { id String @id @default(uuid())  @@anonymous }
      model Ticket { id Int @id  voteId String  vote Vote @relation(fields: [voteId], references: [id])  @@trail(audit) }
      model Other  { id Int @id  @@trail(audit) }`, rule)
    const [head, note] = f[0].message.split(' Also logged: ')
    expect(head).toContain('Ticket')
    expect(head).not.toContain('Other')
    expect(note).toContain('Other')
  })

  test('a read-only log does not pair', () => {
    expect(findings(`${TRAIL}${BALLOT}
      model Roster { id Int @id  person String @trail(audit, writes: false) }`, rule)).toEqual([])
  })

  test('stays quiet with no logged model, or with no anonymous one', () => {
    expect(findings(`${BALLOT}model Note { id Int @id  text String }`, rule)).toEqual([])
    expect(findings(`${TRAIL}model Roster { id Int @id  person String  @@trail(audit) }`, rule)).toEqual([])
  })
})

describe('anonymous-quiets-its-transaction', () => {
  const rule   = 'anonymous-quiets-its-transaction'
  const BALLOT = `model Ballot { id String @id @default(uuid())  rating Int  @@anonymous }\n`

  test('names the anonymous model whose transactions announce nothing else', () => {
    const f = findings(`${BALLOT}model Roster { id Int @id  answered Boolean @default(false) }`, rule)
    expect(f.length).toBe(1)
    expect(f[0].model).toBe('Ballot')
  })

  test('stays quiet with nothing beside it to silence, or with no anonymous model', () => {
    expect(findings(BALLOT, rule)).toEqual([])
    expect(findings('model Roster { id Int @id  answered Boolean }', rule)).toEqual([])
  })
})

describe('locked-under-cascade', () => {
  // FJS-4411: a parent's delete is refused while a locked child row exists
  // (FJS-D1281), and the schema that earns it parses clean.
  const anvil = (logGate: string, onDelete = 'Cascade') => `
    model Repository {
      id   Int @id
      runs WorkflowRun[]
    }
    model WorkflowRun {
      id           Int @id
      repositoryId Int
      repository   Repository @relation(fields: [repositoryId], references: [id], onDelete: Cascade)
      jobs         WorkflowJob[]
    }
    model WorkflowJob {
      id     Int @id
      runId  Int
      run    WorkflowRun @relation(fields: [runId], references: [id], onDelete: Cascade)
      chunks WorkflowLogChunk[]
    }
    model WorkflowLogChunk {
      id    Int @id
      jobId Int
      job   WorkflowJob @relation(fields: [jobId], references: [id], onDelete: ${onDelete})
      @@gate(${logGate})
    }`

  test('names the locked model and every deletable parent the cascade reaches it from', () => {
    const f = findings(anvil('0.4.9.9'), 'locked-under-cascade')
    expect(f.length).toBe(1)
    expect(f[0].severity).toBe('warn')
    expect(f[0].model).toBe('WorkflowLogChunk')
    for (const parent of ['Repository', 'WorkflowRun', 'WorkflowJob'])
      expect(f[0].message).toContain(parent)
    expect(f[0].message).toContain('Repository > WorkflowRun > WorkflowJob > WorkflowLogChunk')
  })

  test('silent when the child is not locked, or its relation does not cascade', () => {
    expect(findings(anvil('0.4.9.8'), 'locked-under-cascade')).toEqual([])
    expect(findings(anvil('0.4.9.9', 'Restrict'), 'locked-under-cascade')).toEqual([])
  })

  test('silent when every parent above it is itself locked for delete', () => {
    const f = findings(`
      model Ledger {
        id      Int @id
        entries Entry[]
        @@gate(0.4.9.9)
      }
      model Entry {
        id       Int @id
        ledgerId Int
        ledger   Ledger @relation(fields: [ledgerId], references: [id], onDelete: Cascade)
        @@gate(0.4.9.9)
      }`, 'locked-under-cascade')
    expect(f).toEqual([])
  })

  // A soft remove is refused on the same lock, through the parent's
  // @@softDelete(cascade) and not through onDelete.
  const soft = (rel: string, parent = '@@softDelete(cascade)') => `
    model Binder {
      id        Int @id
      records   Record[] ${rel}
      deletedAt DateTime?
      ${parent}
    }
    model Record {
      id        Int @id
      binderId  Int
      binder    Binder @relation(fields: [binderId], references: [id], onDelete: Restrict)
      deletedAt DateTime?
      @@softDelete
      @@gate(0.4.4.9)
    }`

  test('names a soft remove that would stamp or hard-delete the locked child', () => {
    for (const rel of ['', '@hardDelete']) {
      const f = findings(soft(rel), 'locked-under-cascade')
      expect(f.length).toBe(1)
      expect(f[0].message).toContain('a soft remove of Binder')
      expect(f[0].message).toContain('@keep')
      expect(f[0].message).not.toContain('a delete of Binder')
    }
  })

  test('silent on a soft parent that keeps the child or does not cascade', () => {
    expect(findings(soft('@keep'), 'locked-under-cascade')).toEqual([])
    expect(findings(soft('@keep', '@@softDelete'), 'locked-under-cascade')).toEqual([])
  })
})
