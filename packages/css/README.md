# @frontierjs/css

A semantics-first design system for SaaS apps and internal tooling.
Plain CSS — no build step, no config file, and no UnoCSS *required*
(it sits under Uno happily if you run it — see below).

```bash
bun add @frontierjs/css
```

```js fragment
import '@frontierjs/css'
```

```html
<body class="theme-default">
  <button class="btn danger outlined">Delete</button>
</body>
```

---

## The idea

The system is **two halves, equally weighted**.

**Structure** — what the HTML actually *is*: which element, what ARIA, how the
pieces nest. A fixed vocabulary of terms fixes one answer per concept, so "card"
means the same thing on Monday and Thursday.

**Style** — utility-first, but **one level above Tailwind**. Tailwind utilities
are one CSS property each; these are one *UI concept* each. Same composition
model — chain single-purpose classes, no cascade fights — at a higher altitude:

```html
<!-- Tailwind / Uno -->
<button class="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded
               border border-red-600 text-red-600 bg-white">Delete</button>

<!-- FrontierJS -->
<button class="btn outlined danger">Delete</button>
```

This is **not** a component framework. In Bulma or Bootstrap, `is-primary`
belongs to `.button` and means nothing elsewhere. Here `.danger` is
free-standing — it works on a card, a `<tr>`, a field, a link, a feed dot — and
means the same thing on each.

---

## Three kinds of class

Only two of the three compose freely. Knowing which is which is most of
learning the system.

| Kind | Composes | What it names |
|---|---|---|
| **Element** | onto valid markup | *What a thing is* — `btn` `card` `field` `table` `tabs` |
| **Treatment** | onto anything | Orthogonal — the 7 tones, `raised` `outlined` `ghost` `glass` `solid` `edge` `tinted`, `stack` `cluster` |
| **Anatomy** | no — nests | *A position inside* an Element — `alert-icon`, `feed-dot`, `surface-header` |

Chaining is for Treatments. Anatomy nests:

```html
<article class="card raised danger">      <!-- Element + two Treatments -->
  <div class="surface-header">Overdue</div>   <!-- Anatomy, nested -->
  <div class="surface-body">…</div>
</article>
```

There is a fourth group worth knowing about: **scoped modifiers** that read like
Treatments and aren't. `square` only works on `btn`, `striped` only on `table`,
`divided` only on `rows`.

---

## Tones

A tone is **one variable**. Seven of them, and they work on everything that
takes a tone — no component maintains its own list.

```html
<button class="btn success">Approve</button>
<article class="card danger">Payment failed</article>
<tr class="warning"><td>Expiring soon</td></tr>
<span class="feed-dot info"></span>
```

`primary` · `secondary` · `muted` · `info` · `success` · `warning` · `danger`

**Contrast is derived, not declared.** Fill and text color are both computed
from the fill's relative luminance: bright hues keep their color and take dark
text, everything else keeps white text and is dimmed just enough to earn it.
Verified at **0 WCAG AA failures across all 42 tone × theme combinations** on
each of `btn`, `pill` and `badge` — and, because it is a derivation rather than
a table, it holds for hues no theme has defined yet. `bun run test` checks that
with eight invented ones.

Tones are **element-scoped** (`@property … inherits: false`), so an untoned
button inside a danger alert stays its own color instead of turning red.

---

## Themes

One class on any ancestor. They nest, because it is all custom-property
inheritance.

```html
<body class="theme-default">
  <header class="theme-midnight">…</header>
</body>
```

The themes are the files in `src/themes/`. What a picker shows for each —
its label, a one-line blurb, and whether it is `light` or `dark` — is data:

```js
import { THEMES } from '@frontierjs/css/themes.js'
THEMES['theme-dracula'] // { label: 'Dracula', blurb: 'Violet and pink on dark', scheme: 'dark' }
```

The suite fails when a theme file has no entry or its `scheme` disagrees with
the class's `color-scheme`, so group by `scheme` rather than keeping a list.

A theme overrides tokens, not just colors. **A theme ships no selector** —
that is the contract, and it decides what a look can be: if a design needs a
rule of its own, the token that would have carried it is missing.
`themes/press.css` exists to probe exactly that.

**`--color-accent` is a theme's second hue** without markup writing
`.secondary`. Unset, it is nothing: the tab indicator, the step marker, a
checkbox and switch inside `.field-check` read `--color-primary`, and a
`.kicker` (and the nav group label) stays muted. Set, it moves all of them; the
Kicker reads it through the tone window, since it is text. A tone on the
element still wins.

### What a theme can move, besides color

| Token | Moves |
| --- | --- |
| `--*-radius` | corners, per component |
| `--border-width` | every structural border — card, field, table, topbar, code block, tab strip. `--field-border-width` and `--table-border-width` fall back to it and can diverge |
| `--stroke-width` · `--track-size` | a line the kit draws — step connector, chevron, spinner, a code block's changed-line rule — and how thick a `.progress` or `.meter` bar is. Neither follows `--border-width` |
| `--surface-shadow` | resting elevation on the Block tier, `none` by default. `--shadow-sm/md/lg` are the ladder above it and reach everything that floats |
| `--surface-depth` | an image laid over the Block tier's and `.app`'s ground, `none` by default — a translucent radial gives a flat ground depth. `.outlined` and `.ghost` paint none. `--app-depth` is the page's own, and falls back to it |
| `--density` | the whole space ladder, uniformly |
| `--space-*-base` | the ladder's **shape** — a rung is `base × density`, so this is how a theme is tight at the small rungs and generous at the large ones |
| `--text-*` · `--leading-*` · `--font-*` | the type scale, the leading ladder, both faces |
| `--app-bg` · `--topbar-bg` · `--sidebar-bg` · `--dialog-bg` | the frame's own grounds, so the shell can differ from the content. `--dialog-bg` is a Dialog's and a Drawer's, defaulting to `--surface-raised` like every overlay. `--app-bg` feeds the `background` shorthand, so it takes a gradient |
| `--sidebar-ink-mute` | `--ink-mute` inside the Sidebar, for a theme whose `--sidebar-bg` is far enough from its other grounds to need its own. Unset, the Sidebar inherits `--ink-mute`; a Sidebar carrying a theme class of its own reads that theme's |
| `--navlink-current-bg` · `--navlink-current-ink` | the current `.navlink`'s fill and label (defaults a 12% tint of the primary, and the primary), so a theme can draw it as a solid fill with its own ink. Set both: a fill alone leaves the label on the primary |
| `--toast-bg` · `--toast-radius` | a toast's own ground and corner (defaults `--surface-raised`, `--card-radius`), so a dark pill can sit in a theme of rounded light cards; scope a ramp onto `<Toaster class="theme-dark">` |
| `--popover-bg` | a popover's own ground (defaults `--surface-raised`), so a menu can sit apart from a dialog |
| `--glass-alpha` · `--glass-blur` | the `.glass` treatment. **`--glass-alpha` is a contrast floor, not a look** — at the default 85% `--ink` and `--ink-soft` clear AA over any ground, and below it the guarantee is gone. The suite grades every shipped theme, and an app's own with `bun test/run.js contrast --theme <file>` |
| `--label-font-weight` · `--label-text-transform` · `--label-letter-spacing` | the small caps that name a region — table head, tile label, nav group. One role, one triple |
| `--heading-font-weight` · `--heading-letter-spacing` · `--heading-text-transform` | all six heading levels at once. Unset, each keeps its own optical value — h6 stays in caps, h1–h5 do not |
| `--body-letter-spacing` | body tracking, `normal` by default. Read with `--text-md` and `--leading-body` by `.app`, `.prose` and the Block tier — the places body copy is set |
| `--h1-size` … `--h6-size` | one heading level's size, without moving the `.text-*` utilities that share its `--text-*` rung. Unset, the level reads its rung |
| `--h1-ink` … `--h6-ink` | one heading level's color. Unset, the level reads `--ink`, so a theme can give h1/h2, h3/h4 and body text three different inks |
| `--motion-fast` · `--motion-base` · `--motion-enter` · `--motion-slow` · `--motion-travel` | how quickly the product moves. `--motion-travel` is a thing moving across the page — a view transition reads it, since its pseudo-elements inherit only from `:root`. `--motion-spin` and `--motion-shimmer` are the two loops |
| `--motion-ease` · `--motion-ease-out` · `--motion-ease-enter` · `--motion-ease-spring` | and how it moves. `--motion-ease-spring` is a fixed `linear()` spring that overshoots and settles |
| `--ring` · `--ring-width` · `--ring-offset` · `--ring-style` | the focus ring. **`--ring-style` takes `solid`, `dashed` or `double` and nothing else** — it is registered with `@property`, so `none` is invalid and falls back to `solid`. A theme can restyle the ring and cannot turn it off |
| `--tone-l-min` / `--tone-l-max` | the window a tone is legible as text in. **Required if you set `color-scheme: dark`** |
| `--tone-l-slack` | how far the focus ring and a toned field border may sit outside that window: they are non-text, 3:1 rather than 4.5:1 |
| `--rule-strong` | a control's edge — the untoned field border. **3:1 on `--surface`** (WCAG 1.4.11); `contrast.spec.js` grades it |

Set the rung's **base**, never the rung: `--space-2xl` written in a theme wins
on the themed element and nowhere below it, because every element recomputes
its rungs from the base and density it inherited.

A ground is a background and carries no ink, so a **dark shell in a light app**
is not `--sidebar-bg` — the labels inside still read the light ramp. Use the
mechanism that already exists:

```html
<nav class="sidebar theme-dark" aria-label="Main">
```

---

## Overriding it

Everything ships inside a cascade layer, and **unlayered CSS beats every
layer**. So your own stylesheet wins by default:

```css
/* your app.css — plain and unlayered, so it wins */
.btn { border-radius: 2px; }
td    { background: var(--surface-sunken); }
```

No `!important`, no specificity ladder. Layer order:

```
reset → tokens → themes → tones → base → layout → components → patterns → utilities → a11y
```

---

### Which variables are yours

A custom property in this package is one of three things, and the name says
which.

| | Example | You may |
| --- | --- | --- |
| **Knob** | `--bg-mix`, `--tone-fill`, `--surface-ground`, `--btn-radius` | **set** it — that is what it is for |
| **Published** | `--tone-ink`, `--tint-surface`, `--tint-rule`, `--tint-ink` | **read** it and get exactly what the components got |
| **Private** — leading `--_` | `--_fill`, `--_on-fill`, `--_surface-color` | neither |

A private one is a step in a derivation, and setting it gets you half of an
answer. `--_fill` is the background `.btn` actually paints, and `--_on-fill`
is the text color derived from the same luminance — so this:

```css
.btn { --_fill: yellow; }     /* don't */
```

repaints the button and leaves the text white on yellow at **1.07:1**,
because `--_on-fill` is still deriving from a color that is no longer there.
The knob is one step up and does both halves:

```css
.btn { --tone-fill: yellow; } /* white text becomes black, automatically */
```

Nothing stops you writing the first one — CSS has no private — but the
underscore is the package saying you are inside a derivation rather than on
its surface.

---

## Using it with UnoCSS

Uno is not required, but running it alongside is **supported** (`FJS-D99`,
which amends Invariant 13) and this is the configuration that works. Everything below was
measured against UnoCSS 66.7.5 with `presetWind3`, not inferred.

The division of labor: this package owns the **vocabulary** — a tone
(`danger`), a treatment (`outlined`), a component (`card`). Uno owns the
**one-off adjustment** — the `mt-6` on the third card that nothing else needs.
Reach for Uno when you would otherwise write a one-line override; reach for the
vocabulary when you are describing what a thing *is*.

**The good part is free.** Uno's output is unlayered and everything here is
layered, so **every Uno utility beats every component**, with no ordering
discipline and no `!important`. `class="card p-4"` gets Uno's padding. That
is the escape hatch working as designed.

**The part that will bite you is the reset.** `@unocss/reset/tailwind.css` is
also unlayered, so it beats the package's components — and because layer
priority ignores source order, importing it *first* does not help:

| | package alone | + Tailwind reset, unlayered |
| --- | --- | --- |
| `h1` font-size | 36px | **16px** |
| `.btn` background | the tone | **transparent** |
| `.btn` padding | `6px 14px` | **0** |

Import the reset **into a layer** and it behaves:

```css
/* app.css */
@layer reset, tokens, themes, tones, base, layout,
       components, patterns, utilities, uno, a11y;

@import '@unocss/reset/tailwind.css'  layer(reset);  /* first: it is a reset */
@import '@frontierjs/css';
@import 'uno.css'                     layer(uno);    /* after components … */
                                                     /* … but before a11y   */
```

`uno` goes **between `utilities` and `a11y`**, not last: utilities should beat
components, but nothing should beat `.visually-hidden` — otherwise
`class="visually-hidden w-full"` makes a screen-reader label visible.

`@unocss/reset/tailwind-compat.css` is the lighter alternative — it exists
precisely because the button-background reset breaks UI frameworks.

**Three names collide.** Uno owns them as utilities, and a generated utility
outranks the component of the same name:

| Class | Uno makes it | Fix |
| --- | --- | --- |
| `container` | `width:100%` + breakpoint max-widths, so `.container.narrow` stops narrowing | blocklist `container`, or use Uno's |
| `text-2xs…xl` | Uno's scale (14/18px) replaces this package's (13/16px) | **retune the tokens** — see below — or blocklist |
| `table`, `tab` | `display:table`, `tab-size:4` | harmless — that is what those elements already are |

```ts fragment
// uno.config.ts
export default defineConfig({
  presets: [presetWind3()],
  blocklist: ['container', /^text-(xs|sm|md|lg|xl)$/],
})
```

**The `text-*` collision has a better fix than blocklisting.**
The scale is `--text-*` tokens now, and *every* size in the package reads one —
components, patterns and the `h1`–`h6` ladder alike. So rather than picking
which set of classes wins, make them agree:

```css
:root {
  --text-xs: 0.75rem;   /* 12 — Uno text-xs */
  --text-sm: 0.875rem;  /* 14 — Uno text-sm */
  --text-md: 1rem;      /* 16 — Uno text-base */
  --text-lg: 1.125rem;  /* 18 — Uno text-lg */
  --text-xl: 1.25rem;   /* 20 — Uno text-xl */
}
```

Now `class="text-sm"` is 14px whichever generator produced the rule, and so is
a `.field` label and a `.table` cell. Note this moves the package's body size
from 14px to 16px, because that is what Uno's `text-base` means — a denser
result wants Uno's `text-sm` as the body class.

> `.shell.fixed` was a fourth collision — Uno's `fixed` is `position: fixed`,
> so installing Uno turned the shell into a fixed-positioned element. It is
> **`.shell.viewport` as of v0.10.1**. See breaking changes below.

---

## What's in the box

**Frame** `app` `shell` `topbar` `sidebar` `screen` `pane` `view`
&nbsp;&nbsp;— the application grid, with `sidebar-first` and `viewport` variants,
and `rail` — the Sidebar collapsed to its icons (+ `peek`, opening over the page)

**Inline** `btn` (+ `square`, `outlined`, `ghost`, `raised`, `glass`, `link`) ·
`pill` `badge` `link` `chip` `page` `tooltip` `avatar` `kbd` `icon`
&nbsp;&nbsp;— one lineage, shared layout and auto-contrast. `tinted` on a
`btn`, `pill` or `badge` paints it the way a toned Card is painted — the tone's
tint for ground, rule and text — and untoned it is the neutral pair. A toned
surface is tinted already, so on one it adds nothing. A `badge` is too:
`badge solid` is the filled one. An untoned `btn outlined` is neutral ink

**Surfaces** `card` `tile` `alert` `toast` `dialog` `popover` (+
`popover-anchor`, `align-end`) `drawer` `band`
&nbsp;&nbsp;— one lineage, shared background/border/radius and the tone recipe.
Wrap a popover and its trigger in `popover-anchor`: it is the positioning
context and opens the panel below the trigger. A native `[popover]` is in the
top layer and escapes it — place that one with anchor positioning

**Forms** `field` `field-group` `field-hint` `field-check` `switch`
`field-row` `field-addon`
&nbsp;&nbsp;— native validation drives the tone via `:user-invalid`, no JS

**Data** `table` (+ `table-wrap`, `striped`, `hover`, `compact`) ·
`tiles` `tile-label` `tile-value` `tile-delta` ·
`facts` (a `<dl>` of label/value pairs, + `divided`)

**Navigation** `tabs` `tablist` `tab` (+ `pills`, `stretch`, `vertical`) ·
`breadcrumb` · `pagination` `page` · `navlist` `navlink` ·
`steps` `step` (+ `step-marker`, `step-label`, `step-hint`, `complete`,
`vertical`)
&nbsp;&nbsp;— current state comes from `[aria-current]` / `[aria-selected]`,
never a class

**Patterns** `bar` `toolbar` (+ the align axis) `section` (`section-header`, `section-body`) `divider-label` · `items` `rows`
`list-row` · `feed` · `disclosure` · `avatars` · `<hr>` / `divider`
· `<pre class="code">` and inline `<code>`

**Syntax highlighting** `code[language]` and the elements inside it
&nbsp;&nbsp;— **no classes**; see below

**States** `spinner` `progress` `skeleton` `empty` · `.btn[aria-busy="true"]`

**Layout** `container` `stack` `cluster` `group` `center` `split` `grid` (+ `--grid-min`) `switcher` (+ `--switch-at`, `--fr`, `--side`)

**Axes** `align-start` `align-center` `align-end` — inherit, like `dense`/`roomy`

**Page** `band` (+ `band-media`) · `bleed` — a full-width stripe, and the escape it shares.
On a Badge, `bleed` is the status ribbon: `badge success bleed` reaches back to its
container's start edge by the `--bleed-inline` the container sets (a Card sets its own padding)

**Type** `h1`–`h6` · `text-2xs` `text-xs` `text-sm` `text-md` `text-lg` `text-xl` ·
`text-body` `text-muted` `text-primary` … 
&nbsp;&nbsp;— size and color are separate axes and chain: `class="text-sm text-muted"`

**Accessibility** `visually-hidden` (+ `focusable`) · `skip-link` · the focus
ring
&nbsp;&nbsp;— one recipe for every focusable surface, in the last layer

---

## Syntax highlighting

Code blocks are highlighted by [`glow()`](../toolbelt/) in `@frontierjs/toolbelt`,
and this package themes the result:

```js fragment
import { glow } from '@frontierjs/toolbelt/glow'

el.innerHTML = glow(source, { language: 'css', prefix: false })
```

**There is no class contract.** glow marks each token with the HTML element
that already means it — `<em>` a value, `<sup>` a comment, `<b>` an identifier,
`<strong>` a keyword — and wraps the block in `<code language="css">`, so the
whole theme is `code[language] em { … }`. Nothing to import, nothing to add to
the vocabulary, and any highlighter emitting the same shape is themed for free.

The block stands alone: `code[language]` is already a block that preserves
whitespace and scrolls, so a `<pre>` around it is correct markup rather than a
requirement.

### Retuning it

Six roles, each a `--code-*` override with a derived default:

| Variable | Marks | Default |
| --- | --- | --- |
| `--code-comment` | `<sup>` comment | `--ink-mute` |
| `--code-punct` | `<i>` punctuation | `--ink-soft` |
| `--code-name` | `<b>` identifier | `--color-primary`, clamped |
| `--code-value` | `<em>` string, number, custom property | `--color-success`, clamped |
| `--code-keyword` | `<strong>` keyword, tag, hex | a hue off `--color-primary`, clamped |
| `--code-special` | `<label>` at-rule, `!important` | `--color-danger`, clamped |

Plus `--code-ins` `--code-del` `--code-note` for whole-line callouts,
`--code-marked` and `--code-error` for the author's own marks, and
`--code-gutter` for line numbers.

### Why "clamped"

A tone is tuned as a **fill behind white text**. As text on a surface it is a
different job and mostly fails it — measured across the shipped themes,
the raw tones came in as low as 1.65:1, and only one theme had all six
roles above AA. So a tone used as text passes through a lightness window in
oklch, hue and chroma untouched:

```css
oklch(from var(--color-primary) clamp(var(--tone-l-min), l, var(--tone-l-max)) c h)
```

It is a **no-op wherever the tone already reads**, which is what keeps a
well-tuned theme looking like itself instead of being uniformly muddied by a
blend toward the ink.

The window is not the code theme's own. `--tone-ink` is the same derivation
off whatever tone the element carries, and it is what `.btn.outlined`,
`.btn.link` and a toned `.btn.ghost` color their text with — those three
painted the raw tone until v0.16 and were under AA on 34 of the 72 tone ×
theme pairs, as low as 1.19:1. Anything of your own that renders a tone as
text wants it too:

```css
.my-thing { color: var(--tone-ink, var(--ink-soft)); }
```

`--tone-ink` is unset on an untoned element, so the fallback is what you look
like with no tone class.

**A dark theme must invert the window**, because CSS cannot work it out —
relative color syntax exposes the channels of one origin color, and the
origin is the tone, not the surface it will land on:

```css
.theme-yours {
  color-scheme: dark;
  --tone-l-min: 0.74;
  --tone-l-max: 1;
}
```

## Icons

The package ships **no icons** — it sizes what it finds. Bring Iconify, Uno's
`preset-icons`, inline `<svg>`, whatever you like.

An `<svg>` with no dimensions renders at 300×150, so an unsized icon does not
look slightly off — it destroys the layout it is in. Two ways to be sized:

```html
<!-- 1. sit inside a component the package owns — nothing to add -->
<a class="navlink" href="/inbox"><svg>…</svg> Inbox</a>

<!-- 2. carry .icon — works anywhere, including your own components -->
<p>Status: <svg class="icon">…</svg> ok</p>
```

`--icon-size` (default `1.15em`) is the knob, per component or per instance.
It is in `em`, so an icon tracks the text beside it.

## The focus ring

Every focusable thing in the package rings the same way, from one rule in
`focus.css`. Three tokens are the whole API:

```css
:root {
  --ring:        var(--color-primary);  /* whole-theme ring color   */
  --ring-width:  2px;
  --ring-offset: 2px;                   /* negated for inset rings   */
}

.my-thing:focus-visible { --ring-color: rebeccapurple; }  /* one element */
```

It lives in the **last** cascade layer on purpose. A ring drawn in a component
file can be switched off by another rule in that same file without anyone
noticing — which is exactly what used to happen: `.btn.outlined` set
`box-shadow: none` for its flat look and silently erased its own focus
indicator. Layer order makes that unrepresentable, while your own unlayered CSS
can still change or remove a ring deliberately.

---

## State comes from the platform

Where a state is one the browser or a screen reader already knows about, the
CSS keys off *that*, not a class:

```css
.tab[aria-selected="true"] { … }
.navlink[aria-current="page"] { … }
.field:user-invalid { --bg-mix: var(--color-danger); }
```

A class lets the visual state and the announced state drift apart the moment
someone updates one and forgets the other. Keying off the attribute makes that
divergence unrepresentable — if it looks selected, it *is* selected as far as
assistive tech is concerned.

That last line is the entire form-validation implementation. Border, focus ring
and hint all derive from `--bg-mix` already.

**The one exception is a completed Step.** There is no ARIA token for "done",
so `.step.complete` is a styling hook with nothing behind it — a sighted user
sees three states and a screen reader user hears two. That is the single place
in the package where the markup has to say it twice:

```html
<li class="step complete">
  <span class="step-marker"></span>
  <span class="step-label">Cart<span class="visually-hidden"> — completed</span></span>
</li>
```

---

## Behavior is not included

Visual treatment is a class; keyboard, focus and ARIA management are a
component. Tabs need roving tabindex and arrow keys. Dialogs need
`showModal()`. Tooltips need Escape-to-dismiss. The CSS draws them; your app
drives them. Each file's header documents the contract it expects.

Where the platform already has the behavior, the system uses it —
`<dialog>` for modals and drawers, `<details>` for disclosure,
`<progress>` for progress bars, a real checkbox for switches.

---

## Browser support

Chrome 119+ · Safari 16.4+ · Firefox 128+

The system leans on `@property`, `color-mix()`, relative color syntax and
cascade layers. Older browsers degrade to flat colors and white text rather
than breaking, but they are not a target.

---

## Status

Alpha, and honest about it: **zero production consumers so far.** Every
vocabulary term ships CSS — checked both directions against the real CSSOM, so
a class the vocabulary does not name fails the suite — and the invariants are
covered by a checked-in test suite. But nothing has been through the friction
of a real build yet.

## One file, if you want one

The package still needs no build step. But for a CDN drop-in, a CodePen, or a
bundler you do not control, `bun run build` emits a single file:

```css
@import '@frontierjs/css/bundle.css';       /* 72 kB */
@import '@frontierjs/css/bundle.min.css';   /* 57 kB */
```

> **If you roll your own bundle, prepend the layer statement.** `bun build`
> inlines each `@import` as an `@layer name { … }` block but drops the
> `@layer a, b, c;` line that declares the *order*, so the bundle falls back to
> first-appearance order. Move one import and `.btn.text-lg` silently goes 16px
> → 14px in the bundle while the source stays 16px. `build.js` re-reads that
> statement from `index.css`, prepends it, and refuses to write a bundle
> without it.

## Breaking changes

In `docs/changes-archive/css.md`, with the reasoning. The two that move markup are
`.shell.fixed` → `.shell.viewport` and the `.text-*` utilities gaining a layer
of their own.

## Tests

```bash
bun run test              # everything
bun run test focus tone   # only matching spec files
bun run test --keep       # leave the generated page on disk to eyeball
```

Run in real headless Chrome against real computed styles —
because every invariant here *is* a computed-style invariant. Cascade layers,
`color-mix()`, `@property … inherits: false`, `:focus-visible`,
`:user-invalid`, relative luminance: none of that exists in a DOM shim, so a
jsdom test would assert on the text of the CSS instead of its effect.

No dependencies. The page computes its own results and Chrome's `--dump-dom`
carries them back; there is no puppeteer and no lockfile entry.

`test/specs/meta.spec.js` tests the harness rather than the CSS. That is not
ceremony — roughly a third of the failures in the v0.6 cycle turned out to be
bugs in the assertions, so when a result contradicts the spec, suspect the
ruler first.

## Demo

```bash
bun run demo          # → http://localhost:8040
```

A five-route SaaS admin — dashboard, table, detail, list, settings — built
strictly to the vocabulary, with the behavior contracts implemented in plain
JS. It is the reference for what real markup looks like, and its `demo.css` is
a deliberate measurement: every rule in that file is a gap in this package.
`demo/README.md` writes up what building it found.

## Docs

- **`demo/`** — a realistic app, and the findings from building it
- **`PROJECT_STATE.md`** — current state and what's worth doing next
- **`docs/`** — architecture (the two halves, the class taxonomy), file map,
  conventions, known constraints, and picking this up cold
- **`guide/`** — the interactive reference: 54 pages, every component
  live, theme switching, and `⌘K` search over every term, heading and class
  name in it. Plain HTML + plain `.js`, no build step — open
  `guide/index.html`, or `bun run demo` and go to `/guide/`
