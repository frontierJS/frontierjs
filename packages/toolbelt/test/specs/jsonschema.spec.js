/*
 * jsonschema.spec.js
 *
 * `make()` is what a blank record looks like, and every case below is a value
 * that reached a real form. The three that matter are the ones the older copy
 * got wrong (`FJS-059`): a `readOnly` column seeded a key the Data boundary
 * refuses by name, an enum seeded a value that is not a member of it, and a
 * foreign key seeded `0` — which is not "no customer", it is customer #0, and
 * it passes coercion and validation to be refused by SQLite as a 500.
 */

import { createMakeFromSchema, derefFieldSchema, fieldShape, fieldShapes } from '../../src/jsonschema/jsonschema.js'

/* ── derefFieldSchema ──────────────────────────────────────────────── */

test('jsonschema: a $ref is followed, and the field\'s own keywords win', function () {
  const defs = { '#/$defs/Plan': { type: 'string', enum: ['free', 'pro'], default: 'free' } }
  const out = derefFieldSchema({ $ref: '#/$defs/Plan', default: 'pro' }, (r) => defs[r])
  assert.equal(out.default, 'pro', 'the field\'s @default is not shadowed by the enum\'s')
  assert.deepEqual(out.enum, ['free', 'pro'])
})

test('jsonschema: a $ref nobody can resolve answers the field\'s own keywords', function () {
  const out = derefFieldSchema({ $ref: '#/$defs/Plan', default: 'pro' }, undefined)
  assert.deepEqual(out, { default: 'pro' }, 'and the $ref itself is gone rather than left to confuse a type read')
})

test('jsonschema: anyOf follows the non-null branch and keeps an outer default', function () {
  const out = derefFieldSchema({ anyOf: [{ type: 'null' }, { type: 'integer' }], default: 3 }, undefined)
  assert.equal(out.type, 'integer')
  assert.equal(out.default, 3)
})

test('jsonschema: anyOf keeps every keyword the wrapper states, not only default', function () {
  // What litestone emits for `decidedAt DateTime? @system` (FJS-1259).
  const out = derefFieldSchema({
    anyOf: [{ type: 'string', format: 'date-time' }, { type: 'null' }],
    readOnly: true, 'x-litestone-kind': 'system',
  }, undefined)
  assert.equal(out.format, 'date-time')
  assert.equal(out.readOnly, true, 'the flag a form reads to refuse a control')
  assert.equal(out['x-litestone-kind'], 'system')
  assert.equal('anyOf' in out, false)
})

/* ── createMakeFromSchema ──────────────────────────────────────────── */

test('jsonschema: each type gets its own blank, and instances share nothing', function () {
  const make = createMakeFromSchema({
    name:   { type: 'string' },
    count:  { type: 'integer' },
    ratio:  { type: 'number' },
    active: { type: 'boolean' },
    tags:   { type: 'array' },
    meta:   { type: 'object' },
  })
  assert.deepEqual(make(), { name: '', count: 0, ratio: 0, active: false, tags: [], meta: {} })

  const a = make()
  const b = make()
  a.tags.push('x')
  a.meta.k = 1
  assert.deepEqual(b.tags, [], 'the array is cloned per instance')
  assert.deepEqual(b.meta, {}, 'and so is the object')
})

test('jsonschema: the server-managed columns are skipped, and the list is overridable', function () {
  const props = { id: { type: 'integer' }, createdAt: { type: 'string' }, updatedAt: { type: 'string' }, name: { type: 'string' } }
  assert.deepEqual(Object.keys(createMakeFromSchema(props)()), ['name'])
  assert.deepEqual(Object.keys(createMakeFromSchema(props, { skip: [] })()).sort(), ['createdAt', 'id', 'name', 'updatedAt'])
})

test('jsonschema: a readOnly column is not seeded at all', function () {
  // `@system`, `@computed`, `@generated` and `@from` all arrive readOnly. A key
  // in the payload for one is refused BY NAME at the Data boundary, so a form
  // that never showed the field could not submit.
  const make = createMakeFromSchema({ name: { type: 'string' }, trackingCode: { type: 'string', readOnly: true } })
  assert.deepEqual(Object.keys(make()), ['name'])
})

test('jsonschema: an enum with no default is null, not the first member', function () {
  const defs = { '#/$defs/Plan': { type: 'string', enum: ['free', 'pro'] } }
  const make = createMakeFromSchema({ plan: { $ref: '#/$defs/Plan' } }, { resolve: (r) => defs[r] })
  assert.equal(make().plan, null, 'picking a member would invent a choice nobody made')
})

test('jsonschema: an enum WITH a default takes it', function () {
  const defs = { '#/$defs/Plan': { type: 'string', enum: ['free', 'pro'], default: 'free' } }
  const make = createMakeFromSchema({ plan: { $ref: '#/$defs/Plan' } }, { resolve: (r) => defs[r] })
  assert.equal(make().plan, 'free')
})

test('jsonschema: a foreign key is null, never 0', function () {
  // 0 is a perfectly good integer, so coercion keeps it and validation approves
  // it; the first thing to object is a FOREIGN KEY constraint, as a 500.
  const make = createMakeFromSchema(
    { customerId: { type: 'integer' }, quantity: { type: 'integer' } },
    { foreignKeys: ['customerId'] },
  )
  assert.equal(make().customerId, null, 'so the required check fires in the browser instead')
  assert.equal(make().quantity, 0, 'a plain integer still gets its blank')
})

test('jsonschema: a nullable number or boolean with no default is null, and a required one keeps its blank', function () {
  // `runsPerMinute Int? @gte(1)` seeded 0, and a form showing only `name`
  // could not submit: the resource refused a value nobody typed.
  const make = createMakeFromSchema({
    runsPerMinute: { type: ['integer', 'null'], minimum: 1 },
    ratio:         { anyOf: [{ type: 'number' }, { type: 'null' }] },
    archived:      { type: ['boolean', 'null'] },
    note:          { type: ['string', 'null'] },
    quantity:      { type: 'integer' },
    live:          { type: 'boolean' },
    limit:         { type: ['integer', 'null'], default: 5 },
  })
  assert.deepEqual(make(), { runsPerMinute: null, ratio: null, archived: null, note: '', quantity: 0, live: false, limit: 5 })
})

test('jsonschema: a NOT NULL column the caller is not asked for and has no default is left for the server', function () {
  // `ownerId String @default(auth().id)`: out of create-mode required, no JSON
  // default, not nullable. Seeded '', it reached the boundary as an owner of ''.
  const properties = {
    name:    { type: 'string' },
    ownerId: { type: 'string' },
    note:    { type: ['string', 'null'] },
    status:  { type: 'string', default: 'draft' },
  }
  assert.deepEqual(createMakeFromSchema(properties, { required: ['name'] })(),
    { name: '', note: '', status: 'draft' })
  // Without `required` there is nothing to derive it from, so nothing changes.
  assert.deepEqual(Object.keys(createMakeFromSchema(properties)()), ['name', 'ownerId', 'note', 'status'])
})

test('jsonschema: a server-filled column is left out even when it is a foreign key or an enum', function () {
  // `ownerId String @default(auth().id)` as a relation to User: the foreign-key
  // branch seeded null, the null was sent, and the server answered 400
  // 'ownerId must be a string' on a form whose every visible control was valid.
  const defs = { '#/$defs/Tier': { type: 'string', enum: ['a', 'b'] } }
  const properties = {
    name:       { type: 'string' },
    ownerId:    { type: 'string' },
    tier:       { $ref: '#/$defs/Tier' },
    customerId: { type: 'integer' },
    plan:       { $ref: '#/$defs/Tier' },
  }
  const make = createMakeFromSchema(properties, {
    resolve:     (r) => defs[r],
    foreignKeys: ['ownerId', 'customerId'],
    required:    ['name', 'customerId', 'plan'],
  })
  assert.deepEqual(make(), { name: '', customerId: null, plan: null },
    'a demanded foreign key and enum still seed null')
})

test('jsonschema: a date-time is left undefined rather than guessed', function () {
  const make = createMakeFromSchema({ dueAt: { type: 'string', format: 'date-time' } })
  assert.ok('dueAt' in make(), 'the key exists')
  assert.equal(make().dueAt, undefined, 'with no value invented for it')
})

test('jsonschema: a File column is left undefined, not an empty reference', function () {
  // `{}` read as a stored reference that was never resolved into a URL, so
  // every blank create form with a File column opened with a red error.
  const defs = { '#/$defs/FileRef': { type: 'object', 'x-litestone-file': true, properties: { key: { type: 'string' } } } }
  const make = createMakeFromSchema({
    file:  { $ref: '#/$defs/FileRef' },
    photo: { anyOf: [{ $ref: '#/$defs/FileRef' }, { type: 'null' }] },
    meta:  { type: 'object' },
  }, { resolve: (r) => defs[r] })
  assert.ok('file' in make(), 'the key exists')
  assert.equal(make().file, undefined, 'the value FileField reads as keep')
  assert.equal(make().photo, undefined, 'and a nullable one the same')
  assert.deepEqual(make().meta, {}, 'a plain object keeps its blank')
})

test('jsonschema: spec wins over every default', function () {
  const make = createMakeFromSchema({ name: { type: 'string' }, count: { type: 'integer', default: 7 } })
  assert.deepEqual(make({ name: 'x', count: 0 }), { name: 'x', count: 0 })
})

test('jsonschema: something that is not a properties map does not throw', function () {
  // An enum definition used to arrive here and throw on the `in` check.
  assert.deepEqual(createMakeFromSchema(undefined)(), {})
  assert.deepEqual(createMakeFromSchema({ enum: ['a', 'b'] })(), {}, 'a non-object entry is skipped, not read')
})


/* ── fieldShape / fieldShapes ──────────────────────────────────────────
 *
 * The minimum `@frontierjs/toolbelt/match` reads. Two questions in one walk
 * because they come off different places: nullability is on the RAW schema, and
 * `derefFieldSchema` follows the non-null branch of an `anyOf`, so by the time
 * the target is in hand the null branch is gone and nothing can tell.
 */

test('jsonschema: fieldShape reads a plain type', function () {
  assert.deepEqual(fieldShape({ type: 'integer' }), { type: 'integer', nullable: false })
})

test('jsonschema: a nullable column keeps its type AND says it is nullable', function () {
  // Both spellings litestone emits.
  assert.deepEqual(fieldShape({ type: ['string', 'null'] }), { type: 'string', nullable: true })
  assert.deepEqual(
    fieldShape({ anyOf: [{ type: 'number' }, { type: 'null' }] }),
    { type: 'number', nullable: true })
})

test('jsonschema: a $ref is followed for the type', function () {
  const resolve = (ref) => ref === '#/$defs/Plan' ? { type: 'string', enum: ['free', 'pro'] } : null
  assert.deepEqual(fieldShape({ $ref: '#/$defs/Plan' }, resolve), { type: 'string', nullable: false })
})

test('jsonschema: a $ref nothing resolves leaves no type, which is not a failure', function () {
  // Same answer a Json column gives, and the caller that cares about the
  // difference is holding the raw schema (sierra's buildFieldRules).
  assert.deepEqual(fieldShape({ $ref: '#/$defs/Gone' }), { type: null, nullable: false })
})

test('jsonschema: fieldShapes takes a model definition or a bare properties bag', function () {
  const props = { id: { type: 'integer' }, name: { type: 'string' } }
  const want  = { id: { type: 'integer', nullable: false }, name: { type: 'string', nullable: false } }
  assert.deepEqual(fieldShapes({ properties: props }), want)
  assert.deepEqual(fieldShapes(props), want, 'the bag itself is accepted')
  assert.deepEqual(fieldShapes(undefined), {}, 'and nothing at all answers nothing')
})

test('jsonschema: fieldShapes is what matchesQuery needs off a column', function () {
  // The one reason the type is read: the wire is text, so `'5'` for an Int has
  // to compare as SQLite's affinity would.
  const shapes = fieldShapes({ properties: { id: { type: 'integer' } } })
  assert.equal(shapes.id.type, 'integer')
})

test('jsonschema: fieldShapes keeps the two words that change how a column compares', function () {
  const shapes = fieldShapes({ properties: {
    big:  { type: ['string', 'null'], 'x-big': true },
    code: { type: 'string', 'x-collate': 'nocase' },
  } })
  assert.deepEqual(shapes, {
    big:  { type: 'string', nullable: true, 'x-big': true },
    code: { type: 'string', nullable: false, 'x-collate': 'nocase' },
  })
})

test('jsonschema: a nullable column the server stamps is left out, because a seeded null beats the stamp', function () {
  // `inspectorId String? @default(auth().id)` (FJS-2108): nullable, so the
  // `required` test cannot see it is server-filled, and the foreign-key null
  // reached the boundary as a stated value.
  const properties = {
    note:        { type: ['string', 'null'] },
    inspectorId: { type: ['string', 'null'], 'x-litestone-kind': 'stamped' },
    crewId:      { type: 'integer' },
  }
  const make = createMakeFromSchema(properties, { foreignKeys: ['inspectorId', 'crewId'], required: ['crewId'] })
  assert.deepEqual(make(), { note: '', crewId: null })
})

// FJS-2192: `make(spec)` copies own members as data; `__proto__` must not become the prototype.
test('jsonschema: make() keeps an own __proto__ member from becoming the instance prototype', function () {
  const make = createMakeFromSchema({ note: { type: 'string' } }, {})
  const out = make(JSON.parse('{"__proto__":{"isAdmin":true},"note":"x"}'))
  assert.equal(out.isAdmin, undefined)
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal(out.note, 'x')
})

test('jsonschema: a declared list or object default reaches the record, unshared', function () {
  const make = createMakeFromSchema({ tags: { type: 'array', default: ['a', 'b'] }, cfg: { type: 'object', default: { x: 1 } } })
  const one = make()
  assert.deepEqual(one, { tags: ['a', 'b'], cfg: { x: 1 } })
  one.tags.push('c')
  assert.deepEqual(make().tags, ['a', 'b'])
})
