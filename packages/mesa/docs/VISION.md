# Mesa
## Reactive UI Language — Vision & Specification
---

## 1. Design Philosophy

Mesa is a JavaScript-native reactive UI language inspired by Svelte 4/5, SolidJS, and Malina.
It makes top-level reactivity natural through compiler-detected state, eliminates the need for
store APIs through ordinary JavaScript module exports, and provides clean idiomatic syntax
that is fully valid JavaScript AST throughout.

Mesa is built on five foundational principles:

- **Valid AST first** — every piece of Mesa syntax is valid JavaScript. No invented keywords,
  no special compiler-only tokens. A JavaScript parser can always parse Mesa source files.
- **Compiler over runtime** — as much work as possible is moved to build time. Dependency
  tracking, template binding detection, DOM wiring, and subscription management are all
  compiler responsibilities. The runtime is minimal.
- **Explicit intent** — the language rewards explicitness. Developers declare what they watch,
  what is reactive, and what intentionally floats outside the reactive graph. There is no
  silent magic.
- **Minimal API surface** — Mesa reuses existing JavaScript semantics (`let`, `const`, `var`,
  `export`, `await`, `$:`) and extends them with meaning rather than replacing them with new
  primitives.
- **DX parity with Svelte 4, performance parity with SolidJS** — familiar authoring experience,
  fine-grained reactive output.

### Compiled Output Strategy

Mesa's compiler targets `@frontierjs/mesa/runtime` and emits a named function per component:

```js fragment
import * as $$runtime from '@frontierjs/mesa/runtime';

// Template factory — cloned once per mount via cloneNode(true)
var $$tpl0 = $$runtime.template(`<p> </p>`, 0);

export default function Counter(__anchor, __props) {
  // In dev builds: $$runtime.push_component('Counter', 'Counter.mesa')
  // In prod: $$runtime.push_component()
  $$runtime.push_component();
  const $$option = { props: __props };
  $$runtime.unclaimedContent(__props, [/* declared props */], 'Counter');

  // Reactive signals (let → track, const → createMemo, export let → makeExternalProperty)
  const $$sig_count = $$runtime.track(0);
  const $$set_count = (v) => $$runtime.set($$sig_count, ...);

  {
    // Sequential DOM traversal — computed at compile time, runs once per mount
    const $$parentElement = $$tpl0();
    var el0 = $$runtime.child($$parentElement, true);

    // Auto-tracking reactive binding — reruns only when count changes
    $$runtime.render((__prev) => {
      var __a = `${$$runtime.get($$sig_count)}`;
      if (__prev.a !== __a) $$runtime.set_text(el0, __prev.a = __a);
    }, { a: ' ' });

    // Mount before the anchor comment
    $$runtime.append(__anchor, $$parentElement);
  }
  $$runtime.pop_component();
}
$$runtime.$$delegate(['click']);  // event delegation at module scope
```

Key properties of the output:
- **`var` for templates** — `var $$tpl0 = $$runtime.template(...)` avoids TDZ checks on every mount
- **Named function export** — `export default function Counter(anchor, props, block)` — the same `(anchor, props, block)` signature used everywhere: `mount()`, `keyBlock()`, `{#if}` branches, child components
- **`push_component()` in prod, `push_component(name, file)` in dev** — dev mode passes the component name and source filename for DevTools instance tracking. The compiler emits the dev form when `config.dev: true`.
- **Sequential traversal** — `child()`/`sibling()`/`pop()` replace path strings; calculated at compile time, O(1) per node at runtime
- **`render()` dirty-checking** — groups multiple text/attr bindings into one `createEffect`, compares with a `__prev` object, only updates changed nodes
- **`$slots`** — reads the compiler-injected `$$slots`, which answers whether the caller passed content under a name (`$slots.default` is the `children` prop); fixed by the caller's markup, so not reactive. It indicates which named slots have content (used as `{#if $slots.sidebar}`)

> **RULE 21** — The compiler's target is `@frontierjs/mesa/runtime`, which Mesa owns
> end to end. Compiled output imports nothing from a third-party reactivity library,
> so the signal graph, the flush and the DOM calls are one stack that can change
> together.

### Static Component Detection

The compiler automatically detects when a component is fully static — no reactive state,
no event handlers, no context, no async. Static components are flagged with `ctx.isStatic = true`
and can be rendered to HTML strings with zero JavaScript using `renderToHTML()`. See Section 17.

### File Types

| Extension | Meaning |
|---|---|
| `.mesa` | Mesa component — HTML template |
| `.md`   | Mesa component — Markdown template with frontmatter |

Both compile to the same output format. Use `compileSource(src, { filename })` or `compileFile(path)`
and the compiler routes automatically based on extension.

---

## 2. Top-Level Variable Semantics

Mesa's reactive model is built entirely on three existing JavaScript keywords. Their meaning
at the top level of a component script block is extended, not replaced.

**An instance script runs in the order it is written.** A statement above a declaration runs
above it, so `a = 5` followed by `let b = a` gives `b` the 5 — the answer plain JavaScript
gives for the same lines, which is the only oracle the question has. The one departure is
a declaration something already emitted NEEDS: a class used by a `const` written above it,
or a memo another memo reads, is pulled up. That is the dependency sort, applied where it is
required rather than to the whole script (`FJS-846`). Svelte 4 hoisted literal `const`s and
pure functions out of the instance body wholesale and it cost three bugs (#2687, #1895,
#2542); Svelte 5's sync mode preserves source order exactly.

> **RULE 1b** — An instance script runs in source order. A declaration is pulled up
> only when something already emitted needs it — a class a `const` above it uses, a
> memo another memo reads — and nothing else moves (`FJS-846`).

### 2.1 `let` — Mutable Reactive State

A top-level `let` declaration is the primary reactive primitive in Mesa. The compiler tracks
it, wires it to the reactive graph, and re-renders any template bindings when its value
changes. A `let` variable can be assigned at any time — by the developer, by a `bind:value`
directive, or by any function in scope.

```js
let count = 0             // reactive signal, instance-scoped
let selectedState = ''    // reactive, bindable
let query = ''            // reactive, bind:value target
```

The initializer is evaluated **once at component init** and never re-runs. `let` is always
a snapshot — it does not track its initializer for future changes. To derive a `let`
variable from other reactive state on an ongoing basis, use the `$:` writable derived form
(see Section 4.5).

```js fragment
let selectedCity = cities[0]       // snapshot of cities[0] at init — independent after that

$: selectedCity = cities[0]        // writable derived — re-derives when cities changes,
                                   // but can still be overridden by bind:value
```

> **RULE 14** — `let` initializers are snapshots. The initializer runs once at
> component init and the variable is independent of it afterwards; `$: name = expr`
> is the form that keeps re-deriving.

> **RULE 1** — `$:` annotations are top-level scope only — never inside functions, blocks,
> or callbacks. **Enforced**: a nested one is a compile error naming the line. It used to
> compile to a plain JavaScript label wrapping a one-shot assignment, which is right on the
> first call and stale after it with nothing said.

> **RULE 2** — The compiler detects derived values. A top-level `const` is derived when it
> transitively depends on something that can MOVE — a `let`, a prop, a `$context` read, an
> awaited value, or a watched import. Every other `const` is static.

### 2.2 `const` — Derived / Static

A top-level `const` is either a static value or a compiler-detected derived value. If it
reaches a value that can move, the compiler automatically re-derives it when that value
changes. The developer cannot manually assign to it — but the compiler can re-derive it.
This is not a contradiction: `const` means the developer cannot override it, not that the
value never changes.

```js
const double = count * 2              // derived — reruns when count changes
const isDark = theme === 'dark'       // derived from theme
const cities = await getCities(state) // async-derived — reruns when state changes
const MAX = 100                       // static — no reactive deps, inlined as literal
```

*Something that can move* is the load-bearing half, and the closure is transitive:

```js
const a = 1                           // static
const b = a                           // static — a cannot move
const c = b + page                    // derived — reaches `let page`
```

Deriving is not free, because it makes the initializer LAZY. A `const` whose initializer
has a side effect — `const handle = subscribe(channelId)` — runs it only if something
reads the const, so promoting one nothing reads means the subscription never happens
(`FJS-D212`). A callback that WRITES a `let` names it too, so `const tick =
setInterval(() => { now = Date.now() })` is derived. **The compiler warns when a derived
`const` that calls something is read nowhere, or only in `onDestroy`/`onCleanup`** —
the disposer shape, where the initializer would run at teardown if at all (`FJS-1062`).
Work that starts at mount is `var tick = setInterval(…)`: sampled once, eagerly.

A `const` may reach itself from a callback its initializer hands out — `const auto =
make({ onsaved: () => auto.adopt() })` — and gets the value there, never the memo. A call on
its own name does not promote it, and when it is derived for another reason the callback
reads through the memo like every other read. Read outside a callback, before it has a
value, it is a compile error (`FJS-1064`).

### 2.3 `var` — Non-Reactive Sampler

A top-level `var` intentionally floats outside the reactive graph. It can **read** reactive
values without subscribing to them — capturing a snapshot at a point in time. Writing to
a `var` notifies nobody. It is invisible to the reactive system in both directions.

```js
let price = 100
var snapshot = price        // captures current value of price, but does NOT subscribe
                            // snapshot stays 100 even if price changes later

var previous = null         // capture last-known value before an async update
var stagedInput = ''        // hold user input before committing to reactive state
var cache = new Map()       // memoization cache — reads/writes don't trigger re-renders
```

> **RULE 3** — The compiler detects template bindings. Every top-level reactive variable
> referenced in the template is automatically wired for rendering — no manual subscription
> needed.

> **RULE 4** — Scoped variables (declared inside functions or blocks) are NEVER tracked by
> the compiler. They are plain JavaScript. However, they CAN read and write top-level
> reactive state.

> **RULE 5** — All Mesa source code and all compiler output must be valid JavaScript AST.

---

## 3. Component Props

Mesa uses all three variable keywords after `export` for prop declarations. `export` signals
the value comes from outside the component. The keyword after `export` determines the
component's relationship to that value — exactly as it does for internal variables.

```js
export let  price    = 49.99   // reactive prop — parent can update, component can reassign
export const sku     = 'WGT'   // immutable prop — parent can update, component cannot reassign
export var  taxRate  = 0.08    // non-reactive prop — snapshot at mount, ignores future parent changes
```

### 3.1 `export let` — Reactive Prop

The parent can pass a new value at any time and the component re-renders. The component can
also reassign the variable directly. Two-way binding with `bind:` is supported and meaningful.

```js
export let quantity = 1        // parent writes, component reads and writes
export let selected            // no default — undefined until parent provides
```

**`undefined` means not given, so the declared default applies; an explicit `null` is how a
caller clears it.** `<Logo source={settings.image} />` with no `image` renders the default,
at mount and on every later push, in the browser and in a server render — the split
Invariant 9 makes for a patch. It holds for `export let`, `export const` and `export var`.

### 3.2 `export const` — Immutable Prop

What `export let` compiles to, minus the setter: the same tracked signal, with the
initializer as the fallback when the parent passes nothing. The component **cannot**
reassign it — a write is a compile error naming the prop, and `bind:this` hands the
parent a read-only accessor that throws.

**Immutable describes the component, not time.** A later value from the parent still
reaches it and the component re-renders; freezing at mount is `export var` (§3.3), and
is a stale screen wherever it is not what was meant.

```js
export const sku      = 'WGT-001'   // component cannot do: sku = 'other'
export const currency = 'USD'       // stable within component, parent-controlled
```

### 3.3 `export var` — Non-Reactive Prop

The parent passes a value at mount. The component snapshots it immediately and **never
re-reads it**, even if the parent later passes a different value. Use for mount-time
configuration that the component treats as fixed for its lifetime.

```js
export var taxRate = 0.08      // captured once at mount — parent changes ignored
export var region  = 'US'      // stable for the component's lifetime
```

### 3.4 `bind:` Validity

| Prop declaration | `<Child bind:p>` valid? | Reason |
|---|---|---|
| `export let p`   | ✓ Yes | Child can reassign — parent observes changes |
| `export const p` | ✗ Warning at mount | Child cannot reassign — nothing to bind back |
| `export var p`   | ✗ Warning at mount | Child ignores parent updates — binding is inert |

> **RULE 22** — `bind:` is only valid on `export let` props. `export const` is
> read-only on the child side (§3.2), so there is nothing to bind back.

A component compiles alone, so the parent never sees which keyword the child
used: `<Child bind:p={x}>` compiles for all three, and `bindProp` warns once at
mount, naming `export const` or `export var`, and wires nothing back. Inside the
child the keyword is visible, so the child binding its OWN `export const` or
`export var` prop to an element (`<input bind:value={p}>`) is a compile error
(§20.1).

The table above is the *child* side. The parent side has a matching requirement:
the variable being bound must be a writable top-level `let`, since the child's
changes are written into it. Binding to a `const`, a `var`, an import or a
function is a compile error naming the variable — see RULE 13a (§6) for what the
`var` one says instead of `let`. **Enforced** — until
[`FJS-1068`](../../../ISSUES_ARCHIVE.md#fjs-1068) only the `export const` half above was,
and a bare `const` threw `TypeError: Assignment to constant variable` on the
first keystroke instead. A derived `const` is answered with `$: name = expr`
(§4.5), which is what that form is for; only a bare identifier is graded, so
`bind:value={draft[key]}` still compiles.

```mesa fragment
let name = ''
<Child bind:value={name} />     <!-- parent → child via props, child → parent via bindProp -->
```

Both directions are live: the parent's writes push into the child's prop signal,
and the child's writes are read back out. Nothing loops — the value that comes
back from the child is the one already in the parent's signal, so its equality
check stops there.

### 3.5 What an Instance Script Exports

An instance `<script>` exports props and methods and nothing else, in four forms:

| Form | Is | The parent's later values | The child may write it |
|---|---|---|---|
| `export let` | a prop (§3.1) | arrive | yes |
| `export const` | a prop (§3.2) | arrive | no — a compile error naming the prop |
| `export var` | a prop SNAPSHOTTED at mount (§3.3) | never arrive | — |
| `export function` | a method on what `bind:this` hands the parent (RULE 36) | — | — |

> **RULE 56** — An instance `<script>` exports exactly those four forms. `export default`,
> `export *` and a bare `export { … }` are compiler errors — module scope is
> `<script module>` (§11), where an export is an ordinary ES export.

**`var` is the one form whose behavior cannot be read off its keyword.** `let` reads
*mutable* and `const` reads *the child may not write it*, but `var` reads *the same as
`let`, older* — which is the opposite of what it does. It is a prop that is read once when
the component mounts and never updated by the parent again. Reach for `export let` unless
a frozen value is what is meant; a snapshot is a stale screen wherever it is not
([FJS-D211](../../../DECISIONS.md#fjs-d211)).

---

## 4. The `$:` Annotation System

Mesa repurposes the JavaScript labeled statement syntax (`$:`) as its reactivity annotation
layer. Every `$:` form is valid JavaScript AST. The compiler interprets the shape of the
labeled statement to determine its behavior.

### 4.0 What `$:` is for

`let` / `const` / `var` (§2) cover reactive *values*. `$:` covers everything that isn't a
value declaration, and it is exactly three things:

| | | |
|---|---|---|
| **Watches** | make inert state observable | §4.1 |
| **Effects** | run code when something changes | §4.2, §4.3, §4.4 |
| **Writable derived** | a value `const` can't express | §4.5 |

Two facts explain nearly every question about which form to use.

> **RULE 43** — **Replacement is reactive. Mutation is not.**
> `o = { … }` notifies. `o.n = 2` does not, unless a `$:` path watch covers it.
> This holds identically for local `let` objects and imported ones.
>
> **`o = o` is the third option**: self-assignment means "I mutated
> this in place, notify anyway" and always notifies, skipping the equality guard
> for that one write. It reads as a no-op and is not one — that is the point of
> the idiom. It works identically for a local `let` and for a `$:`-watched
> import, where it has always been the documented way to announce an external
> mutation, and identically in a `<script>` function, an inline template
> handler and a `$:` watch handler. It reaches whoever holds
> the object: a `const first = o.items[0]` that answers the same object, and a child
> holding it as a prop, unless the child has put its own value there.

> **RULE 44** — The compiler tracks what it compiled. It knows every `let` and `const`
> in the component, so those need no annotation to be read reactively. It knows nothing
> about an imported binding, so anything imported is inert until a `$:` says otherwise —
> a `$:` in any component on the page, since a watch belongs to the object (RULE 47). A
> read of an imported path waits on that path: while nobody declares it the read costs one
> subscription and nothing fires, and once a `$:` anywhere arms it the read follows it.
>
> **An imported primitive is a constant, and no `$:` makes it otherwise.** A watch observes
> an object's fields and a number has none, so `const d = count * 2` over an imported
> `count` is static in every position, exactly as `const d = MAX * 2` is. That holds even
> when the producing module reassigns an `export let count`: the binding changes and nothing
> re-reads it. State that moves is a field on an exported object — `store.count`, not
> `count`.
>
> **A `const` built from an import is the same read.** `const d = store.count * 2` with no
> `$:` on `store.count` anywhere computes once, and `{d}` shows it for ever, exactly as
> `{store.count}` does. Add the watch to make it a derivation, or write `var` to say it is
> a snapshot (§6).
>
> **A file with no `$:` of its own on an import reads it through the proxy only when it is
> a plain object or array.** An imported class instance — a client, a connection, anything
> built with `new` — is read raw there, because its methods would run with the proxy as
> `this`, where its private fields throw. A watch in another component never covers that
> read; a `$:` on the instance in this file does, and is this file saying it is safe.
>
> The compiler lists every imported read no `$:` here covers — in the template and in a
> top-level `const` — on `analysis.armedElsewhere`: each follows its path once some other
> component's `$:` arms it, and is fixed until then. A dev build hands the list to the
> devtools panel, which shows each one beside the component's signals with the watch that
> would track it; `externalReactivityHints: 'strict'`, which Sierra sets, also warns at
> build time (`FJS-1340`, `docs/EXTERNAL_REACTIVITY.md`).

Everything below follows from those two.

---

### 4.1 Watches — making inert state observable

A watch has no body. Its only effect is that the component re-renders when the watched
path changes. It exists because imported objects are opaque to the compiler, and because
mutation is not reactive by default.

```js
import { user, cart } from './store.js'

$: user              // whole object — any mutation re-renders
$: user.name         // surgical — only when user.name changes
$: cart.total        // ignores cart.items entirely
$: (cart.items, cart.total)   // multi-path — either one re-renders
```

The imported object is untouched. Mesa wraps it in a Proxy at the component level; the
`.js` file stays plain JavaScript with no Mesa awareness. See §5.

The same syntax opts a **local** `let` object into deep watching, because RULE 43 applies
there too:

```js
let filters = { q: '', page: 1 }

$: filters.q         // now `filters.q = 'x'` re-renders, not just `filters = {…}`
```

> **RULE 6** — Path watching uses optional chaining semantics.
> `$: cart.items.length` is a hard watch — `cart` and `items` must exist.
> `$: cart.items?.length` is a soft watch — handles `items` being undefined.

> **RULE 45** — A watch only fires for writes that go **through** the proxy Mesa
> created. A write on the raw object from outside is invisible. Within a component this
> is automatic. A `.js` module that owns state and wants its own writes to notify must
> take a handle with `watchProxy(state)` and write through that — see §5.

> **RULE 46** — A watch declared at a path covers that path **and everything beneath
> it**. `$: page` opts the whole object into deep reactivity; `$: page.user.preferences`
> opts in that subtree at any depth; a sibling subtree stays silent. A read subscribes to
> the nearest declared watch covering it, so granularity follows the watch you declared,
> not the depth of the property you read.
>
> A property key is a single segment whatever it contains: `obj['a.b'] = 1` is a write to
> the key `a.b`, and does not notify a watch on `obj.a`.

> **RULE 48** — `delete obj.key` notifies the watches covering that key, exactly as
> `obj.key = undefined` does. Deleting a key that was not present notifies nothing.

A **symbol-keyed** write or delete is not a change at a path — a symbol cannot be a
watch segment, and reading one subscribes to nothing, because `Symbol.iterator` and its
kind are protocol lookups rather than state. It is still a change to the object, so it
fires the watches that cover the object itself and nothing narrower.

**Cloning a watched object: unwrap it first.** `structuredClone` refuses a proxy, and
spreading does not help — `{...state}` copies each property through the get trap, and a
nested object comes back as a proxy again, so the clone throws `DataCloneError`. No
caching arrangement can fix that: the get trap has to return a proxy or there is no
reactivity beneath the first level. `unproxy(state)` is the answer and returns a plain
deep copy, which is also what to log and what to send over the wire.

> **RULE 49** — Values with internal slots — `Date`, `Map`, `Set`, `RegExp`, `Promise`,
> typed arrays, `Error`, and any platform object that names its own kind, as `URL`,
> `Headers`, `File`, `WeakRef`, a generator and a DOM node do — are handed through the
> proxy untouched. Their methods work
> normally, and their **contents are not reactive**: mutating a `Map` or advancing a
> `Date` fires nothing. Reassigning the property that holds one is reactive as usual.
> Wrapping them could never have made them reactive — their state lives in slots no
> proxy trap observes — and doing so broke every method call with an
> "incompatible receiver" `TypeError`. Class instances using **private fields** have the
> same limitation and are not detected; keep them out of watched state.

> **RULE 47** — Watches are a property of the **object**, not of the component that
> declares them. The registry is keyed by the object and shared across the page, so a
> `$:` any component declares covers the same path read in every other one (`FJS-D2391`):
>
> ```html
> <!-- Header.mesa -->            <!-- Cart.mesa -->
> <p>{cart.total}</p>             $: cart.total
> ```
>
> `{cart.total}` in Header follows `cart.total` while Cart is on the page, whichever of
> the two mounted first: a read made before any watch existed waits on the path, and the
> `$:` that arms it later wakes it. **Mount order is no input.** A path nobody declares is
> inert — the read is made, and nothing fires.
>
> **A watch is never removed.** It outlives the component that declared it, until the
> page reloads, so a path once armed stays armed.
>
> Because the cover comes from another file, nothing in the reader's source says why it
> re-ran, so a dev build names it: the devtools log records each such update with the
> component whose `$:` armed the path. **Write `$:` for the path when this component cares,
> and `var` when you want the value as it was.** An arming elsewhere can cause an extra
> render here, never a missed one this component asked for.
>
> A file reads an import it declares no `$:` on through the plain-object proxy
> (`watchProxy(x, 1)`), so an imported class instance is read raw there, and a watch
> elsewhere does not reach that read (RULE 44).

> **RULE 64** — **A call follows this component's watches.** The compiler cannot see what an
> imported function reads, so `{money(v)}` under `$: prefs.currency` would otherwise re-run
> only when something beside it in the same `render()` happened to name `prefs`. A call to
> an imported function — or to a local function whose body reaches one — re-runs when any
> `$:` on an import in this component fires (`FJS-D404`):
>
> ```html
> <script>
>   import { money } from './money.js'
>   import { prefs } from './prefs.js'
>   export let value
>   $: prefs.currency
>   const shown = money(value)       // derived over `value`, and now over the watch
> </script>
> <p>{shown}</p>
> <p>{money(value + 1)}</p>          <!-- re-runs when prefs.currency moves -->
> ```
>
> **A watch adds a trigger only where Mesa already re-runs something**: a template binding
> (text, attribute, `{#if}`, `{#each}`, a prop) and a `const` that is already derived. It
> never creates reactivity. A static `const` stays the value it was at mount, and a handler,
> a callback that runs later, an `{#await}`, an `await` in a `const` and an `{@attach}`
> never read it — a re-run of the next two is a request and of the last a teardown and a
> setup, not a diff. An attachment that must follow an import names it in its options
> getter (`{@attach zone(() => ({ items, focus: focus.client }))}`). A watch on another path of the same
> import does not fire it, so the narrowest `$:` costs the least. What it costs is that
> every such call in the component re-runs when a watch fires, whether or not it reads the
> watched path; the result is compared before anything is written.

---

### 4.2 Effects with explicit dependencies — `$: deps, handler`

The dependency list is declared; the handler runs untracked, so reads inside it never
add subscriptions. This is the form to reach for by default.

```js
$: cart.total, () => syncToServer()
$: cart.total, syncToServer                    // function reference shorthand
                                               // (unbraced form only — see RULE 52)
$: (cart.total, selectedId), () => sync()      // multi dep
```

> **RULE 7** — Watch+handler: the handler is always last, always outside parentheses.
> Parentheses group multiple dependencies only.

**Deferred.** The handler does not run on mount. It runs on the first change and every
change after.

```js
$: userId, () => { localCount = 0 }   // does NOT reset on first render
```

"When X changes, do Y" reads as change-triggered, and firing on mount is usually wrong.
To run on mount as well, drop the handler: `$: load(userId)` is an auto-tracked effect (§4.3),
which runs at setup and on every change of `userId`. Where the handler needs `prev`, call it
once directly above the watch, `load(userId)` then `$: userId, load`. `$.onMount(load)` beside a
watch loads twice when `userId` moves between setup and mount, so keep it for work that needs
the DOM. The "initialize, then keep in sync" case is almost always a
`const` memo in disguise — if you find yourself writing an effect whose whole body assigns
a value derived from its own dependency, you wanted `const`.

**Previous value.** The handler receives the current and previous values:

```js fragment
$: userId, (id, prevId) => load(id, prevId)
$: (a, b), ([a, b], [prevA, prevB]) => …       // multi dep gives arrays
```

A dependency may be an expression. The handler receives its value and runs only when that
value differs, as it would over a `const` holding the same expression. Like that `const`, it
is computed at mount:

```js fragment
$: count * 2, (now, was) => …                  // now is count * 2
$: cart.items.length > 0, (any) => …           // runs when the answer flips
```

Deferring is what makes `prev` meaningful — the first invocation *is* the first change,
so there is always a real previous value rather than `undefined`.

> **RULE 59** — `prev` holds a reference. A **replaced** object gives a genuine previous
> value; an object **mutated in place** gives the same reference for both. Producing a
> distinct previous would mean deep-cloning every read, so Mesa doesn't.

**Cleanup and async.** The handler's return value is registered as a cleanup, run before
the next invocation and on destroy:

```js fragment
$: selectedId, () => {
    const c = new AbortController()
    fetch(`/api/${selectedId}`, { signal: c.signal }).then(…)
    return () => c.abort()                     // cancels the in-flight request
}

$: selectedId, async () => {
    const c = new AbortController()
    $.onCleanup(() => c.abort())                // before the first await
    result = await (await fetch(`/api/${selectedId}`, { signal: c.signal })).json()
}
```

---

### 4.3 Effects with automatic dependencies — `$: expr` and `$: { block }`

The dependencies are whatever the body reads.

```js
$: console.log(count)
$: document.title = `${count}`

$: {
    console.log(cart.total)
    document.title = `${count}`
}
```

> **RULE 60** — Auto-tracked effects run on mount and cannot be deferred. They discover
> their dependencies **by running**; withholding the first run would subscribe to nothing.
> Only the explicit-dependency form of §4.2 can defer, and that is a mechanical
> consequence, not a style choice.

Auto-tracking sees reactive values the compiler knows about. It does **not** register path
watches on imported objects — `$: { cart.total }` reads an inert property. Use the
unbraced form (§4.1) for those.

---

### 4.4 Ordered watch groups

When several handlers share a dependency and must fire in a defined order, wrap them in a
block. Each line is a `dep, handler` pair:

```js
$: {
    stateSignal, () => resetPage()
    stateSignal, () => fetchData()
    stateSignal, () => logAnalytics()
}
```

Handlers fire in declaration order, once per reactive flush. A group is deferred, as
`$: dep, fn` is: no handler runs on mount. Handlers that must also run on mount are an
auto-tracked block, `$: { resetPage(query); fetchData(query) }`.

Each handler receives `(value, prev)`, and its return value and `$.onCleanup` are its cleanup,
as in §4.2. A block is all `dep, handler` lines or all code; one mixing them is a compile error.

> **RULE 52** — Inside a `$: { }` block the handler must be an **inline function**. The
> reference shorthand (`$: dep, syncFn`) is available only on the unbraced form, because
> `{ a, syncFn }` and `{ a, b }` have identical ASTs — there is no way to tell an intended
> handler from a pair of values being read.

```js fragment
$: { userId, () => load() }     // ✅
$: { userId, load }             // ❌ compile error — write `() => load()`
$: userId, load                 // ✅ unbraced — shorthand is fine here
```

#### Block versus sequence

`$: (a, b)` and `$: { (a, b) }` have **identical ASTs** — both are a sequence expression
of two identifiers. The parentheses are the only thing that distinguishes them, and the
compiler reads them from source position.

```js fragment
$: (cart.items, cart.total)      // multi-path watch — §4.1
$: { (cart.items, cart.total) }  // compile error — see §4.8
```

> **RULE 14b** — `$: (a, b)` is a multi-path watch. `$: { … }` is a block: it runs code.
> A block whose body only reads values is an error, not a watch.

---

### 4.5 Writable Derived — `$: name = expr`

An assignment-shaped `$:` creates a writable derived signal — it re-derives when its
dependencies change, but can be overridden by `bind:value` or direct assignment at any
time.

```js
$: selectedCity = cities[0]    // re-derives when cities changes,
                               // but bind:value on a <select> can still override it
$: doubled = count * 2
```

This is the one value form `const` cannot express: `const` is derived *and authoritative*,
so it would clobber a user's selection on every recompute.

> **RULE 14a** — A writable derived signal re-derives unconditionally whenever its
> dependencies change. Overrides are temporary, and the last write in program order wins:
> `cities = next; selectedCity = next[1]` in one handler keeps the second line, and the
> other order re-derives. For permanent detachment, use `let` with a `$:` watch+handler:

```js
let selectedCity = cities[0]                     // plain let — snapshot at init
$: cities, () => { selectedCity = cities[0] }    // only resets when you say so
// a user override via bind:value now persists across cities changes
```

Note that under RULE 60 the watch+handler does not fire on mount, so the initial value
comes from the `let` initializer rather than from the handler.

---

### 4.6 Debug Labels — `$_name:`

A `$_name:` prefix on any `$:` annotation attaches a debug name visible in the Graph panel
and runtime dev tools.

```js fragment
$_fetchData: selectedId, async () => { ... }
$_computeTotal: total = items.reduce(...)
```

---

### 4.7 Timing and phase

Signal writes coalesce. Multiple writes anywhere in the same tick — event handlers,
timers, promise callbacks — accumulate into a single flush on the next microtask.

> **RULE 61** — Within a flush, everything that builds the DOM runs before user effects.
> A `$:` effect therefore observes the DOM **as it is after** the change it is reacting
> to, matching Solid's `createEffect` and Svelte's `$effect`.

```js
$: items, () => { count = el.childNodes.length }   // sees the new children
```

Two consequences worth knowing:

**The DOM has not updated yet inside your own handler.** Writes are deferred to the
microtask, so synchronous code after a state change still reads the *previous* DOM. That
is the "before update" window, and it is the whole remainder of the handler:

```js
function addMessage(m) {
    messages = [...messages, m]
    const wasAtBottom = atBottom(el)             // still the OLD DOM
    $.tick(() => { if (wasAtBottom) scrollToBottom(el) })
}
```

**`$.tick()` resolves after the DOM has updated.** Use it to read the result of a change
you just made.

> **RULE 62** — The *initial* run of an auto-tracked effect happens during component
> setup, before the template exists. Only updates are ordered after the DOM. Explicit-
> dependency effects are unaffected, having no initial run at all (RULE 60).

#### The flush in build-system terms

Mokhov, Mitchell & Peyton Jones (*Build Systems à la Carte*, 2018) describe a
build system as two independent choices: a **scheduler**, which decides what
order tasks run in, and a **rebuilder**, which decides whether a task needs to
run at all. Mesa's flush uses the same vocabulary. A signal is an *input*. A
memo (`const`, `{@const}`) is a *task*. A render and a `$:` effect are tasks
nobody reads, so they sit at the end of the chain. Dependencies are **dynamic**,
the paper's *monadic* tasks: a node learns what it read by reading it, and it
re-subscribes on every run.

- **Rebuilder: dirty bit with early cutoff.** A write marks the node dirty. A
  memo recomputes and then compares the new value with its `equals` (by default
  `Object.is`). An equal value wakes nobody, which is the paper's *early
  cutoff*. The comparison is on the value alone, with no stored trace, so
  nothing survives a page load. That is Excel's rebuilder with cutoff added,
  not Shake's verifying traces.
- **Scheduler: restarting, ordered by DOM depth, with suspending reads.** The
  queue runs in tiers: first derivations, shallowest DOM depth first; then
  whatever builds DOM; then user effects (RULE 61). When a node's owning block is
  still pending, the node is sent back to the queue rather than run. That is the
  paper's *restarting* scheduler, as in Excel's calc chain. A read that reaches a
  dirty memo before the flush does recomputes it on the spot, which is the
  *suspending* strategy of Shake, so the result is a hybrid. The ordering key is
  *how many blocks enclose this node*, not topological rank. The paper gives no
  name for this key, because a build has no tasks that another task might remove
  (`FJS-303`).

The one part of Mesa the paper does not cover is **disposal**: a task can be
removed by another task in the same flush, and depth ordering exists so that the
removal happens first.

---

### 4.8 Compile errors

> **RULE 50** — A `$: { }` block runs code. If every top-level statement in it is a bare
> read, it is a compile error.

```js fragment
$: { }               // error — empty
$: { count }         // error — reads, does nothing
$: { (a, b) }        // error — reads, does nothing
$: { cart.total }    // error — reads, does nothing; and registers no path watch
```

Effects do not drive renders in Mesa — a template's `{a}` tracks its own reads — so an
effect with no side effect is unobservable. Every form above is someone reaching for
braces to express a watch. The error names the form they wanted.

A computed key is not a path, so `$: items[0].n` is an error that names `$: items`, which covers
everything beneath it (RULE 46).

`$: if (…) { }`, `$: for (…) { }` and other statement forms are also errors; wrap the
body in a block instead.

> **RULE 53** — The compiler *reports*; the build *decides*. `compileSource` collects
> diagnostics into `analysis.errors` and `analysis.warnings` and throws only on a parse
> failure. Every Vite plugin that serves Mesa fails the transform on a non-empty
> `analysis.errors` — an error is wrong code, and serving it means the compiler caught
> the fault and told nobody. Warnings still produce output.

---

### 4.9 Complete `$:` Pattern Reference

| Form | Purpose | Runs on mount |
|---|---|---|
| `$: path` | Watch a path — external or local object | — |
| `$: (p1, p2)` | Watch several paths | — |
| `$: dep, fn` | Effect, explicit deps, `fn(value, prev)` | no |
| `$: (d1, d2), fn` | Effect, multi dep, `fn([…], […])` | no |
| `$: expression` | Effect, auto-tracked | yes |
| `$: { block }` | Effect, auto-tracked, multi-statement | yes |
| `$: { dep, fn`<br>`   dep, fn }` | Ordered watch group | no |
| `$: name = expr` | Writable derived signal | — |
| `$_label: …` | Debug label on any form | — |
| `$: { (a, b) }` | **Compile error** — §4.8 | — |
| `$: { dep, fnRef }` | **Compile error** — handler must be inline (RULE 52) | — |

---

## 5. Shared State — Plain JavaScript Modules

Mesa has no store API. There is no `writable()`, no `readable()`, no `derived()`, and no
`$store` prefix in templates. Shared state is plain JavaScript.

```js
// store.js — completely plain JavaScript, no Mesa, never compiled
export const user = { name: 'Alice', role: 'admin' }
export const cart = { items: [], total: 0 }
```

```js
// Component.mesa
import { user, cart } from './store.js'

$: user.name         // this component re-renders when user.name changes
$: cart.total        // this component re-renders when cart.total changes
```

```html
<p>{user.name}</p>
<p>{cart.total} items</p>
```

> **RULE 8** — Shared state is plain JavaScript. Any exported object from a `.js` file
> can be made reactive in a Mesa component with a `$:` path declaration.

#### Writing to shared state

A component's `$:` watch only sees writes that go **through** the proxy Mesa created
(RULE 45). Reads and writes from inside components are automatic. A module that owns
state and mutates it itself must take its own handle:

```js
// store.js
import { watchProxy } from '@frontierjs/mesa/runtime'

export const cart = { items: [], total: 0 }
const _cart = watchProxy(cart)               // same instance every component gets

export function add(item) {
    _cart.items = [..._cart.items, item]     // notifies $: cart.items
    _cart.total = _cart.items.length         // notifies $: cart.total
}
```

`watchProxy` is cached per object and idempotent, so every component and the module share
one proxy — a write through any of them fires exactly the paths that are watched, and
nothing else.

> **RULE 51** — Reactive *logic* does not belong in `.js` modules. A store holds state and
> the functions that write it; deriving and reacting happen in components. Anything shared
> and derived is computed at the write site, not the read site.

That rule is a discipline, not an enforcement — `createSignal` and `createEffect` are
ordinary functions and work anywhere. When you genuinely need an effect outside a
component, `createEffect` returns a disposer and owns any effects created inside it;
`onCleanup` with no owner warns rather than silently dropping the callback.

#### Lifetime boundaries — `createRoot`

Mesa long declined to ship a scope primitive at all, on the grounds that naming the
pattern is what blesses it. That reasoning holds for the case RULE 51 is about — a `.js`
store reaching for reactivity it should not have. It does not reach the places where
something genuinely *owns* a span of work and must end it: mounting an app, rendering a
page to a string, tearing down a preview to show another.

```js
const html = createRoot((dispose) => {
  Component(anchor, props, null)     // effects created here belong to this root
  flushSync()
  const out = container.innerHTML
  dispose()                          // …and end here
  return out
})
```

> **RULE 54** — `createRoot(fn)` gives **ownership without tracking**. Everything created
> inside belongs to the root and dies with `dispose()`; the root itself subscribes to
> nothing and can never re-run. Use it where a lifetime begins and ends — a mount, a
> server render — never as a substitute for a component.

The "without tracking" half is the part that earns the primitive, and it is not a
nicety. `createEffect` is the obvious substitute and it is wrong here, because an effect
*subscribes to what its body reads*. A component that reads and then writes a store
during setup — an analytics counter, a "seen" registry — re-notifies the very
subscription that is scaffolding it:

```js
const Page = (anchor) => {
  const n = hits()          // the enclosing createEffect subscribes to `hits`
  setHits(n + 1)            // …and this write re-notifies it
  anchor.before(el('hit ' + n))
}
```

| Scaffolding | Times the component ran for ONE page |
|---|---|
| `createEffect` + `dispose()` | **101** — a hundred copies of the markup, then the per-node cycle cap |
| `createRoot` + `dispose()` | **1** |

The `createEffect` version also reports `Update cycle detected … two reactive statements
write each other's signals`, which is a lie: the cycle is the scaffolding, not the
component. A root that cannot subscribe cannot produce that failure at all.

---

### CSS scoping — the class goes on the subject

```html
<button>click</button>
<style>button { color: red }</style>
```

compiles to

```html
<button class="mHASH">click</button>
<style>button.mHASH { color: red }</style>
```

> **RULE 55** — a component's scoped CSS is emitted by appending `.mHASH` to the
> **rightmost compound selector** — the selector's subject — and every element
> in a component that has styles carries that class. A component therefore
> styles **its own elements, including its root**, and reaches **no** element
> belonging to a child component. Cross a component boundary with `:global(...)`.

Two consequences worth stating plainly, because the previous behavior was the
opposite of both:

- **You can style your own root.** Scoping used to emit `.mHASH button`, an
  *ancestor* selector, while putting the class *on* the element — and
  `.mHASH button` matches a `button` INSIDE a `.mHASH` element, never the
  `<button class="mHASH">` carrying it. So a rule targeting the component's own
  root silently did nothing. It was also only added to elements that already had
  a `class` attribute, so a bare `<button>` never got one at all. Both are fixed.
- **Your styles no longer leak into child components.** The ancestor form put
  every descendant of the component root in range, including the markup of any
  child component it rendered. The subject form cannot: a child's elements carry
  the child's hash. **This is a breaking change** for any component that was
  reaching into a child — use `:global(...)`, which exists for exactly this.

`:global(...)`, `:root`, `html` and `body` are emitted unscoped, unchanged. In a
nested rule, a compound containing `&` is already scoped through its parent and
is left alone — but the subject still gets scoped, so `& + p` becomes
`p.mHASH + p.mHASH` rather than leaving the trailing `p` free to match anything
adjacent on the page.

A component with no `<style>` block emits no scope class at all.

RULE 51 is unchanged by this. Reactive *logic* still does not belong in a `.js` module;
`createRoot` is for owning a lifetime, not for doing reactive work outside a component.

> **RULE 9** — Store files cannot import from component files. The compiler does not check it.

> **RULE 10** — Stores do not import each other in a circle. The compiler does not check it.

---

## 6. `var` in the Component — Non-Reactive Sampling

`var` is the reactive system's escape hatch. It can sample reactive values at a point in
time without subscribing to future changes. Writes are invisible — nothing re-renders.

```js
let price = 0                         // reactive signal
var snapshot = price                  // samples price NOW — does not subscribe
var previous = null                   // holds last value for comparison

$: selectedId, async () => {
    previous = price                  // capture before async — no re-render
    price = await fetchPrice(selectedId)
}
```

**A `var` in the template renders the value it was sampled at.** That is what writing
`var` declares: `var createLevel = orders.gate.create` over a value that never moves, or
an `export var` prop (§3.3), which exists to be captured once and shown. A value the
template must follow is `let`, `const` or a `$:`; a read nothing watches is reported by
the external-reactivity check, which owns that question
([`FJS-D381`](../../../DECISIONS.md#fjs-d381)).

> **RULE 13** — `var` is a non-reactive sampler — reads without subscribing, writes
> without notifying. In the template it is the declared snapshot, and nothing warns.

> **RULE 13a** — `bind:` on a `var` is a compile error, and the error names
> `oninput` rather than `let`. Write-without-re-render is a real thing to want —
> §2.3's own `stagedInput` is it — and a handler writing a `var` is how it is
> spelled. What `bind:value={someVar}` gave instead was a half-binding: the DOM
> written once at mount and never again, so `bind:` meant one thing on a `let`
> and another one line away on a `var`, selected by a keyword the template cannot
> see. The capability survives, the ambiguous spelling does not
> ([`FJS-1068`](../../../ISSUES_ARCHIVE.md#fjs-1068)).

```mesa
<script>
  var staged = ''
</script>
<!-- captures every keystroke, re-renders nothing -->
<input oninput={e => { staged = e.target.value }} />
```

---

## 7. Context

`$context` provides subtree-scoped shared state — values flow down the component tree
without explicit prop drilling. Unlike stores (which are global), context is instance-scoped
to each component that provides it.

### 7.1 Providing Context

Write to `$context.key` at the top level of the script block. The value is reactive — if
the right-hand side references a signal, descendants re-render when it changes.

```js
let darkMode = false
$context.theme = darkMode ? 'dark' : 'light'   // provides reactive value
$context.locale = 'en-US'                       // provides static string
```

A component can both consume a key from an ancestor and re-provide it under the same name.
This is the override-and-pass-down pattern — the component reads from above, transforms the
value, and provides the modified version to its own descendants.

```js
const theme = $context.theme                    // consume from ancestor
$context.theme = theme + '-high-contrast'       // re-provide modified version downward
```

### 7.2 Consuming Context

Read from `$context.key` using any variable keyword. The keyword determines the consumer's
relationship to the value — the same semantics as regular variable declarations.

```js fragment
const theme = $context.theme    // pure derived — always re-derives when provider changes
let   theme = $context.theme    // initialized from context at mount, then independent
var   theme = $context.theme    // snapshot at mount — non-reactive
```

`const` and `let` differ in the same way they do for `export` props:

- **`const theme = $context.theme`** — the compiler drives this. Every time the provider's
  value changes, `theme` re-derives. The consumer cannot reassign it.
- **`let theme = $context.theme`** — the context value boots the signal at mount, exactly
  like `export let prop = defaultValue`. After mount the consumer owns the signal
  independently. Future provider changes do **not** flow in.
- **`var theme = $context.theme`** — snapshot at mount, fully outside the reactive graph.

### 7.3 Lookup Rules

- **Nearest ancestor wins** — when multiple ancestors in the same tree provide the same key,
  the value from the closest ancestor is used.
- **Missing key** — if no ancestor provides the key, the value is `undefined` and nothing
  says so: the lookup answers silently, and a consumer's fallback is the consumer's own.
  `@frontierjs/ui`'s controls are written to that — an absent `$context.form` means the
  control behaves as it does standing alone. No build error, no runtime warning.

### 7.4 Instance Isolation vs Stores

| | `$context` | Plain JS Store |
|---|---|---|
| Scope | Subtree — one instance | Global — all instances |
| Multiple instances | Each tree is isolated | All share the same state |
| Use case | Theme, locale, auth within a subtree | App-wide cart, session |

> **RULE 25** — `$context` provides and consumes must be at the top level of the script block,
> and a component provides a key once.

> **RULE 25a** — `const` context consumers always track the provider. `let` consumers
> initialize from context at mount and are independent thereafter. `var` consumers snapshot
> at mount only.

> **RULE 25b** — `$context.<key>` is a COMPILE STEP, so it is script-only: a read in a
> template expression is not rewritten and lands on the runtime object instead of the
> context. Read it once in the script and use that name in the template. The imperative
> pair `$context.use(key)` / `$context.provide(key, getter)` is the runtime object
> itself and works anywhere (`FJS-477`).

---

## 8. Events

### 8.1 DOM Events

```html
<button onclick={handler}>Click</button>
<form onsubmit|preventDefault={onSubmit}>...</form>
<input oninput|debounce(300)={search}>
<div onclick|once|stopPropagation={handler}>...</div>
```

**Modifiers:**

| Modifier | Effect |
|---|---|
| `once` | Remove listener after first call |
| `passive` | `addEventListener` `passive: true` |
| `capture` | Capture phase |
| `preventDefault` | `e.preventDefault()` |
| `stopPropagation` | `e.stopPropagation()` |
| `self` | Only when `target === currentTarget` |
| `trusted` | Only real user events |
| `debounce(ms)` | Debounce — arg can be reactive: `\|debounce({delay})` |
| `throttle(ms)` | Throttle |

`on:click` and `@click` are refused, and the refusal names the spelling to write.

### 8.2 Component Events

A component takes a handler as a prop of the same name, so `onclick={fn}` is one spelling on
an element and a component alike:

```js
// MyButton.mesa
function handleClick(e) {
    $.emit('click', e)   // calls parent's onclick / onClick prop
}
```

```html
<!-- Parent -->
<MyButton onclick={handleClick} />
```

`$.emit(name, data)` looks for `on{name}` and `on{Name}` in `$$option.props` and calls it
if present.

A modifier on a component compiles into the value it is handed: `<Button
onclick|preventDefault={save}>` passes `onclick` already wrapped, so the guard survives the
child forwarding it to its own element. `once`, `passive` and `capture` are options to
`addEventListener`, and a component has no listener of its own, so they are refused there.

> **RULE 23** — One event spelling: the DOM's own name, `onclick={fn}`, with modifiers
> piped on (`onsubmit|preventDefault={save}`). `on:click` and `@click` are refused by name.
> On a component a guard or timer modifier wraps the value and a listener option is refused
> (`FJS-D1078`).

---

## 9. Block Directives

Block directives are valid JavaScript labeled statement syntax (`{#...}`, `{:...}`, `{/...}`)
that the compiler interprets structurally.

### 9.1 Conditional — `{#if}`

```html
{#if count > 0}
  <p>Positive: {count}</p>
{:else if count < 0}
  <p>Negative: {count}</p>
{:else}
  <p>Zero</p>
{/if}
```

### 9.2 Lists — `{#each}`

```html
{#each items as item (item.id)}
  <li>{item.name}</li>
{:else}
  <p>No items.</p>
{/each}
```

The `(key)` expression is optional and must be the last parenthesized group after
the item binding. **With no key a list is keyed by INDEX**, which never collides
and therefore always renders the array it was given; what it gives up is node
identity across a reorder — a moved item is rebound into the node already at
that position, so DOM state the row owns (focus, an uncontrolled input, a
running animation, a scroll offset) stays with the POSITION rather than
traveling with the item. State a key whenever that matters. Keying by the item
itself is `(item)`, and it is only safe where the values are unique: a duplicate
key corrupts the reconciler, which is why it is not the default (`FJS-325`).

**A comparison against the row is paid by two rows, not all of them.**
`class:danger={selected === row.id}` is compiled to a per-key test over one
`createKeyedEquals(() => selected)` built beside the block, so a new `selected`
wakes the row it left and the row it arrived at (`FJS-1332`). The compiler does
this for `===` and `!==` where one side reads the row — its item, index or
pattern — and the other is a `let`, a prop or a derived `const`, or a member of
one, that nothing inside the row declares again. Everything else compiles as
written and re-runs in every row, which is correct and costs what it costs. So
write the comparison in the markup, where the compiler can see it — not behind a
helper, whose body is a call boundary the binding never re-runs on; the compiler
warns on that form:

```html
{#each rows as row (row.id)}
  <tr class:danger={selected === row.id} class:muted={row.done}>
    <td><a onclick={() => selected = row.id}>{row.id}</a></td>
  </tr>
{/each}
```

`test/keyed-equals.test.js` mounts this and counts the reads.

**Destructuring in `as` clause** — both array and object patterns are supported:

```html
<!-- Array destructuring -->
{#each commandGroups as [namespace, commands] (namespace)}
  <section>
    <h3>{namespace}</h3>
    {#each commands as cmd}<p>{cmd.name}</p>{/each}
  </section>
{/each}

<!-- Object destructuring -->
{#each users as {name, id, role} (id)}
  <div>{name} — {role}</div>
{/each}

<!-- Destructuring with index -->
{#each items as {name}, i}
  <p>{i}: {name}</p>
{/each}
```

Destructured variables are plain values inside the block (not signals). The runtime
uses a synthetic `$$item` signal internally and destructures it at the top of each
rendered block.

### 9.3 Async — `{#await}`

```html
{#await fetchData()}
  <p>Loading…</p>
{:then result}
  <DataView {result} />
{:catch error}
  <p>Error: {error.message}</p>
{/await}
```

A rejection with no `{:catch}` to show it draws nothing and is logged as
`UNHANDLED_FAILURE`.

### 9.4 Key Block — `{#key expr}`

Destroys and recreates its content whenever `expr` changes. Use to reset internal
component state, replay CSS enter animations, or force `$.onMount` to re-run.

```html
{#key selectedUserId}
  <UserProfile id={selectedUserId} />
{/key}
```

> **RULE 27** — `{#key expr}` destroys and recreates its content on every change of
> `expr`. Nothing inside survives the change: component state, DOM nodes and
> `$.onMount` all start over.

### 9.5 Snippets — `{#snippet}` / `{@render}`

Snippets define reusable template fragments inline. They close over reactive
variables from the outer component scope. Arguments are plain values — not signals.

```html
{#snippet badge(status)}
  <span class="badge {status}">{status}</span>
{/snippet}

{#snippet row(person)}
  <tr>
    <td>{person.name}</td>
    <td>{@render badge(person.status)}</td>
  </tr>
{/snippet}

<table>
  {#each people as person (person.id)}
    {@render row(person)}
  {/each}
</table>
```

> **RULE 28** — `{#snippet name(args)}` defines a reusable template fragment and
> `{@render name(args)}` mounts it, at any number of places.

> **RULE 29** — A snippet closes over the outer component's reactive variables, and
> its arguments are written as plain values. The compiler reads each argument through
> a getter (below), which is why the body updates when one changes.

**Snippet props** — snippets can be passed to child components as props. On the child side,
a snippet prop is declared with `export let` — it is just a function under the hood.

```js
// Table.mesa
export let row              // required snippet prop
export let header = null    // optional snippet prop
```

```html
<!-- Parent passes snippet as a prop -->
<Table>
  {#snippet row(item)}
    <tr><td>{item.name}</td></tr>
  {/snippet}
</Table>
```

Named snippets defined directly inside a component tag are automatically passed as same-name
props — no explicit `row={row}` attribute needed.

**Arguments are getters.** `{@render row(person)}` compiles to `row(anchor, () => person)`,
and inside the snippet body `person` reads through `person()`. This is invisible when writing
Mesa — the compiler rewrites the reads — and it is what makes a snippet update: its DOM is
built once, so an argument read as a plain value would be frozen at that moment, and a table
row would keep showing the record it was first handed. A snippet held in a variable and called
from ordinary JavaScript therefore takes `(anchor, ...getters)`, not values.

**A parameter may be a destructuring pattern**, and the destructuring happens in the
READ rather than in the parameter list — `{#snippet row([name, q])}` compiles each
name to its own path through the one getter, so each keeps its own subscription.
It has to: the parameter list receives the getter itself, and unwrapping it once at
the top of the body would freeze every name at its first value, which is the bug
the getters exist to prevent. A default value, a rest element and a nested pattern
cannot be read lazily and are refused by name at compile time — take the value
whole and destructure inside the body if it does not need to update.

**Optional rendering** — use optional chaining on `{@render}` for snippets that may not
be provided:

```html
{@render row?.(item)}       <!-- safe: no-op if row is null/undefined -->
{@render header?.()}        <!-- safe: no-op if header not passed -->
```

**A snippet that changes is swapped in** ([FJS-D2648](../../../DECISIONS.md#fjs-d2648)): where `row` is a prop or a
variable, handing over another snippet tears the old content down and draws the
new one, as `<C/>` does for a component, and `null` clears it. A `<slot>`
follows the same rule. An argument moving is not a new snippet: it repaints in
place. Name a snippet once and pass the name, since a function built on each
read is a new snippet each time.

### 9.6 Slots — `<slot />`

Slots are content holes a component declares for its parent to fill. Unlike
snippet props (which require an `export let` declaration and `{@render}` call),
a slot is a single tag that mounts whatever content the parent passes inside
the component's tag.

**A slot IS a snippet with no arguments** (`FJS-D668`). The compiler rewrites
the HTML spelling before any target reads the tree, so the runtime has one way
content reaches a component and either spelling on one side meets either on
the other:

| Written | Is |
| --- | --- |
| `<h2 slot="header">…</h2>` at a call | `{#snippet header()}<h2>…</h2>{/snippet}` |
| unslotted content at a call | `{#snippet children()}…{/snippet}` |
| `<slot name="header">fallback</slot>` | `{#if header}{@render header()}{:else}fallback{/if}` |
| `<slot />` | `{@render children?.()}` |

A `<slot>` declares the prop it reads (`header`, `children`) when the script
does not. Content given twice under one name — `slot="actions"` beside
`{#snippet actions()}` — is a compile error, as is a slot name that is not an
identifier. A prop WRITTEN on the tag under the same name is the override and
the content its fallback: `<Form {actions}><Button slot="actions" />…` passes
`actions ?? <the button>`, which is how a resource file lets its own caller
replace the row. Content a component takes no prop for is dropped with a
`[Mesa]` warning naming it (`FJS-926`).

**Default slot** — for unattributed content from the parent:

```html
<!-- Card.mesa -->
<div class="card">
  <slot />
</div>

<!-- Parent -->
<Card>
  <p>Some content</p>   <!-- mounts at the <slot /> position -->
</Card>
```

**Named slots** — multiple holes, addressed by name. The child uses
`<slot:name />` (or the equivalent `<slot name="x" />`); the parent uses a
`slot="name"` attribute on any element to route it to the corresponding slot.

```html
<!-- Card.mesa -->
<div class="card">
  <header><slot:header /></header>
  <main><slot /></main>
  <footer><slot:footer /></footer>
</div>

<!-- Parent -->
<Card>
  <h1 slot="header">Title</h1>
  <p>Body content (default slot)</p>
  <p slot="footer">Footer line</p>
</Card>
```

**Fallback content** — content placed between `<slot>` and `</slot>` is the
fallback rendered when the parent provides nothing for that slot.

```html
<slot:header>
  <h1>Default heading</h1>
</slot:header>
```

**`$slots` — checking for slot content** — `$slots` is the door's slot record. `$slots.name` is true when the parent provided content for that slot —
under either spelling, since both are the prop `name` — and false otherwise. Use it to conditionally render slot wrappers:

```html
{#if $slots.footer}
  <footer><slot:footer /></footer>
{/if}
```

**A slot carries content IN, never a value out.** `<slot />` takes no
attributes but `name`. Writing one — `<slot tipId={tipId} />` — used to
compile, render the caller's content and deliver nothing, and there is no
`let:` directive to read such a value with either, so the spelling was a
feature that did not exist wearing the face of one that did. It is refused by
name at compile time now.

```html
<!-- Child.mesa — the hole passes nothing outward -->
<div class="tip"><slot /></div>
```

**When the caller needs a value from the child, the hole is a snippet prop**,
which is a parameterized slot and the only form that can take parameters:

```html
<!-- Tooltip.mesa -->
<script>
  export let children = null
  const tipId = 'tip-' + crypto.randomUUID()
</script>
<div id={tipId} role="tooltip">{@render children?.(tipId)}</div>
```

```html
<!-- Parent -->
<script>import Tooltip from './Tooltip.mesa'</script>
<Tooltip>
  {#snippet children(tipId)}<button aria-describedby={tipId}>?</button>{/snippet}
</Tooltip>
```

**`<slot />` vs the `children` snippet pattern** — they are one prop, so
`export let children = null` plus `{@render children?.()}` and `<slot />` both
receive unattributed content. For content with no parameters `<slot />` is the
preferred spelling: it needs no declaration and takes fallback content
directly. The `children` pattern is the form for doing what a slot cannot —
passing a value to the caller.

> **RULE 35** — A snippet prop is declared with `export let`, being a function under
> the hood. `<slot />` is the preferred way to receive content from the parent (35a).

> **RULE 35a** — `<slot />` is the preferred mechanism for receiving
> unattributed content. The `export let children` + `{@render children?.()}`
> pattern is the form for content the child must parameterize, and is not
> legacy for that purpose.

> **RULE 35b** — `<slot>` takes no attribute but `name`. Any other attribute
> is a compile error: a slot passes content through and never a value back
> out, so the value would reach nobody and there is nothing to read it with.

### 9.7 Virtual List — `{#virtual each}`

Renders only the items visible in the viewport. Uses top/bottom padding spacers to
maintain correct scroll height without creating DOM nodes for every item. Only
fixed-height items are supported (variable height: planned).

```html
<div class="list">
  {#virtual each rows as row height=48 viewport="500px"}
    <div class="row">
      <span>{row.name}</span>
      <span>{row.value}</span>
    </div>
  {/virtual}
</div>
```

Options, written last — after the optional `(key)`:
- `height=N` — item height in pixels. Optional: the height is measured off the
  first rendered row when it is absent. Declare it when the row's height comes
  from a stylesheet, since the first measurement happens before that lands
- `viewport="400px"` — the height of the block's own element, which becomes the
  scroller. Absent, the element is left alone and must already scroll

An unrecognized option is refused by name at compile time.

The source is what `{#each}` takes. An array, or an array-like with no iterator
(`length` and numeric indexes, a `Proxy` over a piece table), is read only at the
window's indexes and never copied, so a million-row source costs a window per
change. Any other iterable is copied on every change.

> **RULE 34** — `{#virtual each}` takes `height=N`, a fixed item height in pixels, and
> `viewport="Npx"`. A height not declared is measured from the first rendered row;
> variable height is not supported.

The rows and two spacer divs are drawn **inside the element the block sits in, where
the block is written**, so a header before it and a footer after it keep their places.
The scroller is that element, either because `viewport=` sized it or because the
caller gave it a height and `overflow-y`, else the nearest ancestor that scrolls, else
the window; the list may start anywhere in it. A block with no element of its own around
it — at a component's root, or straight inside an `{#if}` or `{#each}` — is a compile
error that says so. On scroll, a `requestAnimationFrame`
handler computes the new `[start, end]` window, disposes blocks that scrolled out,
and mounts new ones. Each rendered row is a full reactive Mesa block — signals,
`bind:value`, and child components all work inside `{#virtual each}`.

**On the server it renders a window, not nothing.** There is no viewport to
measure, so the first window is computed from the declared or fallback row height
and the bottom spacer carries the rest of the list's height — a prerendered page
gets its first screen of rows in the HTML rather than an empty box.

---

## 10. Template Element Directives

Element-level directives appear as attributes on HTML elements.

**Every non-void element closes explicitly.** HTML lets an end tag be omitted for
about twenty elements — `</li>`, `</p>`, `</td>`, `</option>` and the rest of the
table and list families — and Mesa closes none of them for you: `<ul><li>a<li>b</ul>`
is valid HTML and a parse error here. The reason is that a template is a tree the
compiler walks and hands to a renderer, and an implicit close is a rule about where
a tag ENDS that the author cannot see in the file — so `{#if}` inside a `<li>` would
mean two different things depending on a table nobody has open. `<br>` and the other
void elements need no end tag, and `<span />` is accepted as a self-close on any
element. The refusal names the rule when the tag is one HTML would have let you
omit (`FJS-882`), because otherwise an author who wrote correct HTML is told only
that something is still open.

> **RULE 29b** — Every non-void element closes explicitly. HTML's optional end tags
> (`</li>`, `</p>`, `</td>`, `</option>` …) are a parse error; `<br>` and `<span />`
> are not (`FJS-882`).

Svelte went the other way and then walked it back. It implements the WHATWG
tag-omission table (`html-tree-validation.js`), and since 5.32 it *warns* on every
implicit close it performs — "can cause an unexpected DOM structure. Add an
explicit `</li>` to avoid surprises" (#12635, PR #15932). The sharper evidence is
that Svelte 5 silently lost the case Svelte 3 had added for it: `<ul>{#if x}<li>a{/if}</ul>`
compiles on 4.2.20 and is a `block_unexpected_close` on 5.57, with the original
test fixture gone and no issue filed. A rule subtle enough to regress unnoticed
inside the compiler that owns it is one an author cannot hold either.

### 10.1 Two-Way Binding — `bind:value`

```html
<input bind:value={query}>
<textarea bind:value={body}>
<select bind:value={selectedId}>
```

#### Binding a field of an object or a row

A member target writes into the object and then does the `o = o` of RULE 43
for the author, so every other reader of it updates. `bind:value={draft.name}`
notifies `draft`. A row of an `{#each}` notifies the top-level `let` its list
came from, through nested rows, so a checklist needs no toggle handler
([FJS-4646](../../../ISSUES.md#fjs-4646)):

```html
{#each todos as todo (todo.id)}
  <li class:done={todo.done}>
    <input type="checkbox" bind:checked={todo.done}> {todo.text}
  </li>
{/each}
```

A row rebinds only when its list comes back as the same array, so a row of a
list built on each read (`todos.filter(...)`, or a derived `const` over one)
never sees the write. Binding a field of such a row is a compile error naming
the list. Bind a row of the `let` itself, or write the change in a handler
that reassigns it.

An `{@const}` over a path is followed the same way: `{@const home = user.home}`
with `bind:value={home.city}` notifies `user` ([FJS-D2645](../../../DECISIONS.md#fjs-d2645)). A name the compiler cannot
follow to a `let` is a compile error, since the write would land and nothing on
screen would change: an `{@const}` over a call or a new object, a derived
`const`, a snippet's parameter and a `{:then}` value. Bind the `let` itself.

#### Input masking — `bind:value|mask({pattern})`

The `|mask` modifier enforces a character pattern as the user types and writes
the masked value back through the binding. The pattern uses `9` for digit
positions, `a` for letter positions, and `*` for a letter or a digit; all other
characters are literal separators.

```html
<!-- Static pattern — string literal -->
<input bind:value|mask({"99/99/9999"})={birthday}>
<input bind:value|mask({"(999) 999-9999"})={phone}>
<input bind:value|mask({"aaa-9999"})={code}>
```

The pattern argument must be wrapped in `{ }`. Pass a string literal for a
fixed pattern, or a reactive expression to drive the pattern from state:

```html
<!-- Reactive pattern — re-applies whenever cardType changes -->
<input bind:value|mask({cardPattern})={cardNumber}>
```

When the inner expression is a known reactive variable, the compiler wraps the
binding in `createEffect` so a pattern change re-applies cleanly to the
existing element. Mask-aware bindings still satisfy Rule 22 — the underlying
binding target must be `let` (or `export let` on the parent side).

> **RULE 41** — `bind:value|mask` requires a pattern argument wrapped in `{ }`
> — either a string literal or a reactive expression. A bare modifier without
> argument is a compiler error.

### 10.2 Element Reference — `bind:this`

**On DOM elements** — sets the variable to the live `HTMLElement` after mount. Cleared to
`null` once the element is removed, a microtask later, so a cleanup in the same teardown
still reads it.

```html
<script>let canvas</script>
<canvas bind:this={canvas}></canvas>
<!-- After mount: canvas is the HTMLCanvasElement -->
```

**On components** — sets the variable to the component's exported interface: every
declared prop and every exported function in the child's script. The DOM root element is
not exposed. A `export const` prop reads like any other and refuses a write (§3.2).

```js
// Counter.mesa
export let count = 0
export function reset() { count = 0 }
export function increment() { count++ }
```

```html
<!-- Parent -->
<script>
  import Counter from './Counter.mesa'
  let counterRef
</script>
<Counter bind:this={counterRef} />

<!-- After mount: -->
<!-- counterRef.count      — current value of the exported prop -->
<!-- counterRef.reset()    — calls the exported function -->
<!-- counterRef.increment() -->
```

Multi-root components and single-root components behave identically — `bind:this` on a
component always gives the exported API, never a DOM node.

> **RULE 36** — `bind:this` on a **component** exposes its exported `let` props and
> exported functions — never a DOM node. On an element it is the node. Handing the parent
> the child's anchor comment instead would fail silently.

### 10.3 Group Binding — `bind:group`

Checkboxes — the signal is an array:

```html
<script>let selected = []</script>
<input type="checkbox" bind:group={selected} value="apples">
<input type="checkbox" bind:group={selected} value="bananas">
```

Radios — the signal is a scalar:

```html
<script>let size = 'M'</script>
<input type="radio" bind:group={size} value="S">
<input type="radio" bind:group={size} value="M">
```

> **RULE 24** — `bind:group` requires a top-level `let` variable.

### 10.4 Class Directive — `class:name`

```html
<div class:active={isActive}></div>
<div class:dark></div>              <!-- shorthand: applies when variable 'dark' is truthy -->
```

### 10.5 Style Directive — `style:prop`

```html
<div style:color={textColor}></div>
<div style:font-size="{size}px"></div>   <!-- mixed value with units -->
<div style:display></div>                <!-- shorthand -->
```

A `style:` wins over `style=` and over a `style` a spread carries, in any order
on the tag ([FJS-D2649](../../../DECISIONS.md#fjs-d2649)). One whose value is `null` or empty takes its property off,
the one `style=` wrote included.

### 10.6 Element Lifecycle — `{@attach}`

`fn(el)` is called when the element mounts. Return value determines cleanup:

```js fragment
// Return nothing — no cleanup
(el) => el.focus()

// Return a function — cleanup before re-run and on destroy
(el) => {
    el.addEventListener('mousedown', start)
    return () => el.removeEventListener('mousedown', start)
}

// Return a Promise — element stays in DOM until resolved (exit animations)
(el) => el.animate([{opacity:1},{opacity:0}], 300).finished
```

A cleanup may answer the promise too, which is what `$.entrance({ out })` does. The
element is held wherever a block takes it out: an `{#if}` branch, an `{#each}` row, a
`{#key}`, an `{#await}` branch, a boundary's branch or a `<mesa:portal>`. What stays is
drawn and nothing more: its effects are disposed and it is `inert` when the exit begins.

### 10.7 Raw HTML — `{@html}`

```html
<div>{@html markdownContent}</div>
```

Injects raw HTML into the DOM before the anchor comment. Re-runs reactively when the
expression changes. Previous nodes are removed before the new HTML is inserted.

> **Warning** — `{@html}` does not sanitize input. Only use with trusted content.

> **RULE 33** — `{@html expr}` injects raw HTML and nothing sanitizes it. Use it only
> with content you trust; anything a stranger wrote goes in as text.

### 10.8 Class Prop Passthrough

`class` is a JavaScript reserved word and cannot be used as an identifier.
The compiler handles class-prop passthrough automatically through a `$class`
rename. It is never authored directly — and it is a name on the protocol
between two compiled components rather than a private one, which is why it does
not move when the compiler's internal names do (`FJS-D134`).

**Parent side** — `class="..."` or `class={expr}` on a component is forwarded
to the child's class prop with no special syntax required:

```html
<Btn class="active btn-lg" />
<Btn class={isPrimary ? 'btn-primary' : 'btn-secondary'} />
```

**Child side** — mark the element that should receive the parent's class. It
auto-declares the prop and wires the value through; no script-side declaration
is needed.

```html
<!-- the parent's class, MERGED into this element's own -->
<button class="btn" {class}>Click</button>
```

`class={$class}` is the same thing written out. The merge is what makes it
composable: `bindClassPassthrough` removes only the tokens it previously added,
so the element's own classes, its scope hash, and anything another binding put
there all survive. The element is chosen by where the marker sits — it is not
required to be the root, and several elements may carry it.

> **RULE 31** — `class="..."` or `class={expr}` on a component is forwarded to the
> child's class prop automatically. The parent writes nothing special; the child
> chooses the element that receives it with `{class}`.

> **RULE 32** — `{class}` on an element wires the parent's class through, merged into
> the element's own classes. `bind:class` is the same on a COMPONENT, where it is a
> two-way prop, and is refused on an element (RULE 31b).

> **RULE 22a** — on an ELEMENT, `bind:` means the DOM WRITES BACK, which it does
> for a form value and nothing else: `value`, `checked`, `files`, plus `group`
> and `this`. Every other `bind:x` there is a compile error naming `x={expr}`.
> Nothing changes `readonly` or `colspan` but you, so there is no second
> direction — and for the eight attributes whose DOM property is spelled
> differently there was no first one either, since `el[name] = v` wrote an
> expando. On a COMPONENT `bind:x` is an ordinary two-way prop and is
> unaffected (`FJS-D136`).

> **RULE 31b** — `bind:class` on an ELEMENT is a compile error. It was
> documented as the two-way half of this feature and never worked: it compiles
> through the form-value path, whose generic branch is `el[name] = v`, and there
> is no `class` DOM property — so the value went to a JS expando the DOM never
> reads and neither direction touched the element (`FJS-478`). There is no way
> to observe a child's class set, here or in any comparable framework, and
> nothing in this repo asked for one. On a COMPONENT `bind:class` is unaffected:
> that is an ordinary two-way prop.

> **RULE 31a** — `$class` is a PROTOCOL name, not an internal one: it is a key
> two compiled components pass each other, and the runtime reads it as a string.
> Components never declare `export let $class` directly — use the `{class}` or
> `bind:class` element shorthand on the child side; parents pass class with the
> regular `class=` attribute. It does not move when the compiler's internal
> names do, because renaming it breaks compiled output meeting other compiled
> output rather than breaking source (`FJS-D134`).

---

## 11. Module Script — `<script module>`

Code that runs once at module load time, shared across all instances. Equivalent
to Svelte 5's `<script module>` / Svelte 4's `<script context="module">`. Both
attribute forms are supported.

```html
<script module>
  // Runs once — shared state across all component instances
  let instanceCount = 0
  export function getCount() { return instanceCount }
</script>

<script>
  instanceCount++   // per-instance
</script>
```

Module script content is emitted at ES module scope, before the component function.
Named exports from `<script module>` are available to other modules that import
this component file.

> **RULE 30** — `<script module>` runs once at module load and is shared by every
> instance of the component. `$` does not exist there (RULE 18b).

---



## 12. Global Elements

### 12.1 `<mesa:window>`

```html
<mesa:window
    onresize={handleResize}
    onkeydown|preventDefault={handleKey}
    bind:innerWidth={width}
    bind:scrollY={scrollPos}
/>
```

Bindable: `innerWidth`, `innerHeight`, `outerWidth`, `outerHeight`, `scrollX`, `scrollY`,
`devicePixelRatio`; any other prop is a compile error. Whether the network is up is
`tab.online` from `@frontierjs/mesa/browser`. `scrollX` and `scrollY` go both ways:
assigning the variable scrolls the window. The variable starts at the window's own
position, whatever it is declared with. The rest are read-only.

### 12.2 `<mesa:document>` and `<mesa:body>`

Bind event listeners to `document` or `document.body`.

```html
<mesa:document onvisibilitychange={handleVisibility} />
<mesa:body onmouseenter={startTracking} onmouseleave={stopTracking} />
```

### 12.3 `<mesa:head>`

Injects reactive content into `document.head`. Removed on component destroy.

A `<title>` here goes ahead of the document's own, so the last component mounted
names the page and the earlier title shows again when it goes. A `hydratable`
server render marks its head output so `hydrate()` replaces it instead of adding
a second copy.

```html
<mesa:head>
    <title>{pageTitle}</title>
    <meta name="description" content={description}>
</mesa:head>
```

### 12.4 `<mesa:portal>`

Renders children into any DOM node, escaping overflow and stacking context.

```html
<mesa:portal to={document.body}>
    <div class="modal">I'm in body, not the component tree</div>
</mesa:portal>
```

### 12.5 `<mesa:element>`

An element whose tag is an expression. Everything else about it is an ordinary
element — attributes, `on:`, `style:`, `bind:`, `{@attach}` and children all
behave exactly as they do on a written tag.

```html
<script>export let level = 2</script>

<mesa:element this={'h' + level} class="title">{title}</mesa:element>
```

The tag must resolve to a non-empty string; a missing one throws naming the
element rather than rendering a stray node. Render nothing with `{#if}` instead.

Changing the tag **rebuilds** the element and its subtree — an element's tag is
not writable, so there is nothing else it could mean.

> **RULE 57** — `<mesa:element this={expr}>` takes a non-empty tag name; changing it
> rebuilds the element. A tag selector in a scoped `<style>` cannot match it.

One limit: a **tag selector** in a scoped `<style>` cannot reach it. The scoper
runs on the parsed template, where the tag is still the compiler's placeholder.
Match on a class.

> **RULE 58** — An unknown `mesa:` name is a compiler error listing the ones that exist,
> never a silently dropped element. It used to emit nothing, which made a typo and a
> missing feature the same event.

### 12.6 `<mesa:boundary>` and `<mesa:mounted>`

Both elements gate template content behind an async operation and share the same
snippet convention and runtime infrastructure. They differ only in what triggers them.

#### Shared Snippet Convention

Both elements look for `pending` and `failed` snippets in the same priority order:

1. Snippets defined inside the wrapping element (co-located form)
2. Global `{#snippet pending()}` / `{#snippet failed(error, reset)}` defined anywhere in the template
3. Nothing — blank pending state, and a boundary with no `failed` does not catch a
   throw; it goes on to the boundary above. A template read of an awaited `const`
   with no catching boundary above it and no `$async.x.error` or `.status` read is
   a compile error, `UNHANDLED_FAILURE` (`FJS-4290`). A read with no boundary at all
   above it and no `$async.x.loading`, `.pending` or `.status` read is
   `ASYNC_OUTSIDE_LOADING_BOUNDARY` (`FJS-4292`)

```html
<!-- global snippets — shared by both mesa:boundary and mesa:mounted -->
{#snippet pending()}
  <p>Loading...</p>
{/snippet}

{#snippet failed(error, reset)}
  <p>{error.message}</p>
{/snippet}
```

#### `<mesa:boundary>` — Async Data Gate and Error Boundary

Gates template content behind the `$async` state of script-level async derived `const`
values. Renders the `pending` snippet while any watched `$async.x` is in flight.
Renders the `failed` snippet if any throws.

**It waits on the async values its body reads, and on nothing else** (`FJS-D378`).
A body that reads none shows at once; one that renders a snippet defined elsewhere
(`{@render}`) waits on every async value in the component, since those reads are not
in its subtree. A derived `const` the body names, and a function it calls while it renders,
count as reads of what they read. `pending` and `failed` show while the value is missing, so
reading it there is a compile error, as it is outside a boundary. Holding a whole template until everything has loaded is
`<mesa:mounted>`.

**It also catches a throw during a flush** (`FJS-D372`) — a render, a block, a
derivation or a `$:` effect inside it, not an event handler or a timer, which leave
the DOM as it was. The content is disposed and `failed(error, reset)` renders in its
place; `reset` builds the content again, and nothing retries on its own (`FJS-D375`).
Where what failed is a load, `reset` runs that load again.
The error is still logged. The nearest boundary with a `failed` catches, found up the
owner tree from the node that threw (`FJS-D374`); a derivation's throw lands on the
boundaries around the nodes that READ it, since the region it leaves half-built is
theirs. A `$:` belongs to its component's script, so the boundary that catches it is
one around the component.

```html
<mesa:boundary>
  <Chart {points} />
  {#snippet failed(error, reset)}
    <p>The chart could not be drawn.</p>
    <button onclick={reset}>Try again</button>
  {/snippet}
</mesa:boundary>
```

In a server render nothing is caught: the throw fails the render and the build names
the route (`FJS-D377`), because a prerendered `failed` is an error page published with
nothing reporting it. Sierra renders every route inside a boundary of its own, whose
`failed` the app passes to `<RouterView failed={…}>` (`FJS-D376`).

```html
<script>
  let selectedState = 'CA'
  const cities = await getCities(selectedState)   // $async.cities generated
</script>

<mesa:boundary>
  {#snippet pending()}<p>Loading cities...</p>{/snippet}
  {#snippet failed(error)}<p>{error.message}</p>{/snippet}
  <select bind:value={selectedCity}>
    {#each cities as city}<option>{city}</option>{/each}
  </select>
</mesa:boundary>
```

`<mesa:boundary>` can be used anywhere in the template, wrapping only the portion
of the UI that depends on async data. Multiple boundaries are allowed per component.

#### `<mesa:mounted>` — Imperative Mount Gate

Gates the **entire component template** behind a Promise returned by `$.mounted()`.
Nothing renders until the Promise resolves. Unlike `<mesa:boundary>`, this always
applies to the whole template regardless of where it appears.

**`$.mounted(fn)`** — a builtin that wraps an async function in a Promise that
resolves after the component mounts. The variable name is the developer's choice.
Only one `$.mounted()` call is allowed per component — compiler error if used twice.
For multiple async operations, use `Promise.all` inside a single `$.mounted`.

```js fragment
// Single operation
const mounting = $.mounted(async () => {
  user = await usersService.get(currentUser.id)
})

// Multiple operations — Promise.all inside single $.mounted
const mounting = $.mounted(async () => {
  [user, notes] = await Promise.all([
    usersService.get(currentUser.id),
    notesService.getAll()
  ])
})
```

**Self-closing form** — gates everything after it in the template. Snippets are
picked up from global definitions.

```html
<mesa:mounted />
```

**Self-closing with error handler** — `onerror` fires programmatically on rejection,
runs alongside the `failed` snippet if both are present. Use for redirects, logging,
or resetting state.

```html
<mesa:mounted onerror={(err) => goto('/error')} />
```

**Wrapping form** — identical behavior, but snippets are co-located inside the element.
Still gates the whole template.

```html
<mesa:mounted onerror={(err) => goto('/error')}>
  {#snippet pending()}<p>Loading...</p>{/snippet}
  {#snippet failed(error)}<p>{error.message}</p>{/snippet}
</mesa:mounted>
```

**Full example:**

```mesa
<script>
  import { usersService } from '@/resources/User.mesa'
  import { currentUser } from '@/core/app'
  import { goto } from '@/core/router'

  let user

  const mounting = $.mounted(async () => {
    user = await usersService.get(currentUser.id)
  })
</script>

<mesa:mounted onerror={(err) => goto('/error')} />

<section>
  <h1>{user.name}</h1>
  <p>{user.email}</p>
</section>

{#snippet pending()}
  <p>Loading profile...</p>
{/snippet}

{#snippet failed(error)}
  <p>Could not load profile: {error.message}</p>
{/snippet}
```

> **RULE 37** — `$.mounted(fn)` may only appear once per component. Use `Promise.all`
> inside a single `$.mounted` for multiple async operations.

> **RULE 37a** — `$.mounted(fn)` is wired BY NAME — the variable it is assigned to is the
> expression the template is gated behind — so `const ready = $.mounted(fn)` is the only
> form. A bare call, a reference to `$.mounted` itself and a read from the template are all
> refused: there is no name to gate on. For work at mount with no gate, `$.onMount(fn)`
> (`FJS-477`).

> **RULE 38** — `<mesa:mounted>` always gates the entire component template regardless
> of wrapping or self-closing form.

> **RULE 39** — `onerror` on `<mesa:mounted>` runs programmatically on rejection and
> is independent of the `failed` snippet — both run if both are present.

> **RULE 40** — Both `<mesa:boundary>` and `<mesa:mounted>` resolve snippets in the
> same order: co-located inside the element → global template snippets → blank/silent.

---

## 13. Async Model

### 13.1 Top-Level Await

> **RULE 15** — Component files are always treated as ESM modules. Top-level `await` is
> valid in all component script blocks, in a plain `const` or in a statement. A `let`, a
> `var`, an exported prop and a `$:` cannot hold one, and the compiler refuses it by name:
> load with `const x = await …`, or declare `let x` and write `x = await …` on its own line.

```js
// one-shot — runs once on init, no reactive deps, until refreshed
const states = await getStates()

// async derived — reruns when selectedState changes
// cancellation generated automatically via AbortController
const cities = await getCities(selectedState)
```

### 13.2 `$async` State Object

When a top-level `const` is initialized with `await`, the compiler generates an async state
object, whether or not it references reactive variables:

```js
const cities = await getCities(selectedState)
// compiler generates:
//   $async.cities.loading   — true on first fetch only
//   $async.cities.pending   — true any time a fetch is in flight
//   $async.cities.error     — Error | null
//   $async.cities.status    — 'pending' | 'success' | 'error'
//   $async.cities.refresh() — run getCities(selectedState) again now
```

**`refresh()` is the run a change to `selectedState` would make** (`FJS-D2058`): it aborts
the run in flight through the same `AbortSignal`, sets `pending` and leaves `cities`
holding its old value until the new run lands. A reply from an earlier run that settles
after a later one started is dropped, so the latest run wins however the replies arrive.
A refresh while one is pending starts another run on the same terms. It returns nothing;
read `$async.cities.pending` or `.error` for how it went.

```html
<Button onclick={() => $async.cities.refresh()} disabled={$async.cities.pending}>Reload</Button>
```

Every awaited top-level `const` has `refresh()` (`FJS-D2062`). One that reads nothing
reactive runs once until refreshed, and a signal its loader happens to read does not re-run
it.

**A top-level `async function` whose `$async` is read gets the same object**, so a write
that is not a form submit needs no hand-kept `busy`/`error` pair:

```html
<script>
  import Button from './Button.mesa'
  import Alert from './Alert.mesa'
  async function remove(id) {
    await users.service.remove(id)
    goto('/users/')
  }
</script>

<Button onclick={() => remove(user.id)} disabled={$async.remove.pending}>Delete</Button>
{#if $async.remove.error}<Alert tone="danger">{$async.remove.error.message}</Alert>{/if}
```

- **`status` starts `'idle'`**, the one value a function adds because it may never have
  run. `loading` is the first call in flight, `pending` is any call in flight, and
  `error` is the most recently settled call's rejection, cleared when the next call
  starts.
- **The call still returns its promise and still rejects.** The state records the
  rejection and does not swallow it, so a caller that `await`s keeps its control flow.
- **A template that reads `$async.f.error` has handled the rejection** (`FJS-D582`):
  it does not also reach `unhandledrejection`. One that does not read it lets the
  rejection through to the console, where it belongs.
- **Overlapping calls are counted, not refused** (`FJS-D584`). `pending` holds until
  every one has settled; `disabled={$async.f.pending}` is the guard against a double
  click.
- **`$async.f.for(key)` is the same state for one key** (`FJS-D591`): `pending`,
  `error` and `status` over only the calls whose first argument is `key`. A row
  action reads it, since `pending` counts every call and one delete would show
  every row as busy. A function that should lock only part of its body is split
  into two functions.

  ```html
  {#each users as user (user.id)}
    <Button onclick={() => remove(user.id)} disabled={$async.remove.for(user.id).pending}>Delete</Button>
    {#if $async.remove.for(user.id).error}<span class="text-danger">{$async.remove.for(user.id).error.message}</span>{/if}
  {/each}
  ```

  Reading `.error` through `for` counts as handling the rejection, the same as
  reading `$async.f.error`.
- **Generated only where read.** A function nobody reads `$async` of compiles as
  written. The name stays the function's: a wrapper records each call, so the
  template, another function and an `export` all reach it unchanged.

> **RULE 16** — `$async.x` exists for a top-level `const x = await …` and for a top-level
> `async function x()`, and nothing else. A read of any other name — a `let`, a
> synchronous function, an async arrow held in a `const`, an async generator — is a
> compile error naming both forms (`FJS-1720`). `.refresh()` exists on every awaited
> `const` (`FJS-D2062`); on a function it is a compile error that names `.for(key)`.
> A rejected load must show somewhere: the template reading an awaited `const` outside
> a `<mesa:boundary>` with a `failed` snippet, with no `$async.x.error` or `.status`
> read in the script or template, is the compile error `UNHANDLED_FAILURE`. A load the
> template never reads directly is not refused; when it rejects with nothing showing
> it, the runtime prints `[Mesa] UNHANDLED_FAILURE` and the error, in production too
> (`FJS-4290`, `FJS-D2136`).
> A load must be waited for too: an awaited `const` is `undefined` until its first answer,
> so the template reading it outside any `<mesa:boundary>`, with no `$async.x.loading`,
> `.pending` or `.status` read, is the compile error `ASYNC_OUTSIDE_LOADING_BOUNDARY`.
> A boundary holds its body until the values it reads land, `pending` snippet or not. A
> read the compiler cannot see — a derived `const label = user.name` — that throws on
> mount prints `[Mesa] ASYNC_OUTSIDE_LOADING_BOUNDARY` naming the const (`FJS-4292`).

> **RULE 16a** — A load never starts before every awaited `const` it reads, directly or
> through a derived `const` or a `$:` writable derived, has had its first successful
> answer. Until then it is `loading` and its loader is not called. After that first
> answer an upstream refetch does not hold it back: it keeps its value, reports
> `pending`, and re-runs when the upstream lands with a new value.
>
> ```mesa
> <script>
>   const states = await getStates()
>   $: selectedState = states?.[0]
>   const cities = await getCities(selectedState)
> </script>
> ```
>
> `getCities` is first called with `'California'`, never with `undefined`. A derived
> value is not deferred: `selectedState` still reads `states?.[0]`, since it runs
> while `states` is `undefined`.
>
> When the upstream's first load fails (`FJS-D2393`), the dependent takes its error
> as its own: `error` is the same `Error`, `status` is `'error'`, and the loader is
> never called. A later successful `.refresh()` of the upstream starts it. A load that
> starts from its hydrated server value does not wait.
>
> The compiler hands each load its upstream (`asyncUpstream`), so two reads are
> outside the rule and the load is not held: a read inside a called `function`
> declaration (`FJS-D2394`), and a `let` a `$:` watch writes, as in
> `$: a, () => { x = a.n }` (`FJS-D2395`). Read the value through a derived instead,
> `const x = a.n` or `$: x = a?.n`.

### 13.3 Optimistic Updates

`var` is the natural staging area for optimistic updates:

```js
let displayPrice = 100
var optimistic = null

function applyDiscount() {
    optimistic = displayPrice * 0.9       // silent — no re-render
    displayPrice = optimistic             // push to reactive — DOM updates immediately
}
```

> **RULE 17** — Any non-const reactive variable can be manually assigned at any time.
> Last write wins — no special reconciliation API.

---

## 14. Dynamic Paths and Runtime Effects

> **RULE 11** — For static member expression paths (`cart.total`), the compiler generates a
> targeted accessor. For dynamic paths where the full path cannot be known at build time
> (`cart.items[index].price`), it generates a runtime effect that re-evaluates when any
> detected top-level variable in its trigger set changes.

```js
const price = cart.items[index].price     // trigger set: [cart, index]
const total = cart[dynamicKey].total      // trigger set: [cart, dynamicKey]
```

> **RULE 12** — A template path is an ordinary expression and the compiler does not rewrite
> it. `cart.user.prefs.theme` compiles to `cart.user.prefs.theme`, and a missing intermediate
> throws where it is read. A nullish VALUE renders empty: `{user.middleName}` paints nothing
> rather than the word `undefined`.

The optional-chaining rewrite this rule once promised was withdrawn rather than implemented
(`FJS-D208`): under it a misspelled path and a genuinely absent value are indistinguishable,
both rendering an empty cell that reports nothing. Guard the path yourself where a level may
legitimately be absent — `{#if cart.user}` around it, or `{cart.user?.prefs?.theme}` written
by hand, which says in the source that you meant it.

---

## 15. Object and Array Reactivity

Array and object mutations (`push`, `splice`, property assignment) are invisible to the
reactive graph unless the compiler is told to watch the relevant path.

```js
let cart = { items: [], total: 0 }

$: cart.items          // push/pop/splice now reactive
$: cart.total          // assignment reactive
$: (cart.items, cart.total)   // both in one statement
```

Object getters on reactive objects are invisible to the compiler — their internal
dependencies cannot be statically detected. At runtime a getter is invoked with the
watch proxy as `this`, so the properties it reads subscribe normally; watch **what the
getter reads**, not the getter itself:

```js
let user = { first: 'Ada', last: 'L', get full() { return this.first + ' ' + this.last } }

$: user.first        // ✅ {user.full} updates when first changes
$: user              // ✅ whole-object watch covers it too
$: user.full         // ❌ never fires — nothing ever writes that path
```

Watching the getter's own path is inert, because a derived value is never assigned to.
Mesa warns at runtime when a watch is declared on a get-only accessor. A top-level
derived `const` remains the clearer choice where it fits.

---

## 16. Animations

### 16.1 `$.transition(fn)` — View Transitions

Wraps a state change in the browser's View Transitions API. Falls back to an immediate
update in unsupported browsers.

```js
$.transition(() => show = !show)
$.transition(() => { tab = 'home'; items = newData })
```

```css
::view-transition-old(card) { animation: fade-out 200ms ease; }
::view-transition-new(card) { animation: fade-in  200ms ease; }
```

### 16.2 `$.entrance({ in, out })` — Element Enter/Exit

Creates an attachment function for enter/exit animations on individual elements.

```js
const fade = $.entrance({
    in:  (el) => el.animate([{opacity:0},{opacity:1}], {duration:250, fill:'forwards'}),
    out: (el) => el.animate([{opacity:1},{opacity:0}], {duration:200, fill:'forwards'}).finished
})
```

```html
{#if show}
    <div {@attach fade}>content</div>
{/if}
```

If `out` returns a Promise, the element stays in the DOM until it resolves — no height collapse.

---

## 17. Built-in Functions (the `$` door)

`$` is the component instance. Everything the framework offers a component is
reached through it — `$.onMount`, `$.emit`, `$.tick` — and nothing is injected
into the author's scope under a name of its own.

**Five members are the exception and they are the ones read as DATA**: `$props`,
`$attributes`, `$slots`, `$context` and `$async` each carry a bare spelling as
well as the door one, and **the bare spelling is canonical** (`FJS-D135`).
`{...$attributes}` is the shape it exists for — a spread sitting in markup,
where `$.` is JavaScript punctuation in the middle of HTML. Both spellings are
one binding, aliased at emit, so a component may mix them and cannot end up with
two of anything.

The line is how the member is READ, not what it compiles to. A bag is a name and
then a key; a call is a call.

| bare and door | `$props` · `$attributes` · `$slots` · `$context` · `$async` |
|---|---|
| **door only** | `$.onMount` · `$.onDestroy` · `$.onCleanup` · `$.mounted` · `$.tick` · `$.emit` · `$.inspect` · `$.transition` · `$.entrance` · `$.fade` · `$.slide` · `$.fly` · `$.measure` · `$.viewport` · `$.focus` · `$.after` · `$.every` · `$.sleep` |

**Four prefixes, and each line is a different kind of thing** (`FJS-D137`):

| `$` | the door — this component instance |
| `$:` | the reactive label. A JavaScript label, in a namespace of its own; it shares only the character |
| `$$` | the compiler's own locals. Never authored, never read |
| `__` | the calling convention — `__anchor` and `__props` are the component function's parameters and `__prev` is the render callback's |

All three `__` names are RESERVED: declaring one at the top level of a script is a
compile error, because it lands in the same scope and wins (`FJS-482`).

**So is the whole `$$` PREFIX, and it is a prefix rather than a list because a
list cannot close it** (`FJS-883`). Three of the names the compiler generates are
built from the author's own identifiers — `$$sig_<name>`, `$$set_<name>`,
`$$snippet_<name>` — and two from a counter, `$$tpl<n>` and `$$el<n>`, so there
is no set of literals that reaches them. Declaring one collided in two ways and
neither was reported: a name the emitter also declares is a duplicate binding, so
the output does not parse, and a name it only imports is shadowed, so the output
parses and the component throws at mount inside a line nobody wrote. Reserving
the prefix costs nothing measured — 0 uses across 372 `.mesa` files — and it is
what lets every generated identifier be minted without a uniquifier.

> **RULE 18d** — Four prefixes, each a different kind of thing: `$` the door, `$:` the
> label, `$$` the compiler's locals and `__` the calling convention. The whole `$$`
> prefix is reserved, as are the three `__` names (`__anchor`, `__props`, `__prev`);
> declaring one at the top level of a script is a compile error (`FJS-D137`,
> `FJS-482`, `FJS-883`).

**Two names wear a single `$` and are neither the door nor a local**: `$class`,
the prop the `{class}` shorthand travels under, and `$dom`, the key a block
factory answers with. Both are read BY NAME from outside the compiler, which is
what puts them in the protocol namespace rather than either tier — so a
single-`$` name in compiled output is correct for exactly these two and nothing
else (`FJS-D134`). Neither is ever authored.

> **RULE 18e** — `$class` and `$dom` wear a single `$` and are PROTOCOL, read by name
> from outside the compiler. They are the only single-`$` names in compiled output
> (`FJS-D134`).

> **RULE 18** — Mesa's builtins are reached through `$`. The compiler provides it
> inside the component function; no import is written for it, and only the
> members actually used are wired up.

> **RULE 18c** — the five members read as data — `$props`, `$attributes`,
> `$slots`, `$context`, `$async` — also carry a bare spelling, and it is the
> canonical one. The bare names stay RESERVED: declaring one at the top level of
> a script is refused rather than shadowing it. The other seven, and the five
> animation helpers, are refused bare and name `$.x` as the replacement
> (`FJS-D135`).

> **RULE 18a** — `$` may not be destructured, aliased or shadowed. It is legal
> only as the object of a member expression, so `$.emit` is the shape every
> mention of it takes. `const { props } = $`, `const d = $`, `let $ = …`, a parameter
> named `$` and passing `$` to a function are each a compile error naming what
> was done. A copy is not what the compiler follows: several members are
> compiled rather than read — `$context.k = v` becomes a provide call,
> `$.inspect` is stripped when `debug` is off — and through a copy each one
> silently does nothing.

> **RULE 18b** — `$` is the component's, so it does not exist in a `<script
> module>` block, which runs once at import outside any instance. Reaching for
> it there is refused by name; import from `@frontierjs/mesa/runtime`
> instead.

**`$` the object and `$:` the label are unrelated.** A reactive watch is a
labeled statement, which JavaScript keeps in a namespace separate from
bindings, so the two can never collide and `$:` is unaffected by any of the
above. Two things wearing one character, and the character is all they share.

| Builtin | Purpose |
|---|---|
| `$.onMount(fn)` | Runs after component mounts to DOM. A function it returns, or that its promise resolves to, runs on destroy. No-op on server. |
| `$.onDestroy(fn)` | Runs when component is removed from DOM. |
| `$.onCleanup(fn)` | Registers cleanup inside a `$:` watch+handler. Runs before next execution or on destroy. Must be called before the first `await`. |
| `$.mounted(fn)` | Wraps an async function in a Promise that resolves after mount. Gates the whole template via `<mesa:mounted>`. One per component. |
| `$.emit(event, data?)` | Calls the parent's `on{Event}` / `on{event}` prop. Prop callbacks (`onchange?.(value)`) are preferred for new code; `$.emit` is supported for compatibility. |
| `$.inspect(...exprs)` | Dev-only reactive inspector. Logs label + values when any tracked expression changes. Supports `.with(fn)` to replace the default logger. **Stripped entirely when `config.debug: false`.** Top-level only. |
| `$props` | All props passed to this component, including undeclared ones. |
| `$attributes` | All attributes passed to this component. Use for forwarding to a child element. |
| `$slots` | Reactive object indicating which named slots have content from the parent. Use as `{#if $slots.footer}`. See §9.6. |
| `$context` | Subtree-scoped shared state. See §7. |
| `$async.x` | Compiler-generated async state for a top-level `await` variable `x`, or for a top-level `async function x` whose state is read. See §13.2. |
| `$.tick(fn)` | Resolves after the DOM has updated. Use it to read the result of a change you just made. See §5. |
| `$.transition(fn)` | Wraps a state change in the View Transitions API. |
| `$.entrance(opts)` | Creates an enter/exit animation attachment. |
| `$.fade(opts?)` | A ready-made entrance: opacity, `{ duration, easing }`. |
| `$.slide(opts?)` | A ready-made entrance: height, `{ duration, easing }`. |
| `$.fly(opts?)` | A ready-made entrance: offset, `{ x, y, duration, easing }`. |
| `$.measure(el)` | A Promise of the box `el` occupies, `{ left, top, right, bottom, width, height }`, or `null` for no node. Pixels on a page and a phone, cells on a terminal. |
| `$.viewport()` | A Promise of the area a `position: fixed` box is placed against, `{ width, height }`, in `$.measure`'s units: the window on a page, the page's box on a phone, the renderer on a terminal. |
| `$.focus(el)` | A Promise that resolves once focus has moved to `el`; no node does nothing. |
| `$.after(ms, fn, { key, when }?)` | Runs `fn` once, `ms` after the timer arms. Top-level only; see below. |
| `$.every(ms, fn, { key, when }?)` | Runs `fn` every `ms` while armed. Top-level only; see below. |
| `$.sleep(ms)` | A Promise that resolves `ms` later on Mesa's clock. Anywhere in `<script>`; never resolves once the component is destroyed. See below. |

The five animation helpers, the four lifecycle functions, `measure`,
`viewport` and `focus` are the same for every instance, so they live on one object each
component's `$` inherits from.

**`$.measure`, `$.viewport` and `$.focus` answer a Promise on every target**, the browser's
included, because a phone answers each by callback: a synchronous
`el.getBoundingClientRect()` passes on the web and finds nothing on a phone.
Each target's runtime gives its own answer in the one shape, and a native
engine that refuses the call rejects the Promise with its code.
The rest — `props`, `slots`, `attributes`, `emit`, `context`, `mounted`,
`inspect`, `async`, `sleep` — differ per instance and are set on `$` itself, and only
when the component reaches for them.

`$.onMount` and `$.onDestroy` are also exported from `@frontierjs/mesa/runtime`
as `onMount` and `onDestroy`, for a composable helper written outside component
scope — where there is no instance and therefore no `$`. Those are module
exports and keep the bare spelling; the door is what a component writes.

#### `$.inspect` examples

```js
let count = 0
let user  = { name: 'Alice' }

$.inspect(count)                       // logs label='count' on every change
$.inspect(count, user.name)            // multi-arg — logs both, retracks on either
$.inspect(count).with(console.trace)   // custom logger — replaces default
```

> **RULE 42** — `$.inspect` is dev-only. With `config.debug: false` the compiler
> emits no code for it — the call site is removed entirely. It must appear at
> the top level of the script block (not inside a function or block).

#### `$.after` and `$.every` — declared timers

A timer is controlled by its declaration, not by a handle (`FJS-D2059`). It is
armed while `when` holds (default `true`) and the component lives; `$.after`
runs `fn` once, `ms` after arming, and `$.every` runs it every `ms`. A change of
`key` cancels the pending or running timer and arms it fresh; `when` turning
false cancels, and turning true again arms from scratch. A paused timer is not
re-armed by a `key` change. Neither fires on arming — a poll that should load at
once calls `load()` beside it. An `every` whose `fn` returns a pending promise
skips the ticks due until it settles, and keeps its cadence (`FJS-D2064`). Both run on Mesa's clock, so a test holding
`virtualClock()` decides when they fire, and both are cancelled when the
component is destroyed.

```js
let query = ''
let flash = null

$.after(300, () => search(query), { key: query })                 // a debounce
$.after(3000, () => flash = null, { key: flash, when: flash != null })  // a flash auto-clear
$.every(5000, load, { when: visible })                              // a poll, paused while hidden
```

`ms`, and the `key` and `when` of an options LITERAL, are read reactively:
`key` and `when` are re-read whenever what they read changes, and `ms` is read
at each arm, so a change to `ms` alone re-arms nothing. An options object
passed as a variable is read once, at the declaration. A `key` or `when` that
is a function is called to get its value.

A server render arms nothing: the render installs a clock that ignores every
timer, so a `$.every` in a prerendered page is armed by the client alone. A
`$.sleep` there resolves on the next turn whatever its `ms`, so an `{#await}`
behind one writes its settled branch rather than holding the render, and a
polling loop lets the I/O the render waits on through ([FJS-D2651](../../../DECISIONS.md#fjs-d2651)).

**`$.sleep(ms)` is their imperative sibling** (`FJS-D2063`): a Promise that
resolves `ms` later on the same clock, written in the flow of a handler or an
async function — after an `await` too — where a declaration cannot go. It has
no `key` and no `when`; what it gates is the next line. It belongs to the
component: once the component is destroyed a pending sleep is cancelled and
never settles, so the code after it does not run against a torn-down
component — and neither does a `finally` around it, since a rejection would
surface as an unhandled error from every handler caught mid-sleep. A run that
a newer one supersedes is not cancelled; mark it stale in `$.onCleanup`.

```js
async function save() {
  saving = true
  await $.sleep(600)          // a simulated round-trip, held still by a test
  saving = false
}
```

> **RULE 65** — `$.after` and `$.every` are declarations, like `$:` and
> `$.inspect`: a top-level statement of the instance `<script>`, returning
> nothing. Called inside a function, from the template, or used as a value, the
> compile fails and names the `when` and `key` gates — a timer armed from a
> handler is one nothing re-arms or cancels. They are refused in
> `<script module>`, which has no instance. `$.sleep` is the exception to
> top-level-only: it is a call that returns a Promise, legal anywhere in the
> instance `<script>`.

> **RULE 66** — A `setTimeout` or `setInterval` call in either `<script>` of a
> `.mesa` file is a compile WARNING, every time, naming `$.after`/`$.every` and
> their gates, and `await $.sleep(ms)` for a sleep (`FJS-D2060`): a raw timer is off Mesa's clock, so a drive cannot
> hold it still and nothing cancels it on destroy. `clearTimeout` and
> `clearInterval` are quiet — the arming call already warned.

---

## 18. Markdown and Frontmatter

Mesa treats `.md` files as first-class components. A `.md` file is a Mesa component whose
template is Markdown-processed HTML. The script block, Mesa component tags, `{#if}`,
`{#each}` and attribute values work identically to `.mesa` files. **Interpolation in PROSE
is the one thing that does not** — see 18.4.

### 18.1 Frontmatter

Frontmatter values become `export const` props automatically. The page receives their
values via `renderToHTML(factory, frontmatter)` at build time.

```md
---
title: My Post
date: 2024-01-15
featured: true
layout: BlogLayout
---

# {title}

Published on *{date}*.
```

The compiler generates `export const title = undefined`, `export const date = undefined` etc.
from the frontmatter keys and merges them with any explicit `<script>` block.

### 18.2 Script Block in Markdown

Add a `<script>` block anywhere in the Markdown body for derived values or watch handlers:

```md
---
title: Post
date: 2024-01-15
---

<script>
  export const title = undefined
  export const date  = undefined
  const formatted = new Date(date).toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric'
  })
</script>

# {title}

*Published {formatted}*
```

### 18.3 Mesa Components in Markdown

Mesa component tags pass through Markdown processing untouched:

```md
Here is an interactive counter:

<Counter initialCount={5} client:idle />

And some more content.
```

### 18.4 `{…}` in Prose Is a Path

> **RULE 63** — In a `.md` file, `{…}` in PROSE interpolates a bare path — an identifier or
> a member chain — and nothing else. Any other content is literal text, and `\{` is the
> escape for a brace that would otherwise open one. An attribute value is unchanged and
> still takes any expression, as does every `{…}` in a `.mesa` file.

Prose is not written as template source, so a brace an author never meant as an expression
was compiled as one and the reader was served the result:

```md
A set {1, 2, 3} of numbers.     → "A set 3 of numbers."   (a comma operator)
if x { y } then z               → "if x  then z"          (a free identifier)
```

Neither errored — both are valid JavaScript — and `FJS-D208`'s `?? ''` made the second
quieter still. Both are now the prose the author wrote. What is given up is `{a + b}`
inside a `.md`; a `<script>`-computed `const` covers it.

```md
{title}                → interpolates
{post.author?.name}    → interpolates
{ title }              → prose — a path carries no spaces
{items[0]}             → prose — an index is not a member chain
\{title}               → renders "{title}"
```

The URL of a link or an image follows the same rule: `[Profile](/u/{id})` and
`![{name}]({photo.url})` interpolate, and the rest of the URL is encoded as Markdown encodes it.
A link's title and an image's alt text follow it too. A brace written as an entity
(`&#123;`, `&lbrace;`) is always literal.

An UNCLOSED brace is still a compile error, in `.md` as in `.mesa`. That failure is loud,
which is not the one this rule is about (`FJS-D213`).

### 18.5 Block Directives in Markdown

`{#if}`, `{#each}`, and other block directives work in Markdown body:

```md
{#if featured}
**This post is featured!**
{/if}

{#each tags as tag (tag)}
- {tag}
{/each}
```

An `{#each}` whose body is exactly one list renders ONE list: the list's tags
move outside the loop and each iteration writes its items. A body with an
`{:else}` or with anything beside the list is repeated as written — one list per
iteration — because the else branch is not an item.

### 18.6 `client:*` Directives

A `client:*` directive on a component says when an island is MOUNTED on the client. It
is not hydration — nothing adopts the prerendered DOM; the loader clears the marked
range and mounts the component fresh into it. The Mesa core compiler strips the
directive by default and carries it into the island marker under `{ islands: true }`;
the schedule is the loader's, and Sierra's honors these:

| Directive | Meaning |
|---|---|
| *(none)* | Auto-detect: static if no reactivity, interactive if reactive |
| `client:static` | Static — never mounted, the prerendered markup is the whole of it |
| `client:load` | Mount immediately |
| `client:idle` | Mount when `requestIdleCallback` fires |
| `client:visible` | Mount when the marked range enters the viewport |
| `client:media="(query)"` | Mount when the media query matches |

#### Island markers — `{ islands: true }`

Stripping is the default and stays the default, but "build-layer concern" turned
out to describe a layer with no seam. The compiler collected `ctx.islands` and a
meta-framework could read it, yet SSR emitted an island's markup inline with
nothing to identify it — `<article><p>static</p><button>0</button></article>`
does not say which nodes came from `Counter`. A loader had nothing to find and
no boundary to mount into, and nothing outside Mesa could add one, because the
markup is produced inside Mesa's own renderer.

Compiling with `{ islands: true }` routes a `client:*` call site through
`$$runtime.island()` instead of calling the component directly. What that
produces depends on the environment, not the flag:

```
server render →  <!--mesa-island {"component":"Counter","directive":"load","props":{"start":3}}-->
                 <button>3</button>
                 <!--/mesa-island-->
client         →  identical to the direct call — no markers, no extra DOM
```

> **RULE 26** — `client:*` directives are stripped by the Mesa core
> compiler. Compiling with `{ islands: true }` instead emits the call site
> through `$$runtime.island()`, which wraps the output in island markers **in a
> server render only**. The directive never reaches the child as a prop, and
> omitting the flag produces the direct call.

Markers are comment-delimited, not a `<mesa-island>` element. An element is
easier to query and is what the first sketch used, but it fails in two
ways that produce no error: the HTML parser foster-parents a non-table element
out of `<tbody>`, relocating the marker away from the island it identifies, and
a wrapper element joins `>` selectors and flex/grid layout, so a page would
style differently prerendered than client-rendered. Comments are legal wherever
content is, cost a `TreeWalker` instead of `querySelectorAll`, and match Mesa's
own convention — every block directive already delimits itself with comment
anchors.

The marker carries the prop values **as rendered**, which `ctx.islands` cannot:
that is a compile-time view and sees only literal attributes, so `start={2 + 3}`
contributes nothing to it and `{"start":5}` to the marker. Props that cannot
survive JSON (functions, symbols) are dropped with a named warning; a props
object that cannot be serialized at all degrades to identity-only rather than
losing the marker.

Mounting needs no new protocol — clear the range, then
`mount(openComment, Comp, { props })`. It must be `mount` and not a bare
`Comp(anchor, props, null)`: a direct call renders the right markup and
registers no delegation root, so the island comes back inert.

Out of scope here, and Sierra's: the loader itself, per-island bundling, and
resolving a component *name* to a module to import — which is what the
`.islands` array returned by `renderComponent` is for.

### 18.7 Compilation API

```js fragment
import { compile, compileSource, compileFile } from '@frontierjs/mesa'
import { compileMd } from '@frontierjs/mesa/compiler-md'
import { parseFrontmatter } from '@frontierjs/toolbelt/frontmatter'

// Explicit .mesa compilation (unchanged)
const ctx = await compile(source, config)

// Unified — routes by filename extension
const ctx = await compileSource(source, { filename: 'Post.md' })
const ctx = await compileFile('./pages/about.md')

// ctx always returns the same shape:
//   ctx.result       — compiled JS module string
//   ctx.analysis     — reactive graph analysis
//   ctx.isStatic     — true if component has no JS at runtime
//   ctx.frontmatter  — parsed frontmatter, for .md and .mesa alike
//   ctx.layout       — frontmatter.layout value (null if not set)
```

#### Markdown plugin extension

`compileMd` (and `compileSource` / `compileFile` when routing to it) accepts
user-supplied `remark` and `rehype` plugins through two config options.
Plugins integrate into the default processor between Mesa's own stages —
user remark plugins run after `remark-gfm`; user rehype plugins run after
`rehype-slug` and before `rehype-stringify`.

```js
import remarkMath  from 'remark-math'
import rehypeKatex from 'rehype-katex'

const ctx = await compileSource(src, {
  filename: 'Post.md',
  remarkPlugins: [
    remarkMath,                                  // bare plugin
    [remarkSomething, { option: 'value' }],      // plugin + options tuple
  ],
  rehypePlugins: [rehypeKatex],
})
```

Each entry is either a plugin function or a `[plugin, options]` tuple —
matching unified's standard `.use()` signature. Passing no plugins falls
through to a singleton default processor with no allocation overhead.

---

## 19. Static Detection and Server-Side Rendering

### 19.1 Automatic Static Detection

The compiler sets `ctx.isStatic = true` when a component has:

- No `let` declarations
- No `export let` props
- No `$:` watch handlers, path watches, or side effects
- No `$context` provides or consumes
- No `async` derived values
- No DOM event handlers (`onclick`)
- No `{@attach}` lifecycle directives

Static components can be rendered to HTML at build time with no JavaScript shipped.

### 19.2 `renderToHTML`

```js fragment
import { initRenderer, renderToHTML, wrapPage } from '@frontierjs/mesa/render'

// Call once before importing any compiled components
initRenderer()

// Render a component to an HTML string
const html = await renderToHTML(ComponentFactory, { title: 'Hello', items: [...] })

// Render a full <!DOCTYPE html> page
const page = await renderToHTML(ComponentFactory, props, {
    full: true,
    title: 'My Site',
    css: '/styles.css',
    scripts: ['/_mesa/islands.js'],
    meta: { description: 'Built with Mesa' }
})

// Or wrap separately
const inner = await renderToHTML(ComponentFactory, props)
const page  = wrapPage(inner, { title: 'My Site', css: '/styles.css' })
```

`initRenderer()` installs a happy-dom virtual DOM environment. It must be called before any
compiled component modules are imported, because compiled components call `htmlToFragment()`
at module load time.

### 19.3 SSR Notes

> **RULE 19** — During `renderToHTML`: signals are synchronous, no reactive graph is built.
> `$.onMount` is a no-op. `$context` is instance-scoped to that render call.
> `watchProxy` / `watchPath` return the raw object and inert stubs, so `{page.path}` still
> reads the right value — it is simply not reactive, which is all a one-shot render needs.
>
> This is gated on a *client* flag, not on DOM availability. `initRenderer()` must make a
> DOM reachable, because compiled components call `htmlToFragment()` at module load — but
> a DOM is not a client. `setRenderEnvironment(hasDOM, isClient)` carries both;
> `initRenderer()` passes `(true, false)`. Conflating them made every guard above dead
> code on the server: `$.onMount` ran once per render against a `window` that outlived the
> request, and path watches built signals nothing disposed.

> **RULE 20** — Hydration is opt-in, behind `hydratable: true` on the compile and the
> render (`FJS-D2286`). Unflagged, a server render is HTML and nothing else: compiled
> anchors are stripped, nothing reactive is serialized, and the island seam (§18.6)
> ships — `island()` wraps a `client:*` call site in comment markers and a loader
> outside Mesa (Sierra's) clears the range and does a fresh `mount()`.
>
> Flagged, the string mode writes a marker per live binding keyed by source offset
> (`FJS-D2173`, `FJS-D2176`), settled `{#await}` and `$async` values ship in the page
> (`FJS-D2175`), and `hydrate()` adopts the whole page (`FJS-D2172`); a `client:*`
> child keeps its server nodes and attaches when its directive fires (`FJS-D2174`).
> A disagreement between the DOM and the compiled walk re-renders the smallest
> enclosing block (`FJS-D2260`), and a tree the string mode cannot lower is refused
> (`FJS-D2177`). What it does not cover yet is `STATIC_RENDERING.md` § Status.

### 19.4 `renderComponent` / `renderFile` — Source-In Process

`renderToHTML` accepts a compiled component factory. `renderComponent` and
`renderFile` are higher-level entry points that take raw `.mesa` / `.md`
**source** and run the full process: compile, recursive import resolution,
CSS extraction, optional CSS inlining, optional UnoCSS scanning, and render.
They are the primary API for build-time templating, email rendering, and
server-side fragment generation.

```js fragment
import { renderComponent, renderFile } from '@frontierjs/mesa/render-component'

// From a source string
const result = await renderComponent(source, {
  filename: 'WelcomeEmail.mesa',
  cwd:      '/path/to/templates',
  data:     { firstName: 'Alice' },
  target:   'email',
})

// From a file path on disk
const result = await renderFile('/path/to/templates/WelcomeEmail.mesa', {
  data:   { firstName: 'Alice' },
  target: 'email',
})
```

**Targets** — `target` selects the output shape:

| Target | Output |
|---|---|
| `html` | Full `<!DOCTYPE html>` document with collected CSS in a `<style>` block |
| `email` | Full document with CSS *inlined* into `style=""` attributes (MSO/VML namespaces, `@media` queries preserved in `<head>`). Includes `result.text` plain-text fallback and `result.subject` extracted from `<script module>`. |
| `fragment` | Inlined HTML chunk, no document wrapper — for embedding into a host page |
| `js` | Map of compiled JS modules (`result.modules`, `result.entry`) for client bundling — does not render to HTML |

**Result shape** depends on the target. Common fields: `result.html`,
`result.css` (collected CSS before inlining). Email adds `result.text` and
`result.subject`. JS replaces `html`/`css` with `result.modules` (a
`Map<filename, compiledJS>`) and `result.entry`.

**Subject extraction** — for the `email` target, exporting `subject` from
`<script module>` makes it available as `result.subject`:

```mesa
<script module>
  export const subject = 'Welcome to the platform!'
</script>
```

**Plain-text fallback** — the `email` target also generates `result.text` by
running the rendered HTML through a text-extraction pass.

`renderComponent` resolves `.mesa` and `.md` imports from `cwd`, compiling
each module once and caching it. CSS from every component in the tree is
collected and either inlined (email/fragment) or emitted as a `<style>` block
(html). Static and reactive components are both supported — reactive
components hydrate to their initial render and serialize cleanly.

---

## 20. Compiler Rules and Errors

### 20.1 Errors (Build Fails)

| Condition | Error |
|---|---|
| Circular derivation (`const a = b`, `const b = a`) | Circular reactive dependency |
| `$:` annotation inside function or block | `$:` annotations are top-level only |
| `$: if/for/while/switch` (statement form) | Wrap in a `$: { }` block — only expression and block forms are valid |
| Assigning to a derived `const` | Cannot assign to derived const |
| `bind:` on the file's own `export const` prop | Cannot two-way bind an immutable prop |
| `bind:` on the file's own `export var` prop | Cannot two-way bind a non-reactive prop |
| `on:click` or `@click` anywhere | Write `onclick={handler}`, the modifiers piped on |
| `once`, `passive` or `capture` on a component | An `addEventListener` option, and a component has no listener of its own |
| `$async.x` where `x` is neither an awaited top-level `const` nor a top-level `async function` | `$async.x` names no async state (RULE 16) |
| Template reads an awaited `const` with no catching `<mesa:boundary>` above it and no `$async.x.error` or `.status` read | `UNHANDLED_FAILURE` (RULE 16) |
| Template reads an awaited `const` outside every `<mesa:boundary>` and no `$async.x.loading`, `.pending` or `.status` read | `ASYNC_OUTSIDE_LOADING_BOUNDARY` (RULE 16) |
| `$.mounted(fn)` used more than once | Only one `$.mounted` per component — use `Promise.all` for multiple operations |
| `bind:value\|mask` without pattern argument | `\|mask` requires a pattern wrapped in `{ }` |
| `$.inspect` inside a function or block, or used as a value | `$.inspect` is declared at the top level of `<script>` |

A component compiles alone, so nothing that spans two files is checked here: a
store importing a component (RULE 9) and a circular import between stores
(RULE 10) are plain JavaScript modules the compiler never reads.

### 20.2 Warnings (Build Succeeds)

The warnings the compiler emits, each with its fix, are
[errors-and-warnings](guide/reference/errors-and-warnings.md). A getter on a
reactive object and a function called from the template are not among them:
both run inside the effect that reads them, so what they read is tracked (§15).

---

## 21. Component Conventions

| Convention | Rule |
|---|---|
| File extension | `.mesa` for components, `.md` for Markdown components |
| Component naming | PascalCase — `CartItem.mesa` exports `CartItem`. A namespaced name is a dotted tag: `<Icons.Star />` calls `Icons.Star`, and `_` and `$` are legal in a tag name for the same reason — they are legal in a JavaScript identifier. Lowercase, a dotted tag is a compile error, since it can only have meant a component |
| Component held in state | `<C />` follows `C`: with `const C = on ? A : B`, or `C` a prop, a change destroys the component on screen and mounts the other, as `{#key C}` does. Its local state goes with it |
| Whitespace | Collapsed to a single space everywhere except `<pre>` and `<textarea>` and their descendants, where whitespace IS the content |
| Store files | Plain `.js` — lowercase, no `.mesa` extension |
| Multiple root elements | Fully supported — components may have any number of top-level elements |
| CSS scoping | Styles in `<style>` block are component-scoped by default — the scope class is appended to the selector's SUBJECT, so a component can style its own root and cannot reach into a child (RULE 55) |
| `{#each}` keying | Unkeyed is keyed by index; state `(item.id)` when a row's DOM state must travel with the item |
| DOM events | `oneventname={handler}` with optional `\|modifier` chain |
| Component events | `onclick={fn}` prop preferred; `$.emit('click', data)` supported |
| Two-way binding | `bind:value={variable}` (with optional `\|mask({pattern})` modifier) |
| Group binding | `bind:group={array}` for checkboxes; `bind:group={scalar}` for radios |
| Ref capture | `bind:this={variable}` for DOM elements and component instances |
| Class passthrough | `class={expr}` on the parent; `{class}` or `bind:class` on the child element |
| Class toggle | `class:name={expr}` or shorthand `class:name` |
| Inline styles | `style:prop={expr}` or `style:prop="{expr}unit"` for mixed values |
| Element lifecycle | `{@attach fn}` — enter, cleanup, and deferred exit |
| Raw HTML | `{@html expr}` |
| Parent content | `<slot />` for unattributed content; `export let children = null` + `{@render children?.(value)}` when the child must pass a value out |
| Dev-mode logging | `$.inspect(expr1, expr2, ...)` — stripped in production |

---

## 22. Complete Rules Reference

| # | Rule |
|---|---|
| 1 | `$:` annotations are top-level scope only — enforced, a nested one is a compile error |
| 1b | An instance script runs in source order; a declaration is pulled up only when something already emitted needs it (`FJS-846`) |
| 2 | Compiler detects derived values — `const` referencing reactive vars auto-derives |
| 3 | Compiler detects template bindings — all reactive vars used in templates are auto-wired |
| 4 | Scoped variables are never tracked — but CAN read and write top-level reactive state |
| 5 | All Mesa source and compiler output must be valid JavaScript AST |
| 6 | `$:` path watching uses optional chaining semantics — `?.` for soft, none for hard |
| 7 | Watch+handler: handler is always last, always outside parentheses |
| 8 | Shared state is plain JavaScript — `$:` path declaration makes it reactive per-component |
| 9 | Store files cannot import from component files — not compiler-checked |
| 10 | Stores do not import each other in a circle — not compiler-checked |
| 11 | Static paths → targeted accessors; dynamic paths → runtime effects |
| 12 | A template path is an ordinary expression — the compiler does not rewrite it with `?.`; a nullish value renders empty (`FJS-D208`) |
| 13 | `var` is a non-reactive sampler — reads without subscribing, writes without notifying; in the template it is the declared snapshot |
| 13a | `bind:` on a `var` is a compile error naming `oninput` — the capability keeps its road, the half-binding does not |
| 14 | `let` initializers are snapshots — use `$: name = expr` for ongoing re-derivation |
| 14a | Writable derived overrides are temporary — dep change always wins back; use `let` + watch+handler for permanent detachment |
| 14b | `$: (a, b)` is a multi-path watch (sequence). `$: { ... }` is an auto-tracked block effect. Wrapping a sequence inside a block produces a block effect, not multi-path watches. |
| 15 | Component files are always ESM — top-level `await` is valid |
| 16 | `$async.x` exists for a top-level `const x = await …` and a top-level `async function x()`; any other name is a compile error |
| 16a | A load never starts before every awaited `const` it reads, directly or through derived values, has had its first answer |
| 17 | Non-const reactive vars can be manually assigned anytime — last write wins |
| 18 | Mesa's builtins are reached through `$`, which the compiler provides inside the component function — no import, and only the members used are wired |
| 18a | `$` may not be destructured, aliased or shadowed; it is legal only as the object of a member expression (`FJS-D132`) |
| 18b | `$` does not exist in `<script module>`, which runs outside any instance — import from the runtime there (`FJS-D132`) |
| 18d | Four prefixes: `$` the door, `$:` the label, `$$` the compiler's locals, `__` the calling convention — the whole `$$` prefix is reserved and all three `__` names are (`FJS-D137`, `FJS-482`, `FJS-883`) |
| 18e | `$class` and `$dom` wear a single `$` and are PROTOCOL, read by name from outside the compiler — the only single-`$` names in compiled output (`FJS-D134`) |
| 18c | The five data members — `$props`, `$attributes`, `$slots`, `$context`, `$async` — also carry a bare spelling, which is canonical; the bare names stay reserved. The other seven and the animation helpers are refused bare (`FJS-D135`) |
| 19 | SSR: signals synchronous, `$.onMount` no-op, `$context` instance-scoped |
| 20 | No hydration: a server render is HTML, an island is a fresh `mount()` into a comment-marked range, nothing adopts server DOM |
| 21 | Compiler target is `@frontierjs/mesa/runtime` — full stack ownership |
| 22 | `bind:` is only valid on `export let` props |
| 22a | On an ELEMENT `bind:` is `value`, `checked`, `files` (plus `group`, `this`) — the DOM writes back for a form value and nothing else. Everything else is `attr={expr}`. On a COMPONENT `bind:` is unchanged (`FJS-D136`) |
| 23 | One event spelling, `onclick={fn}` with modifiers piped on; `on:` and `@` refused by name |
| 24 | `bind:group` requires a top-level `let` variable |
| 25 | `$context` provides and consumes must be at the top level of the script block |
| 25a | `const` context consumers always track the provider; `let` initializes at mount then is independent; `var` snapshots at mount only |
| 25b | `$context.<key>` is a compile step and therefore script-only; the imperative `$context.use` / `.provide` works anywhere (`FJS-477`) |
| 26 | `client:*` directives are stripped by the Mesa core compiler — build-layer concern. `{ islands: true }` emits the call site through `$$runtime.island()`, which wraps it in island markers in a **server render only** (§18.6) |
| 27 | `{#key expr}` destroys and recreates content on every change of `expr` |
| 28 | `{#snippet name(args)}` defines a reusable template fragment; `{@render name(args)}` mounts it |
| 29 | Snippets close over outer reactive variables; args are plain values, not signals |
| 29b | Every non-void element closes explicitly — HTML's optional end tags (`</li>`, `</p>`, `</td>`, `</option>` …) are a parse error, and `<br>` and `<span />` are not (`FJS-882`) |
| 30 | `<script module>` runs once at module load — shared across all instances |
| 31 | `class="..."` on a component is forwarded to the child's class prop automatically |
| 31b | `bind:class` on an ELEMENT is a compile error — it never worked, `class` is not a DOM property. `{class}` is the form that merges; on a component `bind:class` is an ordinary two-way prop (`FJS-478`) |
| 31a | `$class` is a PROTOCOL name, not an internal one — never declare `export let $class` directly. Use `{class}` or `bind:class` on the child element. It does not move when internal names do (`FJS-D134`). |
| 32 | `bind:class` and `{class}` on an element auto-wire the parent's class through |
| 33 | `{@html expr}` injects raw HTML — only use with trusted content |
| 34 | `{#virtual each}` takes `height=N` (fixed item height in px) and `viewport="Npx"`; the height is measured from the first row when it is not declared, and variable height is not supported |
| 35 | Snippet props are declared with `export let`; `<slot />` is the preferred mechanism for receiving content from the parent |
| 35a | `<slot />` is preferred for unattributed content; `export let children = null` + `{@render children?.(value)}` is the form for content the child must PARAMETERIZE, and is not legacy for that |
| 35b | `<slot>` takes no attribute but `name` — any other is a compile error, because a slot carries content in and never a value out |
| 36 | `bind:this` on a component exposes exported `let` props and exported functions — never a DOM node |
| 37 | `$.mounted(fn)` may only appear once per component — use `Promise.all` inside for multiple operations |
| 37a | `$.mounted(fn)` is wired by NAME, so `const ready = $.mounted(fn)` is the only form; a bare call, a reference, or a template read are refused (`FJS-477`) |
| 38 | `<mesa:mounted>` always gates the entire component template — wrapping and self-closing forms are equivalent |
| 39 | `onerror` on `<mesa:mounted>` runs programmatically on rejection, independent of the `failed` snippet |
| 40 | `<mesa:boundary>` and `<mesa:mounted>` resolve snippets in the same order: co-located → global → blank |
| 41 | `bind:value\|mask` requires a pattern argument wrapped in `{ }` — string literal or reactive expression |
| 42 | `$.inspect` is dev-only — stripped entirely when `config.debug: false`. Top-level only. |
| 43 | Replacement is reactive, mutation is not — `o = {…}` notifies, `o.n = 2` does not unless a `$:` path watch covers it |
| 44 | The compiler tracks what it compiled: every `let`/`const` in the component is reactive unaided, an imported binding is inert until a `$:` watch names it, and an imported primitive is a constant no watch can name |
| 45 | A watch fires only for writes going THROUGH the proxy Mesa created; a write on the raw object from outside is invisible |
| 46 | A watch at a path covers that path and everything beneath it; a sibling subtree stays untracked |
| 47 | Watches belong to the OBJECT, not the component that declared them — the registry is keyed by the object and shared process-wide |
| 48 | `delete obj.key` notifies the watches covering that key exactly as `obj.key = undefined` does; deleting an absent key notifies nothing |
| 49 | Values with internal slots — `Date`, `Map`, `Set`, `RegExp`, `Promise`, typed arrays, `Error` — pass through the proxy untouched and their contents are not reactive |
| 50 | A `$: { }` block runs code — if every top-level statement in it is a bare read, it is a compile error |
| 51 | Reactive logic does not belong in `.js` modules: a store holds state and the writes, deriving and reacting happen in components |
| 52 | Inside a `$: { }` block the handler must be an inline function; the reference shorthand is available only on the unbraced form |
| 53 | The compiler REPORTS and the build DECIDES — `compileSource` collects diagnostics and throws only on a parse failure |
| 54 | `createRoot(fn)` gives ownership without tracking — for anything that owns a lifetime (see §5) |
| 55 | Scoped CSS appends the hash to the selector's SUBJECT — a component styles its own root, and reaches no child's markup. Cross a boundary with `:global(...)` |
| 56 | An instance `<script>` exports props and methods and nothing else, in four forms: `export let` (a writable prop), `export const` (a prop the child may not write), `export function` (a method on the instance API) and `export var` — a prop SNAPSHOTTED at mount, which the parent's later values never reach (§3.3). `var` is the one form whose behavior cannot be read off its keyword: `let` reads *mutable* and `const` reads *the child may not write it*, and `var` reads *the same as let, older*, which is the opposite of what it does. `export default`, `export *` and a bare `export { … }` are compiler errors — module scope is `<script module>` |
| 57 | `<mesa:element this={expr}>` takes a non-empty tag name; changing it rebuilds the element. A tag selector in a scoped `<style>` cannot match it |
| 58 | An unknown `mesa:` name is a compiler error, never a silently dropped element |
| 59 | `prev` holds a reference — a replaced object gives a genuine previous value, an object mutated in place gives the same reference for both |
| 60 | Auto-tracked effects run on mount and cannot be deferred — they discover their dependencies by running; only the explicit-dependency form defers |
| 61 | Within a flush everything that builds the DOM runs before user effects — a `$:` effect observes the DOM as it is after the change it reacts to |
| 62 | The initial run of an auto-tracked effect happens during setup, before the template exists; only updates are ordered after the DOM |
| 63 | In a `.md` file `{…}` in PROSE is a bare path — an identifier or a member chain — and anything else is literal text, with `\{` the escape; attributes and `.mesa` are unchanged |
| 64 | A call to an imported function, or to a local one reaching it, re-runs when this component's import watches fire — in a template binding, a prop and a derived `const` only; a watch never makes anything reactive that was not |
| 65 | `$.after` and `$.every` are declarations — a top-level statement of the instance `<script>`, returning nothing; inside a function, in the template or as a value is a compile error. `$.sleep` is the exception: a Promise, legal anywhere in the instance `<script>` |
| 66 | A `setTimeout`/`setInterval` call in either `<script>` is a compile warning, every time, naming `$.after`/`$.every` and `await $.sleep(ms)`; a `clear*` call is quiet |

---

## 23. Full Example Component

```js
// store.js — plain JavaScript, no Mesa, no store API
export const user = { name: 'Alice', prefs: { theme: 'dark' } }
export const cart = { items: [], total: 0 }
```

```mesa
<!-- ShopPanel.mesa -->
<script>
    import { animate } from 'motion'
    import { getStates, getCities } from './data'
    import { cart, user } from './store.js'

    // Watch store paths
    $: user.prefs.theme
    $: (cart.items, cart.total)

    // Props
    export let onSelect                // reactive prop
    export var region = 'US'          // non-reactive prop — snapshot at mount

    // One-shot async
    const states = await getStates()

    // Reactive let — bind:value can override
    let selectedState = states[0]

    // Async derived — reruns when selectedState changes
    const cities = await getCities(selectedState)

    // Writable derived — re-derives from cities, overridable by bind:value
    $: selectedCity = cities[0]

    // Derived const — from watched store path
    const itemCount = cart.items.length

    // var — non-reactive sampler
    var stagedSelection = selectedCity

    // Element ref
    let panelEl

    // Enter/exit animation
    const fade = $.entrance({
        in:  (el) => animate(el, { opacity: [0, 1] }, { duration: 0.2 }),
        out: (el) => animate(el, { opacity: [1, 0] }, { duration: 0.2 }).finished
    })

    // Watch+handler — debounced callback
    $: selectedCity, async () => {
        const t = setTimeout(() => onSelect(selectedCity), 300)
        $.onCleanup(() => clearTimeout(t))
    }

    // Auto-tracked side effect — runs when either dep changes
    $: document.title = `${selectedCity}, ${selectedState}`

    $.onMount(() => panelEl.focus())
</script>

<!-- Global keyboard shortcut -->
<mesa:window onkeydown|self={handleKey} />

<!-- Reactive head -->
<mesa:head>
    <meta name="region" content={region}>
</mesa:head>

<mesa:boundary>
    {#snippet pending()}
        <p>Loading...</p>
    {/snippet}

    {#snippet failed(error)}
        <p>Error: {error.message}</p>
    {/snippet}

    <div
        bind:this={panelEl}
        data-theme={user.prefs.theme}
        style:font-size="{baseFontSize}px"
        class:loading={$async.cities.pending}
        {@attach fade}
    >
        <select bind:value={selectedState}>
            {#each states as state (state)}
                <option>{state}</option>
            {/each}
        </select>

        <select bind:value={selectedCity} disabled={$async.cities.pending}>
            {#each cities as city (city)}
                <option>{city}</option>
            {/each}
        </select>

        {#if $async.cities.error}
            <p>Error: {$async.cities.error.message}</p>
        {/if}

        <p>{selectedCity}, {selectedState}</p>
        <p>{itemCount} items in cart</p>
    </div>
</mesa:boundary>
```

---

*Mesa Vision*
