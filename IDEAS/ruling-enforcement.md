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

Each ruling ends in one of these. Only the first is written into
`DECISIONS.md`. The rest are derived from it or tracked in the working ledger.

| Grade | Meaning | Where it lands |
| --- | --- | --- |
| **enforced** | a test, check rule, CI phase or drive fails when the rule is broken | an `*Enforced by:*` line on the ruling, resolved by the reader |
| **enforceable** | a check could hold it and none does | a work row for Phase 4, grouped by mechanism |
| **contradicted** | the tree does something else today | an `FJS-###` with `--sev decision`, for the owner |
| **superseded** | a later ruling replaced it wholesale | the ruling is deleted and its citations move to the later one (`FJS-D2576`) |
| **judgment** | nothing mechanical can grade it (a word choice, a process, a taste) | no line; absence already means unclaimed (`FJS-D196`'s logic) |

## Open questions

Graded by `decision-rules` on 2026-12-21. Each one carries its recommendation.

- ~~**Q1 — Where does a ruling's enforcer live?**~~ **Answered 2026-12-22 (`FJS-D2574`): A — the ruling's own `*Enforced by:*` line, parsed beside `*Lives in:*` and resolved by `resolveEnforcer`.**
  - **A** — the ruling's own `*Enforced by:*` line, parsed beside `*Lives in:*`
    and resolved by `resolveEnforcer`.
  - **B** — a table in code keyed by ruling id, like `ENFORCERS`.
  - **Recommend A** — the line moves with its ruling, its sibling line already has
    a reader and a rule, and a table would be a second origin for 2,386 rows.
    Reopen B if the line covers under about 10% of rulings a year on. Confidence
    3.

- ~~**Q2 — What promotes a candidate enforcer (a test that cites the id) to an enforcer?**~~ **Answered 2026-12-22 (`FJS-D2575`): A — the citation resolves and the line carries a `covers:` text that says which half it holds, which is how the nineteen Invariants are graded.**
  - **A** — the citation resolves and the line carries a `covers:` text that says
    which half it holds, which is how the nineteen Invariants are graded.
  - **B** — also a recorded planted-violation run for each ruling.
  - **Recommend A** — a recorded run per ruling goes stale without saying so and
    will not be re-run. Phase 0 measures the gap: if more than a few of 20 citing
    tests turn out vacuous under a planted violation, reopen B for that section.
    Confidence 2.

- ~~**Q3 — What happens to a superseded ruling?**~~ **Answered 2026-12-22 (`FJS-D2576`): C — deleted, and git keeps it.**
  - **A** — stays in place with its `**Status:**` line, and the `DECISIONS.md`
    header is rewritten to match the code.
  - **B** — moves to a `DECISIONS_ARCHIVE.md` that `fli find` also searches, like
    `ISSUES_ARCHIVE.md`.
  - **C** — deleted, and git keeps it.
  - **Recommend A** — the status mechanism exists, and the file records settled
    arguments. Reopen B when superseded rows crowd `fli find` results. Confidence
    2.

- ~~**Q4 — Is `*Enforced by:*` required on a new ruling?**~~ **Answered 2026-12-22 (`FJS-D2577`): A — no line required. `fli decide` writes it from the ninth answer, and a ratchet counts rulings that claim an enforcer that does not resolve.**
  - **A** — no line required. `fli decide` writes it from the ninth answer, and a
    ratchet counts rulings that claim an enforcer that does not resolve.
  - **B** — `register-check` refuses a ruling with no line, so every judgment
    ruling carries `none`.
  - **Recommend A** — B stamps boilerplate on every judgment ruling, which
    `FJS-D196` rejected for status. Reopen B once most new rulings carry the line
    anyway. Confidence 2.

- **Q5 — A hazard-skill or `CLAUDE.md` line that restates a rule now enforced: is
  it cut?**
  - **A** — cut it when the refusal's message names the fix and the enforcer
    resolves.
  - **B** — keep it.
  - **Recommend A** — one source of truth, and the resolution gate means a dead
    enforcer cannot take its warning with it. Confidence 2.

- **Q6 — Where does the enforceable worklist live while Phase 4 runs?**
  - **A** — one `FJS-###` per check to write, each naming the rulings it will
    hold, with the per-ruling ledger in `.cache/rulings/` as working state.
  - **B** — one row per ruling in `ISSUES.md`.
  - **C** — a table in this paper.
  - **Recommend A** — one check usually holds several rulings, so rows per check
    are the unit of work. B could add a thousand rows, and C breaks the 32 KB cap.
    Not graded by `decision-rules`. Confidence 2.

- ~~**Q7 — What ties an enforcer line to its test, when the test does not name the ruling?**~~ **Answered 2026-12-22 (`FJS-D2578`): A — the line names the test's title after `§`, and 1.2 refuses a title the file no longer holds.** Step 1.2 refuses a test file that does not cite the ruling, and 16 of
  the pilot's 34 enforced rulings are held by one that does not.
  - **A** — the line names the test's title after `§`, and 1.2 refuses a title the
    file no longer holds.
  - **B** — the file must cite the id, so the full pass also adds a comment to
    hundreds of test files.
  - **Recommend A** — the lines already written mostly use `§ <title>`, a title is
    the thing that disappears when a case is deleted, and B edits tests to satisfy
    a reader. The title is required even where the file cites the id, or deleting
    one case from a citing file passes. Confidence 2.

- ~~**Q8 — Does the full pass go ahead, and over what?**~~ **Answered 2026-12-22 (`FJS-D2579`): B — Phase 1, then Access control and Query & write semantics only: about 5.5M tokens and, at the pilot's overall rate, 30 contradictions. The rest is decided on what that finds.**
  - **A** — all 2,336 remaining rulings: about 24M tokens and 140 contradictions
    (50–390) for the owner.
  - **B** — Phase 1, then Access control and Query & write semantics only: about
    5.5M tokens and, at the pilot's overall rate, 30 contradictions. The rest is
    decided on what that finds.
  - **C** — stop after Phase 1, and grade a ruling only when somebody touches it.
  - **Recommend B** — a silent break there leaks data, and the pilot's 3
    contradictions in 50 is too few to size the owner's share of A. The snapshot
    must show an ungraded ruling as distinct from `none`, or a partial pass reads
    as a complete one. Confidence 2.

## Phase 0 — Pilot and measure

Goal: know the share of each grade and the cost per ruling before committing to
2,386.
Done when: a pilot table of 50 rulings with a grade, evidence and tokens for
each, and a projected cost and owner-question count for the whole file.

- [x] 0.1 A classifier script that gives a first guess per ruling, mechanically:
      superseded from `**Status:**`, a candidate enforcer from every test file or
      check rule that cites the id, the `*Lives in:*` files, and the section.
      Output is `.cache/rulings/candidates.json`. Nothing is written to
      `DECISIONS.md`.
- [x] 0.2 Grade 50 rulings by hand, stratified across the 9 sections and across
      August to December. Record grade, evidence, tokens spent, and whether the
      0.1 guess was right.
- [x] 0.3 Plant a violation under 20 of the citing tests from 0.2 and record
      which ones fail. This is the Q2 measurement, run once and not kept.
- [x] 0.4 Write the projection: grade shares, likely contradictions (owner
      questions), likely checks to write, and agent cost for the full pass. The
      owner decides whether to continue from this (Q8).

### What Phase 0 found (2026-12-22)

`bun scripts/ruling-candidates.mjs --sample 50` writes the candidates and the same
50 rulings every run. Four Sonnet graders read them against
`.cache/rulings/grading-brief.md`; their rows are `.cache/rulings/pilot-graded.json`.

| Grade | Of 50 | Over 2,386 (95% range) | Which |
| --- | --- | --- | --- |
| enforced | 34 | 1,620 (1,290–1,890) | the rest of the sample |
| enforceable | 8 | 380 (200–680) | D330 D532 D779 D1191 D1413 D1498 D2082 D2246 |
| contradicted | 3 | 140 (50–390) | D94 D1910 D1983 |
| judgment | 3 | 140 (50–390) | D1129 D2464 D2506 |
| superseded | 2 | 95 (25–320) | D61 D2384 |

- **A cited ruling is an enforced one: 18 of 18.** The reverse does not hold. 16 of
  the 34 enforced rulings are held by a test that never names them, and "nothing
  in code cites it" was a matter of judgment 3 times in 21. So the 924 rulings
  with a candidate need a `covers:` text, and the other 1,455 need a reader.
- **No vacuous test (Q2).** All 34 enforced rulings had their main clause broken
  in a scratch worktree, and a test failed for each. `FJS-D1025` is held by two
  checks, and only breaking both turned its test red.
- **The gaps are in the second clause.** `FJS-D1821`'s test compares the Studio's
  sandbox header with the constant that produces it, so adding
  `allow-same-origin` passes. "We will not build X" clauses are mostly unheld.
  This is what `covers:` has to say.
- **Contradictions.** `FJS-D1910`: a defect, filed as `FJS-4893`. `FJS-D94` (a
  theme ships no selector): `themes/basecamp.css` ships
  `.theme-basecamp .sidebar`. `FJS-D1983` (a copy never defaults to the App's own
  machine): `ReadOnlyCopy.mesa` preselects the first online machine wherever the
  App runs, and nothing warns. The owner ruled both fixed in code, on
  2026-12-22: `FJS-4895` and `FJS-4896`.
- **Checks to write.** Of the 8 enforceable, 5 are worth one. D532, D1498 and
  D2246 rule where a thing lives, and a check on them would catch little.
- **Cost.** 507k tokens and 11 agent-minutes for 50, about 10k tokens a ruling and
  12 rulings an agent. The remaining 2,336 come to about 24M tokens, 190 agents
  and 9 agent-hours, about 2 hours at four at a time, before the main thread's
  own checking. Access control and Query & write semantics alone (545 left) come
  to about 5.5M tokens, 44 agents and half an hour at four at a time.

## Phase 1 — The reader and the snapshot

Goal: `*Enforced by:*` is parsed, resolved and graded like `*Lives in:*`, and
the answer for every ruling is one generated file.
Done when: `fli register:check` refuses a planted dead enforcer line, the
snapshot generator's `--check` passes in `fli done`, and the 65 existing lines
resolve or are fixed.

- [x] 1.1 Parse `*Enforced by:*` in `registers.js` beside `livesIn()`, into
      `{ kind, at, title, covers }` entries. A `fli check` rule id is a fourth
      kind beside `test`, `phase` and `drive`. The line is written
      `` `path` § title (covers: …) · `rule-id` (covers: …) · phase `name` (covers: …) ``.
      No line reads as `null`, `none` as `[]`, and a claim the parser cannot read
      as an entry with a null `kind`, which 1.2 must refuse. `livesIn()` now stops
      at the next label, so an enforcer's path is graded by nothing until 1.2.
      Today: 64 lines, 11 of them `none`, 55 entries, 16 with a title and 0 with
      `covers:`, so 1.2 rewrites all 53 that claim something.
- [x] 1.2 An `enforced-by` rule in `register-check.js` that resolves each entry
      through `resolveEnforcer` and refuses one that names nothing, a test entry
      with no `§ <title>` or a title its file no longer holds (Q7), or a missing
      `covers:`. It is an error. A title must be one whole string literal on a
      case that runs: a `.skip`, a commented-out case and a `describe` do not
      count (`holdsTitle` in `invariants.js`); a case inside a `describe.skip`
      or a block comment still does. An `amended-by` ruling is graded.
      All 53 lines are rewritten: 50 claim something and three became `none`
      (`FJS-D1669`, `FJS-D1424`, `FJS-D1223`). The titles were matched to the
      rulings by reading. None was proved by breaking the rule, and Phase 2 does
      that only for its two sections.
- [x] ~~1.3 A ratchet on the count of rulings whose claimed enforcer fails.~~
      Struck by the owner on 2026-12-22: 1.2's `enforced-by` is an error, so the
      count is already held at zero.
- [x] 1.4 The generated snapshot: `fli register:rulings` writes
      `rulings.snapshot.md` (`core/rulings.js`): per section, one row per claim,
      then the `none`, `no line` and retired rulings by date. A ruling with no
      line reads `no line` and not *ungraded*, because one graded as judgment
      carries no line either (`FJS-D2577`) and the file cannot tell them apart.
      `fli decide` rewrites it, and a ruling written by hand needs a run. Today:
      50 enforced, 14 `none`, 2,321 with no line, 7 retired.
- [ ] 1.5 `fli decide` writes `*Enforced by:*` from the ruling's ninth answer.
      Q4 decides whether a ruling without one is refused.
- [ ] 1.6 Delete superseded rulings (`FJS-D2576`). Six carry the status today:
      `FJS-D43`, `FJS-D590`, `FJS-D1185`, `FJS-D1215`, `FJS-D1217` and
      `FJS-D1490`. Move each one's citations to the ruling that replaced it, and
      any reasoning only the old one holds, before deleting it. The wording is
      done (`IDEAS/ruling-coherence.md` 0.2): what is left is to drop
      `superseded-by` from `RULING_STATUS` but not from the paper statuses.
      `withdrawn` rulings stay, and an `amended-by` one stays until its
      subject is folded (`FJS-D2580`).

## Phase 2 — Grade every ruling

Scope: Access control and Query & write semantics only (`FJS-D2579`). The other
sections wait on what these two find.

Goal: every ruling in scope carries a grade in the ledger. Enforced ones carry a
line that resolves. Superseded ones are deleted.
Done when: `.cache/rulings/ledger.json` has a graded entry for each ruling in
scope, and the `enforced-by` rule is green.

- [ ] 2.1 Agents by section, read-only over `DECISIONS.md`, writing
      `.cache/rulings/<section>.json` from 0.1's candidates. An agent holds about
      12 rulings (Phase 0), so a section is several agents, run as waves under the
      agent cost rules: Sonnet, about 45 tool calls each, on the pilot's brief.
- [ ] 2.2 The main thread applies each section's ledger in its own commit:
      `*Enforced by:*` lines, `amended-by` lines and superseded deletions only. `DECISIONS.md` is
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
