---
id: import-intent
status: proposed
dated: 2026-11-28
---

# Idea — `litestone import` generates litestone's own words

**Status: PROPOSED. Nothing here is built.** Dated 2026-11-28. The counts are a
name-match over the eighteen corpus fixtures on this date and are leads, not
measurements of precision. See `VERIFYING.md`.

## The gap

`litestone import` writes only what the source schema stated: `@map`, `@default`,
`@relation`, `@@index`, `@id`, `@@check`, `@@unique`, `@big`, `@@arc`, `@scale`.
Across the 18 corpus fixtures (1,500+ models), litestone's own vocabulary appears
once, in hand-written `chinook.lite`. `packages/litestone/docs/import.md` § After the import says so:
the source had nowhere to say an access rule or `@@softDelete`, so the output is a
plain ORM.

The output is therefore a faithful port and a poor example. A person porting a real
app gets no hint where litestone would say more, and the corpus never exercises those
features against shapes this project did not invent.

| Column shape in the corpus | Count | The word a person would write |
| --- | --- | --- |
| `deleted_at` / `discarded_at` | 90 | `@@softDelete` |
| `email` | 186 | `@email` |
| password / digest / hash | 64 | `@hashed` |
| `token` | 167 | `@secret` or `@encrypted` |
| tenant-style FK (`accountId`, `teamId`, `organizationId`, …) | 549 | `@@scope` / tenancy |
| `status String` | 31 | an enum, perhaps `@@transitions` |

## The proposal

**The importer generates the attribute**, not just a report of it. The owner leans
generate (2026-11-28); the report-only form, graded `noted` like
`polymorphic-candidate` in `src/import/polymorphic.js`, is the fallback for a
pattern whose evidence is too weak.

Every generated attribute is still recorded in `gaps.json`, so the person can audit
what was inferred and strip it. That keeps the refusal list the artifact
(`packages/litestone/test/fixtures/corpus/README.md`) while the `.lite` becomes a
real example.

**Why generation is not free.** Several of these words change behavior, so a wrong
guess changes what the app does, not only what the schema says:

- `@@softDelete` changes every read. Strong evidence exists: Mastodon's 43 partial
  uniques `where deleted_at IS NULL` are the source stating soft-delete in its own
  words, and they are the uniques the importer currently drops.
- `@hashed` changes every write. A Devise/`has_secure_password` column already holds
  bcrypt digests; whether `@hashed` verifies them or double-hashes is Q4.
- `@email` is a validation; an existing malformed row refuses on its next update.
- `@encrypted` needs a key and a data migration; `@secret` does not.
- Tenancy needs a claim design the source cannot supply.
- An enum needs its values; only a SQL `CHECK (status IN (…))` carries them.

## Open questions

- **Q1 — Does `litestone import` generate litestone's words by default, or
  behind a flag?** Owner leans generate (2026-11-28); a lean, not a ruling.
  Rule this after Phase 0.
  - **A** — generate by default for the words that only annotate or validate
    (Phase 2: `@email`, `@secret`, enums from `CHECK … IN`), and keep
    `@@softDelete`, `@hashed` and tenancy report-only, graded `noted`, until
    Phase 0 measures them. Every generated line keeps its `gaps.json` row.
  - **B** — generate only behind a flag on `litestone import`. Cost: a flag is
    a convention, and it records nothing the `gaps.json` row does not.
  - **C** — report only: every pattern graded `noted`, as
    `polymorphic-candidate` is, and nothing generated. Cost: the `.lite` stays
    a plain ORM and a poor example, the gap this paper exists for.
  - **Recommend A** — it is the owner's lean, and it follows
    `polymorphic-candidate` (`src/import/polymorphic.js`) for exactly the
    words whose wrong guess changes behavior; a flag adds a convention and
    records nothing. Confidence 2.
- **Q2 — What grade does an inferred attribute take in `gaps.json`: a new
  `inferred` grade, or `changed`?** Rule before Phase 2.
  - **A** — a new grade, `inferred`, in `src/import/tiers.js`, beside
    `changed`, `lost` and `noted`.
  - **B** — `changed`: the output says something the source does not, which is
    that grade's definition (`tiers.js:16`). Cost: `--strict` fails on
    `changed` alone (`tiers.js:23`), so every import that generates a word
    fails it.
  - **C** — `noted`. Cost: a generated line reads as "nothing lost and nothing
    changed", which it is not.
  - **Recommend A** — a generated line graded `changed` or `noted` cannot be
    told from a stated one in the summary count, and `--strict` keeps meaning
    what it means now. Confidence 2.
- **Q3 — What counts as evidence for a pattern: the name alone, or the name
  plus a shape the source states (`deleted_at` plus a partial unique on it;
  `email` plus `@unique`)?**
  - **A** — the name alone, as the table above counts.
  - **B** — the name plus a shape the source states, per pattern: `deleted_at`
    a nullable timestamp with a partial unique or index `WHERE deleted_at IS
    NULL`; `email` a `String`; an enum a `CHECK (status IN (…))`. A name with
    no shape is reported `noted` as a candidate and generates nothing.
  - **C** — B, with Phase 0's measured false-positive rate setting a bar each
    pattern must clear before it generates. Cost: a number to keep current per
    pattern as the corpus grows.
  - **Recommend B** — it is how `polymorphic.js` already reads: a `*Type`
    name counts only paired with an id column holding no foreign key
    (`polymorphic.js:39`, `:87`), and the paper's one strong case is a shape,
    Mastodon's 43 partial uniques. Phase 0 still measures B; C is the reopen
    path if it shows a shape is not enough. Confidence 2.
- **Q4 — What does the importer write for a column already holding bcrypt
  digests, given `@hashed` is not safe over one?** Probed 2026-12-13 on a
  temp SQLite file: `@hashed` is a keyed HMAC-SHA256 stored as
  `v2h.<kid>.<digest>` (`src/core/encryption.js:263`) and recognizes no
  bcrypt prefix. A row holding `$2b$…` is left as it is by an unrelated update
  and never read back; a `where` on the plaintext finds no legacy row, so
  every existing user stops matching at sign-in; and writing the digest itself
  stores an HMAC of the digest (`src/core/write-data.js:497-520`).
  `@frontierjs/auth` keeps its own bcrypt (`auth/crypto.ts:14`) in
  `value String @guarded` (`auth/db/auth.lite:43`) behind `@@gate(8)`, and the
  catalog sends `password`, `bcrypt` and `argon` to `@guarded` (`FJS-4807`).
  - **A** — never generate `@hashed` on a password digest: report it `noted`,
    naming the column, the digest prefix and that verification stays in app
    code, as auth's `Credential.value` does.
  - **B** — generate `@secret` instead, keeping the digest out of reads and
    the audit trail while the app keeps verifying with bcrypt. Cost: a change
    on reads the sign-in code must route around; not measured.
  - **C** — generate `@hashed` and a `changed` row saying every password must
    be reset. Cost: every existing user is locked out on the day of the port.
  - **D** — teach `@hashed` to verify a bcrypt digest. Cost: bcrypt salts each
    row, so the equality lookup `@hashed` promises cannot exist for one.
  - **Recommend A** — the probe shows `@hashed` breaks every existing sign-in,
    and the tree's own password column, auth's, is a `String @guarded` that app
    code verifies. A does not say whether the generated column carries
    `@guarded` too; the ruling should. Confidence 3.
- **Q5 — Tenancy: does the importer generate a `tenancy { strategy row }`
  block, or report the candidate only?** The question first said `@@scope`,
  which is a named filter (`packages/litestone/docs/spec.snapshot.md:190`);
  tenancy is the `tenancy { }` block and `@@tenant` (`:370`). The block denies
  every read on a model carrying the column to a caller without the claim,
  stamps the column on create, and prepends it to every `@unique` on that
  model (`docs/multi-tenancy.md:228`, `:405`).
  - **A** — report only: a `noted` candidate naming the column, the model it
    references and the models carrying it, with the block a person would
    write. Nothing is emitted.
  - **B** — generate the block where one tenant-style column references one
    model and most models carry it. Cost: every read and every `@unique` on
    those models changes, the `claim` is a name the source never stated, and
    a source with both `accountId` and `teamId` must have one picked for it.
  - **C** — emit the block commented out in the `.lite`. Cost: a new
    convention, an inactive declaration in generated output.
  - **Recommend A** — the claim is the one thing the source cannot supply, as
    this paper says, and `polymorphic.js` refuses to emit an `@@arc` for the
    same reason: a guess invents integrity the source lacks. Confidence 2.

## Plan

### Phase 0 — Measure precision

Goal: know, per pattern, how often the name means what it looks like.
Done when: a table of candidates and hand-checked false positives per pattern, over
all 18 fixtures, written into this file.

- [ ] 0.1 Count candidates per pattern per fixture from `src/import/` output
- [ ] 0.2 Hand-check a sample of each against the upstream source
- [ ] 0.3 Read `@hashed`'s write and compare paths for Q4

### Phase 1 — Rulings

Goal: Q1–Q5 ruled.
Done when: each Q cites its `FJS-D` in `DECISIONS.md`.

- [ ] 1.1 Rule Q1–Q5 with the owner

### Phase 2 — Generate the patterns that only annotate or validate

Goal: `@email`, `@secret`, and enums from `CHECK … IN` generated, each recorded in
`gaps.json`.
Done when: the corpus regenerates, every fixture passes parse, types, build and a
second start-up with nothing to migrate, and `test/corpus.test.ts` counts each
pattern per fixture and fails a generated attribute with no `gaps.json` row.

- [ ] 2.1 One shared inference pass beside `polymorphic.js`, run by all three readers.
  `polymorphic.js` only detects; name the seam that emits before building it
- [ ] 2.2 `@email` and `@secret`
- [ ] 2.3 Enums from `CHECK … IN`

### Phase 3 — Generate the patterns that change behavior

Goal: `@@softDelete`, `@hashed` and tenancy as Phase 1 ruled.
Done when: as Phase 2, plus the `@@softDelete` partial-unique interplay
(`@@unique(where:)` never gets the clause, `FJS-614`) holds on Mastodon's 43.

- [ ] 3.1 `@@softDelete`, with partial uniques on its column kept rather than dropped
- [ ] 3.2 `@hashed` per Q4
- [ ] 3.3 Tenancy per Q5

### Phase 4 — Docs

Goal: `packages/litestone/docs/import.md` § After the import describes what is now generated.
Done when: `test/doc-examples.test.ts` passes on the page.

- [ ] 4.1 Rewrite § After the import and the corpus README's audit section
