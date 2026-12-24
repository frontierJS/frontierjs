/*
 * contrast.spec.js — a tone clears WCAG AA in every theme, in both of the
 * jobs a tone has: as a solid fill under text, and as text itself.
 *
 * The two are separate derivations and fail apart. chip.css answers the
 * first (what color goes ON this fill), tones.css the second (what this
 * tone becomes when it IS the text). A component that mixes them up looks
 * right in the theme it was written in.
 *
 * This is the invariant with the worst failure history in the package.
 * Through v0.6 tones.css asserted `--on-bg-mix: white` regardless of hue,
 * which failed AA on 15 of the tone × theme combinations — worst 1.99:1,
 * on the primary button of a real client theme. chip.css replaced the
 * assertion with a derivation: it reads the fill's relative luminance and
 * either keeps the hue and switches to dark text, or keeps white text and
 * dims the fill to where white reaches 4.5:1.
 *
 * A derivation is the right shape precisely because it holds for hues no
 * theme has defined yet — but only as long as nothing downstream
 * reintroduces a hardcoded color. That is what this file watches.
 */

var TONES = ['primary', 'secondary', 'muted', 'info', 'success', 'warning', 'danger'];
/*
 * The themes graded: every class themes.js names, or — under `run.js --theme
 * <file>` — the one theme handed in (FJS-4194). The runner derives the list
 * and hands it over; this file kept a hard-coded copy of 17 names until then,
 * which a compiled theme could only join by an edit to the package.
 */
var THEMES = window.__FJS_GRADE_THEMES__;

/* The chip lineage — everything that renders a tone as a solid fill. */
var FILLED = [
  { name: '.btn', html: '<button class="btn TONE">Save changes</button>' },
  { name: '.pill', html: '<span class="pill TONE">99+</span>' },
  { name: '.badge.solid', html: '<span class="badge solid TONE">Overdue</span>' },
  { name: '.card.solid', html: '<article class="card solid TONE">Lead</article>' },
  { name: '.band.solid', html: '<section class="band solid TONE">Lead</section>' },
];

/*
 * A solid Block is the chip's fill, not a darker tint: maid.tech heads its
 * lead card in the brand green, and a tint of it was all the kit could say
 * (FJS-2560). Compared against .btn, which shares the untoned fallback.
 */
THEMES.forEach(function (theme) {
  test('contrast: a .solid Block in ' + theme + ' paints the fill a .btn of its tone paints', function () {
    var failures = [];
    [''].concat(TONES).forEach(function (tone) {
      var want = getComputedStyle(themed(theme, '<button class="btn ' + tone + '">x</button>')).backgroundColor;
      cleanup();
      ['card', 'tile', 'band', 'alert'].forEach(function (block) {
        var got = getComputedStyle(themed(theme, '<div class="' + block + ' solid ' + tone + '">x</div>')).backgroundColor;
        if (got !== want) failures.push('.' + block + '.solid.' + (tone || '(untoned)') + ' ' + got + ', .btn ' + want);
        cleanup();
      });
    });
    assert.equal(failures.length, 0, 'theme-' + theme + ':\n        ' + failures.join('\n        '));
  });
});

/*
 * The other job: a tone rendered as TEXT on a surface. Every one of these
 * painted --bg-mix directly until v0.16 and failed AA across most of the
 * grid — .btn.outlined on 34 of the 72 pairs, worst 1.19:1 (FJS-027). They
 * read --tone-ink now, which is the tone through the legibility window.
 *
 * Untoned is in the list because it is where the failure was first
 * measured: `.btn.outlined` with no tone class is the brand accent, and
 * that was 1.99:1 on a real client theme.
 */
var TEXTUAL = [
  { name: '.btn.outlined', html: '<button class="btn outlined TONE">Save</button>' },
  { name: '.btn.link', html: '<button class="btn link TONE">Save</button>' },
  { name: '.link', html: '<a class="link TONE" href="#x">More</a>' },
  { name: '.btn.ghost', html: '<button class="btn ghost TONE">Save</button>' },
  { name: '.btn.tinted', html: '<button class="btn tinted TONE">Save</button>' },
  { name: '.pill.tinted', html: '<span class="pill tinted TONE">Due</span>' },
  { name: '.badge', html: '<span class="badge TONE">Paid</span>' },
  { name: '.navlink[aria-current]', html: '<a class="navlink TONE" href="#x" aria-current="page">Leads</a>' },
  { name: '.field-hint', html: '<p class="field-hint TONE">Required</p>' },
  { name: '.tile-delta', html: '<div class="tile-delta TONE">+4%</div>' },
];

/*
 * Was THEMES plus notebook, which the neutral-pairs test below could not
 * take: its --ink-mute was 2.67:1 on the sunken surface. The ramp is fitted
 * now (FJS-125) and notebook is an ordinary member of the list, which is what
 * makes the exclusion impossible to forget to remove.
 */
var TEXTUAL_THEMES = THEMES;

var AA = 4.5;

/* WCAG 1.4.11: a control's own boundary is non-text contrast, 3:1. */
var AA_NON_TEXT = 3;

FILLED.forEach(function (subject) {
  THEMES.forEach(function (theme) {
    test('contrast: ' + subject.name + ' in ' + theme + ' clears AA on all seven tones', function () {
      TONES.forEach(function (tone) {
        var node = themed(theme, subject.html.replace('TONE', tone));
        var cs = getComputedStyle(node);
        var ratio = contrast(cs.color, cs.backgroundColor);

        assert.ok(
          ratio >= AA,
          subject.name + '.' + tone + ' in theme-' + theme + ' is ' +
            ratio.toFixed(2) + ':1, below AA (' + AA + ':1)' +
            '\n      text ' + toRGB(cs.color).join(',') +
            ' on fill ' + toRGB(cs.backgroundColor).join(',')
        );
        cleanup();
      });
    });
  });
});

/*
 * Hover and press. :hover cannot be forced from a page, so the declaration
 * the rule carries is read out of the CSSOM and set inline on a fresh node:
 * the test grades what the rule says, not a copy of it. The label keeps the
 * color it has at rest, and a translucent result is laid over the ground it
 * sits on.
 */
function contrastStateBackground(state) {
  var rule = allRules().filter(function (r) {
    return r.selectorText && r.selectorText.indexOf('.btn:' + state) === 0;
  })[0];
  assert.ok(rule, 'no .btn:' + state + ' rule found');
  return rule.style.getPropertyValue('background');
}

function contrastOverSurface(node, state) {
  node.style.background = contrastStateBackground(state);
  var cs = getComputedStyle(node);
  var layered = toRGB(cs.backgroundColor);
  var ground = toRGB(getComputedStyle(node).getPropertyValue('--surface').trim());
  var a = layered[3];
  return 'rgb(' + [0, 1, 2].map(function (i) {
    return Math.round(layered[i] * a + ground[i] * (1 - a));
  }).join(',') + ')';
}

THEMES.forEach(function (theme) {
  ['hover', 'active'].forEach(function (state) {
    test('contrast: a ' + state + ' button clears AA in ' + theme, function () {
      var failures = [];
      var cases = TONES.map(function (t) { return { name: t, html: '<button class="btn ' + t + '">Save</button>' }; })
        .concat(['outlined', 'ghost', 'tinted'].map(function (v) {
          return { name: v, html: '<button class="btn ' + v + '">Save</button>' };
        }));

      cases.forEach(function (c) {
        var node = themed(theme, c.html);
        var label = getComputedStyle(node).color;
        var ratio = contrast(label, contrastOverSurface(node, state));
        if (ratio < AA) failures.push(c.name + ' ' + ratio.toFixed(2) + ':1');
        cleanup();
      });

      assert.equal(failures.length, 0, state + ' in theme-' + theme + ' is below AA: ' + failures.join(', '));
    });
  });
});

/*
 * A transparent variant paints nothing of its own, so what its label
 * actually sits on is the theme surface behind it. Reading
 * backgroundColor there gives rgba(0,0,0,0) and scores every ratio
 * against black — which passes, and means nothing.
 */
function groundOf(node) {
  var cs = getComputedStyle(node);
  if (toRGB(cs.backgroundColor)[3] > 0) return cs.backgroundColor;
  return cs.getPropertyValue('--surface').trim();
}

TEXTUAL.forEach(function (subject) {
  TEXTUAL_THEMES.forEach(function (theme) {
    test('contrast: ' + subject.name + ' in ' + theme + ' clears AA untoned and on all seven tones', function () {
      var failures = [];

      [''].concat(TONES).forEach(function (tone) {
        var node = themed(theme, subject.html.replace('TONE', tone));
        var cs = getComputedStyle(node);
        var ground = groundOf(node);
        var ratio = contrast(cs.color, ground);

        if (ratio < AA) {
          failures.push(
            (tone || '(untoned)') + '  text ' + ratio.toFixed(2) + ':1' +
            '  — ' + toRGB(cs.color).join(',') + ' on ' + toRGB(ground).join(',')
          );
        }

        /*
         * The border is the whole of .outlined: at 1.99:1 the variant is
         * not being drawn, whatever the label does.
         */
        if (subject.name === '.btn.outlined') {
          var edge = contrast(cs.borderTopColor, ground);
          if (edge < AA_NON_TEXT) {
            failures.push((tone || '(untoned)') + '  border ' + edge.toFixed(2) + ':1');
          }
        }
        cleanup();
      });

      assert.equal(
        failures.length,
        0,
        subject.name + ' in theme-' + theme + ', ' + failures.length + ' below threshold:' +
          '\n        ' + failures.join('\n        ')
      );
    });
  });
});

/*
 * The .text-<tone> utilities name a tone with no tone class on the element,
 * so they cannot read --tone-ink and are not reached by the grid above.
 */
var TEXT_TONES = ['primary', 'info', 'success', 'warning', 'danger'];

TEXTUAL_THEMES.forEach(function (theme) {
  test('contrast: the .text-<tone> utilities in ' + theme + ' clear AA and match .link of their tone', function () {
    var failures = [];
    TEXT_TONES.forEach(function (tone) {
      var link = getComputedStyle(themed(theme, '<a class="link ' + tone + '" href="#x">x</a>')).color;
      cleanup();
      var node = themed(theme, '<span class="text-' + tone + '">x</span>');
      var color = getComputedStyle(node).color;
      var ratio = contrast(color, groundOf(node));
      if (ratio < AA) failures.push('.text-' + tone + ' ' + ratio.toFixed(2) + ':1');
      if (color !== link) failures.push('.text-' + tone + ' ' + color + ', .link.' + tone + ' ' + link);
      cleanup();
    });
    assert.equal(failures.length, 0, 'theme-' + theme + ':\n        ' + failures.join('\n        '));
  });
});

test('contrast: a .text-<tone> utility colors the text and leaves the fill alone', function () {
  var plain = getComputedStyle(el('<button class="btn">x</button>')).backgroundColor;
  cleanup();
  var toned = getComputedStyle(el('<button class="btn text-danger">x</button>')).backgroundColor;
  cleanup();
  assert.equal(toned, plain, '.btn.text-danger repainted its fill');
});

/*
 * The tests above fail a dark theme that keeps the light tone window on
 * every tone, and none of their messages says why: tokens.css declares
 * --tone-l-min/--tone-l-max for a light surface and CSS cannot invert them
 * from color-scheme, so a dark theme that forgets the pair renders every
 * tone as dark text on a dark ground (FJS-4198). This names the cause.
 */
test('contrast: a dark theme declares its own tone window', function () {
  var root = getComputedStyle(document.documentElement);
  var light = [root.getPropertyValue('--tone-l-min').trim(), root.getPropertyValue('--tone-l-max').trim()];
  var kept = [];

  THEMES.forEach(function (theme) {
    var cs = getComputedStyle(themed(theme, '<span>x</span>'));
    var dark = /\bdark\b/.test(cs.getPropertyValue('color-scheme'));
    var pair = [cs.getPropertyValue('--tone-l-min').trim(), cs.getPropertyValue('--tone-l-max').trim()];
    if (dark && pair[0] === light[0] && pair[1] === light[1]) kept.push('theme-' + theme);
    cleanup();
  });

  assert.equal(
    kept.length,
    0,
    'color-scheme dark but the light tone window (--tone-l-min ' + light[0] + ', --tone-l-max ' + light[1] +
      ') -- set the pair, as dark.css does:\n        ' + kept.join('\n        ')
  );
});

/*
 * The third job, and the one nothing checked: a toned BLOCK, whose text is
 * --tint-ink on --tint-surface. Both sides move with the tone, which is why
 * it reads as safe and is not — measured across the grid, sunset's warning
 * sat at 3.86:1 (FJS-288). --tint-ink now goes through the same legibility
 * window --tone-ink does.
 */
var TINTED = [
  { name: '.alert', html: '<div class="alert TONE">Careful</div>' },
  { name: '.card', html: '<article class="card TONE">Careful</article>' },
  { name: '.tile', html: '<article class="tile TONE">Careful</article>' },
];

TINTED.forEach(function (subject) {
  THEMES.forEach(function (theme) {
    test('contrast: a toned ' + subject.name + ' in ' + theme + ' clears AA on all seven tones', function () {
      var failures = [];

      TONES.forEach(function (tone) {
        var node = themed(theme, subject.html.replace('TONE', tone));
        var cs = getComputedStyle(node);
        var ratio = contrast(cs.color, groundOf(node));
        if (ratio < AA) failures.push(tone + '  ' + ratio.toFixed(2) + ':1');
        cleanup();
      });

      assert.equal(
        failures.length, 0,
        'toned ' + subject.name + ' in theme-' + theme + ':\n        ' + failures.join('\n        ')
      );
    });
  });
});

test('contrast: a tone rendered as text generalizes to a hue no theme defines', function () {
  /*
   * The sibling of the fill test below, and the same claim: --tone-ink is
   * a derivation, so a brand nobody here has seen must clear AA too. A
   * fixed table of seven tones cannot show that.
   *
   * Both windows are exercised — the shipped light default and a dark
   * theme's inverted pair — because the two are declared, not derived,
   * and a hue that reads through one can fail the other.
   */
  var hues = ['#ffff00', '#00ff00', '#c0ff3e', '#000080', '#7f7f7f', '#ff00ff', '#00ffff', '#8b4513'];

  ['default', 'dark'].forEach(function (theme) {
    hues.forEach(function (hue) {
      var node = themed(
        theme,
        '<button class="btn outlined" style="--bg-mix: ' + hue + '">Save</button>'
      );
      var cs = getComputedStyle(node);
      var ratio = contrast(cs.color, groundOf(node));
      assert.ok(
        ratio >= AA,
        'an undeclared hue ' + hue + ' rendered at ' + ratio.toFixed(2) + ':1 in theme-' +
          theme + ' — the tone-as-text window does not generalize'
      );
      cleanup();
    });
  });
});

test('contrast: --tone-ink is unset on an untoned element', function () {
  /*
   * The mechanism the whole family rests on: --bg-mix is registered with
   * no initial value, so on an untoned element --tone-ink is
   * guaranteed-invalid and `var(--tone-ink, X)` falls through to X. If it
   * ever computed to something, every untoned .ghost would silently take
   * the brand accent instead of --ink-soft, and nothing would look broken.
   */
  var node = el('<button class="btn ghost">Save</button>');
  assert.equal(prop(node, '--tone-ink'), '', '--tone-ink computed on an untoned element');
  assert.sameColor(
    style(node, 'color'),
    style(node, '--ink-soft'),
    'an untoned ghost button no longer falls back to --ink-soft'
  );
});

test('contrast: the derivation covers a hue no theme defines', function () {
  /*
   * The claim chip.css makes is not "these 42 combinations pass" — it is
   * that contrast is *derived*, so it holds for any hue. A fixed table of
   * tones cannot demonstrate that; an invented one can.
   *
   * These are chosen to straddle the branch: very light hues should keep
   * their color and take dark text, dark ones should keep white text.
   */
  var hues = [
    '#ffff00', // pure yellow — brightest case, must flip to dark text
    '#00ff00', // pure green
    '#c0ff3e', // light lime, near the Elite brand
    '#000080', // navy — dark, keeps white text
    '#7f7f7f', // mid gray, right at the branch
    '#ff00ff',
    '#00ffff',
    '#8b4513',
  ];

  hues.forEach(function (hue) {
    var node = el('<button class="btn" style="--bg-mix: ' + hue + '">Save</button>');
    var cs = getComputedStyle(node);
    var ratio = contrast(cs.color, cs.backgroundColor);
    assert.ok(
      ratio >= AA,
      'an undeclared hue ' + hue + ' rendered at ' + ratio.toFixed(2) + ':1 — ' +
        'the contrast derivation does not generalize'
    );
    cleanup();
  });
});

test('contrast: a bright fill keeps its hue and takes dark text', function () {
  /*
   * The half of the branch that matters commercially: Elite's lime brand
   * must stay lime. Dimming it to fit white text would be a "fix" that
   * silently rebrands the client.
   */
  var node = el('<button class="btn" style="--bg-mix: #ffff00">Save</button>');
  var cs = getComputedStyle(node);
  assert.sameColor(cs.backgroundColor, '#ffff00', 'a bright fill was dimmed instead of taking dark text');
  /* Dark text is text that contrasts strongly against white, not against black. */
  assert.atLeast(
    contrast(cs.color, '#ffffff'),
    AA,
    'expected dark text on a bright fill, got ' + cs.color
  );
});

test('contrast: --on-bg-mix still overrides the derivation', function () {
  /*
   * The derivation replaced --on-bg-mix as an assertion but kept it as an
   * escape hatch, which is what lets a theme pin a specific text color.
   * If the override stopped working, the only way to change chip text
   * would be to fight the luminance branch.
   */
  var node = el('<button class="btn primary" style="--on-bg-mix: #123456">Save</button>');
  assert.sameColor(style(node, 'color'), '#123456', '--on-bg-mix no longer overrides');
});

test('contrast: body text clears AA on every theme surface', function () {
  /*
   * Tones get all the attention, but the neutral pairing is what most of a
   * screen actually is. --ink on --surface, and the muted variants, have
   * never been checked.
   */
  var pairs = [
    ['--ink', '--surface'],
    ['--ink', '--surface-raised'],
    ['--ink', '--surface-sunken'],
    ['--ink-soft', '--surface'],
    ['--ink-soft', '--surface-sunken'],
    ['--ink-mute', '--surface'],
    /* .table th is --ink-mute on --surface-sunken — the tighter pairing. */
    ['--ink-mute', '--surface-sunken'],
    ['--ink-mute', '--surface-raised'],
  ];

  /*
   * Every pair is measured before anything is asserted. A per-pair assert
   * stops at the first failure and reports one number, which tells you
   * nothing about whether it is one bad token or a systemic problem — and
   * that distinction decides whether the fix is a value or a rethink.
   */
  var failures = [];

  THEMES.forEach(function (theme) {
    var probe = themed(theme, '<div>x</div>');
    var cs = getComputedStyle(probe);

    pairs.forEach(function (pair) {
      var fg = cs.getPropertyValue(pair[0]).trim();
      var bg = cs.getPropertyValue(pair[1]).trim();
      var ratio = contrast(fg, bg);

      /*
       * AA for body text is 4.5:1. The 3:1 threshold is for large text,
       * and none of these are: --ink-mute is placeholder text, table
       * headers, field hints and nav labels, all at 11–13px.
       */
      if (ratio < AA) {
        failures.push(
          'theme-' + theme + '  ' + pair[0] + ' on ' + pair[1] +
          '  ' + ratio.toFixed(2) + ':1'
        );
      }
    });
    cleanup();
  });

  assert.equal(
    failures.length,
    0,
    failures.length + ' neutral text pairs below AA:\n        ' + failures.join('\n        ')
  );
});

/*
 * ── A control's edge (WCAG 1.4.11) ──────────────────────────────────
 *
 * The field border and the focus ring are non-text contrast, 3:1 against
 * the ground beside them. The untoned border is --rule-strong, retuned per
 * theme; a toned border and the ring go through the edge window, the text
 * window widened by --tone-l-slack (FJS-D2133). A translucent edge is
 * graded laid over its ground, since that is the color a reader sees.
 */
function contrastEdge(edge, ground) {
  return contrast(over(edge, toRGB(ground)), ground);
}

THEMES.forEach(function (theme) {
  test('contrast: a .field border clears 3:1 in ' + theme + ' untoned and on all seven tones', function () {
    var failures = [];
    [''].concat(TONES).forEach(function (tone) {
      var cs = getComputedStyle(themed(theme, '<input class="field ' + tone + '" type="text">'));
      var ratio = contrastEdge(cs.borderTopColor, cs.backgroundColor);
      if (ratio < AA_NON_TEXT) failures.push((tone || '(untoned)') + '  ' + ratio.toFixed(2) + ':1');
      cleanup();
    });
    assert.equal(failures.length, 0, '.field border in theme-' + theme + ':\n        ' + failures.join('\n        '));
  });

  test('contrast: the focus ring clears 3:1 in ' + theme, function () {
    var failures = [];
    var cases = ['<button class="btn">Save</button>', '<a class="link" href="#x">More</a>', '<input class="field" type="text">']
      .concat(TONES.map(function (t) { return '<input class="field ' + t + '" type="text">'; }));
    cases.forEach(function (html) {
      var node = themed(theme, html);
      node.focus();
      var cs = getComputedStyle(node);
      var ratio = contrastEdge(cs.outlineColor, cs.getPropertyValue('--surface').trim());
      if (ratio < AA_NON_TEXT) failures.push(html.match(/class="([^"]*)"/)[1] + '  ' + ratio.toFixed(2) + ':1');
      cleanup();
    });
    assert.equal(failures.length, 0, 'focus ring in theme-' + theme + ':\n        ' + failures.join('\n        '));
  });
});

test('contrast: the edge window generalizes to a hue no theme defines', function () {
  var hues = ['#ffff00', '#00ff00', '#c0ff3e', '#000080', '#7f7f7f', '#ff00ff', '#00ffff', '#8b4513'];
  var failures = [];
  ['default', 'dark'].forEach(function (theme) {
    hues.forEach(function (hue) {
      var node = themed(theme, '<input class="field" type="text" style="--bg-mix: ' + hue + '">');
      var rest = contrastEdge(getComputedStyle(node).borderTopColor, getComputedStyle(node).backgroundColor);
      node.focus();
      var cs = getComputedStyle(node);
      var ring = contrastEdge(cs.outlineColor, cs.getPropertyValue('--surface').trim());
      if (Math.min(rest, ring) < AA_NON_TEXT) {
        failures.push(hue + ' in theme-' + theme + '  border ' + rest.toFixed(2) + ':1, ring ' + ring.toFixed(2) + ':1');
      }
      cleanup();
    });
  });
  assert.equal(failures.length, 0, 'an undeclared hue as an edge:\n        ' + failures.join('\n        '));
});

/*
 * --app-bg is the ground the frame paints behind every card, and text sits
 * on it outside any card; the pairs above name only the three surfaces. A
 * theme that leaves it unset falls back to --surface-sunken, as frame.css does.
 */
function contrastAppBg(cs) {
  return cs.getPropertyValue('--app-bg').trim() || cs.getPropertyValue('--surface-sunken').trim();
}

test('contrast: the ink ramp clears AA on --app-bg in every theme', function () {
  var failures = [];
  THEMES.forEach(function (theme) {
    var cs = getComputedStyle(themed(theme, '<div>x</div>'));
    var bg = contrastAppBg(cs);
    ['--ink', '--ink-soft', '--ink-mute'].forEach(function (ink) {
      var ratio = contrast(cs.getPropertyValue(ink).trim(), bg);
      if (ratio < AA) failures.push('theme-' + theme + '  ' + ink + '  ' + ratio.toFixed(2) + ':1');
    });
    cleanup();
  });
  assert.equal(failures.length, 0, failures.length + ' ink pairs on --app-bg below AA:\n        ' + failures.join('\n        '));
});

/*
 * ── Glass ───────────────────────────────────────────────────────────
 *
 * A glass surface lets the ground show through, and the package does not
 * know the ground — it is an app's gradient. So legibility is graded over
 * the two extremes any ground lies between: the measured fill composited
 * on pure black and on pure white. Blur only averages the ground, which
 * keeps it inside that range, so passing both is passing every ground.
 *
 * The probe children read the ramp the way a consumer does — `--ink-mute`
 * by name — so the fold to --ink-soft on glass is what is being graded.
 */
var GLASS = [
  { name: '.card.glass', html: '<div class="card glass TONE"><span>Body</span><span style="color: var(--ink-soft)">Soft</span><span style="color: var(--ink-mute)">Mute</span></div>' },
  { name: '.btn.glass', html: '<button class="btn glass TONE">Save</button>' },
  { name: '.topbar.glass', html: '<header class="topbar glass"><span style="color: var(--ink)">Body</span><span style="color: var(--ink-soft)">Soft</span><span style="color: var(--ink-mute)">Mute</span></header>' },
];

function over(fill, ground) {
  var f = toRGB(fill);
  return 'rgb(' + [0, 1, 2].map(function (i) {
    return Math.round(f[i] * f[3] + ground[i] * (1 - f[3]));
  }).join(', ') + ')';
}

test('glass: ink and ink-soft clear AA over any ground', function () {
  var failures = [];

  GLASS.forEach(function (subject) {
    THEMES.forEach(function (theme) {
      ['', 'danger', 'success'].forEach(function (tone) {
        if (tone && /topbar/.test(subject.name)) return;
        var node = themed(theme, subject.html.replace('TONE', tone));
        var fill = style(node, 'background-color');
        var inks = node.children.length ? [].slice.call(node.children) : [node];

        inks.forEach(function (ink) {
          [[0, 0, 0], [255, 255, 255]].forEach(function (ground) {
            var ratio = contrast(style(ink, 'color'), over(fill, ground));
            if (ratio < AA) {
              failures.push(
                subject.name + (tone ? '.' + tone : '') + ' "' + ink.textContent +
                '" in theme-' + theme + ' over ' + (ground[0] ? 'white' : 'black') +
                '  ' + ratio.toFixed(2) + ':1'
              );
            }
          });
        });
        cleanup();
      });
    });
  });

  assert.equal(
    failures.length,
    0,
    failures.length + ' glass text pairs below AA:\n        ' + failures.join('\n        ')
  );
});

test('glass: the fill is translucent, and the reader can make it opaque', function () {
  var node = el('<div class="card glass">x</div>');
  var a = toRGB(style(node, 'background-color'))[3];
  assert.ok(a > 0 && a < 1, '.card.glass paints an alpha of ' + a + ' — the treatment does nothing');
  cleanup();

  var guard = allRules().some(function (r) {
    return r.parentRule && r.parentRule.media &&
      /prefers-reduced-transparency/.test(r.parentRule.media.mediaText) &&
      /--glass-alpha:\s*100%\s*!important/.test(r.cssText);
  });
  assert.ok(guard, 'no prefers-reduced-transparency guard sets --glass-alpha to 100%');
});

/*
 * Inside a .solid Block --ink is the fill's own light text while --surface
 * stays the page's, so an untoned .btn.outlined that painted both was white on
 * white. It lets the fill through there; a toned one keeps its --surface.
 */
THEMES.forEach(function (theme) {
  test('contrast: an outlined button on a .solid Block in ' + theme + ' clears AA', function () {
    var failures = [];
    TONES.forEach(function (tone) {
      ['', 'danger'].forEach(function (own) {
        var btn = themed(theme, '<section class="band solid ' + tone + '"><button class="btn outlined ' + own + '">Go</button></section>')
          .querySelector('.btn');
        var cs = getComputedStyle(btn);
        var ground = toRGB(cs.backgroundColor)[3] === 0 ? getComputedStyle(btn.parentNode).backgroundColor : cs.backgroundColor;
        var ratio = contrast(cs.color, ground);
        if (ratio < AA) failures.push((own || 'untoned') + ' on ' + tone + ' ' + ratio.toFixed(2) + ':1');
        cleanup();
      });
    });
    assert.equal(failures.length, 0, failures.join(', '));
  });

  test('contrast: the chosen segment in ' + theme + ' has an edge at 3:1', function () {
    var row = themed(theme, '<div class="field-row segmented"><label><input type="radio" name="cs" checked>A</label></div>');
    var cs = getComputedStyle(row.querySelector('label'));
    var ratio = contrast(cs.borderTopColor, cs.backgroundColor);
    assert.ok(ratio >= AA_NON_TEXT, ratio.toFixed(2) + ':1');
    cleanup();
  });
});

/* The chosen Row, Item, Card and table row share one tint, and what sits on it
   is as often a muted sub-line as body text (FJS-D2596). */
THEMES.forEach(function (theme) {
  test('contrast: text and muted text on a chosen Row, Item, Card and table row in ' + theme + ' clear AA', function () {
    var failures = [];
    [
      ['.list-row', '<div class="list-row" id="g" aria-current="true"><span id="t">a</span><span id="m" class="text-muted">b</span></div>'],
      ['.item', '<ul class="items"><li class="item" id="g" aria-current="true"><span id="t">a</span><span id="m" class="item-sub">b</span></li></ul>'],
      ['.card', '<article class="card" id="g" aria-current="true"><span id="t">a</span><span id="m" class="text-muted">b</span></article>'],
      ['tr', '<table class="table"><tbody><tr aria-current="true"><td id="g"><span id="t">a</span><span id="m" class="text-muted">b</span></td></tr></tbody></table>'],
    ].forEach(function (c) {
      var box = themed(theme, '<div class="app">' + c[1] + '</div>');
      ['t', 'm'].forEach(function (id) {
        var ratio = contrast(getComputedStyle(box.querySelector('#' + id)).color, getComputedStyle(box.querySelector('#g')).backgroundColor);
        if (ratio < AA) failures.push(c[0] + ' ' + (id === 't' ? 'text' : 'muted') + ' ' + ratio.toFixed(2) + ':1');
      });
      cleanup();
    });
    assert.equal(failures.length, 0, failures.join(', '));
  });
});
