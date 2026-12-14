---
id: compliance-from-the-seed
status: partial
dated: 2026-08-04
---

# Idea — Compliance derived from the seed

**Status: PARTIAL.** The permission diff (`litestone access --from`) and
support mode (`startSupport`/`endSupport`) have since shipped — §6 below is
now a pointer to support-mode's own documentation rather than open. No `@pii`
or `@retain`
attribute exists in the `.lite` grammar, and nothing generates any of the artifacts
below. Do not cite this file as describing behavior — see `VERIFYING.md`.

> **One neighbor DOES ship, added 2026-08-25** — and it is the closest thing in the
> tree to what item 5 below proposes, so read it before designing `@retain`. A
> `database` block takes `retention 30d`, and `tools/retention.js` deletes rows older
> than that from every model in the block carrying a `createdAt`. It is at the wrong
> granularity for this file (a database, not a field) and it is the shape a field-level
> version must not copy: the cutoff is `new Date(Date.now() - ms)` with `d` a flat
> 86,400,000, so there is no calendar and no day boundary, and it runs **once, at
> `createClient`** — a server that stays up never prunes again. `FJS-521`, and
> `IDEAS/time-and-recurrence.md` for why the boundary half cannot be settled here.

---

## The claim

Data-protection work — GDPR, CCPA, SOC 2 evidence — is a recurring, expensive,
manual engineering cost in every application, and every framework makes you do it by
hand for the same reason: **their authorization lives in handlers, so nothing can be
derived from it.** You cannot generate a data map from code that a caller might
route around.

FJS declares three things no other framework declares together:

- **who may read a column** — `@@gate`, `@guarded`
- **whose rows these are** — `@scoped`, and the FK/relation graph
- **where data leaves the building** — Conduit's declared targets

Add two attributes and the seed becomes a compliance artifact.

```
model User {
  email     String   @unique @pii(contact)
  ip        String?  @pii(identifier) @retain(90d)
  notes     String?  @guarded(5)
}
```

## What can be generated

### 1. A data map / Record of Processing Activities

Every field holding personal data, its category, its retention period, the minimum
gate level that can read it, and — via Conduit — which third parties receive it.
This is the document organizations currently maintain by hand in a spreadsheet that
is wrong within a month. Here it is `fli marshal:map`, regenerated on every schema
change, and **wrong is a build failure rather than a discovery during an audit**.

### 2. A subject access request that is correct by construction

"Export everything you hold about this person" is a traversal: start at the subject,
follow `@scoped` and the relation graph, collect every `@pii` field. The schema
already has the graph — `buildRelations()` reads it, and the browser already
consumes it. Today every app writes this by hand and misses three tables.

### 3. Erasure that actually cascades

Same traversal, with `onDelete` semantics the migration already encodes. The
interesting part is what erasure means for columns that *must* survive — an
`AuditEvent` that is `LOCKED` cannot be deleted even by `asSystem()`, which is
correct, and means the schema must be able to express **anonymize** distinctly from
**delete**. That is a ruling to make, not an implementation detail.

### 4. A permission diff on every pull request — **shipped 2026-08-15**

`fli test:access --from origin/main`, and the `access` phase of `bun run ci`,
which prints it per app on every run. Authorization-as-data means a change to who
can see what is **reviewable in a diff**, by a person who is not the author,
before it merges. No framework whose authz lives in middleware can offer this,
because the change is spread across files that do not look like permissions.

```
✗  WIDENS — this change hands callers access they did not have

Against `origin/main` — 5 widen · 0 undecidable · 1 narrow

  widens   model User      gate "4.4.5.6" → "2.4.5.6" — read drops to READER
  widens   model User      @@allow(read) removed
  widens   User.apiKey     @secret removed
  widens   User.role       @allow(write) removed
  narrows  model Order     @@allow(read) added
```

**It cost less than the parse of two schema versions this record budgeted, and
the design was not the obvious one.** `classifyPivot` already compared two
release surfaces, so the cheap move was to point it at the base ref — and that is
wrong, in a way worth recording: the pivot classifier grades *can N-1 and N serve
one database*, and on the five-widening change above **every finding is an
`expand`**, while the one change that narrows is its only `contract`. The two
axes are not correlated and not opposite; they are different questions over the
same declarations. So the finding carries both, one walk produces it, and
`classifyAccess` is a second grading rather than a second traversal — two walks
over one set of declarations being how two answers to one question drift apart.

Two things fell out of building it:

- **A field-level `@allow` was absent from the release surface entirely**, so
  `release:check` could not see it either. It is where the sharpest columns in
  this repo are guarded — `isSystemAdmin`, `role`, `isEmailVerified` — which made
  it the one omission that would have discredited the feature on its first real
  use. It is a compatibility change as well as a permission one, so both axes
  gained it.
- **The direction of a `@@transitions` change depends on whether the field was
  constrained at all.** The first transition declared on a free enum column
  refuses every other move; the second permits one more. The two read identically
  as a single added row and are counted per field instead.

What it deliberately refuses to answer is a predicate whose text moved:
`@@allow(read, total > 0)` → `total > 100` is reported as undecidable, because
two expressions are not comparable by reading them and a guess in this direction
is the one that ships. Same limit at the field level.

Not built: posting it as a PR comment. The workflow calls `scripts/ci.mjs` and
nothing else, deliberately, so a GitHub-shaped surface would be the first thing
in CI that does not run identically on a laptop.

### 5. The outbound surface report

Already half-argued in `IDEAS/offline-first-and-release.md` under FOSS hygiene:
Conduit's declared targets make "what does this app phone home to" answerable. Here
it joins the data map — a target that receives a `@pii` field is a processor, and
naming it is a legal requirement, not a nicety.

### 6. Support mode — bounded, audited impersonation — **shipped**

Built and argued in `IDEAS/shipped/support-mode.md`, proved by `example`'s `verify:support`.
What it adds to this file: the ceiling is the SUBJECT's standing, the trail names the
operator as actor and the subject separately, and an episode has a start, an end and a
reason — so a subject access request can answer *who looked at my record, when, and
why*, which is a stronger artifact than one that only lists the data.

## Why this is a wedge, not a feature

Compliance is the rare area where **the buyer is not the developer**. A framework
that emits a defensible data map, a working DSAR endpoint, and a permission diff in
CI is arguing to a different person than the one comparing DX. It is also the
clearest possible demonstration of why the schema-first bet was worth making —
these artifacts are impossible without it, not merely harder.

Adjacent, and worth stating: this is the same substrate `IDEAS/operational-edge.md`
wants for provisioning and `IDEAS/agent-surface.md` wants for tool scoping. All
three read the same declarations. Build the reader once.

## What would have to be built

1. **`@pii(category)` and `@retain(duration)` in the parser.** Grammar plus
   validation. Both are annotations with no runtime behavior at first, which makes
   them cheap and safe to land early — and every field annotated before the tooling
   exists is a field that does not need revisiting.
2. **`fli marshal:diff`** — parse two schema versions, diff the gate/guard tables,
   exit non-zero on a widening unless acknowledged. Genuinely small.
3. **The subject traversal** — one graph walk, shared by DSAR export and erasure.
4. **`fli marshal:map`** — the report, joining fields to gates to Conduit targets.
5. **Retention enforcement** — a Caravan job per `@retain`, which is the only piece
   with a runtime cost and should be opt-in. **A Caravan job and not a startup pass**,
   which is exactly where the shipping database-level `retention` went wrong
   (`FJS-521`) — and the clock belongs there by ruling, since unattended recurring
   work is the queue's (`FJS-D36`).

Proposed home: **not a package.** `@pii` / `@retain` are rules at the Data boundary
and ship as `.lite` syntax, the data map and DSAR as `fli` commands — `warden`'s
precedent ([`FJS-D147`](../DECISIONS.md#fjs-d147)). `marshal` stays the name of the
work (`IDEAS/map-packages.md`).

## Open questions

- ~~**Anonymize vs delete.**~~ **Answered 2026-10-10 (`FJS-D880`): A — derive it from the gate: erasure deletes a row whose delete gate admits SYSTEM, anonymizes it (each `@pii` field nulled, or blanked where required) where only the update gate does, and refuses naming the model where neither does.** `LOCKED` models cannot be deleted at all, by design. So
  the schema needs to say what erasure *means* per model, and the honest default is
  probably "refuse, loudly" rather than a silent partial erasure.
  - **A** — derive it from the gate: erasure deletes a row whose delete gate admits
    SYSTEM, anonymizes it (each `@pii` field nulled, or blanked where required) where
    only the update gate does, and refuses naming the model where neither does.
  - **B** — declare it per model, `@@erasure(delete | anonymize | refuse)`, with
    `refuse` the default for a model that declares nothing.
  - **C** — no anonymize: erasure deletes what it can reach and refuses the whole
    request when any reached model is undeletable; anything subtler is a hook.
  - **Recommend A** — the gate already states what SYSTEM may do to a row, so a
    per-model word restates it and can disagree with it. Refuse-loudly survives as
    A's third branch, and the data map prints which branch each model takes, so a
    derivation the owner did not intend is visible in the artifact rather than in
    an audit.
- ~~**Is `@pii` a category or a boolean?**~~ **Answered 2026-12-14 (`FJS-D657`): FJS-D657 ruled the attribute as @personal with an optional category from a closed list, and the parser reads it; this bullet predates that ruling.** A category (contact, identifier, financial,
  special) is what a data map needs, and a boolean is what people will actually
  write. Probably accept both.
  - **A** — category required: `@pii(contact)`, and a bare `@pii` is a parse error
    naming the categories.
  - **B** — the argument is optional: bare `@pii` parses, and the map lists the field
    as *uncategorized*.
  - **C** — boolean only, with categories assigned in a sidecar the map joins.
  - **Recommend B** — one attribute with an optional argument, not two spellings. The
    bare form is what people write first, and the map naming every uncategorized
    field keeps the gap from being silent; a later `fli check` can grade it.
- ~~**Does retention interact with `@@softDelete`?**~~ **Answered 2026-10-09 (`FJS-D719`): A — retention ignores soft deletion: the sweep runs unfiltered from `createdAt`, so a soft-deleted row ages out like any other. This is what the database-level pass in `packages/litestone/src/tools/retention.js` does, with a raw `DELETE` that never reads `deletedAt`.** A soft-deleted row still holds the
  data. This is exactly the kind of thing that is obvious in hindsight and missed in
  every hand-rolled implementation.
  - **A** — retention ignores soft deletion: the sweep runs unfiltered from
    `createdAt`, so a soft-deleted row ages out like any other. This is what the
    database-level pass in `packages/litestone/src/tools/retention.js` does, with a
    raw `DELETE` that never reads `deletedAt`.
  - **B** — soft deletion starts its own clock: a soft-deleted row is purged a
    declared period after `deletedAt`, on top of the `createdAt` window.
  - **Recommend A** — A is what ships, and it closes the gap the question names: no
    row outlives its window by being hidden. B is a purge-after-delete policy, a
    second retention noun, and waits for a product that wants deleted rows gone
    sooner than live ones.
- **Where does lawful basis live?** It is per-processing-purpose, not per-column, so
  it may not belong in the schema at all — possibly a sidecar file the map joins
  against. Resist putting non-derivable prose in the seed.
  - **A** — a sidecar beside the seed (`db/purposes.*`): each purpose names its basis
    and the models or fields it covers; the map joins it and refuses a name the
    schema does not have.
  - **B** — in the seed, as an argument: `@pii(contact, basis: contract)`.
  - **C** — nowhere in the tree: the map leaves a basis column for the owner to fill
    in the exported document.
  - **Recommend A** — basis is per purpose and not derivable, so it stays out of the
    seed, and a sidecar the map validates against the schema cannot drift silently
    the way C's exported copy does. The map also lists every `@pii` field no purpose
    covers.
- ~~**Does the map read a method's `input:` type?**~~ **Answered 2026-10-09 (`FJS-D720`): B — split by `read: true`: a field reached through a `read: true` method is *processed, not stored*; one reached through any other method is *processed, may be stored*.** A value that is processed and
  never kept already has a noun in the seed: a `type`, which has no table, named
  by a custom method's `input:` and enforced there by `validateInput`. Portal's
  search query is `type SearchQuery`, the input of all four search methods. The
  proposal is a rule, not a word: § 1 lists a `type` field reached through an
  `input:` as *processed, not stored*, and cites `read: true` (`FJS-D505`) on that
  method as the evidence that no framework store keeps it. A `type` declares a
  shape, not a retention, so code can still copy the value into a model, which
  is the same limit `@pii` has on a stored field. `FJS-D505`'s deferred option A,
  a *never keep* word on the input, is left with two consumers that do not exist
  yet: this map line and a `fli check` rule for an answer that echoes its input
  (`FJS-1403`, closed).
  - **A** — the rule as proposed: every field of a `type` reached through an `input:`
    is listed *processed, not stored*, citing `read: true` where the method has it.
  - **B** — split by `read: true`: a field reached through a `read: true` method is
    *processed, not stored*; one reached through any other method is *processed,
    may be stored*.
  - **C** — no: the map covers stored columns only, until `FJS-D505`'s deferred
    *never keep* word exists.
  - **Recommend B** — `read: true` is the only evidence that no framework store keeps
    the value, so stating *not stored* for a write method's input is the map being
    wrong without saying so. B costs nothing over A: `isReadMethod` already answers.
- **How does the map learn what a send carries?** § 5 says a target that
  receives a `@pii` field is a processor, and nothing in the seed or in conduit
  says which fields a send carries. This holds for every field, stored or not.
  Portal's query, which reaches five providers, is only the first case where it
  shows.
  - **A** — a conduit target declares what it receives, as field paths the map
    resolves against the schema. A new entry shows up in a diff, but a forgotten
    one is silent.
  - **B** — record at runtime what a send carried. More machinery, and it only sees
    paths that actually ran.
  - **C** — the map does not answer this, and says so per target.
  - **Recommend A** — with B as its test: § 4's diff grades a new `receives` as a
    widening, and a drive that records a send carrying a field its target never
    declared turns A's silent case red.
- ~~**Does a Rig declare its own PII?**~~ **Answered 2026-10-09 (`FJS-D721`): A — on its own fields: the rig's imported `.lite` fragment carries `@pii` like any model, and the map reads the composed schema, so it flows with no new mechanism.** It must — a billing rig contributes
  personal data to the consuming app's data map, and if that does not flow through,
  the map is wrong the moment anyone installs anything (`IDEAS/rigs.md`).
  - **A** — on its own fields: the rig's imported `.lite` fragment carries `@pii`
    like any model, and the map reads the composed schema, so it flows with no
    new mechanism.
  - **B** — a rig manifest listing its personal data, which the map merges.
  - **C** — the consuming app annotates the rig's fields itself, through
    `extend model X { … }`.
  - **Recommend A** — then C for a field the rig left unmarked. The fragment is
    already imported rather than pasted (`IDEAS/rigs.md` § build item 1), so the
    annotation travels with the field it describes; B restates the schema in a
    second file that drifts from it.

## See also

- `IDEAS/map-packages.md` — `marshal`, and the packages it shares substrate with
- `IDEAS/agent-surface.md` — the same declarations read for a different purpose
- `IDEAS/offline-first-and-release.md` — the outbound-surface command, in its
  original FOSS-hygiene framing
- `IDEAS/operational-edge.md` — `project:map --json` is the app model this extends
- `CLAUDE.md` § Bridge index — `buildRelations()`, `buildGate()`, and the `@guarded`
  behavior verified against a live db in the Basecamp entry
