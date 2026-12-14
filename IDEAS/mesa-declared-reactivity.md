---
id: mesa-declared-reactivity
status: proposed
dated: 2026-11-25
---

# Idea — Mesa's reactivity rule: what is written is what re-runs

**Status: PROPOSED.** Dated 2026-11-25. Nothing here is built. Do not cite this
file as describing behavior — see `VERIFYING.md`. A ruling cites an open question
by its `Q` number.

## The problem

Mesa has never stated one rule for what a template binding, a derived `const` or
a `$:` re-runs on. The compiler guesses from the emitted text which bindings are
live (`_isReactive`), and the runtime then tracks every read inside the live ones,
through calls. So a binding's reactivity turns on spelling:

- `function label(p)` reading `n` is written once; `const label = (p) => …` and a
  no-argument `label()` are live (`FJS-4637`).
- A helper that CALLS a watched import is live under `FJS-D404`; one that READS the
  watched import directly is written once (`FJS-4636`).
- Consecutive live bindings share one `render()`, so any change re-runs all of
  them: under `$: prefs.theme`, every `{money(v)}` re-formats (`FJS-D404` measured
  1.6 ms per fire over 1,000 rows with a cached formatter, 31 ms without).
- `FJS-D381`'s cover updates a component from another component's watch,
  depending on mount order.

`FJS-D381` said a component's reactivity should be readable from its own source;
`FJS-D404` and the `FJS-1439` rule then made calls see-through, as bug fixes,
without restating the model. Probed 2026-11-25 with a six-binding screen; the
scratch harness is not kept.

## The rule

**An expression re-runs when a reactive name or property path written in its text
changes — a `let`, a prop, a derived `const`, or an import path a `$:` here watches
(RULE 44: written is not enough).
A property read is tracked, getters included. A call is a boundary: its receiver
and arguments are tracked and its body is not** — `{myValue.toFixed()}` re-runs
on `myValue`; `{here.get()}` does not, since `here` never changes and the live
read is inside `get()`. One rule for a template binding, a derived
`const`, a prop and a `$:` block. It is Svelte 3's rule, with property reads
tracked because Mesa's state lives behind getters.

| Written | Re-runs on |
| ------- | ---------- |
| `{label(n)}` | `n` |
| `{label()}` reading `n` | nothing — warned (Q3) |
| `{inRange(day)}`, local `inRange` reading `_startDate` | `day` — `_startDate` warned (Q4) |
| `{items.filter(i => i.price < max)}` | `items`, `max` (Q5) |
| `const { name } = load()`, local `load` reading `userId` | nothing — warned; once is `var` (Q6) |
| `$: { total += delta }` | `delta` — a target is a write (Q7) |
| `{(page.route, isActive(href))}` | `page.route`, `href` |
| `{money(v, prefs.currency)}` | `v`, `prefs.currency` |
| `{list.rows}`, `const rows = list.rows` | the getter's signal |
| `{here.get()}` | nothing — a call; the handle exposes `here.value` |
| `$: { other; log() }` | `other` (Q2) |

What follows from it:

- **A `const` over a property read is a live derived.** `const rows = list.rows`
  works, so `FJS-1969`'s warning and the 34 `const rows = () => list.rows`
  wrappers (25 files) lose their reason to exist.
- **`var` snapshots the name, not what is read through it.** `var here =
  presence(…)` keeps the handle from being re-created; `here.value` still tracks.
  RULE 13's wording narrows.
- **Live state on a handle is a property.** A method that answers a question takes
  its inputs as arguments — `plans.can('create', session.level)`, already how 22
  of 28 `can()` calls are written.
- **An imported helper is opaque at compile time.** The dev runtime sees its reads
  through a watched import, which is what Q3's runtime half uses.
- **Moving code into a helper changes what re-runs** unless the dependency is
  passed. This is the cost the rule accepts; Q3's warning is what keeps it loud.
- **Moving a callback into a named function is how it stops re-running.** A
  function passed by name is a value, not a call: `svc.on('*', onServer)` and
  `{@attach zone(rosterZone)}` have no triggers from the body, and Q4 warns only
  on a helper the expression CALLS. Inline, the same callback's names are triggers
  (Q5), so `const off = svc.on('*', (m, row) => …rows…)` re-subscribes on every
  change and leaks the old listener, and `{@attach zone(() => ({ items: roster }))}`
  re-attaches. Step 2.6 warns where the arrow holds the only triggers; in the
  script `var off = …` is the other spelling.

**Supersedes** `FJS-D404` (a call follows import watches), the `FJS-1439` rule (a
`const` calling a local function is derived on the strength of the call) and
`FJS-2616` (an `{@attach}` as a watched call). **Amends** `FJS-D381` (the cover
mostly goes) and VISION RULES 2, 13, 47, 60, 62, 64 and § 4.3. Closes `FJS-4636`
and `FJS-4637` by definition.

## Plan

### Phase 0 — Measure

Goal: every binding whose triggers change, by file and line, before any code moves.
Done when: a list over this repo and the linked prototype repos, each row naming
today's triggers and the rule's.

- [x] 0.1 Compile every `.mesa` file (992 here) under both classifications and diff
  the trigger sets
- [x] 0.2 The same over the 22 prototype repos that link this tree
- [x] 0.3 Per live app (ELA, TPM): the rows that would go stale

The list is regenerated, never kept: `cd packages/mesa && bun run corpus --
--triggers [--root <repo>]…` writes `.cache/mesa-triggers/<repo>/rows.txt`, each
row naming today's triggers and the rule's (`src/triggers.js` is the rule's
analyzer, `scripts/triggers.js` the comparison). Today's set is a static
estimate. Measured 2026-11-25, before Q10–Q12 are ruled:

| Class | This repo (992 files) | ELA (344) | TPM (92) | 58 outside repos |
| ----- | ---: | ---: | ---: | ---: |
| `goes-static` — live today, no trigger under the rule | 299 | 101 | 8 | 325 |
| `loses-trigger` — a helper or an import watch read it | 683 | 520 | 108 | 1,874 |
| `gains-trigger` | 477 | 376 | 87 | 1,526 |
| `goes-live` | 53 | 32 | 17 | 254 |
| `const-becomes-derived` (4.7) | 32 | 48 | 10 | 387 |
| `arrow-only-triggers` (2.6) | 493 | 382 | 84 | 1,331 |
| `block` (4.5) | 33 | 22 | 8 | 112 |
| `helper-unnamed-read` (2.1) | 1,143 | 520 | 130 | 2,372 |
| `var-assigned-after-init` (2.4) | 2 | 0 | 0 | 1 |
| `let-mutated-in-place` (2.5) | 5 | 2 | 1 | 22 |

A row that would go stale is `goes-static` or `loses-trigger`. Callback props
(`onpick={() => remove(k)}`) are 444 of this repo's 493 `arrow-only-triggers`,
445 of its 477 `gains-trigger` and 602 of its 1,143 `helper-unnamed-read`: Q10
and Q11 decide whether those are rows at all.

### Phase 1 — Compiler

Goal: the rule, emitted.
Done when: `bun run test` in `packages/mesa` passes with the flipped tests, and
compiler tests parse their output (Invariant 15).

- [x] 1.1 A call's arguments tracked and its body untracked — template, `const`,
  prop and `$:`, on the `$: deps, handler` untrack machinery. A free name inside
  an inline arrow is a trigger (Q5). `new X(a)`, a tagged template and `a?.()` are
  calls; `{@render s(x)}` is not, since the snippet's own bindings track. A getter
  must not run twice per render when the triggers are read apart from the value.
  The boundary is decided on the SOURCE AST: a call the compiler emits —
  `$$ctxRead` for `$context`, a prop accessor, `$async` — is never one
- [x] 1.2 A property read in a `const` initializer derives it; `warnHandleReads`
  goes
- [x] 1.3 Each binding gated on its own reads inside a shared `render()`
- [x] 1.4 `$: { }` and `$: expr` follow Q2's ruling; an assignment target — `=`,
  `+=`, `++` — is never a trigger (Q7)
- [x] 1.5 Delete `WATCHED_CALLS`, `opaqueLocalCall` and `_isReactive`'s text guesses
- [x] 1.6 Flip `watch-follows-calls.test.js` and its siblings

### Phase 2 — The warnings

Goal: Q3's ruling as amended by Q4, Q6 and Q8 (`FJS-D2376`, `FJS-D2378`,
`FJS-D2383`), both halves, and a warning for each shape the rule leaves silent.
Done when: a compiler test or a runtime dev-check test sees each step's shape
warned and its fixed form quiet, and Phase 0's corpus names every site each new
warning fires on.

- [x] 2.1 Compile time: a local helper reads state the expression does not name
  (Q4) — each missed read is named, whether or not the expression names others;
  a helper passed by reference, not called, is never warned
- [x] 2.2 Dev runtime: an imported helper read a signal or watched path the
  expression does not name, partial or not (Q8) — router, session, presence and
  resources are signals
- [x] 2.3 `var` alone clears it for an intended one-time read; both `const` forms, destructuring included, are warned (Q6)
- [x] 2.4 Compile time: a top-level `var` assigned after init and read in a
  binding or a derived `const` — always stale, since a binding re-runs only on its
  own reads (1.3); the fix named is `let`
- [x] 2.5 Compile time: a `let` read in a binding is mutated in place — a method
  that mutates (`push`, `splice`, `sort`, …) or a member write — with no `$:`
  covering the path and no `x = x` in the same function (RULE 43)
- [x] 2.6 Compile time: an inline arrow whose names are its expression's only
  triggers re-runs what it is handed — `{@attach zone(() => ({ items: roster }))}`
  re-attaches, `const off = svc.on('*', () => …rows…)` re-subscribes. Q5 is
  unchanged; the warning names the re-run and offers a named function or `var`.
  `const cheap = items.filter(i => i.price < max)` is quiet: `items` is outside
- [x] 2.7 Dev runtime: a derived `const` re-derived and the value it dropped has
  `destroy`, `dispose`, `close`, `disconnect`, `unsubscribe` or `abort` — the old
  one leaked; the fix named is `var`, or a `$: deps, handler` returning cleanup

Today's compiler is silent on all four shapes (probed 2026-11-25); it already
warns on a `$:` that reads and writes one name.

### Phase 3 — Sierra handles

Goal: no live state behind a method.
Done when: `bun run test` in `packages/sierra` and `example`'s `verify`.

- [x] 3.1 `presence()` returns a handle, not the raw signal: getters `members`,
  `others`, `self`, `count` over the snapshot, plus `subscribe`, `updateMeta` and
  `leave`; `get()` and `set()` go (the roster is the server's to write). Agreed
  2026-11-25. Lands with or after Phase 1 — under today's compiler a property read
  through a `var` handle is written once.
- [ ] 3.2 Every other handle with a `.get()` or a no-argument live-state method
  - 2026-12-10: the audit's rows built on `sprint/reactivity`. `getDirection()`
    and `offlineServices()` are gone (owner ruling; `offlineStatus.services` is
    the one read). The terminal shell's `Shell.mesa` and `Mode.mesa` and the
    console's `Legend.mesa` were handed a signal's read function; a scripted
    terminal mount showed `Mode` and `Legend` painting their first value for
    good (`Shell`'s `state()` is the same shape). Each now takes a handle read as
    `.value`, and the same mount follows a write in all three. Workbench's `textSize` is the persisted store,
    read as `textSize.value`. Nothing the audit listed under this step is left.

### Phase 4 — Migrate this repo

Goal: every row Phase 0 listed, fixed.
Done when: Phase 0's diff is empty and `fli done` is clear.

- [ ] 4.1 The 34 arrow wrappers over a handle read
  - 2026-12-10: stocktake's `variantRows`, the one wrapper the audit found
    left, is a derived `const`.
- [ ] 4.2 The ~48 no-argument calls in template braces
- [ ] 4.3 `FJS-D404`'s formatter sites: pass or lead with the watched path
  - 2026-12-10: `example`'s currency is navigation-time (owner ruling):
    `savePrefs` writes the raw object, so no watch hears a currency change, and
    a drive showed amounts never moving live before or after the compiler
    change. Its 12 `prefs.currency` watches are deleted and `MoneyCell.mesa`
    and `lib/money.js` say a change applies on the next screen. Left: the
    audit's 147 bare `$:` lines outside `example`, a separate run.
  - 2026-12-10: basecamp's 69 bare lines (regex
    `^\s*\$:\s*\(?[\w$]+\.[\w$.]+(\s*,\s*[\w$]+\.[\w$.]+)*\)?\s*$`): 39 dead,
    deleted, each path already watched by a `$: path, () => …` handler in the
    same file and read nowhere else but imperative code; 30 kept as the watch
    a direct read needs, since a `$: x = store.y` derivation is no watch and a
    local `let`'s member write is heard only through one (probed: `{d}` stale
    without the bare line, live with it); no line was a cover alone. One stale
    call was found under a kept line: `_module.mesa`'s nav group
    `open={… group.entries.some(current) …}` passes `current` by value, so it
    stopped following navigation; it now leads with `page.route` (mounted
    against sierra's router: open stayed `false` on navigating into the group
    before, `true` after). Left: 45 outside basecamp and `example` — workbench
    17, orion 9, sierra 7, ui 7, website 1, haven 2, and 2 in a mesa test fixture.
  - 2026-12-11: those 45, each file compiled without each path to see which
    read loses its cover: 38 lines stay. Seven are deleted and three narrowed
    — orion's five `session.level` lines no expression reads (a tether watches
    the level itself) and its two `page.params` beside a handler on the param,
    Toaster's `toasts.items` beside its handler, workbench's `page.title`,
    `page.route`, `session.user`, `theme.value`, and a `page.pathname` beside
    its handler. Two stale calls sat under kept lines and now lead with the
    path: `TypingLine.mesa`'s `typingLine(typingNames(…))` and the layout's
    `badgeOf(e)` (a scratch mount: the pushed form held its first value after
    a store write, the leading form drew). `fli admin:generate` and
    `make:route` wrote `isActive(href)` with no lead and now write one. The
    probe cannot see a method call on a path or a read in `{@const}`
    (`FJS-4792`), so `alert.type` and the messages frame's `page.pathname`
    were kept by hand.
- [ ] 4.4 Haven's `here.get()` (Booth, Scene) as values in the script — `me`, `them`,
  `alone` — and the other `presence()` callers (workbench `chat-commands.js`,
  sierra `router/signals.js`, two sierra tests)
- [ ] 4.5 The ~107 `$: {` blocks against Q2's ruling
  - 2026-12-10: the one block the audit named, `ClaudeSettingsEditor.mesa`'s
    `dirty`, already leads with `base`, and `base` is only ever replaced, so
    the `base.*` paths `patchOf` reads move with it; left as written. A grouped
    `$: { a, () => …  b, () => … }` runs its handlers once at mount, on purpose,
    and `ui-hazards` now says so beside the lone `$: dep, handler`.
- [ ] 4.6 Callbacks that must not re-run under Q5, into a named function or a
  `var`: the 7 `const off = <service>.on('*', …)` in basecamp's routes and the
  23 `{@attach x(() => …)}` getters in 11 files, Haven's `keys` and the dnd zones
  among them; RULE 64's options-getter idiom in VISION becomes the named getter
- [ ] 4.7 Every `const` Phase 0 shows going from static to derived whose
  initializer is `new` or a call: a re-derive never disposes the old value

### Phase 5 — Doctrine

Goal: one rule, stated once.
Done when: `doc-audit` is clean on the touched files.

- [ ] 5.1 VISION RULES 2, 13, 47, 60, 62, 64 and § 4.3 rewritten as the rule above
- [ ] 5.2 `ui-hazards` mesa.md: the leading-read workaround becomes the idiom; the
  `const rows = list.rows` trap goes
- [ ] 5.3 The template idiom, stated where a new author meets it: state becomes a
  value in the script (a derived `const`) and the template reads values; a call in
  the template is a pure function of what it is passed — a formatter, or a
  per-row computation inside `{#each}` where no `const` can sit. Pass a helper the
  property, never the handle: `meOf(here)` reads `h.self` inside the body and goes
  stale; `const me = Number(here.self?.userId)` in the script is live. Time is a
  value too: `{ago(t)}` never ticks, `{ago(t, clock.now)}` does
- [ ] 5.4 RULE 13: a `var` over a watched object tracks reads through it, so a
  snapshot of one is `var initial = unproxy(form.values)`

### Phase 6 — Outside this tree

Goal: no app takes the new Mesa with a stale row on it.
Done when: each app's drive passes on the new Mesa.

- [ ] 6.1 The prototype repos, from 0.2's list
  - 2026-12-12: swept, not driven (the owner held the drives), so the box
    stays open. Under strict the repos outside ELA held 981 hints; 81 are left
    in 61 files and none is a stale read (`FJS-4804`). Two codemods did the
    mechanical part: 233 generated pages took the generator's present forms
    (`movesOf(rec, level)` called with `session.level`, a derived `name`, a
    derived `token`), and in 122 files a template call leads with what its
    helper reads, each file recompiled and kept only with no error and no new
    hint. Three agents read the 150 that were left: a real input is named, a
    constant and a helper's own write are not. Beyond naming a read: darkroom's
    seven `drag(() => …)` consts and vellum's thumbnail loaders are `var`, and
    five `dndzone` getters are named functions (darkroom, eventmark, vellum,
    serpgrid), each of which was rebuilding its attachment mid-drag by the
    hint's own account; none was dragged in a browser. Four forks the owner
    ruled to change: eventmark's seven `editable(() => …)` sites pass a named
    getter (a re-attach dropped an open edit unsaved), charter's chat calls
    `toEnd()` in `send()`, dragonfly's pinned edges key on name and width, and
    its command palette follows its reads while open. Every edit is
    uncommitted in its own repo. ELA is 6.2 and was not touched.
- [ ] 6.2 ELA, then TPM, one at a time, each proved by its drive before deploy

## Open questions

- ~~**Q1**~~ **Answered 2026-11-25 (`FJS-D2372`): A — Declared: names and property paths written in the text are tracked; a call's body is not.** — What a call means to the expression around it. **Recommend A.**
  - **A** — Declared: names and property paths written in the text are tracked; a
    call's body is not
  - **B** — Tracked: everything read is tracked, through calls (Solid, Svelte 5)
  - **Recommend A** — every trigger is visible in the line read, a call site can
    limit what re-runs, and it is `FJS-D381`'s own principle. B keeps `FJS-D404`'s
    coarse import rule anyway, since signals cannot see into a function reading a
    plain object.
- ~~**Q2**~~ **Answered 2026-11-25 (`FJS-D2373`): A — the names and paths in its text, like every other expression; a write-only target is not a trigger.** — What a `$: { }` block re-runs on. **Recommend A.**
  - **A** — the names and paths in its text, like every other expression; a
    write-only target is not a trigger
  - **B** — stays auto-tracked, the one explicit "whatever I touch" form
  - **Recommend A** — B is a second model in the same file; RULES 60 and 62 exist
    only because blocks discover their dependencies by running.
- ~~**Q3**~~ **Answered 2026-11-25 (`FJS-D2374`): A — when a call reads state and the expression names nothing reactive: compile time for a local helper, a dev runtime check for an imported one; `var` or destructuring clears it.** — When a forgotten dependency is warned. **Recommend A.**
  - **A** — when a call reads state and the expression names nothing reactive:
    compile time for a local helper, a dev runtime check for an imported one;
    `var` or destructuring clears it
  - **B** — whenever a helper reads state the expression does not name
  - **C** — never, as Svelte 3
  - **Recommend A** — a call-only binding that names nothing can never update, so
    it is always a bug; a partial declaration is trusted as meant. B fires on every
    intended partial trigger, and C leaves the failure to be seen on screen.
- ~~**Q4**~~ **Answered 2026-11-25 (`FJS-D2376`): A — warned: for a local helper the compiler names each reactive read its body makes that the expression does not; an import keeps Q3's dev runtime check. Amends Q3's "a partial declaration is trusted as meant" for local helpers.** — What a local helper's reads the expression does not name are. In
  DatePicker, `class:range={inRange(day, startDateMonth, startDateYear)}` names
  reactive values while `inRange` also reads `_startDate`, `_endDate`,
  `tempEndDate` and `isRange`; under Q3 that is a trusted partial declaration and
  the highlight never updates. **Recommend A.**
  - **A** — warned: for a local helper the compiler names each reactive read its
    body makes that the expression does not; an import keeps Q3's dev runtime
    check. Amends Q3's "a partial declaration is trusted as meant" for local helpers
  - **B** — see-through: a local function's reads join the triggers of any
    expression that calls it; only an import is opaque. Amends Q1
  - **C** — as Q3 rules: trusted, silent
  - **Recommend A** — the compiler sees a local helper's reads exactly, so a miss
    it could name is never silent, and a template call stays a pure function of
    what it is passed. B moves triggers from the line to the file; C ships
    DatePicker's bug.
- ~~**Q5**~~ **Answered 2026-11-25 (`FJS-D2377`): A — yes, in a template and in a `const`: `{items.filter(i => i.price < max)}` re-runs on `max`, and `const save = debounce(() => send(query))` is derived on `query`; once is `var save = …`, as RULE 2 already says.** — Whether a free name inside an inline arrow is written in the
  expression's text: orion's `{types?.find(t => t.type === n.type)?.label}` names
  `n` only inside the arrow. **Recommend A.**
  - **A** — yes, in a template and in a `const`: `{items.filter(i => i.price <
    max)}` re-runs on `max`, and `const save = debounce(() => send(query))` is
    derived on `query`; once is `var save = …`, as RULE 2 already says
  - **B** — no: only names outside every arrow are triggers
  - **Recommend A** — the arrow is in the line read, so its names are visible
    triggers; the repo has no `const` over a debounce, throttle or timer for A to
    break.
- ~~**Q6**~~ **Answered 2026-11-25 (`FJS-D2378`): A — no: destructuring is property reads like any other, and `var` is the one spelling of "once"; both `const` forms are warned. Amends Q3.** — Whether destructuring marks a one-time read. Q3 clears its warning for
  `var` or destructuring, so `const { name } = load()` over a local `load` reading
  `userId` is quiet while `const name = load().name` is warned. **Recommend A.**
  - **A** — no: destructuring is property reads like any other, and `var` is the
    one spelling of "once"; both `const` forms are warned. Amends Q3
  - **B** — yes, as Q3 says
  - **Recommend A** — two spellings of the same read should not differ in whether
    the bug is named.
- ~~**Q7**~~ **Answered 2026-11-25 (`FJS-D2379`): A — no: any assignment target — `=`, `+=`, `++` — is a write and never a trigger.** — Whether a compound-assignment target is a trigger in `$: { total +=
  delta }`, given `+=` reads it. **Recommend A.**
  - **A** — no: any assignment target — `=`, `+=`, `++` — is a write and never a
    trigger
  - **B** — yes: the read half counts, and the runtime suppresses the self-fire
  - **Recommend A** — B makes the block its own trigger; Q2 already rules a write
    is not one.
- ~~**Q8**~~ **Answered 2026-11-25 (`FJS-D2383`): A — any signal or watched path an imported helper reads during a binding that the expression does not name is warned in dev, partial or not: Q4's runtime twin.** — What the dev runtime check on an imported helper covers. In
  `{statusLabel(row)}`, an imported `statusLabel` reading `session.level` names
  `row`, so step 2.2 as written — the expression names nothing, the read is a
  watched path — stays silent, and Sierra's state is signals, not watched imports.
  **Recommend A.**
  - **A** — any signal or watched path an imported helper reads during a binding
    that the expression does not name is warned in dev, partial or not: Q4's
    runtime twin
  - **B** — as step 2.2 is written
  - **Recommend A** — router, session, presence and resources are signals, so B
    misses the state an app reads most, and the check costs nothing in production.
- ~~**Q9**~~ **Answered 2026-11-25 (`FJS-D2384`): A — none: a read subscribes only to watches this component declares.** — What is left of `FJS-D381`'s incidental cover, where a read through the
  proxy subscribes to a watch another component declared, by mount order.
  **Recommend A.**
  - **A** — none: a read subscribes only to watches this component declares
  - **B** — kept: it can add a render, never miss one asked for
  - **Recommend A** — B makes a binding's triggers depend on what mounted first,
    which no reading of the file can show, and dev and production can mount in a
    different order.
- ~~**Q10**~~ **Answered 2026-11-25 (`FJS-D2388`): A — no: only a helper called while the expression evaluates is warned; an arrow in a handler or callback-prop position runs later, when every read is fresh. An arrow handed to a call (`items.filter(i => inRange(i))`) is still warned, since it may run now.** — Whether step 2.1 warns on a local helper called inside an inline
  callback, as in `onclick={() => rollback()}` where `rollback` reads `busy`.
  **Recommend A.**
  - **A** — no: only a helper called while the expression evaluates is warned;
    an arrow in a handler or callback-prop position runs later, when every read is
    fresh. An arrow handed to a call (`items.filter(i => inRange(i))`) is still
    warned, since it may run now
  - **B** — yes, wherever the helper is called
  - **Recommend A** — under B about 600 of this repo's 1,143 warning sites are
    callback props naming a read that cannot go stale.
- ~~**Q11**~~ **Answered 2026-11-25 (`FJS-D2389`): A — a value, like `function f`: creating it reads nothing and its body is a call boundary. Q5 covers an arrow handed to a call. `const f = (p) => …` is a local helper, so the spelling stops mattering (`FJS-4637`), and a callback prop has no triggers.** — What a function literal that IS the whole expression is: `const f =
  (p) => … n …`, and `onpick={() => remove(k)}`. Q5's letter makes the first a
  `const` derived on `n` and the second a prop re-created on `k`. **Recommend A.**
  - **A** — a value, like `function f`: creating it reads nothing and its body is
    a call boundary. Q5 covers an arrow handed to a call. `const f = (p) => …` is
    a local helper, so the spelling stops mattering (`FJS-4637`), and a callback
    prop has no triggers
  - **B** — Q5's letter: its free names are triggers
  - **Recommend A** — under B, 444 callback props in this repo re-create on a row
    variable and step 2.6 warns on each.
- ~~**Q12**~~ **Answered 2026-11-25 (`FJS-D2390`): B — no: a path is a trigger when its root is reactive, a watched import path, or a handle (a resource, `presence()`, the router, the session — Q8's list); a plain import is not.** — Whether a property path through an unwatched import or a plain
  object is a trigger: `{config.title}`, `const lifecycle =
  orders.fields.status.enum`. **Recommend B.**
  - **A** — yes: a property read is tracked, whatever it is read through; these
    never fire
  - **B** — no: a path is a trigger when its root is reactive, a watched import
    path, or a handle (a resource, `presence()`, the router, the session — Q8's
    list); a plain import is not
  - **Recommend B** — the rule's first sentence already lists the roots, and Q8's
    dev check catches an import the list misses.
- ~~**Q13**~~ **Answered 2026-11-26 (`FJS-D2391`): A — page-wide: a read of an imported path waits on that path, a `$:` anywhere arms it, mount order is no input, and dev names the component whose `$:` armed it. Replaces `FJS-D2384`; amends `FJS-D2390`, an imported path being a possible trigger.** — Whose watch counts for a read of an imported object. `FJS-D2384`
  ruled only the reading file's own; building it showed four mechanisms, each
  with a cost, and the owner's model is the page's: a path is live for every
  reader once any component declares `$:` on it, in any mount order, and inert
  when none does. Measured: 23 written-once reads in 4 files become live here,
  0 in TPM; no computed-key read of a watched import exists in either.
  **Recommend A.**
  - **A** — page-wide: a read of an imported path waits on that path, a `$:`
    anywhere arms it, mount order is no input, and dev names the component whose
    `$:` armed it. Replaces `FJS-D2384`; amends `FJS-D2390`, an imported path
    being a possible trigger
  - **B** — own file only, as `FJS-D2384`: the compiler names the file's watches
    as triggers and the proxy stops subscribing
  - **C** — the branch as it stands: cover by mount order, in the narrow case left
  - **Recommend A** — one registry is the model already taught, the order
    dependence was the defect `FJS-D2384` answered and A removes it, and the
    measured cost is 23 bindings.
- ~~**Q14**~~ **Answered 2026-11-26 (`FJS-D2392`): B — only when the callee is a built-in array method that runs its callback at once: `map`, `filter`, `find`, `findIndex`, `findLast`, `some`, `every`, `reduce`, `reduceRight`, `flatMap`, `sort`, `forEach`. One named list beside `warnHelperReads`; a callee off it is treated as later. Amends `FJS-D2388`.** — When warning 2.1 fires for a helper called inside an arrow handed
  to a call. `FJS-D2388` warns every such arrow, "since it may run now", which
  also warns a subscription callback, `svc.on('*', () => load())`, that runs
  later and reads fresh. Kotlin's `callsInPlace` and Solid's lint keep a list of
  callees that run a callback at once; TypeScript, Vue and Svelte assume later.
  **Recommend B.**
  - **A** — every arrow handed to a call, as `FJS-D2388` is written
  - **B** — only when the callee is a built-in array method that runs its
    callback at once: `map`, `filter`, `find`, `findIndex`, `findLast`, `some`,
    `every`, `reduce`, `reduceRight`, `flatMap`, `sort`, `forEach`. One named
    list beside `warnHelperReads`; a callee off it is treated as later. Amends
    `FJS-D2388`
  - **C** — never
  - **Recommend B** — A's warning on a subscription gives advice that would
    freeze the value, C misses `items.filter(i => inRange(i))` where the stale
    read is real, and a wrong warning teaches people to ignore the right ones.
- ~~**Q15**~~ **Answered 2026-11-26 (`FJS-D2398`): A — yes, every helper a `$:` calls is warned alike; the author names the read or passes it.** — Whether warning 2.1 fires for a helper a `$:` calls as a bare
  action, `$: { if (session.level >= 5) load() }`, whose body reads state the
  block does not name. **Recommend A.**
  - **A** — yes, every helper a `$:` calls is warned alike; the author names the read or passes it
  - **B** — silent when the call is a bare statement whose result is unused
  - **Recommend A** — whether a result is used says nothing about whether the
    helper's reads are tracked, and B makes `$: report()` go stale in silence.
- ~~**Q16**~~ **Answered 2026-11-26 (`FJS-D2399`): B — the call takes what it reads: `picked.stateOf(rows, picked.keys)`, `keys` required.** — How `createSelection` in `packages/ui/selection.js` exposes the
  tri-state a header checkbox shows, now that `picked.stateOf(shown)` is a
  boundary and never follows the selection. **Recommend B.**
  - **A** — a live property on the handle, or the caller names `picked.keys` beside the call
  - **B** — the call takes what it reads: `picked.stateOf(rows, picked.keys)`, `keys` required
  - **Recommend B** — the expression declares what it reads; A asks the caller
    to name a thing it does not pass, and a defaulted `keys` brings back the silent path.
- ~~**Q17**~~ **Answered 2026-11-26 (`FJS-D2400`): B — a compile error naming both.** — A `{#snippet}` sharing its name with a script binding, a prop or an
  import in the same file (Slider's `const track` and `{#snippet track()}`).
  **Recommend B.**
  - **A** — both stand: the script name wins in an expression and `{@render}` reaches the snippet
  - **B** — a compile error naming both
  - **Recommend B** — one name with two resolution rules resolves in silence to
    whichever the author did not mean; Svelte refuses it, and a rename costs one file.
- ~~**Q18**~~ **Answered 2026-11-26 (`FJS-D2401`): B — at boot, when any registered schema syncs; on first read or subscribe if no registry exists at boot.** — When Sierra's `pendingQueue` starts its backing queue, now that it is
  an imported object a screen may only read. **Recommend B.**
  - **A** — on the first method call or when a resource that holds writes is created, and document it
  - **B** — at boot, when any registered schema syncs; on first read or subscribe if no registry exists at boot
  - **Recommend B** — an empty list while writes wait on disk is a false
    "nothing waiting", and `FJS-1277` already rules the queue is built by the declaration, not the first write.
- ~~**Q19 — Which check owns the in-place-mutation warning.**~~ **Answered 2026-12-10 (`FJS-D2510`): A — 2.5's per-binding check is the one owner and takes `MUTATION_NOT_RENDERED` and its three fix hints into its message. The `let` half of `_checkInPlaceMutation` is deleted once its guards — a `bind:this` ref, a called function that assigns, an inline handler — are tested on 2.5; `_checkPropFieldBind` stays. `main`'s five tests move to the narrower trigger, and a count assertion keeps a doubled warning from passing.** Porting this plan's code onto
  `main` (2026-12-09) put two checks for one mistake side by side: `main`'s
  `_checkInPlaceMutation`, which carries the code `MUTATION_NOT_RENDERED`, and step 2.5's
  half of `warnUnseenWrites`. On nine probe cases four got both warnings; `main`'s alone
  fired on a write to `tabs[at].unread` while the page read only `tabs[at].reads`, which is
  not stale; 2.5's alone fired on `seen.set()` over a `let` Map read as `{seen.size}`,
  which is.
  - **A** — 2.5's per-binding check is the one owner and takes `MUTATION_NOT_RENDERED` and
    its three fix hints into its message. The `let` half of `_checkInPlaceMutation` is
    deleted once its guards — a `bind:this` ref, a called function that assigns, an inline
    handler — are tested on 2.5; `_checkPropFieldBind` stays. `main`'s five tests move to
    the narrower trigger, and a count assertion keeps a doubled warning from passing.
  - **B** — `main`'s check is the one owner and the in-place half of 2.5 is deleted.
  - **C** — both stay, and one skips what the other reported.
  - **Recommend A** — a warning tied to a binding that reads the written property means a
    stale screen every time it fires, and one function already owns 2.4 and 2.5
    (Invariant 4).
- ~~**Q20 — A `var` that cannot be a handle.**~~ **Answered 2026-12-10 (`FJS-D2516`): A — narrow the handle rule: a `var` whose initializer calls a function local to the component whose every `return` is a getter-free object literal is not a handle, and a `var` taken from `$context` is the one-time read 2.3 says it is. A `var` holding an imported handle (`var here = presence(…)`) stays live. `Assembly`'s `scene` becomes `var scene`. Amends `FJS-D2390`.** Two haven components are warned for a trigger
  that never did anything, and the warning fails CI. `Brigade.mesa` holds
  `var RAIL = box(rail)`, where the local `box()` returns a plain `{x, y, w, h}`, and the
  hint wants 15 such paths passed to a helper; `Assembly.mesa` holds `var room` taken from
  `$context`. `holdsHandle` treats any `var` holding a call's result as a possible handle.
  - **A** — narrow the handle rule: a `var` whose initializer calls a function local to the
    component whose every `return` is a getter-free object literal is not a handle, and a
    `var` taken from `$context` is the one-time read 2.3 says it is. A `var` holding an
    imported handle (`var here = presence(…)`) stays live. `Assembly`'s `scene` becomes
    `var scene`. Amends `FJS-D2390`.
  - **B** — pass every named path at each site.
  - **C** — no path rooted at a `var` is ever a trigger or a hint.
  - **Recommend A** — only a possible handle may be a trigger; B adds triggers that cannot
    fire, and C contradicts 3.1, where a `var` handle's property reads stay live.
