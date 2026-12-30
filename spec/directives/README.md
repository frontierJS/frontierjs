# Directives

What one bag of parameters means: which names are filters, which are directives,
what each directive's value reads to, and which bags are refused. Ordering and
paging are stated here too. The cases are `vectors.json`, and this file states
the rules they pin.

## Who conforms

A **host** splits a bag, refuses and pages by every rule here. A **client**
writes a bag by § 7. A **page** reading its own URL splits it by the same rules
and drops where a host refuses (`directives.refusal.navigation`).

## 1. The bag

r[directives.bag.source]
A bag is a map of name to value. Over HTTP it is the query string, decoded, so
`%24limit` is `$limit`; over a socket or an in-process call it is a JSON object
that arrives already typed.

r[directives.bag.kinds]
**A top-level name is one of four kinds, and its first character decides
between the first and the rest.**

| Rule | Kind | Names | Where it goes |
| --- | --- | --- | --- |
| r[directives.bag.filter] | Filter | every name with no `$` | `query`, its value read by the value grammar (`FJS-D125`) |
| r[directives.bag.combinator] | Combinator | `$or`, `$and`, `$not` | `query`, as a filter written with a `$` (`FJS-D910`) |
| r[directives.bag.directive] | Directive | the rows the host declares (§ 3) | `directives`, under the name without its `$` |
| r[directives.bag.transport] | Transport parameter | `$first`, `$wrap` | neither half; the transport consumes it |

r[directives.bag.names]
Names are case-sensitive and never trimmed. Only a top-level name is graded: a
`$` inside a value, or on a key below the top, is the filter grammar's to read.

r[directives.bag.repeated]
A repeated filter is a list, and a repeated directive is refused (§ 5).

## 2. The value grammars

r[directives.grammar.readsText]
A directive's value is read by one of five grammars. **Each reads the caller's
text: where the filter grammar has already typed a value, the directive reads
that value back as the text it came from.**

| Rule | Grammar | Text it admits | Reads to | Empty value |
| --- | --- | --- | --- | --- |
| r[directives.grammar.count] | COUNT | decimal digits | a non-negative whole number | not asked |
| r[directives.grammar.flag] | FLAG | `true`, `1`, `false`, `0`, lowercase | a boolean | `true`: a flag written bare is asked |
| r[directives.grammar.text] | TEXT | any text | that text, verbatim | not asked |
| r[directives.grammar.names] | NAMES | one name, or the list spelling `$x[]=a&$x[]=b` | a list of names | not asked |
| r[directives.grammar.shape] | SHAPE | several spellings, fixed per row (§ 3) | the row's list form | not asked |

r[directives.grammar.quoted]
A quoted value is read as the text inside the quotes, since quotes are the
value grammar's escape.

r[directives.grammar.singleValued]
COUNT, FLAG and TEXT are single-valued.

r[directives.grammar.typedBag]
On a typed bag a
number in a count position must be whole and non-negative, a boolean is a flag,
a number in a text position is its own text, and `null` is not asked.

## 3. The rows

r[directives.row.registry]
**This entry states the core rows. Every other row is stated by the entry whose
feature it exposes, and a host declares the rows it holds.**

| Rule | Wire name | Parsed name | Grammar | Absent means |
| --- | --- | --- | --- | --- |
| r[directives.row.limit] | `$limit` | `limit` | COUNT | the host's default page |
| r[directives.row.offset] | `$offset` | `offset` | COUNT | `0` |
| r[directives.row.after] | `$after` | `after` | TEXT: a cursor, opaque, minted by the host | an ordinary page |
| r[directives.row.total] | `$total` | `total` | FLAG | the count is taken |
| r[directives.row.orderBy] | `$orderBy` | `orderBy` | SHAPE: § 3.1 | the host's default order |
| r[directives.row.select] | `$select` | `select` | SHAPE: `NAME(,NAME)*` or the list spelling; an empty name is dropped | every readable field |
| r[directives.row.populate] | `$populate` | `populate` | SHAPE: § 3.2 | no relation |
| r[directives.row.search] | `$search` | `search` | TEXT | no search |
| r[directives.row.first] | `$first` | transport | FLAG | a list |
| r[directives.row.wrap] | `$wrap` | transport | FLAG | the default rule, `envelope.receive.default` |

r[directives.row.registered]
The rows registered so far, each owed to the entry that owns its feature:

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

r[directives.orderBy.normalForm]
All three read to a list of single-key objects, in order: `[{ "name": "asc" }]`.
r[directives.orderBy.direction]
`DIRECTION` is `asc`, `desc`, `1` or `-1`, the words in either case.

r[directives.orderBy.argument]
A structure in the direction position is the host's ARGUMENT (a nulls placement, a
distance, a hop through a relation) and travels intact. Any other scalar there
is refused.

### 3.2 Populating

r[directives.populate.grammar]
`REL(.REL)*(:NAME(+NAME)*)?`, comma-joined or in the list spelling. Dots are a
path through relations, a colon opens the last relation's fields and a plus
joins them. It reads to `[{ "relation": "words.lemma", "select": ["root"] }]`.

r[directives.populate.plus]
A plus in a URL is written `%2B`, because a bare one decodes to a space.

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

r[directives.parsed.absent]
**A key that was not asked is not present**, never `null` and never the default:
the split answers what was asked, and the window (§ 6) answers what will be
done.

r[directives.parsed.noSign]
No key of `directives` or `flags` begins with `$`.

## 5. The refusal

r[directives.refusal.causes]
A request is refused when the bag holds a single-valued directive given a list,
a value its grammar does not admit, or a `$` name the host does not declare,
asked in that order.

r[directives.refusal.body]
**Every refusal is status 400 whose `errors` holds one
`{ parameter, detail }` entry a refused wire name, in arrival order**
(`FJS-D2537`), in the body `errors.list.entries` states.

r[directives.refusal.beside]
An unknown name adds `available` beside the list, the host's whole declared
table, sorted. A count adds `value`, and `max` when the count is above the
maximum. The sentences are the host's.

r[directives.refusal.navigation]
**A navigation drops where a request refuses** (`FJS-D237`): a URL has no
channel to refuse on, so the page keeps every name and value it can read and
treats the rest as not asked.

## 6. The window

r[directives.window.declared]
A host declares a default and a maximum page per service. An absent `limit` is
the default.

r[directives.window.maximum]
**A stated count above the maximum is refused over a wire**; a call made in
process is clamped, since its count is code and not a request.

r[directives.window.wholeCount]
A negative or fractional count is refused on every path.

r[directives.window.countAlone]
`limit: 0` asks for the count alone.

r[directives.window.cursor]
With `after` present the answer follows the cursor: `offset` is reported as `0`,
no count is taken and `total` is `null`, and the answer carries `endCursor` and
`hasMore`.

r[directives.window.foreignCursor]
A cursor the host did not mint is refused as a query error naming `$after`
(`FJS-D2534`).

r[directives.window.totalOrder]
A list whose ordering is not total carries no `endCursor`.

r[directives.window.totalFalse]
`total: false` skips the count on an ordinary page too.

What each member means is the `envelope.window` rules of
[envelope](../envelope/README.md).

## 7. The write direction

r[directives.write.names]
Each present, non-null key of `directives` goes out under its `$` name. `select`
and `populate` are written as comma strings, and every other value keeps its
type.

r[directives.write.roundTrip]
Reading what was written answers what was asked, for every value a row admits.

## 8. The vectors

`vectors.json` states its own case count and names its fields. A case is a
search string, a typed bag or a set of structured directives, and its answer is
a split, a refusal or the bag written. `needs: window` marks a refusal only a
host with a declared window can make.

The answer-level rules of § 6 (the count alone, the cursor path, a cursor not
minted here, a count over the maximum) are `answers` cases of
`../envelope/vectors.json`, which carries the dataset they need. Five rules
have no case yet and are listed under `unpinned` in `vectors.json`; the cases
of the NAMES grammar and the registered rows ship with their entries.

## 9. Neighbors and a second implementation

OData's system query options are the same ideas under a `$` prefix with a
committee behind them; PostgREST, FIQL and JSON:API cover parts. HTTP is the
model for the split this entry makes between a grammar and a registry of names
(RFC 9110 § 5 and § 16.3.1).

**The cheapest second implementation is a query-string reader in another
language fed the vectors file.** Every case but the `needs: window` ones runs
with no database, and those need only a declared default and maximum.
