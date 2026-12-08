---
id: vocabulary-ledger
status: proposed
dated: 2026-12-06
---

# Idea — the vocabulary ledger: what three vocabulary passes left open

**Status: PROPOSED.** Dated 2026-12-06. Do not cite this file as behavior — see
`VERIFYING.md`. It gathers the open calls from three passes that lived only in
artifacts, so `fli decisions` can list them:

- the Vocabulary Atlas (2026-10-07 to 10-09, rulings `FJS-D630`–`D638`,
  `D655`–`D663`, `D678`)
- `fli ws:terms`, the vocabulary measurement
- the `.lite` vocabulary audit (2026-11-24/25), which read the catalog's 138
  words as a data-modeling spec and drafted the four-axes-and-questions tree

The working view is the Vocabulary Ledger artifact; this file is the record.
Questions are ordered as they should be worked: Q1–Q4 cleared the small calls,
Q5–Q9 set the structure every later `.lite` word fits into, and Q10–Q14 are
placements inside that structure, so ruling one early risks ruling it twice.

## Phase 1 — Quick closes

Goal: clear the calls and fixes that depend on nothing else.
Done when: Q1–Q4 are ruled, `bun test test/catalog.test.ts` (litestone) and
`bun test test/terms.test.js` (cli) pass, and `rg -n 'driver (trail|jsonl)'
packages/litestone/docs` shows only mentions of the drivers as parked.

- [x] 1.1 `@rank` placement — Q1
- [x] 1.2 `@@external` to the shape axis — Q2. `AXES` in
  `packages/litestone/src/core/catalog.js`; evolution now holds `@deprecated`
  alone.
- [x] 1.3 Audience parked — Q3
- [x] 1.4 `fli ws:terms` counts JS globals and TypeScript utility types as
  external. `Record` (`Record<K, V>`, 47 packages) was the most-spread
  "unnamed concept"; `EXTERNAL` in `packages/cli/core/terms.js`.
- [x] 1.5 Regenerate `repo-terms.html`
- [x] 1.6 UI rows that css defines — Q4. Fourteen blank `open` rows removed
  from `VOCABULARY.md`; each word now reads `blessed` from
  `packages/css/vocabulary.json`.
- [x] 1.7 Retire the parked trail driver from the litestone docs (`FJS-D936`).
  A fleet-wide trail under `strategy database` has no SQLite spelling yet
  (`FJS-2912`), and the docs say so rather than invent one.
  - Every fence teaches `database audit { … model AuditTrail }` with a
    `@@db(audit)` model and `@@gate(8)`. Running the SQLite trail disproved
    four jsonl-era claims: `@@allow` on a trail model, `where: { $raw }`,
    `aggregate`/`groupBy` and `onQuery` all work on it.
- [x] 1.7a The rest of the jsonl-era prose, which reads as live: README.md
  (comparison table, `backup`), `docs/internals.md` (repeats "trail models are
  never scoped"), `gotchas.md`, `validate.md`, `studio.md`, `replication.md`,
  `testing.md`, `getting-started.md`, litestone `CLAUDE.md`, `hazards.md`,
  `references/AuditTrail.lite`, and the `data-hazards` skill's
  every-process-writes bullet.
  - Plus `AGENTS.md`'s scalar-operators sentence and three `litestone` help
    strings. What stays describes the parked code as parked; the skill keeps
    the jsonl-index lock hazard as the record for reviving the driver. A
    `backup` writes `audit.db` for a SQLite trail; `replicate` was not run
    (litestream 0.3.4 here, the CLI needs 0.5).
- [x] 1.7b Q15: the catalog labels `jsonl` and `trail` parked wherever it
  prints the `driver` values (`valueLabel` in `catalog.js`, read by
  `explain`, the three snapshots and `spec-draft`).
- [x] 1.8 The third protection question. `catalog.snapshot.md` § What the trail
  keeps, rendered from `trailMarksOf` over a parsed probe.
- [x] 1.9 The audit's no-ruling list: the `@@trail` arity string, `while:` /
  `unless:` in the catalog, `explain @opaque`'s page, `--help`, litestone's
  `PROJECT_STATE.md`, the failure-mode table in `access-control.md`.
  - `@@trail` offers `reads: true` (the model default is false);
    `@@transitions` names `while:`/`unless:`; `encryption.md` gained an
    `@opaque` section; `--help` gained six `migrate`/`tenant` commands; one
    access-control bullet said a missing read capability returns an empty
    list, and it throws. `PROJECT_STATE.md` was already right.

## Open questions

- ~~**Q1 — Which question does `@rank` answer: Identity or Value?**~~ **Answered 2026-12-06 (`FJS-D2493`): A — Identity, beside `@sequence`: both take `scope:` and hand out a position within it.**
  - **A** — Identity, beside `@sequence`: both take `scope:` and hand out a
    position within it.
  - **B** — Value: a rank is a value the person sets by dragging.
  - **Recommend A** — the two words do one job at two granularities, and the
    catalog already groups both under `identity`, so A moves nothing today.
- ~~**Q2 — Which axis holds `@@external`?**~~ **Answered 2026-12-06 (`FJS-D2494`): A — shape, beside `@@db`: it says where a table lives, which is the Storage question.**
  - **A** — shape, beside `@@db`: it says where a table lives, which is the
    Storage question.
  - **B** — evolution, as `FJS-D733` placed it.
  - **Recommend A** — `@@external` states where a table comes from, not how a
    shape changes. D733 kept it on evolution partly so the axis held a word;
    `@deprecated` holds that place now.
- ~~**Q3 — Audience, four senses live.**~~ **Answered 2026-12-06 (`FJS-D2495`): A — leave the row `open` until a use forces a ruling.**
  - **A** — leave the row `open` until a use forces a ruling.
  - **B** — rule a sense now.
  - **Recommend A** — the atlas's rule for the rows it left open on purpose;
    Stressor, Session and Account were each ruled when a use arrived
    (`FJS-D680`).
- ~~**Q4 — A blank root row for a word a package vocabulary defines.**~~ **Answered 2026-12-06 (`FJS-D2496`): A — delete a root row in Home UI that states nothing (no Under, no Means) when `packages/css/vocabulary.json` defines the word in the same sense; css's row is the definition. A row that states a placement (Switch under Select task) or belongs to another Home (Table, Field, Row) stays.**
  - **A** — delete a root row in Home UI that states nothing (no Under, no
    Means) when `packages/css/vocabulary.json` defines the word in the same
    sense; css's row is the definition. A row that states a placement (Switch
    under Select task) or belongs to another Home (Table, Field, Row) stays.
  - **B** — keep the rows and bless each one by hand.
  - **Recommend A** — the root file's own rule is *defined in one place,
    measured in another*; a blank `open` row outranks css's blessed one and
    reports a decided word as undecided.
- **Q5 — Do questions replace the catalog's groups?** The groups were written
  as the question an author arrives with and have drifted: `shape` holds 28
  words, and `@label` sits under "Refuse a bad value" though it refuses
  nothing. The audit's draft tree has 19 questions under the four axes.
  - **A** — replace `GROUPS` with one question per row, each question under
    one axis.
  - **B** — keep the groups and add a question column beside them.
  - **Recommend A** — three classifiers (question, tier, axis) rather than
    four, and the group column is the one that would drift.
    `catalog.test.ts` can then check that each question sits under one axis.
- **Q6 — The noun for the second level under an axis.**
  - **A** — question.
  - **B** — facet.
  - **C** — concern.
- **Q7 — How a schema-declared function is called.** `slug(text)` is called as
  `@slug(name)`, and the built-in cleaner is bare `@slug`; a new built-in can
  change what an app's existing attribute means. `function` has one real use.
  - **A** — a namespaced attribute: `@fn.slug(name)`.
  - **B** — a value expression: `= slug(name)`.
  - **C** — leave the namespace shared.
- **Q8 — Revisit `FJS-D1095`: what `scope` means.** Five senses: the top-level
  serialization key, `@@scope` (a named filter), `@scoped` (a per-viewer
  edge), `scope:` (a partition argument on `@sequence`, `@rank`, valueset,
  `@@extensible`) and the label on `@@capabilities`. D1095 kept the collision.
  - **A** — keep `scope:` as the partition argument only, and give the
    projection, the named filter (`@@filter` or `@@named`) and the per-viewer
    edge their own nouns.
  - **B** — keep D1095.
- **Q9 — One word for a time anchor.** `from` is a validity start
  (`@@effective`), a retention origin (`@@retention`), a transition's
  from-state and the `@from()` derivation.
  - **A** — `from:` in both `@@effective` and `@@retention`.
  - **B** — `since:` in both.
  - **C** — leave each as it is.
- **Q10 — Six ways to compute a value.** `@computed`, `@transient`,
  `@derived`, `@generated`, `@from` and a function call; the audit reads the
  real split as computed on read or stored on write. Waits on Q5 and Q7.
- **Q11 — Where a validation rule is enforced.** `@gt(0)` is checked by the
  client only, `@check("x > 0")` by the database only, `@validate` in code,
  `@required(where:)` in both.
  - **A** — one option or model default meaning "back this with a CHECK".
  - **B** — print each word's reach in the catalog and add no word.
- **Q12 — Two comparison pages.** "This row goes away" (soft delete, expiry,
  retention, commitment — where `@@lifetime` is decided) and "what happened"
  (the trail, `$audit`, events, history, `onQuery`). Uses Q9's word.
- **Q13 — Do views join the catalog?** `@@sql`, `@@materialized` and
  `@@refreshOn` parse and have no row.
  - **A** — each becomes a catalog word.
  - **B** — they are named as an escape hatch outside the catalog.
- **Q14 — A Combinations table printed from the parser's refusals**, listing
  every contradiction the parser accepts silently today. Built after Q5–Q13,
  from the settled words.

- ~~**Q15 — The parked drivers in the catalog's `database` row.**~~ **Answered 2026-12-06 (`FJS-D2497`): C — keep both values and label each one parked (`FJS-D936`) wherever the catalog prints them, so `explain` and the editor steer a new schema to sqlite. `example/db/schema.lite` still declares `driver trail` until `FJS-2912` gives a fleet-wide SQLite trail a spelling; C keeps the catalog agreeing with it.** Its `driver`
  values still list `jsonl` and `trail`; the parser accepts both with a
  warning (`FJS-D936`).
  - **A** — drop them from the values list, so the catalog offers only what
    an app may declare.
  - **B** — keep the list a mirror of what the parser accepts.
  - **C** — keep both values and label each one parked (`FJS-D936`) wherever
    the catalog prints them, so `explain` and the editor steer a new schema
    to sqlite. `example/db/schema.lite` still declares `driver trail` until
    `FJS-2912` gives a fleet-wide SQLite trail a spelling; C keeps the
    catalog agreeing with it.
  - **Recommend C** — A makes the catalog disagree with the one live schema
    until FJS-2912 lands, and B leaves nothing telling a new schema not to
    start a use.

## Later

Nothing above depends on these; each waits for a use that forces it.

- The atlas's wave 6 papers: content lifecycle, and navigation and journeys (a
  UI-side Flow). Rig as a bounded context is `IDEAS/rigs.md`, still proposed.
  Inbound integration shipped (`FJS-D899`, `FJS-D1087`).
- `FJS-D678`'s qualify rules (origin of truth / HTTP origin, business domain /
  DNS domain) and Signal's telemetry sense have no check.
