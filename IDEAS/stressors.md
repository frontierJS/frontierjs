---
id: stressors
status: reading
dated: 2026-09-21
---

# Ideas — stressors: products worth trying to build here

**Status: READING.** Dated 2026-09-21. A list of exercises, not a roadmap and
not behavior. Nothing here is committed to. See `VERIFYING.md`.

**Why this is not `reference-library.md`.** That file is a corpus of schemas to
**read** — fetched, parsed by `litestone import`, graded on the Data axis, no
application built. This one is a list of products to **build**, where the whole
stack is the instrument and the answer is usually a seam rather than a model.
The two do not overlap and neither subsumes the other: a schema corpus cannot
find a missing API-realm owner, and a built product tells you almost nothing
about how a 2.9 MB schema behaves. Chatwoot appears in both, for different
questions.

**Bringing a built stressor up to date** after core changes, until `fli dev`
boots it and `bun run check` is green again, is `docs/STRESSOR-UPGRADE.md`.

---

## What makes a good stressor

- **It must be picturable.** *A help desk* is; *a multi-tenant event-driven
  platform* is not, and the vague one produces a vague finding.
- **It must be gradable.** You know when it works, and the way you know it works
  is a drive somebody else can run.
- **The point is the seam, not the app.** The deliverable is filed ids and, at
  most, one design record. A half-built product kept in the tree for its own sake
  is a third app paying CI minutes forever.
- **Rank by what it breaks**, never by how impressive it is.

---

## The list

**Ranked by what each one breaks, and the order is the preferred one** — top of
the table is what to run next. *Existing record* is what would be extended rather
than started.

| # | Product shape | What it breaks first | Existing record |
| --- | --- | --- | --- |
| 1 | **Calendly** — scheduling | a recurring wall-clock window in one zone booked as an instant from another; and *no two of these may overlap*, which nothing here can declare | `time-and-recurrence.md` ([`FJS-D143`](../DECISIONS.md#fjs-d143) · [`FJS-D144`](../DECISIONS.md#fjs-d144)) · `bearer-access.md` |
| 2 | **Connecteam** — field workforce coordination | a shift that recurs in a wall-clock zone; [`FJS-1215`](../ISSUES_ARCHIVE.md#fjs-1215) in four shapes at once; a reminder that has to reach a phone; and a write nobody may attribute | `field-workforce.md` · `time-and-recurrence.md` · `overview.md` 2.17 |
| 3 | **Linear / Plane** — issue tracker | *(premise struck — see below)* cross-model search; and a replay refusal with four mutations queued behind it | `homestead.md` · `tenant-authored-queries.md` |
| 4 | **Notion** — collaborative documents | concurrent editing, and per-block sharing, which a ladder cannot express | `permission-sets.md` · `html-over-the-wire.md` |
| 5 | **Chatwoot / Zendesk** — help desk | receiving mail; one person across channels that disagree who a person is | `inbound-integrations.md` · `stored-templates.md` · `chat-surface.md` |
| 6 | **Portal** (codename) — a Kagi-shaped search shell over rented indexes, terminal first | a hedged fan-out (first N of M providers inside a deadline, cancel the rest); a result page that paints while a slow provider is still out; a query that must never be logged; a friend's topic-scoped lens applied to *your* read | `conduit` (per-target policy) · `compliance-from-the-seed.md` · `permission-sets.md` · `FJS-D38` |
| 7 | **Lago / Stripe Billing** — metered invoicing | double-entry, per-row currency, and a rendered document | `declared-semantics.md` § money · `billing.md` |
| 8 | **Vercel / a CI runner** | a cancellation that must interrupt work already in flight; log streaming; secrets at rest | `operational-edge.md` · `chat-surface.md` § Part 1 |
| 9 | **PostHog** — product analytics | a write rate set by strangers' browsers under a key that is public by design; properties a tenant declares, at millions of rows; a query a tenant wrote; two ids that become one person | `analytics-and-warehouse.md` ([`FJS-D248`](../DECISIONS.md#fjs-d248)) · `shipped/tenant-declared-fields.md` · `tenant-authored-queries.md` · `bearer-access.md` · #21 |
| 10 | **Moodle** — course platform | a column with one value per locale, which nothing declares; a stranger's zip served as pages; a quiz attempt alive for two hours across a restart | `lexicon.md` ([`FJS-D12`](../DECISIONS.md#fjs-d12)) · `accessibility.md` · `declared-semantics.md` § 4 · `shipped/untrusted-bytes.md` ([`FJS-D314`](../DECISIONS.md#fjs-d314)) |
| 11 | **Etsy with payouts** — marketplace | one checkout across three tenants; money split, held and clawed back in the seller's currency; an order that must reach a locked phone; geo built for the first time | `declared-semantics.md` § 2 · `ledger.md` · `geo.md` ([`FJS-D315`](../DECISIONS.md#fjs-d315)–`FJS-D327`) · `conduit-connectors.md` row 4 · [`FJS-D38`](../DECISIONS.md#fjs-d38) · #7 |
| 12 | **A status page** — the cheap one | cron precision against a public prerendered surface | — |
| 13 | **JazzHR** — applicant tracking | a record the law says to forget, beside a report that must outlive it; a stranger who owns an application; and a hire that crosses into another app | `compliance-from-the-seed.md` · `bearer-access.md` · `state-machines.md` |
| 14 | **remnant** — a maid.tech fork with a scripture study corpus beside it | read-only reference data that belongs to no tenant and ships with the app; relations keyed on natural keys; search over Greek and Hebrew | `conversion-maid-tech.md` (the CRM half) · `lexicon.md` |
| 15 | **Ghost** — blog / publishing | a write that has to rebuild a prerendered page; a transition that fires at a future instant; a stranger's comment held for moderation | `state-machines.md` · `static-safety.md` · `bearer-access.md` |
| 16 | **ksite** — a legacy-FJS static marketing site, being ported | a site authored in Markdown that names components it never imports; a collection read at build time with no database; a client theme written as colors, not tones | `static-safety.md` · `FJS-D38` · `FJS-D127` |
| 17 | **Vellum** — self-hosted photo library (after Immich) | a 4 GB upload held in memory whole; one upload fanning out into a pipeline of derived files; a backup from a phone that must resume and never send the same bytes twice | `overview.md` 2.7 · `untrusted-bytes.md` · `offline-first-and-release.md` · `bearer-access.md` |
| 18 | **EventMark** — a staffing schedule written as a Markdown file | a text document that is the record while a screen writes back into it; a staff-to-child ratio broken from either side; a reference to a person who may not exist | `kernel-and-projections.md` · [`FJS-D474`](../DECISIONS.md#fjs-d474) · `time-and-recurrence.md` · `FJS-D305` |
| 19 | **Vaultwarden** — a Bitwarden-compatible password vault server | a server that must never read what it stores; an API whose shape a client someone else wrote already fixed; a grant that takes effect after a wait unless refused | `bearer-access.md` · `state-machines.md` · `untrusted-bytes.md` · `third-party-credentials.md` |
| 20 | **Dragonfly** — a JSON grid editor, jsongrid.com taken further, ported from a Svelte 4 app | one document with two writable views, where a cell edit re-serializes the whole text; a chain of derived stores over every row, re-run on every keystroke; identity for rows that have none; three condition languages beside the one `.lite` has | `@frontierjs/ui` `Json.mesa` · `Table.mesa` · `CommandPalette.mesa` · mesa `{#virtual each}` · `toolbelt/json` · `toolbelt/predicate` · #18 |
| 21 | **Transit** — the data layer as a product: intake, normalize, report to screen, PDF and email | foreign data typed by a `.lite` held in a row and built on the fly; a sync cursor across a conduit target; one template to three outputs; a scheduled query run at each recipient's standing | `data-layer-v1.md` · `analytics-and-warehouse.md` · `stored-templates.md` · #9 |
| 22 | **Base44** (built as **Charter**, `fjs-prototypes/charter`) — a prompt-to-app builder: chat in, a running app out, every later message an edit | a schema change on every turn against live rows, approved by the person and never the agent; a model writing `.lite` and `.mesa`, which no training set holds; generated server code one call from `asSystem()`; hundreds of apps on one host | `prompt-to-app.md` · `packages/oracle` · `intent-recognizer.md` · `sandboxes.md` · `agent-surface.md` · `on-page-editing.md` |
| 23 | **Quo** (formerly OpenPhone) — a team phone: one number many people answer, texts and calls in one inbox, on Telnyx | a counterparty's webhook whose signature has no secret; a status moved by somebody else, out of order; a live call whose state the vendor holds; a WebSocket a VENDOR dials | `inbound-integrations.md` ([`FJS-D177`](../DECISIONS.md#fjs-d177)) · `conduit-connectors.md` row 5 · `compliance-from-the-seed.md` · #5 |
| 24 | **ELA** — a live legacy-FJS lawn-care operations app, maid.tech's sibling, being ported | a system of record the app does not own, mirrored and polled; money mirrored rather than originated; a wall-clock day as a key, in a composite foreign key | `conversion-ela.md` · `conversion-maid-tech.md` · #2 · #7 · #21 · #23 |
| 25 | **SSTime** — a live Laravel + Ember time clock, ELA's, being ported | a punch accepted and classified by device and position rather than refused; a PIN on a wall kiosk as the attestation; the employee held by two apps kept in step | `conversion-sstime.md` · #2 · #13 · #23 · #24 |
| 26 | **serpgrid** — local SEO for agencies: a rank grid scanned on a schedule, beside the client's CRM and Google profile | an outbound call that costs money; one agency's Google grant spent by many client tenants; one scan fanned into N vendor tasks that finish out of order; a webhook signed by a JWT checked against published keys | `third-party-credentials.md` · `conduit-batteries.md` · `geo.md` · `bearer-access.md` · #21 · #23 · #24 |
| 27 | **maid.tech** — the live legacy-FJS cleaning-business CRM the trunk came from, 148 accounts, being ported | a role a tenant wrote, read by the gate; a report that is a stored query, stored SQL and stored code on one row; a client who signs in but is not a user; a page a tenant authored, served on a domain the app does not own | `conversion-maid-tech.md` · `tenant-authored-queries.md` · `tenant-declared-fields.md` · `tables-from-the-seed.md` · #14 · #24 |
| 28 | **Darkroom** — a browser photo editor: adjustments, curves, selective color, layers, crop, draw, export, batch, a social-card composer, ported from a React mockup | a bitmap as the record, with undo as thirty PNG snapshots of every layer; a slider at drag rate driving full-resolution pixel work on the main thread; a pointer drag owned twenty-eight times and never on touch; a color that IS the data under Invariant 13; one outbound call from an app with no `api/` | `@frontierjs/ui` `Slider.mesa` · `FileUpload.mesa` · `CommandPalette.mesa` · `static-safety.md` · `third-party-credentials.md` · #20 · #16 |
| 42 | **page-performer** — a WebPageTest-shaped page-load tester: a URL in, headless Chromium, a waterfall, Core Web Vitals and a HAR out; a live Kobami tool, ported | one service call holding a browser for up to a minute, cancelled only by the caller hanging up; a stranger's URL whose subresources and redirects are the browser's requests, past any grader; a multi-MB document as one row; a second headless-Chromium owner beside print-kit, which the deploy image does not see ([`FJS-3113`](../ISSUES_ARCHIVE.md#fjs-3113)) | `print-kit` · `@frontierjs/junction/public-url` (`FJS-681`) · #8 |
| 43 | **Intake** (codename, provisional) — a browser extension that clips a highlighted selection or a picked element with its tab's context, hands it to an AI clarify step, and files the result in 37signals Basecamp as a to-do, card, message or document | the extension surface carrying a product, at first with no `api/` behind it; a clip that must outlive the worker that captured it; a webhook secret in an extension store anyone on the machine can read; a kind decided by a model and never by the capturer; a flow that starts in n8n and is ported to orion | `jetty` · `orion` · `conduit-anthropic` · `conduit-37signals` · `third-party-credentials.md` · #37 · #28 |
| 45 | **Chronicle** — a series writing assistant: chapters reviewed by a model against the author's own story rubric, with live manuscript stats, an outline, and proposed fixes the author accepts | a model's verdict pinned to the revision it read, its quotes checked against that text; a rubric row that is the prompt, the answer's schema and the score; one model call answered by `claude -p` locally and `conduit-anthropic` deployed; a paid answer that must outlive the tab and never be bought twice; a proposed edit merged into text still being typed | `conduit-anthropic` · `oracle` (`checkAnswer`) · `claim-checking.md` · `stored-templates.md` · `conflict-as-data.md` · #22 · #42 · #43 |
| 46 | **Five to Nine** — a one-room escape game: a clockmaker's back room that the mantel clock rewinds from 9 PM to 5, the room at each hour a function of his evening and the player's edits, drawn in Three.js inside Mesa | a WebGL scene owned by a component tree — a renderer claimed through `{@attach}` that must dispose contexts, geometries and textures on unmount, or the page loses its context; a scene graph re-derived from one pure `stateAt(hour, edits)` on every hour switch; a prerendered page whose content is all canvas; an app with a `site/`, a `cli/` and nothing else, no `db/`; a browser drive whose script is computed by a solver, never written | [`FJS-D997`](../DECISIONS.md#fjs-d997) (Haven's scene tree) · `static-safety.md` · #28 · #16 |
| 47 | **Lathe** — a desktop code editor built for simplicity and speed: projects, a tree, tabs, highlighting, find, project search, vim mode and snippets, with a Claude panel beside it; its editor core is written in Mesa and CodeMirror 6 is the yardstick | one keystroke in a 1M-line file allowed one line node and one frame; composition events passing through delegation and a keymap untouched; a file on disk as the record, written by other programs while a buffer is dirty; a 50 MB document with no door but the JSON envelope; a local sidecar that can write any file the person can, reachable from every page in their browser; a frame budget measured in a webview that speaks no CDP; vim's operators and text objects over a buffer that isn't a string; an agent writing the file open in a dirty buffer | [`FJS-D1815`](../DECISIONS.md#fjs-d1815) (the sidecar) · [`FJS-D263`](../DECISIONS.md#fjs-d263) · mesa `{#virtual each}` · `keys.md` · #20 · #28 |
| 48 | **Swatchbook** — a design spec-sheet builder for web designers: brand-feel axes in (playful ↔ serious, accessible ↔ luxury, airy ↔ dense), a reasoned spec of type, spacing, rhythm, restraint and color out (color seeded from the brand's own colors when it has them), previewed on real content and handed to a site builder | a theme as a ROW, compiled at slider rate onto one subtree, against a package whose themes are files; every spec line no token can carry — *a theme ships no selector* asked from outside the package; a derivation whose every output line cites the rule rows that produced it, from sources that disagree; a font catalog no tenant owns, loaded live under CSP; one record rendered as an `@frontierjs/css` theme and three portable formats, and read back in | `@frontierjs/css` (themes, `--density`, `--measure`) · `stored-templates.md` · `conflict-as-data.md` · `bearer-access.md` · #16 · #28 · #45 |
| 49 | **Anvil** (codename, provisional) — a self-hosted git forge after Forgejo: repositories over smart HTTP, a code browser, issues, pull requests with review, and Actions; the forge Basecamp deploys from | a push as a write the database never made, announced once; a gate enforced at a raw route a git client speaks, past the service pipeline; a multi-GB pack streamed through a request body; a review comment anchored to a line a force-push moved; a merge allowed only when a check, an approval and its approver say so; an API shape `tea` and Basecamp's `IGit` already fixed | `packages/basecamp/docs/providers.md` § `git` · `git-deploy.md` · [`FJS-D884`](../DECISIONS.md#fjs-d884) · `inbound-email.md` · `app-peering.md` · `markdown-kit.md` · #8 · #19 · #32 · #37 |
| 50 | **Mechanic generator** (codename gameplay) — prompts for inventing board games: a balanced draw of mechanics by the role each plays (a small core plus structural fills), a theme tied to one mechanic and a hard constraint, with lock and reroll, written up by a model, and a playtest log that grades the draw | a reference catalog no tenant owns, read by every user; weighted tags and a tension table on a many-to-many, queried at slider rate; a model call whose structured result is refused when one of four named parts is missing (the second app on FJS-4171); per-seat playtest rows aggregated into seat win rate and pair outcomes, shown beside the draw and never fed back into it (2.3 = A; FJS-4413, 4430, 4431 fixed); third-party data terms (BGG's no-AI clause) kept out of the seed by a test | `mechanic-generator.md` · #45 · #46 |
| 51 | **Courier** (codename, provisional) — an email client: IMAP accounts synced into Litestone, threaded conversations, full-text search, a reader that renders hostile HTML safely, and compose and send through the account's own submission server | a message with no stable key, addressed by `(folder, UIDVALIDITY, UID)` and moved by the server under the client (the first mail to test `FJS-D2071`'s mirror keyed on the row's own `id`); a poller and a held connection in a plugin's `work()` that must survive a restart and a `UIDVALIDITY` change; write-back queued and replayed against message identity, never a stale UID; threads joined and merged by Message-ID rather than by a subject; sender-controlled HTML shown with no script, no network and no second pass over the sanitizer's output; attachments past a 256 KB request body; a JMAP door the gates read, so the run is graded black-box | `mail-client.md` · `packages/junction/src/mail/smtp.ts` · `conduit-gmail` · `conduit-microsoft` · `HtmlFrame.mesa` · `inbound-email.md` · `client-mailroom.md` · #23 · #40 · #43 |
| 52 | **Keepfall** (codename, provisional) — a daily tower defense the public internet plays: one field and one list of waves a day, the same for everyone, played alone with no account until the keep falls, then a percentile among the day's players and a line to paste | one pure rules module the browser plays and the server re-runs to grade, in two JavaScript engines that must agree bit for bit; a score that is a write the server takes on nobody's word, whose validity costs CPU to decide; a principal with no account allowed one official write a day, declared on the model; a read allowed only to a reader who has written, or once the day is past; a prerendered `site/` island that still plays with its own `api/` stopped; a canvas in Mesa redrawn by a loop a headless drive gets no frames from | `crowd-tower-defense.md` · `bearer-access.md` · `example/api/src/domain/shop/cart-grant.ts` · #38 · #46 · #28 |
| 53 | **Halofall** (named by the owner; trademark check owed) — an original flow-strategy game of orbiting worlds: every world you hold builds ships that wheel around it as a halo, you win by sending fleets and setting standing streams between worlds while the map turns, solo against bots first and two to four people from an invite link later | one integer rules module stepped in lockstep in three JavaScript engines, where Keepfall only re-runs it once; thousands of ships drawn every frame on a phone from a Mesa island; orders relayed over junction's live layer stamped a tick ahead and never simulated on the server; a desync detected by hash and named; a dropped peer rejoining by replaying the order log | `flow-strategy.md` · #52 · #46 · #38 |
| 54 | **Fishfall** (named by the owner 2026-12-15) — a slow strategy game that teaches the commons: five to seven fishing nations share one sea, each sets its catch in secret before a daily deadline, the orders resolve together, and the fish regrow on a curve that collapses when fished too low; treaties, monitoring and sanctions are moves, after Ostrom | a row a player may read only while another of their rows makes it visible, the fog of war declared as a policy and widened by a row the player buys; an order nobody may read, its author's allies included, until a deadline passes, and everybody may after; one caravan job that resolves a turn exactly once, retried or not, with a bot standing in for a seat that sent nothing; a game alive for weeks across deploys and a migration; a turn's mail that is the product, and an order submitted by replying to it | `shipped/permission-sets.md` · `bearer-access.md` · `inbound-email.md` · `time-and-recurrence.md` · #52 · #53 · #15 · #5 |
| 55 | **Dueday** (named by the owner 2026-12-18) — FreshBooks-shaped invoicing for a freelancer, no time tracking: clients, estimates a client accepts from a link, invoices paid by card from a link that needs no account, recurring retainers, reminders that stop when the money arrives | a balance derived from allocations that agrees to the cent across editor, API, PDF and Stripe; a bearer grant per invoice that reads that invoice and nothing else, expires, recovers and dies on void; a number given once inside the send move under concurrent sends; a recurring schedule that catches up after downtime and bills no period twice; mail sent once after the commit | `invoicing.md` · `bearer-access.md` · `time-and-recurrence.md` · thod · #7 · #24 · #35 |

**#29–#40 are Phase 2** — a gap scan, none started, in § Phase 2 below the
entries.

### 1. Calendly — the smallest product that forces a made ruling to get built

The best value on this list, because most of its findings are already argued and
none of them is built.

**Its central object cannot be spelled today.** An availability window is a
recurring **wall-clock** time in the host's zone (*Tuesdays, 09:00–17:00, Europe/
Lisbon*); a booking is an **instant**; the invitee reads both in a third zone.
`FJS-D143` ruled exactly this distinction — the kind is declared by an attribute,
`DateTime` keeps its name, a zoned comparison is a window the framework binds and
never a SQL predicate — and `time-and-recurrence.md` already says the quiet part:
*a subscription renewal, an appointment and a scheduled report are the same
declaration; only one of them is currently expressible, and only in a job file.*
Calendly is that sentence with a product attached, including the DST edges that
make a 02:30 slot exist zero times in spring and twice in autumn.

**It also tests `FJS-D144`'s refusal, which is the interesting part.** The general
RRULE was refused on Temporal's own evidence. Availability is recurring with
exceptions — *weekdays 9–5, not the 24th, half-days in August* — so this exercise
asks whether the refusal holds and something narrower serves, or whether
scheduling is the case that falsifies it. Either answer is worth having, and a
ruling tested by a product is worth more than a ruling tested by an argument.

**And it carries one constraint nothing in the tree names.** *No two bookings on
one calendar may overlap* is uniqueness over a **range**, not over a value.
`@@unique` cannot say it, a `@@check` cannot see another row, and SQLite has no
exclusion constraint — Postgres's `EXCLUDE USING gist` is the thing being missed.
So the correctness of the whole product rests on `db.$lock(key, fn)` plus a
transaction, which exists and has never been load-bearing for anything a user can
double-click. That is the sharpest question here: **is *no overlapping range* a
declaration this framework should own, or is a lock the honest answer?**

Four more it reaches, each already named elsewhere: the invitee is a stranger who
owns a booking and cancels it from a link in an email (`bearer-access.md`, and the
guest-basket shape again); two-way calendar sync is **receiving** as much as
sending, which conduit says it does not do; a public booking page is the
prerender-against-live-data tension on the `site/` surface, where a slot list is
wrong within the minute; and an `.ics` attachment has **zero hits** anywhere in
the tree, which for a scheduling product is the artifact the whole thing is for.

### 2. Connecteam — the one that closes a loop rather than opening a realm

Shifts assigned to people at places, a clock that proves who was where, forms
filled on site. **`example` already owns the far end of that loop and asserts
its input**: `weeklyGross` is `rate * hoursPerWeek`, a contracted constant on the
employment window, and `PayComponentKind.overtime` is an enum value nothing in
the application produces. So the payroll realm is built, gated, driven three
ways — and has never been fed by a measured hour.

Most of the product is schema: `@point` and `toolbelt/geo` are geofencing,
`@@transitions` is timesheet approval, `recursive` is the org chart, `@@sync(append)`
is already exactly a clock event. **What it breaks is time and delivery.**
`time-and-recurrence.md` says the zoned wall-clock column is unbuilt for want of a
caller; this is four callers that disagree at the DST boundary. `FJS-1215` asks
whether *no overlapping range* deserves a declaration; only a product with four
of them — shift/shift, shift/leave, shift/availability, clock/clock — can answer
whether one word carries all four. And it is the first exercise here that is
*wrong* rather than merely lesser when a notification stops at a browser tab,
which is overview 2.17 arriving with a bill attached.

Two questions in `field-workforce.md` have no record anywhere else: **an
anonymous write**, where the gate needs a principal and `onLog` stamps one on
every row, and **an act attested by somebody holding no session**, which is what
a wall tablet taking forty clock-ins a morning is.

### 3. Linear — the discovery exercise, on a premise that has moved

**Struck 2026-09-21, and the rank is now unargued rather than wrong.** This row
was written against *there is a browser engine and no sync engine*, and that
stopped being true: Homestead is built through phase 5 (`IDEAS/homestead.md`),
`@@sync` declares the policy per Model, `packages/sierra/src/resource/pending.js`
owns a mutation that has not reached the server, and `@version`'s 409 is no
longer the only answer — `@@sync(field)` merges per column against the base row
the device read (`FJS-D334`, `FJS-D338`). `example`'s `verify:offline` drives all
of it.

What is left of the exercise is real and smaller: **cross-model search**, since
FTS is per model and `db.user.search()` has no sibling that spans three; saved
views; and a queue nobody is watching, where the open question is not what holds
a mutation but **what happens to the four behind it when the first is refused at
replay** (`FJS-D300` grades one, and says nothing about its successors).
Per-workspace custom fields 4.29 already built and measured.

**Cross-model search, second caller (remnant Q3, 2026-09-28): linear's answer
holds.** linear's PLAN.md Q4 answered it on 2026-09-22: N per-model `search()`
calls, grouped by kind, because bm25 does not compare across indexes. Remnant's
one search box spans `Verse`, `Word` and `Lemma` over 495k rows, and it came
out the same: three calls in one service, with `db.query` refusing a `search`
key by name (FJS-1310's fix, measured). Verses are listed in book order and
lemmas as their own group, 1–8 ms median over HTTP. What the second caller adds
is the easy case linear lacked: the corpus has no row policies, so `search()`
through `$.db` is the whole of it. **The spanning verb is still not owed.**
What the third copy should be priced against is `shipped/cross-model-search.md`
(rewritten 2026-10-13): one shared FTS index across every `@@fts` model, graded
in one query — Q4's *not comparable* was measured on per-model indexes, and one
index is one bm25 scale. Rerun the −0.981/−3.287 measurement on it first.

**linear is on `@@fts` too (2026-10-04).** Its `$raw` + bm25 two-step was
the FJS-1289 workaround and outlived the fix; ⌘K is now three graded
`search()` calls and `$search` answers over the wire. Its row policies, which
remnant lacked, exposed [`FJS-1692`](../ISSUES_ARCHIVE.md#fjs-1692) and
[`FJS-1694`](../ISSUES_ARCHIVE.md#fjs-1694). What remnant did need that linear did not was
a fold on both sides of the index, [`FJS-1466`](../ISSUES.md#fjs-1466), and
adding `@@fts` to a table that already held rows broke every write to it,
[`FJS-1463`](../ISSUES_ARCHIVE.md#fjs-1463).

**Somebody should re-rank this row against what remains** rather than trust the
position it holds, which was earned by a break that is now closed.

### 4. Notion — where the gate ladder stops being enough

A ladder answers *how much authority does this principal have*. A document shared
with three named people answers *which rows*, per row, per person — which is
`permission-sets.md`'s question arriving with a product attached. Concurrent
editing is the other half and it is honestly out of scope for a first pass; the
useful narrower exercise is **a block tree with sharing**, leaving the text
merge alone.

It also forces 4.20's unresolved ruling, because a comment thread and a cursor are
channel payloads that are not records, and a rendered or free-form payload cannot
be filtered per subscriber the way a row can.

A page shared across workspaces is a channel two tenants share (Slack Connect's
shape): one row owned by both, which a single `tenancy { column }` cannot state.

### 5. Help desk — the direct sequel to the chatbot

*Phase 0 done 2026-10-07 in `fjs-prototypes/chatwoot`, whose `PLAN.md` carries
the run.*

Conduit sends and `packages/conduit/CLAUDE.md` states plainly that receiving is
not built. A help desk is mostly receiving: a mail drop, a webhook, a widget, and
the same human across all three under three different identities. `chat-surface.md`
already argues the visitor-facing half and human handoff, so this exercise starts
further along than the others.

### 6. Portal — the shell of a search engine, on top of somebody else's index

**Codename: Portal.** The stressor, and the app if one gets built. Three other
things in this tree already answer to the word — `<mesa:portal>` (a Mesa
primitive), the customer *portal* in `bearer-access.md` (a stranger with a bearer
link), and Basecamp's *Portal service* — so a search for the bare word finds all
four. Say *Portal, the search stressor* where the sentence could be read as any of
the others.

Kagi rents most of what it searches — Google, Bing, Brave, Marginalia, plus two
small indexes of its own — and sells the merge: dedupe, rerank, and a user who
can push a domain up, down or out. The crawler is off-thesis for the same reason
Figma's canvas is, so the stressor is the SHELL: accounts, plans, lenses, bangs,
domain rules, a summarizer over fetched pages, and one hot read path that fans
out to rented providers. A week to a personal engine, a month to one a friend
pays for; the running cost is per-query provider spend, which is the whole reason
Kagi charges.

**V1 is a terminal.** `cli/` is a surface (Invariant 3) and `FJS-D38` says a
`.mesa` file is every interface, so the first build is lynx-shaped: a query, a
numbered result list, a key to open one, a key to push its domain up or down.
That is the terminal backend's first real app rather than a demo, and it puts the
read path under test before a single web page exists. `web/` is the second
surface over the same schema, not the first.

What it breaks, in the order a build meets them:

- **Hedged fan-out.** Ask five providers, take whoever answers inside a
  deadline, cancel the rest, return anyway. Conduit declares a policy per target;
  whether it has any *first N of M* shape is a claim to probe, not one this file
  makes.
- **Progressive results.** The page must paint provider one while provider three
  is still out. A service returns one envelope. Whether partials can stream over
  the WS to a live store is the CI runner's log-streaming question in its
  consumer-facing form, and it is unanswered here.
- **A write that must never be recorded.** Kagi's pitch is zero query logging.
  This framework announces every write and audits it. `compliance-from-the-seed`
  covers *forget later*; this is *never know*, the inverse seam, and it has no
  declaration.
- **Read-time personalization.** Domain rules reshape another system's results
  per user at read time. Not a gate, not a row policy, not a `@`-attribute — a
  transform layer nothing here names.
- **A cache that belongs to no tenant.** The cached result for a query is not
  tenant data. Every cache here assumes it is.

**Trusted sources — the part Kagi does not have.** A friend graph on the account,
and a lens is something a friend can be trusted FOR. Joe knows golf and keeps ten
ranked sites for club reviews; a query of mine for *best golf clubs* sees the
edge and folds his ranking into my results. Bob's cooking lens never touches my
kitchen searches because the trust is on the topic, not the person, and for
cooking the edge points at Rachel. That is:

- A relation between two users of the same app that is neither tenancy nor a
  role — `permission-sets.md`'s question from the other side, where the grant is
  *read my ranking* and it is scoped by a topic the schema did not know in
  advance.
- A read whose result depends on a second principal's data, applied under the
  first principal's gate. `db.$readAs` reads one row as one principal; this
  merges two principals' preferences into one answer and the audit trail must
  say whose.
- Topic matching: *best golf clubs* → Joe's golf lens is a classification, and
  where that runs — a keyword table Joe named, or a model call — decides whether
  the feature is a schema question or an AI battery question. Start with the
  table; the model call is the upgrade, not the v1.

Picturable, gradable (one query, merged results, under a second, a friend's site
in the top ten when the topic matches and absent when it does not), and the
deliverable is filed ids for the five seams above. Ranked below Connecteam because
nothing here forces a made ruling, and above the runner because it reaches the
same streaming seam through a page a person types into.

### 8. CI runner — and the one measured detail worth carrying

Caravan has `cancel(id)`, and `packages/caravan/src/db.ts` says what it does with
precision: it allows cancelling a pending **or** running job, and *a running job
still completes its attempt*. That is right for a queue of ordinary work and it is
not what a build cancel button means. So this exercise names a real question —
**does anything here own interrupting work already in flight**, and if not, is that
Caravan's problem or the app's? Pair it with log streaming, which is
`chat-surface.md` § Part 1 paying for itself a second time, and with secrets at
rest, already named as unowned.

*Re-measured 2026-10-16 (ci-runner, `PLAN.md` 0.3): the first claim is stale.
`cancel()` now aborts a running handler's `ctx.signal` — 1 ms in-process, 288–511 ms
from another instance against `pollInterval` 1000 — but the signal stops at the
handler. A job that spawned `sh -c` keeps its shell and both grandchildren alive
with the row saying `cancelled`; killing the shell alone reparents the grandchildren
to init. Spawned into its own process group and killed as one, a 10-process tree with
a SIGTERM trapper is empty in 2.1 s (`FJS-3081`, the ruling this names; `FJS-3082`,
the `db.ts` comment the paragraph above quotes).*

### 9. PostHog — the write that never stops, and the query the tenant wrote

*Added 2026-10-16. Nothing is built, nothing measured; the rank is the one the
table gave it.* ([PostHog/posthog](https://github.com/PostHog/posthog))

PostHog is product analytics: a snippet on a customer's pages posts events, a
person is stitched from the ids those events carry, and the customer asks
questions of the pile — trends, funnels, retention — and reads a feature flag
back out of it. Every entry above assumes a row is the unit and a person wrote
it. This one assumes neither:

- **A write rate set by strangers' browsers.** Ingest is `POST /e/` from every
  page view on somebody else's site. Lago (#7) measured this tree at about 690
  inserts a second one at a time and about 11,000 a second in batches of 100
  (`fjs-prototypes/lago/PLAN.md` Q7); PostHog's shape is a burst at page-load,
  from thousands of browsers, into one SQLite writer. `FJS-D248` ruled that
  analytical data lives in SQLite; this is the first product to ask it for a
  write rate rather than a query. The question is whether the boundary stays
  the boundary at that rate — the gate, the `@@extensible` rewrite, the audit
  trail — or whether ingest has to go around it, and if so where the bypass is
  declared. A buffered path (a caravan job per batch) against the direct path:
  both are measurable, one thing varying per run.
- **A principal that is a project, and may only append.** The key identifies the
  tenant's project, not a person; it sits in page source by design, so it is
  public; it may write events and read flags and nothing else. `bearer-access.md`
  has a stranger with a link — this is a stranger with a key printed on every
  page. Is that a gate level, a bearer claim with a write-only standing, or a raw
  route? A stolen key floods one tenant with garbage, so a rate per key is the
  app's problem until the framework says otherwise.
- **The properties a tenant declares.** `event.properties` is a JSON blob whose
  keys the customer invents (`$browser`, `plan`, `cart_total`), and the next
  question is always `WHERE properties.plan = 'pro'`. `@@extensible` shipped for
  exactly this (`shipped/tenant-declared-fields.md`): a pool of promoted
  columns, bound at runtime, measured on a `Customer` table. Never on a table
  that grows by millions. Hard version: a property promoted after ten million
  events exist — what the backfill costs, and whether the pool runs out at a
  real project's property count, which is hundreds.
- **A query the tenant wrote.** HogQL is SQL in the tenant's vocabulary, and an
  insight is a saved query re-run on a schedule. `tenant-authored-queries.md` is
  an IDEA whose honest line is that FJS has nothing and neither does anyone
  else. Transform is built and nobody has ever used it
  (`analytics-and-warehouse.md`): `view … @@sql @@materialized
  @@refreshOn([Event])`. A funnel is a window function over one person's
  ordered events (`litestone/docs/window-functions.md`); retention is a
  self-join by cohort week. Can a saved insight be a `view` the TENANT declares
  at runtime, under policy, or is a view the seed's alone? That is #27's
  stored-report question with the SQL half taken seriously.
- **Two people who turn out to be one.** `identify()` says anonymous
  `distinct_id` A is user B, and every event A wrote now belongs to B. Rewrite
  millions of foreign keys, or keep an alias table every query joins through —
  and what the audit trail says about a row whose owner changed after the fact.
  #5's channel-identity question, asked at volume.
- **A flag read before the page paints.** `/decide` answers which flags are on
  for this `distinct_id`, by a consistent hash against a rollout percentage,
  from a page the app does not own, under the public key, at page-load rate. A
  read with no principal and a latency budget. The snippet itself is the
  `widgets/` surface — one IIFE per widget (`sierra/src/widget/`) — and this is
  the first stressor to put a product's SDK on it.
- **Rows that thin with age.** Raw events older than a year are summed into
  daily rollups and dropped, and the rollup must agree with the chart that was
  published before the drop. `forgetting.md` is about a person; this is about
  volume. Shared with #12 Q5 and #39.

**Leave out** session recording (bytes, which are Vellum's, #17), the ClickHouse
half (SQLite is the ruling), surveys, and the warehouse connectors (Transit's,
#21). Autocapture is the snippet's problem and not the server's.

**Gradable** with no UI. A driver posts a million events from ten thousand
distinct ids with fifty properties across twenty fake projects, as fast as the
API accepts them, and the result is the rate at which the gate still ran.
Promote one property afterwards and time it. Define a three-step funnel as a
saved view and compare its answer to hand-written SQL over the same rows. Merge
a thousand anonymous ids into a thousand users; every event answers for its new
owner. `/decide` p99 under the ingest load. Then thin the first month into
rollups and assert the trend did not move.

### 10. Moodle — the course that must be read in two languages

*Added 2026-10-16. Nothing is built, nothing measured; the rank is the one the
table gave it.* ([moodle/moodle](https://github.com/moodle/moodle))

Moodle is a course platform: a teacher authors a course of sections, resources
and activities; students enroll, read, submit and sit quizzes; grades aggregate
into a gradebook. It is also the one product on this list the LAW addresses in
two places at once — it must be accessible, and in most of the world it must
speak the student's language. Three breaks, in order:

- **Content a tenant authors in two languages.** `FJS-D12` ships English and
  holds the i18n seam open with eight constraints; `lexicon.md` splits what is
  left across four owners. Both are about the INTERFACE tier — strings the
  schema derives and strings a `.mesa` file holds. Neither reaches a course
  title a teacher typed in Portuguese and again in English, read by a student
  whose locale picks one. That is Drupal's content tier (constraint 3), and
  `.lite` has no way to say *this column holds one value per locale*. Moodle's
  own answer is `{mlang pt}…{mlang}` markup inside one string, the shape that
  made translation impossible everywhere it was tried. Hard version: a required
  field with the translation missing falls back to the default locale and SAYS
  it fell back; `@@fts` over a localized column finds the Portuguese word; a
  list sorted by title sorts in the reader's collation; and `lang` on `<html>`
  follows the CONTENT, per page, which `accessibility.md` names as sierra's and
  today as *nothing*.
- **A stranger's zip, served as pages.** A SCORM or H5P package is a zip a
  teacher uploads; the server unpacks it and serves its `index.html` with its
  own scripts, and the student's browser runs them. `shipped/untrusted-bytes.md`
  has the type table and `nosniff`; `FJS-D314` makes a stranger's static mount
  answer `attachment`, which is exactly what a SCORM player cannot be.
  `FJS-D345` is the shape of the answer — a pasted page is a stranger's script
  and a port is an origin — so the question is whether a tenant's package gets
  an origin of its own, and who hands it one. Video is the easy half:
  `junction/src/transport/static.ts` already answers range requests, and the
  whole-file read in `file-storage.js` is Vellum's finding (#17), cited rather
  than found again.
- **An attempt that lives for two hours.** A quiz attempt is opened, autosaved
  every thirty seconds, submitted once and graded at submit, with a deadline
  that is *23:59 in the course's zone* (`FJS-D143`'s kind) and a time limit
  that runs from open. `declared-semantics.md` § 4 names this *the noun FJS does
  not have* — a resumable process — with `@@transitions` and caravan as the two
  halves it would be built from. Hard version: the browser is offline for five
  minutes mid-attempt and comes back; the API restarts mid-attempt; two tabs
  hold one attempt; the deadline passes while the student is typing, so the
  last autosave lands, the submit after it is refused, and the grade is of what
  landed. `@version` is the optimistic half.

Then the ordinary stress, cheaper and worth having:

- **A role per course, not per tenant.** A teacher in one course is a student in
  another. `shipped/permission-sets.md` grants `@@capabilities` per membership
  row; this is the first product where one person holds a different set in each
  of fifty workspaces and the dashboard reads across all of them.
- **A gradebook is a tree of weighted means.** Categories nest; a category's
  grade is a weighted aggregate of its children with drop-lowest and
  extra-credit rules; a late submission re-aggregates up the tree. A
  `@derived`, a `view` or a rollup job — #12 Q5's question with recursion in it.
- **A grade released at an instant.** *Hidden until Friday 09:00* is Ghost (#15)
  Q2. Cite it.
- **Accessibility as a legal floor, with no declaration site.** A quiz is a form
  a screen reader must drive end to end, and `accessibility.md` says every rule
  is held by discipline. The hour of ordinary use runs once with a screen
  reader on.

**Leave out** plugins (the ecosystem is Moodle's own problem), forums (#5), the
mobile app (#11, #36), video conferencing, competency frameworks and the
plagiarism hooks.

**Gradable.** A course authored in two locales; a student in each reads it, and
a crawl asserts `lang` on every page matches its body. ADL's public SCORM 1.2
sample uploaded and completed, its runtime calls recorded. Fifty students sit a
twenty-question quiz inside one two-hour window with the API killed once and
the clock aged to the deadline; fifty grades, none from an autosave that
arrived late. One person, teacher in course A and student in course B, opens
both course pages and the dashboard across them.

### 11. Etsy with payouts — one checkout, three shops, three payouts, one phone

*Added 2026-10-16. Nothing is built, nothing measured; the rank is the one the
table gave it.*

`example/` is a shop — products, variants, carts, orders, payments, pickup
points, shipping, tax, a journal — and the `shop` MCP surface drives it. Etsy
is ten thousand shops under one roof with buyers who walk between them, and
that difference is the whole stressor:

- **The shop as a tenant, and a cart across three of them.** `tenancy { strategy
  database }` is a file per tenant and `strategy row` a column
  (`litestone/docs/multi-tenancy.md`). A buyer puts items from three shops in
  one cart and pays once. Under `database` that is one write across three
  files and the marketplace's own; under `row` it is one database where a
  seller's whole standing is per shop — `@@capabilities` per membership
  (`shipped/permission-sets.md`) — and the buyer holds none anywhere. Which
  strategy the seed picks decides whether checkout is a transaction or a saga,
  and nothing has asked that of `tenancy` since it shipped. Hard version: one
  payment, three orders, and one of the three shops suspended between cart and
  pay.
- **Split money.** Fifty dollars paid: the platform's fee, the processor's fee,
  the seller's share, held until the order ships and then paid out — in the
  seller's currency, which is not the buyer's — with a refund a week later
  clawing back a share already paid. `allocate()` is `FJS-D154`'s pure function
  and `billing.md` Phase 3 its first caller; `@money(field: currency)` is open
  in `declared-semantics.md` § 2 and this is the per-row-currency app that
  cannot defer it; `ledger.md` is an IDEA and the held balance is a ledger
  account by any name. Lago (#7) found that a sum over mixed currencies adds
  cents to yen and nothing refuses it (its Q4); here the sum is a seller's
  payout and the refusal has to be the framework's. A payout batch is a conduit
  send to a Connect-shaped processor, reconciled by webhook — `stripe` is a
  connector row, and a payout with a clawback is what no row describes.
- **An order that has to reach a phone.** A seller's reason to open the app is
  *you made a sale*, on a locked phone, within a minute. `conduit-push` (APNs
  and FCM) is row 4 of `conduit-connectors.md` and unbuilt, and a push needs an
  app on the phone to land in: the `mobile/` surface, which `FJS-D38` rules is
  a compiler backend and `mesa-ir.md` § 12 plans as the Lynx native backend
  (`fjs-prototypes/lynx-spike`, phases 1–3 landed). So the phone is two unbuilt
  things in a line. The honest first instrument is the order-paid event
  arriving on a natively rendered seller screen; the push is the second
  measurement. #36 claims the surface for a time tracker; this claims it for a
  notification.
- **Geo, no longer an unknown.** `geo.md` is ruled end to end
  (`FJS-D315`–`FJS-D327`) and none of it is built. *Shops near you*, *local
  pickup within 25 km*, shipping zones by destination: this is the first
  consumer, so the run builds what is ruled and files where a ruling did not
  survive contact — the `@point` declaration, the composite `(lat, lng)` index,
  a distance stated on the request and returned with the row, no map control in
  the kit. The antimeridian is the field's bug class; test on it.
- **A review from a buyer who received the thing.** The gate is a relation path:
  this buyer, this order, status `delivered`, within a hundred days, one review
  per line. `FJS-499`'s one-hop policy paths say how far a gate reaches.
- **A listing is a public page.** Ten thousand shops' listings are SEO pages on
  `site/` with live stock behind them — Ghost (#15) Q1 and statuspage (#12) Q2
  at a row count neither reaches. Cite them; re-measure only if the count
  changes the answer.
- **Search with facets across shops.** `shipped/cross-model-search.md` landed
  2026-10-14; a marketplace is its first run with price range, ships-to and
  category as facets over a million listings. Under `strategy database` that is
  a fan-out through `tenants.query(fn)`, and the question is whether search
  survives it.

**Leave out** marketplace-facilitator sales tax (a jurisdiction table nobody
here can keep right; `TaxRate` is enough for the exercise), Etsy Ads, shop stats
(#9), buyer-to-seller messaging (#5) and the buyer's own phone app.

**Gradable.** Fifty shops seeded in three currencies, ten thousand listings with
a point each. One cart across three shops paid once: three orders, one
suspended shop refused, two payouts due on ship, one refund after payout, every
seller balance to the cent and the journal balanced per currency with a
mixed-currency sum refused by name. A pickup query within 25 km of a point on
the antimeridian. The order-paid event rendered on a native seller screen with
its timestamp against the payment's, and, once `conduit-push` exists, a push
the same. A faceted search over the ten thousand, with the number of shops that
answered.

### 12. Status page — the one that fits in a week

Cron precision (measured-correct and untested under DST), the `site/` prerendered
surface, an incident as `@@transitions`, notification fan-out. Small enough to
finish, and it exercises four realms with no new framework concept. The right
exercise for someone with a week rather than a month.

### 13. JazzHR — the one that has to forget

*Added 2026-09-22, from the pricing page and a read of connectteam. Nothing is
measured yet, and the rank is only where it was appended.*

Jobs, candidates moving through stages, interviews with scorecards, an offer
signed by somebody with no account. **It is not Connecteam's sequel.**
connectteam's schema has no job, candidate, application or offer. The two
products meet at one row: an accepted offer is the `Employee` that connectteam's
HR adds by hand today.

**Most of the product has been argued elsewhere, and that narrows it.** Per-job
custom stages are `tenant-authored-workflows.md`, measured in the linear
stressor. A recruiting team per job is `permission-sets.md`'s question, and that
file is built. Knockout questions are `tenant-authored-queries.md`, and résumé
upload is `untrusted-bytes.md`. The integrations (job boards, LinkedIn, résumé
parsing, calendar sync, eSignature vendors) are what the product charges for,
and they are integration work, not questions about this framework. The
exclusion of *a CRM* below does not cover it, because the part left over is
not a CRM question.

**What it breaks first is forgetting.** An applicant who was not hired is
personal data with a legal expiry date. A hiring product has to delete it and
still answer *how many applied from LinkedIn last quarter, and how long did each
stage take*, the source and timing reports it sells. `compliance-from-the-seed.md`
says no `@pii` or `@retain` exists in the grammar, and its item 3 is *erasure
that actually cascades*. The question nothing else on this list forces is **can
a report outlive the rows it counts**: an aggregate kept as a declaration, a
tombstone, or a row stripped to what the report needs. Every other stressor
here only ever grows its data, so none of them reaches this.

Two more, each with a record:

- **The applicant is a stranger who owns a record.** They apply without an
  account, check their status from an emailed link, and upload documents later.
  That is the portal half of `bearer-access.md`, the half it says is not built.
  `FJS-D344` (*graduating to an account is the app's act*) gets its first
  real caller the day a candidate is hired.
- **An offer is a process, not a field.** Drafted, approved, sent, signed by
  someone holding no session, then the hire. That spans requests and people,
  which is the remainder `state-machines.md` names as unbuilt. The signature is
  connectteam's wall-tablet question again (*an act attested by somebody
  holding no session*), but for a legal document instead of a clock-in.

**The seam worth the most is the handoff.** Run it as its own app beside
connectteam and let an accepted offer create the `User` and `Employee` there.
Then the exercise asks what one FrontierJS app should call to create a principal
in another. No record owns that question yet.

**The agency extension (WootRecruit).** *Added 2026-11-20, from
wootrecruit.com/pricing.* WootRecruit sells the same pipeline as a managed
service to service businesses: account managers run hiring for many client
brands, ads feed a funnel, text and email draw down a prepaid balance, and
each client gets a monthly leads → interviews → hires report per location.
Each of those reopens a scope call the first run settled. **Erasure under
tenancy** comes first: the same person applies to two clients and asks one
of them to forget them, and each client sets its own retention period. Then
comes **a report per tenant that outlives its sweep**, which is Q1 again with a
tenant and a local month end. Then **a send that is paid for before its cost
is known** (reserved at enqueue, settled on the vendor's receipt), and
**a setup fee that depends on history**. Prepaid credit as a balance is
already `ledger.md`'s Lago evidence. A STOP that outlives forgetting is #40.
Indeed itself is integration work and stays out. The steps are jazzhr's
`PLAN.md` Phases 7–11.

### 14. remnant — the half of a real app that maid.tech does not have

*Added 2026-09-23, from a read of `remnant/remnant` (schema at
`db/prisma/schema.prisma`) and its production backups. Nothing is built yet, and
the rank is only where it was appended.*

**Most of it is not a new exercise.** remnant is a mid-2024 fork of maid.tech on
the old `@frontierjs/*` line: Feathers + Prisma + Svelte, with the same
`Account`/`Client`/`Property`/`Board`/`List`/`Card`/`Action` core, the same
`queue.js` action machine, the same stored-Prisma `Report`, the same lead-capture
`embeds/` and the same git-backed `Site`/`Page` CMS. Twenty of its 29 models are
maid.tech's. `conversion-maid-tech.md` has already assessed that core against
this framework, and nothing in remnant changes those answers. Its newest
production backup (2024-06-10) is the same shape at a smaller size: 56 accounts,
21,978 clients (20,212 of them leads), 20,209 cards, 19,943 form responses and
3,393 pages across 26 accounts. Porting the CRM half would re-derive a finished
assessment.

**The stressor is the other nine models.** They are a scripture study corpus:
`Book`, `Verse`, `Word` (one row per original-language word, with
transliteration, gloss and morphology code), `Lemma` (Strong's entries),
`Morpha`, `Translation` (a verse's text in thirteen English versions, one column
each) and `Father`/`FathersOnVerses` (the Ante-Nicene Fathers, cross-referenced
to verses). A `/bible` route reads it with a reader, lemma panel, parallel
translations, search and a history. **No migration creates any of these tables,
and none of them exists in any production backup.** The corpus half was
schema-only, so the questions it asks are unanswered in the original too.

**What it breaks first is data that belongs to nobody.** Every corpus model
carries a required `accountId`. That column is the old app's tenancy hook
demanding a tenant for a row that has none: the Greek New Testament is identical
for every account, read-only, and tens of megabytes. Here, `@@tenant(none)`
spells *belongs to no tenant*. Nothing spells the other half, which is **a
dataset that ships with the application**. It is not seeded like a fixture and
not written by users. It is versioned with the release, and a correction to it is
a data release rather than a migration. `FJS-D164` covers reference data that
changes over time (a row with a validity window). It does not cover reference
data that is published once and replaced whole. Three questions come with it:
does a read-only corpus live in the app's database or beside it as a second
attached file, what refuses a write to it at the Data boundary, and how does
`fli deploy` ship a new version of it.

Two more, both measurable on the first day:

- **Relations keyed on natural keys.** `Word.verseId → Verse.verseId` (a
  `@unique` column, not the id), `Word.strongsTag → Lemma.strongsTag`,
  `FathersOnVerses.chapterRef → Father.chapterRef`. `litestone import --from
  prisma` read all 29 models with no changes and no losses (15 `sti-candidate`
  notes, all on `type` columns). It also passed a contradiction without a note:
  `Morpha.strongsTag` is `@unique`, which makes the relation one-to-one, while
  `Lemma.morphas Morpha[]` declares it one-to-many. Measure whether the parser or
  the client refuses that shape, or whether it is a silent wrong answer.
- **Search over another script.** A reader searches polytonic Greek and pointed
  Hebrew, where a match has to ignore accents, breathings and vowel points, and
  also searches transliteration and English gloss. `@@fts` offers `unicode61`,
  `ascii`, `porter` and `trigram`, and no `remove_diacritics` or
  `tokenchars` argument. Whether `unicode61` folds Greek and Hebrew combining
  marks is unmeasured. Search that spans `Verse`, `Word` and `Lemma` is Linear's
  leftover question (cross-model search) arriving with a second caller.

`Translation`'s thirteen columns (one per version) are the one part that looks
like `lexicon.md`'s territory and is not. They are parallel texts, not
localizations of one string, so a locale mechanism is the wrong answer. Record
that as a cleared suspicion rather than open a row for it.

**Run it as a narrow exercise.** Import the schema, keep the CRM half as
maid.tech's, and build only the corpus and the `/bible` reader. The data is
public (the app has a `tagnt` service, which points at STEPBible's tagged Greek
NT, and Strong's lexicon), so the stressor needs no production copy.

**The data release, measured (remnant Q2, 2026-09-28; `fjs-prototypes/remnant/PLAN.md`
Phase 4).** Corpus v2 is 40 corrected glosses, 3 John 1:14 split in two, and two
verses v1 lost, restored. That is 86 changes, each naming the value it expects to
find. Applied as the system in one transaction it took 42 ms on the full corpus.
930 reads over HTTP during it each saw all of v1 or all of v2. A second run is a
12 ms no-op, and one drifted row refuses the whole release. What ships it is the
app's own `db:migrate` script, `migrate apply && bun db/corpus/release.ts`, because
**`fli deploy` has no data step**: the image's only command before it serves is
`db:migrate && start`, and a swap stops the old container first (read, not run),
so under a deploy the release does not run beside live reads at all. The migration history
cannot hold it. A `.sql` data migration works on a database already holding the
corpus, then fails a fresh one, where the history never created the rows it
corrects, and blocks every migration after it. A `.js` one crashes the CLI
([FJS-1472](../ISSUES_ARCHIVE.md#fjs-1472)), and by design stops `migrate create` for
good ([FJS-1474](../ISSUES_ARCHIVE.md#fjs-1474), which wants a ruling). An `UPDATE` that
moves a natural key commits its orphans ([FJS-1473](../ISSUES_ARCHIVE.md#fjs-1473)).
**`FJS-D164` does not stretch, and no second record is owed.** One question
separates the two: was the old value true in its day? A price that changed was,
so it gets a window, and the consumer names the version. A gloss that was wrong
never was, so it is replaced in place, and the consumer (a study note) names the
row by its natural key. What neither can say is the split: a note on 3 John 1:14
about the greeting that v2 moved to 1:15 is not refused, not dangling and not
re-pointed. It stays on 1:14 and silently means half. Only its author knows which
half it meant, so the release owns recording what split and the app owns telling
the author; nothing enforces it today. The `9` on delete turned out right rather
than a problem: a release that must remove a verse a note names should not
delete it. This is one caller, so a data step in `fli deploy` is not owed yet;
a second app chaining a release into `db:migrate` would be the measurement.

### 15. Ghost — the public half of the status page, taken seriously

*Added 2026-09-27. Nothing is built, nothing measured, and the rank is only where
it was appended.*

**Most of it is the status page (#12) and Notion (#4) at once**, so it earns a slot
only for what neither reaches:

- **A write that must reach a prerendered page.** Publishing a post has to rebuild
  its page, the index, the tag pages, the RSS feed and the sitemap. The `site/`
  surface is prerendered at build time; nothing here names *which* pages a row
  feeds, so the honest answer today is a full rebuild per publish. Measure it at
  1,000 posts.
- **A transition at a future instant.** *Publish at 9am Tuesday* is a
  `draft → scheduled → published` `@@transitions` edge whose trigger is a clock,
  not a caller. Whether that is a Caravan job the app writes by hand or something
  the schema can declare is unruled.
- **A stranger who writes.** Anonymous comments held for moderation: a row with no
  principal, a gate that lets the author see their own pending comment and no one
  else, and a spam refusal before the write lands. `bearer-access.md` is the
  nearest record.
- **A slug that must outlive itself.** Renaming a post keeps the old URL
  answering with a redirect, forever. That is a history table nobody reads except
  the router.

Members-only posts and paid newsletters are Etsy's money question (#11) and add
nothing here; leave them out.

---

### 16. ksite — the static half, from a real client template

*Added 2026-09-28, from a read of `ksite` (v0.5.0). A live
port: ksite is the template every Kobami client marketing site is cut from, and
it is moving onto FJS. Nothing is built yet.*

**What it is.** A markdown-first SSG on the old line: Svelte 5 + Routify 3 +
mdsvex + UnoCSS, prerendered by spank. `site/content/` is the client
(90 `.md` files: `pages/`, `blocks/`, `collections/` of faqs, reviews,
services, team, `menus/`, `settings/site.md` merged into every page, a
`theme.json` + `theme.scss`); `site/src/` is the engine (75 blocks). A page is
mostly `<Hero />` `<Trust />` `<Process />` with no import — the remark
processor resolves each name page-local → `content/blocks/*.md` →
`content/blocks/*.svelte` → `src/blocks/*.svelte`. One server file:
`functions/api/event.js`, a Cloudflare Pages proxy for Plausible. Proof today
is Playwright screenshot baselines per route in `tests/`.

**What it breaks first is authoring, not data.** No schema, no API — the
first FJS app with an empty `db/`, and the question is whether Sierra's
`static` target plus Mesa can hold a site whose author writes Markdown and
never a component:

- **Markdown as a page.** Does a `.md` route with embedded `<Component />`
  belong to Sierra's route table, and who resolves an unimported name — a
  four-level lookup is a resolver, and Invariant 2's lesson is that resolvers
  must agree.
- **Collections without a database.** `content/collections/*` is typed
  content read at build time. Is it a Litestone model over a file driver
  (`jsonl` exists), a Resource with no Service, or neither — and does
  prerender read it the way a live page would.
- **Theme as color tokens.** `theme.json` hands UnoCSS colors;
  Invariant 13 says tone and treatment. Mapping one client's theme onto
  `@frontierjs/css` is the measurement, and the UnoCSS layer is the app's
  opt-in, never the framework's.
- **The edges a static host owns**: `_redirects`, sitemap, `robots.txt`,
  `llms.txt`, JSON-LD, the per-page draft/omit directives
  (`routify:meta omit="production"`), and the analytics proxy — which of these
  Sierra's postbuild/deploy already has and which it lacks.
- **Upgrade story.** ksite ships to clients as a copied framework
  (`fli site:update`, `[ACTION]` lines in its `CHANGELOG.md`). FJS-D33 says a
  config is a dependency, never a copy; a client site is the test of that.

**Gradable** by the baselines it already has: the ported site must match
ksite's own Playwright screenshots route for route. Port in
`fjs-prototypes/ksite`, questions in its `PLAN.md` as below.

---

### 17. Vellum — the only stressor whose first break is bytes

*Added 2026-09-29. Nothing is built; the rank is only where it was appended, and
it would sit nearer #5.* ([immich-app/immich](https://github.com/immich-app/immich))

Every other entry breaks on a row. This one breaks on the file the row points
at:

- **An upload larger than the process.** `readValue` in
  `packages/litestone/src/plugins/file.js` turns every `File` or `Blob` into
  one `Uint8Array` through `arrayBuffer()` before the provider sees it, so a
  4 GB phone video is 4 GB of heap per concurrent upload. Nothing streams to
  the provider, and there is no chunked or resumable upload. A phone on a
  train needs both.
- **One write, many derived files.** Each asset produces a thumbnail, a
  preview, a transcode for video, and its EXIF read into columns. That is
  `overview.md` 2.7 (media processing, still `idea`) with a product attached.
  It asks Caravan for a pipeline of dependent jobs per row, a retry of one
  stage without the others, and a rerun over the whole library when the
  thumbnail size changes — which looks like a backfill (`FJS-D157`) but is a
  cursor over files, not over one table.
- **Identity by content.** The phone sends a checksum, and the server answers
  *already have it* before a byte moves. `file.js` computes no hash, and
  nothing in `.lite` declares that two rows with the same bytes are the same
  asset.
- **Sync from a device.** The app's whole job is *send what the server lacks*,
  which is `offline-first-and-release.md` (all absent) and `FJS-D38` (Mesa on
  a phone), reached from the least forgiving direction: the device is the
  source of truth and the server catches up.
- **A share link with a password and an expiry.** An album a stranger opens
  from a URL is `bearer-access.md`, and a partner who sees your whole library
  is Notion's per-object sharing (#4) from a second product.
- **A timestamp with no zone.** EXIF `DateTimeOriginal` is wall-clock, and its
  offset field is often missing. That is an instant nobody can place —
  `FJS-D143` from a direction Calendly never reached, because Calendly always
  knows the zone.

**Cleared before starting:** seeking in a video needs byte ranges, and
`packages/junction/src/transport/static.ts` already serves them (`serveRange`)
for the local provider.

**Leave out the machine-learning half** — smart search, face clustering, the
Python service. It stresses a runtime this framework does not claim, and the
vector column it would feed is already built (`FJS-D328`). If a later phase
wants it, the model is an attached service (`FJS-D158`) and only the seam is
graded.

**Gradable** from a phone, or from a script that acts like one: back up 10,000
photos and a few multi-gigabyte videos, cut the connection halfway through,
resume, and assert that no asset was stored twice, every derived file exists,
and the API's memory stayed flat throughout.

---

### 18. EventMark — a schedule whose record is a text file

*Added 2026-09-29, from a read of `EventMark.jsx`: one React file, a port of an
earlier Svelte prototype (Schedown). Phase 0 is done in `fjs-prototypes/eventmark`,
whose `PLAN.md` carries the run and the measurements on the original (M1–M3).
**The record shape is ruled: rows, with the text a projection that writes back
through an import (Q1 = B, 2026-10-13).** The rank only reflects when it was
appended, and most of its surface is Connecteam's (#2).*

**What it is.** A Markdown-flavored DSL. YAML frontmatter declares `people`,
`attendees` and `locations` by key. Then `# Monday, 8/25` is a day,
`## Location: gym` an event, `@time`, `@ratio 1:4` and `@attendees liam, nora`
annotate it, `### Shift 1 (09:00-12:00)` is a shift, and `- sam` a person on it.
A day/week/month screen drags people from a roster onto shifts, and **every drag
re-serializes the whole document** into the editor beside it. Two samples ship
with it: a volunteer drive, and a daycare whose rooms carry staff-to-child ratios.

Shifts, people and places are #2's questions and are not re-run here. It earns a
slot for these:

- **The text is the record and the screen writes back into it.** A drag
  re-serializes only what was parsed. An unrecognized line inside a day survives
  as notes; YAML comments, unknown frontmatter keys and stray lines outside a day
  are lost. **A heading the parser cannot match is worse than lost:** it becomes
  note text and the people under it join the PREVIOUS shift, so one typo assigns
  someone to a shift and the next drag writes it down (PLAN M1–M3). In FJS the record is a row, which leaves three shapes: a `Schedule`
  with one text column, where the gate, validation and audit see a blob; a model
  tree `Schedule → Day → Event → Shift → Assignment` with the document as an
  export, where hand-editing the text becomes an import that diffs against rows;
  or both, which is two origins. `PHILOSOPHY.md` § III says *everything is a
  projection*. **Is a text file a projection of rows that may write back?**
  ksite (#16) reads Markdown at build time and never writes it, so this is the
  reverse direction. `kernel-and-projections.md` is the nearest record.
- **A constraint over a count, broken from either side.** `@ratio 1:4` compares
  one shift's staff to the room's enrollment. The prototype shows it as a badge.
  In a licensed daycare, a room below ratio is a violation someone has to answer
  for, and two different writes cause it: removing an adult from a shift, or
  enrolling a ninth toddler. `@@check` cannot see another row, and `@@exclude`
  (`FJS-D474`) is about overlap, not counts. Whether this is a declaration, a
  refusal on both writes, or a validation `warn` is unruled. That is the sharpest
  question here, and it needs no screen.
- **A double-booking the prototype does not see.** In the outreach sample, `kris`
  is on the gym's Shift 1 (09:00–12:00) and on the pool's Morning Outreach
  (09:00–10:30) on the same day. That makes it a caller for `@@exclude(person, …)`,
  whose write path, `FJS-1528`, closed on 2026-09-29. The daycare sample has `mr_theo`
  ending one room at 12:00 and starting the other at 12:00, which tests the
  half-open boundary. Its ranges are wall-clock strings hung on a free-text day
  label.
- **A reference that may dangle.** `- sam` names a frontmatter key, and an
  unknown key is accepted and shown raw. `addPerson` mints the key from the
  display name, unique only within one schedule. So this is a natural key scoped
  to a parent, and a relation whose target may not exist yet, which is the
  opposite of a foreign key. remnant (#14) has natural keys but never a dangling
  one.
- **A date nobody wrote down.** A day is a label. It is resolved best-effort,
  with the year borrowed from `start_date`, and one it cannot read falls out of
  the month grid. The outreach sample has `Monday, 8/25` and `Tues, 8/25`: two
  days on one date (the 26th was the Tuesday), and nothing notices. The times
  have no zone by design, because a schedule is one site. That is `FJS-D143`
  with the zone authored as absent. Vellum's (#17) zone is merely missing.
- **Drag from a roster that keeps its item.** `packages/ui/dnd.js`'s `dndzone`
  moves an item between flow lists: a drop finalizes the origin too. Its header
  says flex-wrap layouts are not built. Both chip rows here are flex-wrap, and
  the roster copies rather than moves. The typed zones, where staff land on a
  shift and children in a room, are what `type` already partitions.
- **A whole app in the tab.** The prototype has no server, just local state and
  a clipboard. `FJS-D305` puts Litestone in a browser worker over OPFS. This is
  the smallest product whose Data realm might never leave the tab, with the
  Markdown file as its export. It mirrors ksite's empty `db/` with an empty
  `api/`.

**Leave out** the hand-rolled YAML subset (use a real parser), and the
role-to-Tailwind-color map, which is ksite's theme question (#16) again.

**Gradable** from the two samples as fixtures, driven in a browser:
`parse(serialize(doc))` is identity, a hand-typed comment survives a drag or
its loss is refused out loud, and an import refuses a heading it cannot place
rather than moving its people onto another shift. `kris`'s overlap is refused. `mr_theo`'s adjacent
shifts are not. Dropping the toddler room to one adult flips it under ratio, and
so does enrolling the ninth child. `Tues, 8/25` is flagged.

---

### 19. Vaultwarden — the server that is not allowed to know

*Added 2026-09-29. Nothing is built; the rank is only where it was appended.*
([dani-garcia/vaultwarden](https://github.com/dani-garcia/vaultwarden))

Vaultwarden is a small reimplementation of the Bitwarden server, and SQLite is its
default. Every other entry assumes the server can read its own rows. This one
assumes it cannot:

- **Ciphertext the server cannot open.** Every name, username, password, note and
  TOTP secret arrives already encrypted as an `EncString` (`2.<iv>|<ct>|<mac>`),
  under a key the server never holds. `@encrypted` is the opposite arrangement:
  Litestone holds the key and decrypts on read. So a vault item is a row whose
  fields are opaque strings to every gate, validator, search and audit entry.
  Invariant 7's redaction has nothing to redact. Two questions follow. Can `.lite`
  declare *client-sealed*, as distinct from *server-encrypted*, and have the
  framework refuse to index, sort or `@@fts` it? And what is left for a gate to
  decide once it can only read the envelope: owner, folder, org, revision date?
- **An API someone else already specified.** The clients are Bitwarden's: the
  browser extension, the phone apps, the CLI. They expect `/identity/connect/token`
  with an OAuth2 password grant, `/api/sync` returning the whole vault in one
  shape, and their own error JSON. None of it is Junction's result envelope
  (Invariant 4), `$`-directives (Invariant 10) or the `/auth/*` routes. Either the
  whole surface is raw routes, which leaves services with nothing to do, or a
  service can declare that it speaks another protocol's wire format. **Is a
  foreign wire format a transport, a plugin, or out of scope?** Nothing else on
  this list asks it, because every other stressor owns its client.
- **Login where the server never sees the password.** `prelogin` returns the
  user's KDF parameters (PBKDF2 or Argon2id, with an iteration count), the client
  derives a master key, and the server receives only a hash of a hash. That hash
  goes through `auth`'s own hash, and the second factor is TOTP, which
  `packages/auth/totp.ts` already has. Passkeys are still open in `auth`'s
  `PROJECT_STATE.md`. So the stress here is per-user KDF settings on the user
  model and a login that is not `/auth/login`. The crypto is not the hard part.
- **A membership that is not usable until a second client acts.** An org's
  symmetric key is wrapped once per member with that member's public key. A new
  member is *invited*, then *accepted*, then *confirmed*. Confirmation happens
  when an admin's client, not the server, wraps the org key for them. That is
  `@@transitions` where one step needs something only a client can produce and
  the server can only check it arrived. Collections then give per-item sharing
  inside an org, which is Notion's (#4) ladder question again, from a vault.
- **Rotation is one write that must name everything.** Rotating the account key
  re-encrypts every cipher, folder and send on the client and posts them in one
  request. The server must replace all of them atomically and **refuse the
  request if any cipher is missing**, or the vault ends up half under a key
  nobody has. No shape here declares that a batch must cover a set completely.
- **A grant that takes effect unless refused.** Emergency access gives a trusted
  contact the vault after N days of waiting, unless the grantor rejects it in
  that time. That is Ghost's (#15) future-instant transition, with the default
  inverted: silence approves.
- **A share that counts its own opens.** A Send is a link with an expiry, a
  deletion date, an optional password and a maximum access count. The count
  means every open is a write, and the last one must be refused under
  concurrency. That is `bearer-access.md` with a budget attached.
- **The server fetches a URL a user chose.** The icon service fetches favicons
  for whatever domains the vault names, and it has to refuse private and
  link-local addresses, because otherwise it is an SSRF probe into the host's
  network. Conduit's targets are declared; this one is typed into a form.
  `untrusted-bytes.md` covers the bytes but not the fetch.
- **Sync is a push over someone else's socket.** Clients subscribe to
  `/notifications/hub` using SignalR framing, sometimes MessagePack. Junction's
  channels have their own protocol, so this is the foreign-wire question again,
  on WebSocket.

**Leave out** the admin panel, which is `sysadmin-console.md`'s, and SSO, which is
`third-party-credentials.md`'s. Also leave out MySQL and Postgres: Vaultwarden
supports them, and Litestone does not claim them.

**Gradable** with the real clients and no custom UI. Point the official Bitwarden
CLI (`bw config server …`) at the app and script this: register, log in with
TOTP, create 1,000 items, sync from a second session, share one into an org and
confirm a second member, rotate the key, and assert every item still decrypts. A
rotation with one cipher missing is refused and changes nothing. A Send with
`maxAccessCount: 1` opens exactly once under ten concurrent requests. An icon
request for `169.254.169.254` is refused. The database file is grepped for a
known plaintext password and it is not there.

---

### 20. Dragonfly — the first stressor whose first break is the UI realm

*Added 2026-10-01, from a read of `json.maverickmade.tech` (codename
jsonfire): a Svelte 4 app, about 3,700 lines across seven components and six
stores, plus a 3,061-line `App-single.svelte` it was split out of. Three commits,
February 2026. `fjs-prototypes/dragonfly/dragonfly-json-editor.jsx` is a React
copy of its `Editor.svelte` and nothing more. Nothing is built. The rank only
reflects when it was appended.*

**What it is.** jsongrid.com taken further. A JSON array is typed on the left
and shown as a grid on the right, and both sides edit it. A nested object or
array in a cell opens in place as a key/value table, or as a sub-grid when it
is an array of objects. Around that sits a lot of tooling:

- sort, a global search, and a per-column filter written in a small DSL
  (`>N`, `N..M`, `^start`, `/re/`, `[a,b]`, `!` negates);
- frozen, hidden, resized and drag-reordered columns, and a stats row;
- conditional formatting rules, an inferred per-column schema with violations
  highlighted, and a flatten that works as a view or as a rewrite;
- row selection with bulk delete, duplicate, export and set-value;
- a user-written JS transform over the rows, find and replace, and a command
  palette;
- sessions in `localStorage`, and the whole state shareable as a base64 `#s=`
  URL.

Every other stressor breaks in Data or API first. This one has an empty `db/`
and an empty `api/`, so everything it tests is Mesa's runtime and
`@frontierjs/ui`. That is why it earns a slot. It is not the IDE that *Not on
this list* rules out: it is DOM, a table and a text box, which is the runtime
this framework claims. The kit already has many of its parts:

- `Json.mesa`: tree and raw modes, diff, search, edit, undo, and a
  `role="treegrid"` keyboard;
- `JsonInput.mesa`'s buffer rule;
- `Table.mesa`, `CommandPalette.mesa`, and `{#virtual each}`;
- `toolbelt/json`, `toolbelt/glow` (the same lineage as its `glow.js`), and
  `toolbelt/search`.

The question is whether those parts make this app, or whether it has to be
built beside them.

- **The text is the record, and a cell edit rewrites all of it.** `jsonText` is
  the source and `parsed` is derived from it. A cell edit goes the other way
  through `syncToText()`, which re-serializes the whole document at two-space
  indent. A condensed document comes back pretty-printed. **Every row's keys are
  also reordered to the column order**, so one edit changes every line of the
  file. Splicing the text at the cell's source range instead needs a parser
  that reports positions. `toolbelt/json`'s `tryParse` reports an error
  position, never a value's range. **Is the text a projection of the document,
  or the record?** That is EventMark's question (#18), asked at keystroke rate.
- **Two history policies on one stack.** A keystroke in the text pushes a
  snapshot after 600 ms of quiet. A keystroke in a cell calls `updateCell` on
  `input`, which re-serializes and pushes at once, so typing `Austin` into a
  cell is six undo steps. The stack holds texts. `Json.mesa`'s holds documents
  compared by value. Which one owns ⌘Z when both views are open?
- **A derived graph over the whole document, re-run on every keystroke.** One
  keystroke in the text re-parses it, re-merges the key set, and re-highlights
  all of it into `{@html}`. It then walks this chain: `parsed` → `sortedRows` →
  `visibleRows` → `gridRows` → `txRows` → `schemaViolations` →
  `schemaViolationMap` → `violationCount`, with `colStats` and `cfStyles` off
  `txRows`. Each stage is O(rows × columns), and `txRows` is set from a
  module-level `subscribe` rather than derived. The nested editors deep-clone
  the whole document per keystroke (`JSON.parse(JSON.stringify($p))`), so every
  row gets a new identity. The grid is an index-keyed `{#each}` with no
  windowing. **This is the measurement Mesa's signals exist for.** Does a
  cell edit in a 10,000-row document touch one row's DOM, and does a keystroke
  in the text re-derive only what changed? Copy-on-write through `setIn` shares
  untouched rows, and a `MutationObserver` can count the rest.
- **Identity for rows that have none.** Selection, open cells
  (`expandedKeys`, `${ri}::${col}`), raw-edit buffers, formatting and violation
  maps are all keyed by array index. Deleting row 0 moves every open cell and
  every selected row onto its neighbor. Sort and filter carry the index along
  correctly, but insert and delete do not. FJS rows have a primary key. The
  question is what keys a list whose data has no id, and `eachDefaultKey` is
  the index.
- **A second condition language, three times.** The column-filter DSL,
  conditional formatting (which reuses it) and the inferred schema
  (`string`/`number`/`boolean`, `required`) are each a way of saying *which
  values are acceptable*. FJS already has two owners for that:
  `toolbelt/predicate` is the `.lite` expression grammar (`FJS-D271`, *one
  grammar*), and `toolbelt/query` owns what a filter value means
  (Invariant 10). The port either spells these in that grammar or is the case
  for a terse column dialect that compiles to it. *Infer schema from data* is
  also `litestone import`'s problem on a JSON array, and its answer could be a
  `.lite` model.
- **Views that are writes, and writes that are views.** Sort is view-only and
  keeps the source index. Flatten has both forms: `viewFlat` changes the view,
  and `toggleFlatten` rewrites the document while holding the original aside.
  The JS transform is view-only, but bulk set-value writes, and it accepts an
  arrow function that is `new Function`'d. The kit has no move operation
  (`Json.mesa` says so), and column drag-reorder is a write here. Each gesture
  needs a stated side.
- **A share link runs code it carries.** `captureState()` puts `transformCode`
  and `transformActive` in the `#s=` hash. `initFromUrl()` → `applyState()` →
  `applyTransform()` then compiles and runs it as soon as the page opens. So a
  link someone sends you runs their JavaScript in your session. That is an
  app bug and needs no ruling. The FJS-side question is narrower: what does a
  static Sierra page do with state that arrives in a URL, and is a transform a
  thing that may arrive that way at all (`static-safety.md`).
- **Colors where tones belong.** `CF_PRESETS` and the schema highlights are
  hex pairs, and conditional formatting gives people a color picker.
  Invariant 13 says a tone and a treatment. Is a user-chosen highlight a
  tone, or the one place a literal color is the data? This is ksite's theme
  question (#16) with the user as the author.

**Leave out** the React file, which is one component of this app. Leave out
the Tauri wiring as well: `@tauri-apps/*` is in `package.json` but there is no
`src-tauri/`. A desktop build would be FJS's `desktop/` surface, and it is a
later question. Leave out persistence beyond what exists: if sessions move off
`localStorage`, that is `FJS-D305`'s Litestone in a worker over OPFS, the same
whole-app-in-the-tab shape as #18.

**Gradable** in a browser, against the app's own three-row sample, a generated
10,000 × 20 array, and a document nested four levels deep:

- A cell edit changes only that row's lines in the text, and a
  `MutationObserver` sees one row change in the grid.
- Typing a word into a cell is one undo step.
- Text that does not parse leaves the grid on the last good document and
  reports the error's line.
- Deleting row 0 leaves the open cells and the selection on the same records.
- One keystroke in the 5 MB fixture stays inside a frame.
- The ported filter `>80` and the `.lite` expression `score > 80` select the
  same rows.
- A shared link carrying a transform does not run it until the person
  viewing it asks.

Port in `fjs-prototypes/dragonfly`, with questions in its `PLAN.md`, as below.

### 21. Transit — the data layer, built as a product

*Added 2026-10-03. The feature list, with the owner's V1 verdicts on every row,
is `data-layer-v1.md`; this entry does not repeat it. Nothing is built. The rank
only reflects when it was appended.*

**What it is.** Pull data in from outside, normalize it, and report on it with
`.mesa` templates — on screen, as a PDF, or emailed on a schedule, each
recipient's copy at that recipient's own standing. Evidence's report-as-a-file
plus Metabase's subscriptions, with the gate running through every stage.

**What it breaks first.** Every other stressor's data starts inside the app.
Transit's starts outside, so it breaks at the boundary nothing owns yet: a
source's `.lite` held in a row and built into a database on the fly, a
cursor and pagination across a conduit target, the rejects table where
coercion fails. Then the render path: one template to three outputs, and a
headless Chromium that must stay severable. Then the send: a query run under
`app.runAs` per recipient, which no scheduled job has done before.

**Not PostHog (#9).** That one breaks on write rate and a query a tenant wrote;
Transit breaks on intake, render and send. They share
`analytics-and-warehouse.md` and nothing else.

**Where this one departs from the list's rule.** The rule says a half-built
product is not kept in the tree. Transit is not: its code stays in
`fjs-prototypes/transit` and is never committed here, and every fix it needs
lands in FJS. After V1, the likely next step is a rig, as `orion` is
for automations, built into `example` and `basecamp`. That rig is the design
record, not a copy of the product.

Build in `fjs-prototypes/transit`, with questions in its `PLAN.md`, as below.

### 22. Base44 — the thesis as a stressor

*Added 2026-10-06. The prior art, the field's failure record and the feature
table are `prompt-to-app.md`; this entry does not repeat them. Phase 0 done
2026-10-06 in `fjs-prototypes/charter` (named `base44` until 2026-10-10), whose
`PLAN.md` carries the run.*

**What it is.** A thin builder: a prompt goes to the Claude API, a
`db/schema.lite` and its resources come back, and the loop runs parse, `fli
check` and a drive until green, then takes the next message as an edit to the
running app.

**What it breaks first.** Every other stressor is a product a person writes
here. This one is a product a MODEL writes here, so it grades the claim that
one seed file is a better target for generation than a React app over a document
store. Every builder in the field ships with the same model, which is why the
substrate under it is the only part worth comparing.

**What would make it ours is oracle.** The field goes from prompt straight to
code, with every app making up its own nouns. Oracle's catalog settles the nouns
first and an emitter writes the `.lite`, so the model never authors the schema
freehand. The builder is oracle with the loop closed, and oracle's deferral is
lifted (`FJS-D600`).

Build in `fjs-prototypes/`, under the rule #21 set: its fixes land in FJS and
its code never does.

### 23. Quo — the carrier is the other half of the conversation

*Added 2026-10-06. Phase 0 done the same day in `fjs-prototypes/quo`, whose
`PLAN.md` carries the run.*

**What it is.** Quo's product (a shared business number, one inbox of texts and
calls, contacts, automation) built on Telnyx's network. The team using this
framework runs on Quo today, and Quo's own API automates around the inbox but
cannot drive a live call. So the carrier is Telnyx, and the connector between
the two is the instrument: `conduit-connectors.md` row 5 written as a
`conduit-telnyx` that lives in the app (`FJS-D153`).

**What it breaks first is receiving.** `FJS-D177` ruled that conduit owns a
counterparty's webhook, and the mechanism is unbuilt. Every other stressor
treats a webhook as an afterthought. Here nearly everything arrives as one: a
text, a delivery receipt, every step of a call. Telnyx signs with **Ed25519 and
a public key**, so the receiver holds no secret at all. Quo's legacy scheme
signs a **re-serialized** body rather than the raw bytes. With Stripe, that is
three dialects to grade the receiver record against before anyone builds it.

**Then a state somebody else moves.** A receipt arrives out of order and must
be dropped rather than refused, which `@@transitions` cannot say. A receipt can
also beat the send's own response and must wait for its row to exist. A call is
a state machine whose position the vendor carries back in `client_state`. And
an AI voice agent needs the vendor's media stream: a WebSocket the carrier
dials, which conduit's FJS-to-FJS socket and junction's browser `/ws` both say
is not theirs.

Built under the rule #21 set: its fixes land in FJS and its code never does.

### 24. ELA — the predictions, asked of real rows

*Added 2026-10-07. A live port, in `fjs-prototypes/ela`; nothing is built yet.
The reading is `conversion-ela.md`.*

**Why it is a stressor and not only a conversion.** ELA shares maid.tech's
trunk, but its half of the product is the half #2, #7 and #23 were invented to
test: crews and a day that recurs, invoices and payments, Telnyx texting. Here
those are 66k jobs, 36k crew-member days and 4k invoices of production data,
so a prediction in those rows is graded against rows rather than imagined
ones.

**What it breaks first is ownership of the truth.** The CRM of record is
Service Autopilot. ELA mirrors it by `externalId`, polls it (282k `get`
actions), and keeps 2.2 GB of raw import payloads in a table. Whether a
mirrored table is a model or a cache, and where a sync's raw bytes belong, is
the question #21 Transit asks with a made-up source.

Built under the rule #21 set, and the Telnyx connector comes from #23 rather
than being written twice.

### 25. SSTime — Connecteam, asked of real rows

*Added 2026-10-08. A live port of a Laravel 6 + Ember 2.17 time clock, in
`fjs-prototypes/sstime`, which merges into #24 later. The reading and the
gameplan are `conversion-sstime.md`.*

**Why it is a stressor and not only a conversion.** #2 answered its seven
questions against imagined rows. SSTime is the product those questions were
imagined from, built by somebody else years earlier. It has 42k punches, 39 wall
kiosks taking PINs, a geofence, and an approval queue, so every connectteam
answer can now be checked against rows.

**What it breaks first is a write that is accepted and judged.** A punch from an
untrusted device or the wrong place is not refused. It is stored as
`unauthorized` and counted separately. The verdict comes from request context
that is not the principal. Second is the seam with #24: ELA and SSTime each hold
the employee and keep each other in step. That makes it the first real caller
of #13's question about one app creating a principal in another.

### 26. serpgrid — the bill arrives with every send

*Added 2026-10-09. A mockup (Hono, SQLite, a React prototype) is in
`fjs-prototypes/serpgrid/mockup`; nothing is built on FJS. The V1, its
connectors and its questions are that folder's `PLAN.md`.*

**What it is.** A geo-grid rank tracker in the shape of Local Falcon, with
the agency's CRM and each client's Google Business Profile in the same app.
No product found on 2026-10-09 does all three in one place. GoHighLevel comes
closest by renting Search Atlas's heatmaps, at 1,000 grid points a month. The
CRM half is maid.tech's and is reused, so the run spends itself on the half no
stressor has touched.

**What it breaks first is spend.** Every DataForSEO send costs money, and the
vendor reports the cost in its answer. Estimating before a send, capping it
per tenant and reconciling it afterwards have no owner. The per-target rate
limiter in `conduit-batteries.md` is parked until an app asks, and this app is
asking. Next comes **one agency's Google grant, spent by every client tenant
the agency serves**. That is leg three of `third-party-credentials.md`: a
resolver with no principal, a token with no expiry, and no OAuth target. Then
**one scan fanned into N vendor tasks** that come back partly failed, by
callback or poll, with progress shown live on a map.

Built under the rule #21 set: its fixes land in FJS and its code never does.

### 27. maid.tech — the trunk itself, asked of 148 tenants

*Added 2026-10-09. A live port, in `fjs-prototypes/maidtech`; Phase 0 done
(scaffold, import, the questions ranked), nothing ported. The reading is
`conversion-maid-tech.md`; the plan is that folder's `PLAN.md`.*

**Why it is a stressor and not only a conversion.** #14, #24 and #25 are all
forks or siblings of this app, and each ported the half maid.tech does not
have. What is left is the trunk: the CRM, the kanban, the forms, the sites
CMS, the stored reports and the client portal, on the only reference with a
REAL tenant count. ELA is four accounts with one live; this is 148, with
production data, so every multi-tenant claim in the tree is graded on rows
for the first time.

**What it breaks first is the tenant as an author.** One account wrote a
role as a route-glob matrix; 92 wrote their own dropdown lists; 3 declared
columns; 22 stored a query, 13 stored JavaScript, 100 stored a website. Each
has an owner in the tree except the stored code, and `tenant-authored-queries.md`
argues the right owner is a refusal. The port's hardest question is whether
the refusal can be built without losing the report. Second is **a stranger
with a standing**: a client who signs into a portal and is a `Contact`, not a
`User` — `overview.md` 4.35, which no run has built.

Built under the rule #21 set, and the answers #14 and #24 already paid for
(the `$:` shapes, the `$include` refusal, the data move, the widgets) are
reused by citation rather than re-derived.

### 28. Darkroom — the UI realm again, with a canvas in the middle

*Added 2026-10-09, from a read of `fjs-prototypes/darkroom/mockup/darkroom
(1).jsx`: a browser photo editor as one React component, 5,761 lines, about 190
pieces of state and 59 refs, with no shell of its own. Phase 0's scaffold is done
in `fjs-prototypes/darkroom`; `PLAN.md` there carries the run. The rank only
reflects when it was appended.*

**What it is.** A photo is dropped in and never leaves the tab. Around it:
ten adjustment sliders, curves and levels with a drag editor, per-hue
selective color, presets, a histogram, show-original and a split overlay;
layers with blend modes; crop with handles and straighten, rotate, flip,
resize; a pen and shapes tool, a border, a magic-wand background remover;
export with a size scan, a smart compressor and a PNG quantizer; a batch
queue with a rename pattern; palette extraction; a social-card composer and a
before/after composer; a website capture through a third party; five themes;
a command palette and keyboard shortcuts; a share link that carries the
picture in the URL.

**Why it is on the list when Figma is not.** *Not on this list* rules out
canvas rendering, and that holds: the pixel pipeline here is about 300 lines
of loops that port as plain functions and are not graded. The other 5,400
lines are DOM, controls, files, keys, drags and history, which is the runtime
this framework claims, and the canvas is what makes them hard — it is an
imperative sink a declarative runtime has to drive, and the thing undo has to
put back is a bitmap. #20 asked Mesa to re-derive a grid from a text; this
asks it to decide when 24 million pixels get recomputed, on which thread, and
what one ⌘Z costs.

- **The record is the pixel buffer, and undo copies it.** Adjustments are
  non-destructive and applied at composite; crop, resize, draw and the wand
  write into the layer canvas. Undo bridges the two by serializing every layer
  to a PNG data URL 600 ms after any change, thirty deep. Lightroom's answer
  is an original that is never written and a develop history where crop is a
  parameter. #20's Q1 with a bitmap in place of the text; nothing in the kit
  owns an undo stack.
- **A slider tick re-renders everything and recomputes everything.** One
  component, so any state change re-renders all of it; the pixel work is
  behind one effect whose dependencies include the active tab, so changing
  tabs re-composites a 24 MP image to show the same pixels. Three
  `getImageData` passes at full resolution on the main thread per tick. The
  port's answer is a worker and a preview-size proxy, and `FJS-2251` is what
  the dev server did to the last worker.
- **Twenty-eight drag state machines, none on touch.** Crop and resize
  handles, pan, pen, split divider, three curve editors, the card and both
  before/after images, each its own `mousedown`/`move`/`up`, most blind to a
  release off the window. `ui/dnd.js` is list reorder. Is a drag a thing with
  one owner?
- **Color three ways.** Five hex theme palettes beside Sierra's switch
  (`FJS-D453`, `FJS-308`); thirteen color pickers whose value is the picture;
  seven hue swatches that are hues. The clearest case yet that Invariant 13
  has one place where the color is the data, and it has to say where that
  place ends.
- **A URL that carries a picture, and a page that reads it on open.** A WebP
  data URI in `#img=`, and any `http(s)` image fetched into a canvas that
  CORS will then taint. `static-safety.md` again, with a blob instead of
  code.
- **Bytes that never go to a server.** `FJS-D387` made bytes a task answered
  by `FileField` and `FileUpload`, both shaped around an upload. Here a drop,
  a paste, a picker and a batch of twelve all stay in the tab, and go out
  through `<a download>` and `ClipboardItem`.
- **One outbound call from an app with no `api/`.** The capture tab calls a
  screenshot provider from the browser, with a custom endpoint template kept
  in `localStorage`. Either the key lives in a static page's storage, or the
  app grows a one-route `api/` and `FJS-1618`'s premise moves. Probably a
  ruling.

**Leave out** the pixel math as a source of findings; the two composers as
questions, since they are the stage's shape again; and a deploy.

**Gradable** in a browser, against a 1200 × 800 fixture, a 24 MP one and one
with an alpha hole, each generated:

- A two-second slider drag on 24 MP stays at frame rate, and the pixel work
  runs at most once per presented frame.
- Ten slider settles and a crop on 24 MP hold history the size of the edits,
  not of the image.
- Typing `40` into a number field is one undo step.
- A keystroke in the export filename recomputes no pixels.
- A drag released off the window ends, and the same drag works from a touch.
- A `.mesa` file outside the engine and the color pickers holds no color
  literal.
- The share link for the small fixture opens, and the 24 MP one is refused
  with a reason rather than silently producing nothing.

Port in `fjs-prototypes/darkroom`, with questions in its `PLAN.md`, as below.

### 42. page-performer — a browser as the API's worker

*Added 2026-10-16, ported from `KOBAMI/WEBSITE-TOOLS/page-performer`: a Bun
server, a Playwright runner and a 4,100-line React page with no build step. The
number continues past #41 so `#N` stays unique; the row sits here because it is
started.*

**Where it stands.** `fjs-prototypes/page-performer`, scaffolded `--no-auth`.
The original is `mockup/` whole. Its runner is `api/src/perf/` unchanged, behind
a `tests` service whose before-create hook runs the test and writes the result
as `@system` columns on a `Test` row, so history survives a restart. The URL is
graded by `assertPublicUrl`, which closes the original's SSRF item for the
typed address only. The UI is Mesa: `/` runs a test, `/tests/` is history and
`/tests/[id]` the stored report in eight tabs; the React `ui.html` survives only
in `mockup/`.

**Measured on the port:** cancellation reaches the hook only through
`ctx.$raw.$raw.$req.signal`, so only over HTTP and with no `ctx` field of its
own ([`FJS-3117`](../ISSUES_ARCHIVE.md#fjs-3117)); a run therefore posts through
`client.fetch`, because a `tests.service.create` over the socket carries no
signal and gives up at the client's 30s timeout while a five-run test is still
loading. A fresh `--no-auth` scaffold has the [`FJS-3073`](../ISSUES_ARCHIVE.md#fjs-3073)
prefix bug; `deploy-image-needs` passes an app that needs Chromium
([`FJS-3113`](../ISSUES_ARCHIVE.md#fjs-3113)). A pixel-exact chart design met
`css-raw-literal` 43 times, and only in `<style>` blocks: the same literals
written as `style:` directives pass unchecked. They are tokens now, as
`calc()` over a `--space-*` step so the default-density look is unchanged.

### 43. Intake — the extension surface carrying a product, with a flow engine beside it

*Added 2026-10-20. The codename is provisional — coining the noun is the owner's
(`decision-rules`). Numbered past #42 so `#N` stays unique; the row sits here
because it is about to start, at `fjs-prototypes/intake`.*

**The product.** Highlight text or pick an element on any page; the popup takes a
note and an optional hint; the clip leaves with the tab's context — URL and
canonical, title, meta and `og:*`, favicon, the instant, and a text-quote anchor
in the W3C Web Annotation shape (exact, prefix, suffix) so the quote is
verifiable later. A clarify step shapes it into a structured record and files it
in 37signals Basecamp. **GTD's line between CAPTURE and CLARIFY is the design**:
the extension captures and never classifies, the processor decides the kind, and
nothing goes back into the inbox. Prior art: Notion's clipper cannot clip part of
a page and the third-party clippers exist to fill that; one of them saves every
clip locally first and retries, which is the shape Harbor needs.

**The kinds are GTD's clarify outcomes, five of them.** Action (a next action) →
a to-do; Project (multi-step) → a to-do list or a card; Question (delegate,
waiting-for) → a message or a to-do assigned to a person; Reference → a document;
Someday → a card in a Someday column. Trash is a refusal, not a kind. Below a
confidence the processor files a Question to the owner, never silently a to-do.
The processor answers by schema — a tool-use call with the record's shape — so a
prose answer is a refusal rather than a parse.

**Why it is not #37.** Hypothesis re-finds an anchor after the page is edited;
Intake stores the anchor and never re-finds. The overlap is the anchor's shape.

**Two phases, the cheaper first.**

1. **No `api/`.** Jetty alone: an Island for the selection and the picker
   overlay, the Dock for note and hint, Harbor queuing in idb and posting to an
   n8n webhook; n8n runs its Anthropic node and an HTTP node to Basecamp's API
   (`todolists/{id}/todos.json`, `card_tables/lists/{id}/cards.json`). What this
   breaks first: a secret in `chrome.storage` (`third-party-credentials.md`), a
   Harbor worker stopped mid-send, a classic content script with a picker in it.
   It is #28's *one outbound call from an app with no `api/`*, on the extension
   surface.
2. **A record.** `db/schema.lite` with a `Capture` model and `@@transitions
   captured → clarified → filed → failed`, and an `api/` that Harbor relays to,
   so the inbox is a list the owner can review and re-clarify — which GTD's
   weekly review needs anyway. The n8n flow ported to orion over
   `conduit-anthropic` and `conduit-37signals`. **The finding is what n8n had
   that orion lacks**; the n8n hop exists to be removed.

**Gradable**: a paragraph highlighted on any page arrives in Basecamp as the
right kind with the URL and the quote; the service worker killed mid-send, the
clip still arrives; a low-confidence clip lands as a Question, not a to-do.

**Named before a line is written.** `packages/basecamp` is the fleet app; the
sink here is 37signals, spelled so in code and prose. Basecamp's webhooks do not
cover cards (secondhand, 2025), so the flow is one-way. The web store is not a
drive — the extension loads unpacked, and the drive is a CDP session against a
profile that has it.

### 44. Music — a track that outlives its path, its bytes and its tags

*Added 2026-11-10. The codename is provisional. Numbered past #43 so `#N` stays
unique; the plan is `fjs-prototypes/fiddle/PLAN.md`.*

**The product.** A self-hosted music server that owns its library: Navidrome's
job without Navidrome, so there is no connector and no mirror. It scans folders,
derives a catalog from tags, transcodes, streams, and keeps each person's stars,
plays and playlists, with its own web player and a Subsonic door for existing
clients.

**Why it is not #17.** Vellum's identity is its bytes. A retag rewrites a
track's bytes and a move changes its path, and a person's star has to survive
both, so identity here is a matching policy rather than a column. Vellum's
derived files are permanent, and a transcode is a cached response with a size
budget. What else breaks first:

- **A response with no length yet.** Seeking inside a transcode still being
  written. `serveRange` covers a finished file.
- **A process that lives as long as a request.** An `ffmpeg` must die when its
  listener hangs up, which is neither a job nor a route's ordinary life.
- **A row nobody authors that somebody stars.** An album exists because tracks
  say so, and its id can change under a person's star.
- **A foreign protocol's credential.** `md5(password + salt)` needs a secret the
  server can recover, carried in a URL, against a framework that hashes.
- **Playback across navigation.** Audio, a queue and media keys that outlive
  every route.

**It is also the long-horizon run.** The plan is built for one agent to carry
alone, one session per phase with nothing handed over but the repo: its gates
are frozen before the run and speak Subsonic so they are black-box, and each
phase closes with a fresh-context verifier.

**Gradable**: 50,000 tracks, half renamed and a tenth retagged, no star lost and
no row duplicated; twenty listeners with five hanging up, memory flat and no
orphan `ffmpeg`; a real Subsonic client browsing and playing; music uninterrupted
through ten route changes.

### 45. Chronicle — a model's verdict about a draft that keeps changing

*Added 2026-11-11 from a working React artifact (one 1,500-line file) and the
Story Planning Template it grades against. Numbered past #44 so `#N` stays
unique; the plan is `fjs-prototypes/chronicle/PLAN.md`.*

**The product.** A writing assistant for a children's chapter-book series,
*Adventures of Micah*, set on Rowan Farm in the world of Arga. The author writes
chapters against a series template — a book recipe, a chapter planner,
checklists, writing rules and a final test — and a model reviews each chapter
against it. The review quotes the line that earns each item, suggests
illustrations and a revision plan, proposes typo fixes, brainstorms options for
a missing item and drafts a book outline. Manuscript stats (words, read-aloud
time, Flesch–Kincaid grade, dialogue share) are computed locally on every
keystroke. The original keeps everything in browser storage with the template in
code; here **the template is data the author edits per series** (owner,
2026-11-11), and Micah's is the first seed.

**Why it is not #22 or #43.** Charter's model writes the schema; Intake's
decides a kind once and files it. Here the model writes a JUDGMENT about a record
the person keeps editing, and the judgment is worth keeping only while it can say
which text it read. What breaks first:

- **A verdict pinned to a version of another row.** A review read one revision
  of a chapter and the author edits on. Every quote it holds is a claim about
  that revision — checkable as a substring before it is stored, re-found or lost
  after an edit. Nothing here declares *this row is about that row as it was*;
  the original guesses staleness from the chapter's first 40 characters.
- **A rubric that is the prompt, the answer's shape and the score.** The
  author's checklists become the JSON schema the model answers by, the prompt
  that asks for it, and the weights that grade it. Change the rubric after nine
  reviews and each old review has to say which rubric graded it.
- **One model call, two doors.** Locally the answer comes from `claude -p
  --json-schema` on the owner's own login; deployed, from `conduit-anthropic`
  with a key (owner, 2026-11-11). The tree already starts `claude -p` in three
  places — `packages/cli/core/ask-claude.js`, Basecamp's `site-ask.ts`, the
  workbench — and none is an owner an app can import. Invariant 4 asks for one.
- **A paid answer that outlives the tab.** A review is 20–40 s, billed once, and
  Anthropic has no idempotency key. Closing the tab must not lose a paid review;
  pressing twice must not pay twice. #42 is the reverse: there, hanging up is the
  cancel.
- **A model's proposed edit to text the person is still typing.** The typo pass
  returns the whole chapter corrected; applying it after thirty more seconds of
  typing is a three-way merge on prose, accepted hunk by hunk. *Apply the outline
  to empty chapters* is the same question in small — a write that lands only
  where a field is blank, which Invariant 9 has no spelling for.

**Gradable**: twelve planted chapters each missing known rubric items, every
planted gap reported, every stored quote a substring of the revision it names
and an invented one refused before storage; a chapter edited after its review
showing which quotes still hold; the tab closed mid-review and the result there
on reopen, billed once; a rubric item added, new reviews grading it and old ones
naming the rubric they read; a typo pass applied over a paragraph typed since,
the paragraph intact; the same review stored identically from `claude -p` and
from the Anthropic sink.

### 46. Five to Nine — the room is a function of the hour

*Added 2026-11-11 at the owner's request, as the game most fun to build.
Numbered past #45 so `#N` stays unique; the plan is
`fjs-prototypes/five-to-nine/PLAN.md`.*

**The product.** A one-room escape game. The player wakes at 9 PM locked in a
clockmaker's back room; the mantel clock winds the room back through his
evening, hour by hour to 5 PM, and whatever the player carries stays with them.
Four rules make the whole engine: the evening is fixed until changed, a carried
thing is outside time, an edit to the room ripples forward, and the clockmaker
skips any action whose needs were taken. Six puzzles each teach one rule, and
the exit is forward — at 10 PM he comes home, and the room was an apprentice
test. A solver proves the chain winnable, free of softlocks and unskippable
before a line of art exists, and the same solver supplies the hints.

**Why it is not #28 or #20.** Darkroom put a canvas in the middle of a Mesa
app, but the bitmap was the record and Mesa drew the chrome around it. Here the
picture is a PROJECTION of state and Mesa is asked to own it the way it owns the
DOM: a component per prop and per light, mounted and unmounted as `stateAt`
changes. Haven ruled that a scene is a component tree ([`FJS-D997`](../DECISIONS.md#fjs-d997)) on a text
stage, where an orphan costs nothing; this is the same ruling against WebGL,
where an orphaned geometry costs memory and an orphaned renderer costs the page.
What breaks first:

- **Teardown as the correctness test.** `{@attach}` gives a component a node;
  nothing in the tree yet says what a component owes the GPU when it leaves.
  Geometries, materials, textures and the context itself must be disposed on
  unmount, and the failure is silent until the browser's context limit — a lost
  context after enough hour switches is the symptom.
- **A scene graph derived, not built.** Every hour switch re-derives the room
  from one pure function. The cheap shape is tear it all down and rebuild; the
  right shape changes only what differs, which is the question Mesa's reactivity
  already answers for the DOM and has never been asked for a scene.
- **A page that is all canvas.** `site/` prerenders; this page's content is a
  WebGL context with nothing to prerender but a shell. What the static build
  emits, and whether a `three` import leaves the bundle reproducible
  (Invariant 12), has not been tried.
- **An app with no `db/`.** A `site/` and a `cli/` and no database at all: the
  solver and the text player are commands, the engine is `shared/` code both
  surfaces import, and the record is browser storage. Nothing in the scaffold
  has produced this shape on purpose.
- **A drive whose script is computed.** The browser drive replays the solver's
  shortest path by clicks. Every drive in the tree is written by hand; this
  one is generated from the same data the game runs on, so a puzzle edit
  rewrites the proof.

**Gradable**: engine tests pass the four rules on a toy room; the solver
reports winnable, zero softlocks and no skips for P1–P6; the owner escapes the
text version without hints; a browser drive replays the shortest path by clicks
and reaches the ending; a hundred hour switches leave one WebGL context and a
flat heap; a screenshot sheet of four walls at five hours; an outside
playtester escapes.


### 47. Lathe — a keystroke is one line and one frame

*Added 2026-11-11 at the owner's request: a code editor focused on simplicity
and performance, with vim, snippets, projects and a Claude panel, the editing
first. The plan is `fjs-prototypes/lathe/PLAN.md`; owner rulings the
same day: the `desktop/` surface with a sidecar API, the core written in Mesa,
CodeMirror 6 only as the baseline.*

**The product.** A native desktop editor. You open a folder and get a file
tree, tabs, a buffer per file, syntax highlighting for eight languages
(`.lite` and `.mesa` among them), find and replace, go to file and project
search. There are no extensions, no language server and no settings screen.
The core is a piece-table buffer, virtual lines at a fixed height and a
per-line tokenizer, small enough to read in an afternoon.

**Why it is not #20 or #45.** Dragonfly asked whether `{#virtual each}` works
over every row of a document. Chronicle merges a model's edit into text being
typed. Neither gave a frame budget. Here the budget IS the product. Each gate
is a percentile of keydown-to-paint, measured beside CodeMirror 6 on the same
fixture, so a seam that costs a millisecond shows up as a number. What breaks
first:

- **Reactivity at keystroke rate.** One keystroke in a 1M-line file must touch
  one line node. Anything that reconciles a list or re-derives per row fails
  G2, and nothing in the tree has been held to that.
- **Input Mesa does not own.** IME composition and paste arrive through a
  textarea or a `contenteditable`, and pass delegated events (Invariant 11)
  and the `keys()` keymap on the way.
- **The file is the record.** A document on disk that `git checkout` rewrites
  while the buffer is dirty. A watcher's change has to reach the page as a
  broadcast that is not a row write, and a save has to lose a race loudly.
- **A payload too big for the envelope.** 50 MB through a JSON result
  envelope, or a door that does not exist yet.
- **A local API with the person's whole disk behind it.** The sidecar
  (`FJS-D1815`) listens on `127.0.0.1`, which every page in the person's
  browser can reach. The standard dev admin does not fit a single-user local
  tool, and `FJS-3958` says a desktop install cannot verify a first account
  anyway.
- **A frame budget in a webview with no CDP.** The gates run in Chromium and,
  through a probe, in WebKitGTK, where the app ships.
- **Vim over a buffer that isn't a string.** `keys.md` levels L2 and L3 are
  built in toolbelt's keys engine with Lathe driving them, and the engine
  reduces over a string today.
- **An agent as an outside writer.** The Claude panel (`claude -p`, resumed
  per project) edits files through its own tools, often the one with unsaved
  changes, and it is the third app wanting that transport after Workbench and
  Chronicle.

**Gradable**: eight gates (keydown-to-paint p99 ≤ 16 ms at 100k and 1M lines,
1M lines first painted in 300 ms, a 5 MB single line typed at ≤ 33 ms, a
fling with p95 ≤ 16 ms, cold start ≤ 600 ms, the first search hit over the
frontierjs tree in 150 ms, heap ≤ 2.5× the file) are locked before the core is
written, with CodeMirror 6's numbers recorded beside each. A drive sees an
outside `git checkout` arrive as a conflict, and the owner works an hour in
the frontierjs tree in Lathe.

### 48. Swatchbook — a theme that has to say why

*Added 2026-11-11 at the owner's request: a web designer's tool for deciding
the core of a site (which face, how much air, fun or luxury) before any layout
exists, a spec sheet carried to a site builder afterward. The plan is
`fjs-prototypes/swatchbook/PLAN.md`.*

**The product.** A designer sets a handful of brand-feel axes: playful ↔
serious, accessible ↔ luxury, airy ↔ dense, warm ↔ technical. They get back a
spec sheet: a heading and body pairing, a type scale and its ratio, leading,
measure, tracking, case, the spacing ladder and density, corner and weight, and
how much negative space the layout keeps. Every line says which rule put it
there. The spec is previewed on a realistic page with the client's own copy,
never an image, and exported to the site builder. Prior art (2026-11-11) splits
three ways and none joins them. Prompt-to-tokens generators (Relume's Style
Guide Builder, Yuktis, AI Brand Kits, Glyph) answer without saying why.
Calculators (Utopia, Realtime Colors, type-scale.com) each own one dimension.
The designers' own methods (Style Tiles, brand personality slider worksheets)
are paper. Google's `DESIGN.md` is the nearest portable output format.

**Why it is not #28 or #45.** Darkroom's color is the data, and its slider
drives pixels. Chronicle's rubric is data a model is graded against. Here the
rule table is data a DERIVATION runs, and its output is a theme for this
framework's own styling language, so the app grades `@frontierjs/css` from
outside the package. What breaks first:

- **A theme as a row.** Every theme in `src/themes/` is a file with a class.
  Here a theme is a record, compiled at drag rate onto one preview subtree and
  exported as the file later. Whether that compile, its custom-property
  inheritance and Invariant 13 hold when nothing is a file has not been tried.
- **The line no token carries.** The package's README says a theme that needs a
  rule of its own proves a token is missing. A spec sheet sets fluid type
  (`clamp()` steps), body tracking, heading case, section rhythm and a
  negative-space target, and today only `--measure`, `--density`, the
  `--space-*-base` ladder, `--text-*`, `--leading-*` and the heading pair exist.
  Each line that needs a selector is an `FJS-###` against the package, which
  `themes/press.css` only probes from inside.
- **A derivation that cites its rules, which disagree.** Sources disagree on
  luxury tracking (open, or tight caps). So rules are rows with a source and a
  precedence, every output line names the rows that produced it, and a conflict
  is shown, never silently resolved. Nothing here yet records a derived value
  together with its provenance.
- **Reference data no tenant owns, loaded live.** A font catalog of families,
  classification and metrics ships with the app (remnant's question, #14). Each
  pairing loads a webfont into the preview under the page's CSP (`static-safety.md`).
  Measure in characters per line is computed from the loaded face's metrics, so
  it needs a real browser.
- **One record, several outputs, one input.** The `@frontierjs/css` theme is
  the primary output, and the only one that grades the framework. `DESIGN.md`,
  DTCG `tokens.json` and a ksite `theme.scss` (#16's colors-not-tones client
  theme, from the other side) are renderers of the same spec
  (`stored-templates.md`). None of them is ever read back as the source, except
  that an imported `DESIGN.md` round-trips.
- **A client who signs nothing.** The designer shares a read-only spec link
  with a client who has no account (`bearer-access.md`), and the client can
  approve it.

**Gradable**: ten planted briefs (axis positions plus expected bands, for
example luxury ≥ 4 gives body leading ≥ 1.5 and two faces at most) each land
inside their bands. Every spec line cites at least one rule row. A planted
conflict is shown with both sources. The exported theme applied to `example/`
has zero AA failures and no selector. A parity drive screenshots the in-app
preview and the exported theme on a static page and diffs the two. Each token
gap found is filed. The owner
specs one real Kobami client site in Swatchbook and ships it through ksite.

### 49. Anvil — a push is a write the database did not make

*Added 2026-11-15 at the owner's request: a Forgejo-shaped forge, with ideas
taken from GitLab, SourceHut, OneDev, Radicle and Codeberg where each one is
sharper than Forgejo. Its plan is `fjs-prototypes/anvil/PLAN.md`. The codename
is provisional.*

**The product.** People and organizations own repositories. A repository is
cloned and pushed over smart HTTP, browsed as a tree, a blob, a log, a diff and
a blame, and its README is rendered. Issues and pull requests come with review
threads, approval rules and merge strategies. Actions read GitHub-Actions-shaped
YAML and run it on a registered runner. Forgejo is the yardstick for scope.
Basecamp's `IGit` already names Forgejo as its intended vendor
(`providers/index.ts`, *TODO ForgejoGit*), so the end of the run is Basecamp
deploying an app from a push to Anvil.

**Why it is not #8 or #19.** ci-runner asked whether a cancel reaches work
already in flight, and Anvil's Actions reuse its answer (`FJS-3081`).
Vaultwarden asked about an API whose shape someone else's client fixed. Here
that client is `git` itself, and the record it writes is not a row. What breaks
first:

- **A write the database did not make.** `git receive-pack` moves refs on disk.
  The rows (the branch list, the open PR's head, a check run) learn of it from a
  post-receive hook. Invariant 4 says one owner announces a write, and nothing
  here has announced a write made outside Litestone.
- **A gate at a door that is not a service.** Clone and push arrive as raw
  routes (`/{owner}/{repo}.git/info/refs`, `git-upload-pack`,
  `git-receive-pack`) with a personal access token over HTTP Basic. Invariant 6
  puts access in the schema. Whether a raw route can ask the repository's gate,
  rather than repeat it in handler code, has not been tried. A protected-branch
  rule is a second gate, asked by `pre-receive` on every ref the push moves.
- **A body measured in gigabytes.** A first push of a large repository is one
  pack, streamed to a child process's stdin. Whether Junction's raw route hands
  over a stream or buffers it all is the first measurement.
- **A comment on a line that moved.** A review comment names a commit, a path and
  a line. After a force-push it is re-anchored, or shown as outdated against the
  diff it was written on (#37's anchor, with git's diff as the matcher).
- **A merge as a transition with three witnesses.** The merge is allowed only when
  required checks are green, approvals reach N, and no approver is the author or
  the last pusher (GitLab's approval rules; #32's four-eyes). Each witness is a
  different row, written by a different principal: a runner, a reviewer, a push.
- **A path no caller names.** A repository lives on disk at a path derived from
  its id, never from `owner/name`, in the spirit of Invariant 8. A rename and a
  transfer move no bytes. A repository's backup is a directory beside the
  database, and whether `IDEAS/backups.md` covers a directory is a Phase 0
  question.

**Ideas taken from the others** (each one is a step in Phase 6 of the plan, and
any of them can be dropped): SourceHut's patches by email, through
`inbound-email.md`, and its pages that work with no JavaScript. Radicle's
issues stored as git objects, which makes git the record, and its key as the
identity, through `app-peering.md`. OneDev's symbol-aware code search. GitLab's
CODEOWNERS approvals and its read-only replica (`read-only-copy.md`).
Codeberg's quotas, since a public host has strangers.

**Gradable**: a stock `git` clones, fetches and pushes against Anvil. A 1 GB
push holds memory flat, and the number is recorded. An anonymous clone of a
private repository is refused, and so is a push by a reader. `pre-receive`
refuses a force-push to a protected branch. A review comment survives a
force-push as either re-anchored or outdated. A merge is refused until the
check, the approval and the four-eyes rule all hold. A workflow file runs on
the runner and its cancel empties the process tree. Last, Basecamp's
`ForgejoGit`, pointed at Anvil, lists its repositories in `/git-activity/`, and
a push to Anvil releases a Basecamp app through the Receiver's Forgejo HMAC.

### 51. Courier — a message the server may move, and a body the sender wrote

*Added 2026-11-27 at the owner's request: an email client, to see what the
stack does with mail it does not control, and the second long-horizon run
after #44: one agent, from an empty scaffold to a running prototype. The
research is `mail-client.md`; its plan is `fjs-prototypes/courier/PLAN.md`.
The codename is provisional.*

**The product.** A person adds an account, and Courier syncs its folders over
IMAP into the database, threads the messages, searches them, renders a message
safely and sends from the account's own submission server. It speaks a subset
of JMAP, which is the door the gates read. Gmail and Microsoft need XOAUTH2,
so they wait until after the run.

**Why it is not #23 or #40.** Quo sat beside the carrier and Newsletter sent to
a list. Here the stack is the receiving half, and the other party is a server
that renumbers, moves and expunges under the client and a sender who writes the
HTML. What breaks first, each one sourced in `mail-client.md`:

- **A key that does not last.** A placement is `(folder, UIDVALIDITY, UID)`
  and a message is an OBJECTID, `X-GM-MSGID` or a header hash. `FJS-D2071`
  ruled a mirror may key on the row's own `id`; this is its first hard caller.
- **A connection with a lifecycle.** IDLE re-issued inside 29 minutes, one
  connection per watched folder, a reconnect `imapflow` does not do for itself,
  all in a plugin's `work()`.
- **Write-back that names a message.** A queued flag or move replayed after the
  UIDs changed (K-9 #823) is the bug the plan has to make unwritable.
- **A thread that merges.** A message naming two threads joins them in one
  transaction; the systems surveyed disagree on every other case.
- **A frame that is the whole defense.** `HtmlFrame.mesa` grants no token and
  cannot report its height; no sanitizer or image proxy exists in any package.

**Ideas taken from the others**: the run shape is #44's — Phase 0 built by a
session that is not the one measured, one black-box gate per phase frozen at
the tag `run-start`, one session per phase, a fresh-context verifier at each
phase end, the framework tree read-only with every gap filed as a row.

**Gradable**: Dovecot in Docker syncs a folder, survives a `UIDVALIDITY` change
and answers the QRESYNC and the plain-UID path; GreenMail answers only the
second. A queued move still lands after the server renumbered. MimeKit's
compliance corpus parses with nothing thrown. A hostile corpus built from the
Email Privacy Tester's list, opened in Chromium and Firefox, reaches no canary.
A sent message is graded at a Mailpit sink, on its raw bytes.

### 52. Keepfall — a score the server takes on nobody's word

*Added 2026-11-27 at the owner's request: a tower defense the public internet
can join, meant to be fun and to be talked about. The research is
`crowd-tower-defense.md`; its plan is `fjs-prototypes/keepfall/PLAN.md`. The
owner ruled the daily solo form first, with the live forms kept for expansion.
The codename is provisional.*

**The product.** Each day has one field and one list of waves, the same for
everyone. A visitor taps once, with no account, and places pieces between
waves; the pieces are walls and towers both, so the maze is the defense. The
run ends when the keep falls. The page then shows how long they held, their
percentile among the day's players and a line to paste.

**Why it is not #38 or #46.** The quiz is three hundred sockets and one clock,
and Five to Nine has no server at all. Here the rules run twice, in the
visitor's browser and again on the server, and the server's answer is the only
one stored. What breaks first, each one sourced in `crowd-tower-defense.md`:

- **Two engines that must agree.** The browser is V8 or SpiderMonkey and Bun
  is JavaScriptCore. One project measured 1.5% of runs ending differently
  until every inexact `Math` call was gone.
- **A write that costs CPU to accept.** `runs.finish` re-runs the whole input
  list, so the verifier is a door a stranger can lean on.
- **One official run a day for a principal with no account**, declared on the
  model and not in a hook (Invariant 6). The quiz's Q2 is the same principal.
- **A read that depends on a write.** Today's crowd is shown to a player who
  has a run today, and to anyone once the day is past.
- **A site that outlives its API.** The day is derived in `shared/`, so the
  prerendered page plays with the API stopped and only the crowd goes missing.

**Ideas taken from the others**: #46's engine as a pure module with a solver
beside it, here four bots that tune the game before a pixel is drawn; #38's
bot clients as the drive.

**Gradable**: 100 seeded runs hash the same in Bun, Chromium and Firefox. The
bots' median holds come out in order of skill over 30 days. 300 bot visitors
finish inside ten seconds and the histogram equals the one computed offline. A
forged score, an oversized input list, a second official run and a day not yet
open are each refused by name.

### 53. Halofall — one simulation in every engine, every tick

*Added 2026-11-29 at the owner's request: a game in the Galcon and Auralux
genre, taking them as inspiration and copying none of them. The owner named it
Halofall and chose space, flick and stream both, and solo against bots first.
The research is `flow-strategy.md`; the plan is
`fjs-prototypes/halofall/PLAN.md`.*

**The product.** Worlds ride their orbits around a star. Every world you hold
builds ships that wheel around it in a glowing halo, and the halo's thickness
is the garrison. A flick sends one fleet; a drawn line sets a standing stream
that keeps carrying ships as both worlds swing. Fleets that meet in flight
cancel ship for ship, and a world falls when its halo breaks. A match lasts a
few minutes.

**Why it is not #52.** Keepfall runs its rules twice, once in the browser and
once on the server to grade. Halofall runs them on every peer at once, tick
by tick, and the server only relays orders. What breaks first:

- **Lockstep across three engines.** V8, SpiderMonkey and JavaScriptCore must
  agree on every tick of a ten-minute match, with orbit positions from an
  integer table, not `Math.sin`.
- **Volume on a phone.** Thousands of ships stepped and drawn every frame
  from a canvas a Mesa island owns.
- **A live layer that carries orders and never state.** Orders stamped a tick
  ahead, relayed by junction, simulated nowhere on the server.
- **A desync named, not hidden.** Peers trade a state hash every 30 ticks, and
  a mismatch ends the match with a reason and both logs.
- **Rejoin by replay.** A dropped peer catches up from the order log.

**Ideas taken from the others**: #52's agree harness and `Math` fence, and its
bots tuning the rules before a pixel is drawn; #46's canvas in `{@attach}`;
#38's anonymous principal for a room.

**Gradable**: 100 seeded bot matches hash the same in Bun, Chromium and
Firefox. 3,000 ships draw inside a frame. The bots rank in skill order, and no
opening wins more than 40% of the time. Four headless peers finish a match over
the API with equal hashes every 30 ticks, one drops and rejoins, and a forced
desync is caught and named.

### 54. Fishfall — a read the game itself decides

*Added 2026-12-15 at the owner's request: a third game, chosen for the seams
#52 and #53 leave untouched, and meant to teach a real-world mechanic in a
simplified way. The owner chose the simultaneous-order form (Diplomacy's,
copying nothing of it) and the commons as its theme. No research file or plan
yet. The owner named it Fishfall.*

**The product.** Five to seven fishing nations share one sea of a few fishing
grounds. Each day every nation secretly sets how many boats it sends to each
ground, and at the deadline every order resolves at once. A ground's fish
regrow on a logistic curve: fastest near half full, slowly when low, and below
a tipping point the ground collapses and takes many turns to come back, if it
does. A nation scores its own wealth, but a collapsed sea leaves every nation
poor. Nations talk in private messages, sign treaties and can pay for
monitoring (patrols, observers) that shows them what the others caught. A game
runs two to four weeks.

**What it teaches.** The tragedy of the commons, felt rather than told. The
maximum sustainable yield, found by watching the curve. That a quota is worth
only as much as its verification. And Elinor Ostrom's finding (economics Nobel,
2009) that a commons holds when its users set their own rules, monitor each
other and sanction in graduated steps. Each of those is a move, so a table can
arrive at her answer on its own.

**Why it is not #52 or #53.** In Keepfall the browser plays and the server
grades; in Halofall the peers simulate and the server only relays. Here only
the server runs the rules, every player has an account for weeks, and the
schema's read policies are the game's own rules. What breaks first:

- **Fog of war as a read policy.** A ground's catch is readable by a nation
  only while it has boats there or a monitoring row that covers it. The policy
  reads other rows, and buying monitoring is a write that widens a read:
  access as a game move, declared on the model and never in a hook.
- **A sealed write.** An order is readable by its author alone until the
  turn's deadline, its treaty partners included, and by every player after.
  Neither a role nor an owner answers that; a time does.
- **One resolution, exactly once.** A caravan job at the deadline resolves the
  turn. Retried, it gives the same result and writes it once; a nation that
  sent nothing gets a bot's orders; a late order is refused by name.
- **A message with a read set.** A message is readable by the nations it
  names, and by everyone once the game ends. The betrayal read afterwards is
  the moment people share.
- **A game that outlives its code.** Forty games in mid-season across a deploy
  and a schema migration, with no state thrown away.
- **Mail as the product.** The morning report and *orders close in two hours*
  through junction `/mail`, and an order submitted by replying to the report.

**Ideas taken from the others**: #52's pure rules module in `shared/`, with
bots tuning the curve before a screen exists, and its integer-only math, so a
finished game replays to the same hash anywhere; #15's transition that fires at
a future instant; #5's received mail.

**Gradable**: A second player's API client, querying every model it can reach,
gets no row its fog hides and no order before the deadline, and a nation
outside a message's read set never reads it. A turn resolved twice, or killed
halfway and resumed, leaves one result equal to an offline replay. Over 200
seeded bot seasons the stock collapses under all-greedy bots and holds under
bots that keep a monitored quota, and a greedy bot out-earns a quota bot only
while nobody monitors. A live game survives a migration that adds a column to
orders. A reply to the turn mail lands as an order for the right nation and
turn, and a forged reply is refused.

### 55. Dueday — money a stranger pays from a link

*Added 2026-12-18 at the owner's request: "an invoice app like FreshBooks",
with no time tracking. No prototype was one. Thod's invoices need an order
and have no portal; lago bills usage. The research is `invoicing.md`; the plan
is `fjs-prototypes/dueday/PLAN.md`. The owner named it Dueday, kept a sent
invoice editable as FreshBooks does, and ruled that Kobami bills from it after
the run, which is the plan's Phase 9.*

**The product.** One owner bills clients. An estimate is accepted from an
emailed link and becomes an invoice. The invoice goes out as a PDF with a
link the client opens without an account, to read, download and pay by card.
Checks are recorded by hand, and one payment can cover several invoices. A
retainer bills itself every month, and reminders stop once the balance is
zero.

**Why it is not thod, #7 or #24.** Each of those bills, but nobody outside
signs in to pay, and nothing bills on a schedule. What breaks first:

- **Money that adds up.** One rounding rule from editor to Stripe, a currency
  on each invoice (`@money(field:)`), and a balance that is an `@from` sum of
  allocations, sortable and never stored.
- **A client with no account.** The bearer portal `bearer-access.md` leaves
  unbuilt: a grant per invoice, redeemed by POST so a mail scanner's GET
  stamps nothing, expiring after the due date with a recovery page, and
  revoked on void.
- **A number given once.** Numbered inside the `send` transition, with fifty
  concurrent sends taking fifty consecutive numbers.
- **A schedule by the date, not the minute.** A daily tick over
  `nextRunOn <= today`, unique on (schedule, period). Month-end days and
  downtime are where InvoiceShelf skipped periods.
- **Mail once.** An outbox written in the send transaction, delivered after
  the commit, so a mail outage delays a send and never undoes it.

**Ideas taken from the others**: thod's `NumberSequence` and its
quote transitions; ELA's payment applications; lago's per-row currency;
maidtech's `PortalLink`; #35's bearer grades.

**Gradable**: 10,000 seeded invoices total to the cent against an
independent decimal recompute in USD, EUR and JPY. A client's cookie reads no
other invoice. A voided invoice's link offers no payment. A Stripe webhook
replayed three times makes one payment. Twenty sends during a mail outage
each arrive once. The API stopped across three periods catches up exactly the
missed invoices, and a tick run twice makes one invoice per period.

**What the run found.** Phases 0 to 7 are built and every grade above
held: the tests, a walk over the real HTTP surface, and a browser story on a
fresh database. The schema carried the money: balance, paid, partial and
overdue are `@from` and `@derived` columns, sortable and never stored, and a
unique key was the last line of defense four times (the number, the period,
the reminder, the expense). Where it ran thin, in order:

- **The bearer seam.** A link's redeem, its audit actor, and an undeclared
  custom method taking the read gate as a presence-only floor (`FJS-D436`,
  as ruled): opening a model's read to a link-holder opened every such method
  until each declared its own gate.
- **Time.** A `@derived` day comparison is read in UTC, and `@@commitment`
  cannot say a reminder (a list of offsets held as data, moving no status),
  so one hourly tick over a unique row holds recurring and reminders both.
- **The dev loop.** A test run's jobs landing in the running dev server's
  queue, an API half that stays down after one failed watch restart, sinks
  bound to every interface.

About half of what builders reported as gaps were not, so nothing was filed
before a second agent reproduced it. The rows are `fli find dueday`; the
ledger, with each verdict, is `fjs-prototypes/dueday/docs/plan-done.md`
§ Finding ledger. Phase 9, Kobami billing from it, is the owner's.

## Phase 2 — the gap scan

*Added 2026-10-09. Twelve products whose first break has no mention in Phase 1,
found by checking each candidate's sharpest seam against this file, the rest of
`IDEAS/` and `DECISIONS.md`. That was a read, not a run, so every "nothing on
record" holds only as far as `rg` reaches. None is started. Ranked by what each
breaks, as above; the numbering continues so `#N` stays unique.*

| # | Product shape | What it breaks first | Existing record |
| --- | --- | --- | --- |
| 29 | **A developer API** — Stripe's shape, Svix or Resend as the open references: the product is an HTTP API other people's code calls | an API that must not move when the schema does, pinned per customer by date over a surface derived from the seed; signed, retried webhooks to an endpoint a tenant typed | `release-transitions.md` · `conduit-connectors.md` · `claimIdempotency` · #19 |
| 30 | **Pretix** — ticket on-sale | a hold the clock releases; five thousand buyers for five hundred seats against one writer; a waiting room nobody owns | `bearer-access.md` · `offline-first-and-release.md` · #1 |
| 31 | **Medplum / OpenEMR** — clinical record | a READ as the audited event; break-the-glass, a gate with an override path; corrections only as addenda; a tenant whose rows must stay in one jurisdiction | `logbook.md` · `effective-time.md` · `compliance-from-the-seed.md` · Invariant 6 · Invariant 7 |
| 32 | **Ramp / Expensify** — expense approvals | four-eyes: the approver may not be the submitter; a card charge born before its receipt; a stranger's image read by OCR | `state-machines.md` · `untrusted-bytes.md` · `payroll.md` · #7 |
| 33 | **Culture Amp** — anonymous pulse survey | a gate on a COUNT, not a row: no result for a group under five, and no differencing two filters to reach one answer; one response per person that cannot be joined back | `field-workforce.md` ([`FJS-D349`](../DECISIONS.md#fjs-d349)) · `analytics-and-warehouse.md` · #13 |
| 34 | **Square / Odoo POS** — offline till | `stock >= 0` broken by construction when two offline tills sell the last unit, and the sale still accepted; a scanner, a receipt printer, a cash drawer | `conflict-as-data.md` · `homestead.md` · `print-kit` |
| 35 | **Documenso / DocuSeal** — e-signature | a trail that proves it was not altered, which `logbook.md` names unbuilt; signers in order, each a stranger with a link; a completion certificate | `logbook.md` · `bearer-access.md` · `print-kit` · #13 |
| 36 | **Toggl / Kimai** — a time tracker on web, desktop, phone and `fli` | the `desktop/`, `mobile/` and `cli/` surfaces carrying a product; one running timer per person across four devices; a reminder that has to reach a phone | [`FJS-D38`](../DECISIONS.md#fjs-d38) · `conduit-connectors.md` row 4 · #25 · #2 |
| 37 | **Hypothesis** — web annotation | the extension surface carrying a product; an anchor on a page someone else owns, re-found after the page is edited; a gate keyed on a foreign URL | `jetty` · `permission-sets.md` · #4 |
| 38 | **Kahoot** — live quiz | three hundred principals that live twenty minutes; one server-owned clock; a cohort broadcast driven in a two-second burst | `bridge-index` (cohort broadcast) · #12 |
| 39 | **ThingsBoard / Home Assistant** — device telemetry | a device as a principal with a key that rotates and revokes; a command to an offline device delivered once with acknowledgement; readings thinned with age | `overview.md` · `analytics-and-warehouse.md` · #9 |
| 40 | **Listmonk** — newsletter | a forgotten subscriber who must stay unsendable; a hundred thousand sends at a provider's rate limit; bounce and complaint webhooks | `forgetting.md` · `inbound-integrations.md` · #15 |
| 41 | **Mattermost** — a chat whose phone is the Provider's app and whose desktop and terminal are FJS | a system of record the app does not own, reached three ways at once: a call out, a webhook in, and a socket the app dials and holds open; a human's write that must spend that human's credential, with no SSO to bridge it; a history cap that is the Provider's window, not the app's; and the exit, graded | `mirror-apps.md` · `conduit-connectors.md` · `FJS-D843` · #24 · #21 |

**Folded into Phase 1 rows rather than numbered**: task dependencies that may
never form a cycle belong with #3 — nothing in the tree mentions acyclicity —
and data residency is inside #31.

### 29. A developer API — the one that argues with the seed

**Its first break is the thesis.** Everything derives from `db/schema.lite`, so
a column rename is an API change, and a customer pinned to `2026-03-01` must keep
the old shape while the schema moves. A per-caller version over a derived surface
has no record anywhere; the nearest is `release-transitions.md`'s pinned
configuration, which is a deployment generation, not a contract with one caller.
Second, **webhooks out to customer endpoints**: signed, retried with backoff,
replayable, disabled after a week of failures. Conduit sends to a provider the app
chose and never to a URL a tenant typed. Third, the public idempotency key, which
`claimIdempotency` owns and nothing outside the app has leaned on.

**Gradable**: after a migration, one request at two pinned versions returns two
shapes; a webhook to a server that answers 500 four times and then 200 arrives
once, signed.

### 30. Pretix — five thousand buyers, five hundred seats

**A hold that expires** is a write whose undo is the clock: a seat in a basket is
held ten minutes and released by nobody doing anything. Calendly asks whether two
ranges may overlap; this asks what happens when a crowd wants the same rows at
once against SQLite's single writer, and whether a waiting room belongs to
Junction or to the host. A ticket's QR is checked at a door that may be offline,
and a refund reopens inventory.

**Gradable**: 5,000 concurrent checkouts sell exactly 500 seats, none twice; an
abandoned basket's seats are buyable at minute eleven.

### 31. Clinical record — the gate that says *no, unless you say why*

*Started 2026-10-30 in `fjs-prototypes/clinical`; plan complete 2026-10-31. Ruled `FJS-D1698` (the gate stays binary, against the recommendation); `FJS-3696`, `3705`, `3707`–`3709`, `3713`–`3715`, `3722`–`3724`, `3729`, `3730`.*

**The audit trail records writes; here the read is the regulated event.** Who
opened a chart is the fact a regulator asks for. `@@trail(audit, reads: true)`
does log a read (one entry per `findMany`, every id, no value — measured
2026-10-30), but a REFUSED read leaves nothing (`FJS-3708`), which is the entry
the regulator asks for. **Break-the-glass**: the gate refuses, the clinician states a reason,
access is granted and flagged for review — a gate with an override path, which
Invariant 6 cannot spell. Corrections are addenda, never edits. A parent's proxy
access to a child's record ends on a birthday (`effective-time.md`). And **data
residency**: a tenant whose rows must stay in one jurisdiction, which per-tenant
database files make a placement question rather than a query one.

**Gradable**: a refused read retried with a reason succeeds and lands in a review
queue; every chart open lands in the trail with no field value in it
(Invariant 7).

### 32. Expense approvals — an actor constrained by an earlier actor

*Started 2026-10-30 in `fjs-prototypes/expenses`; plan complete 2026-10-31. Ruled `FJS-D1699` (`@stamps` records who); `FJS-3692`–`3695`, `3710`, `3716`–`3718`, `3725`–`3728`.*

**Four-eyes**: the approver must not be the submitter, and above a threshold a
second, different approver signs too. `@@transitions` grades who may move a row,
never *who may not, given who moved it last*. A card charge arrives by webhook
before its receipt exists, so the record is born half-complete; the receipt is a
stranger's image (`untrusted-bytes.md`) read by OCR. Month-end close freezes a
period, which `payroll.md` answers with adjustments rather than edits.

**Gradable**: a submitter approving their own claim is refused at the Data
boundary, over HTTP and over WebSocket.

### 33. Anonymous pulse survey — the gate on an aggregate

*Started 2026-10-30 in `fjs-prototypes/pulse`; plan complete 2026-10-31. Ruled `FJS-D1700` (the rule stays in a service; `FJS-3701` becomes a parser refusal); `FJS-3699`–`3703`, `3706`, `3711`, `3712`.*

A manager sees the team's result only if five or more answered, and **must not
reach one person's answer by differencing two filters** — the department, then
the department without the new hire. Every gate here grades a row; this one grades
a count. `FJS-D349` ruled the anonymous write; this adds eligibility beside it —
each employee answers once, yet the answer cannot be joined back to them.

**Gradable**: a filter that yields a group of four returns nothing; no row, trail
entry or event links a response to a user.

### 34. Offline till — an invariant a merge cannot keep

Two tills, both offline, sell the last unit. The sale must be accepted — the
customer is holding the bag — so `stock >= 0` breaks by construction and the clash
is a row somebody resolves (`conflict-as-data.md`). Homestead has been tested by
merges; this tests it by a rule. Around it, the hardware a till is: a barcode
scanner typing as a keyboard, a receipt printer through `print-kit`, a cash
drawer, an end-of-day count.

**Gradable**: both offline sales sync, stock reads −1, and one conflict row names
both tills.

### 35. E-signature — the record that proves it was not changed

`logbook.md` says it plainly: none of the audit packages makes the trail
tamper-evident, and the hash chain that would is settled technique nobody here
has built. A signing product is that sentence with a customer: the document hashed
at send, signers in order, each a stranger holding only a link
(`bearer-access.md`), and a completion certificate rendered as a PDF.

**Gradable**: editing one trail row by raw SQL makes the verify step name that
row.

### 36. Time tracker — the first stressor whose first break is a surface

`FJS-D38` says Mesa is every interface, and no stressor has asked `desktop/`,
`mobile/` or `cli/` to carry a product. **One running timer per person across four
devices** is a singleton constraint, broken when the phone starts one offline.
Idle detection lives on the desktop; the reminder has to reach a phone, and push
has no transport (`conduit-connectors.md` row 4). It meets #25 at the punch and
differs from it at every surface.

**Gradable**: a timer started offline on the phone and another online on the
desktop leave one timer after sync, and the loser is a row.

### 37. Web annotation — the first stressor on the extension surface

Jetty is an app surface with no product on it. A note anchored to a page someone
else owns must re-find its anchor after the page changes — a text quote plus a
position, matched fuzzily. The note is public, group or private on any URL, so the
gate is keyed on a string the app does not own.

**Gradable**: a note survives a paragraph inserted above it; a private note never
reaches another user's sidebar.

### 38. Live quiz — three hundred strangers, one clock

Players join by PIN, exist for twenty minutes, and answer within ten seconds,
scored by latency. The server owns the clock. A broadcast is graded per recipient
in cohorts (`bridge-index`), and nothing has driven that at three hundred sockets
in one burst.

**Gradable**: 300 headless clients answer in a two-second window and the
leaderboard is right.

### 39. Device telemetry — the machine as a principal

Each device signs in as itself, with a key that rotates and revokes. A command to
an offline device is delivered once, with acknowledgement, on reconnect. Readings
are thinned as they age. Write rate is #9's; the device principal is not.

**Gradable**: a revoked key's next reading is refused; a command queued for an
offline device runs once.

### 40. Newsletter — the suppression list that outlives the subscriber

A hundred thousand sends through the outbox at the provider's rate limit, bounce
and complaint webhooks, one-click unsubscribe (RFC 8058). **The sharp one**: a
forgotten subscriber must stay unsendable, so `forgetting.md`'s erasure has to
keep something — a hash of the address — and the question is whether that is a
declaration. Sending overlaps #15.

**Gradable**: forget a subscriber, re-import the list, and the address is not
mailed.

### 41. Mattermost — the mirror app, with a phone it does not own

*Added 2026-10-16. The proposal is `mirror-apps.md`; this row is its test case.*

**Why it is a stressor and not only a connector.** #24 is the same shape with
one ingress, a poll, and a sync that is a machine. Mattermost adds the two
ELA never needed: a WebSocket the app dials and must hold open, which neither
Target nor Receiver names (`mirror-apps.md` Q4), and a human's message that
must be posted as that human, so the app keeps a credential per user with no
SSO to lean on (Team Edition dropped it in v11). It was taken for
`FJS-D843`'s second `absent:` caller, and Team Edition has no history cap, so
the word was withdrawn instead (`FJS-D1180`). And it is the first mirror app built to be
left: the phone is Mattermost's until the mobile surface exists, so the exit
is part of the design rather than a wish.

**Gradable**: a message typed in `fli dev:tui` arrives on the phone as its
author and one typed on the phone lands in the terminal; the connector
removed, the app boots and every surface still lists.

## Not on this list, with reasons

- **Figma proper.** Canvas rendering is not a question about this framework; Mesa
  compiles to DOM and the interesting part of Figma is neither.
- **A social feed at scale.** The fan-out question is real and is already
  `analytics-and-warehouse.md`'s and 4.20's between them; a feed adds a follower
  graph and no new seam.
- **An ML training platform, a game, an IDE.** Each stresses a runtime this
  framework does not claim. A stressor that fails for a reason outside the thesis
  teaches nothing about the thesis.
- **A CRM.** `IDEAS/intent-recognizer.md` and `tenant-declared-fields.md` have
  already taken the two sharp questions out of it.
- **Airtable.** #22 and `tenant-declared-fields.md` between them already hold a
  tenant's schema as the product.
- **Ride-hail dispatch.** Split money is #11, a burst broadcast #38, a device
  principal #39, and an offer that expires is #30's hold.
- **An online store.** #11, #30 and #34 between them.
- **Video conferencing.** The half that questions this framework is built:
  KOS meetings (`~/code/KOBAMI/kos`, `web/src/lib/rtc.js`,
  `api/src/services/signals.service.ts`, `db/schema.lite` § 14) relay WebRTC
  signaling as `Signal` rows broadcast per recipient, with a poll fallback, and
  admit link holders without an account through a `meetingId` claim. The other
  half is a media server (an SFU for rooms past about six, recording,
  transcription), which is a runtime this framework does not claim.

## Gaps with no stressor yet

*Added 2026-11-27, from asking which of the hardest product shapes nothing above
covers. A read, not a run. The first three are candidates; the fourth is the
exclusion above, kept here so the four are read together.*

- **Concurrent text merge (CRDT or OT).** #4 Notion leaves the text merge out on
  purpose and Figma is excluded, so nothing has two people editing one value
  at once. Likely first break: a write that is an operation on a value rather
  than the value, against patch semantics that replace a field (Invariant 9).
- **A formula engine.** The Airtable exclusion covers a tenant's schema, not a
  cell computed from other cells and recomputed in dependency order on every
  write. #20 Dragonfly is the nearest grid. Likely first break: a column whose
  value is derived from other rows, with cycles refused.
- **Payroll and tax.** #7, #11 and #32 cover the money; nothing covers rules
  that change by jurisdiction and effective date. Likely first break: rerunning
  a past period under the rule in force then, not the rule in force now.
- **Video conferencing.** See above: the signaling half is KOS; the media half is
  out of scope.

---

## Setting one up

**A stressor lives OUTSIDE this repo.** Settled: the deliverable is filed
`FJS-###` ids and at most one design record, so a third application beside
`example` and `basecamp` would pay CI minutes and a `scaffold` phase forever for
a question asked once. `example` earns its place by being the kitchen sink every
package is driven through; a stressor is not that.

**Point it at the working tree, not at npm.**

```bash
cd /path/to/frontierjs/packages/cli && bun link   # once — `fli` on PATH, this tree
cd ~/work && fli new calendly --source local --full --yes
```

`--source local` writes `link:@frontierjs/*` specs and runs `bun link` in each
package the app needs, so an edit in the framework tree is live in the app with
no reinstall. **The default is `--source npm` and it is the wrong instrument
here**: a stressor exists to find what the tree cannot do, and a published
framework cannot be edited when it turns out it can't do it. Drop `--full` for a
narrower install; add `--site`, `--widgets` or `--extension` when the product
needs that surface — Calendly's public booking page is a `site/`.

**Give the agent both trees.** A scaffold already lands with two files for it —
`AGENTS.md`, the framework's half, and `CLAUDE.md`, the app's own, which imports
it — but both are written against the PUBLISHED framework, and a stressor is a
question about the working tree. An agent that cannot read that tree writes
around a seam instead of reporting it, which is the one outcome that makes the
whole exercise worthless:

```bash
cd ~/work/calendly && claude --add-dir /path/to/frontierjs
```

**Keep the original out of `bun run check`.** When the product being imitated
arrives as a `mockup/` (or `fixtures/`) beside `db/`, the scaffolded
`biome.json` lints it, and a prototype is never clean. Add the exclusion to the
scaffold's `biome.json` by hand, once: `"files": { "includes": ["!mockup",
"!fixtures"] }`. `mockup/` is a stressor convention, not an app one, so
neither `fli new` nor `@frontierjs/config/biome` carries it (`FJS-2764`).

**Start from a schema, and get it from the conversation rather than the
keyboard.** The `discovery` skill is for exactly this shape — a brief, a
transcript or a product described out loud, turned into `db/schema.lite` with
gates, transitions and tenancy declared rather than added later. For a stressor
the brief is the product being imitated, so *describe Calendly to it* and grade
what comes back: **the first finding is usually in that file**, before a line of
application code exists, because a construct the language cannot spell shows up
as a comment in the schema. `litestone import` is the other door when the
product being imitated has a public schema to read.

**Every stressor seeds one standing admin: `dev@knight.works` / `test1234`.**
It is the owner's login in every app, so the hour of ordinary use never starts
with *which account*. Phase 0 writes `db/seed-dev-admin.ts` and a
`db:seed:admin` script: idempotent, it creates the user or resets its password,
and gives it the app's top standing AND the tenant link the demo data sits
behind — an admin in no account sees no account. Prove it with `auth.login`,
not by reading the seed. Dev databases only, never a production copy.

Then the ordinary loop: `bun run dev`, `bun run check` (`fli check` + lint +
typecheck), and `fli tinker` to ask the database what it actually did.

**Report as you go, and report against the framework.** A seam that has no owner
is an `FJS-###` in this repo's `ISSUES.md` the hour it is found, not at the end —
half these exercises are abandoned mid-way and the finding is the only thing that
was worth having. **The register is worked through `fli`, run from inside the
framework tree** — from the app it finds no register: `fli find <terms>` answers *is it filed already* with ids
and titles, `fli amend <id> --detail "…"` adds a second sighting to the row
that names it, and `fli file --sev S3 --area <pkg> --title "…" --detail "…"`
files what is new — each takes the next id, the table and the date itself.
Measured over the first seven stressors: 712 calls and 1.35M characters of
output went to reading and patching `ISSUES.md` by hand (`FJS-1546`). A fix
lands in the framework tree with a drive in `example/`;
**the stressor itself proves nothing**, because nothing here runs it.

**Write each question in `PLAN.md` as `### Qn — <question>` with a
`**Status: …**` line under it, and name the ids its answer produced.** The
questions are worth collecting across runs (`stressor-questions.md`), and that
shape is what lets a reader extract them without keeping a second copy.

### What the first run learned about running one

*Folded back from the calendly stressor, 2026-09-21 — twenty-four ids and one
design record. Generic only; anything that was about scheduling stayed in that
app's `PLAN.md`.*

**One SESSION per phase, and let `PLAN.md` carry the rest.** Measured on the
first run: the conversation re-read **418M** tokens of itself against **3.9M**
of new file content — about 107:1 — because every turn re-reads everything
before it. A request costs in proportion to how much conversation precedes it,
not to how hard it is: the same size of request read **36M** of context mid-run
and **2.5M** after a compaction, fourteen times cheaper for comparable work. So
the plan file is not documentation, it is the HANDOFF, and a phase that ends
should end a session. Phase granularity and no finer — the ninth question was
answered well partly because the same session still held `FJS-D143` and the
first question's answer, and a boundary drawn per-task would have cost that.

**Keep `PLAN.md` under 32 KB; `fli check` grades it as `plan-size`.** A prototype
session runs a median 150 turns, so the one-session-per-phase rule above does not
hold in practice and the plan is paid on every turn (`FJS-1562`: 19 plans held
1.56 MB, read 3 times a session). A finished phase moves its found-record and
answered questions verbatim to `docs/plan-done.md` and leaves a stub under the
heading; a reader takes one section with `fli outline PLAN.md '<heading>'`.

**Give the sharpest question its own phase, before any screen exists.** Rank the
questions by what the answer is worth and run them in that order, not in the
order a product would be built. Calendly's hardest question needed no UI at all,
and a UI-first plan reaches it in week three or never. This is the single rule
that cost the most to learn and the one most worth copying.

**Name the question before building the feature, and pick the hard version of
the feature on purpose.** Reminders could be *24 hours before* or *08:00 on the
morning of, in the invitee's zone*. The first is easy precisely because a
duration needs no zone — building it would have produced a working feature and
no finding. When two shapes of a feature exist, the one that touches the seam is
the one to build, and saying so in the plan stops it being quietly traded away
later.

**Open every generated page once, and CHANGE a value while you are there.** A
walkthrough that only presses buttons with their default values proves the page
renders. It does not prove the page works: a `<Select>` whose handler discarded
what you picked survived a drive that pressed *Add window* without touching a
field. Type into every control, pick a non-default option, submit.

**An assertion about one layer is evidence about that layer and nothing else.**
A form was verified twice at the API — a `POST` without the field created the
row — and shipped unsubmittable, because the resource's `validate` step runs in
the BROWSER and refused first. If a person will use it through a screen, the
evidence has to come from the screen.

**Clearing a false candidate is a result, and it belongs in the row.** One of
the strongest-looking findings of the last run dissolved on measurement — a
queue's `delay` takes a duration while its table stores an instant, which looks
exactly like a known category error and turned out to be exact to the
millisecond. Writing *not a finding, measured, here is the number* into the row
is what stops the next person spending a day re-suspecting it. A weak row is
worse than none; a cleared suspicion is worth keeping.

**A gap needs a RULING, not only a row.** An `FJS-###` says *this cannot be
done*. It does not say whether it should be possible, so it sits `open` forever
and the next stressor re-derives it. The deliverable line says *and at most one
design record* for this reason — when the run is over, look at the ids and ask
which one is a decision wearing a bug report's clothes. Usually exactly one is.

**The run does not end when the phases do — and this is the cheapest phase
there is.** Seven of the last run's twenty-four ids were found AFTER it closed,
by somebody using the app for ordinary reasons. **Measured, per finding:** a
bug reported from the screen cost 20–55k output tokens and produced a filed id
apiece; the big open-ended build phases cost 100–210k each and produced ids at
several times the price. *Use your own app for an hour* reads like a nicety
until the ratio is on the page. Budget for it, and treat *the author using their own app for an hour*
as a phase rather than as an accident. It is also the only phase that finds the
failures that look like the product working: a page reporting *no times
available* over an API it never reached.

### What the second run learned

*Folded back from the connectteam stressor, 2026-09-22 — thirty-three new ids,
ten amended, seventeen suspicions cleared on measurement, and one design record
(`FJS-D349`). Generic only; the product's own answers stay in that app's
`PLAN.md`.*

**The hour of ordinary use needs a brief, because it is the one phase a person
runs.** The run ended its last agent phase with *an hour of ordinary use is
what's left*, and the person who opened the app found no menu (the nav is
hidden until sign-in), no account to sign in with, a tutorial for a home page,
the app on 8001 where the README says 8000 (the port broker moves off a port
another project holds), and a stale dev server from the morning still on 8010,
pointed at an API that was not running. None of that is a finding and all of it
cost the hour. Before handing over: the URL that is actually listening (`ss
-ltnp`, not the README), the seeded accounts with passwords, a scripted fake
week that names the moves, what to write down, and **the defects already filed
that are visible on screen** — the first thing reported was `[object Object]`
in the sites table, filed three phases earlier.

**Make the home page the overview of what has been built, and grow it every
phase.** Seven phases in, `/` was still the framework's tutorial, so the product
had no place to start from, and a person opening it could not tell what the run
had built. The first phase that ships a screen replaces the scaffold's page with
a dashboard. Every phase after that which builds a feature adds a tile for it:
a count of the thing it made, a link to its screen, and one line on what that
screen does. It is the map the person uses in the hour of ordinary use, and it
is also an instrument. The first time connectteam's was opened as an employee,
it showed her colleagues' DRAFT shifts, a read nothing had asked about because
no single screen put them side by side.

**Drive the dev server as well as the build, and in the person's browser.**
Phase 7's instrument drove the production build, which was right for its
question, and the device database never opened under `bun run dev` once. That is
because `--source local` places the framework's files outside Vite's root, and a
file reached by URL rather than by `import` (a worker, via `new Worker(new
URL(…))`) is refused with a 403 by `server.fs.allow`, while every imported
module beside it loads. The person uses the dev server, and Firefox. Firefox
named the failure on every click; Chrome, which every drive used, logged a
warning nobody read.

**A test that pins a defect goes red when the defect is fixed, so write it to
say that.** Three tests asserting `FJS-1216` (*a scoped client has no `$lock`*)
failed the gate when the framework tree gained the method, while `ISSUES.md`
still said `open`. Read as a regression, that red costs a session. A pinning
test's name or message should say *if this fails, re-measure `FJS-###` and amend
the row*, because that red is news about the tracker, not about the app.

**Change one thing per A/B.** `FJS-1281` was found only because a two-variable
comparison (`composed: true` and `populate` removed together) blamed the wrong
one, and the isolation run was what named `composed`. When an experiment moves
two things, the finding attached to it is a guess.

**Age a clock where it is kept, and never sleep through one.** Nobody can wait
out an eight-hour shift. The instrument listed every store that holds a
timestamp: the queue entry's `createdAt`, the list cache, the idempotency
claim, the session. It then aged each one in its own store, and restarted the
API to expire the claim held in memory. Mocking `Date` ages only the clocks
that read it, and the one left un-aged is the finding you did not get.

**The instrument is code, and it fails like code.** A drive that threw left a
browser holding its debug port, and the next run attached to that stale browser
and graded it. Kill by port rather than by pattern, close on every exit path,
and refuse a port that already answers.

### What the third batch learned

*Folded back from the clinical, expenses and pulse stressors (#31–33), run as
one batch 2026-10-30/31 — three apps, one agent each per phase, forty-one new
ids and three rulings (`FJS-D1698`–`D1700`). Generic only.*

**Write the pre-run guess under each question before measuring.** About half
of this batch's guesses were wrong at parse time — a shipped word existed
(`@seals`), a service existed (the trail is gated, not raw SQL), the suspected
flood did not happen — and the wrong guesses were the findings. A guess that is
not written down cannot be wrong on the record.

**Run every access question on both transports and on the system path, with a
third listener who must hear nothing.** A policy that holds over HTTP says
nothing about the socket; `asSystem()` walks past what users cannot; and a
broadcast that reaches nobody is indistinguishable from one correctly refused
unless a stranger's socket is on the drive (`FJS-3711` was found that way).

**A rule over a derived value has no row-grain home.** A count, a complement,
a threshold that differs per field: expect a service to hold it, and spend the
effort proving every OTHER read path is closed by construction, because that
is what the declaration can say (`FJS-D1700`).

**"Can the filter say X" has two answers: the grammar and the caller.** The
filter language reaches the conjunction; it cannot name the person asking
(`FJS-3725`), so the client carries a literal and the screen is an affordance.
Worth a row once.

**A model with no service answers 404 exactly like a refusal.** A screen that
lists nothing proves the route exists before it proves the gate (`FJS-3707`'s
first sighting read as a gate).

**A declaration that points a recorder at itself needs an idle-growth check.**
`@@trail` on the trail parsed, booted quietly and wrote 75 rows a second with
nobody asking (`FJS-3729`). Count rows, wait, count again.

**The seed and the clock are instruments and fail like them.** A period ended
at midnight of its last day, a reseed that did not delete the files, a sealed
fixture one drive consumed for every drive after. Order drives read-only first,
let each create what it signs, and reread the state a drive starts from before
believing a refusal.

**Put the expected answer in the drive and let a miss be the finding.** A
drive that records only what happened cannot be read as a verdict a week
later. Say in each found line whether a page was driven in a browser or only
graded as the data it is handed; those are different claims.

**Run the brief's script before handing it over.** Two of three briefs, written
from green drives, named an hour that could not run: no manager login, a link
that 404'd, a week composed from curl. The gaps a full set of green drives did
not see were all surfaces.
