/*
 * units.spec.js
 *
 * Four copies of this function existed and two of them disagreed about the
 * answer, so the cases below are not a wishlist: each is a value one of those
 * callers actually formats — an uploaded file, a docker image layer, a volume,
 * a disk — plus the inputs that reach a formatter when something upstream has
 * no answer.
 */

import { formatBytes, formatMoney, BYTE_UNITS, minorUnits, isKnownCurrency, knownCurrencies, fromMinor, formatMinor, toMinor, roundMinor, divRound, allocate, formatDistance,
         MEASURE_UNITS, LENGTH_UNITS, parseLength, unitInfo, isKnownUnit, baseUnit, suggestUnit, convertUnit } from '../../src/units/units.js'

/* ── The ladder ────────────────────────────────────────────────────── */

test('units: each step is 1024, labeled the familiar way', function () {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(900), '900 B')
  assert.equal(formatBytes(1024), '1.0 KB')
  assert.equal(formatBytes(1024 ** 2), '1.0 MB')
  assert.equal(formatBytes(1024 ** 3), '1.0 GB')
  assert.equal(formatBytes(1024 ** 4), '1.0 TB')
  assert.equal(formatBytes(1024 ** 5), '1.0 PB')
})

test('units: it stops at the top of the ladder rather than inventing a unit', function () {
  assert.equal(formatBytes(1024 ** 6), '1024 PB')
})

/* ── Adaptive precision ────────────────────────────────────────────── */

test('units: one decimal below ten of a unit, none above', function () {
  assert.equal(formatBytes(5 * 1024 ** 2), '5.0 MB')
  assert.equal(formatBytes(45 * 1024 ** 2), '45 MB')
  assert.equal(formatBytes(500 * 1024 ** 3), '500 GB')
})

test('units: a byte never takes a decimal', function () {
  // There is no half a byte, and `1.0 B` reads as a rounding of something.
  assert.equal(formatBytes(1), '1 B')
  assert.equal(formatBytes(999), '999 B')
})

test('units: decimals overrides it, for a column that must not jitter', function () {
  assert.equal(formatBytes(45 * 1024 ** 2, { decimals: 2 }), '45.00 MB')
  assert.equal(formatBytes(5 * 1024 ** 2, { decimals: 0 }), '5 MB')
})

/* ── What reaches a formatter when nothing upstream has an answer ──── */

test('units: not a number is not zero', function () {
  // '0 B' for a missing size reads as an empty file, which is a fact this
  // function does not have.
  assert.equal(formatBytes(undefined), '')
  assert.equal(formatBytes(null), '')
  assert.equal(formatBytes(NaN), '')
  assert.equal(formatBytes('nope'), '')
  assert.equal(formatBytes(Infinity), '')
})

test('units: a numeric string is a number', function () {
  // JSON over a wire, and SQLite's own answer for a big integer.
  assert.equal(formatBytes('5242880'), '5.0 MB')
})

test('units: a negative is a difference, and keeps its sign', function () {
  assert.equal(formatBytes(-2048), '-2.0 KB')
})

/* ── The ladder is readable ────────────────────────────────────────── */

test('units: BYTE_UNITS is the ladder, and it is frozen', function () {
  assert.equal(BYTE_UNITS.join(','), 'B,KB,MB,GB,TB,PB')
  assert.equal(Object.isFrozen(BYTE_UNITS), true)
})

/* ── Money ─────────────────────────────────────────────────────────── */

test('units: the bare symbol, in one locale, for every currency', function () {
  // `en-US` + narrowSymbol, on purpose. The currency's own home locale would
  // answer `US$28.00` for dollars read from London — correct, and not what a
  // price tag says.
  assert.equal(formatMoney(28, 'USD'), '$28.00')
  assert.equal(formatMoney(28, 'GBP'), '£28.00')
  assert.equal(formatMoney(28, 'EUR'), '€28.00')
})

test('units: USD is the default', function () {
  assert.equal(formatMoney(28), '$28.00')
})

test('units: the currency decides the decimals, not the caller', function () {
  // JPY has no minor unit, and every hand-rolled `toFixed(2)` invents one.
  assert.equal(formatMoney(1235, 'JPY'), '¥1,235')
  // ISO's exponent rather than the locale's convention, so one stored amount
  // renders the same wherever it is read. CLDR prints the dinar with no
  // decimals at all under node, which drops three quarters of this value.
  assert.equal(formatMoney(1.234, 'IQD'), 'IQD\u00a01.234')
})

test('units: thousands are grouped', function () {
  assert.equal(formatMoney(1234.5, 'USD'), '$1,234.50')
})

test('units: a negative keeps its sign', function () {
  assert.equal(formatMoney(-9.5, 'USD'), '-$9.50')
})

test('units: decimals can be fixed for a column that must not jitter', function () {
  assert.equal(formatMoney(28, 'USD', { decimals: 0 }), '$28')
})

test('units: a locale can be stated where the reader is the point', function () {
  // An invoice, a statement. The grouping and the symbol's side both move.
  assert.equal(formatMoney(1234.5, 'EUR', { locale: 'de-DE' }).includes('€'), true)
})

test('units: nothing answered is not free', function () {
  // formatBytes's reason exactly: Number(null) is 0, and a missing price must
  // not render as zero.
  assert.equal(formatMoney(null), '')
  assert.equal(formatMoney(undefined), '')
  assert.equal(formatMoney(''), '')
  assert.equal(formatMoney(NaN), '')
  assert.equal(formatMoney('nope'), '')
})

test('units: zero IS an answer', function () {
  assert.equal(formatMoney(0, 'USD'), '$0.00')
})

test('units: an unrecognized 3-letter code prints the code', function () {
  // Intl accepts any well-formed code and uses it where the symbol goes, which
  // is the honest rendering — it says which currency and admits it has no
  // glyph. The separator is a NO-BREAK SPACE (U+00A0), which is Intl's and not
  // ours: asserting a plain space here fails with two strings that look
  // identical in the diff.
  assert.equal(formatMoney(12, 'XYZ'), 'XYZ\u00A012.00')
})

test('units: a MALFORMED code is the case the catch exists for', function () {
  // Intl raises a RangeError below three letters, and a thrown formatter takes
  // the screen with it. Same shape as the branch above, with an ordinary space.
  assert.equal(formatMoney(12, 'US'), 'US 12.00')
})

test('units: a code is normalized, and an absent one falls to the default', function () {
  assert.equal(formatMoney(12, 'usd'), '$12.00')
  assert.equal(formatMoney(12, ''),    '$12.00')
})

test('units: a numeric string is a number here too', function () {
  assert.equal(formatMoney('28.5', 'USD'), '$28.50')
})

// ─── Minor units ──────────────────────────────────────────────────────────────

test('units: minorUnits is ISO 4217, and the table is ours', function () {
  assert.equal(minorUnits('USD'), 2)
  assert.equal(minorUnits('JPY'), 0)      // the yen has no minor unit
  assert.equal(minorUnits('KWD'), 3)
  assert.equal(minorUnits('CLP'), 0)
  assert.equal(minorUnits('CLF'), 4)      // a fund, and the only four
  assert.equal(minorUnits('usd'), 2)      // normalized
})

test('units: the codes the two runtimes answer differently (FJS-745)', function () {
  // The measurement this table exists for. `resolvedOptions()` answers a
  // DISPLAY question and these are the codes where CLDR's answer is not ISO's:
  // node says the dinar has no decimal places, bun says three, and ISO says
  // three. Stored at the wrong scale it is a thousand times out.
  assert.equal(minorUnits('IQD'), 3)
  // The other thirteen, where node says none and ISO says two.
  for (const code of ['AFN', 'ALL', 'IRR', 'KPW', 'LAK', 'LBP', 'MGA',
                      'MMK', 'RSD', 'SLL', 'SOS', 'SYP', 'YER'])
    assert.equal(minorUnits(code), 2, `${code} is a two-place currency`)
})

test('units: the shipped table is not the host ICU table', function () {
  // The negative control: with `supportedValuesOf` answering nothing and
  // `NumberFormat` answering two places for everything, every value below is
  // unchanged. Reading the host, all four move.
  const values = Intl.supportedValuesOf
  const fmt    = Intl.NumberFormat
  try {
    Intl.supportedValuesOf = () => []
    Intl.NumberFormat      = function () {
      return { resolvedOptions: () => ({ maximumFractionDigits: 2 }), format: () => '' }
    }
    assert.equal(isKnownCurrency('ZWG'), true)
    assert.equal(minorUnits('JPY'), 0)
    assert.equal(minorUnits('IQD'), 3)
    assert.equal(knownCurrencies().size, 183)
  } finally {
    Intl.supportedValuesOf = values
    Intl.NumberFormat      = fmt
  }
})

test('units: an unknown code THROWS rather than answering two', function () {
  // `Intl.NumberFormat` does not throw on `UDS` — it answers two decimal
  // places — so a typo would take a plausible scale and be wrong by a hundred
  // wherever the real currency has none. Answering here is what lets litestone
  // refuse it at parse.
  assert.throws(() => minorUnits('UDS'), /not an ISO 4217 currency/)
  assert.throws(() => minorUnits('BTC'), /not an ISO 4217 currency/)
  assert.throws(() => minorUnits('US'),  /three letters/)
  assert.throws(() => minorUnits(''),    /three letters/)
})

test('units: a code with no minor unit is refused in its own words', function () {
  // Known, and not an amount. Answering 2 would let `toMinor` invent a
  // hundredth of a troy ounce; the sentence has to separate that from a typo,
  // because the two have different ways out.
  assert.throws(() => minorUnits('XAU'), /no minor unit/)
  assert.throws(() => minorUnits('XXX'), /no minor unit/)
  assert.equal(isKnownCurrency('XAU'), true)
})

test('units: isKnownCurrency separates a real code from a plausible one', function () {
  assert.equal(isKnownCurrency('USD'), true)
  assert.equal(isKnownCurrency('XXX'), true)    // ISO's own "no currency" code
  assert.equal(isKnownCurrency('UDS'), false)
  assert.equal(isKnownCurrency('BTC'), false)   // real money, not ISO 4217
  // The pair the runtimes disagreed about: node's ICU carries Zimbabwe Gold and
  // bun's does not, bun's carries the Austrian schilling and node's does not.
  // A live currency was declarable on one runtime and a typo on the other.
  assert.equal(isKnownCurrency('ZWG'), true)
  assert.equal(isKnownCurrency('ATS'), false)   // withdrawn in 2002
})

test('units: knownCurrencies hands back a copy, so a caller cannot change the table', function () {
  knownCurrencies().add('BTC')
  knownCurrencies().delete('USD')
  assert.equal(isKnownCurrency('BTC'), false)
  assert.equal(isKnownCurrency('USD'), true)
  assert.equal(minorUnits('USD'), 2)
  assert.throws(() => minorUnits('BTC'), /not an ISO 4217 currency/)
  assert.equal(knownCurrencies().size, 183)
})

test('units: the table is a few hundred codes, and the odd ones are the point', function () {
  const known = knownCurrencies()
  assert.equal(known.size, 183)
  // If this ever shrinks to only two-decimal currencies, `@money` has silently
  // stopped deriving anything.
  const odd = [...known].filter(c => {
    try { return minorUnits(c) !== 2 } catch { return false }
  })
  assert.equal(odd.length, 26)
})

test('units: knownCurrencies hands out a copy, so a caller\'s add or delete changes nothing', function () {
  const copy = knownCurrencies()
  copy.add('BTC')
  copy.delete('USD')
  assert.equal(isKnownCurrency('BTC'), false)
  assert.equal(isKnownCurrency('USD'), true)
  assert.equal(minorUnits('USD'), 2)
  assert.equal(knownCurrencies().size, 183)
  assert.throws(() => minorUnits('BTC'))
})

test('units: the minor-unit conversion is the currency\'s, not a hundred', function () {
  assert.equal(fromMinor(1299, 'USD'), 12.99)
  assert.equal(fromMinor(1299, 'JPY'), 1299)     // the yen has no minor unit
  assert.equal(fromMinor(1299, 'KWD'), 1.299)    // and the dinar has three
  assert.equal(fromMinor(0, 'USD'), 0)
  assert.equal(fromMinor('1250', 'USD'), 12.5)   // the wire is text
})

test('units: places adds digits past the currency\'s minor unit (@money(USD, places: n))', function () {
  // $0.00025 a call at 8 places (2 + 6) is 25000.
  assert.equal(toMinor(0.00025, 'USD', 6), 25000)
  assert.equal(fromMinor(25000, 'USD', 6), 0.00025)
  assert.equal(fromMinor(25000, 'JPY', 6), 0.025)
  assert.equal(formatMoney(fromMinor(25000, 'USD', 6), 'USD', { decimals: 8 }), '$0.00025000')
})

test('units: formatMinor is fromMinor then formatMoney, and nothing reads as free', function () {
  assert.equal(formatMinor(1299, 'USD'), '$12.99')
  assert.equal(formatMinor(1299, 'JPY'), '¥1,299')
  assert.equal(formatMinor(1299, 'KWD'), formatMoney(1.299, 'KWD'))
  assert.equal(formatMinor(25000, 'USD', { places: 6 }), '$0.00025000')
  // A nullable column's missing amount is blank, where `?? 0` showed $0.00.
  assert.equal(formatMinor(null, 'USD'), '')
  assert.equal(formatMinor(undefined, 'USD'), '')
  // The code is the scale, so no currency is no amount.
  assert.throws(() => formatMinor(1299))
  assert.throws(() => formatMinor(1299, 'UDS'))
})

test('units: toMinor ROUNDS, because 8.29 * 100 is not 829', function () {
  // The truncation a caller reaches for first loses a cent here.
  assert.equal(Math.trunc(8.29 * 100), 828)
  assert.equal(toMinor(8.29, 'USD'), 829)
  assert.equal(toMinor(12.99, 'USD'), 1299)
  assert.equal(toMinor(1299, 'JPY'), 1299)
  assert.equal(toMinor(1.2345, 'KWD'), 1235)
  assert.equal(toMinor('12.99', 'USD'), 1299)    // the wire is text
})

test('units: minor units round-trip through a formatter', function () {
  assert.equal(formatMoney(fromMinor(1299, 'USD'), 'USD'), '$12.99')
  assert.equal(formatMoney(fromMinor(1299, 'JPY'), 'JPY'), '¥1,299')
})

test('units: an unknown code is refused in both directions', function () {
  assert.throws(() => fromMinor(100, 'UDS'), /not an ISO 4217 currency/)
  assert.throws(() => toMinor(1, 'UDS'),     /not an ISO 4217 currency/)
})

/* ── Rounding (`FJS-D154`) ─────────────────────────────────────────── */

test('units: half away from zero, so a refund mirrors its charge', function () {
  assert.equal(roundMinor(0.5), 1)
  assert.equal(roundMinor(-0.5), -1)
  assert.equal(roundMinor(1.4999), 1)
  assert.equal(roundMinor(-1.5001), -2)
  // The reason this is not `Math.round`: it breaks ties towards +Infinity, so
  // the two lines below would disagree about the same magnitude.
  assert.equal(Math.round(-0.5), -0)
})

test('units: half-even is the option, because tax law asks for it', function () {
  assert.equal(roundMinor(2.5, { mode: 'half-even' }), 2)
  assert.equal(roundMinor(3.5, { mode: 'half-even' }), 4)
  assert.equal(roundMinor(-2.5, { mode: 'half-even' }), -2)
  // Away from a tie it is the same function.
  assert.equal(roundMinor(2.6, { mode: 'half-even' }), 3)
})

test('units: an unknown mode is refused by name, never taken as the default', function () {
  assert.throws(() => roundMinor(1.5, { mode: 'floor' }), /unknown mode/)
})

test('units: NaN throws here, where the formatters answer an empty string', function () {
  // Display can say nothing; arithmetic cannot. A silent 0 in a total is the
  // failure this whole area exists to stop.
  assert.throws(() => roundMinor(undefined), /finite/)
  assert.throws(() => roundMinor('abc'), /finite/)
})

/* ── Allocation (`FJS-D154`) ───────────────────────────────────────── */

test('units: the parts sum to the whole — the one thing allocate promises', function () {
  assert.deepEqual(allocate(1000, [1, 1, 1]), [334, 333, 333])
  assert.equal(allocate(1000, [1, 1, 1]).reduce((a, b) => a + b, 0), 1000)
})

test('units: Fowler’s five cents by 3:7', function () {
  assert.deepEqual(allocate(5, [3, 7]), [2, 3])
})

test('units: the leftover goes to the largest fractional part, ties by position', function () {
  // Exact shares 1.5 and 1.5 — an even tie, so the earlier line takes it.
  assert.deepEqual(allocate(3, [1, 1]), [2, 1])
  // Exact shares 0.5, 1.5, 3.0 — one unit to place, two lines tied on .5 and
  // the third with no fraction at all, so position decides and the earlier of
  // the tied pair takes it.
  assert.deepEqual(allocate(5, [1, 3, 6]), [1, 1, 3])
})

test('units: a refund splits the way its charge did', function () {
  assert.deepEqual(allocate(-1000, [1, 1, 1]), [-334, -333, -333])
  assert.equal(allocate(-1000, [1, 1, 1]).reduce((a, b) => a + b, 0), -1000)
})

test('units: a zero ratio is a line that gets nothing, not an error', function () {
  assert.deepEqual(allocate(100, [1, 0, 0]), [100, 0, 0])
  assert.deepEqual(allocate(101, [0, 1, 1]), [0, 51, 50])
})

test('units: an exact division leaves nothing to distribute', function () {
  assert.deepEqual(allocate(900, [1, 1, 1]), [300, 300, 300])
  assert.deepEqual(allocate(0, [1, 2, 3]), [0, 0, 0])
})

test('units: it sums exactly over a long sweep of awkward splits', function () {
  // The negative control for the whole function. A rounding bug that is right
  // on the cases somebody thought of is still a receipt that does not add up,
  // so this asks the only question that matters over inputs nobody chose:
  // a deterministic walk, no Math.random, so a failure is reproducible.
  let seed = 12345
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648

  for (let run = 0; run < 2000; run++) {
    const lines  = 1 + Math.floor(next() * 8)
    const ratios = Array.from({ length: lines }, () => Math.floor(next() * 100))
    if (ratios.reduce((a, b) => a + b, 0) === 0) continue
    const amount = Math.floor((next() - 0.5) * 2_000_000)

    const parts = allocate(amount, ratios)
    assert.equal(parts.length, lines)
    assert.equal(parts.reduce((a, b) => a + b, 0), amount)
    assert.ok(parts.every(Number.isInteger))
    // Nobody is off by more than one unit from their exact share, which is what
    // separates a correct distribution from a sum that merely balances.
    const total = ratios.reduce((a, b) => a + b, 0)
    parts.forEach((p, i) => {
      const exact = (Math.abs(amount) * ratios[i]) / total
      assert.ok(Math.abs(Math.abs(p) - exact) < 1)
    })
  }
})

test('units: the refusals name what is wrong with the call', function () {
  assert.throws(() => allocate(10.5, [1, 1]), /whole number/)
  assert.throws(() => allocate(Number.MAX_SAFE_INTEGER + 2, [1, 1]), /2\^53/)
  assert.throws(() => allocate(10, []), /non-empty/)
  assert.throws(() => allocate(10, [1, -1]), />= 0/)
  assert.throws(() => allocate(10, [0, 0]), /sum to 0/)
})

// ─── Not a number, per surface ────────────────────────────────────────────
//
// `Number(null)`, `Number('')` and `Number([])` are all 0, so a finiteness
// check alone cannot see a missing amount. The three surfaces here answer that
// differently on purpose, and each row is paired with a value that must still
// go through — an implementation that refused everything would satisfy every
// refusal below on its own.

test('units: toMinor REFUSES a value that is not a number', function () {
  // The write path into `@money`. A silent 0 booked a free order and nothing
  // said anything, which is the same *we do not know reads as free* the
  // formatters above are arranged to avoid, on the side where it costs money.
  for (const v of [undefined, null, '', '   ', [], {}, 'abc', NaN, true]) {
    let threw = ''
    try { toMinor(v, 'USD') } catch (err) { threw = err.message }
    assert.ok(threw.startsWith('toMinor:'), `toMinor(${JSON.stringify(v)}) must refuse, got: ${threw}`)
  }
  assert.equal(toMinor(0, 'USD'), 0)          // zero is an amount
  assert.equal(toMinor('8.29', 'USD'), 829)   // the wire is text
  assert.equal(toMinor(-8.29, 'USD'), -829)
})

test('units: fromMinor answers NaN, so the CELL says nothing', function () {
  // The read path. The value came out of a nullable column and its sink is
  // `formatMoney`, which already refuses a number it cannot render — so NaN
  // carries all the way through, where 0 rendered `$0.00` and a throw would
  // have taken a screen down over one missing amount.
  for (const v of [undefined, null, '', [], {}, 'abc']) {
    assert.ok(Number.isNaN(fromMinor(v, 'USD')), `fromMinor(${JSON.stringify(v)}) must be NaN`)
    assert.equal(formatMoney(fromMinor(v, 'USD'), 'USD'), '')
  }
  assert.equal(formatMoney(fromMinor(1299, 'USD'), 'USD'), '$12.99')
  assert.equal(formatMoney(fromMinor(0, 'USD'), 'USD'), '$0.00')

  // A typo in the CODE is loud on both sides, which is the half that must not
  // become lenient along with the amount.
  assert.throws(() => fromMinor(1299, 'UDS'))
})

test('units: the formatters refuse the same set, and answer the empty string', function () {
  for (const v of [undefined, null, '', [], {}, 'abc']) {
    assert.equal(formatBytes(v), '')
    assert.equal(formatMoney(v, 'USD'), '')
  }
  assert.equal(formatBytes(0), '0 B')          // zero is a size
  assert.equal(formatBytes('1536'), '1.5 KB')  // the wire is text
  assert.equal(formatMoney(0, 'USD'), '$0.00')
})

/* ── The measure table ─────────────────────────────────────────────── */

test('measures: length and information are the tables above, not a second copy', function () {
  // What this protects is one origin. A unit added to LENGTH is a unit a .lite
  // schema can declare, with nothing else to remember — and a spelling that
  // drifted between the two lists would make `@unit(nmi)` legal and
  // `parseLength('5nmi')` not, or the reverse.
  assert.deepEqual(MEASURE_UNITS.length, [...LENGTH_UNITS])
  assert.deepEqual(MEASURE_UNITS.information, [...BYTE_UNITS])
  for (const u of LENGTH_UNITS) assert.equal(unitInfo(u).dimension, 'length')
})

test('measures: a symbol resolves to a dimension, or to nothing at all', function () {
  assert.deepEqual(unitInfo('ms'), { symbol: 'ms', dimension: 'duration', factor: 0.001 })
  assert.equal(unitInfo('furlong'), null)
  assert.equal(isKnownUnit('kg'), true)
  assert.equal(isKnownUnit('KG'), false)   // case is part of a unit
  assert.equal(isKnownUnit(undefined), false)
  assert.equal(baseUnit('mass'), 'g')
  assert.equal(baseUnit('luminosity'), null)
})

test('measures: MB and Mb are not the same unit, so the case is answered rather than folded', function () {
  // Folding would make `@unit(Mb)` silently mean megabytes on a column that
  // measures bits, which is a wrong answer nothing reports.
  assert.equal(suggestUnit('MS'), 'ms')
  assert.equal(suggestUnit('Kg'), 'kg')
  assert.equal(suggestUnit('mb'), 'MB')
  assert.equal(suggestUnit('furlong'), null)
})

test('measures: a month has no fixed length and convertUnit says so', function () {
  // The table carries the ABSENCE rather than leaving `mo` out: the fact is
  // expressible — a retention window really is stated in months — and only the
  // arithmetic is refused, at the point somebody reaches for it.
  assert.equal(unitInfo('mo').factor, null)
  assert.equal(unitInfo('yr').factor, null)
  assert.throws(() => convertUnit(3, 'mo', 'd'), /calendar unit/)
  assert.throws(() => convertUnit(3, 'd', 'yr'), /calendar unit/)
})

test('measures: converting is within one dimension and nowhere else', function () {
  assert.equal(convertUnit(1500, 'ms', 's'), 1.5)
  assert.equal(convertUnit(1, 'kg', 'g'), 1000)
  assert.equal(convertUnit(1024, 'B', 'KB'), 1)
  assert.equal(convertUnit(1, 'mi', 'm'), 1609.344)
  assert.throws(() => convertUnit(1, 'kg', 'm'), /measures mass/)
  assert.throws(() => convertUnit(1, 'kg', 'nope'), /unknown unit/)
  assert.throws(() => convertUnit('abc', 'kg', 'g'), /expected a number/)
})

// FJS-2192: a symbol is a map key, and `in` answers for Object.prototype's names.
test('units: a name inherited from Object is not a unit or a dimension', function () {
  for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    assert.equal(isKnownUnit(name), false)
    assert.equal(unitInfo(name), null)
    assert.equal(baseUnit(name), null)
  }
})

// FJS-2205: a formatter costs ~30 µs to build, so a money cell per row over a
// list pays it on every render when each call builds one.
test('units: formatMoney reuses its formatter instead of building one per call', function () {
  const Real = Intl.NumberFormat
  let built = 0
  Intl.NumberFormat = function (...a) { built++; return new Real(...a) }
  Intl.NumberFormat.prototype = Real.prototype
  try {
    for (let i = 0; i < 50; i++) {
      assert.equal(formatMoney(i, 'USD'), `$${i}.00`)
      formatMoney(i, 'EUR', { locale: 'de-DE' })
      formatMoney(i, 'JPY')
    }
    assert.ok(built <= 3, `built ${built} formatters for 150 calls`)
  } finally {
    Intl.NumberFormat = Real
  }
})

// FJS-2222: numeric edges. Each row pairs a refusal with a value that must
// still go through.
test('units: toMinor refuses an amount past 2^53, where the integer stops being exact', function () {
  assert.throws(() => toMinor(90071992547409.94, 'USD'), /toMinor:.*2\^53/)
  assert.throws(() => toMinor(1e300, 'USD'), /toMinor:/)
  assert.equal(toMinor(90071992547409.91, 'USD'), 9007199254740991)
})

test('units: a numeric string is decimal, never hex, binary or octal', function () {
  for (const v of ['0x10', '0b11', '0o7', '1_000']) {
    assert.throws(() => toMinor(v, 'USD'), /toMinor:/, v)
    assert.equal(formatMoney(v), '', v)
  }
  assert.equal(toMinor(' 12.5 ', 'USD'), 1250)
  assert.equal(toMinor('1e2', 'USD'), 10000)
  assert.equal(toMinor('-.5', 'USD'), -50)
  assert.equal(formatBytes('0x10'), '')
})

test('units: parseLength refuses a magnitude that overflows to Infinity', function () {
  assert.throws(() => parseLength('9'.repeat(400) + 'mi'), /parseLength:/)
  assert.equal(parseLength('5mi'), 8046.72)
})

test('units: allocate refuses ratios whose sum or share overflows', function () {
  assert.throws(() => allocate(100, [1e308, 1e308]), /allocate:/)
  assert.throws(() => allocate(100, [1.7e308, 1]), /allocate:/)
  assert.deepEqual(allocate(100, [1e300, 1e300]), [50, 50])
  assert.deepEqual(allocate(100, [1e10, 1e10]), [50, 50])
})

test('units: formatMoney with decimals past 100 falls back instead of throwing', function () {
  for (const decimals of [200, -1, 1.5]) assert.equal(typeof formatMoney(1, 'USD', { decimals }), 'string')
})

/* ── Exact rounding (`FJS-2142`) ───────────────────────────────────── */

test('units: divRound keeps the half-cent tie the float path loses', function () {
  // 9780 calls (scale 6) × $0.00025 (scale 9) is 2.445 dollars at 15 places; a cent is 10^13 of them.
  assert.equal(roundMinor(9780 * 0.00025 * 100), 244)
  assert.equal(divRound(9780n * 10n ** 6n * 250000n, 10n ** 13n), 245n)
})

test('units: divRound is exact past 2^53', function () {
  // 1,234,567 calls at $0.00025 is 308,641,750,000,000,000 at 15 places.
  assert.equal(divRound(308641750000000000n, 10n ** 13n), 30864n)
  assert.equal(divRound(10n ** 30n + 5n, 10n), 10n ** 29n + 1n)
})

test('units: divRound modes, signs and a negative divisor', function () {
  assert.equal(divRound(5n, 2n), 3n)
  assert.equal(divRound(-5n, 2n), -3n)
  assert.equal(divRound(5n, -2n), -3n)
  assert.equal(divRound(-5n, -2n), 3n)
  assert.equal(divRound(5n, 2n, { mode: 'half-even' }), 2n)
  assert.equal(divRound(7n, 2n, { mode: 'half-even' }), 4n)
  assert.equal(divRound(-5n, 2n, { mode: 'half-even' }), -2n)
  assert.equal(divRound(14n, 5n), 3n)
  assert.equal(divRound(-14n, 5n), -3n)
  assert.equal(divRound(6n, 3n), 2n)
  assert.equal(divRound(0n, 7n), 0n)
})

test('units: divRound refuses what is not a bigint, a zero divisor and an unknown mode', function () {
  assert.throws(() => divRound(1, 2n), /bigint/)
  assert.throws(() => divRound(1n, 2), /bigint/)
  assert.throws(() => divRound(1n, 0n), /zero/)
  assert.throws(() => divRound(1n, 2n, { mode: 'floor' }), /unknown mode/)
})

test('units: a refund is the mirror of its charge', function () {
  assert.equal(toMinor(1.125, 'USD'), 113)
  assert.equal(toMinor(-1.125, 'USD'), -113)
  assert.ok(Object.is(toMinor(-0, 'USD'), 0))
})

test('units: allocate sums to the amount past 2^53', function () {
  assert.equal(allocate(8166466943321783, [46]).reduce((a, b) => a + b, 0), 8166466943321783)
})

test('units: a unit is picked by magnitude and never prints a full step', function () {
  assert.equal(formatDistance(-5000), '-5.0 km')
  assert.equal(formatBytes(1048575), '1.0 MB')
})

test('units: a locale Intl refuses keeps the currency decimals', function () {
  assert.equal(formatMoney(1235, 'JPY', { locale: 'en_US' }), 'JPY 1235')
})
