/*
 * json.spec.js
 *
 * Two properties are under test and everything else serves them.
 *
 *   1. A write never touches the document it was handed, and never loses key
 *      order. Both halves were bugs in the tree this kit replaces: an in-place
 *      rename sent the field to the end of the object, and an in-place removal
 *      found its target by value identity.
 *   2. A path identifies exactly one node. A viewer keyed by a colliding path
 *      shows one row where there are two, and toggles both at once.
 */

import {
  MAX_DEPTH, exceedsDepth, accessorPath, arrayKind, classify, coerceLike, convertTo, diffDocs, expandToDepth, format, getIn,
  insertIn, isContainer, jsonPointer, keepUnchanged, markRuns, mergeKeys, patchText, pathKey, preview, removeIn, renameKey,
  sameValue, searchDoc, setIn, summarize, treeRows, tryParse,
} from '../../src/json/json.js'

// ── classify ──────────────────────────────────────────────────────────────────

test('json: null is its own kind, not an object', function () {
  // `typeof null === 'object'` has never been what a caller meant, and a viewer
  // that believes it walks `null`'s keys and renders an empty object.
  assert.equal(classify(null), 'null')
  assert.equal(classify(undefined), 'null')
  assert.equal(classify({}), 'object')
  assert.equal(classify([]), 'array')
  assert.equal(classify(new Date()), 'date')
  assert.equal(classify(0), 'number')
  assert.equal(classify(''), 'string')
  assert.equal(classify(false), 'boolean')
})

test('json: a value JSON cannot carry is named rather than rendered', function () {
  // A function and a symbol vanish from JSON.stringify and a bigint throws, so
  // showing them as values describes a document that cannot be saved.
  assert.equal(classify(() => {}), 'unsupported')
  assert.equal(classify(Symbol('x')), 'unsupported')
  assert.equal(classify(10n), 'unsupported')
})

test('json: a Date is a leaf, not an empty object', function () {
  // Object.keys(new Date()) is [] — walked as an object, an instant renders as
  // `{}` and the value is gone off the screen with nothing saying so.
  assert.ok(!isContainer(new Date()))
})

// ── arrayKind / mergeKeys ─────────────────────────────────────────────────────

test('json: an array is classified by what a control could do with it', function () {
  assert.equal(arrayKind([]), 'empty')
  assert.equal(arrayKind([{ a: 1 }, { b: 2 }]), 'objects')
  assert.equal(arrayKind(['a', 2, null]), 'primitives')
  assert.equal(arrayKind([{ a: 1 }, 'loose']), 'mixed')
  assert.equal(arrayKind('not one'), 'not-an-array')
})

test('json: a nested array counts as a container, so [[1],[2]] is not primitives', function () {
  // Drawing it as a list of primitives would render each row as `[object]` and
  // offer a text box that destroys the inner array on the first keystroke.
  assert.equal(arrayKind([[1], [2]]), 'objects')
})

test('json: columns are the union of keys in first-appearance order', function () {
  const rows = [{ b: 1, a: 2 }, { c: 3, a: 4 }]
  assert.deepEqual(mergeKeys(rows), ['b', 'a', 'c'])
})

test('json: a row that is not an object contributes no columns', function () {
  assert.deepEqual(mergeKeys([{ a: 1 }, 7, null, ['x']]), ['a'])
  assert.deepEqual(mergeKeys('not rows'), [])
})

// ── tryParse ──────────────────────────────────────────────────────────────────

test('json: every JSON document parses, including the scalar ones', function () {
  // The legacy tryParseJSON answered `undefined` for all four of these, so a
  // column holding `42` or `"text"` read as invalid JSON and could not be
  // edited at all.
  for (const [text, expected] of [['42', 42], ['"text"', 'text'], ['true', true], ['null', null]]) {
    const out = tryParse(text)
    assert.ok(out.ok, `${text} was rejected: ${out.error}`)
    assert.equal(out.value, expected)
  }
})

test('json: a valid null document is not confused with a failure', function () {
  // One return channel for both is how an editor silently discards a document.
  const good = tryParse('null')
  const bad  = tryParse('{oops')
  assert.ok(good.ok && good.value === null)
  assert.ok(!bad.ok)
  assert.ok(bad.error.length > 0, 'a refusal with no reason cannot be rendered')
})

test('json: a parse failure carries a position where the engine gave one', function () {
  const out = tryParse('{"a": 1, }')
  assert.ok(!out.ok)
  assert.ok(out.position === null || Number.isInteger(out.position))
})

// ── coerceLike ────────────────────────────────────────────────────────────────

test('json: an edit keeps the type of the value it replaces', function () {
  // Without this, every edit degrades one type: a number becomes "42" and a
  // boolean becomes "false", which is truthy.
  assert.equal(coerceLike(1, '42'), 42)
  assert.equal(coerceLike(true, 'false'), false)
  assert.equal(coerceLike(null, 'null'), null)
  assert.equal(coerceLike('text', 'other'), 'other')
})

test('json: a half-typed number stays text rather than being refused', function () {
  // `-` and `1.` are both prefixes of a number and neither is one. Coercing
  // them to NaN, or refusing the keystroke, traps the person mid-edit.
  assert.equal(coerceLike(1, '-'), '-')
  assert.equal(coerceLike(1, ''), '')
})

test('coerceLike: only a decimal literal is a number — 0x1F, 0b101, 0o17 and padding stay text (FJS-2217)', function () {
  for (const text of ['0x1F', '0b101', '0o17', ' 12 ', '12 ', ' 12', '1_000', 'Infinity', '1e999']) {
    assert.equal(coerceLike(1, text), text, JSON.stringify(text))
  }
  for (const [text, n] of [['42', 42], ['-3', -3], ['+5', 5], ['1.5', 1.5], ['1.50', 1.5], ['.5', 0.5], ['1e3', 1000], ['-2.5E-1', -0.25]]) {
    assert.equal(coerceLike(1, text), n, text)
  }
})

test('convertTo: a string becomes a number only by decimal grammar (FJS-2217)', function () {
  assert.equal(convertTo('0x1F', 'number'), 0)
  assert.equal(convertTo('0b101', 'number'), 0)
  assert.equal(convertTo('1.5', 'number'), 1.5)
})

test('json: a container edited as text is only adopted once it parses', function () {
  assert.deepEqual(coerceLike({ a: 1 }, '{"a":2}'), { a: 2 })
  assert.equal(coerceLike({ a: 1 }, '{"a":'), '{"a":')
})

// ── paths ─────────────────────────────────────────────────────────────────────

test('json: two different nodes never share a path key', function () {
  // The naive `path.join('.')` collapses these onto "a.b", so a view keyed by
  // it renders one row for two nodes and expands both at once. Same injectivity
  // argument /history makes about an occurrence key.
  assert.ok(pathKey(['a.b']) !== pathKey(['a', 'b']))
  assert.ok(pathKey(['a', 0]) !== pathKey(['a', '0']))
})

test('json: getIn stops at a non-container rather than throwing', function () {
  const doc = { a: { b: [10, 20] } }
  assert.equal(getIn(doc, ['a', 'b', 1]), 20)
  assert.equal(getIn(doc, ['a', 'b', 9]), undefined)
  assert.equal(getIn(doc, ['a', 'b', 1, 'nope']), undefined)
})

// ── writes ────────────────────────────────────────────────────────────────────

test('json: setIn does not touch the document it was handed', function () {
  // The property the whole kit rests on. An in-place write reaches a reactive
  // runtime as a value === to the one it replaced, so nothing re-renders.
  const doc  = { a: { b: 1 }, c: 2 }
  const next = setIn(doc, ['a', 'b'], 9)

  assert.equal(doc.a.b, 1, 'the original was mutated')
  assert.equal(next.a.b, 9)
  assert.ok(next !== doc && next.a !== doc.a)
  // Everything beside the path is shared — a one-cell edit copies the depth of
  // the tree, not the tree.
  assert.ok(next.c === doc.c)
})

test('json: setIn refuses to invent a container', function () {
  // Creating the missing object instead turns a typo into a restructured
  // document that saves without a word.
  assert.throws(() => setIn({ a: 1 }, ['a', 'b'], 2), /cannot descend/)
  assert.throws(() => setIn({ a: [] }, ['a', 3], 2), /not an index/)
})

test('json: removing an array item removes the one that was clicked', function () {
  // The legacy tree removed by identity — findIndex(v => v === value) — so
  // clicking the third "a" here deleted the first.
  const doc  = { tags: ['a', 'b', 'a'] }
  const next = removeIn(doc, ['tags', 2])

  assert.deepEqual(next.tags, ['a', 'b'])
  assert.deepEqual(doc.tags, ['a', 'b', 'a'], 'the original was mutated')
})

test('json: removing an object key leaves the rest in order', function () {
  const next = removeIn({ a: 1, b: 2, c: 3 }, ['b'])
  assert.deepEqual(Object.keys(next), ['a', 'c'])
})

test('json: removing something that is not there changes nothing', function () {
  const doc = { a: 1 }
  assert.ok(removeIn(doc, ['nope']) === doc)
  assert.ok(removeIn(doc, []) === doc)
})

test('json: a rename keeps the key where it was', function () {
  // delete + set sends the key to the end, so correcting a typo in the first
  // field moves it to the bottom of the form with no way to put it back.
  const next = renameKey({ first: 1, secnd: 2, third: 3 }, [], 'secnd', 'second')
  assert.deepEqual(Object.keys(next), ['first', 'second', 'third'])
  assert.equal(next.second, 2)
})

test('json: a rename onto an existing key is refused, not silently merged', function () {
  assert.throws(() => renameKey({ a: 1, b: 2 }, [], 'a', 'b'), /already exists/)
})

test('json: a rename into a nested object leaves its parent intact', function () {
  const doc  = { meta: { x: 1, y: 2 }, other: true }
  const next = renameKey(doc, ['meta'], 'x', 'z')
  assert.deepEqual(Object.keys(next.meta), ['z', 'y'])
  assert.equal(doc.meta.x, 1, 'the original was mutated')
  assert.ok(next.other === doc.other)
})

test('json: insertIn appends and refuses a non-array', function () {
  assert.deepEqual(insertIn({ list: [1] }, ['list'], 2).list, [1, 2])
  assert.throws(() => insertIn({ obj: {} }, ['obj'], 1), /not an array/)
})

// ── the flattened tree ────────────────────────────────────────────────────────

test('json: a closed document is one row per top-level entry', function () {
  const rows = treeRows({ a: 1, b: { c: 2 } })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(r => r.name), ['a', 'b'])
  assert.ok(rows[1].container && !rows[1].open)
})

test('json: only an opened container contributes its children', function () {
  const doc      = { a: { b: { c: 1 } } }
  const expanded = new Set([pathKey(['a'])])
  const rows     = treeRows(doc, { expanded })

  assert.deepEqual(rows.map(r => r.name), ['a', 'b'])
  assert.deepEqual(rows.map(r => r.depth), [0, 1])
})

test('json: every row of a document carries a distinct key', function () {
  // The `{#each}` key. A duplicate is how Pagination shipped two ellipses that
  // shared one (FJS-315), and here it would also toggle two rows at once.
  const doc = { 'a.b': 1, a: { b: 2 }, list: [1, 2] }
  const expanded = new Set([pathKey(['a']), pathKey(['list'])])
  const keys = treeRows(doc, { expanded }).map(r => r.key)

  assert.equal(new Set(keys).size, keys.length, `duplicate row key in ${JSON.stringify(keys)}`)
})

test('json: a scalar document is one row', function () {
  const rows = treeRows(42)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].value, 42)
  assert.equal(rows[0].name, null)
})

test('json: a cycle is a marked leaf, not a hung tab', function () {
  // A value handed to a viewer is not necessarily a parsed one, and recursing
  // into a cycle takes the browser with it.
  const doc = { name: 'root' }
  doc.self = doc

  const rows = treeRows(doc, { expanded: new Set([pathKey(['self'])]) })
  const self = rows.find(r => r.name === 'self')

  assert.ok(self.circular, 'the cycle was not detected')
  assert.ok(!self.open, 'a circular row must not be walked')
  assert.equal(rows.length, 2)
})

test('json: a value repeated at two paths is not a cycle', function () {
  // Only an ancestor counts. Sharing one object between two keys is ordinary,
  // and a seen-set that never forgets renders the second one as circular.
  const shared = { x: 1 }
  const doc    = { a: shared, b: shared }
  const rows   = treeRows(doc, { expanded: new Set([pathKey(['a']), pathKey(['b'])]) })

  assert.ok(rows.every(r => !r.circular), 'a shared value was reported as a cycle')
  assert.equal(rows.length, 4)
})

test('json: expandToDepth seeds the set and stops where it is told', function () {
  const doc = { a: { b: { c: 1 } }, d: [[2]] }

  assert.equal(expandToDepth(doc, 0).size, 0)
  assert.deepEqual([...expandToDepth(doc, 1)].sort(), [pathKey(['a']), pathKey(['d'])].sort())

  const two = expandToDepth(doc, 2)
  assert.ok(two.has(pathKey(['a', 'b'])) && two.has(pathKey(['d', 0])))
  assert.ok(!two.has(pathKey(['a', 'b', 'c'])), 'a leaf must not be in the open set')
})

test('json: expandToDepth terminates on a cycle', function () {
  const doc = { a: {} }
  doc.a.parent = doc
  assert.ok(expandToDepth(doc, 10).size > 0)
})

// ── summarize / preview / format ──────────────────────────────────────────────

test('json: a container summarizes to its size', function () {
  assert.deepEqual(summarize([1, 2, 3]), { kind: 'array', size: 3, preview: '[1,2,3]' })
  assert.equal(summarize({ a: 1 }).size, 1)
  assert.equal(summarize('x').size, null)
})

test('json: a preview is clipped and never throws', function () {
  const long = preview({ text: 'x'.repeat(200) })
  assert.ok(long.length <= 80, `preview was ${long.length} chars`)

  const cyclic = {}
  cyclic.self = cyclic
  assert.equal(preview(cyclic), '[object]')
})

test('json: format answers text for anything a view might hold', function () {
  assert.equal(format({ a: 1 }), '{\n  "a": 1\n}')
  // undefined stringifies to undefined, not to a string — a textarea bound to
  // that renders the word "undefined" as the document's content.
  assert.equal(format(undefined), '')

  const cyclic = {}
  cyclic.self = cyclic
  assert.equal(format(cyclic), '')
})

// ─── diffDocs ─────────────────────────────────────────────────────────

test('diffDocs: the merged document carries what was REMOVED', () => {
  // The reason merged exists at all. A removed key is in neither `after` nor
  // any tree built from it, so a viewer handed only the new document shows
  // every change except the ones that took something away.
  const d = diffDocs({ keep: 1, gone: 'x' }, { keep: 1 })
  assert.equal(d.merged.gone, 'x')
  assert.equal(d.status[pathKey(['gone'])], 'removed')
  assert.equal(d.previous[pathKey(['gone'])], 'x')
  assert.equal(d.status[pathKey(['keep'])], undefined, 'an unchanged key is absent, not "same"')
})

test('diffDocs: a key order that survives — before first, then what is new', () => {
  const d = diffDocs({ a: 1, b: 2 }, { b: 2, a: 1, c: 3 })
  assert.deepEqual(Object.keys(d.merged), ['a', 'b', 'c'])
})

test('diffDocs: a change deep down opens every row above it', () => {
  const d = diffDocs({ n: { m: { deep: 1 } } }, { n: { m: { deep: 2 } } })
  // The row that changed does not need to be open — the ones above it do.
  assert.deepEqual(d.open.sort(), [pathKey(['n']), pathKey(['n', 'm'])].sort())
})

test('diffDocs: a container rolls up, and is not counted twice', () => {
  const d = diffDocs({ n: { deep: 1 } }, { n: { deep: 2 } })
  assert.equal(d.status[pathKey(['n'])], 'changed', 'a collapsed branch says something moved')
  assert.equal(d.count.changed, 1, 'and the count is the leaf, not the leaf plus its parents')
})

test('diffDocs: a container that changed KIND is one change, not a whole subtree', () => {
  // Nothing below corresponds, so recursing would report every descendant of
  // both sides as a difference.
  const d = diffDocs({ x: { a: 1 } }, { x: [1] })
  assert.equal(d.status[pathKey(['x'])], 'changed')
  assert.equal(d.count.changed, 1)
  assert.equal(d.status[pathKey(['x', 'a'])], undefined)
})

test('diffDocs: arrays compare by POSITION, and that is a stated limitation', () => {
  // Removing the first of three reads as two changes and one removal. True
  // about the document, and not the most useful reading — an LCS pass is a
  // different feature and is deliberately not guessed at.
  const d = diffDocs({ t: ['a', 'b', 'c'] }, { t: ['b', 'c'] })
  assert.equal(d.status[pathKey(['t', 0])], 'changed')
  assert.equal(d.status[pathKey(['t', 2])], 'removed')
})

test('diffDocs: an identical document reports nothing at all', () => {
  const doc = { a: 1, b: { c: [1, 2, { d: null }] } }
  const d = diffDocs(doc, structuredClone(doc))
  assert.deepEqual(d.status, {})
  assert.deepEqual(d.count, { added: 0, removed: 0, changed: 0 })
  assert.deepEqual(d.open, [])
})

test('sameValue: JSON values only, and null is not an empty object', () => {
  assert.equal(sameValue({ a: [1, { b: null }] }, { a: [1, { b: null }] }), true)
  assert.equal(sameValue(null, {}), false)
  assert.equal(sameValue([1, 2], [2, 1]), false)
  assert.equal(sameValue({ a: 1 }, { a: 1, b: undefined }), false, 'an extra key is a difference')
})

// ─── convertTo ────────────────────────────────────────────────────────

test('convertTo: a leaf can become a container, which coerceLike will never do', () => {
  // The hole this closes: `coerceLike` keeps the type it replaces, so typing
  // {} into a string field gave the STRING "{}" and a document could be edited
  // but never reshaped.
  assert.deepEqual(convertTo('x', 'object'), {})
  assert.deepEqual(convertTo('x', 'array'), ['x'], 'a leaf wraps, because there is a value to keep')
  assert.deepEqual(convertTo(null, 'array'), [], 'and null has none')
})

test('convertTo: object ⇄ array round-trips through index keys', () => {
  assert.deepEqual(convertTo({ a: 1, b: 2 }, 'array'), [1, 2])
  assert.deepEqual(convertTo([1, 2], 'object'), { 0: 1, 1: 2 })
  assert.deepEqual(convertTo(convertTo([1, 2], 'object'), 'array'), [1, 2])
})

test('convertTo: a string that PARSES as the kind asked for becomes the value', () => {
  // Paste a document into a text field, say `object`, get the document.
  assert.deepEqual(convertTo('{"a":1}', 'object'), { a: 1 })
  assert.deepEqual(convertTo('[1,2]', 'array'), [1, 2])
  assert.deepEqual(convertTo('not json', 'object'), {}, 'and one that does not parse is simply empty')
})

test('convertTo: "false" is false, because that is what a person typing it means', () => {
  // Raw truthiness gets this exactly backwards — every non-empty string is
  // true in JavaScript, including the word false.
  assert.equal(convertTo('false', 'boolean'), false)
  assert.equal(convertTo('0', 'boolean'), false)
  assert.equal(convertTo('', 'boolean'), false)
  assert.equal(convertTo('yes', 'boolean'), true)
  assert.equal(convertTo(0, 'boolean'), false)
  assert.equal(convertTo({}, 'boolean'), false, 'an empty container is empty')
  assert.equal(convertTo({ a: 1 }, 'boolean'), true)
})

test('convertTo: a number that cannot be read is 0, not NaN', () => {
  // NaN is not a JSON value — writing one produces a document that cannot be
  // serialized, from a control that looked like it worked.
  assert.equal(convertTo('abc', 'number'), 0)
  assert.equal(convertTo('  7 ', 'number'), 7)
  assert.equal(convertTo(true, 'number'), 1)
  assert.equal(convertTo(null, 'number'), 0)
})

test('convertTo: a container becomes its own JSON text, not [object Object]', () => {
  assert.equal(convertTo({ a: 1 }, 'string'), '{"a":1}')
  assert.equal(convertTo(null, 'string'), '')
  assert.equal(convertTo(7, 'string'), '7')
})

test('convertTo: asking for the kind it already is answers the SAME value', () => {
  // Identity, not a copy: a no-op conversion that returned a new object would
  // announce a change the document did not make, and in a reactive tree that
  // is a re-render and a history entry for nothing.
  const doc = { a: 1 }
  assert.equal(convertTo(doc, 'object'), doc)
})

// ─── searchDoc · markRuns ─────────────────────────────────────────────

test('searchDoc: a match four levels down answers the rows that must be OPEN', () => {
  // Without this the filter finds everything and shows nothing: `treeRows`
  // only emits children of an open container, so a deep hit is not a row.
  const d = searchDoc({ a: { b: { c: { needle: 1 } } } }, 'needle')
  assert.deepEqual(d.open.sort(),
    [pathKey(['a']), pathKey(['a', 'b']), pathKey(['a', 'b', 'c'])].sort())
  assert.equal(d.count, 1, 'the ancestors are kept to reach it, and are not hits')
})

test('searchDoc: a container whose KEY matches keeps its whole subtree', () => {
  // "find me tags" means the items too, not the word on its own.
  const d = searchDoc({ tags: ['a', 'b'], other: 1 }, 'tags')
  assert.deepEqual(d.keep.sort(),
    [pathKey(['tags']), pathKey(['tags', 0]), pathKey(['tags', 1])].sort())
})

test('searchDoc: a value is matched as the TEXT a reader sees', () => {
  // Otherwise `null` is unfindable by the word on screen, and a number by its
  // digits — which is what a person types.
  assert.equal(searchDoc({ a: null }, 'null').count, 1)
  assert.equal(searchDoc({ a: 1234 }, '23').count, 1)
  assert.equal(searchDoc({ a: true }, 'tru').count, 1)
})

test('searchDoc: an empty term is not a search', () => {
  // Not "everything matches" — a blank box means the filter is off, and a
  // filter that keeps every row still hides the ones a closed branch holds.
  const d = searchDoc({ a: 1 }, '   ')
  assert.equal(d.active, false)
  assert.deepEqual(d.keep, [])
})

test('searchDoc: a term nothing holds keeps nothing at all', () => {
  const d = searchDoc({ a: 1, b: { c: 2 } }, 'zzz')
  assert.equal(d.active, true)
  assert.deepEqual(d.keep, [])
  assert.equal(d.count, 0)
})

test('markRuns: EVERY occurrence, and the original casing', () => {
  // One occurrence marked and the next not says *this is the one*, which is a
  // claim a highlighter cannot make.
  const runs = markRuns('aXbXc', 'x')
  assert.equal(runs.filter(r => r.hit).length, 2)
  assert.equal(runs.map(r => r.text).join(''), 'aXbXc', 'and marking never rewrites the text')
  assert.equal(runs.find(r => r.hit).text, 'X', 'the hit keeps the document’s casing, not the query’s')
})

test('markRuns: a character whose lowercase is longer does not shift the hit', () => {
  // `İ`.toLowerCase() is two units, so indices read off the lowered text are
  // not indices into the original.
  const runs = markRuns('İİ ab', 'ab')
  assert.equal(runs.map(r => r.text).join(''), 'İİ ab')
  assert.deepEqual(runs.filter(r => r.hit).map(r => r.text), ['ab'])
  assert.deepEqual(markRuns('İİ', 'İ').filter(r => r.hit).map(r => r.text), ['İ', 'İ'])
})

test('markRuns: a final sigma is the same letter as a medial one, as searchDoc has it', () => {
  // `ΑΣ`.toLowerCase() is `ας` whole and `ασ` per character, so the filter
  // kept a row the highlighter then left unmarked.
  for (const [text, term] of [['ΑΣ', 'ας'], ['ΑΣ', 'ασ'], ['ας', 'ΑΣ'], ['ΑΣ', 'ΑΣ'], ['ΟΔΟΣ x', 'οδος']]) {
    assert.equal(searchDoc({ k: text }, term).count, 1, `${text} / ${term} kept`)
    assert.equal(markRuns(text, term).filter(r => r.hit).length, 1, `${text} / ${term} marked`)
  }
})

test('markRuns: no term is one run, not zero', () => {
  assert.deepEqual(markRuns('abc', ''), [{ i: 0, text: 'abc', hit: false }])
  assert.deepEqual(markRuns('', 'x'), [{ i: 0, text: '', hit: false }])
})

// ─── accessorPath · jsonPointer ───────────────────────────────────────

test('accessorPath: a key that is not an identifier is bracketed, not dotted', () => {
  // The point of the function. `a.content-type` parses as a subtraction, and
  // `a.0` is a syntax error — both look right and neither runs.
  assert.equal(accessorPath(['a', 'b', 0]), 'a.b[0]')
  assert.equal(accessorPath(['headers', 'content-type']), 'headers["content-type"]')
  assert.equal(accessorPath(['a', '0']), 'a["0"]', 'a string key that looks like an index stays a key')
  assert.equal(accessorPath([0, 'x']), '[0].x', 'a document whose root is an array')
})

test('accessorPath: a root is prefixed, and without one the first key has no dot', () => {
  assert.equal(accessorPath(['a', 'b'], 'data'), 'data.a.b')
  assert.equal(accessorPath(['a', 'b']), 'a.b')
  assert.equal(accessorPath([], 'data'), 'data')
})

test('jsonPointer: ~ and / are escaped, which is why it is not a join', () => {
  // A key containing a slash is otherwise two segments, and the pointer names
  // a member that does not exist.
  assert.equal(jsonPointer(['a', 'b', 0]), '/a/b/0')
  assert.equal(jsonPointer(['a/b']), '/a~1b')
  assert.equal(jsonPointer(['a~b']), '/a~0b')
  assert.equal(jsonPointer(['~/']), '/~0~1', 'both, in the order the spec states')
  assert.equal(jsonPointer([]), '', 'the whole document is the empty pointer')
})

/* ── A JSON member is an OWN property ──────────────────────────────── */

// `__proto__` is legal JSON and `JSON.parse` keeps it as an OWN key, so the
// viewer renders the row and then had to be able to edit around it. Every
// assertion below is written with `__proto__` on purpose: `constructor` and
// `toString` store fine under a plain assignment, so a row using either of
// them passes against the whole defect (`FJS-996`).

const withProto = () => JSON.parse('{"name":"cfg","__proto__":{"inherit":true},"z":9}')

test('json: removing one key does not take a __proto__ sibling with it', function () {
  // The sharpest shape: the key removed is not the one lost. Under a plain
  // assignment this answered {"name":"cfg"} — two keys gone, one requested,
  // and a whole subtree with it.
  const after = removeIn(withProto(), ['z'])
  assert.deepEqual(Object.keys(after), ['name', '__proto__'])
  assert.equal(JSON.stringify(after), '{"name":"cfg","__proto__":{"inherit":true}}')

  // Nested, where the rebuild is one level down.
  const nested = removeIn(JSON.parse('{"cfg":{"__proto__":{"a":1},"b":2}}'), ['cfg', 'b'])
  assert.equal(JSON.stringify(nested), '{"cfg":{"__proto__":{"a":1}}}')
})

test('json: renaming a key TO __proto__ keeps the value', function () {
  // renameKey rebuilds rather than delete+set so an edit does not surprise the
  // person. Under a plain assignment it discarded the key and the value both.
  const after = renameKey(JSON.parse('{"keep":"my data","other":1}'), [], 'keep', '__proto__')
  assert.equal(JSON.stringify(after), '{"__proto__":"my data","other":1}')
})

test('json: setIn adds a __proto__ key as an own key, and does not set a prototype', function () {
  const added = setIn({ a: 1 }, ['__proto__'], 'hello')
  assert.ok(Object.hasOwn(added, '__proto__'), 'the key exists')
  assert.equal(JSON.stringify(added), '{"a":1,"__proto__":"hello"}')

  // An OBJECT value is the half that fails differently: assignment replaced the
  // copy's prototype, so Object.keys and JSON.stringify saw nothing while
  // `.leaked` and `in` saw it — one document that reads two ways.
  const obj = setIn({ a: 1 }, ['__proto__'], { leaked: 'yes' })
  assert.equal(JSON.stringify(obj), '{"a":1,"__proto__":{"leaked":"yes"}}')
  assert.equal(obj.leaked, undefined)
  assert.equal('leaked' in obj, false)
})

test('json: a diff of two documents differing at __proto__ renders the row', function () {
  // The count and the tree are built by different code, so this failed as
  // `changed: 1` with nothing to show for it.
  const d = diffDocs(JSON.parse('{"__proto__":{"a":1}}'), JSON.parse('{"__proto__":{"a":2}}'))
  assert.equal(d.count.changed, 1)
  assert.deepEqual(Object.keys(d.merged), ['__proto__'])
})

test('json: getIn answers a member of the DOCUMENT, never an inherited one', function () {
  // A JSON reader answering `Object.prototype` or a function is describing a
  // document nobody wrote. Paired with the same names as real own keys, or a
  // guard that refused them outright would look identical from here.
  assert.equal(getIn({ a: 1 }, ['__proto__']), undefined)
  assert.equal(getIn({ a: 1 }, ['constructor']), undefined)
  assert.equal(getIn({ a: 1 }, ['toString']), undefined)
  assert.equal(getIn([1, 2], ['length']), undefined)

  assert.equal(getIn(JSON.parse('{"__proto__":7}'), ['__proto__']), 7)
  assert.equal(getIn({ constructor: 'blue' }, ['constructor']), 'blue')
  assert.equal(getIn([1, 2], [1]), 2)
})

test('keepUnchanged: every node equal to its counterpart in prev is prev\'s own object', () => {
  const prev = JSON.parse('[{"a":1,"b":{"c":[1,2]}},{"a":2,"b":{"c":[3]}},{"a":3,"b":{"c":[]}}]')
  const next = JSON.parse('[{"a":1,"b":{"c":[1,2]}},{"a":9,"b":{"c":[3]}},{"a":3,"b":{"c":[]}}]')
  const out = keepUnchanged(prev, next)
  assert.deepEqual(out, next)
  assert.equal(out[0], prev[0], 'an untouched row is the same object')
  assert.equal(out[2], prev[2])
  assert.ok(out[1] !== prev[1], 'the edited row is new')
  assert.equal(out[1].b, prev[1].b, 'and keeps its untouched child')
  assert.equal(keepUnchanged(prev, JSON.parse(JSON.stringify(prev))), prev, 'an equal document is prev itself')
})

test('keepUnchanged: a row deleted or inserted leaves the rows after it the objects they were', () => {
  const prev = JSON.parse('[{"i":0},{"i":1},{"i":2},{"i":3}]')
  const gone = keepUnchanged(prev, JSON.parse('[{"i":1},{"i":2},{"i":3}]'))
  assert.deepEqual(gone, [{ i: 1 }, { i: 2 }, { i: 3 }])
  const dropped = keepUnchanged(prev, JSON.parse('[{"i":0},{"i":1},{"i":3}]'))
  assert.equal(dropped[2], prev[3], 'the tail is aligned from the end')
  assert.equal(dropped[0], prev[0])
  const added = keepUnchanged(prev, JSON.parse('[{"i":0},{"i":1},{"i":"new"},{"i":2},{"i":3}]'))
  assert.equal(added[3], prev[2])
  assert.equal(added[4], prev[3])
  assert.deepEqual(added[2], { i: 'new' })
})

test('keepUnchanged: key order is the only order an object has, so a reorder is a change', () => {
  const prev = JSON.parse('{"a":1,"b":2}')
  assert.equal(keepUnchanged(prev, JSON.parse('{"a":1,"b":2}')), prev)
  const swapped = keepUnchanged(prev, JSON.parse('{"b":2,"a":1}'))
  assert.ok(swapped !== prev)
  assert.deepEqual(Object.keys(swapped), ['b', 'a'])
})

test('keepUnchanged: a parsed own __proto__ stays a key and null, a Date and kind changes are not lost', () => {
  const prev = JSON.parse('{"__proto__":{"x":1},"k":[1]}')
  const next = JSON.parse('{"__proto__":{"x":2},"k":[1]}')
  const out = keepUnchanged(prev, next)
  assert.deepEqual(Object.keys(out), ['__proto__', 'k'])
  assert.equal(Object.getPrototypeOf(out), Object.prototype)
  assert.equal(Object.getOwnPropertyDescriptor(out, '__proto__').value.x, 2)
  assert.equal(out.k, prev.k)
  assert.equal(keepUnchanged({ a: 1 }, null), null)
  assert.deepEqual(keepUnchanged([1], { 0: 1 }), { 0: 1 })
  const d = new Date(5)
  assert.equal(keepUnchanged({ d }, { d: new Date(5) }).d, d, 'an equal Date is the same Date')
})

test('keepUnchanged: whatever it hands back equals next, over random edits', () => {
  let seed = 7
  const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  const make = depth => {
    const k = rnd(depth > 2 ? 3 : 5)
    if (k === 0) return rnd(4)
    if (k === 1) return 's' + rnd(3)
    if (k === 2) return null
    if (k === 3) return Array.from({ length: rnd(5) }, () => make(depth + 1))
    return Object.fromEntries(Array.from({ length: rnd(4) }, () => ['k' + rnd(4), make(depth + 1)]))
  }
  for (let i = 0; i < 500; i++) {
    const prev = make(0)
    const next = rnd(2) ? make(0) : JSON.parse(JSON.stringify(prev))
    const out = keepUnchanged(prev, next)
    assert.deepEqual(out, next)
    assert.equal(JSON.stringify(out), JSON.stringify(next))
    if (sameValue(prev, next) && JSON.stringify(prev) === JSON.stringify(next)) assert.equal(out, prev)
  }
})

// ── patchText ─────────────────────────────────────────────────────────────────

const patched = (text, write) => {
  const prev = JSON.parse(text)
  return patchText(text, prev, write(prev))
}

test('patchText: a cell edit changes the bytes of that cell and no others', () => {
  const text = '{"rows":[{"a":1,"b":78.0},{"a":2,"b":3}],"note":"x"}'
  assert.equal(patched(text, d => setIn(d, ['rows', 1, 'a'], 9)), '{"rows":[{"a":1,"b":78.0},{"a":9,"b":3}],"note":"x"}')
  const pretty = '{\n  "rows": [\n    {\n      "a": 1,\n      "b": 78.0\n    }\n  ]\n}\n'
  assert.equal(patched(pretty, d => setIn(d, ['rows', 0, 'a'], 2)), pretty.replace('"a": 1', '"a": 2'),
    'a pretty document stays as it was, 78.0 and the trailing newline included')
  assert.equal(patched(text, d => d), text, 'no change is the same text')
  assert.equal(patched('  [1, 2]  ', d => setIn(d, [0], 5)), '  [5, 2]  ', 'space around the root stays')
})

test('patchText: an edit to a large condensed document stays one line', () => {
  const doc = Array.from({ length: 2000 }, (_, i) => ({ id: i, name: 'row ' + i, score: 1.0 }))
  const text = JSON.stringify(doc)
  const out = patched(text, d => setIn(d, [1500, 'name'], 'changed'))
  assert.equal(out.includes('\n'), false)
  assert.equal(out, text.replace('"row 1500"', '"changed"'))
})

test('patchText: a new member takes the style of its siblings', () => {
  const pretty = '{\n    "a": 1,\n    "b": [\n        1\n    ]\n}'
  assert.equal(patched(pretty, d => setIn(d, ['c'], { x: 1 })),
    '{\n    "a": 1,\n    "b": [\n        1\n    ],\n    "c": {\n        "x": 1\n    }\n}', 'four-space indent carries into the new object')
  assert.equal(patched(pretty, d => insertIn(d, ['b'], 2)), '{\n    "a": 1,\n    "b": [\n        1,\n        2\n    ]\n}')
  assert.equal(patched('{"a": 1, "b": 2}', d => setIn(d, ['c'], 3)), '{"a": 1, "b": 2, "c": 3}', 'comma and colon spacing')
  assert.equal(patched('[{"a": 1}, {"a": 2}]', d => insertIn(d, [], { a: 3 })), '[{"a": 1}, {"a": 2}, {"a": 3}]')
  assert.equal(patched('[\n\t1\n]', d => insertIn(d, [], 2)), '[\n\t1,\n\t2\n]', 'a tab indent')
  assert.equal(patched('[\r\n  1\r\n]', d => insertIn(d, [], 2)), '[\r\n  1,\r\n  2\r\n]', 'CRLF')
  assert.equal(patched('{"k": {}}', d => setIn(d, ['k', 'a'], 1)), '{"k": {"a": 1}}', 'an empty container takes the style around it')
  assert.equal(patched('{\n  "k": {}\n}', d => setIn(d, ['k', 'a'], 1)), '{\n  "k": {\n    "a": 1\n  }\n}')
  assert.equal(patched('{\n  "k": [1]\n}', d => removeIn(d, ['k', 0])), '{\n  "k": []\n}')
})

test('patchText: a removal takes its comma, and a rename takes only the key', () => {
  const text = '{\n  "a": 1,\n  "b": 78.0,\n  "c": 3\n}'
  assert.equal(patched(text, d => removeIn(d, ['a'])), '{\n  "b": 78.0,\n  "c": 3\n}')
  assert.equal(patched(text, d => removeIn(d, ['b'])), '{\n  "a": 1,\n  "c": 3\n}')
  assert.equal(patched(text, d => removeIn(d, ['c'])), '{\n  "a": 1,\n  "b": 78.0\n}')
  assert.equal(patched(text, d => renameKey(d, [], 'b', 'bee')), text.replace('"b"', '"bee"'), 'the value 78.0 is not re-written')
  const rows = '[{"i":0},{"i":1},{"i":2},{"i":3}]'
  assert.equal(patched(rows, d => removeIn(d, [0])), '[{"i":1},{"i":2},{"i":3}]')
})

test('patchText: a reorder or a duplicate key rewrites that container and nothing past it', () => {
  assert.equal(patched('{"a":1,"b":[ 1.0 ],"c":2}', d => ({ c: d.c, b: d.b, a: d.a })), '{"c":2,"b":[1.0],"a":1}'.replace('1.0', '1'), 'the container is written whole')
  assert.equal(patched('{"x":{"a":1,"b":2},"y": 5.0}', d => setIn(d, ['x'], { b: 2, a: 1 })), '{"x":{"b":2,"a":1},"y": 5.0}')
  assert.equal(patched('{"a":1,"a":2}', d => setIn(d, ['a'], 3)), '{"a":3}')
})

test('patchText: a __proto__ member is an own key like any other', () => {
  const text = '{"__proto__": {"x": 1}, "k": 2}'
  assert.equal(patched(text, d => setIn(d, ['__proto__', 'x'], 5)), '{"__proto__": {"x": 5}, "k": 2}')
  assert.equal(patched(text, d => setIn(d, ['k'], 3)), '{"__proto__": {"x": 1}, "k": 3}')
})

test('patchText: refuses text that is not the document, and a next that is not JSON', () => {
  assert.throws(() => patchText('[1, 2]', { a: 1 }, { a: 2 }), /holds an array/)
  assert.throws(() => patchText('{"a": ', { a: 1 }, { a: 2 }), /not JSON/)
  assert.throws(() => patchText('1', 1, undefined), /not a value JSON can hold/)
})

test('patchText: over random writes the text parses to next, and a formatted one comes back as format(next) would', () => {
  let seed = 11
  const rnd = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  const make = depth => {
    const k = rnd(depth > 2 ? 3 : 5)
    if (k === 0) return rnd(4)
    if (k === 1) return 's' + rnd(3)
    if (k === 2) return rnd(2) ? null : true
    if (k === 3) return Array.from({ length: rnd(5) }, () => make(depth + 1))
    return Object.fromEntries(Array.from({ length: rnd(4) }, () => ['k' + rnd(5), make(depth + 1)]))
  }
  const paths = (v, here = []) => [here, ...(isContainer(v) ? Object.keys(v).flatMap(k => paths(v[k], [...here, Array.isArray(v) ? Number(k) : k])) : [])]
  const write = doc => {
    const at = paths(doc)[rnd(paths(doc).length)]
    const target = at.length ? getIn(doc, at) : doc
    const k = rnd(4)
    if (k === 0 && at.length) return removeIn(doc, at)
    if (k === 1 && Array.isArray(target)) return insertIn(doc, at, make(2))
    if (k === 2 && target && typeof target === 'object' && !Array.isArray(target) && Object.keys(target).length) {
      return renameKey(doc, at, Object.keys(target)[0], 'fresh' + rnd(3))
    }
    if (k === 3 && target && typeof target === 'object' && !Array.isArray(target)) return setIn(doc, [...at, 'k' + rnd(5)], make(2))
    return at.length ? setIn(doc, at, make(2)) : make(0)
  }
  for (let i = 0; i < 600; i++) {
    const prev = make(0)
    const indent = [0, 2, 4, '\t'][rnd(4)]
    const text = JSON.stringify(prev, null, indent || undefined)
    const next = write(prev)
    const out = patchText(text, prev, next)
    assert.deepEqual(JSON.parse(out), next)
    assert.equal(JSON.stringify(JSON.parse(out)), JSON.stringify(next))
    const emptyRoot = isContainer(prev) && Object.keys(prev).length === 0
    if (!emptyRoot) assert.equal(out, JSON.stringify(next, null, indent || undefined))
    assert.equal(patchText(out, next, next), out)
  }
})

// ── depth ─────────────────────────────────────────────────────────────────────

const nested = (n, leaf = 1) => { let v = leaf; for (let i = 0; i < n; i++) v = { a: v }; return v }
const nestedText = (n) => '{"a":'.repeat(n) + '1' + '}'.repeat(n)

test('json: every walker refuses a document nested past MAX_DEPTH by name, quickly', function () {
  // A path key is O(depth) long and a walk builds one per ancestor, so work
  // grew with the cube of the depth (20 s at 2000) and the stack ran out at
  // 100k. One author of a Json column could freeze whoever opened it.
  const deep = nested(100000)
  const other = nested(100000, 2)
  const started = Date.now()
  const refused = (fn) => {
    let error
    try { fn() } catch (e) { error = e }
    assert.ok(error instanceof RangeError && /nested more than \d+ deep/.test(error.message), String(error))
  }
  refused(() => diffDocs(deep, other))
  refused(() => searchDoc(deep, '1'))
  refused(() => sameValue(deep, other))
  refused(() => keepUnchanged(deep, nested(100000)))
  refused(() => expandToDepth(deep, Infinity))
  refused(() => treeRows(deep, { expanded: new Set(Array.from({ length: 300 }, (_, i) => pathKey(Array(i + 1).fill('a')))) }))
  refused(() => patchText(nestedText(100000), deep, other))
  assert.ok(Date.now() - started < 2000, 'refusal must not walk the document')
})

test('json: a document at MAX_DEPTH still walks', function () {
  const doc = nested(MAX_DEPTH - 1)
  const next = nested(MAX_DEPTH - 1, 2)
  assert.equal(diffDocs(doc, next).count.changed, 1)
  assert.equal(searchDoc(doc, '1').count, 1)
  assert.equal(sameValue(doc, next), false)
  assert.equal(expandToDepth(doc, Infinity).size, MAX_DEPTH - 2)
})

test('json: tryParse reports a document nested past MAX_DEPTH instead of handing it on', function () {
  const out = tryParse(nestedText(100000))
  assert.equal(out.ok, false)
  assert.match(out.error, /nested more than \d+ deep/)
  assert.equal(exceedsDepth(nested(100000)), true)
  assert.equal(exceedsDepth(nested(MAX_DEPTH - 1)), false)
  assert.equal(tryParse(nestedText(MAX_DEPTH - 1)).ok, true)
})

test('json: keepUnchanged is not exponential in nested arrays', function () {
  // Each level compared the one changed pair twice, so 40 levels never finished.
  let a = 1, b = 2
  for (let i = 0; i < 40; i++) { a = [a]; b = [b] }
  assert.deepEqual(keepUnchanged(a, b), b)
})

test('json: setIn refuses a Date, and removeIn takes a numeric key', function () {
  assert.throws(() => setIn({ d: new Date(0) }, ['d', 'x'], 1))
  assert.deepEqual(removeIn({ 0: 'a', b: 1 }, [0]), { b: 1 })
})
