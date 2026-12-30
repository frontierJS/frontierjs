/*
 * directives.spec.js
 *
 * The property is agreement, as it is for inflect: two boundaries read the `$`
 * convention — Junction's bridge and Sierra's router — and a directive one of
 * them does not know about does not fail, it becomes a filter on a column that
 * does not exist. So the cases here are the shapes each caller actually hands
 * in: strings from an HTTP query, already-coerced values from a URL parser.
 */

import {
  DIRECTIVE_PARAMS, DIRECTIVE_SCHEMAS, TRANSPORT_PARAMS, RESERVED_PARAMS, COMBINATORS,
  parseDirectives, directiveParams, splitParams, unknownDirectives, invalidDirectives, listedDirectives, transportFlags,
  orderByPair, orderByValue, resolveCallerTokens,
} from '../../src/directives/directives.js'
import * as directivesKit from '../../src/directives/directives.js'
import { parseQueryString, encodeQueryString, normalizeOrderBy, normalizeSelect, parsePopulate } from '../../src/query/query.js'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/* ── The table ─────────────────────────────────────────────────────── */

test('directives: reserved is both kinds, and nothing else', function () {
  assert.equal(RESERVED_PARAMS.size, DIRECTIVE_PARAMS.length + TRANSPORT_PARAMS.length)
  DIRECTIVE_PARAMS.forEach(k => assert.ok(RESERVED_PARAMS.has(k), k + ' is reserved'))
  TRANSPORT_PARAMS.forEach(k => assert.ok(RESERVED_PARAMS.has(k), k + ' is reserved'))
  assert.ok(!RESERVED_PARAMS.has('status'))
})

test('directives: every reserved key starts with $', function () {
  // The `$` IS the rule. A reserved key without one would strip a real column.
  for (const k of RESERVED_PARAMS) assert.equal(k[0], '$')
})

test('directives: every directive carries a value schema, keyed by its bare name', function () {
  // A describer — an agent's tool schema, a command line's flags — reads this
  // rather than the parser, so a row without one arrives untyped and nothing
  // downstream can tell an omission from a directive that takes anything.
  assert.deepEqual(Object.keys(DIRECTIVE_SCHEMAS), DIRECTIVE_PARAMS.map(p => p.slice(1)))
  for (const [name, schema] of Object.entries(DIRECTIVE_SCHEMAS)) {
    assert.ok(schema && typeof schema === 'object', name + ' has a schema')
  }
  assert.equal(DIRECTIVE_SCHEMAS.limit.type, 'integer')
  assert.equal(DIRECTIVE_SCHEMAS.withDeleted.type, 'boolean')
  assert.equal(DIRECTIVE_SCHEMAS.after.type, 'string')
})

/* ── Reading ───────────────────────────────────────────────────────── */

test('directives: strings, as an HTTP query string delivers them', function () {
  const d = parseDirectives({ $limit: '20', $offset: '40', $orderBy: '-createdAt' })
  assert.deepEqual(d, { limit: 20, offset: 40, orderBy: '-createdAt' })
})

test('directives: already-coerced values, as a URL parser delivers them', function () {
  const d = parseDirectives({ $limit: 20, $withDeleted: true })
  assert.deepEqual(d, { limit: 20, withDeleted: true })
})

test('directives: absent stays absent — nothing asked is not the defaults', function () {
  assert.deepEqual(parseDirectives({}), {})
  assert.deepEqual(parseDirectives({ status: 'active' }), {})
  assert.deepEqual(parseDirectives(null), {})
})

test('directives: a limit of 0 survives — it is count-only, not missing', function () {
  assert.deepEqual(parseDirectives({ $limit: '0' }), { limit: 0 })
})

test('directives: a count is decimal digits; anything else is dropped and reported, not read as a number', function () {
  assert.deepEqual(parseDirectives({ $limit: 'lots' }), {})
  for (const v of [true, [], '0x10', '1e2', '-5', ' 5', 'lots', Infinity]) {
    assert.deepEqual(parseDirectives({ $limit: v, $offset: v }), {}, String(v))
    assert.deepEqual(invalidDirectives({ $limit: v }), ['$limit'], String(v))
  }
  assert.deepEqual(invalidDirectives({ $limit: '', $offset: null }), [], 'empty and null are not asked')
})

test('directives: the truthy spellings a URL can carry', function () {
  assert.equal(parseDirectives({ $withDeleted: 'true' }).withDeleted, true)
  assert.equal(parseDirectives({ $withDeleted: '1' }).withDeleted, true)
  assert.equal(parseDirectives({ $withDeleted: 'false' }).withDeleted, false)
  assert.equal(parseDirectives({ $onlyDeleted: '0' }).onlyDeleted, false)
})

test('directives: a flag reads the typed value parseQueryString hands it', function () {
  const { $withDeleted, $onlyDeleted } = parseQueryString('$withDeleted=1&$onlyDeleted=0')
  assert.equal(parseDirectives({ $withDeleted }).withDeleted, true)
  assert.equal(parseDirectives({ $onlyDeleted }).onlyDeleted, false)
})

test('directives: an empty $search is not a search', function () {
  assert.deepEqual(parseDirectives({ $search: '' }), {})
  assert.deepEqual(parseDirectives({ $search: 'acme' }), { search: 'acme' })
})

// FJS-2333: the wire reads a bare `?$search=603` as the number 603.
test('directives: a $search the wire typed as a number or flag is searched as its text', function () {
  assert.deepEqual(parseDirectives(parseQueryString('$search=603')), { search: '603' })
  assert.deepEqual(parseDirectives(parseQueryString('$search=true')), { search: 'true' })
  assert.deepEqual(parseDirectives(parseQueryString('$search=0603')), { search: '0603' })
  assert.deepEqual(parseDirectives({ $search: null }), {})
})

// FJS-2461: every text directive reads the raw text, not the wire's typed value.
test('directives: $after and $asOf the wire typed as a number are read as their text', function () {
  assert.deepEqual(parseDirectives(parseQueryString('$after=123')), { after: '123' })
  assert.deepEqual(parseDirectives(parseQueryString('$asOf=20260101')), { asOf: '20260101' })
  assert.deepEqual(parseDirectives({ $after: null, $asOf: Infinity }), {})
})

/* ── Splitting ─────────────────────────────────────────────────────── */

test('directives: one bag becomes the two things it carried', function () {
  const { query, directives } = splitParams({
    status: 'active', tier: 3, $limit: '20', $orderBy: 'name',
  })
  assert.deepEqual(query, { status: 'active', tier: 3 })
  assert.deepEqual(directives, { limit: 20, orderBy: 'name' })
})

test('directives: no half ever contains a $', function () {
  // A directive left among the filters is a WHERE clause on a column nobody
  // declared, reported three layers away as a filter typo.
  const { query } = splitParams({ $limit: '20', $first: '1', $wrap: 'false', a: 1 })
  assert.deepEqual(Object.keys(query), ['a'])
})

test('directives: a transport param is stripped and has no structured form', function () {
  const { query, directives } = splitParams({ $first: 'true' })
  assert.deepEqual(query, {})
  assert.deepEqual(directives, {})
})

test('directives: nothing in, empties out', function () {
  assert.deepEqual(splitParams(undefined), { query: {}, directives: {}, flags: {}, unknown: [], listed: [], invalid: [] })
})

test('directives: the split carries every report a boundary refuses by', function () {
  const params = { $limit: [5, 6], $withDeleted: 'yes', $wrap: 'no', $first: 1, $limitt: '2', status: 'x' }
  const { query, flags, unknown, listed, invalid } = splitParams(params)
  assert.deepEqual(query, { status: 'x' })
  assert.deepEqual(flags, { first: true })
  assert.deepEqual(unknown, unknownDirectives(params))
  assert.deepEqual(listed, listedDirectives(params))
  assert.deepEqual(invalid, [...invalidDirectives(params), ...transportFlags(params).invalid])
})

/* ── The table is the definition ───────────────────────────────────── */

test('directives: every name in the table parses to its own structured field', function () {
  // The three lists were hand-written and could disagree — which is how
  // @@hasTemplates got a Data-realm feature with no wire name at all
  // (FJS-306). One table means a name that exists parses, always.
  for (const param of DIRECTIVE_PARAMS) {
    const d = parseDirectives({ [param]: '1' })
    assert.equal(Object.keys(d).length, 1, param + ' parses to exactly one field')
    assert.equal('$' + Object.keys(d)[0], param, param + ' keeps its own name')
  }
})

test('directives: the template pair reads like the deleted pair', function () {
  assert.equal(parseDirectives({ $onlyTemplates: 'true' }).onlyTemplates, true)
  assert.equal(parseDirectives({ $withTemplates: true }).withTemplates, true)
  assert.equal(parseDirectives({ $onlyTemplates: 'false' }).onlyTemplates, false)
  assert.equal(parseDirectives({ $total: 'false' }).total, false)
  assert.equal('total' in parseDirectives({}), false)
  assert.deepEqual(splitParams({ $total: 'false', name: 'x' }).query, { name: 'x' })
  // …and it is a directive, so it never lands among the filters.
  assert.deepEqual(splitParams({ $onlyTemplates: 'true', name: 'x' }).query, { name: 'x' })
})

// ─── Invariant 10 ─────────────────────────────────────────────────────────────

test('directives: no $-prefixed key survives into the filters', function () {
  // The set of KNOWN directives is not the test — those were always removed,
  // which is why nothing failed. What leaked was every other `$` name, each
  // becoming a WHERE on a column that cannot exist (FJS-988).
  for (const key of ['$nope', '$$limit', '$limitt', '$', '$__proto__']) {
    const { query, directives } = splitParams({ [key]: '1', keep: '2' })
    assert.equal(query[key], undefined, `${key} reached the filters`)
    assert.deepEqual(Object.keys(query), ['keep'])
    assert.equal(Object.keys(directives).length, 0)
  }
  // Controls: a recognized directive still parses, and an ordinary filter is
  // untouched — a split that dropped everything would pass the rows above.
  const r = splitParams({ $limit: '10', status: 'open' })
  assert.deepEqual(r.query, { status: 'open' })
  assert.equal(r.directives.limit, 10)
})

test('directives: a filter named __proto__ survives to the Data boundary', function () {
  // A WS frame's query bag is JSON.parse'd, so `__proto__` arrives as an OWN
  // key. Assignment dropped it AND replaced the filters object's prototype, so
  // `ctx.query` read one way through Object.keys and another through a property
  // access. Carrying it is what lets the boundary refuse it BY NAME, the way it
  // already refuses any other undeclared column (`FJS-996`).
  const frame = JSON.parse('{"__proto__":{"userId":"victim"},"name":"ok","$limit":"5"}')
  const { query, directives } = splitParams(frame)

  assert.deepEqual(Object.keys(query), ['__proto__', 'name'])
  assert.equal(JSON.stringify(query), '{"__proto__":{"userId":"victim"},"name":"ok"}')
  // The object reads the same way whichever way it is read.
  assert.equal(query.userId, undefined)
  assert.equal('userId' in query, false)
  // And the `$` half is still stripped, or this row would pass with the split
  // removed altogether.
  assert.equal(directives.limit, 5)
  assert.equal(query.$limit, undefined)
})

test('directives: the unknown $ names are reported, and the list is THIS table', function () {
  // The kit reports and the boundary refuses — a pure function cannot refuse a
  // request, and the list a refusal names has to be derived from the same table
  // `splitParams` strips by, or it goes stale on the next directive added
  // (`FJS-D237`).
  assert.deepEqual(unknownDirectives({ $limit: '1', $limitt: '2', status: 'x' }), ['$limitt'])
  assert.deepEqual(unknownDirectives({ $offest: '1', $nope: '2' }), ['$offest', '$nope'],
    'every unknown, in arrival order — a refusal naming only the first is two round trips')

  // Controls. A reporter that answered every `$` key would satisfy the rows
  // above and refuse every paginated call in the repo.
  assert.deepEqual(unknownDirectives({ $limit: '1', $orderBy: 'name' }), [])
  assert.deepEqual(unknownDirectives({ $first: '1', $wrap: '1' }), [],
    'a transport param is a name the wire knows, though it is not a directive')
  assert.deepEqual(unknownDirectives({ status: 'x', 'pri$ce': '5' }), [],
    'the PREFIX is the rule, not the character')

  // Every name the table holds is known to the reporter, both ways round.
  for (const name of RESERVED_PARAMS) {
    assert.deepEqual(unknownDirectives({ [name]: '1' }), [], `${name} is known`)
  }
  assert.deepEqual(unknownDirectives(null), [])
})

/* ── Writing ───────────────────────────────────────────────────────── */

test('directives: every name written is a name this table strips', function () {
  // The property that makes the two halves one table. Junction's client held a
  // hand-written copy of the write list and named itself the one table in its
  // own comment; a name emitted there and absent here lands in the WHERE clause
  // as a column nobody declared, three layers from the cause (`FJS-988`).
  const every = {
    limit: 1, offset: 2, after: 'cur', total: false, orderBy: { name: 'asc' },
    select: ['a', 'b'], populate: ['c'], count: { d: { where: { x: 1 } } }, search: 'wid',
    withDeleted: true, onlyDeleted: false,
    withTemplates: true, onlyTemplates: false,
    asOf: '2026-06-01T00:00:00.000Z', withExpired: true, onlyExpired: false,
    scope: ['active'], recursive: { direction: 'ancestors' }, can: true,
  }
  const params = directiveParams(every)

  assert.deepEqual(Object.keys(params).sort(), [...DIRECTIVE_PARAMS].sort(),
    'every row of the table is written, and nothing else is')
  for (const k of Object.keys(params)) assert.ok(RESERVED_PARAMS.has(k), k + ' is stripped')
  assert.deepEqual(splitParams(params).query, {},
    'so nothing it writes survives as a filter')
})

test('directives: a structure travels AS a structure', function () {
  // `encodeQueryString` and the transport's parser are inverses by construction
  // (`FJS-D125`). A JSON string here is not one: the reader takes `$orderBy`
  // as-is, so `[{"sortOrder":"asc"}]` arrived as text, was split on commas and
  // refused as a column name — every non-string orderBy was a 400 (`FJS-962`).
  const p = directiveParams({ orderBy: [{ total: 'desc' }] })
  assert.deepEqual(p.$orderBy, [{ total: 'desc' }])
  assert.ok(typeof p.$orderBy !== 'string')
})

test('directives: the two rows that do not travel as themselves', function () {
  // A list of field names is comma-joined, because the READER takes $select
  // as-is. The control beside it is every other row, which passes through — a
  // writer that joined everything would turn an orderBy object into text.
  const p = directiveParams({ select: ['id', 'name'], populate: ['lines'], search: 'a,b' })
  assert.equal(p.$select, 'id,name')
  assert.equal(p.$populate, 'lines')
  assert.equal(p.$search, 'a,b', 'a comma in a VALUE is not a list')
})

test('directives: the window is a VALUE, and the flags are sugar over it', function () {
  // The one member of the opt-back-in family whose value is not a flag. Four
  // booleans came before it and a fifth would have been the cheap read of
  // expiry; a value cannot be retrofitted onto a flag afterwards, so
  // `asOf` is what the family is built around and `withExpired` is sugar.
  const d = parseDirectives({ $asOf: '2026-06-01T00:00:00.000Z', $withExpired: 'true' })
  assert.equal(d.asOf, '2026-06-01T00:00:00.000Z')
  assert.equal(d.withExpired, true)
  assert.ok(typeof d.asOf === 'string', 'read as text, never coerced to a flag')

  // A day is as legal as an instant, and this kit does not choose between them:
  // a window is over instants or over days per MODEL, and the kit has no schema
  // to ask. The Data boundary refuses an unparseable one by name.
  assert.equal(parseDirectives({ $asOf: '2026-06-01' }).asOf, '2026-06-01')
  assert.equal(parseDirectives({ $asOf: 'not-a-time' }).asOf, 'not-a-time',
    'passed through — grading it here would be a second answer with no schema behind it')

  // Absent stays absent, so an unstated window is *now* at the boundary rather
  // than an explicit ask for it.
  assert.equal(parseDirectives({ $limit: '5' }).asOf, undefined)
  assert.equal(parseDirectives({ $asOf: '' }).asOf, undefined)

  // And it round-trips, which is the property the family is one table for.
  assert.deepEqual(directiveParams(d), { $asOf: '2026-06-01T00:00:00.000Z', $withExpired: true })
})

test('directives: absent stays absent, on the way out too', function () {
  // `parseDirectives`' rule in the other direction. A writer that emitted the
  // defaults would turn *no opinion* into an explicit ask on every call.
  assert.deepEqual(directiveParams({}), {})
  assert.deepEqual(directiveParams(null), {})
  assert.deepEqual(directiveParams({ limit: undefined, orderBy: null }), {})
  assert.deepEqual(directiveParams({ limit: 0 }), { $limit: 0 },
    'a limit of 0 is count-only, not missing')
  assert.deepEqual(directiveParams({ onlyDeleted: false }), { $onlyDeleted: false },
    'and false is an answer, which is why the test is null-ish and not truthy')
})

test('directives: a URL round-trips', function () {
  // What a page does: read the directives off a URL, hand them to a component
  // that speaks `$`, take the next query back. A row that survives one
  // direction and not the other loses a person their sort when they type in a
  // filter box, which nothing anywhere reports.
  const url = { $limit: '20', $offset: '40', $orderBy: '-total', $search: 'wid', $withDeleted: 'true' }
  const back = directiveParams(parseDirectives(url))
  assert.deepEqual(parseDirectives(back), parseDirectives(url))
  assert.equal(back.$limit, 20, 'and it comes back TYPED, having been parsed once')
})

/* ── The orderBy pair ──────────────────────────────────────────────── */

test('directives: the pair reads every shape the table admits', function () {
  assert.deepEqual(orderByPair('-name'),         { key: 'name', dir: 'desc' })
  assert.deepEqual(orderByPair('name'),          { key: 'name', dir: 'asc'  })
  assert.deepEqual(orderByPair({ name: 'desc' }), { key: 'name', dir: 'desc' })
  assert.deepEqual(orderByPair([{ name: 'desc' }, { id: 'asc' }]), { key: 'name', dir: 'desc' },
    'the FIRST ordering, because a header marks one column')
  assert.deepEqual(orderByPair(['-name', 'id']), { key: 'name', dir: 'desc' })
})

test('directives: nothing sorted is an empty KEY, not a direction', function () {
  // A caller marking a header tests the key. Answering `{key:'', dir:'asc'}`
  // for *unsorted* and for *ascending by nothing* alike is what lets one test
  // cover both, and there is no third state to confuse it with.
  for (const v of [undefined, null, '', {}, []]) {
    assert.deepEqual(orderByPair(v), { key: '', dir: 'asc' }, JSON.stringify(v))
  }
})

test('directives: the pair is read off a REAL url, which is where it broke', function () {
  // The crossing, and the only shape that could see FJS-1077: `/query` decides
  // what bracket notation MEANS and `/directives` decides what is a directive,
  // so a hand-built object grades neither. Each row is the URL somebody types.
  const pairFor = (qs) => orderByPair(parseDirectives(parseQueryString(qs)).orderBy)

  assert.deepEqual(pairFor('$orderBy=-name'),          { key: 'name', dir: 'desc' })
  assert.deepEqual(pairFor('$orderBy[name]=desc'),     { key: 'name', dir: 'desc' },
    'the shape that THREW: three pages assumed a string and called .replace on it')
  assert.deepEqual(pairFor('$orderBy[]=-name'),        { key: 'name', dir: 'desc' },
    'the append spelling is the array, and it descends to the column')
  // `k[0]` is the first element, the spelling the encoder writes for an
  // ordering list (FJS-2628), so the header marks the column the boundary
  // sorts by (FJS-2465).
  assert.deepEqual(pairFor('$orderBy[0][name]=desc'),  { key: 'name', dir: 'desc' })
  assert.deepEqual(pairFor('$orderBy[0]=-name'),       { key: 'name', dir: 'desc' })
})

test('directives: a distance ordering marks the point column, not a coordinate', function () {
  // The value under a point field is an ARGUMENT, not another ordering, and the
  // descent that reaches `{name:'desc'}` through an array wrapper walks straight
  // past it to `lat` — a column no table has, so the header that IS sorted shows
  // nothing and never reverses. FJS-1077's shape on a value the wire now carries
  // (`FJS-D323`).
  const pairFor = (qs) => orderByPair(parseDirectives(parseQueryString(qs)).orderBy)

  assert.deepEqual(pairFor('$orderBy[site][near][lat]=51.5074&$orderBy[site][near][lng]=-0.1278'),
    { key: 'site', dir: 'asc' })
  assert.deepEqual(orderByPair({ site: { near: { lat: 0, lng: 0 }, dir: 'desc' } }),
    { key: 'site', dir: 'desc' }, 'furthest first is still the same column')
  assert.deepEqual(orderByPair([{ site: { near: { lat: 0, lng: 0 } } }, { id: 'asc' }]),
    { key: 'site', dir: 'asc' }, 'and it is reached through the array wrapper like any other')
})

test('directives: a numeric key is only residue when the value is not a direction', function () {
  // The ambiguity is real and is decided on the value. `{'0':'desc'}` is a
  // column named 0 sorted descending — absurd, and still better than descending
  // INTO 'desc' and reporting a column by that name.
  assert.deepEqual(orderByPair({ 0: 'desc' }),   { key: '0', dir: 'desc' })
  assert.deepEqual(orderByPair(['desc']),        { key: '0', dir: 'desc' })
  assert.deepEqual(orderByPair(['-name']),       { key: 'name', dir: 'desc' })
})

test('directives: a missing direction is ascending, not unsorted', function () {
  // `?$orderBy[name]=` — the column is named and the direction is not. Losing
  // the key here would unmark a header the URL plainly sorts by.
  assert.deepEqual(orderByPair({ name: '' }), { key: 'name', dir: 'asc' })
  assert.deepEqual(orderByPair({ name: 'DESC' }), { key: 'name', dir: 'desc' },
    'and the direction is read the way a marker reads it, not the way a parser would')
})

test('directives: the pair round-trips through the value a page writes back', function () {
  // Two pages wrote the next sort in two shapes for one click. `orderByValue`
  // is the one spelling, and this is the assertion that it is `orderByPair`'s
  // inverse rather than merely a second opinion.
  for (const [key, dir] of [['name', 'asc'], ['total', 'desc'], ['createdAt', 'desc']]) {
    assert.deepEqual(orderByPair(orderByValue(key, dir)), { key, dir })
  }
  assert.equal(orderByValue(''), undefined,
    'an empty key removes the directive rather than ordering by nothing')
  assert.deepEqual(directiveParams({ orderBy: orderByValue('total', 'desc') }), { $orderBy: '-total' },
    'and what it writes is what the table carries')
})

test('directives: $first and $wrap are flags with one grammar, and a value outside it is reported', function () {
  // JS truthiness made 'no' and 0 true and a bare flag false (`FJS-2467`).
  assert.deepEqual(transportFlags({ $first: 1, $wrap: 'false' }), { first: true, wrap: false, invalid: [] })
  assert.deepEqual(transportFlags({ $first: '', $wrap: 0 }), { first: true, wrap: false, invalid: [] },
    'a bare flag is true and the number 0 is false')
  assert.deepEqual(transportFlags({ $first: 'no', $wrap: 'yes' }), { invalid: ['$first', '$wrap'] },
    'neither is guessed at: both are named')
  assert.deepEqual(transportFlags({ status: 'x' }), { invalid: [] })
  assert.deepEqual(transportFlags(null), { invalid: [] })
})

test('directives: a single-valued directive given a list is reported; a list-valued one is not', function () {
  assert.deepEqual(listedDirectives({ $limit: [5, 6], $withDeleted: [1], $first: [true], $search: ['a'], status: ['x', 'y'] }),
    ['$limit', '$search', '$withDeleted', '$first'], 'table order, then the transport flags; a filter list is not a directive')
  assert.deepEqual(listedDirectives({ $select: ['a', 'b'], $populate: ['c'], $orderBy: [{ name: 'asc' }], $limit: 5 }), [],
    'select, populate and orderBy are lists by nature')
  assert.deepEqual(listedDirectives({ $scope: ['a', 'b'] }), [], 'scope is a list of names')
  assert.deepEqual(listedDirectives(null), [])
})

test('directives: a flag directive outside the flag grammar is reported, not read as false', function () {
  assert.deepEqual(invalidDirectives({ $withDeleted: 'yes', $onlyDeleted: 'on', $withExpired: 2 }),
    ['$withDeleted', '$onlyDeleted', '$withExpired'])
  assert.deepEqual(invalidDirectives({ $withDeleted: '1', $onlyDeleted: 0, $withTemplates: 'false', $onlyTemplates: true, $withExpired: '' }), [],
    'every spelling transportFlags admits is admitted here')
  assert.deepEqual(invalidDirectives({ $limit: 5, $offset: '0', status: 'yes' }), [], 'a filter is not graded, and a count is')
  assert.deepEqual(invalidDirectives(null), [])
  assert.deepEqual(parseDirectives({ $withDeleted: 'yes' }), {}, 'a reader without a boundary drops it rather than guessing false')
  assert.equal(parseDirectives({ $withDeleted: '' }).withDeleted, true, 'a bare flag is true, as for $first')
})

test('directives: $scope is a list of names — one name is a list of one (FJS-2561)', function () {
  assert.deepEqual(parseDirectives({ $scope: 'active' }), { scope: ['active'] })
  assert.deepEqual(parseDirectives(parseQueryString('$scope[]=a&$scope[]=b')), { scope: ['a', 'b'] })
  assert.deepEqual(parseDirectives({ $scope: '' }), {}, 'an empty value is not asked, as $search= is')
  // Not dropped: an unnarrowed list answered 200 is the defect. The Data
  // boundary holds the declared names and refuses a number by name.
  assert.deepEqual(parseDirectives({ $scope: 5 }), { scope: [5] })
  const scoped = splitParams({ $scope: ['a'], kind: 'x' })
  assert.deepEqual([scoped.query, scoped.directives], [{ kind: 'x' }, { scope: ['a'] }])
  assert.deepEqual(directiveParams({ scope: ['a'] }), { $scope: ['a'] })
})

test('directives: $recursive travels as a structure and the kit does not grade its keys (FJS-D1098)', function () {
  const read = parseDirectives(parseQueryString('$recursive[direction]=ancestors&$recursive[maxDepth]=3&$recursive[nested]=true'))
  assert.deepEqual(read, { recursive: { direction: 'ancestors', maxDepth: 3, nested: true } })
  assert.deepEqual(parseDirectives({ $recursive: true }), { recursive: true })
  assert.deepEqual(directiveParams({ recursive: { direction: 'ancestors' } }), { $recursive: { direction: 'ancestors' } })
  assert.deepEqual(unknownDirectives({ $recursive: true }), [])
  assert.deepEqual(parseDirectives({ $recursive: { depth: 2 } }), { recursive: { depth: 2 } }, 'the Data boundary refuses a key it does not hold')
})

// ─── Combinators (FJS-D910, FJS-2213) ─────────────────────────────────────────

test('directives: $or/$and/$not are filters written with a $, not directives', function () {
  assert.deepEqual([...COMBINATORS], ['$or', '$and', '$not'])
  for (const key of COMBINATORS) assert.ok(!RESERVED_PARAMS.has(key), key + ' is a filter, not reserved')
  const params = { $or: [{ name: 'a' }], $and: [{ x: 1 }], $not: { y: 2 }, $nope: '1', keep: '2' }
  assert.deepEqual(unknownDirectives(params), ['$nope'])
  const { query, directives } = splitParams(params)
  assert.deepEqual(query, { $or: [{ name: 'a' }], $and: [{ x: 1 }], $not: { y: 2 }, keep: '2' })
  assert.equal(Object.keys(directives).length, 0)
})

test('directives: a URL spelling of $or reaches the filters whole', function () {
  const { query } = splitParams(parseQueryString('$or[][name]=a&$not[name]=b'))
  assert.deepEqual(unknownDirectives(parseQueryString('$or[][name]=a&$not[name]=b')), [])
  assert.deepEqual(query.$not, { name: 'b' })
  assert.ok(Array.isArray(query.$or))
})

// ─── $count (FJS-D945) ────────────────────────────────────────────────────────

test('directives: $count reads names, JSON text and a structure to one shape', function () {
  const where = { day: { $gte: '2026-02-01' } }
  assert.deepEqual(parseDirectives({ $count: 'surveys, notes' }).count, { surveys: true, notes: true })
  assert.deepEqual(parseDirectives({ $count: ['surveys', 'notes'] }).count, { surveys: true, notes: true })
  assert.deepEqual(parseDirectives({ $count: JSON.stringify({ surveys: { where } }) }).count, { surveys: { where } })
  // `$count[surveys]=1` and `$count[surveys][where][…]=…` off the query string.
  assert.deepEqual(parseDirectives({ $count: { surveys: 1, notes: { where } } }).count, { surveys: true, notes: { where } })
  assert.deepEqual(listedDirectives({ $count: ['a', 'b'] }), [], 'a repeated $count is a list of names')
})

test('directives: a $count outside its grammar is reported, never read as every row', function () {
  for (const bad of ['{"surveys":', '{"surveys":{"limit":2}}', '{"surveys":7}', '{"surveys":{"where":[1]}}', '{}', ',', 7]) {
    assert.equal(parseDirectives({ $count: bad }).count, undefined, String(bad))
    assert.deepEqual(invalidDirectives({ $count: bad }), ['$count'], String(bad))
  }
  const own = parseDirectives({ $count: '{"__proto__":{"where":{"a":1}}}' }).count
  assert.equal(Object.getPrototypeOf(own), Object.prototype, 'JSON text cannot set the prototype')
})

test('directives: $count round-trips through the write half', function () {
  const where = { day: { $lt: '2026-02-01' } }
  assert.equal(directiveParams({ count: { surveys: true, notes: true } }).$count, 'surveys,notes')
  assert.equal(directiveParams({ count: ['surveys'] }).$count, 'surveys')
  const filtered = { surveys: { where }, notes: true }
  assert.deepEqual(parseDirectives(directiveParams({ count: filtered })).count, filtered)
})

/* ── The caller as a filter value (FJS-D1730) ──────────────────────── */

test('directives: { $auth } is the claim, under an operator, in $or and in a list', function () {
  const { resolveCallerTokens, CALLER_TOKEN } = directivesKit
  assert.equal(CALLER_TOKEN, '$auth')
  const q = parseQueryString('$or[0][status]=submitted&$or[0][submittedById][not][$auth]=employeeId&ownerId[in][0][$auth]=id')
  const out = resolveCallerTokens(q, { id: 'u1', employeeId: 4 })
  assert.deepEqual(out.query, { $or: [{ status: 'submitted', submittedById: { not: 4 } }], ownerId: { in: ['u1'] } })
  assert.deepEqual([out.found, out.unknown, out.malformed], [true, [], []])
  assert.ok(q.$or[0].submittedById.not.$auth, 'the bag handed in is not changed')
})

test('directives: { $auth } a caller does not hold, or not one name alone, is reported', function () {
  const { resolveCallerTokens } = directivesKit
  assert.deepEqual(resolveCallerTokens({ a: { $auth: 'siteId' } }, { id: 'u1' }).unknown, ['siteId'])
  assert.deepEqual(resolveCallerTokens({ a: { $auth: 'employeeId' } }, { employeeId: null }).unknown, ['employeeId'])
  assert.deepEqual(resolveCallerTokens({ a: { $auth: 'x' } }, { x: { gt: 1 } }).unknown, ['x'], 'an object claim would read as operators')
  assert.deepEqual(resolveCallerTokens({ a: { $auth: 'id' } }, null).unknown, ['id'])
  assert.equal(resolveCallerTokens({ a: { $auth: 'id', b: 1 } }, { id: 1 }).malformed.length, 1)
  assert.equal(resolveCallerTokens({ a: { $auth: ['id'] } }, { id: 1 }).malformed.length, 1)
  assert.equal(resolveCallerTokens({ a: { $auth: 'toString' } }, {}).unknown[0], 'toString', 'an inherited name is not a claim')
})

test('directives: a bag with no { $auth } comes back as itself', function () {
  const { resolveCallerTokens } = directivesKit
  const q = { status: 'auth', note: '$auth' }
  const out = resolveCallerTokens(q, { id: 1 })
  assert.equal(out.query, q)
  assert.equal(out.found, false)
})

/* ── The vectors ───────────────────────────────────────────────────── */
/*
 * `spec/directives/vectors.json` holds the cases every reader of the `$`
 * convention is graded against (`FJS-D2528`); junction's bridge reads the same
 * file. This is the kit's half: the split, the value grammars, and the reports
 * a boundary refuses on. A `needs: window` case is a refusal only a host that
 * declared a page size can make, so the kit is asked the opposite — that it
 * passes the value on and reports nothing.
 */

const VECTORS = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'spec', 'directives', 'vectors.json'), 'utf8'))

// Key order is not part of the answer: a bag is a map.
const canon = (v) =>
  Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
  : v

// The vectors' populate list → the include tree this kit's reader answers.
// Written out rather than run through `parsePopulate`, which is what is graded.
const includeOf = (list) => {
  const tree = {}
  for (const { relation, select } of list) {
    const path = relation.split('.')
    let level = tree
    path.slice(0, -1).forEach((hop) => { level = (level[hop] ??= {}).include ??= {} })
    level[path.at(-1)] = select ? { select: Object.fromEntries(select.map((f) => [f, true])) } : true
  }
  return tree
}

// The three shapes the table carries untouched, in the vectors' list forms.
const listForms = (d) => ({
  ...d,
  ...('orderBy' in d  && { orderBy:  normalizeOrderBy(d.orderBy) }),
  ...('select' in d   && { select:   Object.keys(normalizeSelect(d.select)) }),
  ...('populate' in d && { populate: parsePopulate(d.populate) }),
})

const expected = (split) => canon({
  query:      split.query,
  directives: { ...split.directives, ...(split.directives.populate && { populate: includeOf(split.directives.populate) }) },
  flags:      split.flags ?? {},
})

// What the kit answers for one case: the split, or the names a request
// boundary refuses — a list, then a malformed value, then an unknown name,
// which is the order junction's bridge asks in.
function answerOf(c) {
  const s = splitParams(c.bag ?? parseQueryString(c.input))
  if (c.surface !== 'url') {
    const refused = [s.listed, s.invalid, s.unknown].find((names) => names.length)
    if (refused) return { refuse: [...refused] }
  }
  try {
    return { split: canon({ query: s.query, directives: listForms(s.directives), flags: s.flags }) }
  } catch (e) {
    if (Array.isArray(e?.errors)) return { refuse: e.errors.map((issue) => issue.parameter) }
    throw e
  }
}

test('directive vectors: the file says how many cases it holds, and each is one kind', function () {
  assert.equal(VECTORS.cases.length, VECTORS.count, 'a vector file that loads fewer cases than it names passes')
  assert.equal(new Set(VECTORS.cases.map((c) => c.id)).size, VECTORS.count, 'ids are unique')
  for (const c of VECTORS.cases) {
    assert.equal(['split', 'refuse', 'params'].filter((k) => k in c).length, 1, c.id + ' answers one way')
    assert.equal(['input', 'bag', 'write'].filter((k) => k in c).length, 1, c.id + ' asks one way')
  }
  const refusals = VECTORS.cases.filter((c) => c.refuse)
  assert.ok(refusals.length >= 30, 'the negative controls are what make a passing run mean anything')
})

test('directive vectors: this table holds every core row, and the combinators are the vectors\' three', function () {
  for (const name of [...VECTORS.core, ...VECTORS.transport]) assert.ok(RESERVED_PARAMS.has(name), name + ' is declared')
  assert.deepEqual([...COMBINATORS].sort(), VECTORS.combinators)
})

for (const c of VECTORS.cases) {
  test('directive vector: ' + c.id, function () {
    if (c.write) {
      const params = directiveParams(c.write)
      assert.deepEqual(canon(params), canon(c.params), c.why)
      // The write direction is the read direction's inverse over a real URL.
      const back = listForms(parseDirectives(parseQueryString(encodeQueryString(params))))
      const asked = Object.fromEntries(Object.entries(c.write).filter(([, v]) => v !== null))
      assert.deepEqual(canon(back), canon(asked), c.id + ' round-trips')
      return
    }
    const got = answerOf(c)
    if (c.needs === 'window') {
      assert.ok(got.split, c.id + ': the kit has no window, so it reports nothing and passes the value on')
      return
    }
    if (c.refuse) assert.deepEqual(got.refuse, c.refuse.errors.map((e) => e.parameter), c.why)
    else assert.deepEqual(got.split, expected(c.split), c.why)
  })
}

test('directives: a Date filter survives beside a caller token', function () {
  const at = new Date(0)
  assert.deepEqual(resolveCallerTokens({ at: { $gte: at }, o: { $auth: 'id' } }, { id: 1 }).query, { at: { $gte: at }, o: 1 })
})

test('directives: orderByPair names the column of a nulls placement and of a comma list', function () {
  assert.deepEqual(orderByPair({ name: { dir: 'desc', nulls: 'last' } }), { key: 'name', dir: 'desc' })
  assert.deepEqual(orderByPair('-a,b'), { key: 'a', dir: 'desc' })
})
