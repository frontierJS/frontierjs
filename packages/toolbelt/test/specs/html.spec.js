/*
 * html.spec.js
 *
 * `escapeHTML` -- the one escape for a value written into HTML (`FJS-4721`).
 * Hand copies drifted by leaving a character out, so the whole set is asserted.
 */

import { escapeHTML } from '../../src/html/html.js'

test('html: the five characters are escaped, for text and either quote', function () {
  assert.equal(escapeHTML(`<a b="c" d='e'>&</a>`), '&lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;&amp;&lt;/a&gt;')
})

test('html: an escape already written is escaped again, never read as markup', function () {
  assert.equal(escapeHTML('&lt;'), '&amp;lt;')
})

test('html: nullish is empty and any other value is its string', function () {
  assert.equal(escapeHTML(null), '')
  assert.equal(escapeHTML(undefined), '')
  assert.equal(escapeHTML(0), '0')
  assert.equal(escapeHTML(false), 'false')
})

test('html: the function stands alone, so its source can go into a page script', function () {
  const inPage = new Function(`return ${escapeHTML}`)()
  assert.equal(inPage(`<'>`), '&lt;&#39;&gt;')
})
