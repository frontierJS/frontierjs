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

This file is the only record; the draft tree is its appendix.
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
  nothing. The audit's draft tree has 19 questions under the four axes
  (§ Appendix — the draft question tree).
  - **A** — replace `GROUPS` with one question per row, each question under
    one axis.
  - **B** — keep the groups and add a question column beside them.
  - **Recommend A** — three classifiers (question, tier, axis) rather than
    four, and the group column is the one that would drift.
    `catalog.test.ts` can then check that each question sits under one axis.
- **Q6 — The noun for the second level under an axis.**
  - **A** — question. Q5 already words the groups as "the question an author
    arrives with", and the audit's draft tree is called questions.
  - **B** — facet.
  - **C** — concern.
  - **Recommend A** — it is the word the catalog's own rows already use, so no
    noun is coined; B and C are new words, and *concern* also carries the
    general "separation of concerns" sense. Confidence 2. Ruling Q5 B (keep
    the groups) leaves this moot.
- ~~**Q7 — How a schema-declared function is called.**~~ **Answered 2026-12-14 (`FJS-D2544`): D — leave the namespace shared and refuse at parse a declared function whose name is a built-in attribute (`function slug` beside `@slug`), naming the clash, so a built-in that arrives later in a new release stops the schema loudly instead of changing what `@slug(name)` means.** `slug(text)` is called as
  `@slug(name)`, and the built-in cleaner is bare `@slug`; a new built-in can
  change what an app's existing attribute means. `function` has one real use.
  - **A** — a namespaced attribute: `@fn.slug(name)`.
  - **B** — a value expression: `= slug(name)`.
  - **C** — leave the namespace shared.
  - **D** — leave the namespace shared and refuse at parse a declared function
    whose name is a built-in attribute (`function slug` beside `@slug`), naming
    the clash, so a built-in that arrives later in a new release stops the
    schema loudly instead of changing what `@slug(name)` means.
  - **Recommend D** — it moves no caller and adds no syntax, and it turns the
    silent failure (question 9: nothing says it changed) into a refusal. A
    moves the one real use and adds a prefix every reader must learn; B adds an
    expression sublanguage for one use. Reopen A if a second use appears.
    Confidence 2. Measured 2026-12-13: a built-in's name wins, and
    `function lower` beside `@lower(name)` fails with `Unexpected token '('`,
    which names neither word. `slug` is the one name the parser lets through
    as a call (`parser.js:1362`), and `schema.md` § functions teaches
    `function slug`, so D exempts `slug` or renames that example.
- ~~**Q8 — Revisit `FJS-D1095`: what `scope` means.**~~ **Answered 2026-12-14 (`FJS-D2545`): B — keep D1095.** Five senses: the top-level
  serialization key, `@@scope` (a named filter), `@scoped` (a per-viewer
  edge), `scope:` (a partition argument on `@sequence`, `@rank`, valueset,
  `@@extensible`) and the label on `@@capabilities`. D1095 kept the collision.
  - **A** — keep `scope:` as the partition argument only, and give the
    projection, the named filter (`@@filter` or `@@named`) and the per-viewer
    edge their own nouns.
  - **B** — keep D1095.
  - **Recommend B** — `FJS-D1095` ruled this on Rails, Laravel and Sequelize
    precedent: both senses live there, told apart by position, and the rename
    costs 167 hits across 54 files. The new senses (`@scoped`, the
    `@@capabilities` label) are a reason to write the senses down in the
    catalog, not to move a word. Reopen A when a reader is shown to misread
    one for another. Confidence 2.
- **Q9 — One word for a time anchor.** `from` is a validity start
  (`@@effective`), a retention origin (`@@retention`), a transition's
  from-state and the `@from()` derivation.
  - **A** — `from:` in both `@@effective` and `@@retention`.
  - **B** — `since:` in both.
  - **C** — leave each as it is.
  - **Recommend A** — `@@effective` already spells its window `from:`/`to:`,
    and `@@retention` already spells its origin `from:`, so A is what both say
    today and costs no caller; B would break `from:`/`to:` into
    `since:`/`to:`. The remaining senses (a transition's from-state,
    `@from()`) are told apart by position and stay. Confidence 2.
- **Q10 — Six ways to compute a value.** `@computed`, `@transient`,
  `@derived`, `@generated`, `@from` and a function call; the audit reads the
  real split as computed on read or stored on write. Waits on Q5 and Q7.
- ~~**Q11 — Where a validation rule is enforced.**~~ **Answered 2026-12-14 (`FJS-D2541`): B — print each word's reach in the catalog and add no word.** `@gt(0)` is checked by the
  client only, `@check("x > 0")` by the database only, `@validate` in code,
  `@required(where:)` in both.
  - **A** — one option or model default meaning "back this with a CHECK".
  - **B** — print each word's reach in the catalog and add no word.
  - **Recommend B** — `FJS-D506` already ruled the case this question leads
    with: `@gt`, `@gte`, `@lt` and `@lte` each emit a CHECK, the way `@scale`
    and `@money` do. It is not built (`FJS-4806`, measured 2026-12-13:
    `price Int @gt(0)` emits no CHECK). Building it closes that gap with no
    new word, so A would restate a ruling as an option. B then prints what is
    left, such as `@validate`, which runs in code and cannot be a CHECK.
    Reopen A when the reach column shows a gap that has bitten an app.
    Confidence 2.
- **Q12 — Two comparison pages.** "This row goes away" (soft delete, expiry,
  retention, commitment — where `@@lifetime` is decided) and "what happened"
  (the trail, `$audit`, events, history, `onQuery`). Uses Q9's word.
- **Q13 — Do views join the catalog?** `@@sql`, `@@materialized` and
  `@@refreshOn` parse and have no row.
  - **A** — each becomes a catalog word.
  - **B** — they are named as an escape hatch outside the catalog.
  - **Recommend A** — they parse and are documented as a model kind, so a row
    is the derivable answer, and B keeps a second list of what the parser
    accepts that the catalog does not, which is the silent gap Q14 exists to
    close. Confidence 2. Unproved: whether `catalog.test.ts` already fails on
    a parsed word with no row.
- **Q14 — A Combinations table printed from the parser's refusals**, listing
  every contradiction the parser accepts silently today. Built after Q5–Q13,
  from the settled words.
- **Q16 — Which question does `@@fts` answer: Storage or Reads?** The draft
  files it under Storage and notes it also reaches Reads: it builds an index
  and adds a way to read. Placed in the word-by-word audit.
  - **A** — Storage.
  - **B** — Reads.
- **Q17 — Is `@@rate` a Data word at all?** It caps how many rows may share a
  key, over a time window or as a live count (`FJS-D2295`). The draft files it
  under Rule. Placed in the word-by-word audit.
  - **A** — a Data word: it stays in the language, under a question.
  - **B** — not a Data word: the limit moves out of `.lite`, which reopens
    `FJS-D2295`.
- **Q18 — `on:` means three things.** `@@commitment(on:)` names a clock column,
  `@@sync(on:)` names operations, and `@stale(on:)` names relation paths.
  - **A** — rename them apart, so `on:` has one sense.
  - **B** — keep all three; the word it sits on tells them apart.
- **Q19 — `by:` means three things.** On `@stamps` it names the column that
  records who, on `@@retention` the keys a rollup groups by, and on
  `@@relator` the column that tells repeats apart.
  - **A** — rename the senses apart.
  - **B** — keep `by:`; each reads as "keyed by" where it sits.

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

## Appendix — the draft question tree

The draft Q5 decides on, dated 2026-11-24. **It is not adopted**, and no
ruling in `DECISIONS.md` covers the questions; the axis of each word is ruled
(`FJS-D733`, `FJS-D2494`) and lives in `AXES` in
`packages/litestone/src/core/catalog.js`. It places 140 of the catalog's 148
rows. The eight scalar-type rows (`String`, `Int`, `Float`, `Boolean`,
`DateTime`, `Json`, `Bytes`, `File`, added 2026-12-22, shape axis) have no
question yet. A dagger marks a battery word. A word written "(move)" is the
word at move grain, and "(field)" its field form.

The owner's calls on the draft, 2026-11-25, provisional on Q5:

1. The cleaners `@trim` `@lower` `@upper` `@slug` sit under Format. Format
   tidies values as well as refusing them, and Derivation covers only values
   something other than the caller supplies.
2. Conflict stays its own question.
3. `@regex` stays in Format. Rule's test reads "The author writes the rule as
   an expression or code".
4. Value stays one question. `enum` is a fixed list of literal values written
   in the schema; `valueset` takes its values from another model's rows, with
   an optional `where`; `@values(S)` is how a column uses a `valueset`, the
   same declare-then-use pair as `type T {}` and `Json @type(T)`.

### shape

Read in three parts. Meaning (Identity, Value, Relation, Derivation): changing
the word changes what is true about the data. Validation (Format, Bound, Rule):
it governs future writes and rewrites no stored row. Form (the other four): it
changes nothing that is true about a row.

| Question — asks | Definition | Test | Words |
| --------------- | ---------- | ---- | ----- |
| **Identity** — which row is this? | How a row is keyed and told apart from its siblings, including its number or position within a scope. | It changes how a row is found, numbered or ordered. | `@id` `@unique` `@sequence` `@rank` `@@id` `@@unique` |
| **Value** — what kind of value does this field hold? | The domain beyond the SQL scalar: money, units, coordinates, embeddings, closed and open sets, typed JSON. | It changes what the value means or how it is represented. | `enum` `valueset` `type` `@big` `@scale` `@money` `@unit` `@point` `@vector` `@zoned` `@values` `@type` `@@extensible` |
| **Relation** — which other rows does it reach? | Links between rows and their shape: foreign keys, exclusive arcs, relators, edges. | It names or constrains a link to another model. | `@relation` `@edge` `@scoped` `@@arc` `@@relator` |
| **Derivation** — who produces this value? | Value flow: a default, the database, app code, another row, or a caller value with no column. | Something other than the caller supplies the value. | `function` `@default` `@from` `@stale` `@computed` `@transient` `@derived` `@generated` `@digest` |
| **Format** — what form must the value take? | Text tidied into form, or a named or written pattern it has to match. | It rewrites a value into a form, or refuses one by its form, whatever its size. | `@trim` `@lower` `@upper` `@slug` `@email` `@url` `@phone` `@accept` `@date` `@datetime` `@time` `@zone` `@cron` `@regex` `@startsWith` `@endsWith` `@contains` |
| **Bound** — what size, range or count must it fall within? | Presence, length, numeric and date ranges, and the number and uniqueness of items in a list. | It refuses a value for being missing, too small or too large. | `@required` `@length` `@lt` `@lte` `@gt` `@gte` `@minItems` `@maxItems` `@uniqueItems` |
| **Rule** — what written rule must the row or rows satisfy? | An expression or a function over one value, one row, or a set of rows. A field word and its `@@` form are one fact (`FJS-D1094`). | The author writes the rule as an expression or code. | `scope` `@check` `@validate` `@@exclude` `@@rate` `@@check` `@@validate` |
| **Storage** — where and how is it stored? | Database file, physical names, indexes, collation, full-text search, strictness, tables the app does not create. | It changes the file or the physical layout, not the meaning. | `database` `@map` `@collate` `@@index` `@@map` `@@external` `@@noStrict` `@@fts` `@@db` |
| **Reads** — what does a read return, by default and by name? | Views and their refresh, named filters, and what a plain read leaves out unless asked. | It changes a read's result without depending on the caller or the clock. | `view` `@omit` `@@hasTemplates` `@@scope` |
| **Presentation** — how is it shown to a person? | Captions, the column a picker shows, the editor a form uses. | It changes no stored value and refuses nothing. | `@label` `@syntax` `@@label` |
| **Composition** — how is the schema put together? | Models, traits and their splicing, extensions, imports, overrides. | It adds or rearranges schema, not rows. | `import` `model` `trait` `extend` `@override` `@@trait` |

Exclusions: Identity not the physical column name (Storage). Value not whether
one value is acceptable (Validation) or its caption (Presentation). Relation not
a value read across a link (Derivation). Derivation not who and when stamps
(Record) or the caller's own value tidied (Format). Format not how long or big
(Bound). Bound not a rule written as an expression (Rule). Rule not how a row
changes over time (Change) or rules keyed to the caller (Permissions). Storage
not what happens to existing rows when the shape changes (Migration). Reads not
visibility keyed to the caller (Permissions) or time (Lifetime). Presentation
not what the value means (Value). Composition not typed JSON shapes (Value) or
functions (Derivation).

### access

| Question — asks | Definition | Test | Not | Words |
| --------------- | ---------- | ---- | --- | ----- |
| **Permissions** — who may read, write or move it? | Rules keyed to the caller: gates, policies, tenancy, capabilities, system-only columns, claims, bulk export. | The answer changes with who is asking. | The form a value is held in (Protection). | `tenancy` `claim` `@guarded` `@system` `@capability` `@allow` `@@capabilities` `@@gate` `@@export` `@@allow` `@@deny` `@@require` `@@tenant` `@@auth` `@gate` (move) `@allow` (move) `@system` (move) |
| **Protection** — in what form is the value held, and logged? | Encryption, one-way hashing, digests, and the form a value takes in the trail. | The stored or logged bytes are not the value. | Who may read it (Permissions), though `@encrypted` reaches both. | `@encrypted` `@hashed` `@opaque` `@redacted` `@secret` |
| **Privacy** — is this about a person, and what does that oblige? | Personal-data categories, models whose rows are people, models that must never be attributed. | It states a legal fact that drives forgetting, export or redaction. | The mechanism that redacts (Protection). | `@personal` `@@person` `@@anonymous` |

### life

| Question — asks | Definition | Test | Not | Words |
| --------------- | ---------- | ---- | --- | ----- |
| **Change** — how may the row change? | Stages and the moves between them, seals, moves the system owes at a time, columns that never change or only grow. | It constrains the next write by the row's current state. | A refusal of one value on its own (Validation). | `@immutable` `@monotonic` `@sealed` `@@commitment` `@@transitions` `@seals` (move) |
| **Lifetime** — when does a row stop being seen, and what goes with it? | Soft delete, expiry, effective windows, retention, the fate of children and stored files. | Time or deletion decides whether a plain read sees the row. | Read defaults with no clock (Reads). | `@hardDelete`† `@keep` `@@softDelete` `@@expires` `@@effective` `@@retention` |
| **Record** — what is remembered about a write? | On the row (who and when), beside the row (earlier versions), or in another database (the trail). | It keeps a fact about a write that the write did not ask to store. | The form a logged value takes (Protection). | `@updatedAt` `@updatedBy` `@createdBy` `@keepVersions`† `@history` `@trail` `@@trail` `@@createdBy` `@@updatedBy` `@stamps` (move) |
| **Conflict** — when two writes collide, which one wins? | The other writer is a source: another session, an offline device, a Provider of record, or the app's own column on a mirror. | It decides between writes made without seeing each other. | A refusal any single writer could trip (Validation). | `@local` `@version` `@@sync` `@@mirror` |

### evolution

| Question — asks | Definition | Test | Not | Words |
| --------------- | ---------- | ---- | --- | ----- |
| **Migration** — what carries a change of shape? | What happens to the rows a schema change reshapes, and which columns are on their way out. The migration operations `rename`, `backfill` and `split` carry it (`FJS-D603`). | It decides which values survive a rename, a new required column, or a dropped one. | Where a table lives or who creates it (Storage). | `@deprecated` |

### Not catalog words

The draft also places six spellings that parse and have no catalog row:
`@@sql`, `@@materialized`, `@@refreshOn` under Reads (Q13); `while:` and
`unless:` under Change; `@@expr` under Derivation.
