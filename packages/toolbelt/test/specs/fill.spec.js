/*
 * fill.spec.js
 *
 * `fill` -- merge fields into text a user wrote (`FJS-2680`, `FJS-D980`).
 *
 * The risk is one sentence: a value an app holds (a client's name, typed by
 * somebody else) lands in an HTML body, and `<img onerror>` in it runs where
 * the mail is read. So the escaping is asserted against that exact value, and
 * every other rule is the part of the ruling that makes the output predictable.
 */

import { fill, unfilled, check, mergeFields, segments } from '../../src/fill/fill.js'

const CTX = {
  contact: { name: 'Ann', first: null, visits: 0, active: false, evil: '<img src=x onerror=alert(1)>' },
  link:    { url: { html: '<a href="/r/1">here</a>', text: 'https://x.test/r/1' } },
}

test('fill: a hole is a dotted field name', function () {
  assert.equal(fill('Hi {contact.name}!', CTX, { mode: 'text' }), 'Hi Ann!')
})

test('fill: html mode escapes the value and never the author\'s markup', function () {
  assert.equal(fill('<p>{contact.evil}</p>', CTX, { mode: 'html' }), '<p>&lt;img src=x onerror=alert(1)&gt;</p>')
  assert.equal(fill('<p>{contact.evil}</p>', CTX, { mode: 'text' }), '<p><img src=x onerror=alert(1)></p>')
  assert.equal(fill('{contact.evil}', { contact: { evil: `"'&` } }, { mode: 'html' }), '&quot;&#39;&amp;')
})

test('fill: the caller states the mode and it is never sniffed', function () {
  assert.throws(() => fill('x', CTX), /mode/)
  assert.throws(() => fill('x', CTX, { mode: 'markdown' }), /mode/)
})

test('fill: a value built as markup is { html, text } and read by mode', function () {
  assert.equal(fill('See {link.url}', CTX, { mode: 'html' }), 'See <a href="/r/1">here</a>')
  assert.equal(fill('See {link.url}', CTX, { mode: 'text' }), 'See https://x.test/r/1')
})

test('fill: a falsy value fills as written, null fills empty', function () {
  assert.equal(fill('[{contact.visits}][{contact.active}][{contact.first}]', CTX, { mode: 'text' }), '[0][false][]')
})

test('fill: a name the context lacks is left as written', function () {
  assert.equal(fill('{contact.nope} {ghost.name} {nobody}', CTX, { mode: 'text' }), '{contact.nope} {ghost.name} {nobody}')
})

test('fill: a name reads own properties only', function () {
  assert.equal(fill('[{contact.constructor}][{contact.toString}]', CTX, { mode: 'text' }), '[{contact.constructor}][{contact.toString}]')
})

test('fill: a hole may be a values expression', function () {
  assert.equal(fill("Hi {contact.first != null ? contact.first : 'there'}", CTX, { mode: 'text' }), 'Hi there')
  assert.equal(fill("Hi {contact.name != null ? contact.name : 'there'}", CTX, { mode: 'text' }), 'Hi Ann')
})

test('fill: an expression reaching past values is left as written', function () {
  assert.equal(fill('{auth().id}|{now()}', CTX, { mode: 'text' }), '{auth().id}|{now()}')
})

test('fill: a literal brace is written \\{', function () {
  assert.equal(fill('a \\{contact.name} b {contact.name}', CTX, { mode: 'text' }), 'a {contact.name} b Ann')
})

test('fill: braces that are not a hole survive', function () {
  assert.equal(fill('{} { oops } {"a":1} {', CTX, { mode: 'text' }), '{} { oops } {"a":1} {')
})

test('fill: a closing brace inside a quoted string does not end the hole', function () {
  assert.equal(fill("{contact.first ? '}' : contact.name}", CTX, { mode: 'text' }), 'Ann')
})

test('fill: a value is filled once and never read as a hole', function () {
  assert.equal(fill('{a.b}', { a: { b: '{a.c}', c: 'X' } }, { mode: 'text' }), '{a.c}')
})

test('fill: a path reaches below two segments', function () {
  assert.equal(fill('{trigger.body.amount}', { trigger: { body: { amount: 5 } } }, { mode: 'text' }), '5')
})

test('fill: a value that is not a scalar is left as written', function () {
  assert.equal(fill('{contact}', CTX, { mode: 'text' }), '{contact}')
})

test('check: a clean source answers nothing', function () {
  assert.equal(check('Hi {contact.name} \\{ok}', { contact: ['name'] }).length, 0)
})

test('check: an unknown name is refused by name', function () {
  const bad = check('{contact.name} {contact.nope} {ghost.x}', { contact: ['name'] })
  assert.equal(bad.length, 2)
  assert.match(bad[0].message, /contact\.nope/)
  assert.equal(bad[0].hole, 'contact.nope')
  assert.match(bad[1].message, /ghost\.x/)
})

test('check: an expression is graded the way a value is', function () {
  const bad = check("{auth().id} {contact.name != null ? contact.name : 'x'}", { contact: ['name'] })
  assert.equal(bad.length, 1)
  assert.match(bad[0].message, /auth/)
})

test('check: a brace that opens nothing is refused, so a stray one is written \\{', function () {
  assert.equal(check('cost { oops', { contact: ['name'] }).length, 1)
  assert.equal(check('{ oops }', { contact: ['name'] }).length, 1)
})

// ─── mergeFields (FJS-2683) ───────────────────────────────────────────────────

const CATALOG = [
  { key: 'contact.name',  label: 'Name',  description: 'Who it is for', example: 'Ann Lee', default: 'there', type: 'text', channels: ['email', 'text'] },
  { key: 'contact.phone', label: 'Phone', example: '555-0100', type: 'text', channels: ['text'] },
  { key: 'quote.total',   label: 'Total', example: 1200, type: 'money', currency: 'USD', channels: ['email'] },
]

test('mergeFields: one declaration feeds the editor list, the example data, the check and the render', function () {
  const reg = mergeFields(CATALOG)
  assert.deepEqual(reg.list().map((f) => f.key), ['contact.name', 'contact.phone', 'quote.total'])
  assert.deepEqual(reg.example(), { contact: { name: 'Ann Lee', phone: '555-0100' }, quote: { total: 1200 } })
  assert.deepEqual(reg.names(), { contact: ['name', 'phone'], quote: ['total'] })
  assert.equal(reg.check('{contact.name} {contact.nope}').length, 1)
  assert.equal(reg.fill('Hi {contact.name}', { contact: { name: 'Bo' } }, { mode: 'text' }), 'Hi Bo')
})

test('mergeFields: a declared default applies at render where the data has no value', function () {
  const reg = mergeFields(CATALOG)
  assert.equal(reg.fill('Hi {contact.name}', {}, { mode: 'text' }), 'Hi there')
  assert.equal(reg.fill('Hi {contact.name}', { contact: { name: null } }, { mode: 'text' }), 'Hi there')
  assert.equal(reg.fill('Hi {contact.name}', { contact: { name: '' } }, { mode: 'text' }), 'Hi there')
  assert.equal(reg.fill('[{quote.total}]', { quote: { total: 0 } }, { mode: 'text' }), '[0]')
  assert.equal(reg.fill('{contact.phone}', {}, { mode: 'text' }), '{contact.phone}')
})

test('mergeFields: render does not touch the caller\'s data, and keeps what is not declared', function () {
  const data = { contact: { id: 7 }, extra: { x: 1 } }
  const out = mergeFields(CATALOG).context(data)
  assert.deepEqual(out, { contact: { id: 7, name: 'there' }, extra: { x: 1 } })
  assert.deepEqual(data, { contact: { id: 7 }, extra: { x: 1 } })
})

test('mergeFields: a filter scopes the list, the example data and the names to one use', function () {
  const reg = mergeFields(CATALOG)
  const email = (f) => f.channels.includes('email')
  assert.deepEqual(reg.list(email).map((f) => f.key), ['contact.name', 'quote.total'])
  assert.deepEqual(reg.example(email), { contact: { name: 'Ann Lee' }, quote: { total: 1200 } })
  assert.equal(reg.check('{contact.phone}', email).length, 1)
  assert.equal(reg.check('{contact.phone}').length, 0)
})

test('mergeFields: a template row declares fields of its own, beside the app\'s', function () {
  const reg = mergeFields(CATALOG).with([{ key: 'custom.venue', label: 'Venue', example: 'Hall A', default: 'TBA', type: 'text' }])
  assert.equal(reg.check('{custom.venue} {contact.name}').length, 0)
  assert.equal(reg.fill('At {custom.venue}', {}, { mode: 'text' }), 'At TBA')
  assert.equal(mergeFields(CATALOG).check('{custom.venue}').length, 1)
  assert.throws(() => mergeFields(CATALOG).with([{ key: 'contact.name', label: 'Name', type: 'text' }]), /contact\.name/)
})

test('mergeFields: the example data is escaped like any other value', function () {
  const reg = mergeFields([{ key: 'contact.name', label: 'Name', example: '<b>Ann</b>', type: 'text' }])
  assert.equal(reg.fill('{contact.name}', reg.example(), { mode: 'html' }), '&lt;b&gt;Ann&lt;/b&gt;')
})

test('mergeFields: a malformed declaration is refused when declared, by name', function () {
  assert.throws(() => mergeFields([{ key: 'name', label: 'x', type: 'text' }]), /owner\.field/)
  assert.throws(() => mergeFields([{ key: '__proto__.x', label: 'x', type: 'text' }]), /__proto__/)
  assert.throws(() => mergeFields([{ key: 'a.b', label: 'x', type: 'color' }]), /color/)
  assert.throws(() => mergeFields([{ key: 'a.b', type: 'text' }]), /label/)
  assert.throws(() => mergeFields([{ key: 'a.b', label: 'x', type: 'text', example: {} }]), /a\.b/)
  assert.throws(() => mergeFields([{ key: 'a.b', label: 'x', type: 'text' }, { key: 'a.b', label: 'y', type: 'text' }]), /a\.b/)
})

test('unfilled: the holes fill leaves standing, and only those', function () {
  const ctx = { contact: { name: 'Ann', zero: 0, none: null, obj: { a: 1 } }, trigger: { body: { amount: 5 } } }
  const source = `{contact.name} {contact.zero} {contact.none} {trigger.body.amount} {contact.nope} {contact.obj} {now()} \\{x} {tail`
  assert.deepEqual(unfilled(source, ctx), ['{contact.nope}', '{contact.obj}', '{now()}', '{tail'])
  const out = fill(source, ctx, { mode: 'text' })
  for (const hole of unfilled(source, ctx)) assert.ok(out.includes(hole), hole)
  // A value that renders as its own hole is filled, not a gap.
  assert.deepEqual(unfilled('{a.b}', { a: { b: '{a.b}' } }), [])
  assert.deepEqual(unfilled('plain', {}), [])
})

test('check: a dotted path of any depth is graded whole, as fill reads it', function () {
  assert.equal(fill('{trigger.body.amount}', { trigger: { body: { amount: 5 } } }, { mode: 'text' }), '5')
  assert.deepEqual(check('{trigger.body.amount}', { trigger: ['body.amount'] }), [])
  assert.equal(check('{trigger.body.amount}', { trigger: ['body'] }).length, 1)
  assert.equal(check('{trigger.body}', { trigger: ['body.amount'] }).length, 1)
})

test('mergeFields: a key of any depth declares, names, nests and defaults deep', function () {
  const reg = mergeFields([
    { key: 'trigger.body.amount', label: 'Amount', type: 'number', example: 5, default: 0 },
    { key: 'trigger.id', label: 'Id', type: 'text', example: 't1' },
  ])
  assert.deepEqual(reg.names(), { trigger: ['body.amount', 'id'] })
  assert.deepEqual(reg.example(), { trigger: { body: { amount: 5 }, id: 't1' } })
  assert.deepEqual(reg.check('{trigger.body.amount} {trigger.id}'), [])
  assert.deepEqual(reg.list().map((f) => Object.keys(f).sort()), [['default', 'example', 'key', 'label', 'type'], ['example', 'key', 'label', 'type']])
  const data = { trigger: { id: 't2', body: { other: 1 } } }
  assert.deepEqual(reg.context(data), { trigger: { id: 't2', body: { other: 1, amount: 0 } } })
  assert.deepEqual(data, { trigger: { id: 't2', body: { other: 1 } } }, 'the caller\'s data is not written through')
  assert.deepEqual(reg.context({ trigger: { body: 'text' } }), { trigger: { body: 'text' } }, 'a scalar on the way is not overwritten')
  assert.equal(reg.fill('{trigger.body.amount}', { trigger: { body: { amount: 7 } } }, { mode: 'text' }), '7')
  assert.throws(() => mergeFields([{ key: 'a.__proto__.b', label: 'x', type: 'text' }]), /__proto__/)
})

test('segments: the scan fill reads -- text, a hole with its raw, an unclosed brace', function () {
  assert.deepEqual([...segments(`a \\{ {x.y} {z ? 'q}' : 1} {`)], [
    { text: 'a { ' },
    { hole: 'x.y', raw: '{x.y}' },
    { text: ' ' },
    { hole: `z ? 'q}' : 1`, raw: `{z ? 'q}' : 1}` },
    { text: ' ' },
    { open: '{' },
  ])
})

// ─── mergeFields.schema (FJS-2684, FJS-D1204) ─────────────────────────────────

test('mergeFields.schema: the declared fields as a JSON Schema the sender\'s form is drawn from', function () {
  const reg = mergeFields([
    { key: 'custom.venue',  label: 'Venue',  description: 'Where', default: 'TBA', type: 'text' },
    { key: 'custom.notes',  label: 'Notes',  type: 'textarea' },
    { key: 'custom.guests', label: 'Guests', type: 'number', default: 2 },
    { key: 'custom.day',    label: 'Day',    type: 'date' },
    { key: 'custom.fee',    label: 'Fee',    type: 'money', currency: 'USD', default: 1500 },
  ])
  const s = reg.schema()
  assert.equal(s.type, 'object')
  assert.deepEqual(Object.keys(s.properties), ['custom.venue', 'custom.notes', 'custom.guests', 'custom.day', 'custom.fee'])
  assert.deepEqual(s.properties['custom.venue'], { type: 'string', title: 'Venue', description: 'Where', default: 'TBA' })
  assert.equal(s.properties['custom.notes']['x-syntax'], 'txt')
  assert.deepEqual([s.properties['custom.guests'].type, s.properties['custom.guests'].default], ['number', 2])
  assert.deepEqual([s.properties['custom.day'].type, s.properties['custom.day'].format], ['string', 'date'])
  assert.deepEqual(s.properties['custom.fee'], { type: 'integer', title: 'Fee', default: 1500, 'x-money': { currency: 'USD' } })
  assert.deepEqual(s.required ?? [], [])
})

test('mergeFields.schema: a filter scopes it like list does', function () {
  const reg = mergeFields(CATALOG.map((f) => (f.type === 'money' ? { ...f, currency: 'USD' } : f)))
  const email = (f) => f.channels.includes('email')
  assert.deepEqual(Object.keys(reg.schema(email).properties), ['contact.name', 'quote.total'])
})

test('mergeFields: a money field with no currency is refused, as a bare @money is', function () {
  assert.throws(() => mergeFields([{ key: 'a.b', label: 'x', type: 'money' }]), /a\.b.*currency/)
  assert.throws(() => mergeFields([{ key: 'a.b', label: 'x', type: 'money', currency: 'usd' }]), /currency/)
})

test('fill: a default stands in for a null owner, and an owner may be named constructor', function () {
  const fields = mergeFields([{ key: 'contact.name', label: 'l', type: 'text', default: 'there' }])
  assert.equal(fields.fill('Hi {contact.name}', { contact: null }, { mode: 'text' }), 'Hi there')
  assert.deepEqual(mergeFields([{ key: 'constructor.name', label: 'l', type: 'text' }]).names(), { constructor: ['name'] })
})
