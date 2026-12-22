# Numbers — `@scale`, `@money`, `@big` and `@unit`

`.lite` has `Int` and `Float` and nothing between them, and SQLite has no
fixed-point type to put there. So an exact quantity — a price, a reorder point,
a rate — gets modeled as a float and hoped over.

`Int @scale(n)` is the fix, and `@money` is a step on top of it. Ruled in
`FJS-D142`. `@unit` is the fourth and asks a different question — not *how
exact is this number* but *what does it count*.

## `@scale(n)` — the point sits n places in

```lite
model StockLine {
  id            Int @id @default(autoincrement())
  weeklyDemand  Int @scale(6)     // 1_500_000 is 1.5
  safetyStock   Int @scale(4)
}
```

The column is an `INTEGER` and stays one. Nothing about the DDL changes, and the
type is true: an attribute that quietly turned an `Int` into a scaled `Float`
would mean `Float` meant two things depending on a token further down the line.

**What a caller sends and reads back is the whole number of minor units.** A
value with a fraction is refused by name:

```js throws
await db.stockLine.create({ data: { weeklyDemand: 1.5, safetyStock: 1 } })
// ValidationError — weeklyDemand: must be a whole number of minor units —
//                   the column holds 6 decimal place(s), so 12.99 is 1299
```

That refusal is most of the feature. Without it the same write is stopped by
SQLite saying `cannot store REAL value in INTEGER column stock_line.weekly_demand`
— true, about a physical column, and no help at all.

**A bound is in minor units too.** `@gte`/`@lte`/`@gt`/`@lt` compare the stored
integer, so `rate Int @scale(4) @lte(1000000)` caps at 100.0000 and the refusal
reads `must be at most 1000000 minor units`. A nonzero bound under one whole unit
(`@lte(100)` at 4 places is 0.01) is refused at parse, naming the figure to
write, which is `@lte(1000000)` for 100:

```lite
model Coupon {
  id   Int @id
  rate Int @scale(4) @gt(0) @lte(1000000)
}
```

At most **9 places**, and the range is bounded at both ends.

## The range — and it is not int64

SQLite's `INTEGER` is 64-bit, but the value arrives and leaves as a JS `number`,
and `bun:sqlite` returns one on every path — a column read and an aggregate
alike. So the ceiling is **2^53**, not 2^63, and past it the rounded double is
stored and a *different* number is read back with nothing raised:

```
stored 12345678900000001  →  read back 12345678900000000
stored  9007199254740993  →  read back  9007199254740992
```

That is the same failure `prisma#20635` records for `Decimal` on SQLite, one
layer up, and it is the failure this attribute exists to prevent — so the range
is enforced rather than assumed:

| | exact up to (value) | exact up to (minor units) |
| --- | --- | --- |
| `@scale(2)`, `@money(USD)` | 90,071,992,547,409 | 9,007,199,254,740,991 |
| `@scale(6)` | 9,007,199,254 | 9,007,199,254,740,991 |
| `@scale(9)` | **9,007,199** | 9,007,199,254,740,991 |

Money never meets it: two places leaves ninety trillion. Nine places leaves
**seven** figures in front of the point, which is room for any per-unit rate and
not for a running total.

A value past the bound is refused by name at the boundary, and the column
carries a `CHECK` besides:

```sql
"price" INTEGER NOT NULL CHECK ("price" BETWEEN -9007199254740991 AND 9007199254740991)
```

The `CHECK` is there because four writers never reach the boundary — a
migration, a seed, a raw statement, and `asSystem()`, which drops the gate, the
row policies and `@@softDelete` and cannot drop a rule that is in the table.

**A plain `Int` is not bounded**, and has the same ceiling. It makes no
exactness promise, and bounding every integer column in every app to buy back
one is the wrong trade. What a column whose values genuinely go past 2^53 wants
is the section below, which is the other end of the same axis.

## `Int @big` — the other end: use all 64 bits

`@scale` narrows the column to the range a JS number carries exactly. `@big`
does the opposite — it says the values use the whole 64 bits SQLite's `INTEGER`
holds, and pays for it by changing how the value crosses.

```lite
model WebhookEvent {
  id         Int    @id @default(autoincrement())
  externalId Int    @big     // a snowflake — Discord and Twitter/X passed 2^53 years ago
  receivedAt DateTime @default(now())
}
```

**A `@big` column is read back and written as a string of digits.**

```js
const e = await db.webhookEvent.create({ data: { externalId: '1420070400000000000' } })
e.externalId            // '1420070400000000000'  — digits, not a number
typeof e.externalId     // 'string'
if (e.externalId !== '1420070400000000000') throw new Error(`${typeof e.externalId} ${e.externalId}`)
```

It is a string and not a `BigInt` because **`JSON.stringify` throws on a
`BigInt`** — which is every HTTP response, every WebSocket frame and every
`before`/`after` snapshot in an audit trail. node-postgres answers `int8` as a
string for the same reason, and mysql2 has `bigNumberStrings` for it.

The type does not depend on the size of the value: a `@big` column holding `42`
still reads back `'42'`, or a caller would have to branch on magnitude. A JS
number is accepted on the way *in* while it is below 2^53, so ordinary code
writing small values does not have to quote them.

**Everything SQLite does with the column stays numeric**, which is the reason
`@big` keeps `INTEGER` storage rather than holding digits in a `TEXT` column:

| | |
| --- | --- |
| `where: { externalId: { gt: '900…' } }` | numeric — SQLite applies the column's affinity to a text parameter |
| `orderBy` | numeric: `100` sorts before `9007…`, where text sorts it after |
| an index | used — measured, `SEARCH … USING COVERING INDEX (v=?)` |
| `AUTOINCREMENT` | continues correctly past 2^53 |
| `_min` / `_max` | exact, and answered as digits |

**Arithmetic in application code has to say so.** `BigInt(row.externalId)` — the
value does not fit a number, which is the whole premise.

### What it refuses, and where

Three values stop the column being an exact integer, and **`STRICT` already
refuses all three** — litestone emits `STRICT` on every table:

| written | without `STRICT` | with it |
| --- | --- | --- |
| `'9223372036854775808'` (past int64) | stored as REAL `9.22e+18` | refused |
| `'abc'` | stored as TEXT | refused |
| `1.5` | stored as REAL | refused |

So `@big` emits **no `CHECK` of its own** on an ordinary table, and that is the
difference from `@scale`: `@scale`'s bound is *narrower* than the column's, so
only a `CHECK` can hold it, while `@big`'s bound **is** the column's. The one
table that turned `STRICT` off is the one that earns the constraint, and there
it is emitted:

```sql
-- only under @@noStrict
"externalId" INTEGER NOT NULL CHECK ("externalId" IS NULL OR typeof("externalId") = 'integer')
```

The boundary refuses the same three first, with a sentence that says what to
send instead — the `STRICT` message names a physical column and no way out.

### Not with `@scale` or `@money`

Refused at parse. Those two bound the column to ±2^53 so the value round-trips
through a JS number; `@big` lifts exactly that. State one.

### `litestone import` maps a foreign `BIGINT` onto it

A Postgres `bigint`, a Rails `t.bigint` or a Prisma `BigInt` becomes
`Int @big` — for the columns that hold a **supplied value**. A generated key and
a foreign key are exempt and stay a plain `Int`, because a key counts from one
and a foreign key holds the values of one; without that exemption a Rails
import turns every id in the app into a string. The mapping is graded `noted`
rather than `changed`: the schema now says what the source said, and what is
left is the decision about the JS type. `src/import/wide-int.js` has the
measurements.

## `@money` — the currency declares the scale

```lite
model Order {
  id        Int    @id @default(autoincrement())
  total     Int    @money(USD)              // scale 2
  tip       Int    @money(JPY)              // scale 0 — the yen has no minor unit
  refund    Int    @money(field: currency)  // the code is on the row
  currency  String @length(3, 3) @upper
}
```

**Scale is not a free parameter for money.** JPY has no minor unit, USD has two,
KWD has three. An author asked for a number has to know the ISO 4217 table by
heart; the currency already knows it. That is what makes `@money` its own
attribute rather than `@scale` with an argument prefilled — and `@scale` and
`@money` together are refused, because they would be two answers to where the
point is.

**The table is not shipped here.** Both facts come from ICU:

| | |
| --- | --- |
| the minor units | `Intl.NumberFormat(…).resolvedOptions().maximumFractionDigits` |
| whether the code is real | `Intl.supportedValuesOf('currency')` |

The second is load-bearing. `Intl.NumberFormat` does **not** throw on an unknown
code — `ZZZ` and `BTC` both resolve to two decimals in silence — so a mistyped
`@money(UDS)` would take scale 2 and be wrong by a factor of a hundred wherever
the real currency has none. Litestone refuses an unrecognized code at parse.

### Per-row currency

`@money(field: currency)` names a sibling `String` column holding the code. One
declaration, two columns — the shape django-money settled on, and the one a shop
taking more than one currency needs. The scale is then not statically known, so
nothing derives it at parse; the column is validated as a whole number and the
reader resolves the currency from the row.

## What comes back in JS

The integer. `1299`, not `12.99`.

Every prior art returns something exact — Rails a `Money`, Prisma a `Decimal`,
Django a `Decimal`, Stripe an integer — and none of them returns a float.
Reading back `12.99` would put a float back at the boundary the column exists to
move it off, and would make `total Int @money(GBP)` a column the Data boundary
happily adds to a float.

Formatting is `formatMoney` in `@frontierjs/toolbelt/units`, which turns on the
same minor-unit fact:

```js
import { formatMoney, minorUnits } from '@frontierjs/toolbelt/units'

const order = await db.order.create({ data: { total: 1299, tip: 500, refund: 0, currency: 'usd' } })
order.total                                     // 1299 — the integer, not 12.99
const scale = minorUnits('USD')                 // 2
const shown = formatMoney(order.total / 10 ** scale, 'USD')   // '$12.99'
if (order.total !== 1299 || scale !== 2 || shown !== '$12.99' || order.currency !== 'USD') throw new Error(`${order.total} ${scale} ${shown}`)
```

## What this does NOT do

**Rounding and allocation are the application's, and the tools for them are not
here.** `@scale` makes the stored value exact and refuses a fraction at the
boundary. It does not decide round-half-up against banker's rounding, and it
does not decide which line of a split bill gets the leftover penny; a rounding
policy is not a fact about a table. Both live in `@frontierjs/toolbelt/units` as
pure functions over minor units — `roundMinor(value, { mode })` and
`allocate(amount, ratios)` — ruled as `FJS-D154`, with no value object and
nothing handed out by the schema. `example/api/src/domain/shop/pricing.ts` is the worked
caller: one rounding for the whole shop, applied at the two multiplications a
basket cannot avoid — a percentage discount and a tax rate.

**Changing `n` is a migration that rescales every stored row.** The scale is
named into the column's CHECK (`"units_scale_6"`), so `migrate create` sees the
change, and the rebuild it writes copies `"units" / 1000` for `@scale(9)` to
`@scale(6)` and `"units" * 1000` the other way; `autoMigrate` does the same
(`FJS-D1041`). Nothing is rounded for you: a narrowing is refused while any row
has digits the new scale cannot hold, and a widening while any row would pass
2^53. Both name the `WHERE` that finds those rows, and the table is left as it
was. A `@default`, `@gte` or `@lte` on the column is in minor units too and is
yours to rewrite in the same edit.

**More than nine places is not expressible, and that is a shape rather than a
limit to raise.** A per-unit rate wants many places and a small magnitude; a
running total wants the opposite, and no 64-bit integer holds both at once —
`FJS-575`. Postgres answers it with `NUMERIC`; Stripe answers it with two fields,
an integer `unit_amount` beside a `unit_amount_decimal` string of at most twelve
places. Here the rate is `@scale(9)` and the total is the application's, rounded
once — which is the same split, said in one column fewer.

**Aggregating across currencies is refused by name.** A `_sum`, `_avg`, `_min` or
`_max` over a `@money(field: currency)` column — in `aggregate`, a named
aggregate, or a `groupBy`'s select, `having` or `orderBy` — needs the currency to
be one: a `by` naming `currency`, or a `where` pinning it (`'USD'`,
`{ equals: 'USD' }`, `{ in: ['USD'] }`, inside `AND` too). Otherwise $49, €45 and
¥7,000 would answer a bare 16,400. A named aggregate's `filter` is a `sql`
fragment and is not read for a pin. `@money(USD)` is one currency already
(`FJS-2171`).

## `@unit(symbol)` — what the number counts

The other three are about a number's PRECISION. This one is about its meaning,
and the column it exists for is the one every schema already has:

```lite
model Job {
  id             Int @id
  timeoutSeconds Int        // the unit is in the name, where only a person reads it
}
```

Nothing parses that suffix. A generated form renders a bare number, an agent
describing the model repeats the identifier and not the fact, and the atlas
cannot group it with the other durations. Declare it instead:

```lite
model Job {
  id        Int  @id
  timeout   Int  @unit(s)
  size      Int  @unit(MB)
  retention Int  @unit(mo)
  share     Float @unit(%)
}
```

**It converts nothing.** What a caller sends is stored and what they read back
is the same number — the same promise `@money`'s minor units make. A unit says
what the number counts; it does not change it, and there is no column, no CHECK
and no coercion behind it. The emitted DDL is identical with the attribute and
without it.

**The symbol comes from a closed table and one it does not hold is refused at
parse.** The attribute's whole contract is that the symbol resolves to a
*dimension*, which is what a renderer groups by and a converter needs — so a
symbol resolving to nothing is a declaration that cannot be expressed, the same
place `@money(XYZ)` is refused. The table is
`@frontierjs/toolbelt/units`, and `litestone explain @unit` prints it:

| dimension | symbols |
| --- | --- |
| duration | `ms` `s` `min` `h` `d` `wk` `mo` `yr` |
| information | `B` `KB` `MB` `GB` `TB` `PB` |
| length | `mm` `cm` `m` `km` `in` `ft` `yd` `mi` `nmi` |
| mass | `mg` `g` `kg` `t` `oz` `lb` |
| ratio | `%` |

Length and information are read from the kit's own `LENGTH` and `BYTE_UNITS`,
so a unit added there is a unit a schema can declare.

**A unit's case is part of it.** `MB` is a megabyte and `Mb` a megabit in every
tool a reader has used, so nothing is folded — and a near miss is named:
`@unit(MS)` is refused *did you mean 's'*… *'ms'*, rather than being quietly
accepted as something else.

**`mo` and `yr` carry no conversion factor**, and the table records the absence
rather than leaving them out. A retention window really is stated in months, so
the fact is expressible; what is refused is the arithmetic, at the point
somebody reaches for it — `convertUnit(3, 'mo', 'd')` throws rather than
inventing a length for a month.

**`@scale` composes and `@money` does not.** `@scale(3) @unit(kg)` is
thousandths of a kilogram — one attribute says where the point sits, the other
says what is counted. `@money` already carries a currency, which *is* the unit,
so the pair is refused. In effect `@money(USD)` is `@scale(2) @unit(USD)` with
the scale derived from the ISO table rather than typed.

**It is legal inside a `type` block**, unlike `@scale`/`@money`/`@big` — those
are facts about a column and a `type` has none (`@scale not allowed in a type`),
while a number inside a Json document counts something just as a column does.

`litestone advise` reports a numeric column whose name carries its unit and
which declares none, with the spelling to move to. It is `info`: the convention
works, and renaming a column is a migration — adding the attribute and keeping
the name is a complete answer.

## On the wire

`x-scale` and `x-money` travel in the JSON Schema beside `type: 'integer'`:

```json
{ "type": "integer", "x-scale": 6 }
{ "type": "integer", "x-money": { "currency": "USD" } }
{ "type": "integer", "x-money": { "field": "currency" } }
```

`@big` is the one attribute that changes its field's JSON **type**, because the
column's values do not fit a JSON number either:

```json
{ "type": "string", "pattern": "^-?\\d+$", "x-big": true }
```

`x-big` is what picks the control. Without it a generated form offers a plain
text box for a whole number — and `type="number"` would be worse, since that
input binds through a JS number and rounds the value back in the browser.

The scale is **not** resolved into `x-money` for the `field:` form — it is not
knowable from the schema there, and a number that is right two thirds of the
time is worse than an absent one.

## See also

- `docs/schema.md` — the rest of the field attributes
- `packages/toolbelt/src/units/units.js` — `formatMoney`, `minorUnits`,
  `MEASURE_UNITS`, `unitInfo`, `convertUnit`
- `DECISIONS.md` § `FJS-D142` — why an attribute rather than a `Decimal` scalar,
  and why the aggregate argument for it was retired after measurement
- `DECISIONS.md` § `FJS-D174` — why `@big` crosses as a string rather than a
  `BigInt`, and why global `safeIntegers` was refused
- `DECISIONS.md` § `FJS-D348` — why `@unit` declares and never converts, and why
  the symbol table is closed
