/*
 * match.spec.js
 *
 * `matchesQuery` — does a pushed record belong in the list a query filled?
 *
 * A tether filled by `load(query)` holds "the rows matching that query", so
 * an event about a row is only an update to that list if the row is still in it
 * (`FJS-011`). The answers are three: in, out, and *cannot be decided from this
 * record* — the one that keeps the guessing out.
 *
 * The operators asserted here are exactly the ones the wire carries — junction's
 * `parseWhere`/`translateOps` and litestone's `buildWhere` between them — and the
 * expectations are what SQL would answer, NULL semantics included: `col != 'x'`
 * does not match a NULL column, so litestone ORs `IS NULL` back in for `!=` and
 * `NOT IN` alike. Reading them as JavaScript gives the wrong answer for `NOT IN`
 * bare.
 *
 * Lives here rather than in sierra because there are two tethers and they
 * had one implementation between them (`FJS-493`). What stays in sierra is the
 * SEAM — that `createResource` actually hands this down to junction, built over
 * the model it resolved — which is a fact about sierra's wiring and not about
 * this function.
 */

import { matchesQuery, compileQuery } from '../../src/match/match.js'

const FIELDS = {
  id:        { type: 'integer', required: true },
  name:      { type: 'string' },
  status:    { type: 'string', enum: ['draft', 'active', 'archived'] },
  score:     { type: 'number', nullable: true },
  active:    { type: 'boolean' },
  tags:      { type: 'array' },
  createdAt: { type: 'string', format: 'date-time' },
}

const row = (over = {}) => ({
  id: 1, name: 'Acme', status: 'active', score: 50, active: true,
  tags: ['a', 'b'], createdAt: '2026-08-01T00:00:00.000Z', ...over,
})

const match = (record, query) => matchesQuery(FIELDS, record, query)

test('match: equality — a matching field is in', function () {
  assert.equal(match(row(), { status: 'active' }), true)
})


test('match: equality — a differing field is out', function () {
  assert.equal(match(row({ status: 'draft' }), { status: 'active' }), false)
})


test('match: equality — every key must hold', function () {
  assert.equal(match(row(), { status: 'active', name: 'Acme' }), true)
  assert.equal(match(row(), { status: 'active', name: 'Other' }), false)
})


test('match: equality — an empty query matches everything', function () {
  assert.equal(match(row(), {}), true)
})


test('match: equality — null asks IS NULL', function () {
  assert.equal(match(row({ score: null }), { score: null }), true)
  assert.equal(match(row({ score: 0 }),    { score: null }), false)
})


test('match: equality — a string operand is read as the column type', function () {
  // A query built from a URL or a form control sends strings; SQLite's type
  // affinity converts on comparison and `5 === '5'` does not.
  assert.equal(match(row({ id: 5 }),       { id: '5' }), true)
  assert.equal(match(row({ score: 12.5 }), { score: '12.5' }), true)
  assert.equal(match(row({ active: true }), { active: 'true' }), true)
})


test('match: operators — $in / $nin', function () {
  assert.equal(match(row(), { status: { $in: ['active', 'draft'] } }), true)
  assert.equal(match(row(), { status: { $in: ['draft'] } }), false)
  assert.equal(match(row(), { status: { $nin: ['draft'] } }), true)
})


test('match: operators — $nin matches a NULL column, because NOT IN would not', function () {
  // Litestone ORs `IS NULL` back in for exactly this.
  assert.equal(match(row({ score: null }), { score: { $nin: [1, 2] } }), true)
})


test('match: operators — $ne matches a NULL column, as $nin does (FJS-3582)', function () {
  assert.equal(match(row({ score: null }), { score: { $ne: 1 } }), true)
  assert.equal(match(row({ score: 2 }),    { score: { $ne: 1 } }), true)
})


test('match: operators — $ne null is IS NOT NULL', function () {
  assert.equal(match(row({ score: 5 }),    { score: { $ne: null } }), true)
  assert.equal(match(row({ score: null }), { score: { $ne: null } }), false)
})


test('match: operators — comparisons', function () {
  assert.equal(match(row({ score: 50 }), { score: { $gte: 50, $lt: 100 } }), true)
  assert.equal(match(row({ score: 50 }), { score: { $gt: 50 } }), false)
  assert.equal(match(row({ score: null }), { score: { $gt: 0 } }), false)
})


test('match: operators — an ISO date column compares as text, which is what the server does', function () {
  assert.equal(match(row(), { createdAt: { $gte: '2026-07-01' } }), true)
  assert.equal(match(row(), { createdAt: { $lt:  '2026-07-01' } }), false)
})


test('match: operators — $like / $start / $end are case-insensitive, as LIKE is', function () {
  assert.equal(match(row(), { name: { $like:  'CM' } }), true)
  assert.equal(match(row(), { name: { $ilike: 'acme' } }), true)
  assert.equal(match(row(), { name: { $start: 'ac' } }), true)
  assert.equal(match(row(), { name: { $end:   'ME' } }), true)
  assert.equal(match(row(), { name: { $like:  'zzz' } }), false)
})


test('match: operators — a bare array is membership, not equality', function () {
  assert.equal(match(row(), { status: ['active', 'draft'] }), true)
  assert.equal(match(row(), { status: ['draft'] }), false)
})


test('match: operators — on an array column a bare array is hasSome', function () {
  assert.equal(match(row(), { tags: ['b', 'z'] }), true)
  assert.equal(match(row(), { tags: ['z'] }), false)
})


test('match: operators — $null', function () {
  assert.equal(match(row({ score: null }), { score: { $null: true } }), true)
  assert.equal(match(row({ score: 1 }),    { score: { $null: true } }), false)
  assert.equal(match(row({ score: 1 }),    { score: { $null: false } }), true)
})


test('match: operators — the bare Litestone spelling reaches the same place', function () {
  // parseWhere only looks for a leading `$`, so an unprefixed operator block
  // travels through to buildWhere untouched.
  assert.equal(match(row(), { score: { gte: 50 } }), true)
  assert.equal(match(row(), { tags: { has: 'a' } }), true)
  assert.equal(match(row(), { tags: { hasNone: ['z'] } }), true)
  assert.equal(match(row(), { tags: { isEmpty: true } }), false)
})


test('match: operators — equals on an array column is the exact set, in order', function () {
  assert.equal(match(row(), { tags: { equals: ['a', 'b'] } }), true)
  assert.equal(match(row(), { tags: { equals: ['b', 'a'] } }), false)
})


test('match: $or / $and / $not — $or', function () {
  assert.equal(match(row(), { $or: [{ status: 'draft' }, { name: 'Acme' }] }), true)
  assert.equal(match(row(), { $or: [{ status: 'draft' }, { name: 'Other' }] }), false)
})


test('match: $or / $and / $not — $and', function () {
  assert.equal(match(row(), { $and: [{ status: 'active' }, { name: 'Acme' }] }), true)
  assert.equal(match(row(), { $and: [{ status: 'active' }, { name: 'Other' }] }), false)
})


test('match: $or / $and / $not — $not', function () {
  assert.equal(match(row(), { $not: { status: 'draft' } }), true)
  assert.equal(match(row(), { $not: { status: 'active' } }), false)
})


test('match: $or / $and / $not — an undecidable branch loses to a decided one, and wins over a false one', function () {
  // `owner` is a relation this record does not carry.
  assert.equal(match(row(), { $or: [{ status: 'active' }, { owner: { name: 'x' } }] }), true)
  assert.equal(match(row(), { $or: [{ status: 'draft' },  { owner: { name: 'x' } }] }), null)
  assert.equal(match(row(), { $and: [{ status: 'draft' }, { owner: { name: 'x' } }] }), false)
})


test('match: what it refuses to decide — a column the record does not carry', function () {
  // A `select` dropped the filtered column — the row is here, the answer is not.
  assert.equal(match({ id: 1, name: 'Acme' }, { status: 'active' }), null)
})


test('match: what it refuses to decide — a filter over a relation', function () {
  assert.equal(match(row(), { owner: { name: 'Jordan' } }), null)
})


test('match: what it refuses to decide — a path into a JSON document', function () {
  assert.equal(match({ ...row(), addr: { city: 'NYC' } }, { addr: { city: 'NYC' } }), null)
})


test('match: what it refuses to decide — $search, $onlyDeleted and $raw', function () {
  assert.equal(match(row(), { $search: 'acme' }), null)
  assert.equal(match(row(), { $onlyDeleted: true }), null)
  assert.equal(match(row(), { $raw: 'price > 100' }), null)
})


test('match: an opaque directive that asks nothing does not refuse (FJS-2563)', function () {
  assert.equal(match(row(), { $onlyDeleted: false, $onlyTemplates: false, $search: '', $scope: [] }), true)
  assert.equal(match(row(), { $scope: ['mine'] }), null)
})


test('match: what it refuses to decide — an operator it has never heard of', function () {
  assert.equal(match(row(), { name: { $soundsLike: 'acme' } }), null)
})


test('match: what it refuses to decide — but a decided false still wins — nothing is reloaded to confirm a miss', function () {
  assert.equal(match(row(), { status: 'draft', $search: 'acme' }), false)
})


test('match: what it refuses to decide — a directive is not a filter', function () {
  assert.equal(match(row(), { status: 'active', $limit: 20, $orderBy: 'id' }), true)
})


test('match: what it refuses to decide — no record at all', function () {
  assert.equal(match(null, { status: 'active' }), null)
})


test('match: without a schema — it still matches structurally', function () {
  // A resource with no model resolved has no field rules; what it loses is the
  // string-operand conversion, not the filter.
  assert.equal(matchesQuery({}, row(), { status: 'active' }), true)
  assert.equal(matchesQuery({}, row(), { status: 'draft'  }), false)
  assert.equal(matchesQuery({}, row({ id: 5 }), { id: '5' }), false)
})


/* ── An undeclared field is null, whatever it is called ────────────── */

test('match: a field the record inherits is not a field the record HAS', function () {
  // `key in record` is true for every member of Object.prototype, so a query
  // naming an undeclared field called `constructor` skipped the *ask the
  // server* branch, compared two functions, and answered FALSE — which drops
  // the record out of a live list. `null` is the contract (`FJS-996`).
  const fields = { id: { type: 'string' }, name: { type: 'string' } }
  const record = JSON.parse('{"id":"1","name":"a"}')

  // The control: an ordinary undeclared name, which was always right.
  assert.equal(matchesQuery(fields, record, JSON.parse('{"nope":"x"}')), null)

  for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(
      matchesQuery(fields, record, JSON.parse(`{"${key}":"x"}`)), null,
      `an undeclared '${key}' must ask the server`)
  }
})

test('match: a column genuinely NAMED constructor is still compared', function () {
  // The negative control, and it is the row that makes the one above mean
  // something: answering null for every such name would satisfy that test and
  // break every app with a column called `constructor`.
  const fields = { id: { type: 'string' }, constructor: { type: 'string' } }
  assert.equal(matchesQuery(fields, JSON.parse('{"id":"1","constructor":"blue"}'),
                                    JSON.parse('{"constructor":"blue"}')), true)
  assert.equal(matchesQuery(fields, JSON.parse('{"id":"1","constructor":"red"}'),
                                    JSON.parse('{"constructor":"blue"}')), false)
})

/* ── near ───────────────────────────────────────────────────────────
 *
 * `FJS-D326`: a live list holding a proximity search grades an arriving row
 * itself rather than answering `null` and re-fetching. `null` is for facts this
 * side cannot know and a distance between two points it is holding is not one.
 *
 * The rows that matter are the ones where the answer is NOT the distance: a row
 * with no location, a radius this side cannot read, and a stored pair under key
 * names the model chose. Each is asserted for which of the three answers it
 * gets, because two of them look alike and cost opposite mistakes — `false`
 * REMOVES the row from a live list.
 */

const GEO_FIELDS = { id: { type: 'integer' }, site: { type: 'object' } }
const CENTRE     = { lat: 51.5074, lng: -0.1278 }
const at         = (site) => ({ id: 1, site })
const within     = (w) => ({ site: { near: { ...CENTRE, within: w } } })

test('match: near decides, and it is the same two steps as the SQL', function () {
  assert.equal(matchesQuery(GEO_FIELDS, at({ lat: 51.4995, lng: -0.1248 }), within('5mi')), true,
    'Westminster, ~1 km out')
  assert.equal(matchesQuery(GEO_FIELDS, at({ lat: 55.9533, lng: -3.1883 }), within('5mi')), false,
    'Edinburgh — and false REMOVES it, which is the answer a live list needs')
  assert.equal(matchesQuery(GEO_FIELDS, at({ lat: 51.4995, lng: -0.1248 }), within('500m')), false,
    'inside the box the radius prunes with, outside the circle')
})

test('match: a row with no location is in no circle, and that is decidable', function () {
  // The SQL leads with `latCol IS NOT NULL`, so this is false rather than
  // unknown — a row whose coordinate was cleared has to LEAVE the list.
  assert.equal(matchesQuery(GEO_FIELDS, at(null), within('5mi')), false)
})

test('match: near reads the center off a URL, where a coordinate may be text', function () {
  // `toFixed(6)` does not round-trip, so `/query` hands the coordinate back as
  // a string — correctly, with no model in the room. Both halves of a live list
  // read it the same way or they disagree about the same row.
  assert.equal(matchesQuery(GEO_FIELDS, at({ lat: 51.4995, lng: -0.1248 }),
    { site: { near: { lat: '51.507400', lng: '-0.127800', within: '5mi' } } }), true)
})

test('match: what near cannot decide, it does not guess at', function () {
  const undecidable = [
    ['a radius in no unit this side knows', within('5 parsecs')],
    ['a radius that is not there',          within(undefined)],
    ['a center that is not a point',        { site: { near: { lat: 'north', lng: 2, within: '5mi' } } }],
    ['an empty center, which is not 0,0',   { site: { near: { lat: '', lng: '', within: '5mi' } } }],
  ]
  for (const [label, query] of undecidable) {
    assert.equal(matchesQuery(GEO_FIELDS, at({ lat: 51.4995, lng: -0.1248 }), query), null, label)
  }

  // The keys are the MODEL's — `@point(y, x)` is legal — and this side holds no
  // schema, so an unreadable pair is a key-name question rather than a location
  // outside the circle. Guessing `false` here empties the list.
  assert.equal(matchesQuery(GEO_FIELDS, at({ y: 51.4995, x: -0.1248 }), within('5mi')), null)

  // And a `select` that dropped the column answers null for near like anything else.
  assert.equal(matchesQuery(GEO_FIELDS, { id: 1 }, within('5mi')), null)
})

test('match: the two spellings of a stored pair both read', function () {
  // `@point(latitude, longitude)` is as ordinary as `@point(lat, lng)`, and four
  // files of one real application normalized between them by hand.
  assert.equal(matchesQuery(GEO_FIELDS, at({ latitude: 51.4995, longitude: -0.1248 }), within('5mi')), true)
})

test('match: near composes with the filters beside it', function () {
  const q = { status: 'open', site: { near: { ...CENTRE, within: '5mi' } } }
  const row = (status, site) => ({ id: 1, status, site })
  const fields = { ...GEO_FIELDS, status: { type: 'string' } }
  assert.equal(matchesQuery(fields, row('open',   { lat: 51.4995, lng: -0.1248 }), q), true)
  assert.equal(matchesQuery(fields, row('closed', { lat: 51.4995, lng: -0.1248 }), q), false)
  assert.equal(matchesQuery(fields, row('open',   { lat: 55.9533, lng: -3.1883 }), q), false)
})


// SQLite LIKE folds ASCII only, so the server finds no é in CAFÉ.
test('match: operators — case folding is ASCII only, as SQLite LIKE is', function () {
  assert.equal(match(row({ name: 'CAFÉ' }), { name: { $like: 'é' } }), false)
  assert.equal(match(row({ name: 'CAFÉ' }), { name: { $like: 'É' } }), true)
  assert.equal(match(row({ name: 'CAFÉ' }), { name: { $like: 'caf' } }), true)
  assert.equal(match(row({ name: 'café' }), { name: { $start: 'CAF' } }), true)
})


test('match: operators — a scalar operand to hasEvery/hasSome/hasNone is undecidable', function () {
  // FJS-2210: the contract is null (ask the server); an `operand.every` threw instead.
  for (const op of ['hasEvery', 'hasSome', 'hasNone']) {
    assert.equal(match(row(), { tags: { [op]: 'a' } }), null)
  }
})

test('match: compileQuery — reads the query once and grades any number of rows', function () {
  // FJS-3763: a filter over a document is one query and many records; the
  // one-shot form re-read the query, and re-folded its operands, per record.
  let reads = 0
  const query = { $or: [{ get name() { reads++; return { contains: 'AL' } } }, { age: { $gt: '40' } }] }
  const grade = compileQuery(FIELDS, query)
  const rows = [row({ name: 'Alice', age: 1 }), row({ name: 'Bob', age: 41 }), row({ name: 'Bob', age: 3 })]
  assert.deepEqual(rows.map(grade), rows.map(r => matchesQuery(FIELDS, r, query)))
  assert.deepEqual(rows.map(grade), [true, true, false])
  assert.equal(reads, 1 + 3)   // once to compile, then only the one-shot calls above
  assert.equal(grade(null), null)
  assert.equal(compileQuery(FIELDS, null)(null), true)
})

test('match: operators — a { $auth } operand is the caller, which only the server holds', function () {
  // FJS-D1730: compared as an object, `not` answered true for the caller's own row.
  assert.equal(match(row(), { id: { not: { $auth: 'employeeId' } } }), null)
  assert.equal(match(row(), { id: { $auth: 'employeeId' } }), null)
  assert.equal(match(row(), { id: { in: [{ $auth: 'employeeId' }] } }), null)
})


/* ── A number at a String column (FJS-4811) ──────────────────────────────── */

// `name = 100` is `name = '100'` to SQLite: the column's TEXT affinity turns the
// operand to text before anything is compared. Graded against a real client in
// litestone's `in-list.test.ts`, since this kit cannot import one.
test('match: a number operand at a String column is compared as its text', function () {
  const at = (name, where) => match(row({ name }), { name: where })
  assert.equal(at('100', 100), true)
  assert.equal(at('100', [100, 200]), true)
  assert.equal(at('100', { $in: [100] }), true)
  assert.equal(at('100', { $nin: [100] }), false)
  assert.equal(at('100', { $ne: 100 }), false)
  assert.equal(at('100', { equals: 100 }), true)
  assert.equal(at('Abc', { $gt: 0 }), true)
  assert.equal(at('5', { $lt: 100 }), false)
  assert.equal(at('2.5', { $lte: 2.5 }), true)
  assert.equal(at('1', true), true, 'a boolean binds as 0 or 1')
  assert.equal(at(null, { $ne: 100 }), true)
  assert.equal(at(null, { $gt: 0 }), false)
})


test('match: a number SQLite writes differently from JavaScript is undecidable at a String column', function () {
  // 1e21 is `1.0e+21` there, 1/3 has 15 or 17 digits by engine, NaN is NULL.
  for (const n of [1e21, 2 ** 53, 1e-7, 1 / 3, NaN, Infinity]) {
    for (const where of [n, [n], { $in: ['a', n] }, { $nin: [n] }, { $ne: n }, { equals: n }, { $gt: n }, { $lte: n }])
      assert.equal(match(row(), { name: where }), null, `${n} ${JSON.stringify(where)}`)
  }
  assert.equal(match(row({ score: 1e21 }), { score: 1e21 }), true, 'a number column is not affected')
})


/* ── A column that does not compare as plain text (FJS-4885, FJS-4886) ───── */

test('match: a @big column compares as the integer it stores', function () {
  const at = (big, where) => matchesQuery({ big: { type: 'string', 'x-big': true } }, { big }, { big: where })
  for (const v of [10, '10', ' 10 ', '10.0', 10n]) {
    assert.equal(at('10', v), true, `${typeof v} ${v}`)
    assert.equal(at('10', { $in: [v] }), true, `${typeof v} ${v} in a list`)
    assert.equal(at('10', { $ne: v }), false, `${typeof v} ${v} negated`)
  }
  assert.equal(at('10', { $gt: '9' }), true, 'as text 9 is past 10')
  assert.equal(at('9', { $gt: 10 }), false)
  assert.equal(at('10', { $lt: 10.5 }), true)
  assert.equal(at('9007199254740993', '9007199254740992'), false, 'one apart past 2^53')
  assert.equal(at('9007199254740993', { $gt: 2 ** 53 }), true)
  assert.equal(at(null, { $ne: 10 }), true)
  assert.equal(at(null, { $lt: 10 }), false)
  assert.equal(at('10', 'abc'), null, 'the server refuses it, so there is no answer here')
})


test('match: a @collate column folds both sides before it compares', function () {
  const at = (collation, code, where) => matchesQuery({ code: { type: 'string', 'x-collate': collation } }, { code }, { code: where })
  assert.equal(at('nocase', 'Abc', 'abc'), true)
  assert.equal(at('nocase', 'Abc', { $in: ['ABC'] }), true)
  assert.equal(at('nocase', 'Abc', { $ne: 'abc' }), false)
  assert.equal(at('nocase', 'Abc', { $gt: 'a' }), true, 'A sorts before a in BINARY')
  assert.equal(at('nocase', 'É', 'é'), false, 'NOCASE is ASCII only')
  assert.equal(at('rtrim', 'a  ', 'a'), true)
  assert.equal(at('rtrim', ' a', 'a'), false)
  assert.equal(at('rtrim', 'a  ', { $end: 'a' }), false, 'LIKE does not read the collation')
  assert.equal(at('binary', 'Abc', 'abc'), false)
  assert.equal(at('nocase', null, { $ne: 'a' }), true)
})

test('match: a boolean column reads 1 and 0, and nothing orders against null', function () {
  assert.equal(matchesQuery({ b: { type: 'boolean' } }, { b: true }, { b: 1 }), true)
  assert.equal(matchesQuery({ b: { type: 'boolean' } }, { b: true }, { b: 0 }), false)
  ;['gt', 'gte', 'lt', 'lte'].forEach(function (op) {
    assert.equal(matchesQuery({ n: { type: 'number' } }, { n: 5 }, { n: { [op]: null } }), false, op)
  })
})
