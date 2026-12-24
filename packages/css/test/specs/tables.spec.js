/*
 * tables.spec.js — row tones survive every table variant.
 *
 * A tone is a Treatment class: it is supposed to mean the same thing
 * wherever it lands, and nothing else in the system gets to silently
 * cancel it. `.table.striped` did exactly that. The stripe painted
 * `background` directly on the <td>:
 *
 *   .table.striped tbody tr:nth-child(odd) td   (0,3,3)
 *   .table tbody td                             (0,1,2)   ← the tone tint
 *
 * Same layer, so specificity decided, and a striped table lost its tint on
 * every odd row — the failed row of a striped list rendered exactly like a
 * successful one.
 *
 * The fix is not a specificity bump. Stripe and hover now set the row's
 * *base* color and the tone mixes on top of it, so the two compose instead
 * of competing: one background declaration on the cell, one place that
 * decides what is underneath it.
 */

var ROWS =
  '<table class="table">' +
  '<tbody>' +
  '<tr id="r1"><td>1</td></tr>' +
  '<tr id="r2"><td>2</td></tr>' +
  '<tr id="r3"><td>3</td></tr>' +
  '<tr id="r4"><td>4</td></tr>' +
  '</tbody></table>';

function cellBg(table, rowId) {
  return style(table.querySelector('#' + rowId + ' td'), 'background-color');
}

function rootProp(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

test('table: an untoned row paints the table background', function () {
  var t = el(ROWS);
  assert.sameColor(cellBg(t, 'r1'), rootProp('--surface'), 'plain row is not the surface color');
});

test('table: a tone on a <tr> tints its cells', function () {
  var t = el(ROWS.replace('id="r2"', 'id="r2" class="danger"'));
  assert.differentColor(
    cellBg(t, 'r2'),
    rootProp('--surface'),
    'a .danger row was not tinted at all'
  );
});

test('table: all seven tones tint a row', function () {
  /*
   * The tint derives from --bg-mix with no tone-name list, so this is
   * really asserting that no consumer has re-introduced one. Before v0.6
   * tables supported four of the seven and .muted/.secondary were silent
   * no-ops.
   */
  var tones = ['primary', 'secondary', 'muted', 'info', 'success', 'warning', 'danger'];
  var seen = {};
  tones.forEach(function (tone) {
    var t = el(ROWS.replace('id="r2"', 'id="r2" class="' + tone + '"'));
    var bg = cellBg(t, 'r2');
    assert.differentColor(bg, rootProp('--surface'), '.' + tone + ' row was not tinted');
    var key = toRGB(bg).join(',');
    assert.notOk(seen[key], '.' + tone + ' tinted identically to .' + seen[key]);
    seen[key] = tone;
    cleanup();
  });
});

/* ── The regression ──────────────────────────────────────────────────*/

test('table: .striped stripes the odd rows', function () {
  var t = el(ROWS.replace('class="table"', 'class="table striped"'));
  assert.sameColor(cellBg(t, 'r1'), rootProp('--surface-sunken'), 'odd row is not striped');
  assert.sameColor(cellBg(t, 'r2'), rootProp('--surface'), 'even row should not be striped');
});

test('table: a tone survives .striped on an odd row', function () {
  /*
   * The regression. r1 and r3 are the odd rows — the ones the stripe used
   * to overwrite. A toned row must read as toned in a striped table, or the
   * tone is not a Treatment class.
   */
  var t = el(
    ROWS.replace('class="table"', 'class="table striped"').replace('id="r1"', 'id="r1" class="danger"')
  );
  var toned = cellBg(t, 'r1');
  var plainStripe = cellBg(t, 'r3');

  assert.differentColor(
    toned,
    plainStripe,
    'a .danger row on an odd stripe is indistinguishable from an untoned striped row'
  );
});

test('table: a tone survives .striped on an even row too', function () {
  var t = el(
    ROWS.replace('class="table"', 'class="table striped"').replace('id="r2"', 'id="r2" class="danger"')
  );
  assert.differentColor(
    cellBg(t, 'r2'),
    cellBg(t, 'r4'),
    'a .danger row on an even stripe was not tinted'
  );
});

test('table: the stripe still shows through beneath a tone', function () {
  /*
   * Composition, not override: the tone mixes into whatever the row's base
   * is, so the same tone lands on a slightly different color on a striped
   * row than on a plain one. If these came out identical the stripe would
   * have been discarded rather than mixed with.
   */
  var striped = el(
    ROWS.replace('class="table"', 'class="table striped"').replace('id="r1"', 'id="r1" class="danger"')
  );
  var onStripe = cellBg(striped, 'r1');
  cleanup();

  var plain = el(ROWS.replace('id="r1"', 'id="r1" class="danger"'));
  var onPlain = cellBg(plain, 'r1');

  assert.differentColor(
    onStripe,
    onPlain,
    'the tone ignored the stripe underneath it instead of mixing with it'
  );
});

test('table: all seven tones survive .striped', function () {
  var tones = ['primary', 'secondary', 'muted', 'info', 'success', 'warning', 'danger'];
  tones.forEach(function (tone) {
    var t = el(
      ROWS.replace('class="table"', 'class="table striped"').replace('id="r1"', 'id="r1" class="' + tone + '"')
    );
    assert.differentColor(
      cellBg(t, 'r1'),
      cellBg(t, 'r3'),
      '.' + tone + ' is invisible on a striped odd row'
    );
    cleanup();
  });
});

test('table: .compact and .hover do not disturb row tones', function () {
  var t = el(
    ROWS.replace('class="table"', 'class="table compact hover striped"')
      .replace('id="r1"', 'id="r1" class="success"')
  );
  assert.differentColor(
    cellBg(t, 'r1'),
    cellBg(t, 'r3'),
    'a tone was lost once .compact and .hover joined .striped'
  );
});

test('table-wrap: a hidden header label scrolls with the table, not the page', function () {
  /*
   * A Table column with hideLabel renders its label as .visually-hidden,
   * which is position:absolute. Its containing block is the nearest
   * positioned ancestor, and when .table-wrap is not one the label escapes
   * the scroller and stretches the document to the table's full width — a
   * 721px pane measured a 2,259px page (FJS-1626).
   */
  var wrap = el(
    '<div class="table-wrap" style="width:200px">' +
    '<table class="table" style="width:2000px"><thead><tr>' +
    '<th>Name</th><th><span id="hidden" class="visually-hidden">Row actions</span></th>' +
    '</tr></thead></table></div>'
  );
  assert.equal(
    wrap.querySelector('#hidden').offsetParent,
    wrap,
    'a .visually-hidden label inside .table-wrap is positioned against the page, not the scroller'
  );
});

test('table: a <tfoot> <th> reads as a totals label, not a column head (FJS-1985)', function () {
  /*
   * `.table th` is the column-head look: uppercase, muted, 2xs. A <th> in a
   * <tfoot> labels a row, so it took that look and sat at a smaller size than
   * the footer's own <td> cells beside it.
   */
  var t = el(
    '<table class="table"><tbody><tr><td>1</td></tr></tbody>' +
    '<tfoot><tr><th id="fl" scope="row">Total</th><td id="fv">9</td></tr></tfoot></table>'
  );
  var th = t.querySelector('#fl');
  var td = t.querySelector('#fv');
  assert.equal(style(th, 'text-transform'), 'none', 'footer label is uppercased like a column head');
  assert.sameColor(style(th, 'color'), rootProp('--ink'), 'footer label is muted like a column head');
  assert.equal(style(th, 'font-size'), style(td, 'font-size'), 'footer label and footer cell differ in size');
  assert.equal(style(th, 'padding-left'), style(td, 'padding-left'), 'footer label and cell differ in padding');
});

test('table: .top reads a row from its top, and a plain table stays centred (FJS-2703)', function () {
  /*
   * A row of blocks of different heights (a card beside an address and a
   * note) wants every cell to start at the row's top. The UA's middle stands
   * otherwise, and the kit had no word to change it.
   */
  var plain = el(ROWS);
  var top = el(ROWS.replace('class="table"', 'class="table top"'));
  assert.equal(style(plain.querySelector('#r1 td'), 'vertical-align'), 'middle', 'a plain table no longer centres');
  assert.equal(style(top.querySelector('#r1 td'), 'vertical-align'), 'top', '.table.top does not read a row from its top');
});

test('table: FJS-3773 .table is not a scroll container, so a sticky th inside it sticks', function () {
  /*
   * overflow: hidden clipped the rounded corners but also made the table a
   * scroll container, so a position: sticky header resolved against a box
   * that never scrolls. overflow: clip clips the same and is not one.
   */
  var t = el(ROWS);
  var ov = style(t, 'overflow-x');
  assert.ok(ov !== 'hidden' && ov !== 'auto' && ov !== 'scroll', '.table overflow-x is ' + ov);
});

/* ── Cell tones (FJS-3764) ───────────────────────────────────────────*/

test('table: a tone on a <td> tints that cell only', function () {
  var t = el(ROWS.replace('<td>2</td>', '<td class="danger" id="c2">2</td>'));
  var cell = t.querySelector('#c2');
  assert.differentColor(style(cell, 'background-color'), rootProp('--surface'), 'a .danger cell was not tinted');
  assert.sameColor(cellBg(t, 'r1'), rootProp('--surface'), 'a toned cell tinted its neighbour row');
});

test('table: a toned cell wins over a toned row', function () {
  var t = el(ROWS.replace('<tr id="r2"><td>2</td>', '<tr id="r2" class="success"><td class="danger" id="c2">2</td>'));
  var plain = el(ROWS.replace('<tr id="r2"><td>2</td>', '<tr id="r2" class="danger"><td>2</td>'));
  assert.sameColor(style(t.querySelector('#c2'), 'background-color'), cellBg(plain, 'r2'), 'cell tone did not override the row tone');
});

test('table: a .field inside a toned cell takes the cell fill', function () {
  var t = el(ROWS.replace('<td>2</td>', '<td class="danger" id="c2"><input class="field" id="f2"></td>'));
  assert.sameColor(
    style(t.querySelector('#f2'), 'background-color'),
    style(t.querySelector('#c2'), 'background-color'),
    'a .field in a toned cell kept the untoned surface'
  );
});

test('table: a .field in an untoned cell keeps the surface', function () {
  var t = el(ROWS.replace('<td>2</td>', '<td id="c2"><input class="field" id="f2"></td>'));
  assert.sameColor(style(t.querySelector('#f2'), 'background-color'), rootProp('--surface'), 'untoned field lost the surface');
});

test('table: a .field in a toned row takes the row tint, not the surface', function () {
  var t = el(ROWS.replace('<tr id="r2"><td>2</td>', '<tr id="r2" class="danger"><td id="c2"><input class="field" id="f2"></td>'));
  assert.differentColor(style(t.querySelector('#f2'), 'background-color'), rootProp('--surface'), 'a .field in a toned row kept the surface');
});

test('table: a cell reads from the start, and .align-end on it wins (FJS-4945)', function () {
  var region = el('<div class="align-center"><table class="table"><thead><tr><th id="h">a</th><th id="he" class="align-end">b</th></tr></thead>' +
    '<tbody><tr><td id="d">1</td><td id="de" class="align-end">2</td></tr></tbody></table></div>');
  assert.equal(style(region.querySelector('#h'), 'text-align'), 'start', 'a head cell is not at the start');
  assert.equal(style(region.querySelector('#d'), 'text-align'), 'start', 'a cell takes the region\'s centering');
  assert.equal(style(region.querySelector('#he'), 'text-align'), 'end', 'a head cell ignores .align-end');
  assert.equal(style(region.querySelector('#de'), 'text-align'), 'end', 'a cell ignores .align-end');
});

test('table: a body cell sets tabular figures (FJS-D2596)', function () {
  var t = el(ROWS);
  assert.equal(style(t.querySelector('td'), 'font-variant-numeric'), 'tabular-nums');
});

test('table: aria-current marks a row, and aria-selected only in a grid (FJS-D2596)', function () {
  function bg(role, attr) {
    var t = el('<table class="table"' + role + '><tbody><tr><td id="a">1</td></tr><tr ' + attr + '><td id="b">2</td></tr></tbody></table>');
    return [style(t.querySelector('#a'), 'background-color'), style(t.querySelector('#b'), 'background-color')];
  }
  var cur = bg('', 'aria-current="true"');
  assert.differentColor(cur[1], cur[0], 'the current row looks like any other');
  var off = bg('', 'aria-current="false"');
  assert.sameColor(off[1], off[0], 'aria-current="false" painted a row');
  var sel = bg(' role="grid"', 'aria-selected="true"');
  assert.differentColor(sel[1], sel[0], 'the selected row of a grid looks like any other');
  var plain = bg('', 'aria-selected="true"');
  assert.sameColor(plain[1], plain[0], 'aria-selected drew on a table that is not a grid');
});
