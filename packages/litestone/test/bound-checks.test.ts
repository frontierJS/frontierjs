// test/bound-checks.test.ts
//
// `@gt` `@gte` `@lt` `@lte` each emit a column CHECK (`FJS-D506`), so a bound
// holds for the writers no validator sees: a raw statement, a seed, a
// migration and an operator SQLite computes. The cases here are those writers,
// the sentence each refusal carries, and the columns that must emit nothing.

import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { parse } from '../src/core/parser.js'
import { createClient } from '../src/index.js'
import { generateDDL } from '../src/core/ddl.js'
import { parseChecks, buildPristine, diffSchemas, generateMigrationSQL, introspect } from '../src/core/migrate.js'

const open = async (schema: string) => (await createClient({ db: ':memory:', schema })).asSystem()
const ddl = (schema: string) => generateDDL(parse(schema).schema)
const checksOf = (schema: string) => parseChecks(ddl(schema))
const thrown = (p: any) => Promise.resolve(p).then(() => null, (e: any) => e)

describe('the DDL', () => {
  test('each bound emits its own CHECK', () => {
    expect(checksOf(`model T { id Int @id  a Int @gt(0)  b Int @gte(-1)  c Float @lt(0.5)  d Int? @lte(9) }`))
      .toEqual(['("a") > 0', '("b") >= -1', '("c") < 0.5', '("d") <= 9'])
  })

  test('a mapped column is named by its column, a keyword is quoted, and the table creates', () => {
    const sql = ddl(`model T { id Int @id  limit Int? @gte(1) @lte(500)  pageCount Int @gte(0) @map("page_count") }`)
    expect(parseChecks(sql)).toEqual(['("limit") <= 500', '("limit") >= 1', '("page_count") >= 0'])
    expect(() => new Database(':memory:').exec(sql)).not.toThrow()
  })

  // Every CHECK of a column is read: a differ that stopped at the first would
  // never migrate a bound written beside @money.
  test('a bound beside @money and @check is read back beside them', () => {
    const checks = checksOf(`model T { id Int @id  price Int @money(USD) @gte(0) @check("price <> 13") }`)
    expect(checks).toHaveLength(3)
    expect(checks).toContain('("price") >= 0')
    expect(checks).toContain('price <> 13')
  })

  // Ciphertext, a JSON list and a computed value are not the number the rule grades.
  test('a column that does not store the number emits none', () => {
    expect(ddl(`model T { id Int @id  tags Int[] @gte(0)  a Int  b Int @generated("{a} + 1") @gte(0)  s String @gte(0) }`))
      .not.toMatch(/>= 0/)
  })
})

describe('the writers no validator sees', () => {
  const SCHEMA = `model Item {
    id    Int  @id
    price Int  @money(USD) @gte(0)
    stock Int? @default(1) @gte(0, "None left") @lte(3) @map("in_stock")
  }`

  test('a raw statement is held, and NULL is not', async () => {
    const db = await open(SCHEMA)
    expect(await thrown((async () => db.sql`INSERT INTO item (id, price) VALUES (1, -5)`)())).toBeTruthy()
    await db.item.create({ data: { id: 2, price: 5, stock: null } })
    expect((await db.item.findFirst({ where: { id: 2 } })).stock).toBeNull()
  })

  test('an operator is let through, and stopped at the bound with the validator\'s sentence on the field', async () => {
    const db = await open(SCHEMA)
    await db.item.create({ data: { id: 1, price: 5 } })
    expect((await db.item.update({ where: { id: 1 }, data: { stock: { increment: 2 } } })).stock).toBe(3)

    const over = await thrown(db.item.update({ where: { id: 1 }, data: { stock: { increment: 1 } } }))
    expect(over.name).toBe('ValidationError')
    expect(over.errors).toEqual([{ path: ['stock'], message: 'must be at most 3' }])

    const own = await thrown(db.item.update({ where: { id: 1 }, data: { stock: { decrement: 9 } } }))
    expect(own.errors).toEqual([{ path: ['stock'], message: 'None left' }])

    // The same words the boundary uses for the same rule.
    const minor = await thrown(db.item.update({ where: { id: 1 }, data: { price: { decrement: 9 } } }))
    const typed = await thrown(db.item.update({ where: { id: 1 }, data: { price: -4 } }))
    expect(minor.errors).toEqual(typed.errors)
    expect((await db.item.findFirst({ where: { id: 1 } })).stock).toBe(3)
  })
})

describe('a bound added to a table that exists', () => {
  // Beside @money, so the column already had a CHECK for the differ to stop at.
  test('is migrated, keeps the rows, and holds', async () => {
    const before = parse(`model Item { id Int @id  price Int @money(USD) }`)
    const after  = parse(`model Item { id Int @id  price Int @money(USD) @gte(0) }`)
    const raw = new Database(':memory:')
    raw.exec(generateDDL(before.schema))
    raw.exec('INSERT INTO item (id, price) VALUES (1, 5)')

    const diff = diffSchemas(buildPristine(new Database(':memory:'), after), introspect(raw), after)
    expect(diff.hasChanges).toBe(true)
    raw.exec(generateMigrationSQL(diff, after))

    expect(raw.query('SELECT id, price FROM item').all()).toEqual([{ id: 1, price: 5 }])
    expect(() => raw.exec('INSERT INTO item (id, price) VALUES (2, -1)')).toThrow(/CHECK constraint failed: \("price"\) >= 0/)
  })
})
