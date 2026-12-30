# Static rendering

Mesa renders components to HTML strings in Node. It is used for static site
generation, for email, and for any build step that needs markup without a
browser. Output is inert HTML plus whatever scripts you attach to the page
shell, unless the render is flagged `hydratable: true` (§ Status).

---

## Which entry point

| You have | Use | Module |
|---|---|---|
| A compiled component factory | `renderToHTML(Comp, props, options)` | `@frontierjs/mesa/render` |
| `.mesa` source or a file path | `renderComponent(src, opts)` / `renderFile(path, opts)` | `@frontierjs/mesa/render-component` |

`render-component.js` is the one you usually want: it compiles, resolves the
import tree, collects CSS, and supports `target: 'html' | 'email' | 'fragment' |
'js'`. It renders **through** `render.js`, so both share one renderer — there is
no second implementation to drift.

**`renderComponent` renders through the string mode** (`target: 'server'`,
`FJS-D1634`): the tree is compiled to string pushes and no node is built. A
file the mode refuses takes the whole tree to the happy-dom path and is named
in `result.unlowered`; `compileOptions: { target: undefined }` asks for the
happy-dom path outright, and `target: 'js'` compiles for it, since its caller
may mount the modules. Both paths write the same bytes — `bun run corpus --
--portability server` checks every file in the workspace — except a `style`
attribute's CSS text, which happy-dom's CSSOM re-serializes (`margin: 0px` for
the author's `margin: 0`) and the string mode writes as authored.

`render.js` is the layer beneath. Reach for it when the compilation step is
already yours: a bundler plugin that hands you compiled modules, or an SSG loop
that imports pages itself.

---

## Quick start

```js
import { initRenderer, renderToHTML } from '@frontierjs/mesa/render'

initRenderer()                                   // 1. install DOM globals
const { default: Page } = await import('./Page.mesa.js')   // 2. then import
const html = await renderToHTML(Page, { title: 'Hello' })  // 3. then render
```

`happy-dom` is an optional peer of mesa, so the app installs it (`bun add
happy-dom`); without it this import fails, naming that install.

**The order is not stylistic.** Compiled components call `htmlToFragment()` at
module-load time, so the DOM must exist before the `import()`, not merely before
the render. Import first and the module throws while evaluating, with an error
that points at the runtime rather than at the missing call.

Pass the component **function**, not the module namespace — `mod.default`, not
`mod`. Passing the namespace is a common enough slip that it gets its own error
message.

---

## What runs on the server

`initRenderer()` calls `setRenderEnvironment(true, false)`: the DOM is
available, but this is not a client. Those are two different questions, and
conflating them is what made every server render fire `$.onMount` before the
reactivity pass split them.

| | Server render |
|---|---|
| Effects, memos, derived `const` | **run** — this is how markup gets built |
| `{#if}`, `{#each}`, `{#key}`, `{@html}`, `{@render}` | **run** |
| `$.onMount` / `$onMounted` | inert (RULE 19) |
| `watchProxy`, `watchPath`, `localWatchProxy` | inert (RULE 19) |
| `{#await}` | **waited on** — writes `{:then}` or `{:catch}`, whichever its promise settled into, never `{:pending}`; a branch that throws fails the render; a promise that never settles never returns (`FJS-D1647`, `FJS-3601`) |
| `<mesa:mounted>` | renders its pending branch — `$.mounted` settles in `onMount`, which never runs here |
| `{#virtual each}` | **runs** — renders the first window plus its spacers. No viewport can be measured, so the window comes from the declared or fallback row height |
| Event handlers | attached to DOM that is then discarded; never fire |
| `bind:` on an element | writes a property, which the serializer never reads — a bound field renders as authored, blank unless a `value=` sits beside it; `target: 'server'` writes the same and hands `bind:this` null (`FJS-D1643`) |

Everything that does run is disposed before `renderToHTML` returns. See
*Lifetimes* below.

A page's data can be resolved before rendering and passed as props, or
awaited in the template: the renderer waits on every `{#await}`, including one
a settled branch opens. A client that mounts the page draws `{:pending}` first,
so a prerendered `{:then}` shows its pending branch again until the client's
own promise settles.

---

## Component children — two protocols

This is not SSR-specific, but it is where it bites hardest, so it is written down
here. Mesa has two unrelated ways to hand a component its children, and **nothing
bridges them**:

| Written as | Arrives as | Read by |
|---|---|---|
| `<Layout><Page /></Layout>` | third argument (`block`) | `<slot />`, `<slot name="x">` |
| `<Layout children={snippet} />` | the `children` prop | `{@render children?.()}` |

Both work in SSR and on the client — verified by agreement tests. What fails is
mixing them: a `<slot />` layout handed the prop form renders an empty slot, and a
`{@render children?.()}` layout handed element children does the same. **No error,
no warning, just missing content.** Both renderers behave identically, so this is a
protocol mismatch, not an SSR limitation.

If you generate wrapper source and cannot know which protocol a layout speaks —
which is the position any prerenderer is in — supply both:

```
{#snippet s0()}<Page {data} />{/snippet}
<L0 children={s0}>{@render s0()}</L0>
```

The element children render the same snippet rather than repeating it, so the page
is instantiated exactly once whichever protocol the layout reads. When nesting,
declare snippets innermost-first: `s0`'s body references `s1`, and the other order
throws `s1 is not defined` at render time. This is what
`packages/sierra/src/build/prerender.js` does.

Mesa's slot protocol is **lexical** — a component fills the slots of the component
that lexically encloses it. It cannot express "a page fills a slot in an ancestor
layout it is not nested inside"; that needs a framework-level mechanism (Sierra has
one, `provideSlot` / `page.slots`), or a build step that composes the two lexically.

---

## Comment anchors

Compiled output carries comment nodes: a root anchor, plus a placeholder or
anchor per block directive. They are stripped from the output by default,
because nothing reads them yet.

```js
await renderToHTML(Comp)                          // <div><b>yes</b></div>
await renderToHTML(Comp, {}, { keepAnchors: true }) // <div><!----><b>yes</b></div>
```

Hydration does not read these anchors: a `hydratable: true` render writes its
own keyed markers (RULE 20). The rule for what is an anchor lives in one place —
`isAnchorComment` in `runtime-server.js` — and is narrow (`mesa-root` and a `$`
prefix): `<!--[if mso]>` conditional comments survive, because email templates
emit them through `{@html}` on purpose, and island markers survive because a
loader reads them. The string mode (`target: 'server'`) writes no anchors of
its own and refuses `keepAnchors` by name; it writes island markers as every
render does, and its `{@html}` parses the string through the same `<template>`
the client uses and strips the same anchors from it, so a malformed string
serializes alike on both paths.

---

## The page shell

`wrapPage(bodyHTML, options)` produces a complete document. `renderToHTML(...,
{ full: true, ...options })` renders and wraps in one call. `head` is markup
spliced into `<head>` as written; the string mode fills it from every
`<mesa:head>` the render wrote (a `<style>` child as its raw text), on top of
whatever the caller passed. A caller assembling its own document gets the
same markup apart: `renderToParts` answers `{ html, head }`, and
`renderComponent` hands it back as `result.head`,
and writes it into the `<head>` of a `target: 'email'` document, where a `subject` export
takes the title over its `<title>`. The DOM path has nowhere to keep one — its
`<mesa:head>` lands in happy-dom's `document.head`, which no serializer reads —
so a head a page depends on is a reason to render on `target: 'server'`.

```js
const html = await renderToHTML(Page, props, {
  full: true,
  title: 'My Page',
  css: '/assets/site.css',
  scripts: ['/assets/app.js'],
  islandLoader: '/assets/islands.js',
  meta: { description: 'a page' },
})
```

`title` and `meta` values are escaped. `css`, `scripts` and `islandLoader` are
emitted as URLs verbatim — they are yours, not user input, and escaping them
would break query strings.

`islandLoader` is the hook for islands architecture: a module that finds
interactive regions in the static markup and mounts them on the client. Mesa
emits the tag; producing the loader is the framework's job (see *Status*).

---

## Concurrency

Renders are **serial**, and that is a design constraint rather than an
oversight. The happy-dom window is process-global and so is the reactive core
(`_owner`, `_listener`, the flush queue). Two interleaved renders would share
all of it.

A render waits on its `{#await}` blocks, so `renderToHTML` queues: each call
starts when the one before it has returned, and an idle renderer starts at
once, so a page with no `{#await}` has finished before the caller's next line
and never yields. That is what makes `renderAll()` and any `Promise.all` over
renders safe; tests assert the non-interleaving directly. A render that awaits
another render from inside itself waits on itself and never returns
(`FJS-D1647`). For genuine parallelism, run one worker process per window
rather than sharing this module.

---

## Lifetimes

A render is a scope with an end. `renderToHTML` runs the component inside
`createRoot()` and disposes it the moment the HTML is serialized.

This matters at SSG scale. Without it, every page leaves its render effects
subscribed to whatever module-scope state they read — a store module imported by
many pages — and each later write re-runs all of them against DOM that was
discarded pages ago. Measured before the fix: three renders, three live effect
sets, one write re-running all three.

`createRoot(fn)` is exported from the runtime for the same purpose anywhere
else there is no enclosing effect to own the work:

```js
const dispose = createRoot((dispose) => { /* build things */ ; return dispose })
```

It gives ownership without tracking — reads inside a root do not subscribe the
caller's effect.

---

## Status

Honest picture, as of 2026-08-01.

**Working:** `renderToHTML`, `renderAll`, `wrapPage`, `escapeHTML`,
`resetRenderer`, and the whole `render-component.js` pipeline on top of them.
Covered by `render-ssr.test.js` (25 tests) and `render-component.test.js` (29).

**Wired (2026-08-02):** Sierra's `static` target. `prerender.js` composes each
`render: static` route with its layout chain and renders it through
`renderComponent` from `closeBundle`, writing `<path>/index.html`. It supplies
children by both protocols (see above), so layouts written either way prerender
correctly.

**Hydration, behind `hydratable: true`** (`FJS-D2286`). The flag goes on the
compile and on the render; `renderToHTML` refuses a factory compiled without
it, and a flagged `renderComponent` refuses a tree holding a file the string
mode cannot lower. A flagged render writes a marker after each live binding,
keyed by source offset, plus an instance marker per component and a boundary
per block, and returns the settled `{#await}` and `$async` values as
`result.state`. `hydrate(target, Component, props, { state })` adopts the DOM:
blocks adopt their server branch, a mismatch re-renders the smallest enclosing
block (`FJS-D2260`), and a `client:*` child keeps its nodes until its
directive fires. Sierra's top-level `hydratable` key does this for a `static`
build: the route renders inside `<div data-sierra-root>`, its `load()` data
and server state ride in one `<script type="application/json"
data-sierra-data>`, and the page needs a db wired if it carries state, as any
data read does. Not covered: a `$async` const inside `<mesa:boundary>` loads
on the client (`FJS-4517`), `bind:this` on a deferred child (`FJS-4518`), and
the corpus files `FJS-4573` counts, which re-render rather than adopt.

**Not built:** per-worker windows. Without the flag, islands are REPLACED:
mesa writes the markers (§ *Island markers*) and sierra's
`src/islands/loader.js` mounts each one, which `site/` does in its built output.

**Unflagged islands do not share state.** Each mounts as its own root with its
props and nothing else, so a `$context` provider above one is absent on the
client and a store two islands import starts from its client default
(`FJS-4313`). Pass what an island needs as props, make the shared region one
island, or hydrate the page.

`renderToHTML` was broken for months before this was written — it called a
calling convention the compiler had stopped emitting, and nothing imported or
tested it, so nobody found out. The suite exists so that cannot recur silently.

---

## Island markers

`{ islands: true }` on the renderer writes a `client:*` component as a
comment-delimited range. Omitting the option is byte-identical output (RULE 26).

```
<!--mesa-island {"component":"Counter","directive":"load","props":{"start":3}}-->
<button>3</button>
<!--/mesa-island-->
```

**A comment, not a `<mesa-island>` element**, and both reasons are silent: the HTML
parser foster-parents a non-table element out of `<tbody>`, so an island rendering
rows loses its marker before any loader runs; and a wrapper element takes part in
`>` selectors and flex/grid layout, so the prerendered page would style differently.

**The marker carries the props as RENDERED.** `ctx.islands` (flattened onto
`renderComponent`'s result as `.islands`, each entry tagged with its file) is the
compile-time list a bundler maps names to modules with, and it sees only literal
attributes; the marker is written during the render, so `start={2 + 3}` arrives as
`{"start":5}`.

**Two guards.** The flag switches emission; the environment decides whether a
marker is written, so a live client DOM carries none even with the flag on.

**Mounting is replacement.** Clear the range, then `mount(openComment, Comp, { props })`
— it must be `mount`, because calling the component directly renders the right
markup and registers no delegation root, so the island comes back inert. The
payload escapes every `-` and `>` out of the JSON so one string is safe for both
parsers. `render-ssr.test.js` § *islands* pins it; sierra's loader is the consumer.

## `tmpDir` — where a render's temp modules land

`renderComponent` compiles to disk and imports, so bare specifiers resolve from
wherever the temp module is written. `options.tmpDir` states it per call and is
threaded through the recursive compile so one import graph cannot be split across
two directories. The default stays Mesa's own package root, because a temp module
imports `@frontierjs/mesa/runtime`; sierra's build passes
`node_modules/.sierra/render`, which is what lets a prerendered layout import
`@frontierjs/sierra/router`. `render-component.test.js` carries the negative case —
the same import still fails under the default.

Inside a bundle or a `bun --compile` binary the renderer's own sibling path is
`/$bunfs/root/runtime.js`, which a module on disk cannot import.
`MESA_RUNTIME_DIR` names a real directory holding `runtime.js` and
`runtime-server.js` that re-export the bundled copy (`FJS-3542`).

A temp module is named by its text and this process's pid, and it lives until the
process exits. Two trees that compile a shared component to the same text name it
the same way, so the second root's import is answered by the module registry —
which is what lets a prerender of N pages import each layout once rather than N
times. The file cannot go sooner: a later importer is resolved against the disk,
not the registry, and dies with *Cannot find module*. The exit sweep removes them;
an age sweep removes what a killed process left. `render-cache.test.js` pins the
sharing, `render-component.test.js` § *temp module lifetime* the sweeps.

## What a browser global answers, and why nothing says so

A server render runs inside happy-dom, so the browser globals read through
`window` are **present and answering** rather than absent. `initRenderer` lifts
only a short list onto the global scope (`GLOBALS` in `render.js`), so the same
name written bare can answer differently or not at all. Measured under happy-dom
20 on Node 22, pinned by `render-ssr.test.js` § *what a browser global answers*:

| Read | Answer on the server |
| --- | --- |
| `window.innerWidth` / `window.innerHeight` | `1280` / `800` |
| `window.matchMedia(q).matches` | evaluated against that desktop: `(min-width: 900px)` true, `(hover: hover)` true, `(max-width: 600px)` false, `(prefers-color-scheme: dark)` false |
| `navigator.userAgent`, bare or through `window` | happy-dom's: `Mozilla/5.0 (X11; Linux x64) … HappyDOM/20.x` — `initRenderer` defines the bare name over Node's own getter |
| `window.devicePixelRatio` | `1` |
| `window.localStorage` | happy-dom's in-memory store, empty each process |
| `innerWidth`, `matchMedia`, `localStorage`, `devicePixelRatio`, bare | **absent** — a read throws `<name> is not defined` |

So a component that branches on viewport width or on a media query through
`window` bakes the desktop branch into the page — a plausible page, and nothing
reports.

**That silence is deliberate** (`FJS-D214`). Every neighbouring rule here is
silent by design — `{@attach}` does not run on the server, `$.onMount` is inert,
`watchProxy` is off (`FJS-146`, RULE 19) — and a diagnostic on a global read
would fire on every page of a prerender of hundreds, which is how a console
stops being read. The failure is real and rare; the noise would be constant.

**Write the branch so the server answer is the safe one**, or move it behind
`$.onMount`, or make the component an island. The mobile-first shape is not a
style preference here: the server always answers with the wide viewport, so a
layout that starts narrow and widens is correct in the baked page and a layout
that starts wide and narrows is not.

A bare read of a name the table marks absent fails loudly rather than quietly,
and the error names the component and the `.mesa` file it came from (`FJS-872`).
Guard it with `typeof localStorage !== 'undefined'`, which works — the global is
genuinely undefined rather than a throwing accessor.

---

## Testing

`render-ssr.test.js` ends with an **agreement suite**: eleven components
rendered both by `renderToHTML` and by mounting through the client runtime,
asserted identical.

That is the oracle available to a framework with no reference implementation to
diff against. Mesa cannot check itself against React's output, but it has two
renderers that must agree, and disagreement is always a bug in one of them.
Extend that suite when adding template features — a new block directive should
land with an agreement case, not just a client test.
