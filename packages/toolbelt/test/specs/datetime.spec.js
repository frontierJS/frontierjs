/*
 * datetime.spec.js
 *
 * Two halves, graded differently. The zone arithmetic is graded against Temporal:
 * `fixtures/datetime-vectors.json` is the polyfill's answer for every wall clock
 * around every transition in twelve zones, and each vector test carries a
 * NEGATIVE CONTROL — the obvious one-line inverse, run over the same rows, must
 * fail some of them, or the fixture has stopped sampling the edges and grades
 * nothing. The formatter has no reference, so its rows are the prototype's measured
 * failures, each beside the ordinary spelling that must keep working.
 *
 * Every row names its zone. No assertion here may depend on the host's zone —
 * the prototype's suite passed only in MST.
 *
 * Runs under node and bun, and the zone table is each runtime's own ICU. A row
 * that fails on one runtime only is a zone whose rules changed between the two
 * tables, which is `FJS-D268`'s stated limit rather than a kit bug: move the zone
 * out of the generator's list rather than special-casing it here.
 */

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { partsIn, resolveWall, fromWall, format, relative, dayHeader, createDatetime, plainDateIn, distinctDays, addToDate, daysBetween, startOfDay, dueAt, offsetSpans, isZoneName } from '../../src/datetime/datetime.js'

const here   = dirname(fileURLToPath(import.meta.url))
const VECTORS = JSON.parse(readFileSync(join(here, '..', 'fixtures', 'datetime-vectors.json'), 'utf8'))

const wallFields = (s) => {
  const [date, time] = s.split('T')
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute]     = time.split(':').map(Number)
  return { year, month, day, hour, minute }
}

const JULY_4 = Date.UTC(2026, 6, 4, 16, 5, 3)   // a Saturday; 10:05:03 in Denver

/* ── The vectors ────────────────────────────────────────────────────── */

test('datetime: offsetSpans puts every vector instant in the span holding its own offset', function () {
  // Per zone, the spans over the instants the vectors name around its
  // transitions, then each instant's span offset against Temporal's offset for
  // it (via partsIn, itself graded against the vectors above). Negative control:
  // one fixed offset per zone — the first span alone — must be wrong for some.
  const byZone = new Map()
  for (const [zone, , , , , reject] of VECTORS.resolve)
    if (reject !== null) (byZone.get(zone) ?? byZone.set(zone, []).get(zone)).push(reject)
  const wrong = []
  let controlWrong = 0
  for (const [zone, instants] of byZone) {
    const spans = offsetSpans(Math.min(...instants), Math.max(...instants), zone)
    for (const at of instants) {
      const span = spans.findLast(sp => sp.from <= at)
      const want = partsIn(at, zone).offset * 60000
      if (span.offset !== want) wrong.push(`${zone} ${new Date(at).toISOString()}: span ${span.offset}, Temporal ${want}`)
      if (spans[0].offset !== want) controlWrong++
    }
  }
  assert.equal(wrong.length, 0, wrong.slice(0, 5).join('\n      '))
  assert.ok(controlWrong > 0, 'one offset per zone must be wrong somewhere, or the fixture samples no transition')
})

test('datetime: offsetSpans is one span where the zone keeps one offset, and refuses a backwards range', function () {
  assert.deepEqual(offsetSpans('2024-01-01T00:00:00Z', '2025-01-01T00:00:00Z', 'Asia/Tokyo'), [{ from: Date.UTC(2024, 0, 1), offset: 9 * 3600000 }])
  const ny = offsetSpans('2024-01-01T00:00:00Z', '2025-01-01T00:00:00Z', 'America/New_York')
  assert.deepEqual(ny.map(s => [new Date(s.from).toISOString(), s.offset / 60000]),
    [['2024-01-01T00:00:00.000Z', -300], ['2024-03-10T07:00:00.000Z', -240], ['2024-11-03T06:00:00.000Z', -300]])
  assert.throws(() => offsetSpans('2025-01-01T00:00:00Z', '2024-01-01T00:00:00Z', 'UTC'), /from <= to/)
})


test('datetime: fromWall agrees with Temporal in all four disambiguation modes', function () {
  const wrong = []
  for (const [zone, wall, ...expected] of VECTORS.resolve) {
    VECTORS.modes.forEach((disambiguation, i) => {
      let got
      try { got = fromWall(wallFields(wall), zone, { disambiguation }) } catch { got = null }
      if (got !== expected[i]) wrong.push(`${zone} ${wall} ${disambiguation}: expected ${expected[i]}, got ${got}`)
    })
  }
  assert.equal(wrong.length, 0, wrong.slice(0, 5).join('\n      '))
})

test('datetime: resolveWall answers two instants in an overlap, none in a gap, one otherwise', function () {
  let overlaps = 0
  let gaps     = 0
  for (const [zone, wall, , earlier, later, reject] of VECTORS.resolve) {
    const hits = resolveWall(wallFields(wall), zone)
    if (reject !== null) {
      assert.deepEqual(hits, [reject], `${zone} ${wall}`)
    } else if (hits.length === 2) {
      overlaps++
      assert.deepEqual(hits, [earlier, later], `${zone} ${wall}`)
    } else {
      gaps++
      assert.equal(hits.length, 0, `${zone} ${wall}`)
    }
  }
  assert.ok(overlaps > 50 && gaps > 50, `the fixture must sample both edges; overlaps ${overlaps}, gaps ${gaps}`)
})

test('datetime: the obvious inverse fails the same rows (negative control)', function () {
  let wrong = 0
  for (const [zone, wall, compatible] of VECTORS.resolve) {
    const f  = wallFields(wall)
    const ms = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute)
    if (ms - partsIn(ms, zone).offset * 60_000 !== compatible) wrong++
  }
  assert.ok(wrong > 50, `subtracting the offset at the wall clock must be wrong around transitions; wrong on ${wrong}`)
})

test('datetime: partsIn agrees with Temporal, including the millisecond before each transition', function () {
  const wrong = []
  for (const [zone, ms, ...expected] of VECTORS.parts) {
    const p   = partsIn(ms, zone)
    const got = [p.year, p.month, p.day, p.hour, p.minute, p.second, p.millisecond, p.weekday, p.offset]
    if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(`${zone} ${ms}: expected ${expected}, got ${got}`)
  }
  assert.equal(wrong.length, 0, wrong.slice(0, 5).join('\n      '))
})

test('datetime: W and GGGG agree with Temporal at both ends of every year', function () {
  let differs = 0
  for (const [date, week, weekYear] of VECTORS.weeks) {
    const ms = Date.parse(date + 'T12:00:00Z')
    assert.equal(format(ms, 'W GGGG', { timeZone: 'UTC' }), `${week} ${weekYear}`, date)
    if (format(ms, 'YYYY', { timeZone: 'UTC' }) !== String(weekYear)) differs++
  }
  assert.ok(differs > 0, 'the fixture must hold dates whose week year is not their calendar year')
})

test('datetime: addToDate agrees with Temporal, clamping into the month it lands in', function () {
  const wrong = []
  for (const [date, duration, expected] of VECTORS.added) {
    const got = addToDate(date, duration)
    if (got !== expected) wrong.push(`${date} + ${JSON.stringify(duration)}: expected ${expected}, got ${got}`)
  }
  assert.equal(wrong.length, 0, wrong.slice(0, 5).join('\n      '))
})

test('datetime: a month added the Date way rolls over on the same rows (negative control)', function () {
  let wrong = 0
  for (const [date, duration, expected] of VECTORS.added) {
    if (!duration.months || Object.keys(duration).length > 1) continue
    const d = new Date(date + 'T00:00:00Z')
    d.setUTCMonth(d.getUTCMonth() + duration.months)
    if (d.toISOString().slice(0, 10) !== expected) wrong++
  }
  assert.ok(wrong > 10, `setUTCMonth must roll 01-31 into March; wrong on ${wrong}`)
})

test('datetime: daysBetween agrees with Temporal', function () {
  const wrong = VECTORS.between.filter(([a, b, days]) => daysBetween(a, b) !== days)
  assert.equal(wrong.length, 0, wrong.slice(0, 5).map(String).join('\n      '))
})

test('datetime: startOfDay agrees with Temporal on every transition day', function () {
  const wrong = []
  for (const [zone, date, expected] of VECTORS.days) {
    const got = startOfDay(date, zone)
    if (got !== expected) wrong.push(`${zone} ${date}: expected ${expected}, got ${got}`)
  }
  assert.equal(wrong.length, 0, wrong.slice(0, 5).join('\n      '))
})

test('datetime: midnight minus the day\'s noon offset misses a day that does not start at midnight (negative control)', function () {
  let wrong = 0
  for (const [zone, date, expected] of VECTORS.days) {
    const noon = Date.parse(date + 'T12:00:00Z')
    if (Date.parse(date + 'T00:00:00Z') - partsIn(noon, zone).offset * 60_000 !== expected) wrong++
  }
  assert.ok(wrong > 0, `the fixture must hold a day that starts at 01:00 (Santiago); wrong on ${wrong}`)
})

test('datetime: plainDateIn is the calendar half of partsIn', function () {
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  for (const [zone, ms, year, month, day] of VECTORS.parts) {
    assert.equal(plainDateIn(ms, zone), `${pad(year, 4)}-${pad(month)}-${pad(day)}`, `${zone} ${ms}`)
  }
  assert.equal(plainDateIn('2026-01-31T01:00:00Z', 'America/New_York'), '2026-01-30', 'an evening in New York is the next day in UTC')
})

// FJS-2615 / FJS-D999: ELA's contact bars count the distinct days, in the
// account's zone, a ticket had an outbound attempt on, and keyed each instant
// through its own Intl formatter. SQLite has no zone table, so a fixed offset
// is the only SQL form, and it is an hour off across a transition.
test('datetime: distinctDays is the sorted set of zone days a list of instants falls on', function () {
  const NY = 'America/New_York'
  assert.deepEqual(distinctDays(['2026-01-31T20:00:00Z', '2026-01-31T01:00:00Z', '2026-01-30T15:00:00Z'], NY), ['2026-01-30', '2026-01-31'])
  assert.deepEqual(distinctDays(['2026-01-31T20:00:00Z', '2026-01-31T01:00:00Z'], 'UTC'), ['2026-01-31'])

  // 2026-11-01 is 25 hours in New York: 00:30 EDT and 23:30 EST are one day.
  const fallBack = ['2026-11-01T04:30:00Z', '2026-11-02T04:30:00Z']
  assert.deepEqual(distinctDays(fallBack, NY), ['2026-11-01'])
  const fixedOffset = new Set(fallBack.map(iso => new Date(Date.parse(iso) - 4 * 3_600_000).toISOString().slice(0, 10)))
  assert.equal(fixedOffset.size, 2, 'the fixed-offset key must split the 25-hour day, or this row grades nothing')

  assert.deepEqual(distinctDays([Date.parse('2026-03-05T12:00:00Z'), new Date('2026-03-05T13:00:00Z'), null, undefined], 'UTC'), ['2026-03-05'], 'a null instant falls on no day')
  assert.deepEqual(distinctDays(new Set(['2026-03-05T12:00:00Z']), 'UTC'), ['2026-03-05'], 'any iterable')
  assert.deepEqual(distinctDays([], NY), [])
  assert.throws(() => distinctDays('2026-03-05T12:00:00Z', NY), /distinctDays\(\) needs a list of instants/)
  assert.throws(() => distinctDays(['2026-03-05T12:00:00Z']), /timeZone is required/)
  assert.throws(() => distinctDays(['not a date'], NY), /is not an instant/)
})

test('datetime: a plain date is YYYY-MM-DD and a real day, or refused by name', function () {
  assert.throws(() => addToDate('2026-02-30', { days: 1 }), /day 30, out of range 1-28/)
  assert.throws(() => addToDate('2026-09-14T00:00:00Z', { days: 1 }), /not a plain date.*plainDateIn/)
  assert.throws(() => daysBetween('2026-09-14', 20260915), /to 20260915 is not a plain date/)
  assert.throws(() => addToDate('2026-09-14', { hours: 1 }), /"hours" is not one of years, months, weeks, days/)
  assert.throws(() => addToDate('2026-09-14', { months: 1.5 }), /months must be an integer/)
  assert.throws(() => addToDate('2026-09-14', { months: 1, days: -1 }), /mixes signs/)
  assert.equal(addToDate('2026-01-31', { months: 1 }), '2026-02-28')
  assert.equal(addToDate(addToDate('2026-01-31', { months: 1 }), { months: 1 }), '2026-03-28', 'the clamp does not remember its day — the stated limit')
})

/* ── Instants and zones ─────────────────────────────────────────────── */

test('datetime: an instant is epoch ms, a Date, or an ISO string with a zone', function () {
  const iso = '2026-07-04T16:05:03Z'
  assert.equal(partsIn(JULY_4, 'UTC').hour, 16)
  assert.equal(partsIn(Date.parse(iso), 'UTC').hour, 16)
  assert.equal(partsIn('2026-07-04T10:05:03.123456-06:00', 'UTC').millisecond, 123)
  assert.equal(format(iso, 'YYYY-MM-DD hh:mm:ss', { timeZone: 'UTC' }), '2026-07-04 16:05:03')
})

test('datetime: a string with no zone is refused, and told where to go', function () {
  assert.throws(() => partsIn('2026-07-04 16:05:03', 'UTC'), /not an instant.*fromWall/)
  assert.throws(() => partsIn('2026-07-04T16:05:03', 'UTC'), /needs a Z or an offset/)
  assert.throws(() => partsIn(NaN, 'UTC'), /not an instant/)
})

test('datetime: an impossible date or time is refused, never rolled forward', function () {
  assert.throws(() => partsIn('2026-02-30T00:00:00Z', 'UTC'), /not an instant/)
  assert.throws(() => partsIn('2026-02-29T00:00:00Z', 'UTC'), /not an instant/)
  assert.throws(() => partsIn('2026-13-01T00:00:00Z', 'UTC'), /not an instant/)
  assert.throws(() => partsIn('2026-01-01T24:00:00Z', 'UTC'), /not an instant/)
  assert.throws(() => partsIn('2026-01-01T00:60:00Z', 'UTC'), /not an instant/)
  assert.equal(partsIn('2028-02-29T23:59:59Z', 'UTC').day, 29)
})

test('datetime: the zone is required and an unknown one is named', function () {
  assert.throws(() => format(JULY_4, 'YYYY'), /timeZone is required/)
  assert.throws(() => partsIn(JULY_4, 'Mars/Olympus'), /unknown time zone "Mars\/Olympus"/)
})

test('datetime: partsIn — weekday is ISO and offset is minutes east', function () {
  const p = partsIn(JULY_4, 'America/Denver')
  assert.deepEqual(p, { year: 2026, month: 7, day: 4, hour: 10, minute: 5, second: 3, millisecond: 0, weekday: 6, offset: -360 })
  assert.equal(partsIn(JULY_4, 'Asia/Kathmandu').offset, 345)
})

test('datetime: partsIn before 1 CE counts years astronomically, as the ISO string does', function () {
  const bc = Date.parse('-000001-06-01T00:00:00Z')
  const p  = partsIn(bc, 'UTC')
  assert.deepEqual([p.year, p.month, p.day, p.offset], [-1, 6, 1, 0])
  assert.equal(partsIn(Date.parse('0000-06-01T00:00:00Z'), 'UTC').year, 0)
  assert.equal(partsIn(Date.parse('0001-06-01T00:00:00Z'), 'UTC').year, 1)
  assert.equal(partsIn(bc, 'America/Denver').year, -1)
  assert.ok(Math.abs(partsIn(bc, 'America/Denver').offset) < 1000, 'local mean time, not a year of minutes')
})

test('datetime: fromWall refuses an impossible calendar date rather than rolling it over', function () {
  assert.throws(() => fromWall({ year: 2026, month: 2, day: 29 }, 'UTC'), /day 29 is out of range 1-28/)
  assert.throws(() => fromWall({ year: 2026, month: 13, day: 1 }, 'UTC'), /month 13/)
  assert.throws(() => fromWall({ year: 2026, month: 1, day: 1, hour: 24 }, 'UTC'), /hour 24/)
  assert.equal(fromWall({ year: 2024, month: 2, day: 29 }, 'UTC'), Date.UTC(2024, 1, 29))
})

test('datetime: reject names the gap and the overlap in different words', function () {
  const opts = { disambiguation: 'reject' }
  assert.throws(() => fromWall({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, 'America/New_York', opts), /does not exist/)
  assert.throws(() => fromWall({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, 'America/New_York', opts), /happens twice/)
  assert.throws(() => fromWall({ year: 2026, month: 1, day: 1 }, 'UTC', { disambiguation: 'nearest' }), /not one of compatible, earlier, later, reject/)
})

/* ── format: the prototype's failures, each beside the ordinary spelling ── */

const denver = (pattern, options) => format(JULY_4, pattern, { timeZone: 'America/Denver', ...options })

test('format: the ordinary patterns', function () {
  assert.equal(denver('YYYY-MM-DD'), '2026-07-04')
  assert.equal(denver('MM/DD/YY'), '07/04/26')
  assert.equal(denver('DDDD, MMMM D, YYYY'), 'Saturday, July 4, 2026')
  assert.equal(denver('DDD MMM D'), 'Sat Jul 4')
  assert.equal(denver('DDDD [the] D[th]'), 'Saturday the 4th')
})

test('format: hh is 24-hour unless the pattern names a day period', function () {
  assert.equal(format(JULY_4, 'hh:mm:ss', { timeZone: 'UTC' }), '16:05:03', 'the prototype answered 04:05:03')
  assert.equal(format(JULY_4, 'h:mm aa', { timeZone: 'UTC' }), '4:05 PM')
  assert.equal(format(JULY_4, 'hh:mm a', { timeZone: 'UTC' }), '04:05 P')
  assert.equal(format(Date.UTC(2026, 0, 1), 'h:mm aa', { timeZone: 'UTC' }), '12:00 AM')
  assert.equal(format(Date.UTC(2026, 0, 1), 'hh:mm', { timeZone: 'UTC' }), '00:00')
})

test('format: minutes and seconds pad without an hour beside them', function () {
  assert.equal(format(Date.UTC(2026, 0, 1, 9, 5, 1), 'mm:ss', { timeZone: 'UTC' }), '05:01', 'the prototype answered 5:1')
  assert.equal(format(Date.UTC(2026, 0, 1, 9, 5, 1), 'm s', { timeZone: 'UTC' }), '5 1')
})

test('format: two tokens of one unit keep their own styles', function () {
  assert.equal(denver('MM (MMMM)'), '07 (July)', 'the prototype gave every token of a unit the LAST one\'s style')
  assert.equal(denver('WWW W [of] YYYY'), 'W1 27 of 2026')
  assert.equal(denver('t tt ttt'), '-06:00 MDT Mountain Daylight Time')
})

test('format: text that is not made of tokens is refused, not substituted', function () {
  assert.throws(() => denver('Today is DDDD'), /"Today" in pattern "Today is DDDD" is not made of tokens — bracket literal text, as in \[Today\]/)
  assert.equal(denver('[Today is] DDDD'), 'Today is Saturday')
  assert.equal(denver('hhmm'), '1005', 'a run of tokens with no separator still splits')
  assert.throws(() => denver('[YYYY'), /unclosed \[ at position 0/)
})

test('format: HH is refused with the hour tokens named', function () {
  assert.throws(() => denver('YYYY-MM-DD HH:mm'), /"HH" .* the hour is hh or h \(lowercase is the time\)/)
  let message = ''
  try { denver('Today') } catch (e) { message = e.message }
  assert.ok(message && !/the hour is/.test(message), 'the hint is for H alone')
})

test('format: a word made of token letters is taken as tokens — the stated limit', function () {
  assert.equal(denver('h:mm aa at'), '10:05 AM A-06:00')
  assert.equal(denver('h:mm aa [at]'), '10:05 AM at')
})

test('format: the week year is its own token', function () {
  const dec30 = Date.UTC(2024, 11, 30, 12)
  assert.equal(format(dec30, '[Week] W, GGGG', { timeZone: 'UTC' }), 'Week 1, 2025')
  assert.equal(format(dec30, 'YYYY-MM-DD', { timeZone: 'UTC' }), '2024-12-30')
})

test('format: quarters and week-of-month', function () {
  assert.equal(denver('Q QQ QQQ QQQQ'), '3 03 Q3 3rd quarter')
  assert.equal(format(Date.UTC(2026, 6, 13, 12), 'WWW WWWW', { timeZone: 'UTC' }), 'W3 3rd week')
})

test('format: names follow the locale and numbers stay Latin', function () {
  assert.equal(denver('DDDD, D [de] MMMM', { locale: 'es' }), 'sábado, 4 de julio', 'the prototype ignored the locale')
  assert.equal(denver('YYYY-MM-DD', { locale: 'ar-EG' }), '2026-07-04')
  assert.throws(() => denver('QQQQ', { locale: 'es' }), /QQQQ spells an English ordinal and the locale is "es"/)
  assert.equal(denver('QQQQ', { locale: 'en-GB' }), '3rd quarter')
})

test('format: the caller\'s options object is not written to', function () {
  const options = { timeZone: 'UTC' }
  format(JULY_4, 'YYYY MMMM aa', options)
  assert.deepEqual(options, { timeZone: 'UTC' })
})

/* ── relative ───────────────────────────────────────────────────────── */

const NOW = Date.UTC(2026, 6, 4, 12)
const ago = (ms, options) => relative(NOW - ms, NOW, options)
const M = 60_000, H = 60 * M, D = 24 * H

test('relative: the largest whole unit, floored', function () {
  assert.equal(ago(3 * H + 59 * M), '3 hours ago')
  assert.equal(ago(30 * H), '1 day ago', 'elapsed, not calendar')
  assert.equal(ago(30 * D), '4 weeks ago')
  assert.equal(ago(31 * D), '1 month ago')
  assert.equal(ago(365 * D), '11 months ago')
  assert.equal(ago(366 * D), '1 year ago')
  assert.equal(relative(NOW + 2 * H, NOW), 'in 2 hours')
})

test('relative: under a minute is now, never an empty string', function () {
  assert.equal(ago(0), 'now', 'the prototype answered an empty string')
  assert.equal(ago(59_999), 'now')
  assert.equal(ago(60_000), '1 minute ago')
})

test('relative: narrow is what basecamp wrote by hand', function () {
  assert.equal(ago(5 * M, { style: 'narrow' }), '5m ago')
  assert.equal(ago(2 * H, { style: 'narrow' }), '2h ago')
  assert.equal(ago(3 * D, { style: 'narrow' }), '3d ago')
})

test('relative: now is required and a bad style is named', function () {
  assert.throws(() => relative(NOW), /needs now.*createDatetime/)
  assert.throws(() => ago(H, { style: 'tiny' }), /style "tiny"/)
})

/* ── dayHeader ──────────────────────────────────────────────────────── */

// FJS-2008: NOW is Saturday 4 July 2026, 06:00 in Denver and already Sunday 00:00 in Auckland.
const header = (iso, options) => dayHeader(iso, NOW, { timeZone: 'America/Denver', ...options })

test('dayHeader: today, yesterday, a weekday inside the week, then a date', function () {
  assert.equal(header('2026-07-04T08:00:00Z'), 'Today')
  assert.equal(header('2026-07-03T08:00:00Z'), 'Yesterday')
  assert.equal(header('2026-07-02T08:00:00Z'), 'Thursday')
  assert.equal(header('2026-06-28T08:00:00Z'), 'Sunday')
  assert.equal(header('2026-06-27T08:00:00Z'), 'Jun 27', 'a week back is Saturday again, so it is a date')
  assert.equal(header('2025-12-31T20:00:00Z'), 'Dec 31, 2025')
  assert.equal(header('2026-07-05T20:00:00Z'), 'Tomorrow')
  assert.equal(header('2026-07-06T20:00:00Z'), 'Jul 6', 'ahead of tomorrow is a date, never a weekday that names a past day')
})

test('dayHeader: the day is the zone\'s, not the UTC date', function () {
  // 2026-07-04T03:00Z is still 3 July in Denver and already 4 July in UTC.
  assert.equal(header('2026-07-04T03:00:00Z'), 'Yesterday')
  assert.equal(dayHeader('2026-07-04T03:00:00Z', NOW, { timeZone: 'UTC' }), 'Today')
  assert.equal(dayHeader(NOW, NOW, { timeZone: 'Pacific/Auckland' }), 'Today')
  assert.equal(dayHeader('2026-07-05T12:00:00Z', NOW, { timeZone: 'Pacific/Auckland' }), 'Tomorrow')
})

test('dayHeader: two instants share a header exactly when they share a day', function () {
  const keys = new Set()
  for (let i = 0; i < 40; i++) keys.add(header(NOW - i * 6 * H))
  assert.equal(keys.size, 11, '40 six-hour steps cover ten days and a day')
  assert.equal(header('2026-07-03T06:00:00Z'), header('2026-07-04T05:59:00Z'))
})

test('dayHeader: locale names the words, zone and now are required', function () {
  assert.equal(header('2026-07-03T08:00:00Z', { locale: 'es' }), 'Ayer')
  assert.equal(header('2026-07-02T08:00:00Z', { locale: 'es' }), 'Jueves')
  assert.throws(() => dayHeader(NOW, NOW), /timeZone is required/)
  assert.throws(() => dayHeader(NOW, undefined, { timeZone: 'UTC' }), /needs now.*createDatetime/)
})

test('createDatetime: dayHeaderNow reads the clock and the zone it was handed', function () {
  let clock = NOW
  const dt = createDatetime({ timeZone: 'America/Denver', now: () => clock })
  assert.equal(dt.dayHeaderNow('2026-07-03T08:00:00Z'), 'Yesterday')
  clock += 2 * D
  assert.equal(dt.dayHeaderNow('2026-07-03T08:00:00Z'), 'Friday')
  assert.equal(dt.dayHeader('2026-07-03T08:00:00Z', NOW, { timeZone: 'UTC' }), 'Yesterday')
})

/* ── createDatetime ─────────────────────────────────────────────────── */

test('createDatetime: relativeToNow reads the clock it was handed', function () {
  let clock = NOW
  const dt = createDatetime({ timeZone: 'America/Denver', now: () => clock })
  assert.equal(dt.relativeToNow(NOW - 2 * H), '2 hours ago')
  clock += H
  assert.equal(dt.relativeToNow(NOW - 2 * H), '3 hours ago')
})

test('createDatetime: binds locale and zone, and a per-call option wins', function () {
  const dt = createDatetime({ locale: 'es', timeZone: 'America/Denver', now: () => NOW })
  assert.equal(dt.format(JULY_4, 'DDDD hh:mm'), 'sábado 10:05')
  assert.equal(dt.format(JULY_4, 'hh:mm', { timeZone: 'UTC' }), '16:05')
  assert.equal(dt.partsIn(JULY_4).offset, -360)
  assert.equal(dt.fromWall({ year: 2026, month: 7, day: 4, hour: 10, minute: 5, second: 3 }), JULY_4)
  assert.equal(dt.relative(NOW - 2 * H, NOW), 'hace 2 horas')
})

test('createDatetime: two instances share nothing', function () {
  const a = createDatetime({ timeZone: 'UTC', now: () => NOW })
  const b = createDatetime({ timeZone: 'Asia/Kolkata', now: () => NOW })
  assert.equal(a.format(JULY_4, 'hh:mm'), '16:05')
  assert.equal(b.format(JULY_4, 'hh:mm'), '21:35')
  assert.equal(a.format(JULY_4, 'hh:mm'), '16:05')
  assert.ok(Object.isFrozen(a))
})

test('dueAt: an x-commitments entry over one row, an instant or a day', function () {
  const lit   = { on: 'createdAt', kind: 'instant', offset: { sign: 1, value: 14, unit: 'd' } }
  const col   = { on: 'dueOn', kind: 'day', offset: { sign: 1, field: 'graceDays', unit: 'd' } }
  const month = { on: 'dueOn', kind: 'day', offset: { sign: 1, value: 1, unit: 'mo' } }
  assert.equal(dueAt(lit, { createdAt: '2026-09-21T10:00:00Z' }), '2026-10-05T10:00:00.000Z')
  assert.equal(dueAt(lit, { createdAt: new Date('2026-09-21T10:00:00Z') }), '2026-10-05T10:00:00.000Z', 'a Date reads as itself')
  assert.equal(dueAt({ on: 'at', kind: 'instant', offset: { sign: -1, value: 2, unit: 'h' } }, { at: '2026-09-21T10:00:00Z' }), '2026-09-21T08:00:00.000Z')
  assert.equal(dueAt(col, { dueOn: '2026-01-09', graceDays: 3 }), '2026-01-12')
  assert.equal(dueAt(month, { dueOn: '2026-01-31' }), '2026-02-28', 'a month clamps, where SQLite\'s modifier overflows into March')
  assert.equal(dueAt({ on: 'dueOn', kind: 'day', offset: null }, { dueOn: '2026-01-09' }), '2026-01-09')
})

test('dueAt: a null anchor, a null offset column, or an unreadable instant is not owed yet', function () {
  const col = { on: 'dueOn', kind: 'day', offset: { sign: 1, field: 'graceDays', unit: 'd' } }
  assert.equal(dueAt(col, { dueOn: null, graceDays: 3 }), null)
  assert.equal(dueAt(col, { dueOn: '2026-01-09', graceDays: null }), null)
  assert.equal(dueAt(col, null), null)
  assert.equal(dueAt({ on: 'at', kind: 'instant', offset: null }, { at: '2026-01-09 10:00:00' }), null, 'a time with no zone is not an instant')
})

test('dueAt: an offset or anchor a screen holds mid-typing answers null, never throws', function () {
  const inst = o => ({ on: 'at', kind: 'instant', offset: o })
  const day  = o => ({ on: 'dueOn', kind: 'day', offset: o })
  const at   = { at: '2026-09-21T10:00:00Z' }
  assert.equal(dueAt(inst({ sign: 1, value: 'abc', unit: 'd' }), at), null, 'a non-numeric instant offset')
  assert.equal(dueAt(inst({ sign: 1, value: 1e9, unit: 'd' }), at), null, 'an instant offset past the Date range')
  assert.equal(dueAt(inst({ sign: 1, field: 'n', unit: 'd' }), { ...at, n: 'abc' }), null)
  assert.equal(dueAt(day({ sign: 1, value: 3, unit: 'd' }), { dueOn: '' }), null, 'an empty day anchor')
  assert.equal(dueAt(day({ sign: 1, value: 3, unit: 'd' }), { dueOn: 'garbage' }), null, 'an unreadable day anchor')
  assert.equal(dueAt(day({ sign: 1, field: 'n', unit: 'd' }), { dueOn: '2026-01-09', n: 'abc' }), null, 'a non-numeric day offset')
  assert.equal(dueAt(day({ sign: 1, field: 'n', unit: 'd' }), { dueOn: '2026-01-09', n: 1.5 }), null, 'a non-integer day offset')
  assert.equal(dueAt(day({ sign: 1, value: 1e12, unit: 'd' }), { dueOn: '2026-01-09' }), null, 'a day offset past the calendar')
})

test('createDatetime: today is the day the clock is on in the instance\'s zone', function () {
  const late = Date.UTC(2026, 0, 31, 1)   // 20:00 on the 30th in New York
  const dt = createDatetime({ timeZone: 'America/New_York', now: () => late })
  assert.equal(dt.today(), '2026-01-30')
  assert.equal(dt.today('UTC'), '2026-01-31')
  assert.equal(dt.startOfDay('2026-01-30'), Date.UTC(2026, 0, 30, 5))
  assert.equal(dt.plainDateIn(late, 'Asia/Kolkata'), '2026-01-31')
})

test('createDatetime: the zone and the clock are required up front', function () {
  assert.throws(() => createDatetime({ now: () => NOW }), /timeZone is required/)
  assert.throws(() => createDatetime({ timeZone: 'UTC' }), /needs now/)
  assert.throws(() => createDatetime({ timeZone: 'UTC', now: () => 'yesterday' }).relativeToNow(NOW), /now\(\) "yesterday" is not an instant/)
})

// A caller handing offsetSpans the MIN and MAX of a column, one row dated
// 9999, would read the zone every twelve hours for eight thousand years.
test('datetime: offsetSpans reads the zone a bounded number of times over any range', function () {
  const real = Intl.DateTimeFormat.prototype.formatToParts
  let reads = 0
  Intl.DateTimeFormat.prototype.formatToParts = function (...a) {
    if (++reads > 5000) throw new Error('offsetSpans read the zone more than 5000 times')
    return real.apply(this, a)
  }
  try {
    assert.throws(() => offsetSpans('2020-01-01T00:00:00Z', '9999-12-31T00:00:00Z', 'America/Denver'), /at most 100 years/)
    assert.equal(offsetSpans('9999-01-01T00:00:00Z', '9999-12-31T00:00:00Z', 'America/Denver').length, 3)
  } finally {
    Intl.DateTimeFormat.prototype.formatToParts = real
  }
})

// FJS-2074: a formatter costs ~1 ms to build, so a zone read per row over a
// list is seconds when each read builds one.
test('datetime: a zone read reuses its formatter instead of building one per call', function () {
  const Real = Intl.DateTimeFormat
  let built = 0
  Intl.DateTimeFormat = function (...a) { built++; return new Real(...a) }
  Intl.DateTimeFormat.prototype = Real.prototype
  try {
    for (let i = 0; i < 50; i++) {
      startOfDay('2020-09-06', 'America/Chicago')
      format(NOW + i * 1000, 'DDDD, MMMM D YYYY hh:mm:ss', { timeZone: 'America/Chicago' })
    }
    assert.ok(built < 20, `built ${built} formatters for 100 calls`)
  } finally {
    Intl.DateTimeFormat = Real
  }
})

test('datetime: offsetSpans ends on a fractional instant', function () {
  // Looped forever: the search is over whole milliseconds and never reached the end.
  const T = Date.UTC(2024, 2, 10, 7)
  assert.equal(offsetSpans(T - 3600000, T + 0.3, 'America/New_York').length, 2)
})

test('datetime: a header names one calendar', function () {
  const o = { locale: 'fa-IR', timeZone: 'UTC' }, now = '2026-10-01T00:00:00Z'
  assert.ok(dayHeader('2026-06-22T12:00:00Z', now, o) !== dayHeader('2026-07-22T12:00:00Z', now, o))
})

test('datetime: a month has no length on an instant, so dueAt answers null', function () {
  const c = { on: 'a', kind: 'instant', offset: { sign: 1, value: 1, unit: 'mo' } }
  assert.equal(dueAt(c, { a: '2026-01-31T10:00:00Z' }), null)
})

test('isZoneName takes a region, an alias and UTC, and no offset or abbreviation', () => {
  for (const zone of ['America/New_York', 'Asia/Calcutta', 'US/Eastern', 'Etc/UTC', 'UTC', 'GMT']) assert.equal(isZoneName(zone), true, zone)
  for (const zone of ['EST', 'CET', 'Japan', '+02:00', '-0500', 'America/NewYork', '', null, 5]) assert.equal(isZoneName(zone), false, String(zone))
})
