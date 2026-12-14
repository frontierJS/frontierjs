---
id: spec-directives
status: partial
dated: 2026-12-11
---

# Idea — Spine entry 9, Directives: the spec draft

The long form of `IDEAS/specifications.md` § 14, with § 15 (ordering and paging)
folded in. First drafted by Fable audit run 4.2 on 2026-10-10 and rewritten on
2026-12-11 against the tree and four rulings. **The cases are data:
`packages/toolbelt/test/fixtures/directive-vectors.json` is the origin, and this
file states the rules those cases pin without restating them.**

Against the four criteria of `specifications.md`:

| Criterion | Standing |
| --- | --- |
| Host-neutral semantics | Stated in § 1–§ 7. § 9 lists where the implementation still answers in its own shapes. |
| A JSON form | The parsed form of § 4, as prose and an example. No JSON Schema of it exists. |
| Conformance vectors | The vectors file, read by three implementations of the reader in this tree (§ 8). The answer-level rules of § 6 are cases of the envelope's file. |
| A second implementation | None. § 10 names the cheapest. |

## Ruled

- ~~**Q1 — Is the spec's directive table closed, or a core plus registered rows?**~~ **Answered 2026-12-11 (`FJS-D2525`): A — core plus registered rows.**
- ~~**Q2 — Does a directive refusal have one machine-readable shape?**~~ **Answered 2026-12-11 (`FJS-D2526`): A — `data.directives` is always the list of wire names refused.** *Amended the same day by `FJS-D2537`: the one shape becomes `errors` entries with `parameter`, built with `IDEAS/spec-errors.md` Phase 2.*
- ~~**Q3 — Is an empty `$orderBy=` absent?**~~ **Answered 2026-12-11 (`FJS-D2527`): A — absent, the default order.**
- ~~**Q4 — Where do a written entry and its vectors live?**~~ **Answered 2026-12-11 (`FJS-D2528`): A — the four existing tiers, the vectors beside the table's owner.**

## 1. The bag

A bag is a map of name to value. Over HTTP it is the query string, decoded, so
`%24limit` is `$limit`; over a socket or an in-process call it is a JSON object
that arrives already typed. **A top-level name is one of four kinds, and its
first character decides between the first and the rest.**

| Kind | Names | Where it goes |
| --- | --- | --- |
| Filter | every name with no `$` | `query`, its value read by the value grammar (`FJS-D125`) |
| Combinator | `$or`, `$and`, `$not` | `query`, as a filter written with a `$` (`FJS-D910`) |
| Directive | the rows the host declares (§ 3) | `directives`, under the name without its `$` |
| Transport parameter | `$first`, `$wrap` | neither half; the transport consumes it |

Names are case-sensitive and never trimmed. Only a top-level name is graded: a
`$` inside a value, or on a key below the top, is the filter grammar's to read.
A repeated filter is a list, and a repeated directive is refused (§ 5).

## 2. The value grammars

A directive's value is read by one of five grammars. **Each reads the caller's
text: where the filter grammar has already typed a value, the directive reads
that value back as the text it came from.**

| Grammar | Text it admits | Reads to | Empty value |
| --- | --- | --- | --- |
| COUNT | decimal digits | a non-negative whole number | not asked |
| FLAG | `true`, `1`, `false`, `0`, lowercase | a boolean | `true`: a flag written bare is asked |
| TEXT | any text | that text, verbatim | not asked |
| NAMES | one name, or the list spelling `$x[]=a&$x[]=b` | a list of names | not asked |
| SHAPE | several spellings, fixed per row (§ 3) | the row's list form | not asked |

A quoted value is read as the text inside the quotes, since quotes are the
value grammar's escape. COUNT, FLAG and TEXT are single-valued. On a typed bag a
number in a count position must be whole and non-negative, a boolean is a flag,
a number in a text position is its own text, and `null` is not asked.

## 3. The rows

**This entry states the core rows. Every other row is stated by the entry whose
feature it exposes, and a host declares the rows it holds.**

| Wire name | Parsed name | Grammar | Absent means |
| --- | --- | --- | --- |
| `$limit` | `limit` | COUNT | the host's default page |
| `$offset` | `offset` | COUNT | `0` |
| `$after` | `after` | TEXT: a cursor, opaque, minted by the host | an ordinary page |
| `$total` | `total` | FLAG | the count is taken |
| `$orderBy` | `orderBy` | SHAPE: § 3.1 | the host's default order |
| `$select` | `select` | SHAPE: `NAME(,NAME)*` or the list spelling; an empty name is dropped | every readable field |
| `$populate` | `populate` | SHAPE: § 3.2 | no relation |
| `$search` | `search` | TEXT | no search |
| `$first` | transport | FLAG | a list |
| `$wrap` | transport | FLAG | the envelope's default rule (entry 12) |

The rows FrontierJS registers today, each owed to the entry that owns its
feature:

| Entry | Rows | Grammar |
| --- | --- | --- |
| 6, Lifecycle | `$withDeleted`, `$onlyDeleted`, `$withTemplates`, `$onlyTemplates`, `$withExpired`, `$onlyExpired` | FLAG |
| 6, Lifecycle | `$asOf` | TEXT: an instant or a day, whichever the model's window is over |
| 3, Policy | `$can` | FLAG |
| 3, Policy | `$scope` | NAMES |
| 1, Model | `$count` | names, or `{ relation: true \| { where } }` |
| 1, Model | `$recursive` | a flag or a structure |

### 3.1 Ordering

```
string   NAME | -NAME | NAME(,(-)?NAME)*       name   -createdAt   status,-createdAt
object   $orderBy[NAME]=DIRECTION              $orderBy[createdAt]=desc
list     $orderBy[][NAME]=DIRECTION            the normal form; an index keeps two keys two entries
```

All three read to a list of single-key objects, in order: `[{ "name": "asc" }]`.
`DIRECTION` is `asc`, `desc`, `1` or `-1`, the words in either case. A structure
in the direction position is the host's ARGUMENT (a nulls placement, a
distance, a hop through a relation) and travels intact. Any other scalar there
is refused.

### 3.2 Populating

`REL(.REL)*(:NAME(+NAME)*)?`, comma-joined or in the list spelling. Dots are a
path through relations, a colon opens the last relation's fields and a plus
joins them. It reads to `[{ "relation": "words.lemma", "select": ["root"] }]`.
A plus in a URL is written `%2B`, because a bare one decodes to a space
(`FJS-4789`).

## 4. The parsed form

```json
{
  "query":      { "status": "live", "$or": [{ "title": "a" }, { "title": "b" }] },
  "directives": {
    "limit": 20, "offset": 0, "after": "eyJpZCI6M30", "total": false,
    "orderBy":  [{ "name": "asc" }, { "createdAt": "desc" }],
    "select":   ["id", "name"],
    "populate": [{ "relation": "author", "select": ["id", "name"] }, { "relation": "tags" }],
    "search":   "acme"
  },
  "flags":      { "first": true }
}
```

**A key that was not asked is not present**, never `null` and never the default:
the split answers what was asked, and the window (§ 6) answers what will be
done. No key of `directives` or `flags` begins with `$`.

## 5. The refusal

A request is refused when the bag holds a single-valued directive given a list,
a value its grammar does not admit, or a `$` name the host does not declare,
asked in that order. **Every refusal is status 400 whose `errors` holds one
`{ parameter, detail }` entry a refused wire name, in arrival order**
(`FJS-D2537`), in the body `IDEAS/spec-errors.md` § 2 states. An unknown name
adds `available` beside the list, the host's whole declared table, sorted. A
count adds `value`, and `max` when the count is above the maximum. The
sentences are the host's.

**A navigation drops where a request refuses** (`FJS-D237`): a URL has no
channel to refuse on, so the page keeps every name and value it can read and
treats the rest as not asked.

## 6. The window

A host declares a default and a maximum page per service. An absent `limit` is
the default. **A stated count above the maximum is refused over a wire**; a call
made in process is clamped, since its count is code and not a request. A
negative or fractional count is refused on every path. `limit: 0` asks for the
count alone.

With `after` present the answer follows the cursor: `offset` is reported as `0`,
no count is taken and `total` is `null`, and the answer carries `endCursor` and
`hasMore`. A cursor the host did not mint is refused as a query error naming
`$after` (`FJS-D2534`). A list whose ordering is not total carries no
`endCursor`. `total: false` skips the count on an ordinary page too. What each
member means is `IDEAS/spec-envelope.md` § 4.

## 7. The write direction

Each present, non-null key of `directives` goes out under its `$` name. `select`
and `populate` are written as comma strings, and every other value keeps its
type. Reading what was written answers what was asked, for every value a row
admits.

## 8. The vectors

`packages/toolbelt/test/fixtures/directive-vectors.json` states its own case
count and names its fields. A case is a search string, a typed bag or a set of
structured directives, and its answer is a split, a refusal or the bag written.
`needs: window` marks a refusal only a host with a declared window can make.

| Reader | Asked | Run |
| --- | --- | --- |
| toolbelt `/directives` and `/query` | every case | `packages/toolbelt`: `bun test/run.js directives`, and under `node` |
| junction's bridge, over HTTP and the internal path | every request case | `packages/junction`: `bun test test/audit-directives-vectors.test.ts` |
| sierra's router | the `surface: url` cases | `packages/sierra`: `npx vitest run test/page-query.test.js` |

The answer-level rules of § 6 (the count alone, the cursor path, a cursor not
minted here, a count over the maximum) are `answers` cases of
`packages/junction/test/fixtures/envelope-vectors.json`, which carries the
dataset they need. Not vectored yet: the registered rows, whose cases ship with
their entries.

## 9. Where the implementation answers in its own shapes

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
- **A cursor this list did not mint answers the Data boundary's validation
  list**, `[{ path: ['$after'], message }]`, where `FJS-D2534` rules
  `{ parameter: '$after', detail }` (`FJS-4801`).

Open defects on rows this draft touches: `FJS-4789` (the plus in `$populate`),
and on registered rows `FJS-4788` (`$recursive` answers 500) and `FJS-4790`
(`$asOf` unread on a model with no window).

## 10. Neighbors and a second implementation

OData's system query options are the same ideas under a `$` prefix with a
committee behind them; PostgREST, FIQL and JSON:API cover parts. HTTP is the
model for the split this entry makes between a grammar and a registry of names
(RFC 9110 § 5 and § 16.3.1).

**The cheapest second implementation is a query-string reader in another
language fed the vectors file.** Every case but the `needs: window` ones runs
with no database, and those need only a declared default and maximum.
