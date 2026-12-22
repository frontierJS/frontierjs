---
id: ruling-enforcement
status: proposed
dated: 2026-12-21
---

# Idea — every ruling graded: what fails when one stops being true

`invariants.snapshot.md` answers the ninth question of `decision-rules` for the
nineteen Invariants: *what fails when this stops being true?* Nothing answers it
for the other rulings in `DECISIONS.md`. This plan grades every ruling, writes
the enforcement that can be written, sends each place where the code disagrees
with a ruling to the owner, and cuts the prose that only restates a rule a check
now refuses.

**Why.** A ruling nothing grades reads exactly like one that is enforced
(`PHILOSOPHY.md` § III: *a check that can only fail open is not a check*). A
ruling that is only prose drifts from the code, and every session pays to find
that out again. The hazard skills and the package `CLAUDE.md` files (about
370 KB and 330 KB on 2026-12-21) carry many rules as reminders because nothing
refuses the mistake.

## Measured 2026-12-21

Read off `fli register:atlas --json` and `rg` over the tree:

| Fact | Count |
| --- | --- |
| Rulings in `DECISIONS.md` | 2,386 across 9 sections |
| Carrying `*Enforced by:*` | 65 (12 of them `none`), 54 from October, 0 of December's 121 |
| Carrying `*Lives in:*` | 339 |
| Carrying neither | 2,043 |
| With a `**Status:**` (`superseded-by`, `amended-by`, `withdrawn`) | 32 |
| Cited by id in some test file | 917 |
| Cited by id in a `fli check` rule's source | 63 (of 108 rules) |

**What already exists and is extended rather than copied:**

- `livesIn()` in `packages/cli/core/registers.js` parses a ruling's
  `*Lives in:*`, and `lives-in` in `register-check.js` refuses a dead path or
  symbol. **Nothing parses `*Enforced by:*`.**
- `resolveEnforcer` and `ENFORCERS` in `packages/cli/core/invariants.js` resolve
  the kinds `test`, `phase` and `drive`, each with a required `covers:` text.
  `fli check` rules declare `invariant: N` in `checks.js`.
- `RULING_STATUS` and the `ruling-status` rule (`FJS-D196`) already make
  superseded rulings machine-readable. The `DECISIONS.md` header's "strike and
  date it" has not caught up with that.

## The five grades

Each ruling ends in one of these. Only the first and fourth are written into
`DECISIONS.md`. The rest are derived from it or tracked in the working ledger.

| Grade | Meaning | Where it lands |
| --- | --- | --- |
| **enforced** | a test, check rule, CI phase or drive fails when the rule is broken | an `*Enforced by:*` line on the ruling, resolved by the reader |
| **enforceable** | a check could hold it and none does | a work row for Phase 4, grouped by mechanism |
| **contradicted** | the tree does something else today | an `FJS-###` with `--sev decision`, for the owner |
| **superseded** | a later ruling replaced it | `**Status:** superseded-by <id>` (already exists) |
| **judgment** | nothing mechanical can grade it (a word choice, a process, a taste) | no line; absence already means unclaimed (`FJS-D196`'s logic) |

## Open questions

Graded by `decision-rules` on 2026-12-21. Each one carries its recommendation.

- **Q1 — Where does a ruling's enforcer live?**
  **A** — the ruling's own `*Enforced by:*` line, parsed beside `*Lives in:*`
  and resolved by `resolveEnforcer`. **B** — a table in code keyed by ruling id,
  like `ENFORCERS`.
  **Recommend A**: the line moves with its ruling, its sibling line already has a
  reader and a rule, and a table would be a second origin for 2,386 rows.
  Reopen B if the line covers under about 10% of rulings a year on. Confidence 3.

- **Q2 — What promotes a candidate enforcer (a test that cites the id) to an
  enforcer?**
  **A** — the citation resolves and the line carries a `covers:` text that says
  which half it holds, which is how the nineteen Invariants are graded. **B** —
  also a recorded planted-violation run for each ruling.
  **Recommend A**: a recorded run per ruling goes stale without saying so and
  will not be re-run. Phase 0 measures the gap: if more than a few of 20 citing
  tests turn out vacuous under a planted violation, reopen B for that section.
  Confidence 2.

- **Q3 — What happens to a superseded ruling?**
  **A** — stays in place with its `**Status:**` line, and the `DECISIONS.md`
  header is rewritten to match the code. **B** — moves to a
  `DECISIONS_ARCHIVE.md` that `fli find` also searches, like
  `ISSUES_ARCHIVE.md`. **C** — deleted, and git keeps it.
  **Recommend A**: the status mechanism exists, and the file records settled
  arguments. Reopen B when superseded rows crowd `fli find` results.
  Confidence 2.

- **Q4 — Is `*Enforced by:*` required on a new ruling?**
  **A** — no line required. `fli decide` writes it from the ninth answer, and a
  ratchet counts rulings that claim an enforcer that does not resolve.
  **B** — `register-check` refuses a ruling with no line, so every judgment
  ruling carries `none`.
  **Recommend A**: B stamps boilerplate on every judgment ruling, which
  `FJS-D196` rejected for status. Reopen B once most new rulings carry the line
  anyway. Confidence 2.

- **Q5 — A hazard-skill or `CLAUDE.md` line that restates a rule now enforced:
  is it cut?**
  **A** — cut it when the refusal's message names the fix and the enforcer
  resolves. **B** — keep it.
  **Recommend A**: one source of truth, and the resolution gate means a dead
  enforcer cannot take its warning with it. Confidence 2.

- **Q6 — Where does the enforceable worklist live while Phase 4 runs?**
  **A** — one `FJS-###` per check to write, each naming the rulings it will hold,
  with the per-ruling ledger in `.cache/rulings/` as working state. **B** — one
  row per ruling in `ISSUES.md`. **C** — a table in this paper.
  **Recommend A**: one check usually holds several rulings, so rows per check
  are the unit of work. B could add a thousand rows, and C breaks the 32 KB cap.
  Not graded by `decision-rules`. Confidence 2.

## Phase 0 — Pilot and measure

Goal: know the share of each grade and the cost per ruling before committing to
2,386.
Done when: a pilot table of 50 rulings with a grade, evidence and tokens for
each, and a projected cost and owner-question count for the whole file.

- [ ] 0.1 A classifier script that gives a first guess per ruling, mechanically:
      superseded from `**Status:**`, a candidate enforcer from every test file or
      check rule that cites the id, the `*Lives in:*` files, and the section.
      Output is `.cache/rulings/candidates.json`. Nothing is written to
      `DECISIONS.md`.
- [ ] 0.2 Grade 50 rulings by hand, stratified across the 9 sections and across
      August to December. Record grade, evidence, tokens spent, and whether the
      0.1 guess was right.
- [ ] 0.3 Plant a violation under 20 of the citing tests from 0.2 and record
      which ones fail. This is the Q2 measurement, run once and not kept.
- [ ] 0.4 Write the projection: grade shares, likely contradictions (owner
      questions), likely checks to write, and agent cost for the full pass. The
      owner decides whether to continue from this.

## Phase 1 — The reader and the snapshot

Goal: `*Enforced by:*` is parsed, resolved and graded like `*Lives in:*`, and
the answer for every ruling is one generated file.
Done when: `fli register:check` refuses a planted dead enforcer line, the
snapshot generator's `--check` passes in `fli done`, and the 65 existing lines
resolve or are fixed.

- [ ] 1.1 Parse `*Enforced by:*` in `registers.js` beside `livesIn()`, into
      `{ kind, at, covers }` entries. A `fli check` rule id is a fourth kind
      beside `test`, `phase` and `drive`.
- [ ] 1.2 An `enforced-by` rule in `register-check.js` that resolves each entry
      through `resolveEnforcer` and refuses one that names nothing, a test file
      that no longer cites the ruling, or a missing `covers:`.
- [ ] 1.3 A ratchet: the count of rulings whose claimed enforcer fails, one
      number that ratchets down only, kept the way
      `scripts/typecheck-baselines.json` is.
- [ ] 1.4 The generated snapshot: per section, each ruling's grade and
      enforcer, with `none` written out. The name and command are decided with
      `decision-rules` at build time, with `fli ws:invariants` as the model.
- [ ] 1.5 `fli decide` writes `*Enforced by:*` from the ruling's ninth answer.
      Q4 decides whether a ruling without one is refused.
- [ ] 1.6 Rewrite the `DECISIONS.md` header to match `RULING_STATUS` (Q3).

## Phase 2 — Grade every ruling

Goal: every ruling carries a grade in the ledger. Enforced ones carry a line
that resolves. Superseded ones carry a status.
Done when: `.cache/rulings/ledger.json` has 2,386 graded entries, and the
`enforced-by` rule and the ratchet are green.

- [ ] 2.1 One agent per section, read-only over `DECISIONS.md`, writing
      `.cache/rulings/<section>.json` from 0.1's candidates. That is 9 agents,
      run as waves under the agent cost rules: Sonnet, about 40 tool calls each,
      the realm's hazard skill named in the brief.
- [ ] 2.2 The main thread applies each section's ledger in its own commit:
      `*Enforced by:*` lines and `**Status:**` lines only. `DECISIONS.md` is
      edited by other sessions, so commits stay small, there is no whole-file
      rewrite, and each commit is rebased before the next.
- [ ] 2.3 Each contradiction becomes an `FJS-###` with `--sev decision` via
      `fli file`, naming both sides. Those rows feed Phase 3.

## Phase 3 — The owner rules the contradictions

Goal: every place the tree and a ruling disagree has an answer: the code moves,
or the ruling is amended.
Done when: no 2.3 row is still open in § Needs a decision.

- [ ] 3.1 Batch the 2.3 rows by section into `AskUserQuestion` rounds, each with
      options and a recommendation in the `fli decisions` format.
- [ ] 3.2 Apply each answer: a fix row for `fli next`, or `fli register:amend`
      on the ruling.

## Phase 4 — Write the missing enforcement

Goal: every enforceable ruling is enforced.
Done when: the enforceable count in the ledger reaches the target 0.4 set, and
each new check was seen to fail on a planted violation before it was committed.

- [ ] 4.1 Group the enforceable rulings by mechanism: a new `fli check` rule, a
      case added to an existing suite, or a CI phase. One `FJS-###` per check
      (Q6).
- [ ] 4.2 Tier 1: Access control and Query & write semantics (556 rulings), the
      ones where a silent break leaks data.
- [ ] 4.3 Tier 2: API design and UI substrate (803).
- [ ] 4.4 Tier 3: Repo conventions, Naming, Dependencies, Design system and
      Migrations (1,027). Most layout and naming rules are lint-shaped.

## Phase 5 — Cut the restatements

Goal: prose that only restates a rule a check now refuses is gone.
Done when: the bytes of the hazard skills and the package `CLAUDE.md` files are
recorded before and after, `bun run skills:reach` shows no skill dropping out of
use, and `fli done` is green.

- [ ] 5.1 For each hazard-skill index line and reference paragraph, list the
      rulings it restates and whether each one's enforcer resolves with a
      refusal that names the fix.
- [ ] 5.2 Cut per Q5, one realm per commit, with `doc-hygiene`'s delete test
      applied to each line.
- [ ] 5.3 The same pass over package `CLAUDE.md` files.

## Risks

- **Owner throughput.** Phase 3 could be hundreds of questions. 0.4 projects the
  count, and Phase 3 does not start without the owner's go.
- **Shared tree.** Other sessions edit `DECISIONS.md` daily. 2.2's
  section-per-commit rule is what keeps their edits intact.
- **A false refusal costs more than a missing one.** A Phase 4 check starts as
  `warn` and moves to `error` only after a CI run shows no false positives in
  `example/` and the stressor apps.
