---
id: spec-directives
status: partial
dated: 2026-12-30
---

# Idea — Spine entry 9, Directives: where FrontierJS stands

**The entry is `spec/directives/README.md` and its cases are
`spec/directives/vectors.json`** (`FJS-D2644`). This file is the assessment
beside them: the questions ruled, how the entry stands against the four criteria
of `IDEAS/specifications.md`, which tests read the vectors, and where the tree
still answers in its own shapes. A section number below is the entry's unless it
says *here*.

Against the four criteria of `specifications.md`:

| Criterion | Standing |
| --- | --- |
| Host-neutral semantics | Stated in § 1–§ 7. § 2 here lists where the implementation still answers in its own shapes. |
| A JSON form | The parsed form of § 4, as prose and an example. No JSON Schema of it exists. |
| Conformance vectors | The vectors file, read by three implementations of the reader in this tree (§ 1 here). The answer-level rules of § 6 are cases of the envelope's file. |
| A second implementation | None. § 9 names the cheapest. |

## Ruled

- ~~**Q1 — Is the spec's directive table closed, or a core plus registered rows?**~~ **Answered 2026-12-11 (`FJS-D2525`): A — core plus registered rows.**
- ~~**Q2 — Does a directive refusal have one machine-readable shape?**~~ **Answered 2026-12-11 (`FJS-D2526`): A — `data.directives` is always the list of wire names refused.** *Amended the same day by `FJS-D2537`: the one shape becomes `errors` entries with `parameter`, built with `IDEAS/spec-errors.md` Phase 2.*
- ~~**Q3 — Is an empty `$orderBy=` absent?**~~ **Answered 2026-12-11 (`FJS-D2527`): A — absent, the default order.**
- ~~**Q4 — Where do a written entry and its vectors live?**~~ **Answered 2026-12-11 (`FJS-D2528`): A — the four existing tiers, the vectors beside the table's owner.** *Reopened and reversed 2026-12-30 by `FJS-D2644`: a root `spec/<entry>/` holds the rules and the vectors.*

## 1. The readers

| Reader | Asked | Run |
| --- | --- | --- |
| toolbelt `/directives` and `/query` | every case | `packages/toolbelt`: `bun test/run.js directives`, and under `node` |
| junction's bridge, over HTTP and the internal path | every request case | `packages/junction`: `bun test test/audit-directives-vectors.test.ts` |
| sierra's router | the `surface: url` cases | `packages/sierra`: `npx vitest run test/page-query.test.js` |

Not vectored yet: the registered rows, whose cases ship with their entries.

## 2. Where the implementation answers in its own shapes

Checked 2026-12-11. The October leak table's rows on the cursor's contents, the
comparator, the search language and the window constants were not re-run.

- **`ctx.directives` carries `orderBy`, `select` and `populate` as the wire sent
  them**, and `/query` normalizes one step later. Each reader of the vectors
  normalizes before comparing.
- **`normalizeSelect` answers a `{ name: true }` map and `parsePopulate` an
  include tree**, the shapes Litestone takes. § 4's lists are the neutral form.
- **`DIRECTIVE_SCHEMAS` says `OPAQUE` for the three SHAPE rows**, so the one
  machine-readable description of the parsed form is silent where § 3 is not.
- **The kit has no window.** It passes a negative or fractional count on, and
  junction's bridge refuses it; sierra's router refuses nothing, so a page reads
  `limit: -1` off a URL.

Open defects on rows the entry touches: `FJS-4789` (the plus in `$populate`).

## 3. Owed

A JSON Schema of the parsed form, cases for the registered rows of entries 1,
3 and 6, and a second implementation.
