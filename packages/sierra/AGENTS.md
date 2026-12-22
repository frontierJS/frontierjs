# @frontierjs/sierra — for agents

Compressed reference for writing routes, resources and pages in an app that
installed this package. The README is written for a person reading once; this
file is written for a program that must get one screen right without reading the
rest.

If you are changing this package rather than consuming it, read `CLAUDE.md`
instead — the rules are different and the suite enforces them.

**It does not teach the `.mesa` language** (`@frontierjs/mesa/AGENTS.md`), the
classes (`@frontierjs/css/AGENTS.md`) or the schema (`@frontierjs/litestone/AGENTS.md`),
all under `node_modules/`. **Nor does it list your routes**: `sierra routes --config
config/sierra.config.js`, run from the surface root, writes `routes.snapshot.md`.

---

## The one rule

**Name the model and ask the resource. Do not restate the schema in the browser.**

`virtual:sierra` registers the schema generated from `db/schema.lite` before any
route runs, so a resource already knows its fields, enums, relations, gates and
state machine. A field list or an `if (role === …)` in a page is a second answer
that drifts, and the form, the table and the validator stop agreeing with the server.

```html
<!-- web/src/resources/Order.mesa — named for the MODEL, exports the accessor -->
<script module>
  import { createResource } from '@frontierjs/sierra/resource'
  export const orders = createResource('orders')
</script>

<script>
  import Form from '@frontierjs/ui/components/forms/Form.mesa'
  export let record = undefined
</script>

<Form resource={orders} bind:record={record} {...$attributes} />
```

`<script module>` runs once at import; the markup is the model's default form, so
a create page is `<Order method="create" />`. An irregular plural states the model
(`createResource('children', { model: 'Child' })`), a resource over no model says
`model: null`, and `fli make:resource` writes the file.

---

## Where things go

| File under `src/routes/` | Is |
|---|---|
| `orders/index.mesa`, `about.mesa` (lowercase) | a route — `/orders/`, `/about/` |
| `orders/[id].mesa` · `[...404].mesa` · `(auth)/login.mesa` | `:id` · catch-all · a group with no URL segment |
| `_module.mesa` | the layout for everything beneath it; renders the child with `<slot />` |
| `reset: true` in a route's frontmatter | that route renders with **no layout** — a public page beside a staff shell. Layouts nest and there is no other opt-out |
| `Row.mesa`, `_row.mesa` (PascalCase or `_`) | a co-located component, **never routed** |
| `orders/[id].meta.js` | the companion — `load`, `head`, `getStaticPaths` |

`@/` resolves to the surface's own `src/`, so `@/resources/Order.mesa` in `web/`
and in `site/` are different files. Route matching is case-sensitive.

---

## Wrong guesses

What a habit from another framework produces, and what this package wants.

| You will write | Sierra wants |
|---|---|
| `app/orders/page.tsx`, `+page.svelte`, `_layout.mesa` | `routes/orders/index.mesa`, and `_module.mesa` for a layout |
| `+page.server.js` / `getServerSideProps` importing the db | nothing — in an SPA a companion's `load()` runs **in the browser** and anything it imports ships. Data comes from a resource |
| `useRouter()`, `useParams()`, a `$page` store | `import { page } from '@frontierjs/sierra/router'` and `$: page.params` |
| `router.push(url)` | `goto(path, query?, { replace, scroll })` |
| `page.path`, `to.path` | `page.pathname` and `page.search` — `path` reads `undefined` |
| `page.params.status` for `?status=paid` | `page.query.status`; `?$limit=20` is `page.directives.limit` |
| `useQuery(['orders'], fetch)`, `fetch('/api/orders')` in a component | `orders.tethered()` — the one door a screen lists rows through |
| `orders.service.find({ limit: 20 })` | `find(query, directives)` — the first argument is FILTERS: `find({}, { limit: 20 })`, answering `{ data, total }` where `tethered().rows` is the rows |
| `await orders.service.get(id)` kept in a variable | `orders.record(id)` — a live view |
| `resources/orders.js`, two resources in one file | `resources/Order.mesa` exporting `orders`, one per file |
| hand-written inputs plus a submit handler | `<Order />`, or `<Form resource={orders}>` |
| a palette `search` calling each resource's `find` and merging the lists | `paletteSource(getClient(), { models, link })` — one ranked, gate-graded call over junction's `searchService` |
| `getClient().service('garden').on('water', …)` alone on a public page | the same, plus `getClient().connect()` on mount — boot opens no socket for a signed-out visitor, and only a Resource opens it for you |
| `localStorage.setItem('token', …)` after a `fetch('/login')` | `signIn(email, password)` and `session` from `@frontierjs/sierra/resource` |

---

## Routes, `page` and data

`page`, `status`, `session` and `theme` are **plain objects, not signals**. A
component subscribes by naming the path in a `$:` line; a read without one
renders once.

```html
---
title: Orders
---
<script>
  import { orders } from '@/resources/Order.mesa'
  import Table      from '@frontierjs/ui/components/display/Table.mesa'
  import Cell       from '@frontierjs/ui/components/display/Cell.mesa'
  import FilterBar  from '@frontierjs/ui/components/display/FilterBar.mesa'
  import Button     from '@frontierjs/ui/components/forms/Button.mesa'

  const { columns } = orders.columns()          // ranked from the schema
  const { filters, search } = orders.filters()
  const list = orders.tethered()                // the URL is the state
</script>

<FilterBar {filters} {search} value={list.query} directives={list.directives} onchange={list.apply} />
<Table {columns} rows={list.rows} orderBy={list.directives.orderBy} onsort={list.sort}>
  {#snippet row(order)}
    <tr>{#each columns as c (c.name)}<td><Cell value={order[c.name]} column={c} record={order} /></td>{/each}</tr>
  {/snippet}
</Table>
{#if list.hasMore}<Button onclick={list.more}>Load more</Button>{/if}
```

The kit's components, their callbacks and what a `<Table>` needs are
`node_modules/@frontierjs/ui/AGENTS.md`.

`tethered()` owns the tether, the load, the re-run when the URL changes and the keyset
window, and is the only way a screen lists rows: the resource has no `tether`, `load`,
`more` or `stale` of its own (`FJS-D1318`). What it starts on beneath the URL is the
resource file's `tetheredQuery: { query, directives }`. `tethered({ state: 'local', where: { projectId } })` is an embedded list that
writes nothing to the address bar. A list over a filter is its own: one stating
`where` or `query` keeps its own rows, so a page holds a list per filter, and one
stating neither is the resource's tether. **`where` is fixed for the list's life and
is laid over the filters on every load**, so a bar or an `apply()` can never widen
it — and a tab that re-states `where` per tab is ANDed with the last, filtering to
nothing. A filter the user moves (tabs, a status switch) is state, not scope: start
it with `query: { status: 'open' }` and move it with `list.apply({ ...list.query, status })`.
Keep `where` for what the list is scoped to (`projectId`); a filter that is also
fixed (a review queue that is only ever `{ status: 'open' }`) is scope too, and
works there. **Order and window start in `directives`:**
`tethered({ where: { status: 'open' }, directives: { orderBy: 'tier,-distance', limit: 100 } })`.
`orderBy` takes more than one key (comma-joined, `-` for descending, or the
toolbelt's list and object spellings), over the resource file's
`tetheredQuery.directives`; `<Table onsort>` and `list.sort(orderBy)` replace it
whole. **`list.total` is `null` until the first answer**, so print `{list.total ?? list.rows.length}`. A dock or widget that only
shows the rows is `tethered({ state: 'local' })`; every row rather than a page is
`{ all: true }` — never a `service.find` above the server's page max, which is refused.

```js fragment
// src/routes/blog/[slug].meta.js
export async function load({ params, url, meta, fetch }) { … }  // → page.data and the `data` prop
export function head({ params, data, url }) { return { title: data.title } }
export async function getStaticPaths() { return [{ slug: 'a' }] } // static target only
```

`url` in `load` and `head` is a STRING — path plus search, `'/surveys/?status=open'` —
not a `URL`: `url.search` is `String.prototype.search`, so a redirect built from it
silently drops the query. A static build hands the path alone.

A thrown `load()` lands in `page.error` and the router stays on the route. A
returned string that is a path on this origin redirects. `fetch` is
`sierraFetch`, which attaches the session to the app's own origin and to nothing
else. Guards are `beforeNavigate(({ from, to }) => …)` — `false` cancels, a path
redirects — and they run on a cold load and on the Back button.

A `ctx.sse()` stream is read with `readEvents` from `@frontierjs/sierra/fetch`,
never `EventSource`, which cannot send the session:

```js fragment
import { sierraFetch, readEvents } from '@frontierjs/sierra/fetch'
const res = await sierraFetch('/api/search/stream', { method: 'POST', body, signal })
for await (const { event, data, id } of readEvents(res)) { … }  // data is JSON-decoded
```

Leaving the loop hangs up, and the server's `onDisconnect` fires. A non-2xx or a
response that is not `text/event-stream` throws rather than yielding nothing.

A detail screen watches its row:

```js fragment
let order  = null
let failed = null
let row    = null
row = orders.record(page.params.id)   // { composed: true } if get() answers includes
$: { order = row.value }
$: { if (row.loaded && !row.value) failed = row.error }   // { status: 404 | 403 | 0 }
```

`row.value`, `row.loaded` and `row.error` are tracked, and the view is
released when the component that made it is torn down — not when a `$:` that
made it runs again. Write the handle as a `let` assigned on its own line, as
above — the reason is a language rule and lives in Mesa's AGENTS file.

### A public page — no Resource, no shell

A page a stranger opens from a link (a share, an invite, a receipt) has no
session, so it imports **no Resource** (a Resource is a signed-in client) and
sits in **no layout** (`reset: true`). It reads with a plain same-origin `fetch`
the page owns, and a credential in the link rides in the **fragment**, which the
browser never sends, and is read in `$.onMount` — never in `load()`, which a
static build runs without a `location`.

```html
---
title: Shared album
reset: true
---
<script>
  import { page } from '@frontierjs/sierra/router'

  $: page.params
  const id = page.params.id

  // checking | open | refused | broken
  let phase = 'checking'
  let password = ''
  let album = null

  async function api(path, init) {
    const r = await fetch('/api' + path, { credentials: 'same-origin', ...init })
    const body = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(body?.detail ?? 'Status ' + r.status), { status: r.status })
    return body
  }

  async function redeem(token) {
    try {
      const r = await api('/shares/' + encodeURIComponent(id) + '/redeem', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(password ? { token, password } : { token }),
      })
      album = await api('/albums/' + encodeURIComponent(r.subject))   // now under the bearer's policy
      phase = 'open'
    } catch (e) { phase = e.status === 401 ? 'refused' : 'broken' }
  }

  $.onMount(() => {
    const token = decodeURIComponent(location.hash.replace(/^#/, ''))
    if (!token) { phase = 'broken'; return }
    redeem(token)
  })
</script>

<main>
  {#if phase === 'checking'}
    <p aria-live="polite">Opening the link…</p>
  {:else if phase === 'refused'}
    <p>This link did not open. It may need a password.</p>
    <form onsubmit|preventDefault={() => redeem(decodeURIComponent(location.hash.replace(/^#/, '')))}>
      <input type="password" bind:value={password} />
      <button type="submit" disabled={!password}>Open</button>
    </form>
  {:else if phase === 'broken'}
    <p>This link did not open.</p>
  {:else}
    <h1>{album.name}</h1>
  {/if}
</main>
```

- **`reset: true` is the whole opt-out**: no `_module.mesa` above it renders, so the
  page draws its own `<main>`, header and footer, and a nav a signed-in screen
  gets does not appear.
- **The server answers one status for a forged, expired, revoked or reused link
  and for a wrong password**, so the page cannot know a password is wanted: it
  tries bare, and offers the field only after a `401`. Never offer it first.
- **Redeem sets a cookie, and the cookie is the credential from then on.** The
  reads that follow are plain `fetch` under that bearer's policy, which is
  enforced at the Data boundary (Invariant 6) — the page hides nothing itself.
- **A signed-in visitor carrying the cookie is treated as themselves**, not as
  the bearer; say so (a `signedin` phase) rather than render a blank page.
- Do not give the route a `.meta.js` `load()` for any of it: `load` runs before the
  page, has no fragment, and its `fetch` attaches the session you do not have.

---

## Writes and forms

**`save(record, { mode })` is the one write.** `auto` decides create or patch from
the schema's key, a patch sends only the keys that changed against the row this
resource READ, and an explicit `null` still clears. `service.patch(id, data)`
sends exactly what it is handed.

**A changed `Json` column travels as `{ $merge: patch }`, the keys that moved**
(`FJS-D176`), so two people editing two keys of one document keep both. A removed
or `null` key is `null` in the patch, which deletes it. Only a document that was
an object on the read and is an object now merges; an array, a scalar and a row
read by no one go whole. A `service.patch(id, { doc: {...row.doc, due} })` sends
the whole document and overwrites a concurrent key, so write the one key:
`service.patch(id, { doc: { $merge: { due } } })`.

**Every create and patch coerces, turns `''` into `null` on nullable fields, and
validates — in the browser, before a request.** A failure throws
`ResourceValidationError`; `<Form>` renders it. `{ validate: false }` is for a
service that accepts a shape the model does not describe.

**`<Form resource={r}>` with no default children IS the form** — every writable
column in schema order. Buttons go in `slot="actions"`, which keeps generation
on; `only` and `except` narrow it. Default children mean *I am writing this form*
and turn generation off. A `@@transitions` column is left out: it changes by a
move, one button per entry of `orders.transitions(row, session.level)` calling
`orders.service.invoke(t.name, id)`.

**A required `@system` column is the API's to fill, never the page's.** The form
leaves it out and the Data boundary refuses a payload naming it, so a create needs
a `before.create` hook that sets it and calls `ctx.system.add('col')`, or a
`@default`. `fli check` names a column nothing fills (`required-system-unfilled`).

**A `409` from a `@version` column is the right answer**, not a bug to retry
around: `orders.conflict(err)` gives `{ model, field, expected, actual }`.

**`orders.can('delete', session.level)` is an affordance, never a boundary.**

---

## Offline — held writes and kept reads

**The schema decides, per model, and nothing works offline until it does.** A
model declaring `@@sync(server | append | refuse | field)` has its writes held
and its reads kept on the device; a model declaring nothing fails offline the
way it fails anywhere. The argument is what a replay does when the row moved
meanwhile — `litestone explain @@sync`. **`@@sync(read)` is the direction
instead**: the model is held on the device and never written there (a roster, a
reference table), so its reads are kept, no write is held and no key is
minted. There is no offline mode in a page.

```js
// web/config/sierra.config.js
offline: true            // sw.js: the app OPENS with no network
offline: { db: true }    // …plus the @@sync models in the device's own SQLite, so
                         // an offline read is a real query, not a replay of one
```

**A custom method's refusal payload is at `err.data`.** `orders.service.invoke('finish', id)`
that throws `Conflict('…', { residentNotice: 'required' })` server-side rejects with an
`Error` whose `.message` is the server's sentence, `.status` the HTTP status, `.kind` the
fault kind and `.data` the payload the refusal declared (`{ residentNotice: 'required' }`).
The exception is `err.queued` (next paragraph), where `err.data` is the held write, not a
payload.

**A write that cannot reach the server THROWS, with `queued` on the error.** It
never resolves: resolving would claim the server has a row it may not have. Every
write through the resource is held — `save()`, `service.create/patch/remove/restore`
and a custom method through `service.invoke` — and only `find` and `get` are not.

```js fragment
try {
  saved = await counts.save(row)
} catch (err) {
  if (!err.queued) throw err       // the server answered and refused: a real error
  saved   = err.data               // what was held; for a create, the only copy of the row
  pending += 1 + err.attachments   // files on the write wait in a queue of their own
}
```

**A row created offline and referenced by the next write needs a key the browser
mints** — `id String @id @default(uuid())`. With a server-assigned key, `err.data`
has no id for a child to name, and a create carrying a file is not held at all.

**The queue drains itself**: once at boot and on every socket `connect`, oldest
first, stopping at the first entry that still cannot arrive. An entry clears only
when the server ACKNOWLEDGES it, and a replay carries the entry's key as its
idempotency key, so a write that did arrive is answered, not applied twice.
`pendingQueue` from `@frontierjs/sierra/resource` is the screen's view of it, a
plain object followed with `$: pendingQueue.pending`; a read with no watch keeps
its first value:

```js fragment
pendingQueue.pending  ·  pendingQueue.rejected   // entries, oldest first; entries is both
pendingQueue.durable                            // false = memory only, a reload loses the queue
pendingQueue.subscribe(list => …)               // after every change; answers the unsubscribe
pendingQueue.retry(key)  ·  pendingQueue.discard(key)   // a person's answer to a rejected entry
```

The queue starts at boot when any model in `db/schema.lite` holds writes — a
`@@sync` with any policy but `read` — right after `virtual:sierra` registers the
schemas and before a route module runs, so a screen that only reads
`pendingQueue` sees what the last session left on disk (`FJS-D2401`).
`attachmentQueue` starts with it. An app with no such model opens no IndexedDB.

**A write the server refuses at replay moves to `rejected`, never dropped.**
Nothing but a console warning says so — a screen that promises *will sync* shows
`rejected`.

**Reads: `tethered()` answers from the device when the server is SILENT,
never when it refuses.** `orders.cachedAt` (followed with `$: orders.cachedAt`) is non-null while the rows on screen
came off the device — render it (*as of 14:02*) rather than presenting old rows as
live. What the device holds is what screens loaded, plus each resource's declared
`offlineQuery`, warmed at boot and on every reconnect:

```js
export const sheets = createResource('stocktakeSheets', {
  model: 'StocktakeSheet', offlineQuery: { query: { closedAt: null } },
})
```

**An `offlineQuery` exists only once its module has been imported**, and routes
are code-split — the screen nobody opened declares nothing. Import every
resource that must work offline from `main.js`, which `virtual:sierra` imports after its boot.

**`offlineStatus` from `@frontierjs/sierra/resource` is what the last warm found**
(`FJS-D484`), beside `pendingQueue`. It is a plain object like `status`: a
component follows it with `$: offlineStatus.report`, and a read with no watch
keeps its first value.

```js fragment
offlineStatus.report     // [{ service, rows?, kept?, error? }] — null until a warm finishes
offlineStatus.ranAt      // ms since the epoch, or null
offlineStatus.services   // what was declared
offlineStatus.subscribe(s => …)   // after every warm; answers the unsubscribe
```

`kept: false` is rows held in the list cache only; `error` is a read or a device
write that never landed.

Pinned by `test/pending-queue.test.js` and `test/offline-query.test.js`.

---

## Static pages and islands

A prerendered site is its own surface, `site/`, beside `web/` — never a second
config inside it, because `vite build` empties the shared `dist/`. `fli make:site`
writes it.

```js
// site/config/sierra.config.js
export default { target: 'static', routesDir: 'src/routes', outDir: 'dist', db: '../api/src/core/db.ts' }
```

```html
---
render: static
publishes:
  Product: [id, name]
---
<script>
  import LiveStock from '../islands/LiveStock.mesa'
  export let data = null
</script>
<h1>{data?.name}</h1>
<LiveStock client:visible productId={data?.id} />
```

**The build proves what a page may publish.** It taps the `db` client while
`load()` and `getStaticPaths()` run, and grades every column read, reads through
`asSystem()` included. A model gated at 0 is public and needs nothing. A column
of a gated model fails the build unless the page's `publishes:` names it, per
model. A read with no `select:` counts as every column, and a count is declared
as `Model: []`. Naming a column is a written statement that it may be served to
anyone. Three things fail whatever `publishes:` says: a read the build could not
observe, a `@guarded` or `@encrypted` column read through `asSystem()`, and a
number or `true` in place of the map.

**A prerendered page never loads `virtual:sierra`** — no router, no `session`, no
booted client. An island builds its own client inside `$.onMount` with
`createJunctionClient` from `@frontierjs/junction/client`, because its script also
runs during the build. Island props are serialized as JSON. Mounting replaces the
prerendered markup; there is no hydration. Directives are `client:load`,
`client:idle`, `client:visible`, `client:media="(…)"` and `client:static`.

**Dev on a static surface is an SPA; only the build prerenders and checks.** The
dev server runs a static `load()` itself and must be `bun --bun vite` — under node
it fails with a `bun:` protocol error. A relative URL in a build-time `load()` throws.

---

## Widgets — an embed on a page you do not own

`widgets/` is its own Vite root (`fli make:widget`). Run every widget command from
there, not the app root; `widgets/config/sierra.config.js` paths are relative to it
and `@` resolves to `widgets/src`.

| Where | What it is |
|---|---|
| `src/embeds/BuyButton.mesa` | one widget, one script. A directory holding `index.mesa` is a widget with parts |
| `src/embeds/BuyButton/Row.mesa` | a part of that widget, **not built** as a second script |
| `src/lib/shop.js` | shared code. Anything under `embeds/` that is not `.mesa`/`.js` is flagged by `widget-entry-name`, so helpers and stylesheets go beside the widget importing them or in `src/lib/`, imported as `@/lib/shop.js` |

- **The tag is the file name, kebab-cased, under `widgets.prefix`.** `BuyButton.mesa`
  with `prefix: 'fjs-'` is `<fjs-buy-button>`. The prefix is *glued* on, so it ends in
  a dash; a custom element name needs one, and a build with a bare name and no prefix
  is refused. The `.mesa` states no tag — export `widget = {}` from `<script module>`
  and leave it empty. `selector` is only for host markup nobody can edit
  (`<div class="mt-booking">`); a page that can paste a script tag can paste an element.
- **Props are `data-*` attributes, camelCased, and every one is a STRING.**
  `data-api-url` is `export let apiUrl`. Parse what you need; `data-sku="007"` stays
  `'007'`. **They are read once, at mount** — a host that rewrites `data-sku` later
  changes nothing, so a widget that needs a live value is given an endpoint to read.
- **Dev and build are two different paths.** `bun run dev:widgets` serves
  `widgets/src/dev.js`, which is `import 'virtual:sierra-widgets'` and nothing else —
  Sierra's dev plugin calls `embed()` for every widget (importing a `.mesa` mounts
  nothing). `bun run build:widgets` (`sierra widgets`) is the loop that emits one
  self-contained IIFE per widget into `dist/embeds`; **`vite build` does not make
  them.** Dev css is everything imported so far, so it may carry a neighbor's rules.
- **A widget mounts in a shadow root, and its CSS goes in the root.** Write
  `import './x.css'` in the `.mesa` and the build puts the sheet inside the script. The
  host page's CSS cannot reach in and yours cannot leak out, so a selector written
  against `body` or `:root` matches nothing inside it (use `:host`) and a stylesheet
  linked in the host styles nothing in it.
- **Reaching the API is a cross-origin `fetch`.** The origin is a prop with a default
  (`import.meta.env.FRONTIER_PUBLIC_API_URL`), never a constant, since one build is embedded by
  pages pointing at staging and production. Plain `fetch` rather than
  `@frontierjs/junction/client`: the client opens a WebSocket on a stranger's page. A
  custom method is `POST /api/{service}[/{id}]` with `X-Service-Method: <name>`, and a
  bearer or token goes in its own header (`example/widgets/src/lib/shop.js`). **The
  API must allow it**: `http: { cors: { origins: [...] } }` in the app config, and any
  custom header named in `http.callHeaders` — a header the preflight does not list
  never arrives and the call fails as a 404 or a CORS error, with nothing wrong in the
  widget. `origins: ['*']` is right only while the widget authenticates by a header it
  sets; a cookie session or `credentials: true` makes it wrong.

---

## Silent failures

Everything above is loud. These are not.

- **A resource module evaluated before the client exists** — in an app with no
  `junction.url`, or on a prerendered page — logs *Junction client not ready — returning empty
  resource* once and stays empty for the tab: every call rejects and `can()`
  answers `false`.

- **`can()` with an unknown level answers `true`.** `session.level` is `null`
  unless the API's auth plugin configures `services: { level }`, so every button
  is offered to everyone. Unknown is permissive; the server still refuses.

- **`isActive('/orders/')` in markup is evaluated once** unless the expression
  also names the route: `aria-current={(page.route, isActive('/orders/')) ? 'page' : null}`.

- **Inside a watch on `page.*`, read `page.*`, not a `$:` value derived from it.**
  The two update in no guaranteed order, so the call sends the PREVIOUS query and
  the list trails the URL by one click.

- **A query change never remounts a page, and a layout both routes share is
  reused.** A leaf route remounts when its own path params change. A layout that
  copied `page.params` at setup keeps the old value.

- **`service.get(id)` answers a plain object nothing updates.** A write from
  another tab, a job or a webhook reaches the tether and never that variable. If
  the service's `get()` returns more than the row, a plain `record(id)` drops the
  extra keys at the first push — declare `{ composed: true }`.

- **`record(id).ready` resolves `null` for a missing row AND a refused one.** It
  does not reject for either, so a spinner keyed on `order == null` spins
  forever. Key it on `row.loaded`; `row.error` says which.

- **A patch can take a row OUT of a live list.** A tether means the query that
  filled it, so a row edited out of the filter is removed. Past the first page a
  pushed row is not inserted; `list.reload()` asks again.

- **A `@money` column is an integer of minor units.** `{order.total}` prints a
  price a hundred times too big. Render it with `<Cell value={…} column={c} />`
  from `resource.columns()`, or `formatMoney(fromMinor(v, code), code)` from
  `@frontierjs/toolbelt/units`. A generated form has no built-in control for it —
  the app registers one with `registerControl`.

- **`junction.cookieAuth` must match the server's auth plugin.** Left off against
  a cookie-mode API, a signed-in caller reads as signed out and a sign-out never
  reaches the server.

---

## Checklist before emitting a route or resource

1. A resource is `src/resources/<Model>.mesa`, one `createResource` in
   `<script module>`; an irregular plural or a renamed service states `model:`.
2. No field name, type, enum member or required list is written in a page.
3. Every `page.*`, `session.*` or `status.*` a component renders is named in a `$:`.
4. Filters travel as `page.query`, directives as `page.directives`; no `$`-key
   is hand-built into an object.
5. A kept row is `record(id)`, released with its component; a list is `tethered()`.
6. Money is rendered through the declaration, never as the integer.
7. A prerendered `site/` route that reads data has `db:` in its surface config, a
   `getStaticPaths` if it is dynamic, a `select:` on every read of a gated model,
   and no column in `publishes:` it does not mean.
8. `index.html` loads `virtual:sierra`, and `main.js` mounts nothing; every Vite
   config sets `strictPort: true`.
9. A write to a `@@sync` model handles `err.queued` — it is a held write, not a
   failure — and a resource with an `offlineQuery` is imported from `main.js`.

---

## What grades it

**`fli check` is the executable half of this document.** The rules that read a
Sierra surface:

| Rule | Catches |
|---|---|
| `resource-dir-mesa` · `resource-script` · `resource-file-name` · `resource-one-per-file` | a non-`.mesa` file in `src/resources/`; no `<script module>`; a file not named for its model; two resources in one file |
| `resource-model-miss` | `createResource('x')` that resolves to no model where one plausibly exists |
| `route-part-prefix` | a `_folder.Part.mesa` sitting in a different folder than its prefix names |
| `page-path-retired` · `detail-read-dead` | `page.path` / `to.path`; a `service.get()` result kept in screen state |
| `import-subpath-exported` | an import of a `@frontierjs/*` subpath the installed package no longer exports — a rename keeps no alias — or a relative path into its files that is gone |
| `mesa-peer-declared` | an import of a `@frontierjs/mesa` server subpath (`render`, `render-component`, `css-inliner`, `compiler-md`) whose optional peer the app does not declare — under `dependencies` when `api/` ships it, since the image installs with `--production` |
| `table-column-key` · `money-rendered-raw` | a `<Table>` column spelled `key` instead of `name`; a `@money` column interpolated bare |
| `static-publish-db` | a `target: 'static'` surface with companions and no `db:` |
| `app-layout` · `surface-config` · `widget-entry-name` | a surface in the wrong place; config outside `config/`; a misnamed widget |
| `vite-strict-port` · `body-tag-in-comment` | a Vite config that can hop ports; a first body tag inside a comment in `index.html` |

`sierra routes --check` fails on a stale `routes.snapshot.md`, and
`db/jsonschema.snapshot.md` is exactly what every resource reads. In the browser
console, a `[resource:<name>]` warning means that resource is not schema-derived.
Run `fli check` after writing, not instead.
