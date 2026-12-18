---
id: perk-borrowings
status: reading
dated: 2026-12-17
---

# Idea — Six things worth taking from Perk, and what it confirms

**Do not cite as behavior — see `VERIFYING.md`.** Read from perk-rs.com's docs
on 2026-12-17 (v0.9). Nothing was cloned or run, and its benchmark is the
authors' own. Every *FJS today* line was read on the same day against the
files it names; re-probe before planning from it.

**Not planned.** The owner read this and parked all of it. The file exists so
the survey is not redone; pick an item up from here when a change reaches it.

Perk (`perk-rs.com`, MIT/Apache, by nicholas-johnson on GitHub) compiles a
Svelte-syntax `.perk` page into two outputs: a **Rust server renderer** and a
small **browser module**. Production runs no JS on the server and no Wasm in
the browser. A `.native.perk` beside a page is the phone screen for the same
route, a JSON document that one Swift and one Kotlin runtime interpret. To make
Rust and the browser print the same text, template expressions are a refused
subset (no calls, no `==`, no indexing, no template literals), evaluated in
Rust through `perk::js::Val`, which reimplements JS truthiness, `===`,
UTF-16 comparison and `Number.toString`. Event handlers stay arbitrary JS.

That last constraint does not bind Mesa, whose server mode runs the same JS,
but the machinery Perk built around it has parts worth having.

## 1. The handoff payload holds only the fields the browser reads

Perk's compiler walks every block the browser may re-render and every handler
on server HTML, and collects the paths each reads off server data.
`data.displayName` sends only `displayName`; `data.items.length` sends a list
of `null`s of the same length; `save(data)` in a handler sends the whole view.
Loop rows a handler reads go on the element as `data-perk-row`, not in the
payload (docs: *Handoff payload*).

*FJS today:* `packages/sierra/src/build/prerender.js` `hydrateJson()` (line
518) serializes the route's whole props into `data-sierra-data`, so a field
the server allowed but the page never shows still reaches the page source.

*The FJS-shaped version goes further:* Mesa's compiler knows the paths a
template reads, and a resource's query already takes `select` in
`ctx.directives`. The reads hydration needs could become that `select`, so an
unshown field never leaves the database. That touches the Directives seam, so
it needs `decision-rules` before anyone builds it.

## 2. Shared test vectors every output must pass

`perk-native-spec` is a crate of test vectors that the Swift and Kotlin
runtimes both run, which is how two independent interpreters stay identical.

*FJS today:* `bun run corpus -- --portability server` checks the server output
byte-for-byte against the DOM output (`packages/mesa/docs/layout.md`). Not
checked: whether the terminal and native (Lynx) profiles have anything like it.

## 3. A refusal names where the value should be computed

Perk refuses `formatDate(x)` in a template with *"Rust has to produce exactly
the same text as the browser"* and a `help:` line to compute it in the
resolver and expose it as a field. It refuses `load="server"` inside a region
the browser renders and offers `load="client"`. The fix points at the data
layer, not at a different template spelling.

*FJS today:* Mesa's foreign-habit refusals (`FJS-4747`–`4749`) have the same
shape. The take: where a template computes something the schema could own,
the help line should name a computed field on the model.

## 4. Infer that a route ships no JS, rather than declare it

A Perk node becomes a "block" only when its own expressions read `$state` or
it loads in the browser. A page with no block ships 0 B of JS, with no
annotation.

*FJS today:* islands are declared with `client:*` and hydration is opt-in
with `hydratable: true` (`packages/mesa/docs/VISION.md` RULE 20). The compiler
holds the same facts Perk uses, so a fully static route could be detected.

## 5. "Taking over the page makes no second read" as a gated assertion

Perk's first milestone states it as acceptance property 2 in
`examples/account-demo/tests/acceptance.rs`, and its Playwright kit has
`perk.expectNoRequests()`.

*FJS today:* `hydrate()` adopts server DOM with settled `{#await}` and
`$async` values shipped in the page (`packages/mesa/docs/STATIC_RENDERING.md`
§ Status). Not checked: whether any drive counts requests after hydration.
Mesa's bench gate (`FJS-D532`) is where such a count would sit.

## 6. A refresh keeps the user's edits

When state starts from server data (`let rows = $state(records.items)`), a
reload matches rows by ID: fields the user changed stay local, untouched
fields take the server's value, and `reload(src, { reset: true })` discards
the edits (docs: *Blocks and updates*).

*FJS today:* not checked. `packages/sierra/src/resource/tethered.js`'s `dirty`
is a request-burst flag, not a record of user edits. The question is what a
broadcast does to a form the user has half-edited.

## What it confirms

- **One component language, many outputs** — Perk pairs a web page and a
  native screen by route; FJS makes a surface a compiler backend (`FJS-D38`).
- **One delegated listener per event type**, so handlers survive a re-render —
  Invariant 11's delegation roots.
- **Browser bytes per route as a number to watch** — Mesa's bench gate.
- **Error messages with a fix** — Perk's are rustc-style with `help:`, which is
  what the foreign-habit refusals already do.

## Not taken

- **Updating by rebuilding a block's HTML and diffing it.** Perk's roadmap lists
  it as a limitation; Mesa's fine-grained signals already do better.
- **A restricted expression language for the server.** Perk needs it only
  because its server is Rust. It would matter here only for an output that is
  really a different runtime (terminal, Lynx), which is item 2's ground.
- **Native screens limited to one-assignment handlers.** It keeps two native
  runtimes in step by giving native screens almost no logic; Mesa's native
  target compiles the component instead.

Sources: perk-rs.com — `/`, `/docs/design/`, `/docs/expressions/`,
`/docs/js-value-semantics/`, `/docs/blocks-and-updates/`,
`/docs/handoff-payload/`, `/docs/native-screens/`, `/docs/state-and-events/`,
`/docs/roadmap/`, `/docs/testing/`, `/docs/diagnostics/`.
