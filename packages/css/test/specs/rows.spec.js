/*
 * rows.spec.js — a Row takes its current state from [aria-current].
 *
 * Tabs, steps, breadcrumbs, pagination and navlinks all paint the active
 * item from `aria-current`, so the announced state and the painted state
 * cannot drift. A Row did not: an app marking the selected message styled
 * it locally, with a selector of its own.
 */

var LIST =
  '<ul class="rows">' +
  '<li class="list-row" id="r1">One</li>' +
  '<li class="list-row" id="r2">Two</li>' +
  '</ul>';

function rowBg(list, id) {
  return style(list.querySelector('#' + id), 'background-color');
}

test('row: aria-current="true" paints the selected row', function () {
  var l = el(LIST.replace('id="r2"', 'id="r2" aria-current="true"'));
  assert.differentColor(rowBg(l, 'r2'), rowBg(l, 'r1'), 'the current row looks like any other');
});

test('row: aria-current="page" paints the current row too', function () {
  var l = el(LIST.replace('id="r2"', 'id="r2" aria-current="page"'));
  assert.differentColor(rowBg(l, 'r2'), rowBg(l, 'r1'), 'a page-current row is unpainted');
});

test('row: aria-current="false" is not current', function () {
  var l = el(LIST.replace('id="r2"', 'id="r2" aria-current="false"'));
  assert.sameColor(rowBg(l, 'r2'), rowBg(l, 'r1'), 'aria-current="false" painted a row');
});

test('item, card: aria-current draws, "false" does not, and aria-pressed is a button\'s (FJS-D2596)', function () {
  var box = el('<div><ul class="items"><li class="item" id="i0">a</li><li class="item" id="i1" aria-current="page">b</li>' +
    '<li class="item" id="i2" aria-current="false">c</li><li><button class="item" id="i3" aria-pressed="true">d</button></li></ul>' +
    '<article class="card" id="c0">a</article><article class="card" id="c1" aria-current="true">b</article>' +
    '<button class="card" id="c2" aria-pressed="true">c</button><button class="card" id="c3" aria-pressed="false">d</button></div>');
  function bg(id) { return style(box.querySelector('#' + id), 'background-color'); }
  assert.differentColor(bg('i1'), bg('i0'), 'a current Item looks like any other');
  assert.sameColor(bg('i2'), bg('i0'), 'aria-current="false" painted an Item');
  assert.differentColor(bg('i3'), bg('i0'), 'a pressed Item looks like any other');
  assert.differentColor(bg('c1'), bg('c0'), 'a current Card looks like any other');
  assert.differentColor(bg('c2'), bg('c0'), 'a pressed Card looks like any other');
  assert.sameColor(bg('c3'), bg('c0'), 'aria-pressed="false" painted a Card');
});

test('button: a link, row, feed item, Card and Tile drop the UA button look (FJS-4943)', function () {
  ['link', 'list-row', 'feed-item'].forEach(function (cls) {
    var b = el('<button class="' + cls + '">Hi</button>');
    assert.equal(style(b, 'background-color'), 'rgba(0, 0, 0, 0)', cls + ' keeps the UA fill');
    assert.equal(style(b, 'border-top-width'), '0px', cls + ' keeps the UA border');
    assert.equal(style(b, 'font-size'), style(b.parentElement, 'font-size'), cls + ' keeps the UA font size');
  });
  ['list-row', 'feed-item', 'card', 'tile'].forEach(function (cls) {
    var box = el('<div style="inline-size: 300px"><button class="' + cls + '">Hi</button></div>');
    assert.equal(style(box.firstChild, 'text-align'), 'start', cls + ' centers its text');
    assert.equal(Math.round(box.firstChild.getBoundingClientRect().width), 300, cls + ' shrinks to its text');
  });
});

test('button: a .btn.link keeps the button\'s own padding', function () {
  var b = el('<button class="btn">Hi</button>');
  var l = el('<button class="btn link">Hi</button>');
  assert.equal(style(l, 'font-weight'), style(b, 'font-weight'));
  assert.equal(style(l, 'display'), style(b, 'display'));
});
