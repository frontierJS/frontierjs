# The result envelope

What a method's answer becomes on its way to a caller. The cases are
`vectors.json`, and this file states the rules they pin. What a refusal looks
like is [errors](../errors/README.md).

## Who conforms

A **host** answers by every rule here. A **client** reads an answer by
`envelope.member.kind`, `envelope.recognize` and `envelope.window.whole`, and
infers nothing the envelope does not state.

## 1. The members

r[envelope.member.present]
An envelope is a JSON object with four members, always present:

| Rule | Member | Holds |
| --- | --- | --- |
| r[envelope.member.kind] | `kind` | `single` or `list`. **The discriminant: stated, and never inferred from another member.** |
| r[envelope.member.object] | `object` | the service that answered, the same on both kinds |
| r[envelope.member.data] | `data` | one JSON value on a single, an array of rows on a list |
| r[envelope.member.errors] | `errors` | a list, empty unless a write of many refused rows (§ 5) |

r[envelope.member.window]
A list adds the members of its window (§ 4): `total`, `limit`, `offset`,
`endCursor` and `hasMore`. A single carries none of them.

r[envelope.recognize]
**A value is an envelope only when all four members are present and `errors` is
a list.** A row holding columns named `kind`, `object` and `data` is a row.

## 2. What a method's answer becomes

r[envelope.kind.byMethod]
**The method decides the kind, and the shape of what it returned does not.**

| Rule | Method | Answers |
| --- | --- | --- |
| r[envelope.kind.listRead] | the list read (`find`) | a list, from rows alone or from rows with paging members. Anything else is the host's fault, refused and never wrapped. |
| r[envelope.kind.one] | a read or write of one | a single holding the record |
| r[envelope.kind.wroteMany] | a write that answered rows | a list: it wrote many |
| r[envelope.kind.ownMethod] | a method of the service's own | a single holding whatever it returned: an array, a scalar, `null`, or an object with members of its own |

r[envelope.kind.noExtraMember]
A list carries no member beyond § 1's. A method that answers rows beside a
summary is the service's own method, and its answer is a single that loses
nothing.

## 3. What the caller receives

r[envelope.receive.default]
**A list keeps its envelope and a single unwraps to its `data`.** A list's
paging members live nowhere else; a single carries nothing beside its record.

r[envelope.receive.wrap]
The transport parameter `$wrap` (`directives.row.wrap`) moves one kind each
way: `true` keeps a single in its envelope, and `false` takes a list out, as
bare rows.

r[envelope.receive.first]
`$first` (`directives.row.first`) sends a list read to the first row it matches
and answers a single.

r[envelope.receive.absent]
No row is a refusal, and so is an absent record: a single never holds `null` in
place of a record that was asked for by id.

## 4. A list's window

| Rule | Member | Means |
| --- | --- | --- |
| r[envelope.window.total] | `total` | how many rows the filter matches, or `null` when no count was taken. Never the page's length. |
| r[envelope.window.limit] | `limit` | the window asked or defaulted, not the rows that came. `0` asks for the count alone. |
| r[envelope.window.offset] | `offset` | where the page starts; `0` on the cursor path |
| r[envelope.window.endCursor] | `endCursor` | the edge of this window, opaque, sent back as `$after`. `null` when the page was reached by an offset or holds no row. |
| r[envelope.window.hasMore] | `hasMore` | whether a row lies past this window, answered with or without a count |

- r[envelope.window.countSkipped] **The count is skipped on the cursor path and
  under `$total=false`**, and `hasMore` still answers.
- r[envelope.window.cursorWins] **A cursor and an offset together follow the
  cursor.**
- r[envelope.window.cursorOrder] **A cursor names a place in the order that
  minted it.** Sent under another order, or not minted by this list, it is
  refused.
- r[envelope.window.ties] **Rows tying on every asked key come in one order
  every time**, so following the edge through a run of ties neither skips nor
  repeats a row.
- r[envelope.window.maximum] **A stated count above the host's maximum is
  refused over a wire**, and so is a negative one.
- r[envelope.window.pastEnd] An offset past the last row is an empty page.

r[envelope.window.whole]
A client holds every row the filter matches when the page began at offset 0
with no cursor and either `total` equals the rows it holds or `hasMore` is
false with `total` null. The vectors mark each list with `whole`.

## 5. A write of many

r[envelope.many.refusedRow]
A write of many answers a list of the rows written, and each row refused is one
entry of `errors`: `{ data, error }`, the row as sent beside the body
`errors.many.refusedRow` gives that refusal.

r[envelope.many.total]
`total` is the count written, and no other paging member is present.

r[envelope.many.noneWritten]
**Some rows written is a success with `errors`; none written is a 422 carrying
the rows** (`FJS-D2535`).

r[envelope.many.keepsEnvelope]
An answer with a non-empty `errors` keeps its envelope whatever `$wrap` says.

## 6. The vectors

`vectors.json` states its own case count and names its fields. `shape`, `wrap`
and `unwrap` need no host. `answers` runs requests against a five-row dataset
with a declared window, and writes a cursor as `<cursor>`, since a cursor is
opaque.

No case pins these yet: `endCursor` where nothing lies past the window, and an
answer of nothing over a wire.

## 7. Neighbors and a second implementation

`endCursor` and `hasMore` are the GraphQL Cursor Connections `pageInfo`
(`endCursor`, `hasNextPage`). OData answers `value`, `@odata.count` and
`@odata.nextLink`; JSON:API answers `data`, `meta` and pagination `links`, and
forbids `data` beside `errors`. None of the three states the kind, and each
leaves the window's members to the server.

**The cheapest second implementation is a list endpoint in another language fed
the `answers` cases.** It needs five rows, a default and maximum page, and a
keyset scan.
