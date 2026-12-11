---
id: spec-envelope
status: partial
dated: 2026-12-11
---

# Idea — Spine entry 7, the result envelope: the spec draft

The long form of `IDEAS/specifications.md` § 12, written 2026-12-11 against a
real app. **The cases are data:
`packages/junction/test/fixtures/envelope-vectors.json` is the origin, and this
file states the rules those cases pin without restating them.** What a refusal
looks like is entry 8, `IDEAS/spec-errors.md`.

Against the four criteria of `specifications.md`:

| Criterion | Standing |
| --- | --- |
| Host-neutral semantics | Stated in § 1–§ 5. § 7 lists where the implementation still answers in its own shapes. |
| A JSON form | The members of § 1, as prose and in the vectors' `members`. No JSON Schema of it exists. |
| Conformance vectors | The vectors file, read by junction on three wires and by sierra (§ 6). A write of many has none yet. |
| A second implementation | None. § 8 names the cheapest. |

## 1. The members

An envelope is a JSON object with four members, always present:

| Member | Holds |
| --- | --- |
| `kind` | `single` or `list`. **The discriminant: stated, and never inferred from another member.** |
| `object` | the service that answered, the same on both kinds |
| `data` | one JSON value on a single, an array of rows on a list |
| `errors` | a list, empty unless a write of many refused rows (§ 5) |

A list adds the members of its window (§ 4): `total`, `limit`, `offset`,
`endCursor` and `hasMore`. A single carries none of them.

**A value is an envelope only when all four members are present and `errors` is
a list.** A row holding columns named `kind`, `object` and `data` is a row.

## 2. What a method's answer becomes

**The method decides the kind, and the shape of what it returned does not.**

| Method | Answers |
| --- | --- |
| the list read (`find`) | a list, from rows alone or from rows with paging members. Anything else is the host's fault, refused and never wrapped. |
| a read or write of one | a single holding the record |
| a write that answered rows | a list: it wrote many |
| a method of the service's own | a single holding whatever it returned: an array, a scalar, `null`, or an object with members of its own |

A list carries no member beyond § 1's. A method that answers rows beside a
summary is the service's own method, and its answer is a single that loses
nothing.

## 3. What the caller receives

**A list keeps its envelope and a single unwraps to its `data`.** A list's
paging members live nowhere else; a single carries nothing beside its record.

The transport parameter `$wrap` (entry 9) moves one kind each way: `true` keeps
a single in its envelope, and `false` takes a list out, as bare rows. `$first`
sends a list read to the first row it matches and answers a single. No row is a
refusal, and so is an absent record: a single never holds `null` in place of a
record that was asked for by id.

## 4. A list's window

| Member | Means |
| --- | --- |
| `total` | how many rows the filter matches, or `null` when no count was taken. Never the page's length. |
| `limit` | the window asked or defaulted, not the rows that came. `0` asks for the count alone. |
| `offset` | where the page starts; `0` on the cursor path |
| `endCursor` | the edge of this window, opaque, sent back as `$after`. `null` when the page was reached by an offset or holds no row. |
| `hasMore` | whether a row lies past this window, answered with or without a count |

- **The count is skipped on the cursor path and under `$total=false`**, and
  `hasMore` still answers.
- **A cursor and an offset together follow the cursor.**
- **A cursor names a place in the order that minted it.** Sent under another
  order, or not minted by this list, it is refused.
- **Rows tying on every asked key come in one order every time**, so following
  the edge through a run of ties neither skips nor repeats a row.
- **A stated count above the host's maximum is refused over a wire**, and so is
  a negative one. An offset past the last row is an empty page.

A client holds every row the filter matches when the page began at offset 0
with no cursor and either `total` equals the rows it holds or `hasMore` is
false with `total` null. The vectors mark each list with `whole`.

## 5. A write of many

A write of many answers a list of the rows written, and each row refused is one
entry of `errors`: `{ data, error }`, the row as sent beside the error body
entry 8 gives that refusal. `total` is the count written, and no other paging
member is present.

**Some rows written is a success with `errors`; none written is a 422 carrying
the rows** (`FJS-D2535`). An answer with a non-empty `errors` keeps its envelope
whatever `$wrap` says. The tree does not answer this way yet (`FJS-4798`).

## 6. The vectors

The file states its own case count and names its fields. `shape`, `wrap` and
`unwrap` need no host. `answers` runs requests against a five-row dataset with a
declared window, and writes a cursor as `<cursor>`, since a cursor is opaque.

| Reader | Asked | Run |
| --- | --- | --- |
| junction's `envelope.ts` | `shape`, `wrap`, `unwrap` | `packages/junction`: `bun test test/envelope-vectors.test.ts` |
| a junction app over HTTP and as a socket frame | every `answers` case | the same file |
| junction's browser client | the list answers that send no transport parameter | the same file |
| sierra's `answeredWhole` | `whole`, on every list in its envelope | `packages/sierra`: `npx vitest run test/envelope-vectors.test.js` |

Not vectored yet: a write of many (§ 5), which waits on `FJS-4798` and on
entry 8's body; `endCursor` where nothing lies past the window (`FJS-4802`);
and an answer of nothing over a wire, which is entry 16's.

## 7. Where the implementation answers in its own shapes

Checked 2026-12-11.

- **`endCursor` has two readings where `hasMore` is false.** A first page
  holding everything names its last row; the last slice of a cursor walk answers
  `null` (`FJS-4802`). The vectors leave both ungraded.
- **`ServiceResult` types `total` as a number**, and the wire answers `null`
  (`FJS-4803`).
- **A list read may answer `skip` for `offset`**, a spelling junction accepts
  from a service written in another framework's habit. It is not the spec's.
- **The browser client's `find` wraps bare rows back into a list**, so
  `$wrap=false` through it answers an envelope with no paging member.
- **A refused row's `error` is `{ name, message, code? }`**, written by a
  second serializer (`FJS-4798`).

## 8. Neighbors and a second implementation

`endCursor` and `hasMore` are the GraphQL Cursor Connections `pageInfo`
(`endCursor`, `hasNextPage`). OData answers `value`, `@odata.count` and
`@odata.nextLink`; JSON:API answers `data`, `meta` and pagination `links`, and
forbids `data` beside `errors`. None of the three states the kind, and each
leaves the window's members to the server.

**The cheapest second implementation is a list endpoint in another language fed
the `answers` cases.** It needs five rows, a default and maximum page, and a
keyset scan.
