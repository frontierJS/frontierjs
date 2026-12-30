// test/extensible.test.ts
//
// `@@extensible(fields, declaredBy: CustomField[, max: …])` — a column whose
// keys a tenant declares at runtime.
//
// The feature is two tiers and the test is arranged to prove they are ONE:
// without `max:` a declared key stores, renders and edits; with it, some of
// those keys also reach a composite index. Everything above the Data boundary
// is the same either way, which is why `max:` is an argument and not a second
// attribute.
//
// Two things here are not behavioral and cannot be, so they are asserted
// against the emitted DDL and the EXPLAIN instead:
//
//   · the pool's ALLOCATION order and its INDEX order are one list. They were
//     two hand-written lists in the app this was lifted from and they had
//     drifted, which costs a two-term query its second column with nothing
//     failing — an index changes no answer.
//   · the index is ONE composite. Twelve single-column indexes measured 139 ms
//     against the composite's 2.7 ms on a three-term query, because SQLite
//     picks one index and filters the rest.
//
// Every refusal is PAIRED with the schema one word away that must still parse,
// because a check that refuses the legitimate shape too proves nothing.

import { describe, test, expect } from 'bun:test'
import { createClient, sql } from '../src/index.js'
import { parse }        from '../src/core/parser.js'
import { setEngine, currentEngine } from '../src/core/engine.js'

const DECL = `
  enum FieldKind { text number }
  model CustomField {
    id    Int    @id
    model String
    key   String
    type  FieldKind
    slot  String?
    @@unique([model, key])
    @@unique([model, slot], nullsDistinct: true)
    @@gate(0)
  }`

const SCHEMA = `${DECL}
  model Customer {
    id     Int    @id
    name   String
    fields Json   @default("{}")
    @@extensible(fields, declaredBy: CustomField, max: { text: 8, number: 4 })
  }
  model Product {
    id     Int    @id
    name   String
    fields Json   @default("{}")
    @@extensible(fields, declaredBy: CustomField)
  }
  database main { path ":memory:" }`

const client = async () => await createClient({ schema: SCHEMA, db: ':memory:' })
const seeded = async () => {
  const c = await client()
  await c.asSystem().customField.createMany({ data: [
    { model: 'Customer', key: 'tier', type: 'text',   slot: 't1' },
    { model: 'Customer', key: 'ltv',  type: 'number', slot: 'n1' },
    { model: 'Product',  key: 'care', type: 'text',   slot: null },
  ] })
  return c
}

describe('the declaration', () => {
  const ok = (src: string) => parse(`${DECL}\n${src}`)

  test('both tiers parse — max: is the optional half', () => {
    expect(ok('model P { id Int @id  fields Json  @@extensible(fields, declaredBy: CustomField) }').valid).toBe(true)
    expect(ok('model C { id Int @id  fields Json  @@extensible(fields, declaredBy: CustomField, max: { text: 2 }) }').valid).toBe(true)
  })

  const refuses = (src: string, match: RegExp) => {
    const r = ok(src)
    expect(r.valid).toBe(false)
    expect(r.errors.join(' · ')).toMatch(match)
  }

  test('the named column has to exist, and be Json', () => {
    refuses('model P { id Int @id  fields Json  @@extensible(nope, declaredBy: CustomField) }', /no field 'nope'/)
    refuses('model P { id Int @id  fields String  @@extensible(fields, declaredBy: CustomField) }', /is String and has to be Json/)
  })

  test('a @type on the same column is refused — a type is closed on write', () => {
    refuses('type T { a String? }\nmodel P { id Int @id  fields Json @type(T)  @@extensible(fields, declaredBy: CustomField) }',
            /closes it to the keys this file names/)
    // The control: the same model with the type on a DIFFERENT column is fine,
    // which is the shape an app wanting both actually writes.
    expect(ok('type T { a String? }\nmodel P { id Int @id  addr Json @type(T)  fields Json  @@extensible(fields, declaredBy: CustomField) }').valid).toBe(true)
  })

  test('the declaring model is resolved by convention, and says what is missing', () => {
    refuses('model P { id Int @id  fields Json  @@extensible(fields, declaredBy: Nope) }', /no model 'Nope'/)
    refuses(`model D { id Int @id  model String  type FieldKind  @@unique([model, key]) }
             model P { id Int @id  fields Json  @@extensible(fields, declaredBy: D) }`, /has no 'key' column/)
    refuses(`model D { id Int @id  model String  key String  type String  @@unique([model, key]) }
             model P { id Int @id  fields Json  @@extensible(fields, declaredBy: D) }`, /'D\.type' is String and has to be an enum/)
  })

  test('a pool needs a slot column, and a pool-less declaration does not', () => {
    refuses(`model D { id Int @id  model String  key String  type FieldKind  @@unique([model, key]) }
             model C { id Int @id  fields Json  @@extensible(fields, declaredBy: D, max: { text: 2 }) }`, /has no 'slot' column/)
    expect(ok(`model D { id Int @id  model String  key String  type FieldKind  @@unique([model, key]) }
               model P { id Int @id  fields Json  @@extensible(fields, declaredBy: D) }`).valid).toBe(true)
  })

  test('max: is keyed by the declaring model’s own enum', () => {
    refuses('model C { id Int @id  fields Json  @@extensible(fields, declaredBy: CustomField, max: { color: 4 }) }',
            /not a member of FieldKind/)
    expect(ok('model C { id Int @id  fields Json  @@extensible(fields, declaredBy: CustomField, max: { number: 4 }) }').valid).toBe(true)
  })

  test('the declaring model must make a key unique PER model', () => {
    refuses(`model D { id Int @id  model String  key String  type FieldKind }
             model P { id Int @id  fields Json  @@extensible(fields, declaredBy: D) }`, /@@unique\(\[model, key\]\)/)
  })

  test('one column carries one set of declarations', () => {
    refuses('model P { id Int @id  fields Json  @@extensible(fields, declaredBy: CustomField)  @@extensible(fields, declaredBy: CustomField) }',
            /declared extensible twice/)
  })

  test('declaredBy is not optional — a blob nobody describes is a Json column', () => {
    expect(ok('model P { id Int @id  fields Json  @@extensible(fields) }').valid).toBe(false)
  })

  test('a pool of nothing is refused rather than silently empty', () => {
    expect(ok('model C { id Int @id  fields Json  @@extensible(fields, declaredBy: CustomField, max: { text: 0 }) }').valid).toBe(false)
  })
})

describe('what max: expands to', () => {
  const customer = () => {
    const r = parse(SCHEMA)
    expect(r.valid).toBe(true)
    return r.schema.models.find((m: any) => m.name === 'Customer')
  }

  test('a mirror, one generated column per slot, and ONE composite index', () => {
    const c = customer()
    const gen = c.fields.filter((f: any) => f.generated === 'extensible').map((f: any) => f.name)
    expect(gen[0]).toBe('fieldsSlots')
    expect(gen.length).toBe(13)                       // the mirror + 8 text + 4 number
    const idx = c.attributes.filter((a: any) => a.kind === 'index' && a.generated === 'extensible')
    expect(idx.length).toBe(1)
  })

  test('the allocation order and the index order are ONE list', () => {
    const c = customer()
    const slots = c.fields.filter((f: any) => f.generated === 'extensible' && f.name !== 'fieldsSlots').map((f: any) => f.name)
    const index = c.attributes.find((a: any) => a.kind === 'index' && a.generated === 'extensible').fields
    expect(index).toEqual(slots)
  })

  test('the pool follows the ratio max: declared — 8:4 is two text per number', () => {
    expect(customer().attributes.find((a: any) => a.kind === 'index' && a.generated === 'extensible').fields)
      .toEqual(['t1','t2','n1','t3','t4','n2','t5','t6','n3','t7','t8','n4'])
  })

  test('the mirror is @system, and a slot takes its kind’s affinity', () => {
    const c = customer()
    expect(c.fields.find((f: any) => f.name === 'fieldsSlots').attributes.some((a: any) => a.kind === 'system')).toBe(true)
    expect(c.fields.find((f: any) => f.name === 't1').type.name).toBe('String')
    expect(c.fields.find((f: any) => f.name === 'n1').type.name).toBe('Float')
  })

  test('no max: expands to NOTHING — the control', () => {
    const r = parse(SCHEMA)
    const p = r.schema.models.find((m: any) => m.name === 'Product')
    expect(p.fields.some((f: any) => f.generated === 'extensible')).toBe(false)
    expect(p.attributes.some((a: any) => a.kind === 'index')).toBe(false)
  })
})

describe('$declaredFields', () => {
  test('a model answers with its OWN declarations, and the other with its own', async () => {
    const db = (await seeded()).asSystem()
    const cust = await db.customer.$declaredFields()
    const prod = await db.product.$declaredFields()
    expect(cust.map((d: any) => d.key).sort()).toEqual(['ltv', 'tier'])
    expect(prod.map((d: any) => d.key)).toEqual(['care'])
  })

  test('a caller cannot widen the scope — the silent failure this exists for', async () => {
    const db = (await seeded()).asSystem()
    const widened = await db.product.$declaredFields({ where: { model: 'Customer' } })
    expect(widened.map((d: any) => d.key)).toEqual(['care'])
  })

  test('a model with no @@extensible refuses rather than answering an empty list', async () => {
    const db = (await seeded()).asSystem()
    expect(db.customField.$declaredFields()).rejects.toThrow(/@@extensible/)
  })
})

describe('the pool at work', () => {
  test('a promoted key is filterable, and the number slot has REAL affinity', async () => {
    const db = (await seeded()).asSystem()
    await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold',   ltv: 900 } } })
    await db.customer.create({ data: { name: 'Bo',  fields: { tier: 'bronze', ltv: 40  } } })
    expect((await db.customer.findMany({ where: { t1: 'gold' } })).length).toBe(1)
    expect((await db.customer.findMany({ where: { n1: { gte: 500 } } })).length).toBe(1)
  })

  test('the mirror is refused to a caller that names it', async () => {
    const c = await seeded()
    expect(c.customer.create({ data: { name: 'x', fieldsSlots: { t1: 'no' } } })).rejects.toThrow()
  })

  // The other half of that refusal: asSystem() MAY name it, and the derivation
  // still wins — the mirror is what the blob says, whoever is writing.
  test('a hand-written mirror is overwritten by the derivation', async () => {
    const db = (await seeded()).asSystem()
    const r = await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold' }, fieldsSlots: { t1: 'FORGED' } } })
    expect((await db.customer.findUnique({ where: { id: r.id } })).t1).toBe('gold')
  })

  // The mirror is an index's copy of the blob. A read that answered it handed
  // every caller an object under a name the JSON Schema does not declare, which
  // a browser resource then reported as composed data (`FJS-1426`). The slots
  // themselves still read, because a query names them.
  test('no read answers the mirror, and the slots still read', async () => {
    const db = (await seeded()).asSystem()
    const r = await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold' } } })
    const one  = await db.customer.findUnique({ where: { id: r.id } })
    const many = await db.customer.findMany()
    expect(one).not.toHaveProperty('fieldsSlots')
    expect(many.every((c: any) => !('fieldsSlots' in c))).toBe(true)
    expect(r).not.toHaveProperty('fieldsSlots')
    expect(one.t1).toBe('gold')
    expect(one.fields.tier).toBe('gold')
  })

  test('an unpromoted key stores and reads back, on a model with no pool at all', async () => {
    const db = (await seeded()).asSystem()
    const p = await db.product.create({ data: { name: 'Shirt', fields: { care: 'hand wash' } } })
    expect((await db.product.findUnique({ where: { id: p.id } })).fields.care).toBe('hand wash')
  })

  test('an undeclared key is ACCEPTED — declaring is not a whitelist', async () => {
    const db = (await seeded()).asSystem()
    const p = await db.product.create({ data: { name: 'Scarf', fields: { nobody_declared_this: 1 } } })
    expect((await db.product.findUnique({ where: { id: p.id } })).fields.nobody_declared_this).toBe(1)
  })

  // An index changes no answer, so every row above passes with it dropped.
  //
  // Written through the tenant's own keys, because the mirror is DERIVED: a
  // payload naming `fieldsSlots` by hand is rebuilt from the blob and the hand
  // value is gone, which is the point rather than a limitation.
  test('a two-term query over the pool reaches BOTH columns of the composite', async () => {
    const db = (await seeded()).asSystem()
    await db.customField.create({ data: { model: 'Customer', key: 'band', type: 'text', slot: 't2' } })
    const bulk = []
    for (let i = 0; i < 3000; i++)
      bulk.push({ name: `P${i}`, fields: { tier: ['gold','silver','bronze'][i % 3], band: `s${i % 5}`, ltv: i } })
    await db.customer.createMany({ data: bulk })
    await db.sql`ANALYZE`
    const plan = (await db.sql`EXPLAIN QUERY PLAN SELECT id FROM customer WHERE t1 = 'gold' AND t2 = 's1'`)
      .map((r: any) => r.detail).join(' | ')
    expect(plan).toMatch(/USING (COVERING )?INDEX/)
    expect(plan).toMatch(/t1=\? AND t2=\?/)
  })
})

describe('the slot a declaration takes', () => {
  // The app writes no allocator. `slot` is `@system`, so a caller cannot send
  // one, and it is filled here for the same reason the mirror is: the three
  // things it takes — the pool, its order, and what is already spoken for —
  // are all facts the schema states.
  //
  // Every row is PAIRED with the model that has NO pool, because *the pool is
  // full* and *nothing allocates* answer identically from the reading side: a
  // slotless declaration stores, renders and edits either way.
  const decl = async () => {
    const c = await client()
    return c.asSystem()
  }

  test('a declaration is bound to a slot with nothing in the payload naming one', async () => {
    const db = await decl()
    const row = await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    expect(row.slot).toBe('t1')
  })

  test('and a model with no pool gets null rather than an error', async () => {
    const db = await decl()
    const row = await db.customField.create({ data: { model: 'Product', key: 'care', type: 'text' } })
    expect(row.slot).toBe(null)
  })

  // `model String @default("Page")` is the natural spelling where the pool has
  // one extended model, and the pool is chosen from the payload (`FJS-1755`).
  test('a model and a type left to the declarer’s @default still take a slot', async () => {
    const c = await createClient({ db: ':memory:', schema: `
      enum FieldKind { text number }
      model Property {
        id    Int    @id
        model String @default("Customer")
        key   String
        type  FieldKind @default(text)
        slot  String?
        @@unique([model, key])
      }
      model Customer {
        id     Int  @id
        fields Json @default("{}")
        @@extensible(fields, declaredBy: Property, max: { text: 8, number: 4 })
      }
      database main { path ":memory:" }` })
    const db  = c.asSystem()
    const row = await db.property.create({ data: { key: 'tier' } })
    expect(row.model).toBe('Customer')
    expect(row.slot).toBe('t1')
    const n = await db.property.create({ data: { key: 'ltv', type: 'number' } })
    expect(n.slot).toBe('n1')
    await db.customer.create({ data: { id: 1, fields: { tier: 'gold' } } })
    expect(await db.customer.count({ where: { fields: { tier: 'gold' } } })).toBe(1)
  })

  test('the kind decides which queue it comes out of', async () => {
    const db = await decl()
    const t = await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    const n = await db.customField.create({ data: { model: 'Customer', key: 'ltv',  type: 'number' } })
    expect(t.slot).toBe('t1')
    expect(n.slot).toBe('n1')
  })

  // INDEX order and not declaration order. The two were separate hand-written
  // lists in the app this was lifted from and they had drifted: the columns ran
  // t1…t8 then n1…n4 while the index interleaved them, so a shop's first two
  // fields landed in t1 and n1 and a two-term query reached one column.
  test('slots are handed out in the order the composite reads them', async () => {
    const db = await decl()
    const got = []
    for (let i = 0; i < 4; i++)
      got.push((await db.customField.create({ data: { model: 'Customer', key: `k${i}`, type: 'text' } })).slot)
    expect(got).toEqual(['t1', 't2', 't3', 't4'])
  })

  // One declaring table serves both models, so an unnarrowed read of what is
  // taken would refuse a product the slot a customer holds — and every field on
  // the second model would then be unpromoted, silently.
  test('two models do not take slots from each other', async () => {
    const c  = await client()
    const db = c.asSystem()
    await db.customField.create({ data: { model: 'Product',  key: 'care', type: 'text' } })
    const cust = await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    expect(cust.slot).toBe('t1')
  })

  test('the thirteenth text field gets no slot, and the write is not refused', async () => {
    const db = await decl()
    for (let i = 0; i < 8; i++)
      await db.customField.create({ data: { model: 'Customer', key: `k${i}`, type: 'text' } })
    const over = await db.customField.create({ data: { model: 'Customer', key: 'over', type: 'text' } })
    expect(over.slot).toBe(null)
    // The pair: the number pool is untouched by a full text pool.
    const num = await db.customField.create({ data: { model: 'Customer', key: 'ltv', type: 'number' } })
    expect(num.slot).toBe('n1')
  })

  test('a value the row already declared is what the pool skips', async () => {
    const db = await decl()
    await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text', slot: 't2' } })
    const next = await db.customField.create({ data: { model: 'Customer', key: 'band', type: 'text' } })
    expect(next.slot).toBe('t1')
  })

  // Absent means allocate; STATED is honored. An import restoring declarations
  // has to be able to say which slot each one held — re-deriving them would
  // repoint live fields onto slots whose mirrors were written for other keys,
  // which does not self-heal the way the mirror does.
  test('a stated slot is honored rather than recomputed', async () => {
    const db = await decl()
    const row = await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text', slot: 't7' } })
    expect(row.slot).toBe('t7')
  })

  // Not an asSystem() path. Declaring a field is an ordinary write by whoever
  // the declaring model's own gate admits, and the allocation is the framework
  // filling a column rather than a bypass — which is what lets the column be
  // `@system` in an app without the declaration having to go around itself.
  test('an ordinary caller gets one too', async () => {
    const c   = await client()
    const row = await c.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    expect(row.slot).toBe('t1')
  })

  // The declaration is frozen once bound. Re-pointing a live field would leave
  // every existing row's value in the old slot, so every query on it would
  // match nothing — the failure the feature exists to prevent, by an edit.
  test('an update does not re-allocate', async () => {
    const db = await decl()
    const row = await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    const after = await db.customField.update({ where: { id: row.id }, data: { key: 'renamed' } })
    expect(after.slot).toBe('t1')
  })

  // The crossing, and the reason the allocation is worth having at all: a field
  // declared with nothing said about a slot is a field a query can filter on
  // the same day.
  test('declare, write a value, filter on it', async () => {
    const c  = await client()
    const db = c.asSystem()
    await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold'   } } })
    await db.customer.create({ data: { name: 'Bo',  fields: { tier: 'bronze' } } })
    const hits = await db.customer.findMany({ where: { fields: { tier: 'gold' } } })
    expect(hits.length).toBe(1)
    expect(hits[0].name).toBe('Ada')
  })

  // A deleted declaration frees its slot, and every row it was written on still
  // holds its value there until that row's next write. Handed on as it stood,
  // the new key answered with the old one's values (`FJS-1752`).
  test('a slot freed by a delete is handed on empty', async () => {
    const c  = await client()
    const db = c.asSystem()
    const est = await db.customField.create({ data: { model: 'Customer', key: 'estimate', type: 'number' } })
    await db.customer.create({ data: { name: 'Ada', fields: { estimate: 6 } } })
    await db.customField.delete({ where: { id: est.id } })
    const cost = await db.customField.create({ data: { model: 'Customer', key: 'cost', type: 'number' } })
    expect(cost.slot).toBe('n1')
    expect(await db.customer.count({ where: { fields: { cost: 6 } } })).toBe(0)
    // The pair: a slot the payload STATES is a restore, so its values stay.
    await db.customer.create({ data: { name: 'Bo', fields: { cost: 3 } } })
    await db.customField.delete({ where: { id: cost.id } })
    await db.customField.create({ data: { model: 'Customer', key: 'cost', type: 'number', slot: 'n1' } })
    expect(await db.customer.count({ where: { fields: { cost: 3 } } })).toBe(1)
  })

  // The mirror is filled by the write that carries the blob, so a key promoted
  // later had no value in any row that already existed and its indexed filter
  // answered 0 where the scan answered 2,500,491 (`FJS-3028`). The declaration
  // that takes the slot fills it for the rows already there.
  test('a key promoted AFTER the rows exist is filterable on them', async () => {
    const c  = await client()
    const db = c.asSystem()
    await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold', ltv: 9, other: 'x' } } })
    await db.customer.create({ data: { name: 'Bo',  fields: { tier: 'bronze', ltv: '12' } } })
    await db.customer.create({ data: { name: 'Cy',  fields: { other: 'x' } } })
    await db.customer.create({ data: { name: 'Di',  fields: { tier: '' } } })
    const tier = await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text' } })
    const ltv  = await db.customField.create({ data: { model: 'Customer', key: 'ltv',  type: 'number' } })
    expect([tier.slot, ltv.slot]).toEqual(['t1', 'n1'])
    expect((await db.customer.findMany({ where: { fields: { tier: 'gold' } } })).map((r: any) => r.name)).toEqual(['Ada'])
    expect((await db.customer.findMany({ where: { fields: { ltv: { gte: 10 } } } })).map((r: any) => r.name)).toEqual(['Bo'])
    expect(await db.sql`SELECT name, t1, n1 FROM customer ORDER BY id`).toEqual([
      { name: 'Ada', t1: 'gold',   n1: 9 },
      { name: 'Bo',  t1: 'bronze', n1: 12 },
      { name: 'Cy',  t1: null,     n1: null },
      { name: 'Di',  t1: null,     n1: null },
    ])
    // A key with an awkward name is a bound path, never pattern text.
    await db.customer.create({ data: { name: 'Ed', fields: { 'a."b': 'q' } } })
    const odd = await db.customField.create({ data: { model: 'Customer', key: 'a."b', type: 'text' } })
    expect((await db.sql.read(`SELECT ${odd.slot} AS v FROM customer WHERE name = 'Ed'`, []))[0].v).toBe('q')
  })

  // The pair: a slot the payload states is a restore, whose values were written
  // for it already, and a pool-less model has no mirror to fill.
  test('a stated slot and a slotless key fill nothing', async () => {
    const c  = await client()
    const db = c.asSystem()
    await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold', care: 'y' } } })
    await db.customField.create({ data: { model: 'Customer', key: 'tier', type: 'text', slot: 't2' } })
    expect(await db.sql`SELECT t1, t2 FROM customer`).toEqual([{ t1: null, t2: null }])
    await db.product.create({ data: { name: 'P', fields: { care: 'y' } } })
    const care = await db.customField.create({ data: { model: 'Product', key: 'care', type: 'text' } })
    expect(care.slot).toBeNull()
  })
})

describe('the mirror, derived at the Data boundary', () => {
  // The caller sends the tenant's keys and never names a slot. The projection
  // lives in `writeData` — the one place every payload passes through, because
  // `makeTable` hand-restates its rule sequence per method and a derived column
  // added at eight call sites has a ninth nobody noticed.
  const seed = async () => {
    const c = await client()
    const db = c.asSystem()
    await db.customField.createMany({ data: [
      { model: 'Customer', key: 'tier', type: 'text',   slot: 't1' },
      { model: 'Customer', key: 'ltv',  type: 'number', slot: 'n1' },
    ] })
    return db
  }

  test('it is built with nobody naming it, and the blob is untouched', async () => {
    const db = await seed()
    const r  = await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold', ltv: 900 } } })
    const back = await db.customer.findUnique({ where: { id: r.id } })
    expect(back.t1).toBe('gold')
    expect(back.n1).toBe(900)
    expect(typeof back.n1).toBe('number')       // REAL affinity, not text
    expect(back.fields.tier).toBe('gold')
  })

  test('it is rebuilt WHOLE — a key removed from the blob leaves the mirror', async () => {
    const db = await seed()
    const r  = await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold', ltv: 900 } } })
    await db.customer.update({ where: { id: r.id }, data: { fields: { ltv: 950 } } })
    const back = await db.customer.findUnique({ where: { id: r.id } })
    expect(back.t1).toBeNull()
    expect(back.n1).toBe(950)
  })

  test('absent means leave it alone — the control for the row above', async () => {
    const db = await seed()
    const r  = await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold', ltv: 900 } } })
    await db.customer.update({ where: { id: r.id }, data: { name: 'Ada L' } })
    expect((await db.customer.findUnique({ where: { id: r.id } })).n1).toBe(900)
  })

  test('emptying the blob empties the mirror', async () => {
    const db = await seed()
    const r  = await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold' } } })
    await db.customer.update({ where: { id: r.id }, data: { fields: {} } })
    expect((await db.customer.findUnique({ where: { id: r.id } })).t1).toBeNull()
  })

  test('a key declared AFTER a write is projected by the next one', async () => {
    const db = await seed()
    await db.customer.create({ data: { name: 'Ada', fields: { tier: 'gold' } } })   // warms the cache
    await db.customField.create({ data: { model: 'Customer', key: 'band', type: 'text', slot: 't2' } })
    const bo = await db.customer.create({ data: { name: 'Bo', fields: { band: 'A', tier: 'silver' } } })
    const back = await db.customer.findUnique({ where: { id: bo.id } })
    expect(back.t2).toBe('A')
    expect(back.t1).toBe('silver')
  })

  test('an undeclared key stores and reaches no slot', async () => {
    const db = await seed()
    const r  = await db.customer.create({ data: { name: 'Cz', fields: { nope: 'x', tier: 'bronze' } } })
    const back = await db.customer.findUnique({ where: { id: r.id } })
    expect(back.fields.nope).toBe('x')
    expect(back.t1).toBe('bronze')
  })

  test('a pool-less model gets no mirror at all', async () => {
    const db = await seed()
    const p = await db.product.create({ data: { name: 'Shirt', fields: { care: 'hand wash' } } })
    expect('fieldsSlots' in p).toBe(false)
  })
})

describe('querying by the tenant’s own key', () => {
  const seed = async () => {
    const c  = await client()
    const db = c.asSystem()
    await db.customField.createMany({ data: [
      { model: 'Customer', key: 'tier',  type: 'text',   slot: 't1' },
      { model: 'Customer', key: 'ltv',   type: 'number', slot: 'n1' },
      { model: 'Customer', key: 'notes', type: 'text',   slot: null },
    ] })
    await db.customer.createMany({ data: [
      { name: 'Ada', fields: { tier: 'gold',   ltv: 900 } },
      { name: 'Bo',  fields: { tier: 'bronze', ltv: 40  } },
    ] })
    return db
  }

  test('the slot never leaves the Data boundary', async () => {
    const db = await seed()
    const hit = await db.customer.findMany({ where: { fields: { tier: 'gold' } } })
    expect(hit.map((r: any) => r.name)).toEqual(['Ada'])
  })

  test('two keys narrow, with the pair that matches nobody beside it', async () => {
    const db = await seed()
    expect((await db.customer.findMany({ where: { fields: { tier: 'gold', ltv: { gte: 500 } } } })).length).toBe(1)
    expect((await db.customer.findMany({ where: { fields: { tier: 'gold', ltv: { gte: 5000 } } } })).length).toBe(0)
  })

  // Dropping an unknown term widens the answer in silence, which is the one
  // failure nothing downstream can see: the request succeeds and the count is
  // plausible. An undeclared key is refused by name.
  test('an undeclared key is refused, not dropped', async () => {
    const db = await seed()
    expect(db.customer.findMany({ where: { fields: { nope: 1 } } })).rejects.toThrow(/'nope' is not a field/)
  })

  // FJS-D922: a slotless key stores, displays and filters like any other; the
  // filter is a scan of the blob, slower and never wrong.
  describe('a declared key with no slot is scanned', () => {
    const rows = async () => {
      const db = await seed()
      await db.customer.createMany({ data: [
        { name: 'Cy', fields: { tier: 'gold',  notes: 'vip call', flag: true } },
        { name: 'Di', fields: { tier: 'gold',  notes: 'x',        flag: false } },
        { name: 'Ed', fields: { tier: 'bronze' } },
      ] })
      return db
    }
    const names = (rs: any[]) => rs.map(r => r.name).sort()

    test('equality, and an operator, name the right rows', async () => {
      const db = await rows()
      expect(names(await db.customer.findMany({ where: { fields: { notes: 'x' } } }))).toEqual(['Di'])
      expect(names(await db.customer.findMany({ where: { fields: { notes: { contains: 'vip' } } } }))).toEqual(['Cy'])
      expect(names(await db.customer.findMany({ where: { fields: { notes: { in: ['x', 'vip call'] } } } }))).toEqual(['Cy', 'Di'])
      expect(names(await db.customer.findMany({ where: { fields: { notes: null } } }))).toEqual(['Ada', 'Bo', 'Ed'])
    })

    test('it ANDs with a slotted key beside it and with the rest of the where', async () => {
      const db = await rows()
      expect(names(await db.customer.findMany({ where: { fields: { tier: 'gold', notes: 'x' } } }))).toEqual(['Di'])
      expect(names(await db.customer.findMany({ where: { name: 'Cy', fields: { notes: 'x' } } }))).toEqual([])
      expect(await db.customer.count({ where: { fields: { notes: { not: 'x' } } } })).toBe(4)
    })

    test('it nests under OR and NOT, and meets a caller’s own $raw', async () => {
      const db = await rows()
      expect(names(await db.customer.findMany({ where: { OR: [{ fields: { notes: 'x' } }, { name: 'Ed' }] } }))).toEqual(['Di', 'Ed'])
      expect(names(await db.customer.findMany({ where: { NOT: { fields: { notes: 'x' } }, name: { startsWith: 'C' } } }))).toEqual(['Cy'])
      expect(names(await db.customer.findMany({ where: { fields: { notes: 'x' }, $raw: sql`name = ${'Di'}` } }))).toEqual(['Di'])
    })

    test('a number compares as a number', async () => {
      const db = await seed()
      await db.customField.create({ data: { model: 'Customer', key: 'seats', type: 'number', slot: null } })
      await db.customer.createMany({ data: [
        { name: 'Cy', fields: { seats: 9 } }, { name: 'Di', fields: { seats: 10 } },
      ] })
      expect(names(await db.customer.findMany({ where: { fields: { seats: { gt: 9 } } } }))).toEqual(['Di'])
    })

    test('the key is a bound path, so a quote in it reads one key and runs nothing', async () => {
      const db = await seed()
      await db.customField.create({ data: { model: 'Customer', key: `it's "x"`, type: 'text', slot: null } })
      await db.customer.create({ data: { name: 'Qu', fields: { [`it's "x"`]: 'yes' } } })
      expect(names(await db.customer.findMany({ where: { fields: { [`it's "x"`]: 'yes' } } }))).toEqual(['Qu'])
    })
  })

  test('naming a slot directly still works — nothing was taken away', async () => {
    const db = await seed()
    expect((await db.customer.findMany({ where: { t1: 'gold' } })).length).toBe(1)
  })

  test('and the rewrite lands on the INDEX rather than a scan', async () => {
    const db = await seed()
    const bulk = []
    for (let i = 0; i < 3000; i++) bulk.push({ name: `P${i}`, fields: { tier: ['gold','silver','bronze'][i % 3], ltv: i } })
    await db.customer.createMany({ data: bulk })
    await db.sql`ANALYZE`
    const plan = (await db.sql`EXPLAIN QUERY PLAN SELECT id FROM customer WHERE t1 = 'gold'`)
      .map((r: any) => r.detail).join(' | ')
    expect(plan).toMatch(/USING (COVERING )?INDEX/)
  })
})

// Under `strategy row` every tenant shares the declaring TABLE, so the tenant
// column has to be part of the declaration's key and of every read the pool
// makes of it. Under `strategy database` the table is per tenant by
// construction, which is the only place this had been driven (`FJS-1290`).
describe('under tenancy { strategy row }', () => {
  const ROW = `
    tenancy { strategy row  column workspaceId  claim workspaceId }
    enum FieldKind { text number }
    model CustomField {
      id          Int    @id
      workspaceId Int
      model       String
      key         String
      type        FieldKind
      slot        String?
      @@unique([model, key])
      @@unique([model, slot], nullsDistinct: true)
    }
    model Issue {
      id          Int    @id
      workspaceId Int
      title       String
      fields      Json   @default("{}")
      @@extensible(fields, declaredBy: CustomField, max: { text: 2, number: 1 })
    }
    database main { path ":memory:" }`

  const tenants = async () => {
    const db = await createClient({ schema: ROW, db: ':memory:' })
    return { db, a: db.$setAuth({ id: 1, workspaceId: 10 }), b: db.$setAuth({ id: 2, workspaceId: 20 }) }
  }

  test('the per-workspace key parses, prepended or written out', () => {
    expect(parse(ROW).errors).toEqual([])
    expect(parse(ROW.replace('@@unique([model, key])', '@@unique([workspaceId, model, key])')).errors).toEqual([])
  })

  test('two workspaces each declare the same key, and each gets the first slot', async () => {
    const { a, b } = await tenants()
    const sa = await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    const sb = await b.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    const cb = await b.customField.create({ data: { model: 'Issue', key: 'customer', type: 'text' } })
    expect([sa.slot, sb.slot, cb.slot]).toEqual(['t1', 't1', 't2'])
  })

  // A declaration runs inside the one writer, and the clear of the slot it
  // takes is a statement over the tenant's whole table — 109 s on ten million
  // events with nothing to clear (`FJS-3134`). Off the index's leading slot
  // SQLite recomputes the generated column from every row (`FJS-3141`), so a
  // slot that never held a value is not cleared at all.
  const clears = async (run: (t: Awaited<ReturnType<typeof tenants>>) => Promise<unknown>) => {
    const original = currentEngine()
    const seen: string[] = []
    setEngine({ ...original, open: (path: string, opts: any) => {
      const handle = original.open(path, opts)
      const prepare = handle.prepare.bind(handle)
      handle.prepare = (q: string, ...rest: unknown[]) => {
        if (/json_remove/.test(q)) seen.push(q)
        return prepare(q, ...rest)
      }
      return handle
    } })
    try {
      const t = await tenants()
      await run(t)
      return { seen, db: t.db }
    } finally {
      setEngine(original)
    }
  }

  test('a first fill of the pool issues no clear', async () => {
    const { seen } = await clears(async ({ a }) => {
      for (const key of ['severity', 'customer'])
        await a.customField.create({ data: { model: 'Issue', key, type: 'text' } })
    })
    expect(seen).toEqual([])
  })

  test('the clear of a reused slot seeks the slot index', async () => {
    const { seen, db } = await clears(async ({ a }) => {
      const sev = await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
      await a.customField.delete({ where: { id: sev.id } })
      await a.customField.create({ data: { model: 'Issue', key: 'customer', type: 'text' } })
    })
    expect(seen.length).toBe(1)
    const params = seen[0].match(/\?/g)!.map(() => null)
    const plan = (await db.asSystem().sql.read(`EXPLAIN QUERY PLAN ${seen[0]}`, params)).map((r: any) => r.detail).join(' | ')
    expect(plan).toMatch(/workspaceId=\? AND t1>\?/)
  })

  test('one workspace filling its pool leaves the other its whole pool', async () => {
    const { a, b } = await tenants()
    for (const key of ['x', 'y', 'z'])
      await a.customField.create({ data: { model: 'Issue', key, type: 'text' } })
    const first = await b.customField.create({ data: { model: 'Issue', key: 'customer', type: 'text' } })
    expect(first.slot).toBe('t1')
  })

  test('a write is mirrored through its own workspace’s declarations only', async () => {
    const { db, a, b } = await tenants()
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    await b.customField.create({ data: { model: 'Issue', key: 'customer', type: 'text' } })
    await b.issue.create({ data: { id: 1, title: 'x', fields: { severity: 'sev1', customer: 'Initech' } }, system: ['id'] })
    const [row] = await db.asSystem().sql`SELECT t1, t2 FROM issue WHERE id = 1`
    expect(row).toEqual({ t1: 'Initech', t2: null })
  })

  test('a filter by key reads the caller’s own declarations', async () => {
    const { a, b } = await tenants()
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    await b.customField.create({ data: { model: 'Issue', key: 'customer', type: 'text' } })
    await b.issue.create({ data: { id: 1, title: 'x', fields: { customer: 'Initech' } }, system: ['id'] })
    expect((await b.issue.findMany({ where: { fields: { customer: 'Initech' } } })).map((r: any) => r.id)).toEqual([1])
    await expect(b.issue.findMany({ where: { fields: { severity: 'sev1' } } })).rejects.toThrow(/not a field this Issue declares/)
  })

  test('a system write is mirrored through the workspace it states, and refused naming none', async () => {
    const { db, a } = await tenants()
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    const sys = db.asSystem()
    await sys.issue.create({ data: { id: 1, workspaceId: 20, title: 'x', fields: { severity: 'sev1' } } })
    await sys.issue.create({ data: { id: 2, workspaceId: 10, title: 'y', fields: { severity: 'sev1' } } })
    expect(await sys.sql`SELECT id, t1 FROM issue ORDER BY id`).toEqual([{ id: 1, t1: null }, { id: 2, t1: 'sev1' }])
    await expect(sys.issue.updateMany({ where: { id: { in: [1, 2] } }, data: { fields: { severity: 'sev2' } } }))
      .rejects.toThrow(/names none — state 'workspaceId'/)
  })

  // FJS-3039: a tenant column is @immutable, so an update cannot state it; the
  // tenant is the one the rows the where reaches belong to.
  test('a system update is mirrored through the workspace its rows belong to', async () => {
    const { db, a } = await tenants()
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    const sys = db.asSystem()
    await sys.issue.create({ data: { id: 2, workspaceId: 10, title: 'y', fields: { severity: 'sev1' } } })
    await sys.issue.update({ where: { id: 2 }, data: { fields: { severity: 'sev2' } } })
    await sys.issue.update({ where: { id: 2, workspaceId: 10 }, data: { fields: { severity: 'sev3' } } })
    expect(await sys.sql`SELECT t1 FROM issue WHERE id = 2`).toEqual([{ t1: 'sev3' }])
  })

  // The filter's pinned tenant is the third place a pool read looks (`FJS-1756`).
  test('a system read pins the workspace in its where, and is refused naming none otherwise', async () => {
    const { db, a } = await tenants()
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    await a.issue.create({ data: { id: 1, title: 'x', fields: { severity: 'sev1' } }, system: ['id'] })
    const sys = db.asSystem()
    expect(await sys.issue.count({ where: { workspaceId: 10, fields: { severity: 'sev1' } } })).toBe(1)
    expect((await sys.issue.findMany({ where: { workspaceId: 10, fields: { severity: 'sev1' } } })).map((r: any) => r.id)).toEqual([1])
    expect((await sys.issue.findMany({ where: { AND: [{ workspaceId: 10 }, { fields: { severity: 'sev1' } }] } })).map((r: any) => r.id)).toEqual([1])
    await expect(sys.issue.count({ where: { fields: { severity: 'sev1' } } })).rejects.toThrow(/names none/)
  })

  // @@softDelete folds the caller's where under an AND, so the pin is no longer
  // a top-level key by the time the pool read looks for it.
  test('a pin survives the read rules folding the where under an AND', async () => {
    const schema = ROW.replace('title       String', 'title       String\n      deletedAt   DateTime?')
                      .replace('@@extensible(', '@@softDelete\n      @@extensible(')
    const db = await createClient({ schema, db: ':memory:' })
    const a = db.$setAuth({ id: 1, workspaceId: 10 })
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    await a.issue.create({ data: { id: 1, title: 'x', fields: { severity: 'sev1' } }, system: ['id'] })
    expect(await db.asSystem().issue.count({ where: { workspaceId: 10, fields: { severity: 'sev1' } } })).toBe(1)
  })

  // The pool is per workspace, so emptying a slot for one workspace's new key
  // must leave every other workspace's value in that column where it is.
  test('a promoted key fills its own workspace’s rows and no other’s', async () => {
    const { db, a } = await tenants()
    const sys = db.asSystem()
    await sys.issue.create({ data: { id: 1, workspaceId: 10, title: 'x', fields: { severity: 'sev1' } } })
    await sys.issue.create({ data: { id: 2, workspaceId: 20, title: 'y', fields: { severity: 'sev1' } } })
    await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
    expect(await sys.sql`SELECT id, t1 FROM issue ORDER BY id`).toEqual([{ id: 1, t1: 'sev1' }, { id: 2, t1: null }])
    expect((await a.issue.findMany({ where: { fields: { severity: 'sev1' } } })).map((r: any) => r.id)).toEqual([1])
  })

  test('a freed slot is emptied for its own workspace only', async () => {
    const { db, a, b } = await tenants()
    const sa = await a.customField.create({ data: { model: 'Issue', key: 'old', type: 'text' } })
    await b.customField.create({ data: { model: 'Issue', key: 'region', type: 'text' } })
    await a.issue.create({ data: { id: 1, title: 'x', fields: { old: 'v' } }, system: ['id'] })
    await b.issue.create({ data: { id: 2, title: 'y', fields: { region: 'v' } }, system: ['id'] })
    await a.customField.delete({ where: { id: sa.id } })
    await a.customField.create({ data: { model: 'Issue', key: 'fresh', type: 'text' } })
    expect(await db.asSystem().sql`SELECT id, t1 FROM issue ORDER BY id`).toEqual([{ id: 1, t1: null }, { id: 2, t1: 'v' }])
  })

  test('the slot index leads with the tenant column', () => {
    const issue = parse(ROW).schema.models.find((m: any) => m.name === 'Issue')
    const idx = issue.attributes.find((a: any) => a.kind === 'index' && a.generated === 'extensible')
    expect(idx.fields).toEqual(['workspaceId', 't1', 't2', 'n1'])
  })

  // Either side may name a tenant column of its own (`FJS-4972`): the pool's
  // reads narrow the declaring table by its column and the rows by theirs.
  for (const own of ['CustomField', 'Issue'])
    test(`${own} naming its own tenant column keeps each tenant's declarations apart`, async () => {
      const schema = ROW.replace(new RegExp(`(model ${own} \\{[^}]*?)workspaceId Int`), '$1storeId Int @@tenant(column: "storeId")')
      expect(schema).toContain('storeId')
      expect(parse(schema).errors).toEqual([])
      const db: any = await createClient({ schema, db: ':memory:' })
      const a = db.$setAuth({ id: 1, workspaceId: 10 }), b = db.$setAuth({ id: 2, workspaceId: 20 })
      // A row before its declaration, so the backfill narrows too.
      await b.issue.create({ data: { title: 'b0', fields: { severity: 'high' } } })
      await a.customField.create({ data: { model: 'Issue', key: 'region', type: 'text' } })
      await a.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
      const sb = await b.customField.create({ data: { model: 'Issue', key: 'severity', type: 'text' } })
      expect(sb.slot).toBe('t1')
      await a.issue.create({ data: { title: 'a1', fields: { severity: 'high', region: 'eu' } } })
      await b.issue.create({ data: { title: 'b1', fields: { severity: 'high' } } })
      const find = async (c: any) => (await c.issue.findMany({ where: { fields: { severity: 'high' } } })).map((r: any) => r.title)
      expect(await find(a)).toEqual(['a1'])
      expect(await find(b)).toEqual(['b0', 'b1'])
    })

  // A declarer scoped THROUGH A PARENT carries no tenant column, so every raw
  // read of it is installation-wide: one key namespace, one slot pool, and one
  // tenant's values mirrored through another's declarations (`FJS-1754`).
  // Refused at parse, naming the column it needs.
  describe('a declaring model scoped through a parent', () => {
    const VIA = (tag: string) => `
      tenancy { strategy row  column workspaceId  claim workspaceId }
      enum FieldKind { text number }
      model Board {
        id          Int    @id
        workspaceId Int
        @@unique([id])
      }
      model CustomField {
        id      Int    @id
        boardId Int
        board   Board  @relation(fields: [boardId], references: [id])
        model   String
        key     String
        type    FieldKind
        slot    String?
        ${tag}
        @@unique([model, key])
        @@unique([model, slot], nullsDistinct: true)
      }
      model Issue {
        id          Int    @id
        workspaceId Int
        fields      Json   @default("{}")
        @@extensible(fields, declaredBy: CustomField, max: { text: 2 })
      }
      database main { path ":memory:" }`

    test('is refused, whether the parent is named or found', () => {
      for (const tag of ['@@tenant(via: board)', '']) {
        const { errors } = parse(VIA(tag))
        expect(errors.join('\n')).toMatch(/CustomField.*scoped through a parent.*'workspaceId' column/s)
      }
    })

    test('@@tenant(none) is still one set of declarations for the installation', () => {
      expect(parse(VIA('@@tenant(none)')).errors).toEqual([])
    })
  })
})

// The slot columns are storage, not fields: `t1` is one tenant's Severity and
// another's Region, so a generated list or filter bar offering it by name asks
// a different question per tenant under one label (FJS-1321).
describe('the slot pool in the JSON Schema', () => {
  test('no mode names a slot column', async () => {
    const { generateJsonSchema } = await import('../src/jsonschema.js')
    for (const mode of ['read', 'create', 'update', undefined] as const) {
      const props = generateJsonSchema(parse(SCHEMA).schema, mode ? { mode } : {}).$defs.Customer.properties
      expect(Object.keys(props).filter(k => /^[tn]\d+$/.test(k))).toEqual([])
      expect(props.fields).toBeDefined()
    }
  })

  // The mirror is the slot pool's source, refused to a caller that names it, so
  // a filter bar offering 'Fields Slots' offers a box that can only fail (FJS-1387).
  test('no mode names the mirror either', async () => {
    const { generateJsonSchema } = await import('../src/jsonschema.js')
    for (const mode of ['read', 'create', 'update', undefined] as const) {
      const props = generateJsonSchema(parse(SCHEMA).schema, mode ? { mode } : {}).$defs.Customer.properties
      expect(props.fieldsSlots).toBeUndefined()
    }
  })
})
