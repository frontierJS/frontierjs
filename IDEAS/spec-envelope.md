---
id: spec-envelope
status: partial
dated: 2026-12-30
---

# Idea — Spine entry 7, the result envelope: where FrontierJS stands

**The entry is `spec/envelope/README.md` and its cases are
`spec/envelope/vectors.json`** (`FJS-D2644`). This file is the assessment
beside them: how the entry stands against the four criteria of
`IDEAS/specifications.md`, which tests read the vectors, and where the tree
still answers in its own shapes. What a refusal looks like is entry 8,
`IDEAS/spec-errors.md`.

| Criterion | Standing |
| --- | --- |
| Host-neutral semantics | Stated in the entry's § 1–§ 5. § 2 here lists where the implementation still answers in its own shapes. |
| A JSON form | The members of the entry's § 1, as prose and in the vectors' `members`. No JSON Schema of it exists. |
| Conformance vectors | The vectors file, read by junction on three wires and by sierra (§ 1). |
| A second implementation | None. The entry's § 7 names the cheapest. |

## 1. The readers

| Reader | Asked | Run |
| --- | --- | --- |
| junction's `envelope.ts` | `shape`, `wrap`, `unwrap` | `packages/junction`: `bun test test/envelope-vectors.test.ts` |
| a junction app over HTTP and as a socket frame | every `answers` case | the same file |
| junction's browser client | the list answers that send no transport parameter | the same file |
| sierra's `answeredWhole` | `whole`, on every list in its envelope | `packages/sierra`: `npx vitest run test/envelope-vectors.test.js` |

Not vectored yet: `endCursor` where nothing lies past the window (`FJS-4802`),
and an answer of nothing over a wire, which is entry 16's.

## 2. Where the implementation answers in its own shapes

Checked 2026-12-11.

- **`endCursor` has two readings where `hasMore` is false.** A first page
  holding everything names its last row; the last slice of a cursor walk answers
  `null` (`FJS-4802`). The vectors leave both ungraded.
- **A list read may answer `skip` for `offset`**, a spelling junction accepts
  from a service written in another framework's habit. It is not the spec's.
- **The browser client's `find` wraps bare rows back into a list**, so
  `$wrap=false` through it answers an envelope with no paging member.

## 3. Owed

A JSON Schema of the envelope, `FJS-4802`, and a second implementation.
