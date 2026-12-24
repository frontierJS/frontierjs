/*
 * components.spec.js — the v0.8 additions: Steps, Avatar, Facts, Kbd, Code,
 * Divider, and the vertical Tabs variant.
 *
 * Each of these is a place where the system's existing rules had to be
 * applied rather than restated, so most of what is tested here is whether
 * the new piece actually joined the machinery it claims to: does the
 * avatar really get chip's auto-contrast, does a tone really reach a step
 * marker across the element-scoping boundary, does a code block really
 * scroll in its own box instead of taking the page with it.
 */

var COMPONENT_TONES = ['primary', 'secondary', 'muted', 'info', 'success', 'warning', 'danger'];
var COMPONENT_THEMES = ['default', 'sunset', 'forest', 'midnight', 'dark', 'elite', 'basecamp', 'field'];

var STEPS =
  '<ol class="steps" aria-label="Progress">' +
  '<li class="step complete" id="s1"><span class="step-marker"></span><span class="step-label">Cart</span></li>' +
  '<li class="step" aria-current="step" id="s2"><span class="step-marker"></span><span class="step-label">Shipping</span></li>' +
  '<li class="step" id="s3"><span class="step-marker"></span><span class="step-label">Payment</span></li>' +
  '</ol>';

/* ── Found by building the demo app ──────────────────────────────────*/

test('overlay: a closed <dialog> stays closed', function () {
  /*
   * Regression, and the demo app is what found it — every closed dialog
   * and drawer in the package rendered as though it were open, on load,
   * on every page that had one.
   *
   * The UA stylesheet hides a dialog with `dialog:not([open])
   * { display: none }`, and an *author* `display` beats a UA one at any
   * specificity. The surface base sets `display: block` on every
   * composite, .dialog and .drawer included, so it silently unhid them.
   *
   * frame.css already documents this exact trap for `.view[hidden]` and
   * restates the rule there. The lesson had just never been carried
   * across to the two composites that are actual <dialog> elements.
   */
  var d = el('<dialog class="dialog"><p>Confirm?</p></dialog>');
  assert.equal(style(d, 'display'), 'none', 'a closed .dialog is rendering');

  var drawer = el('<dialog class="drawer"><p>Filters</p></dialog>');
  assert.equal(style(drawer, 'display'), 'none', 'a closed .drawer is rendering');
});

test('overlay: an open <dialog> still renders', function () {
  var d = el('<dialog class="dialog" open><p>Confirm?</p></dialog>');
  assert.notEqual(style(d, 'display'), 'none', 'an open .dialog is hidden');

  var drawer = el('<dialog class="drawer" open><p>Filters</p></dialog>');
  assert.notEqual(style(drawer, 'display'), 'none', 'an open .drawer is hidden');
});

test('overlay: an open drawer is a column, and a closed one is still closed', function () {
  /*
   * The rule that lets a .surface-body between a header and a footer take
   * the remaining height instead of only its content's. It moved here from
   * a local <style> in @frontierjs/ui's Drawer.mesa, which is the file that
   * owns .drawer having the rule about .drawer.
   *
   * Both halves are the test, and the second is the one that matters: the
   * rule has to key off [open], because an author `display: flex` beats
   * the UA's `display: none` and the drawer would be on screen shut. That
   * is the same trap `a closed <dialog> stays closed` above records, and
   * it is one word away from being made again.
   */
  var open = el('<dialog class="drawer" open><p>Filters</p></dialog>');
  assert.equal(style(open, 'display'), 'flex', 'an open .drawer is not a flex box');
  assert.equal(style(open, 'flex-direction'), 'column', 'an open .drawer is not a column');

  var shut = el('<dialog class="drawer"><p>Filters</p></dialog>');
  assert.equal(style(shut, 'display'), 'none', 'the column rule unhid a closed drawer');
});

test('overlay: the guard does not hide a non-dialog .dialog', function () {
  /*
   * Scoped to the element, not the class: `[open]` means nothing on a
   * <div>, so an unscoped `:not([open])` would hide any element that
   * borrowed the class.
   */
  var div = el('<div class="dialog"><p>Confirm?</p></div>');
  assert.notEqual(style(div, 'display'), 'none', 'a non-dialog .dialog was hidden');
});

test('overlay: .raised, .outlined and .ghost all do something on a .btn', function () {
  /*
   * Found by the demo, which reached for `.btn.ghost` for every toolbar
   * and row-action button — the obvious thing to reach for, since the
   * README lists raised/outlined/ghost as Treatments, "composes onto
   * anything".
   *
   * Only .outlined was implemented on .btn. `.ghost` and `.raised` were
   * silent no-ops, so a row of ghost icon buttons rendered as a row of
   * solid primary-blue buttons. This is the same failure the v0.6 tone
   * work fixed for tones: a Treatment that only some components honor is
   * not a Treatment.
   */
  var plain = el('<button class="btn">Save</button>');
  var base = {
    bg: style(plain, 'background-color'),
    shadow: style(plain, 'box-shadow'),
  };
  cleanup();

  ['raised', 'outlined', 'ghost', 'glass', 'tinted'].forEach(function (variant) {
    var b = el('<button class="btn ' + variant + '">Save</button>');
    var changed =
      toRGB(style(b, 'background-color')).join() !== toRGB(base.bg).join() ||
      style(b, 'box-shadow') !== base.shadow;
    assert.ok(changed, '.btn.' + variant + ' is a silent no-op');
    cleanup();
  });
});

test('edge: a toned rule on the start edge of a surface, and only that edge', function () {
  /*
   * FJS-2688. An editing form or a callout marked by an accent rule on its
   * start edge could only be said as a full border or a tint, so an app
   * wrote the rule by hand in a color of its own.
   */
  ['card', 'surface', 'alert', 'tile'].forEach(function (base) {
    var n = el('<div class="' + base + ' edge danger">x</div>');
    var other = el('<div class="' + base + ' edge success">x</div>');
    var start = parseFloat(style(n, 'border-inline-start-width'));
    var end = parseFloat(style(n, 'border-inline-end-width'));
    assert.ok(start > end, '.' + base + '.edge draws no heavier rule on its start edge (' + start + 'px vs ' + end + 'px)');
    assert.notEqual(
      style(n, 'border-inline-start-color'),
      style(other, 'border-inline-start-color'),
      '.' + base + '.edge does not take the tone'
    );
    cleanup();
  });

  var plain = el('<div class="card edge">x</div>');
  var primary = el('<div class="card edge primary">x</div>');
  assert.equal(
    style(plain, 'border-inline-start-color'),
    style(primary, 'border-inline-start-color'),
    'an untoned edge is not the brand accent'
  );
  cleanup();

  var raised = el('<div class="card edge raised">x</div>');
  assert.ok(
    parseFloat(style(raised, 'border-inline-start-width')) > 0 &&
      style(raised, 'border-inline-start-color') !== 'rgba(0, 0, 0, 0)',
    '.raised erases the edge'
  );
  cleanup();

  var rtl = el('<div dir="rtl"><div class="card edge">x</div></div>');
  var rc = rtl.firstChild;
  assert.ok(
    parseFloat(style(rc, 'border-right-width')) > parseFloat(style(rc, 'border-left-width')),
    'the edge does not follow the writing direction'
  );
  cleanup();
});

test('busy: aria-busy draws the button spinner, and nothing else does', function () {
  /*
   * The attribute that announces the state is the one that draws it, so a
   * spinner a screen reader is never told about cannot be written. Two
   * ways that breaks silently: a class that draws without announcing, and
   * a selector so broad that a region of skeletons gets a spinner too.
   */
  function spins(html) {
    var n = el(html);
    var on = getComputedStyle(n, '::after').animationName !== 'none';
    cleanup();
    return on;
  }
  assert.ok(spins('<button class="btn" aria-busy="true">Save</button>'), 'a busy .btn draws no spinner');
  assert.ok(spins('<button class="btn outlined" aria-busy="true">Save</button>'), 'a busy outlined .btn draws no spinner');
  assert.notOk(spins('<button class="btn loading">Save</button>'), 'a class draws a spinner nothing announces');
  assert.notOk(spins('<button class="btn" aria-busy="false">Save</button>'), 'aria-busy="false" still spins');
  assert.notOk(spins('<div class="card" aria-busy="true"></div>'), 'a busy region of skeletons got a spinner');
});

test('pressed: aria-pressed="true" draws on every treatment, "false" draws nothing', function () {
  /*
   * A toggle button announces its state with aria-pressed, so that
   * attribute is what draws it — an app that had to show the state with a
   * tone changed what the button MEANS to say what it IS. Every treatment
   * has to show it: an outlined, ghost or link button has no fill to
   * darken, so the pressed look cannot be only a filter.
   */
  function look(html) {
    var n = el(html);
    var s = style(n, 'background-color') + '|' + style(n, 'box-shadow') + '|' + style(n, 'border-top-color');
    cleanup();
    return s;
  }
  ['', ' primary', ' outlined', ' ghost', ' link', ' glass', ' outlined danger', ' ghost info'].forEach(function (cls) {
    var rest = look('<button class="btn' + cls + '">Mine</button>');
    var on = look('<button class="btn' + cls + '" aria-pressed="true">Mine</button>');
    var off = look('<button class="btn' + cls + '" aria-pressed="false">Mine</button>');
    assert.notEqual(on, rest, '.btn' + cls + ' with aria-pressed="true" looks like one without');
    assert.equal(off, rest, '.btn' + cls + ' with aria-pressed="false" is drawn as pressed');
  });
});

test('pressed: a .pill with aria-pressed="true" draws, "false" draws nothing', function () {
  /*
   * FJS-3523. A filter chip is a <button class="pill" aria-pressed>, and the
   * attribute that announces the state must be what draws it, as on .btn.
   */
  function look(html) {
    var n = el(html);
    var s = style(n, 'background-color') + '|' + style(n, 'box-shadow') + '|' + style(n, 'filter');
    cleanup();
    return s;
  }
  ['', ' primary', ' danger'].forEach(function (cls) {
    var rest = look('<button class="pill' + cls + '">Mine</button>');
    var on = look('<button class="pill' + cls + '" aria-pressed="true">Mine</button>');
    var off = look('<button class="pill' + cls + '" aria-pressed="false">Mine</button>');
    assert.notEqual(on, rest, '.pill' + cls + ' with aria-pressed="true" looks like one without');
    assert.equal(off, rest, '.pill' + cls + ' with aria-pressed="false" is drawn as pressed');
  });
});

test('overlay: a ghost button reads its tone', function () {
  var plain = el('<button class="btn ghost">Delete</button>');
  var plainColor = style(plain, 'color');
  cleanup();

  var toned = el('<button class="btn ghost danger">Delete</button>');
  assert.differentColor(style(toned, 'color'), plainColor, '.btn.ghost.danger is not red');
});

test('form: a .switch keeps its switch shape inside a .field-check', function () {
  /*
   * Found by the demo. form-core.css documents the switch as
   *
   *   <label class="field-check"><input class="switch" role="switch">
   *
   * and then sizes every input in a .field-check to 16x16 at (0,1,1),
   * which out-specifies `.switch` at (0,1,0). So the package's own
   * documented markup rendered the switch as a small round checkbox —
   * the one control whose entire affordance is its shape.
   */
  var sw = el('<label class="field-check"><input class="switch" type="checkbox" role="switch"><span>On</span></label>', '.switch');
  var box = sw.getBoundingClientRect();
  assert.ok(box.width > box.height * 1.4, 'the switch is not a track — it rendered ' + box.width + 'x' + box.height);
  assert.ok(box.width >= 30, 'the switch was squashed to checkbox size');
});

test('form: a tone on the label reaches the switch track', function () {
  /*
   * --bg-mix is element-scoped, so a tone on the .field-check label cannot
   * be read by the input. The label derives --check-accent and the switch
   * reads that — the same crossing the checkbox already made, which the
   * switch had never been wired into.
   */
  var plain = el('<label class="field-check"><input class="switch" type="checkbox" role="switch" checked><span>On</span></label>', '.switch');
  var plainTrack = style(plain, 'background-color');
  cleanup();

  var toned = el('<label class="field-check danger"><input class="switch" type="checkbox" role="switch" checked><span>On</span></label>', '.switch');
  assert.differentColor(style(toned, 'background-color'), plainTrack, 'a tone on .field-check did not reach the switch');
});

test('form: a standalone switch still tints when checked', function () {
  /*
   * The other end of that chain: outside a .field-check there is no
   * --check-accent, so the fallback has to bottom out at a real color
   * rather than resolving to nothing.
   */
  var sw = el('<input class="switch" type="checkbox" role="switch" checked>');
  assert.differentColor(
    style(sw, 'background-color'),
    'rgba(0, 0, 0, 0)',
    'a standalone checked switch has no track color'
  );
});

test('form: a textarea grows with its value and stops at the cap', function () {
  /*
   * Three claims in one test because they only mean anything together: a
   * box that grows but never stops pushes the submit button off the
   * screen, and one that starts at the cap has not grown.
   *
   * The bounds are in `lh` so they stay N lines when the type scale or the
   * density moves. Asserting a pixel number here would pin the type scale
   * from a form test, which is the coupling tokens.css exists to prevent —
   * so the comparison is against the element's own line height.
   */
  var ta = el('<textarea class="field"></textarea>');
  if (!CSS.supports('field-sizing', 'content')) return;   /* the min-height box, unchanged */

  var lh = parseFloat(style(ta, 'line-height'));
  assert.ok(lh > 0, 'no resolvable line-height to measure against');

  var empty = ta.getBoundingClientRect().height;
  assert.atLeast(empty, lh * 4 - 1, 'an empty textarea fell below its 4lh floor');

  var lines = [];
  for (var i = 0; i < 8; i++) lines.push('line ' + i);
  ta.value = lines.join('\n');
  ta.dispatchEvent(new Event('input'));
  var grown = ta.getBoundingClientRect().height;
  assert.ok(grown > empty, 'eight lines did not grow the box past empty (' + grown + ' vs ' + empty + ')');

  var many = [];
  for (var j = 0; j < 60; j++) many.push('line ' + j);
  ta.value = many.join('\n');
  ta.dispatchEvent(new Event('input'));
  var capped = ta.getBoundingClientRect().height;
  assert.ok(
    capped <= lh * 16 + 4,
    'sixty lines blew past the 16lh cap — rendered ' + capped + ' against a cap of ' + (lh * 16)
  );
  assert.ok(capped > grown, 'the cap was already reached at eight lines, so nothing is growing');
});

test('form: a textarea\'s rows sets its floor, 4 lines only where none is stated (FJS-2798)', function () {
  /*
   * `rows` is the caller's statement of how tall the empty box is. A fixed
   * 4lh floor beat it, so rows="1" drew four lines and a compact textarea
   * could not be asked for.
   */
  if (!CSS.supports('field-sizing', 'content')) return;
  var bare = el('<textarea class="field"></textarea>');
  var lh = parseFloat(style(bare, 'line-height'));
  var one  = el('<textarea class="field" rows="1"></textarea>').getBoundingClientRect().height;
  var two  = el('<textarea class="field" rows="2"></textarea>').getBoundingClientRect().height;
  var six  = el('<textarea class="field" rows="6"></textarea>').getBoundingClientRect().height;
  var none = bare.getBoundingClientRect().height;
  assert.ok(one < lh * 2, 'rows="1" drew ' + one + 'px against a line of ' + lh);
  assert.ok(two < lh * 3, 'rows="2" drew ' + two + 'px against a line of ' + lh);
  assert.atLeast(six, lh * 6 - 1, 'rows="6" fell below six lines');
  assert.atLeast(none, lh * 4 - 1, 'a textarea with no rows lost its 4-line floor');
});

test('form: a file input\'s button is the package\'s, not the UA\'s', function () {
  /*
   * The button is a shadow part, so this is the only way to ask. It is
   * asked against a BARE input rather than one carrying .field, because
   * the bare one is the case the rule exists for — example's stocktake
   * screen writes exactly that.
   *
   * The background is compared against the RESOLVED --surface rather than
   * a literal, so a theme that moves the token moves both sides and only a
   * rule that stopped reaching the button goes red.
   */
  var input = el('<input type="file">');
  var cs = getComputedStyle(input, '::file-selector-button');

  assert.equal(cs.cursor, 'pointer', 'the file button is not pointing');
  assert.equal(
    toRGB(cs.backgroundColor).join(","),
    toRGB(prop(document.documentElement, "--surface")).join(","),
    'the file button did not take --surface — it is still the UA button'
  );
  assert.ok(
    cs.borderTopStyle === 'solid' && parseFloat(cs.borderTopWidth) > 0,
    'the file button has no border, so the rule did not reach it'
  );
  assert.ok(
    parseFloat(cs.borderTopLeftRadius) > 0,
    'the file button is square — it did not read --btn-radius'
  );
  assert.ok(
    parseFloat(cs.marginInlineEnd) > 0,
    'no gap between the button and the filename beside it'
  );
});

test('form: a long label wraps beside its checkbox and never squeezes it', function () {
  /*
   * Found by ela's public survey page (Phase Q, Q3): the service area
   * "Final Details (cleaning pavement, closing fence gate, etc.)" wrapped
   * in a two-column grid, and .field-check — inline-flex — shrank the
   * 16px box to make room for the text. The same goes for a switch.
   */
  var narrow = '<div style="inline-size: 120px">';
  var cb = el(narrow + '<label class="field-check"><input type="checkbox"><span>Final Details (cleaning pavement, closing fence gate, etc.)</span></label></div>', 'input');
  var box = cb.getBoundingClientRect();
  assert.ok(box.width >= 16 && Math.abs(box.width - box.height) < 1, 'the checkbox was squeezed to ' + box.width + 'x' + box.height);
  cleanup();

  var sw = el(narrow + '<label class="field-check"><input class="switch" type="checkbox" role="switch"><span>Text me when the crew is on the way, every visit</span></label></div>', '.switch');
  var track = sw.getBoundingClientRect();
  assert.ok(track.width > track.height * 1.4, 'the switch was squeezed to ' + track.width + 'x' + track.height);
});

test('form: a plain checkbox in a .field-check is still checkbox-sized', function () {
  var cb = el('<label class="field-check"><input type="checkbox"><span>On</span></label>', 'input');
  var box = cb.getBoundingClientRect();
  assert.equal(Math.round(box.width), 16, 'a plain checkbox lost its sizing');
});

test('a11y: a resting skip link paints nothing', function () {
  /*
   * Found by the demo, by zooming into a screenshot. The link is moved
   * off the top of the viewport with a transform, but a box-shadow paints
   * outside its box — --shadow-lg reaches 16px past the bottom edge,
   * which was enough to smear a faint gray band across the top of every
   * page that had a skip link.
   *
   * Off-screen has to mean nothing paints, not just that the box is gone.
   */
  var link = el('<a class="skip-link" href="#m">Skip to content</a>');
  assert.equal(style(link, 'box-shadow'), 'none', 'a resting skip link still casts a shadow');

  link.focus();
  assert.notEqual(style(link, 'box-shadow'), 'none', 'a focused skip link lost its elevation');
});

/* ── Steps ───────────────────────────────────────────────────────────*/

test('steps: the strip lays out horizontally, and .vertical turns it', function () {
  var h = el(STEPS);
  assert.equal(style(h, 'display'), 'flex', '.steps is not a flex strip');
  assert.equal(style(h, 'flex-direction'), 'row', '.steps should default to horizontal');
  cleanup();

  var v = el(STEPS.replace('class="steps"', 'class="steps vertical"'));
  assert.equal(style(v, 'flex-direction'), 'column', '.steps.vertical did not turn');
});

test('steps: an empty marker numbers itself, a filled one does not', function () {
  /*
   * The markup should not carry indices — inserting a step in the middle
   * would silently renumber everything after it by hand. A CSS counter
   * does it, and anything the author puts in the marker wins instead.
   */
  var auto = el(STEPS, '#s3 .step-marker');
  assert.ok(
    /counter/.test(getComputedStyle(auto, '::before').content),
    'an empty .step-marker does not self-number'
  );
  cleanup();

  var manual = el(
    STEPS.replace('<span class="step-marker"></span><span class="step-label">Payment', '<span class="step-marker">!</span><span class="step-label">Payment'),
    '#s3 .step-marker'
  );
  assert.equal(
    getComputedStyle(manual, '::before').content,
    'none',
    'a .step-marker with its own content still added a counter on top of it'
  );
});

test('steps: a hand-written marker still advances the numbering', function () {
  /*
   * Regression, and one that only a rendered page showed: the increment
   * used to live on .step-marker::before. A marker with its own content
   * sets `content: none`, so the pseudo-element is never generated and the
   * increment never runs — a single hand-written checkmark silently
   * renumbered every step after it, giving ✓, 1, 2 instead of ✓, 2, 3.
   *
   * The computed-style suite could not see it: every assertion about the
   * counter was about `content`, and `content` was correct. Only the
   * numbers on screen were wrong. Hence testing where the increment lives.
   */
  var s = el(STEPS.replace('<span class="step-marker"></span><span class="step-label">Cart', '<span class="step-marker">✓</span><span class="step-label">Cart'));

  ['#s1', '#s2', '#s3'].forEach(function (id) {
    assert.ok(
      /fjs-step/.test(style(s.querySelector(id + ' .step-marker'), 'counter-increment')),
      'the marker in ' + id + ' does not advance the counter, so later steps renumber'
    );
  });
});

test('steps: only steps after the first draw a connector', function () {
  var s = el(STEPS);
  assert.equal(
    getComputedStyle(s.querySelector('#s1'), '::before').content,
    'none',
    'the first step drew a connector reaching back to nothing'
  );
  assert.notEqual(
    getComputedStyle(s.querySelector('#s2'), '::before').content,
    'none',
    'the second step has no connector'
  );
});

test('steps: the current step is keyed off aria-current, not a class', function () {
  /*
   * Same discipline as tabs, breadcrumbs and pagination: a .current class
   * must not be able to fake the state, or the highlighted step and the
   * announced step can drift.
   */
  var real = el(STEPS, '#s2 .step-marker');
  var realBorder = style(real, 'border-top-color');
  cleanup();

  var faked = el(STEPS.replace('aria-current="step" id="s2"', 'class="current active selected" id="s2"'), '#s2 .step-marker');
  assert.differentColor(
    style(faked, 'border-top-color'),
    realBorder,
    'a .current / .active / .selected class faked the current step'
  );
});

test('steps: a completed step reads differently from an upcoming one', function () {
  var s = el(STEPS);
  var done = style(s.querySelector('#s1 .step-marker'), 'background-color');
  var todo = style(s.querySelector('#s3 .step-marker'), 'background-color');
  assert.differentColor(done, todo, 'complete and upcoming steps render identically');
});

test('steps: a tone on .steps reaches the markers', function () {
  /*
   * --bg-mix is element-scoped, so the tone on the <ol> cannot be read by
   * a marker four levels down. .steps derives --step-accent, an ordinary
   * inheriting property, and passes that down — the same shape as
   * --tab-accent, --row-tint and --check-accent.
   */
  var base = el(STEPS, '#s1 .step-marker');
  var baseBg = style(base, 'background-color');
  cleanup();

  COMPONENT_TONES.forEach(function (tone) {
    var toned = el(STEPS.replace('class="steps"', 'class="steps ' + tone + '"'), '#s1 .step-marker');
    var bg = style(toned, 'background-color');
    if (tone !== 'primary') {
      assert.differentColor(bg, baseBg, '.steps.' + tone + ' did not reach the marker');
    }
    cleanup();
  });
});

test('steps: a completed marker keeps its text readable on every tone', function () {
  /*
   * A completed marker is a solid tone fill with a number on it — the same
   * contrast problem .btn has. It is not in the chip lineage (a marker is
   * not an inline chip), so it derives contrast itself, and that
   * derivation has to hold everywhere chip's does.
   */
  var failures = [];
  COMPONENT_THEMES.forEach(function (theme) {
    COMPONENT_TONES.forEach(function (tone) {
      var m = themed(theme, STEPS.replace('class="steps"', 'class="steps ' + tone + '"'), '#s1 .step-marker');
      var cs = getComputedStyle(m);
      var ratio = contrast(cs.color, cs.backgroundColor);
      if (ratio < 4.5) {
        failures.push('theme-' + theme + ' .' + tone + '  ' + ratio.toFixed(2) + ':1');
      }
      cleanup();
    });
  });
  assert.equal(
    failures.length,
    0,
    failures.length + ' completed step markers below AA:\n        ' + failures.join('\n        ')
  );
});

/* ── Avatar ──────────────────────────────────────────────────────────*/

test('avatar: initials clear AA on every tone in every theme', function () {
  /*
   * The whole reason .avatar was added to the chip :where() list rather
   * than given its own background rule. If this fails, it fell out of the
   * lineage.
   */
  var failures = [];
  COMPONENT_THEMES.forEach(function (theme) {
    COMPONENT_TONES.forEach(function (tone) {
      var a = themed(theme, '<span class="avatar ' + tone + '">DO</span>');
      var cs = getComputedStyle(a);
      var ratio = contrast(cs.color, cs.backgroundColor);
      if (ratio < 4.5) failures.push('theme-' + theme + ' .' + tone + '  ' + ratio.toFixed(2) + ':1');
      cleanup();
    });
  });
  assert.equal(
    failures.length,
    0,
    failures.length + ' avatar initials below AA:\n        ' + failures.join('\n        ')
  );
});

test('avatar: --avatar-size drives the box and the type together', function () {
  /*
   * One token, not a size class plus a matching font-size. If they ever
   * came apart, a large avatar would render tiny initials floating in it.
   */
  var small = el('<span class="avatar" style="--avatar-size: 1.5rem">DO</span>');
  var big = el('<span class="avatar" style="--avatar-size: 4rem">DO</span>');

  assert.equal(small.getBoundingClientRect().width, 24, 'small avatar is not 1.5rem wide');
  assert.equal(small.getBoundingClientRect().height, 24, 'small avatar is not square');
  assert.equal(big.getBoundingClientRect().width, 64, 'large avatar is not 4rem wide');

  var smallType = parseFloat(style(small, 'font-size'));
  var bigType = parseFloat(style(big, 'font-size'));
  assert.ok(bigType > smallType * 2, 'font-size did not scale with --avatar-size');
});

test('avatar: an image avatar crops rather than squashing', function () {
  var img = el('<img class="avatar" alt="Dana Ortiz" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==">');
  assert.equal(style(img, 'object-fit'), 'cover', 'a non-square photo would be squashed');
  assert.equal(style(img, 'overflow'), 'hidden', 'the image would escape the avatar radius');
});

test('avatar: .avatars overlaps its members', function () {
  var group = el(
    '<div class="avatars" role="group" aria-label="Assignees">' +
    '<span class="avatar" id="a1">A</span><span class="avatar" id="a2">B</span></div>'
  );
  var second = group.querySelector('#a2');
  assert.ok(
    parseFloat(style(second, 'margin-inline-start')) < 0,
    '.avatars did not overlap its members'
  );
  assert.equal(
    parseFloat(style(group.querySelector('#a1'), 'margin-inline-start')),
    0,
    'the first avatar in a group should not be pulled left'
  );
});

test('avatar: the group ring does not shrink the avatar', function () {
  /*
   * The separator ring is an inset box-shadow rather than a border on
   * purpose: a border eats into the box, so a grouped avatar would come
   * out smaller than a lone one at the same --avatar-size.
   */
  var lone = el('<span class="avatar">A</span>');
  var loneWidth = lone.getBoundingClientRect().width;
  cleanup();

  var grouped = el('<div class="avatars"><span class="avatar">A</span></div>', '.avatar');
  assert.equal(
    grouped.getBoundingClientRect().width,
    loneWidth,
    'a grouped avatar is a different size from a lone one'
  );
});

/* ── Facts ───────────────────────────────────────────────────────────*/

var FACTS =
  '<dl class="facts">' +
  '<dt id="k1">Customer</dt><dd id="v1">Acme Corp</dd>' +
  '<dt id="k2">Status</dt><dd id="v2">Paid</dd>' +
  '</dl>';

test('facts: pairs lay out as a two-column grid', function () {
  var f = el(FACTS);
  assert.equal(style(f, 'display'), 'grid', '.facts is not a grid');
  assert.equal(
    style(f, 'grid-template-columns').split(' ').length,
    2,
    '.facts should have exactly two columns'
  );
});

test('facts: the UA indent on <dd> is removed', function () {
  /*
   * A <dd> ships with 40px of margin-inline-start from the UA stylesheet.
   * Left in place inside a grid it does not indent — it shoves the value
   * column sideways and misaligns every row. This is the single most
   * likely thing to be forgotten when styling a <dl>.
   */
  var f = el(FACTS);
  assert.equal(
    parseFloat(style(f.querySelector('#v1'), 'margin-inline-start')),
    0,
    'the UA <dd> indent is still there and is pushing the value column'
  );
});

test('facts: labels and values sit on the same baseline', function () {
  var f = el(FACTS);
  var dt = f.querySelector('#k1').getBoundingClientRect();
  var dd = f.querySelector('#v1').getBoundingClientRect();
  assert.ok(
    Math.abs(dt.top - dd.top) < 2,
    'a label and its value are on different rows — the grid flow is broken'
  );
});

test('facts: a .divided rule is continuous across both columns', function () {
  /*
   * Regression, also only visible on a rendered page. A border cannot span
   * a grid gap, so with the default column-gap the rule came out as two
   * segments with a hole between the label and value columns. `.divided`
   * drops the gap and the label carries it as padding instead.
   *
   * The existing divider test passed throughout — it asked whether a
   * border existed, and one did. It just had a hole in it.
   */
  var plain = el(FACTS);
  assert.ok(parseFloat(style(plain, 'column-gap')) > 0, 'an undivided .facts lost its column gap');
  cleanup();

  var divided = el(FACTS.replace('class="facts"', 'class="facts divided"'));
  assert.equal(
    parseFloat(style(divided, 'column-gap')),
    0,
    '.facts.divided keeps a column gap, so its rules have a hole in the middle'
  );
  assert.ok(
    parseFloat(style(divided.querySelector('#k1'), 'padding-inline-end')) > 0,
    'the gap was removed but the label has no padding to replace it'
  );
});

test('facts: .divided rules between pairs but not above the first', function () {
  var f = el(FACTS.replace('class="facts"', 'class="facts divided"'));
  assert.equal(
    style(f.querySelector('#k1'), 'border-top-style'),
    'none',
    'the first row has a rule above it, floating over nothing'
  );
  assert.notEqual(
    style(f.querySelector('#k2'), 'border-top-style'),
    'none',
    '.divided drew no rule between pairs'
  );
});

test('facts: a narrow named container stacks the pairs, whatever the viewport', function () {
  /*
   * The viewport is wide here, so only the box can say it is narrow. An
   * Aside is 20rem on a 1400px screen, and a media query never sees it.
   */
  var wide = el('<div style="container: fjs / inline-size; inline-size: 600px">' + FACTS + '</div>', '.facts');
  assert.equal(style(wide, 'grid-template-columns').split(' ').length, 2, 'a wide box lost its two columns');

  var narrow = el('<div style="container: fjs / inline-size; inline-size: 280px">' + FACTS + '</div>', '.facts');
  assert.equal(style(narrow, 'grid-template-columns').split(' ').length, 1, 'a .facts in a narrow box stays two columns');

  var divided = el(
    '<div style="container: fjs / inline-size; inline-size: 280px">' +
      FACTS.replace('class="facts"', 'class="facts divided"') +
    '</div>',
    '.facts'
  );
  assert.equal(
    style(divided.querySelector('#v1'), 'border-top-style'),
    'none',
    'a stacked .divided still rules between a label and its own value'
  );
  assert.notEqual(
    style(divided.querySelector('#k2'), 'border-top-style'),
    'none',
    'a stacked .divided lost the rule between pairs'
  );
});

/* ── Kbd, Code, Divider ──────────────────────────────────────────────*/

test('kbd: the bare element is styled, not only the class', function () {
  var bare = el('<kbd>Esc</kbd>');
  var classed = el('<span class="kbd">Esc</span>');
  assert.sameColor(
    style(bare, 'background-color'),
    style(classed, 'background-color'),
    '<kbd> and .kbd render differently'
  );
  assert.differentColor(
    style(bare, 'background-color'),
    'rgba(0, 0, 0, 0)',
    '<kbd> is unstyled'
  );
});

test('code: a block scrolls in its own box', function () {
  /*
   * Without this a single long line pushes its grid track wider than the
   * viewport and the whole page scrolls sideways — the same failure
   * .table-wrap exists to prevent.
   */
  var pre = el('<pre class="code"><code>bun run test --with-a-very-long-flag</code></pre>');
  assert.equal(style(pre, 'overflow-x'), 'auto', 'a code block does not scroll itself');
  assert.equal(style(pre, 'white-space'), 'pre', 'a code block is wrapping instead of scrolling');
});

test('prose: a fenced block keeps its scrollbar off the last line', function () {
  ['<code>', '<code language="js">'].forEach(function (open) {
    var pre = el('<div class="prose" style="width: 10rem"><pre>' + open + 'bun run test --with-a-very-long-flag-indeed</code></pre></div>', 'pre');
    var code = pre.querySelector('code');
    assert.ok(pre.scrollWidth > pre.clientWidth, open + ': the <pre> is not what scrolls');
    assert.equal(style(code, 'overflow-x'), 'visible', open + ': the <code> scrolls inside the padding');
    assert.ok(parseFloat(style(pre, 'padding-bottom')) >= 8, open + ': no room under the last line');
  });
});

test('code: an inline <code> inside a block does not double its background', function () {
  var inline = el('<p>an <code id="c">identifier</code></p>', '#c');
  assert.differentColor(
    style(inline, 'background-color'),
    'rgba(0, 0, 0, 0)',
    'inline code has no background'
  );
  cleanup();

  var nested = el('<pre class="code"><code id="c">bun run test</code></pre>', '#c');
  assert.sameColor(
    style(nested, 'background-color'),
    'rgba(0, 0, 0, 0)',
    'a <code> inside a .code block kept the inline background, doubling it'
  );
});

test('divider: <hr> loses the UA bevel', function () {
  /*
   * The UA default for <hr> is a beveled inset border, which is why an
   * unstyled rule looks like Windows 95. Removing the border and drawing
   * the line as a background is also what lets --rule retint it.
   */
  var hr = el('<hr>');
  assert.equal(style(hr, 'border-top-style'), 'none', '<hr> still has its UA border');
  assert.equal(parseFloat(style(hr, 'height')), 1, '<hr> is not a 1px line');
  assert.differentColor(style(hr, 'background-color'), 'rgba(0, 0, 0, 0)', '<hr> draws no line');
});

/* ── Pane composes with the layout primitives ────────────────────────*/

test('pane: a layout class on a Pane is not overridden', function () {
  /*
   * `components` is a later layer than `layout` and both selectors are
   * (0,1,0), so any `display` on .pane beats every layout primitive
   * outright — `class="pane stack"` laid out as a block with the gap
   * silently doing nothing. It is the collision layout.css documents for
   * `.bar.center`, and .pane is the case where the component must yield:
   * a Pane is a semantic subdivision, so it states no display at all.
   *
   * Both directions. A bare Pane must still be block — it is a <section>,
   * so the UA supplies that and nothing needs to restate it.
   */
  var bare = el('<section class="pane">body</section>');
  assert.equal(style(bare, 'display'), 'block', 'a bare Pane is not a block');
  cleanup();

  var stacked = el('<section class="pane stack">body</section>');
  assert.equal(style(stacked, 'display'), 'flex', '.pane beat .stack — the gap does nothing');
  assert.equal(
    style(stacked, 'flex-direction'),
    'column',
    'a stacked Pane is not laying its children out in a column'
  );
  assert.ok(
    parseFloat(style(stacked, 'row-gap')) > 0,
    'a stacked Pane has no gap between its children'
  );
  cleanup();

  var clustered = el('<section class="pane cluster">body</section>');
  assert.equal(style(clustered, 'display'), 'flex', '.pane beat .cluster');
});

/* ── Vertical tabs ───────────────────────────────────────────────────*/

var TABS =
  '<div class="tabs">' +
  '<div class="tablist" role="tablist">' +
  '<button class="tab" role="tab" aria-selected="true" id="t1">One</button>' +
  '<button class="tab" role="tab" aria-selected="false" id="t2">Two</button>' +
  '</div>' +
  '<article class="view" role="tabpanel" tabindex="0" id="v1">panel</article>' +
  '</div>';

test('tabs: .vertical turns the strip and moves the indicator', function () {
  var h = el(TABS, '#t1');
  var horizontalIndicator = style(h, 'border-bottom-color');
  cleanup();

  var v = el(TABS.replace('class="tabs"', 'class="tabs vertical"'));
  assert.equal(style(v, 'flex-direction'), 'row', '.tabs.vertical should put strip and panel side by side');
  assert.equal(
    style(v.querySelector('.tablist'), 'flex-direction'),
    'column',
    'the vertical tablist is still a row'
  );

  var selected = v.querySelector('#t1');
  assert.sameColor(
    style(selected, 'border-right-color'),
    horizontalIndicator,
    'the selected indicator did not move to the inline end'
  );
  assert.equal(
    style(selected, 'border-bottom-style'),
    'none',
    'the vertical tab kept its horizontal underline as well'
  );
});

test('tabs: a scrolling strip does not grow a scrollbar on the other axis', function () {
  /*
   * Found in @frontierjs/litestone's Studio, and it had shipped for four
   * versions looking like a stray widget in the corner rather than like a
   * scrollbar.
   *
   * `.tablist` scrolls sideways when there are more tabs than room. A box
   * with ONE axis non-visible promotes the other from `visible` to `auto`,
   * and `.tab` bleeds -1px so its underline lands on the strip's rule — so
   * the content is one pixel taller than the box and the horizontal strip
   * renders a VERTICAL scrollbar. Both axes therefore have to be stated.
   *
   * The vertical variant is the same defect turned ninety degrees: it needs
   * neither axis, and resetting only `overflow-x` there would leave
   * `overflow-y: hidden` standing and draw a horizontal bar instead.
   */
  var h = el(TABS, '.tablist');
  assert.equal(style(h, 'overflow-x'), 'auto', 'a crowded tab strip cannot scroll to its last tab');
  assert.equal(style(h, 'overflow-y'), 'hidden', 'the strip will draw a vertical scrollbar over its own underline');
  cleanup();

  var v = el(TABS.replace('class="tabs"', 'class="tabs vertical"'), '.tablist');
  assert.equal(style(v, 'overflow-x'), 'visible', 'a vertical strip will draw a horizontal scrollbar');
  assert.equal(style(v, 'overflow-y'), 'visible', 'a vertical strip clips its own tabs');
});

test('tabs: an overflowing strip hides its scrollbar and fades the edge that has more', function () {
  /*
   * FJS-2383. A crowded strip drew a 16px scrollbar track under the tabs, and
   * nothing but a cut-off last tab said there was more. The bar is hidden and
   * the edge fades instead -- the fade is a scroll-driven mask, so a strip that
   * fits (no scroll timeline) keeps a flat mask and fades nothing.
   */
  var many = '';
  for (var i = 0; i < 12; i++) many += '<button class="tab" role="tab">Tab number ' + i + '</button>';
  var html = '<div style="inline-size:300px"><div class="tablist" role="tablist">' + many + '</div></div>';
  var h = el(html, '.tablist');
  assert.ok(h.scrollWidth > h.clientWidth, 'fixture does not overflow');
  assert.equal(style(h, 'scrollbar-width'), 'none', 'an overflowing strip draws a scrollbar under its tabs');
  assert.equal(
    h.offsetHeight - h.clientHeight,
    parseFloat(style(h, 'border-bottom-width')),
    'the strip reserves room for a scrollbar track'
  );
  assert.notEqual(style(h, 'mask-image'), 'none', 'nothing fades the edge that has more tabs');
  var fade = h.getAnimations().filter(function (a) { return a.animationName === 'tablist-edges' })[0];
  assert.ok(fade, 'no animation drives the edge fade');
  assert.ok(
    typeof ScrollTimeline === 'undefined' || fade.timeline instanceof ScrollTimeline,
    'the edge fade is not tied to the strip\'s own scroll'
  );
  cleanup();

  var fits = el(TABS, '.tablist');
  var flat = getComputedStyle(fits).maskImage;
  assert.ok(flat, 'mask-image unreadable');
  cleanup();

  var v = el(TABS.replace('class="tabs"', 'class="tabs vertical"'), '.tablist');
  assert.equal(style(v, 'mask-image'), 'none', 'a vertical strip does not scroll sideways, so it fades nothing');
});

test('tabs: a stretch strip narrows its tabs to the column it is in', function () {
  /*
   * FJS-2383. `.stretch` set flex:1 but each tab kept padding-inline
   * var(--space-xl) and nowrap, so three short labels in a 204px sidebar
   * measured 207px and drew a scrollbar for 3px. Stretch shares the width;
   * it must not be what overflows.
   */
  var html = '<div style="inline-size:190px"><div class="tablist stretch" role="tablist">' +
    '<button class="tab" role="tab">Curves</button>' +
    '<button class="tab" role="tab">Levels</button>' +
    '<button class="tab" role="tab">HSL</button></div></div>';
  var h = el(html, '.tablist');
  assert.ok(h.scrollWidth <= h.clientWidth, 'stretch tabs overflow their column: ' + h.scrollWidth + ' > ' + h.clientWidth);
});

test('tabs: a vertical panel cannot blow the layout out sideways', function () {
  /*
   * A flex item defaults to min-inline-size: auto, so a wide table inside
   * the panel widens the track instead of scrolling. Same one line, same
   * reason, as .screen in frame.css.
   */
  var v = el(TABS.replace('class="tabs"', 'class="tabs vertical"'), '.view');
  assert.equal(
    parseFloat(style(v, 'min-inline-size')),
    0,
    'a vertical tab panel will push the page sideways on wide content'
  );
});

test('tabs: vertical selection still comes from aria-selected', function () {
  var v = el(TABS.replace('class="tabs"', 'class="tabs vertical"'));
  var real = style(v.querySelector('#t1'), 'border-right-color');
  var unselected = style(v.querySelector('#t2'), 'border-right-color');
  assert.differentColor(real, unselected, 'selected and unselected vertical tabs look identical');
  cleanup();

  var faked = el(
    TABS.replace('class="tabs"', 'class="tabs vertical"')
      .replace('aria-selected="false" id="t2"', 'class="active" id="t2"'),
    '#t2'
  );
  assert.sameColor(
    style(faked, 'border-right-color'),
    unselected,
    'an .active class faked selection on a vertical tab'
  );
});

test('code: a <code> inside any <pre> drops the inline treatment', function () {
  /*
   * `code` is styled by element, so the inline background reached
   * `<pre><code>` — the markup every markdown renderer emits — whenever the
   * <pre> carried a class other than `.code`. An inline box that wraps
   * paints one fragment per line, so a code block came out with a darker
   * stripe behind each line and read as a rendering fault.
   */
  ['highlight', 'code', ''].forEach(function (cls) {
    var pre = el('<pre' + (cls ? ' class="' + cls + '"' : '') + '><code id="k">a\nb</code></pre>');
    var k = pre.querySelector('#k');
    assert.equal(style(k, 'background-color'), 'rgba(0, 0, 0, 0)', 'pre.' + cls + ' > code kept a background');
    assert.equal(style(k, 'padding-left'), '0px', 'pre.' + cls + ' > code kept padding');
    cleanup();
  });
});

test('code: inline <code> still carries its own box', function () {
  /* The other side of the rule above — the reset must not be global. */
  var p = el('<p>an inline <code id="k">identifier</code> here</p>');
  var k = p.querySelector('#k');
  assert.differentColor(style(k, 'background-color'), 'rgba(0, 0, 0, 0)', 'inline code lost its background');
  assert.ok(parseFloat(style(k, 'padding-left')) > 0, 'inline code lost its padding');
});

/* ── An Item that is itself the control ────────────────────────────── */

test('items: a <button class="item"> is reset to the row, not to a button', function () {
  /*
   * `.items.menu` styles a row to look clickable, and an <li> is not
   * focusable and takes no keyboard — so the documented way to build a menu
   * is to put a real control INSIDE the row. Then the control arrives with a
   * UA background, border, font-size and shrink-to-fit width that the row's
   * own look cannot override, and everyone who followed the advice wrote the
   * same reset by hand. @frontierjs/ui's DropdownItem carried eight lines of
   * it, and drifted the row's gap while it was there.
   */
  var box = el(
    '<ul class="items menu" style="inline-size: 300px; font-size: 20px">' +
      '<li><button class="item" type="button">Rename</button></li>' +
      '</ul>'
  );
  var btn = box.querySelector('button.item');

  assert.equal(style(btn, 'background-color'), 'rgba(0, 0, 0, 0)', 'the UA background survived');
  assert.equal(style(btn, 'border-top-style'), 'none', 'the UA border survived');
  assert.equal(style(btn, 'font-size'), '20px', 'the button did not inherit the list type');
  assert.equal(style(btn, 'text-align'), 'start', 'a button centers its text by default');
  assert.equal(style(btn, 'cursor'), 'pointer');

  /* Full width, so the hover background covers the row rather than the word. */
  assert.ok(
    btn.getBoundingClientRect().width > 250,
    'the control did not fill the row (' + Math.round(btn.getBoundingClientRect().width) + 'px of 300)'
  );
});

test('items: the row keeps its own layout — the reset does not restate it', function () {
  /*
   * The reset is deliberately only the control parts. `.item` already owns
   * display/align/gap, and a second copy is what drifted in the kit.
   */
  var box = el('<ul class="items"><li class="item">a</li></ul>');
  var li = box.querySelector('.item');
  var gap = style(li, 'gap');

  var box2 = el('<ul class="items"><li><button class="item" type="button">a</button></li></ul>');
  assert.equal(style(box2.querySelector('button.item'), 'gap'), gap, 'a control row has a different gap');
});

test('items: a disabled control row reads as disabled', function () {
  var box = el('<ul class="items menu"><li><button class="item" type="button" disabled>x</button></li></ul>');
  var btn = box.querySelector('button.item');
  assert.equal(style(btn, 'cursor'), 'not-allowed');
  assert.ok(Number(style(btn, 'opacity')) < 1, 'a disabled row is not dimmed');
});

/*
 * ── Popover placement ──────────────────────────────────────────────
 *
 * The term was NAMED and unusable: `.popover` is absolute with no inset,
 * so outside a positioned ancestor it resolved against the page, and with
 * no inset it resolved to its STATIC position — centered on its own
 * trigger. Measured in the demo before the anchor existed: 265px tall at
 * y = -39, hanging off the top of the viewport. Both halves are the
 * package's now (FJS-132), and both are geometry, so they are measured
 * as geometry rather than as declarations.
 */

var POPOVER_HTML =
  '<div class="popover-anchor">' +
  '<button class="btn" id="trigger">Actions</button>' +
  '<article class="popover" id="pop"><div class="surface-body">Body</div></article>' +
  '</div>';

test('popover: .popover-anchor is the positioning context', function () {
  var anchor = el(POPOVER_HTML);
  assert.equal(style(anchor, 'position'), 'relative', '.popover-anchor establishes no containing block');
  assert.equal(style(anchor, 'display'), 'inline-flex', '.popover-anchor does not shrink to its trigger');
});

test('popover: inside an anchor it opens BELOW the trigger, not on it', function () {
  var anchor = el(POPOVER_HTML);
  var trigger = anchor.querySelector('#trigger').getBoundingClientRect();
  var pop = anchor.querySelector('#pop').getBoundingClientRect();

  assert.ok(
    pop.top >= trigger.bottom,
    'the popover starts at y=' + Math.round(pop.top) + ', above the trigger bottom at ' +
      Math.round(trigger.bottom) + ' — it is resolving to its static position again'
  );
  assert.ok(
    Math.abs(pop.left - trigger.left) < 1,
    'the default placement is not aligned to the trigger start edge'
  );
});

test('popover: .align-end flips it to the trigger end edge', function () {
  var anchor = el(POPOVER_HTML.replace('class="popover"', 'class="popover align-end"'));
  var trigger = anchor.querySelector('#trigger').getBoundingClientRect();
  var pop = anchor.querySelector('#pop').getBoundingClientRect();

  assert.ok(
    Math.abs(pop.right - trigger.right) < 1,
    '.align-end did not align the popover to the end edge'
  );
});

test('popover: a native [popover] is left alone inside an anchor', function () {
  /*
   * The top layer escapes every positioning context, so an inset there
   * resolves against the VIEWPORT and the anchor's placement would put a
   * menu somewhere arbitrary. The rules say :not([popover]) so the
   * stylesheet cannot fall into the trap it documents.
   */
  var anchor = el(POPOVER_HTML.replace('<article class="popover"', '<article class="popover" popover'));
  var pop = anchor.querySelector('#pop');

  assert.equal(style(pop, 'position'), 'fixed', 'a native popover lost its fixed positioning');
  /*
   * The guard is read as a selector rather than as a computed inset:
   * getComputedStyle resolves `top: auto` on a positioned, laid-out
   * element to the USED pixel value, so an unplaced popover answers a
   * number and the assertion would pass or fail on layout noise.
   */
  assert.ok(
    !pop.matches('.popover-anchor > .popover:not([popover])'),
    'the anchor placement matches a top-layer popover, where an inset resolves against the viewport'
  );
});

test('popover: outside an anchor it is still unplaced', function () {
  /*
   * The placement is scoped to the anchor rather than written on
   * `.popover`, so a popover positioned by anchor positioning or a style
   * attribute keeps its own answer. Opting into the anchor is what opts
   * into the placement.
   */
  var loose = el(POPOVER_HTML.replace('class="popover-anchor"', 'class="cluster"'));
  var trigger = loose.querySelector('#trigger').getBoundingClientRect();
  var pop = loose.querySelector('#pop').getBoundingClientRect();

  assert.equal(style(loose.querySelector('#pop'), 'position'), 'absolute', '.popover is no longer absolute');
  assert.ok(
    pop.top < trigger.bottom,
    'a popover outside an anchor was placed below its trigger anyway — the placement is on .popover ' +
      'itself, so anchor positioning and a style attribute now fight it'
  );
});

/* ── Link tabs ───────────────────────────────────────────────────────*/

var LINK_TABS =
  '<nav class="tablist" aria-label="Section">' +
  '<a class="tab" href="/a" aria-current="page" id="l1">One</a>' +
  '<a class="tab" href="/b" id="l2">Two</a>' +
  '<a class="tab" href="/c" id="l3">Three</a>' +
  '</nav>';

test('tabs: a link tab is current through aria-current, as a tab is selected through aria-selected', function () {
  /*
   * FJS-1947. A strip of routes under a page title is Tabs whose members are
   * links, so the current one answers aria-current="page" and no tabpanel is
   * announced for it.
   */
  var cur = style(el(LINK_TABS, '#l1'), 'border-bottom-color');
  var other = style(document.getElementById('l2'), 'border-bottom-color');
  assert.differentColor(cur, other, 'the current link tab looks like every other');
  assert.equal(
    style(document.getElementById('l1'), 'text-decoration-line'),
    'none',
    'a link tab is underlined like prose'
  );
  cleanup();

  var faked = el(LINK_TABS.replace('id="l2"', 'class="active" id="l2"'), '#l2');
  assert.sameColor(style(faked, 'border-bottom-color'), other, 'an .active class faked the current link tab');
});

test('tabs: .divided rules the tabs off from each other and from the title before them', function () {
  var plain = el(LINK_TABS, '#l2');
  assert.equal(parseFloat(style(plain, 'border-left-width')), 0, 'a plain tab carries a side rule');
  cleanup();

  var d = el(LINK_TABS.replace('class="tablist"', 'class="tablist divided"'), '#l2');
  assert.ok(parseFloat(style(d, 'border-left-width')) > 0, 'a divided tab has no rule before it');
  assert.equal(style(d, 'border-left-style'), 'solid', 'the rule is not drawn');
  var first = document.getElementById('l1');
  assert.ok(parseFloat(style(first, 'border-left-width')) > 0, 'the first tab is not ruled off from the title');
  assert.equal(style(d.parentNode, 'border-bottom-style'), 'none', 'a divided strip draws a baseline rule');
  assert.equal(style(first, 'border-bottom-style'), 'none', 'a divided tab draws an underline');
  assert.differentColor(
    style(first, 'color'),
    style(document.getElementById('l2'), 'color'),
    'the current divided tab is not set apart by color'
  );
});

test('meter: a <meter> is drawn as the fill bar .progress is, in the tone it is given', function () {
  /*
   * FJS-1930. The UA paints a <meter> in its own green/yellow/red bands, so
   * the tone has to reach the fill through the meter pseudos. A pseudo is a
   * child and a tone does not inherit (tones.css), so a fill reading --bg-mix
   * itself always paints the fallback; it reads the meter's --_bar-fill.
   */
  var m = el('<meter class="meter danger" id="m" value="70" max="100">70%</meter>');
  assert.equal(style(m, 'appearance'), 'none', 'the UA meter look was kept');
  assert.ok(parseFloat(style(m, 'block-size')) > 0 && parseFloat(style(m, 'block-size')) <= 16, 'the meter has no bar height');
  assert.equal(style(m, 'border-top-left-radius'), '999px', 'the meter is not pill-shaped');
  var rules = allRules().filter(function (r) {
    return r.selectorText && r.selectorText.indexOf('.meter::-webkit-meter-optimum-value') !== -1;
  });
  assert.ok(rules.length > 0 && /--_bar-fill/.test(rules[0].cssText), 'the meter fill does not read the inherited tone');
  assert.ok(style(m, '--bg-mix').trim(), 'the danger meter carries no tone');
  assert.equal(style(m, '--_bar-fill').trim(), style(m, '--bg-mix').trim(), 'the meter does not hand its tone to the fill');
  cleanup();
});

/* ── Rating ──────────────────────────────────────────────────────────*/

var RATING =
  '<fieldset class="rating" id="rt"><legend class="visually-hidden">Score</legend>' +
  [1, 2, 3, 4, 5].map(function (n) {
    return '<input type="radio" name="rt" id="rt' + n + '" value="' + n + '"' + (n === 3 ? ' checked' : '') + '>' +
      '<label for="rt' + n + '" id="rl' + n + '">' + n + ' stars</label>';
  }).join('') +
  '</fieldset>';

/* The star is the label's ::before, so a mask cutting it out does not cut the label's focus ring too. */
function ratingStar(n) {
  return getComputedStyle(document.getElementById('rl' + n), '::before').backgroundColor;
}

test('rating: the checked star and every star before it fill, and nothing after it', function () {
  /*
   * FJS-2112, ruled FJS-D1236. Native radios in reading order, so a form
   * post, arrow keys and a screen reader's "3 stars, 3 of 5" are the
   * browser's. A row reversed to reach earlier stars with `~` moves the
   * arrow keys against the picture, which is why the fill reads :has().
   */
  el(RATING);
  var bg = ratingStar;
  assert.equal(bg(1), bg(3), 'a star before the checked one is not filled');
  assert.equal(bg(4), bg(5), 'the stars after the checked one differ');
  assert.differentColor(bg(3), bg(4), 'the checked star is drawn like the empty ones');
  var input = document.getElementById('rt3');
  assert.ok(parseFloat(style(input, 'opacity')) === 0, 'the radio is drawn beside its star');
  var label = document.getElementById('rl3');
  assert.ok(parseFloat(style(label, 'inline-size')) > 0, 'a star has no box');
  assert.equal(style(label, 'color'), 'rgba(0, 0, 0, 0)', 'the label text is painted over the star');
  cleanup();
});

test('rating: a tone on the group reaches the stars, and the empty group fills nothing', function () {
  /* A tone does not inherit (tones.css), so the group hands it down as --_rating-fill. */
  el(RATING);
  var plain = ratingStar(1);
  cleanup();
  el(RATING.replace('class="rating"', 'class="rating danger"'));
  assert.differentColor(ratingStar(1), plain, 'a danger rating fills in the default tone');
  cleanup();
  el(RATING.replace(' checked', ''));
  var empty = ratingStar(1);
  assert.equal(empty, ratingStar(5), 'an unanswered rating draws a filled star');
  assert.differentColor(empty, plain, 'an empty star is the filled color');
  cleanup();
});

test('rating: a readonly rating draws --rating of --rating-max as one masked strip', function () {
  /* The display has no radios to check, and an average is fractional: 3.4 of 5. */
  var r = el('<span class="rating readonly" role="img" aria-label="3.4 of 5" style="--rating: 3.4"></span>');
  var w = parseFloat(style(r, 'inline-size'));
  var h = parseFloat(style(r, 'block-size'));
  assert.ok(h > 0 && Math.abs(w - 5 * h) < 1, 'five stars are not five star-widths wide: ' + w + ' by ' + h);
  assert.ok(/68%/.test(style(r, 'background-image')), 'the fill does not stop at 3.4 of 5: ' + style(r, 'background-image'));
  assert.ok(style(r, 'mask-image') !== 'none', 'the strip is not cut into stars');
  cleanup();
  var three = el('<span class="rating readonly" style="--rating: 3; --rating-max: 3"></span>');
  assert.ok(/100%/.test(style(three, 'background-image')), '--rating-max does not set the whole');
  cleanup();
});

/* ── The quiet defaults ─────────────────────────────────────────────── */

test('defaults: a button, a field and a segmented row are 34px', function () {
  [
    '<button class="btn">Go</button>',
    '<input class="field" type="text">',
    '<div class="field-row segmented"><label><input type="radio" name="qd">A</label></div>',
  ].forEach(function (html) {
    assert.equal(Math.round(el(html).getBoundingClientRect().height), 34, html);
    cleanup();
  });
});

test('defaults: a dialog title and a drawer title are --text-lg whatever level they are', function () {
  ['dialog', 'drawer'].forEach(function (box) {
    var node = el('<div class="' + box + '"><div class="surface-header"><h2>Title</h2></div></div>');
    assert.equal(style(node.querySelector('h2'), 'font-size'), '16px', box);
    cleanup();
  });
});

test('defaults: a toned dialog stands its body off the header band, an untoned one adds nothing', function () {
  var width = function (tone) {
    var node = el('<div class="dialog ' + tone + '"><div class="surface-header">T</div><div class="surface-body">B</div></div>');
    var w = parseFloat(style(node.querySelector('.surface-body'), 'border-top-width'));
    cleanup();
    return w;
  };
  assert.equal(width(''), 0);
  assert.ok(width('danger') > 0, 'the danger body sits against its band');
});

test('defaults: a Card ending in a paragraph keeps no UA margin under it', function () {
  var card = el('<article class="card"><h4>T</h4><p>Body</p></article>');
  assert.equal(style(card.querySelector('p'), 'margin-bottom'), '0px');
  cleanup();
});

test('alert: a strong is a title before a block, and stays in its sentence before text', function () {
  var shown = function (html) {
    var node = el('<div class="alert"><div class="alert-content">' + html + '</div></div>');
    var out = [].map.call(node.querySelectorAll('strong'), function (s) { return style(s, 'display'); }).join();
    cleanup();
    return out;
  };
  assert.equal(shown('<strong>Title</strong><p>Body</p>'), 'block');
  assert.equal(shown('<strong>Title</strong><div>On <strong>$19</strong> now</div>'), 'block,inline');
  assert.equal(shown('On <strong>$19</strong>; now <strong>$24</strong>.'), 'inline,inline');
  assert.equal(shown('<strong>overdue</strong> is not a status.'), 'inline');
});

test('defaults: a pagination-link <button> wears no UA chrome', function () {
  var node = el('<nav class="pagination"><button class="pagination-link">2</button></nav>').firstElementChild;
  assert.equal(style(node, 'border-top-style'), 'solid');
  assert.sameColor(style(node, 'background-color'), 'rgba(0, 0, 0, 0)');
  cleanup();
});
