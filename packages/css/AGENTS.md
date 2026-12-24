# @frontierjs/css — for agents

Compressed reference for writing markup against this package. The README is
written for a person reading once; this file is written for a program that must
get one component right without reading the rest.

If you are adding CSS *to* this package rather than consuming it, read
`CLAUDE.md` instead — the rules are different and the test suite enforces them.

---

## The one rule

Describe **what a thing is**, then **what is true about it**. Never how it looks.

```html
<button class="btn outlined danger">Delete</button>
```

`btn` is what it is. `outlined` and `danger` are true about it. No color, no
spacing, no size in the class list. If you are reaching for a class that names a
pixel value or a hex color, you are in the wrong package — see *Escape hatch*.

---

## Four kinds of class

This is the whole learning curve. The kinds look identical in `class=""` and
compose by different rules.

| Kind | Composes | Scope | Example |
|---|---|---|---|
| **Element** | one per element | — | `btn` `card` `table` `field` |
| **Treatment** | chain freely | anything | `danger` `outlined` `raised` `dense` |
| **Anatomy** | does not chain — **nests inside** | its owner | `alert-icon` `tile-value` |
| **Modifier** | chains, but **only onto one Element** | see table below | `striped` (Table only) |

```html
<article class="card raised danger">     <!-- Element + 2 Treatments -->
  <div class="surface-header">Overdue</div>   <!-- Anatomy, nested, not chained -->
  <div class="surface-body">…</div>
</article>
```

**Modifiers are the trap.** They read like Treatments and are not. `striped` on
a Card does nothing — no error, no warning, the page just looks slightly wrong.
`fli check` reports a class no stylesheet defines, and a real modifier on the
wrong Element is not one. The scoping table below is the only place this is
written down.

---

## Terms — in 8 tiers, `vocabulary.js` is the count

The class is the lowercased term unless stated. `(element)` means the term is
carried by an HTML element and has no class of its own.

**Base** — the two lineages everything else is built from
`chip` (inline: layout, no skin) · `surface` (block: background, border, radius, tone tint)

**Frame** — the shell, persistent across navigation
`app`<sup>body</sup> · `topbar`<sup>header</sup> · `sidebar`<sup>nav</sup> · `shell`<sup>div</sup>

**Page** — what changes when you navigate
`screen`<sup>main</sup> · `aside`<sup>aside, beside a Screen's content</sup> · `pane`<sup>section aria-labelledby</sup> · `view`<sup>article role=tabpanel</sup> · `tabs`

**Region** — grouping and wayfinding
`section` · `group` (one line, never wraps) · `prose` · `bar` · `toolbar` · `band`<sup>section</sup> · `kicker` · `lead`<sup>p</sup> · `divider`<sup>hr</sup> · `navlist`<sup>Nav</sup> · `breadcrumb` · `pagination`

**Block** — the main content citizens
`card` · `tile` · `lane` (one column of a board) · `item` · `list-row`<sup>Row</sup> · `feed` · `alert` · `steps` · `facts`<sup>dl</sup> · `code`<sup>pre</sup> · `table` · `disclosure`<sup>details</sup> · `empty`

**Inline** — chip lineage
`btn` · `link` · `pill` · `badge` · `field` · `switch` · Heading (`h1`–`h6`) · Text (`p`) · `icon` · `avatar` · `kbd` · `progress` · `meter` (how full) · `rating`<sup>fieldset of radios</sup> · `spinner` · `skeleton`

**Overlay** — top layer, animated by `overlays.css`
`dialog` · `drawer` · `popover` · `tooltip`<sup>span</sup> · `toast`

**Layout** — the only classes that are purely spatial
`stack` (vertical) · `cluster` (horizontal, wraps) · `center` · `split` · `grid` (equal columns, `--grid-min`) · `switcher` (side by side, stacked when its own box is narrow: `--switch-at`, `--fr`, `--side`) · `container`

**The parent owns the space between its children.** `card`, `screen`,
`container` and `pane` space bare sibling blocks at Stack's rung (`--space-2xl`), so a page
or a card body needs no `.stack` to keep its blocks apart, and one with `.stack`
draws the same. A `p`, `ul` or `ol` directly inside one of those, a Layout term or a
`field-group` has no margin of its own, so write no `margin: 0` on it. Any other box that holds blocks — a plain `<div>`, a component's
root — spaces nothing; give it `stack`. A row of StatCards is `tiles`, not
`cluster`.

Where the term name and class differ: **Button** → `btn`, **Nav** → `navlist`,
**Row** → `list-row`.

---

## Tones — 7, work everywhere

`primary` `secondary` `muted` `info` `success` `warning` `danger`

One variable. Works on any term that takes a tone — button, card, `<tr>`, field,
feed dot, tile delta. Contrast is **derived** from the fill's luminance, not
declared, so it is AA-safe on hues no theme has defined.

Tones are element-scoped (`inherits: false`) — an untoned button inside a
`danger` alert stays its own color. You must tone each element you want toned.

---

## Treatments — chain onto anything

**Surface look** `raised` · `outlined` · `ghost` · `glass` · `bordered` · `edge` (a toned rule on the start edge of a Surface) · `solid` (the tone as a Surface's ground, or a Badge's) · `tinted` (a quiet wash of the tone, on a Button or a Pill; a Badge is one already)
**Density** `dense` · `roomy` — these **inherit**, unlike tones. `dense` on a
Pane reaches every Card, Row and Field inside it. That asymmetry is deliberate:
a tone is a fact about one element, density is a fact about a region.
**Align** `align-start` · `align-center` · `align-end` — inherits too. Sets
`text-align`, and Stack, Cluster, Group, Bar and Toolbar place their children by
it. `align-start` is the default, so it undoes an ancestor's centering. Overlays
do not inherit it.

**Size** is density plus a type step: a compact button is `btn dense text-sm`,
and `<Button size="sm">` is the component's spelling for both. `btn sm`
draws a plain `btn`.

**Escape** `bleed` — reaches both viewport edges from inside a held-width
parent (an image in Prose, a table on a phone). A `band` does the same by
itself; they are one rule.

---

## Utilities — the whole list

| Need | Class |
|---|---|
| Text size | `text-2xs` `text-xs` `text-sm` `text-md` (body) `text-lg` `text-xl` — louder is a heading: `<h1>`–`<h6>`, or `h1` `h2` `h3` `h4` `h5` `h6` on another element |
| Text color | `text-body` `text-muted` `text-primary` `text-info` `text-success` `text-warning` `text-danger` |
| Text to one edge, a number column | `align-end` · `align-center` · `align-start` |
| Space between children, set on the parent | `gap-0` `gap-3xs` `gap-2xs` `gap-xs` `gap-sm` `gap-md` `gap-lg` `gap-xl` `gap-2xl` `gap-3xl` `gap-4xl` `gap-5xl` `gap-6xl` |
| Cut text to N lines | `clamp-1` `clamp-2` `clamp-3` |
| Hold an absolutely placed child | `relative` |
| Drop where the box is narrow | `spare` |
| Take a row's leftover width, long text included | `grow` |
| For a screen reader only | `visually-hidden`, and `skip-link` for the jump to the content |
| Inline code without the tag | `code-inline` |

Padding, margin and width have no utility, nor does flex past `grow`: pick the term that owns the
arrangement, or write the rule in the component's `<style>`.

---

## Modifiers — scoped, and silent when misapplied

The register in `vocabulary.js` lists these as modifiers but does **not** record
which term each belongs to. This table is that missing half, each row read out of
the selector that implements it. The selector is
the authority where the two disagree.

| Modifier | Selector it is written against |
|---|---|
| `square` | `.btn` — and `disabled`, where the attribute is the first choice; busy is `aria-busy="true"` and has no class |
| `striped` `compact` `hover` `top` | `.table` — `top` aligns cells to the top |
| `divided` `hover` | `.rows` — `divided` also on `.facts` |
| `pills` `stretch` | `.tablist` *(not `.tabs`)* |
| `vertical` | `.tabs` — and separately `.steps` |
| `complete` | `.step` *(the item, not `.steps`)* |
| `removable` | `.pill` — makes room for `.pill-close` |
| `segmented` | `.field-row` of radios or checkboxes — a joined row of choices |
| `readonly` | `.rating` — draws `--rating` as a score |
| `sheet` `sheet-narrow` | `.popover` — a bottom sheet, or one only on a screen under 768px |
| `circle` `text` | `.skeleton` *(not `.avatar`)* — `text` is a line of placeholder text |
| `narrow` `wide` | `.container` — and separately `.bar` |
| `viewport` `sidebar-first` | `.shell` |
| `flush` | `.screen` — no padding |
| `fill` | `.screen`, one child, under `.shell.viewport` — the page stops scrolling and its panes scroll themselves |
| `rail` | `.sidebar` — its labels go in `.navlink-text` |
| `peek` | `.sidebar.rail` — opens over the page on hover or focus |
| `menu` | `.items` *(not `.popover`)* |
| `start` `center` `end` | `.bar` / `.toolbar` — justification |
| `start` `end` `bottom` `wrap` | `.tooltip` — placement |
| `from-left` `from-right` `from-top` `from-bottom` | `.drawer` — placement |
| `bordered` | `.bar` / `.toolbar` |
| `focusable` | `.visually-hidden` |

Note `center` and `end` mean **alignment on a Bar** and **placement on a
Tooltip** — same word, two scopes, no overlap in practice because the Elements
differ. `wide` and `narrow` likewise split between Container and Bar.

For disabled state use the `disabled` attribute or `aria-disabled`, not a class —
the CSS keys off both.

---

## Anatomy — the terms with named parts

Anatomy **nests**, never chains. The critical rule: **a part is owned once and
borrowed after.** Card, Dialog, Drawer and Popover are all Surface lineage, so
they share `surface-header` / `surface-body` / `surface-footer`.

**There is no `card-header`.** This is the single most common wrong guess.

| Term | Parts |
|---|---|
| **Surface** *(borrowed by Card, Dialog, Drawer, Popover)* | `surface-header` `surface-body` `surface-footer` |
| Alert | `alert-icon` `alert-content` |
| Empty | `empty-icon` `empty-title` `empty-text` `empty-actions` |
| Tile | `tile-label` `tile-value` `tile-delta` |
| Feed | `feed-item` `feed-dot` `feed-content` |
| Steps | `step` `step-marker` `step-label` `step-hint` |
| Disclosure | `disclosure-summary` `disclosure-body` |
| Table | `table-wrap` `table-actions` |
| Field | `field-group` `field-hint` `field-row` `field-addon` `field-check` |
| Dialog | `dialog-close` *(plus Surface parts)* |
| Tabs | `tablist` `tab` |
| Nav | `navlink` `navlink-text` `navlist-label` |
| Pagination | `pagination-link` `pagination-gap` |
| Pill | `pill-close` *(needs `removable` on the Pill)* |
| Divider | `divider-label` |
| Item | `item-lead` `item-text` `item-title` `item-sub` |
| Row | `row-actions` |
| Section | `section-body` *(the `section` class is the Section itself; a `.section` in a body is the sub-section)* `section-header` |
| Toast | `toast-stack` *(one per app, not one per Toast)* |
| Tooltip | `tooltip-anchor` |
| Shell | `sidebar-footer` `sidebar-toggle` `topbar-nav` |
| Aside | `aside-toggle` |
| Lane | `lane-title` |
| Band | `band-media` |
| Drawer | `drawer-handle` *(plus Surface parts)* |
| Popover | `popover-anchor` `popover-backdrop` *(plus Surface parts)* |
| Facts | `dt` `dd` — real elements, no class, on purpose |
| Code | `code` inside `<pre class="code">` |

**Containers** — a plural class wrapping repeated children, not anatomy:
`items` (wraps Item) · `lanes` (wraps Lane) · `rows` (wraps `list-row`) · `tiles` (wraps Tile) ·
`avatars` (wraps Avatar).

---

## State comes from the platform, not from classes

Write correct ARIA and the styling is free. Do **not** invent `.active`,
`.selected`, `.current`, `.invalid` — none of them exist.

```html
<button class="tab" role="tab" aria-selected="true">…</button>
<a class="navlink" href="/inbox" aria-current="page">…</a>
<li class="step" aria-current="step">…</li>
<li class="item" aria-current="page">…</li>           <!-- also Card, Row and a <tr> -->
<button class="item" aria-pressed="true">…</button>    <!-- also a button.card -->
<tr aria-selected="true">…</tr>                        <!-- in a role="grid" table -->
<a class="pagination-link" aria-disabled="true">…</a>
<input class="field" required>            <!-- :user-invalid tones it red -->
<svg class="alert-icon" aria-hidden="true">…</svg>
```

Open/closed state is the browser's: `<dialog open>`, `<details open>`.

---

## Icons

The package ships none — it **sizes** what it finds. An `<svg>` with no
dimensions renders at 300×150 and destroys the layout. Two ways to be sized:
sit inside a component the package owns (`navlink`, `btn`, `alert-icon` — nothing
to add), or carry `class="icon"` anywhere else. Knob is `--icon-size`, default
`1.15em`, so it tracks adjacent text.

---

## Escape hatch

Everything ships inside a cascade layer and **unlayered CSS beats every layer**.
Your own stylesheet wins with no `!important` and no specificity ladder:

```css
/* app.css — plain and unlayered */
.btn { border-radius: 2px; }
```

Layer order: `reset → tokens → themes → tones → base → layout → components → patterns → utilities → a11y`

A color that is the *data* — a levels ramp from black to white, a hue swatch —
has no tone and no token, because it must not follow the theme. Declare it in a
custom property named `--data-*` and read it back: `--data-ramp:
linear-gradient(to right, black, white)`, then `background: var(--data-ramp)`.
It is the one custom property `fli check`'s `css-raw-literal` lets a raw color
sit in; a color in any other custom property is reported, so the name is graded.

For one-off spacing, either write the unlayered rule above or run UnoCSS
alongside (supported — see README §Using it with UnoCSS for the layer position,
the reset trap, and three colliding names).

A class nothing defines is silently inert, and the page looks almost right.
`fli check`'s `css-class-undefined` lists them and names the kit's spelling of
the common guesses.

---

## Themes

One class on any ancestor; they nest, because it is all custom-property
inheritance. The list, with each theme's `label`, `blurb` and `scheme`
(`light`/`dark`), is `THEMES` in `@frontierjs/css/themes.js` — read it rather
than naming themes by hand.

A theme overrides tokens, not just colors — Elite changes radii, weights,
tracking and font family.

---

## Checklist before emitting markup

1. Every element carries **at most one** Element class.
2. Every Anatomy class is **nested inside** its owner, never chained onto it.
3. Card/Dialog/Drawer/Popover use `surface-*` parts, not `card-*`.
4. No color, pixel, or size word in any class name.
5. State is an ARIA attribute, not a class.
6. Every `<svg>` is inside an owned component or carries `icon`.
7. Every modifier used appears in the scoping table against that Element.
8. Sibling blocks sit in a `card`, `screen`, `container`, `pane` or `stack`, never a bare `<div>`.

---

## Source of truth

`vocabulary.js` — `VOCAB` (terms in 8 tiers), `ANATOMY` (terms with named parts,
canonical markup), `NOT_ANATOMY` and `NOT_A_TERM` (every shipped class that is
deliberately not vocabulary, grouped by what it is instead).

Both directions are held by `test/specs/vocabulary.spec.js` and `anatomy.spec.js`
against the real CSSOM: a term with no CSS fails, and a class with no term fails.
So the vocabulary cannot drift from the stylesheet, and `test/agents.test.js`
holds this file to the vocabulary.

**One term — its meaning and its canonical markup — from an app:**

```sh
bun -e "import v from '@frontierjs/css/vocabulary.json'; const t = 'Tile'; console.log(v.terms.find(x => x.term === t), v.anatomy[t]?.markup ?? '')"
```

**To read it from code, import the JSON.** `vocabulary.js` is a classic script —
it declares `const VOCAB` at top level and exports nothing, because the guide
needs it to run before `guide.js` — so `vocabulary.json` is generated from it for
every other reader and ships alongside:

```js
import vocab from '@frontierjs/css/vocabulary.json' with { type: 'json' }

vocab.terms.find(t => t.term === 'Card')
// { term: 'Card', tier: 'Block', element: '<article>', class: 'card', meaning: … }

vocab.anatomy.Surface.parts    // [['.surface-header', 'A title strip…'], …]
vocab.anatomy.Surface.markup   // the canonical markup block
vocab.notATerm.tone            // ['primary', 'secondary', … ]
vocab.notATerm.modifier        // the scoped modifiers
```

`class` is `null` where the term has no class of its own (Heading is `<h1>`–`<h6>`;
Section and Group are structural) — that is different from the class being the
lowercased term, and the JSON keeps the two apart.

The JSON is generated (`bun run build:vocabulary`) and the suite fails if it
drifts from the source, so the two cannot disagree.

The guide (`bun run demo`, :8040) is the human reference: one page per term
plus concept pages, ⌘K search, and a *Pick a term* wizard that routes a
description to one of the vocabulary's terms.
