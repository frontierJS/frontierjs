// validate.js — field-level validation and transform engine
//
// Field-level validators (declared in schema.lite):
//   String:  @email, @url, @datetime, @regex, @length, @startsWith, @endsWith, @contains
//   Number:  @lt, @lte, @gt, @gte
//   Any:     custom message via second argument
//
// String transforms (applied BEFORE validation and write):
//   @trim, @lower, @upper
//
// Rules written in code (a `$validate` array in computed.js), each bound to
// the schema: a rule with a `path` to that field's `@validate`, a path-less
// rule to the model's `@@validate` (`FJS-D2241`; boot checks the pairing in
// `normalizeComputed`):
//   { check: data => boolean, message: string, path?: string[] }
//
// All validators skip null/undefined values — use NOT NULL in schema for required fields.

import { transform, isTransform } from '@frontierjs/toolbelt/transforms'
import { isRankKey } from '@frontierjs/toolbelt/rank'
import { parseCron } from '@frontierjs/toolbelt/cron'

// ─── Error type ───────────────────────────────────────────────────────────────

export class ValidationError extends Error {
  /**
   * @param {Array<{ path: string[], message: string }>} errors
   */
  constructor(errors) {
    // An empty path is a record-level refusal — a `@@check` spans columns, so
    // there is no box to name — and joining it anyway produced a leading `: `.
    const summary = errors.map(e =>
      (e.path?.length ? `${e.path.join('.')}: ${e.message}` : e.message)).join(', ')
    super(`Validation failed — ${summary}`)
    this.name       = 'ValidationError'
    this.errors     = errors   // [{ path: ['field'], message: 'msg' }]
  }
}

// ─── Built-in validators ──────────────────────────────────────────────────────

const EMAIL_RE    = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const URL_RE      = /^https?:\/\/.+/
const DATE_RE     = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?)?$/
// 24-hour clock with leading zeros required. Range 00:00 → 23:59. Under
// `@time(seconds: true)` the seconds are OPTIONAL — 00:00 and 00:00:00 are both
// accepted — because the flag widens what may be stored and does not make a
// finer value mandatory. Strict leading zeros mean values sort lexicographically
// the same as numerically — important for ORDER BY in admin queries that don't
// bother parsing.
// The patterns say a day is shaped like one; `2025-02-30` has that shape and no
// such day exists, and SQLite's date functions read it as March 2.
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
function isCalendarDay(s) {
  const y = +s.slice(0, 4), m = +s.slice(5, 7), d = +s.slice(8, 10)
  if (m < 1 || m > 12 || d < 1) return false
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  return d <= MONTH_DAYS[m - 1] + (m === 2 && leap ? 1 : 0)
}

const TIME_RE_HM   =/^([01]\d|2[0-3]):[0-5]\d$/
const TIME_RE_HMS  = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

/**
 * The same two rules as a JSON Schema `pattern`, for the emitter.
 *
 * A pattern rather than `format: 'time'`, because RFC 3339 full-time — which
 * is what that format means — requires both seconds and an offset, and `@time`
 * requires neither and admits no offset at all. A consumer honouring the format
 * would refuse `09:30`, which the Data boundary accepts.
 */
export const TIME_PATTERNS = {
  hm:  TIME_RE_HM.source,
  hms: TIME_RE_HMS.source,
}
// E.164 international format + common local formats
const PHONE_RE    = /^\+?[\d\s\-().]{7,20}$/

// An IANA name, spelled as the host's ICU table spells it. `Intl` alone also
// takes an offset (`+05:00`) and folds case (`utc`), and neither is a zone a
// day can be read in the same way on every runtime. An alias the canonical
// list omits (`Asia/Calcutta`) passes when the host resolves it to itself.
// What Caravan's clock refuses at bind is what `@cron` refuses at write, so
// the grammar is asked rather than restated (`FJS-D1285`). The sentence is
// the grammar's with its own prefix cut, since the field path already says
// which value it is.
function cronRefusal(v) {
  try { parseCron(String(v)); return null }
  catch (err) { return String(err?.message ?? err).replace(/^Invalid cron expression: "[^"]*" — /, '') }
}

let ZONES = null
function isZone(v) {
  if (typeof v !== 'string' || !/^[A-Za-z]/.test(v)) return false
  ZONES ??= new Set(Intl.supportedValuesOf?.('timeZone') ?? [])
  if (ZONES.has(v)) return true
  try { return new Intl.DateTimeFormat('en-US', { timeZone: v }).resolvedOptions().timeZone === v }
  catch { return false }
}

// The largest whole number a JS number carries exactly. A scaled column's whole
// promise is that what goes in comes back, and the round trip goes through a
// `number` at both ends — so this, and not SQLite's 64-bit INTEGER, is the range
// the column may hold. `ddl.js` emits it as a CHECK for the writes that never
// reach this file: a migration, a seed, a raw statement, `asSystem()`.
export const EXACT_INT_MAX = Number.MAX_SAFE_INTEGER

// One owner of *is this storable as a vector*, shared by the validator and the
// message below so the two cannot describe different rules.
function vectorWriteError(v, dim) {
  const bytes = v instanceof Uint8Array ? v
              : (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) ? new Uint8Array(v.buffer ?? v)
              : null
  if (!bytes) return 'is not bytes'
  if (bytes.byteLength !== dim * 4) return `is ${bytes.byteLength} bytes, expected ${dim * 4}`

  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, dim)
  let allZero = true
  for (let i = 0; i < dim; i++) {
    if (!Number.isFinite(floats[i])) return `has ${floats[i]} at dimension ${i}`
    if (floats[i] !== 0) allZero = false
  }
  if (allZero)
    return 'is every-dimension zero, which is what an empty or failed embed() returns — ' +
           'its cosine distance is NULL, NULL sorts first, and the row becomes the best match for every query'
  return null
}

// A scalar item keeps String()'s identity, so '1' and 1 are still one item.
const itemKey = (x) => x === null || typeof x !== 'object' ? String(x) : sortedJson(x)
function sortedJson(x) {
  if (x === null || typeof x !== 'object') return JSON.stringify(x) ?? 'null'
  if (Array.isArray(x)) return `[${x.map(sortedJson).join(',')}]`
  return `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${sortedJson(x[k])}`).join(',')}}`
}

const VALIDATORS = {
  // @vector(n) — the shape the CHECK cannot see.
  //
  // The column constraint grades LENGTH, which catches a truncated write and
  // nothing else. These two are the silent ones, both measured: an all-zeros
  // vector — what an empty or failed embed() returns — scores NULL in
  // `vec_distance_cosine`, and NULL sorts FIRST, so one such row is the best
  // match for every query ever asked, with a 200 and nothing logged. A NaN
  // makes every distance involving the row NaN, which sorts unpredictably
  // rather than losing. Neither is visible to a reader, so the write is the
  // only place either can be refused.
  vector:      (v, dim)     => vectorWriteError(v, dim) === null,

  // String validators
  email:       (v)          => EMAIL_RE.test(String(v)),
  url:         (v)          => URL_RE.test(String(v)),
  date:        (v)          => DATE_RE.test(String(v)) && isCalendarDay(String(v)),
  datetime:    (v)          => ISO_DATE_RE.test(String(v)) && isCalendarDay(String(v)),
  // @time(seconds: true) accepts HH:MM:SS as well as HH:MM. Default is
  // strict HH:MM (no seconds). Either form: 24-hour, leading zeros.
  time:        (v, seconds) => seconds
                                 ? TIME_RE_HMS.test(String(v))
                                 : TIME_RE_HM.test(String(v)),
  phone:       (v)          => PHONE_RE.test(String(v)),
  zone:        (v)          => isZone(v),
  cron:        (v)          => cronRefusal(v) === null,
  // A key ending in '0' has no room below it that a shorter key could take,
  // and a non-base-62 byte sorts differently in a browser than in SQLite.
  rank:        (v)          => isRankKey(v),
  regex:       (v, pattern) => new RegExp(pattern).test(String(v)),
  length:      (v, min, max) => {
    const len = String(v).length
    if (min != null && len < min) return false
    if (max != null && len > max) return false
    return true
  },
  startsWith:  (v, text)    => String(v).startsWith(text),
  endsWith:    (v, text)    => String(v).endsWith(text),
  contains:    (v, text)    => String(v).includes(text),

  // Number validators
  lt:   (v, n) => Number(v) <  Number(n),
  lte:  (v, n) => Number(v) <= Number(n),
  gt:   (v, n) => Number(v) >  Number(n),
  gte:  (v, n) => Number(v) >= Number(n),

  // Array validators. The value IS the array — every other validator here is
  // handed one element's worth of value, and these are handed the whole column.
  minItems:    (v, n) => v.length >= n,
  maxItems:    (v, n) => v.length <= n,
  // A member of a `Json @type(T[])` list is an object, and String() makes
  // every object '[object Object]', so any two members read as duplicates.
  // Objects compare by value with their keys sorted, as JSON Schema's
  // uniqueItems does.
  uniqueItems: (v)    => new Set(v.map(itemKey)).size === v.length,

  // Exact numbers. A scaled column holds the value with the point moved, so
  // what a caller sends is the WHOLE number of minor units — 1299, not 12.99.
  // Without this the refusal came from SQLite, which says `cannot store REAL
  // value in INTEGER column p.total`: a true sentence about a physical column
  // that tells nobody what to send instead (`FJS-D142`).
  scale:       (v)    => Number.isInteger(typeof v === 'string' ? Number(v) : v),
  money:       (v)    => Number.isInteger(typeof v === 'string' ? Number(v) : v),

  // The second half of the same promise, and the lower of two ceilings. SQLite's
  // INTEGER is 64-bit, but the value arrives and leaves as a JS number, which
  // stops being exact at 2^53 — so past it the rounded double is stored and a
  // DIFFERENT number is read back with nothing raised (`FJS-583`). Above int64
  // SQLite itself refuses; between the two there is only this.
  exactRange:  (v)    => Math.abs(typeof v === 'string' ? Number(v) : v) <= EXACT_INT_MAX,

  // The other end of the same axis. `@big` lifts the 2^53 ceiling by carrying
  // the value as digits rather than as a number, so what it has to refuse is
  // the three ways a wide value stops being an integer on the way in — a
  // fraction, digits that are not digits, and a magnitude past what an INTEGER
  // column holds, which SQLite does not refuse: it silently demotes the column
  // to REAL and stores 9.22e+18 (measured). The table refuses all three too
  // (`ddl.js`); this is the half that can say which and why.
  big:         (v)    => bigDigits(v) != null,
  bigRange:    (v)    => { const d = bigDigits(v); return d != null && d >= INT64_MIN && d <= INT64_MAX },
}

// The signed 64-bit range, as BigInt because it does not fit a number — which
// is the whole subject.
export const INT64_MAX =  9223372036854775807n
export const INT64_MIN = -9223372036854775808n

// A `@big` value as an exact integer, or null where it is not one. Three shapes
// are legitimate and each arrives by a different route: digits (the wire, and
// what a read hands back), a JS number (application code that knows its values
// are small), and a BigInt (application code that does not). A float is refused
// even when it is whole — `1e21` is a number whose integer value is already a
// guess, and accepting it would put the guess in the column.
export function bigDigits(v) {
  if (typeof v === 'bigint') return v
  if (typeof v === 'number') return Number.isSafeInteger(v) ? BigInt(v) : null
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v)
  return null
}

// What an array column's elements have to be. Only the two kinds SQLite cannot
// tell apart from the outside: the column is a JSON document either way, so
// `Int[]` given ['a'] stores and reads back with nothing raised.
export const ARRAY_ELEMENTS = {
  Int:    { label: 'integers', test: (v) => Number.isInteger(v) },
  Float:  { label: 'finite numbers', test: (v) => typeof v === 'number' && Number.isFinite(v) },
  String: { label: 'strings',  test: (v) => typeof v === 'string' },
}

export const DEFAULT_MESSAGES = {
  email:      () => 'must be a valid email address',
  url:        () => 'must be a valid URL',
  phone:      () => 'must be a valid phone number',
  date:       () => 'must be a valid date in YYYY-MM-DD format (e.g. 2026-04-06)',
  datetime:   () => 'must be a valid ISO 8601 datetime',
  zone:       () => 'must be an IANA time zone name (e.g. America/Denver or UTC)',
  cron:       (why) => `must be a five-field cron expression (e.g. 30 1 * * 0)${why ? ` — ${why}` : ''}`,
  time:     (seconds) => seconds
                            ? 'must be a 24-hour time in HH:MM or HH:MM:SS format (e.g. 09:30 or 09:30:45)'
                            : 'must be a 24-hour time in HH:MM format (e.g. 09:30)',
  regex:      (p) => `must match pattern ${p}`,
  rank:       () => 'must be a rank key: base-62 digits (0-9, A-Z, a-z), not ending in 0 — mint one with between() from @frontierjs/toolbelt/rank',
  length:     (min, max) => {
    if (min != null && max != null) return `length must be between ${min} and ${max}`
    if (min != null) return `length must be at least ${min}`
    return `length must be at most ${max}`
  },
  startsWith: (t) => `must start with "${t}"`,
  endsWith:   (t) => `must end with "${t}"`,
  contains:   (t) => `must contain "${t}"`,
  lt:         (n) => `must be less than ${n}`,
  lte:        (n) => `must be at most ${n}`,
  gt:         (n) => `must be greater than ${n}`,
  gte:        (n) => `must be at least ${n}`,
  minItems:    (n) => `must have at least ${n} item(s)`,
  maxItems:    (n) => `must have at most ${n} item(s)`,
  uniqueItems: ()  => 'must have unique items',
  // The scale is named because it is the whole of what the caller has to know:
  // at 2 places £12.99 is 1299, and at 0 places ¥1235 is 1235.
  scale:       (n) => `must be a whole number of minor units — the column holds ${n} decimal place(s), so 12.99 is 1299`,
  money:       (c) => `must be a whole number of minor units${c ? ` of ${c}` : ''} — 12.99 is 1299`,
  // A @big column is read back as digits, so the sentence says digits first: a
  // caller round-tripping a row sends back exactly what it was handed. A number
  // is still accepted below 2^53 and saying so is the point — the attribute is
  // for the values that need it, not a new spelling for every integer.
  big:         () => 'must be a whole number, as a string of digits — a @big column holds values past ' +
                     `${EXACT_INT_MAX.toLocaleString('en-GB')}, which a JS number cannot carry, so "9007199254740993" and not 9007199254740993`,
  bigRange:    () => 'must be within the range a 64-bit integer holds ' +
                     `(${INT64_MIN} to ${INT64_MAX}) — past it SQLite stores the value as a float and it stops being exact`,
  // The range refusal names the bound in MINOR UNITS, because that is what the
  // caller sends, and adds the value it works out to where the places are known.
  // At 2 places the bound is £90bn away and nobody meets it; at 9 it is 9,007,199.
  exactRange:  (places) => {
    const cap  = `must be at most ${EXACT_INT_MAX.toLocaleString('en-GB')} minor units` +
                 ' — past that a JS number cannot carry the value and what is read back' +
                 ' is not what was written'
    return places == null
      ? cap
      : `${cap}; at ${places} decimal place(s) that is ${Math.floor(EXACT_INT_MAX / 10 ** places).toLocaleString('en-GB')}`
  },
  offset:      ()  => 'must be a UTC offset in whole minutes, -720 to 840 (-12:00 to +14:00) — the @zoned wall clock it reads is resolved at it',
  finite:      ()  => 'must be a finite number — NaN is stored as NULL and Infinity does not survive JSON',
  intRange:    ()  => `must be at most ${EXACT_INT_MAX.toLocaleString('en-GB')} in magnitude — past that a JS number cannot carry the value; declare the column @big to hold more`,
  // The two array rules that come from the TYPE rather than an attribute. They
  // are in this table for the same reason as the rest: it is the one definition
  // of the wording, and `x-messages` falls back to it.
  array:       ()  => 'must be an array',
  arrayItems:  (t) => `must contain only ${t}`,
}

// ─── Transform engine ─────────────────────────────────────────────────────────
// Mutates a copy of data — called BEFORE validation and write

export function applyTransforms(data, model) {
  const out = { ...data }

  for (const field of model.fields) {
    if (!(field.name in out) || out[field.name] == null) continue

    // Auto-coerce JS Date objects on DateTime fields to ISO 8601 strings.
    // Without this, `expiresAt: new Date()` would fail validation because
    // `String(new Date())` produces the human-readable form, not ISO.
    // Numbers (millisecond timestamps) get the same treatment for parity
    // with what `new Date(ms).toISOString()` would have produced if the
    // user had wrapped it themselves.
    if (field.type.name === 'DateTime') {
      const v = out[field.name]
      if (v instanceof Date) {
        out[field.name] = v.toISOString()
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        out[field.name] = new Date(v).toISOString()
      }
    }

    out[field.name] = transformValue(field, out[field.name])
  }

  return out
}

/** The transforms an attribute list declares, in declaration order — the
 *  `x-transforms` JSON Schema carries to the realms that grade a value before
 *  it reaches this boundary. */
export function transformNames(attributes) {
  return attributes.filter(a => isTransform(a.kind)).map(a => a.kind)
}

/** Whether a field declares a transform — `transformValue` changes its value. */
export function hasTransforms(field) {
  return field.attributes.some(a => isTransform(a.kind))
}

/** One value through a field's transforms, in declaration order. A write and
 *  an equality `where` both run it, so the two agree on what can be stored. */
export function transformValue(field, value) {
  return transform(transformNames(field.attributes), value)
}

// ─── Typed JSON defaults ─────────────────────────────────────────────────────
// A literal `@default` on a member of a `type` fills an ABSENT key of a whole
// document (`FJS-2301`). Graded after this runs, so `is required` is only said
// of a member with no default. Absent is not null: an explicit `null` is the
// caller clearing the key and stays what they wrote (Invariant 9).
//
// Whole-document writes only. A `$merge` patch is graded in 'partial' mode and
// never reaches here -- an absent key there keeps what is stored, and filling
// it would overwrite the stored value with the default.
//
// Returns the input untouched when nothing needed filling, else a copy; the
// caller's object is never written to.

const LITERAL_DEFAULT_KINDS = new Set(['string', 'number', 'boolean', 'enum'])

/** The `{ value }` a type member's literal `@default` supplies, else null. The
 *  one definition of which defaults a type applies: the write path fills from
 *  it and the JSON Schema stops calling the member required because of it. */
export function typeMemberDefault(field) {
  const def = field.attributes?.find(a => a.kind === 'default')
  return def && LITERAL_DEFAULT_KINDS.has(def.value?.kind) ? { value: def.value.value } : null
}

function fillTypeDefaults(value, typeName, typeMap) {
  const type = typeMap.get(typeName)
  if (!type || value == null || typeof value !== 'object' || Array.isArray(value)) return value

  let out = value
  const set = (key, v) => { if (out === value) out = { ...value }; out[key] = v }

  for (const field of type.fields) {
    const present = field.name in value && value[field.name] !== undefined
    if (!present) {
      const def = typeMemberDefault(field)
      if (def) set(field.name, def.value)
      continue
    }

    const memberAttr = field.type.name === 'Json' ? field.attributes?.find(a => a.kind === 'type') : null
    const nested = memberAttr
      ? memberAttr.name
      : (typeMap.has(field.type.name) ? field.type.name : null)
    if (!nested) continue

    const v = value[field.name]
    if (field.type.array || memberAttr?.array) {
      if (!Array.isArray(v)) continue
      const filled = v.map(el => fillTypeDefaults(el, nested, typeMap))
      if (filled.some((el, i) => el !== v[i])) set(field.name, filled)
    } else {
      const filled = fillTypeDefaults(v, nested, typeMap)
      if (filled !== v) set(field.name, filled)
    }
  }
  return out
}

/** `data` with the literal `@default` of every typed-Json member filled in
 *  where the document left the key out. The column's own `@default` is not this
 *  one: it fills a column nobody wrote, and this fills a key inside a document
 *  somebody did. */
export function applyTypedDefaults(data, model, typeMap) {
  let out = data
  for (const field of model.fields) {
    if (field.type.name !== 'Json') continue
    const typeAttr = field.attributes.find(a => a.kind === 'type')
    if (!typeAttr) continue
    const v = data[field.name]
    let filled
    if (typeAttr.array) {
      if (!Array.isArray(v)) continue
      const els = v.map(el => fillTypeDefaults(el, typeAttr.name, typeMap))
      filled = els.some((el, i) => el !== v[i]) ? els : v
    } else {
      filled = fillTypeDefaults(v, typeAttr.name, typeMap)
    }
    if (filled === v) continue
    if (out === data) out = { ...data }
    out[field.name] = filled
  }
  return out
}

// ─── Typed JSON validation ───────────────────────────────────────────────────
// When a Json field has @type(T), validate the JSON value against the type's
// shape. Recursive — type fields can themselves be Json @type(Other).
//
// `value` should already be parsed (an object/array, not a JSON string).
// The path array is built up so error messages point at the right location.

// `mode` is what the value being graded IS.
//
//   'full'    — a whole document. Every required key must be present. This is
//               every write that states a value, and it is the default.
//   'partial' — a merge PATCH, where an absent key keeps whatever is stored.
//   'create'  — a patch that will REPLACE rather than merge, because the target
//               may be absent. Graded like 'full', and says so: the refusal has
//               to explain why a partial-looking write was not treated as one,
//               or it reads as the validator being wrong.
//
// The distinction only exists because `$merge` compiles to `json_patch`, and
// the thing that makes a partial grading SOUND is not obvious: RFC 7396
// replaces rather than merges when the target at a path is absent or null. So
// a patch aimed at an OPTIONAL nested field is a create however partial it
// looks, and the required keys of that type are not optional after all —
// measured, and it was the counterexample that falsified the first design of
// this (FJS-D176).
//
// The child's mode therefore follows the child's own optionality, and it is
// decidable here with no read of the stored row: a REQUIRED field is present
// in every valid parent, by induction from the column's own type, so a patch
// into it really is partial; an OPTIONAL one may be absent, so it is a create.
function validateTypedJson(value, typeName, typeMap, strict, path, errors, mode = 'full', enums = null) {
  const type = typeMap?.get(typeName)
  if (!type) return  // unknown type — should have been caught at parse time

  // Null/undefined values are allowed at the field level (the field itself
  // governs nullability via the field type, not the @type annotation).
  if (value == null) return

  // The value must be an object (not an array, not a primitive).
  if (typeof value !== 'object' || Array.isArray(value)) {
    errors.push({ path, message: `must be an object matching type ${typeName}` })
    return
  }

  // Strict mode: reject unknown keys, naming the ones the type takes. The
  // message reaches the CALLER whose write was refused, and a closed type is
  // often a vocabulary on purpose (a report's derived column takes `ratio`, and
  // `transformer` is what it refuses), so what may be said goes beside it.
  // `strict: false` is the schema author's word, and the author is not here.
  if (strict) {
    const declaredKeys = new Set(type.fields.map(f => f.name))
    for (const key of Object.keys(value)) {
      if (!declaredKeys.has(key)) {
        errors.push({ path: [...path, key], message: `unknown field — type ${typeName} has no '${key}'; it takes ${[...declaredKeys].join(', ')}` })
      }
    }
  }

  // Validate each declared field.
  for (const field of type.fields) {
    const fieldValue = value[field.name]
    const fieldPath  = [...path, field.name]

    // Required vs optional. Absent and explicitly-null are one case for a whole
    // document and two different ones for a patch: absent means *leave it*,
    // and null means *delete it* — RFC 7396's rule, which is Invariant 9's
    // word one level down.
    const present = field.name in value && fieldValue !== undefined
    if (!present) {
      if (mode === 'partial') continue
      // @required("…") carries the wording for this one rule. It does not
      // create it — the absence of `?` above did — so an @required on an
      // optional field is a parse error rather than a silently dead message.
      const custom = field.attributes?.find(a => a.kind === 'required')?.message
      if (!field.type.optional) errors.push({ path: fieldPath, message: custom ?? (mode === 'create'
        ? `is required — the value being merged into may not be there, and json_patch replaces rather than merges when it is absent, so this write creates a whole ${typeName} and needs every required key`
        : 'is required') })
      continue
    }
    if (fieldValue === null) {
      if (!field.type.optional) {
        const custom = field.attributes?.find(a => a.kind === 'required')?.message
        errors.push({ path: fieldPath, message: mode === 'partial'
          ? (custom ?? `null would delete '${field.name}', and type ${typeName} requires it`)
          : (custom ?? 'is required') })
      }
      continue
    }

    // A patch stays a patch only into a field guaranteed to be there. Into an
    // optional one json_patch replaces, so it is a create — and everything
    // below a create is being created too.
    const childMode = mode === 'partial'
      ? (field.type.optional ? 'create' : 'partial')
      : mode === 'create' ? 'create' : 'full'

    // ONE value against this field's declared type.
    //
    // Split out because the chain used to run on the array itself: a
    // `Leaf[]` was checked for being an array and its elements were then
    // graded by nothing, whatever they held (`FJS-1030`). Everything a
    // declared type can be has an arm here, and the last one is the reason —
    // a name that is neither a builtin nor Json used to fall off the end in
    // silence, which is how an enum member and a directly-nested type both
    // came to be unvalidated (`FJS-1031`).
    const checkOne = (v, p) => {
      const expected = field.type.name
      if (expected === 'String'     && typeof v !== 'string') errors.push({ path: p, message: 'must be a string' })
      else if (expected === 'Int' && (typeof v !== 'number' || !Number.isInteger(v))) errors.push({ path: p, message: 'must be an integer' })
      else if (expected === 'Float'    && typeof v !== 'number') errors.push({ path: p, message: 'must be a number' })
      else if (expected === 'Boolean' && typeof v !== 'boolean') errors.push({ path: p, message: 'must be a boolean' })
      else if (expected === 'DateTime' && typeof v !== 'string') errors.push({ path: p, message: 'must be a string in ISO 8601 format' })
      else if (expected === 'DateTime' && typeof v === 'string' && !ISO_DATE_RE.test(v)) errors.push({ path: p, message: 'must be a valid ISO 8601 datetime' })
      else if (expected === 'Json') {
        // Nested Json @type(Other) — recurse
        const nestedTypeAttr = field.attributes.find(a => a.kind === 'type')
        if (nestedTypeAttr) {
          validateTypedBinding(v, nestedTypeAttr, typeMap, p, errors, childMode, enums)
        }
      }
      // An enum is checked before a type because the two share a namespace and
      // a schema may declare both under one name — accepted by the parser, so
      // the resolution order here has to be stated rather than assumed.
      else if (enums?.has(expected)) {
        const members = enums.get(expected)
        if (!members.includes(v))
          errors.push({ path: p, message: `must be one of: ${members.join(', ')}` })
      }
      // A field typed as another type directly — `one Leaf`, not
      // `one Json @type(Leaf)`. It carries no @type attribute, so it inherits
      // the parent's strictness: there is nothing on the field to say otherwise
      // and a nested document is part of the same document.
      else if (typeMap?.has(expected)) {
        validateTypedJson(v, expected, typeMap, strict, p, errors, childMode, enums)
      }
      // Anything else is a name parse time should have rejected. Falling
      // through silently is what this whole function was doing.
    }

    if (field.type.array) {
      if (!Array.isArray(fieldValue)) {
        errors.push({ path: fieldPath, message: `must be an array of ${field.type.name}` })
        continue
      }
      fieldValue.forEach((el, i) => {
        if (el == null) {
          errors.push({ path: [...fieldPath, i], message: `must be a ${field.type.name}` })
          return
        }
        checkOne(el, [...fieldPath, i])
        // A validator on an array field grades each ELEMENT. Run on the array
        // it graded the wrong thing quietly — `@length(1, 40)` against a list
        // measures how many entries it has.
        for (const err of validateField(field.name, el, field.attributes))
          errors.push({ path: [...fieldPath, i, ...err.path.slice(1)], message: err.message })
      })
      continue
    }

    checkOne(fieldValue, fieldPath)

    // Field-level validators (@email, @regex, @length, ...) work the same
    // inside a type as on a column.
    const fieldErrors = validateField(field.name, fieldValue, field.attributes)
    for (const err of fieldErrors) {
      // Re-anchor the path under the JSON sub-tree.
      errors.push({ path: [...path, ...err.path], message: err.message })
    }
  }
}

/**
 * Grade a value against what a field's `@type` attribute binds: the type, or a
 * LIST of it for `@type(T[])`. The one place `array` is read, so a caller
 * holding the attribute never branches on it.
 */
export function validateTypedBinding(value, attr, typeMap, path, errors, mode = 'full', enums = null) {
  const strict = attr.strict !== false
  if (!attr.array) return validateTypedJson(value, attr.name, typeMap, strict, path, errors, mode, enums)
  if (value == null) return
  if (!Array.isArray(value)) {
    errors.push({ path, message: `must be an array of ${attr.name}` })
    return
  }
  value.forEach((el, i) => {
    if (el == null) errors.push({ path: [...path, i], message: `must be a ${attr.name}` })
    else validateTypedJson(el, attr.name, typeMap, strict, [...path, i], errors, mode, enums)
  })
}

/**
 * Grade a `$merge` patch against a type. `rootMode` is 'partial' where the
 * column is guaranteed to hold a valid document (a NOT NULL typed column) and
 * 'full' where it may stand at null, because json_patch replaces a null target
 * rather than merging into it.
 */
export function validateJsonPatch(patch, typeName, typeMap, strict, path, rootMode, enums = null) {
  const errors = []
  validateTypedJson(patch, typeName, typeMap, strict, path, errors, rootMode, enums)
  return errors
}

// ─── Field validation ─────────────────────────────────────────────────────────

/**
 * Every field-level validator on one value, as the errors they raise.
 *
 * Exported for ONE caller and the reason is the repo's rule about second
 * copies: `generateValidationCases` has to know whether a value it invented
 * satisfies the OTHER rules on the same field, and the only honest answer to
 * *is this a valid email* is the function that decides it on a write. A table
 * of formats in the generator would be a second definition of every rule here,
 * drifting the moment one of them is tuned.
 */
// The rules about an array column's list rather than its elements.
export const ITEM_COUNT_RULES = new Set(['minItems', 'maxItems', 'uniqueItems'])

/**
 * What a broken `@gt`/`@gte`/`@lt`/`@lte` says, here and where its CHECK refuses.
 */
export function boundMessage(attr, attributes) {
  if (attr.message) return attr.message
  // The bound compares the stored integer, and the message is the one place a
  // reader of the error learns which side of the point it is on.
  const scaled = attributes.some(a => a.kind === 'scale' || a.kind === 'money')
  return DEFAULT_MESSAGES[attr.kind](attr.value) + (scaled ? ' minor units' : '')
}

export function validateField(fieldName, value, attributes) {
  const errors = []

  for (const attr of attributes) {
    const kind = attr.kind

    // Skip non-validator attrs
    if (!VALIDATORS[kind]) continue

    // Skip null/undefined — NOT NULL is enforced by the DB, not here
    if (value == null) continue

    // Get custom message if provided
    const customMsg = attr.message ?? null

    let pass = false
    let defaultMsg = ''

    switch (kind) {
      case 'vector': {
        const why = vectorWriteError(value, attr.dim)
        pass       = why === null
        defaultMsg = `must be a ${attr.dim}-dimension float32 vector — it ${why}`
        break
      }

      case 'email':
      case 'url':
      case 'phone':
      case 'date':
      case 'datetime':
      case 'zone':
        pass       = VALIDATORS[kind](value)
        defaultMsg = DEFAULT_MESSAGES[kind]()
        break

      // Two ways a scaled value is wrong and they want different sentences: a
      // fraction is not knowing the unit, and a magnitude past 2^53 is a value
      // no JS number carries. The range refusal ignores `attr.message` — it is
      // the framework's own refusal about the column's range, not the rule the
      // author wrote about its meaning.
      case 'scale':
      case 'money': {
        const unit = kind === 'scale'
          ? DEFAULT_MESSAGES.scale(attr.places)
          : DEFAULT_MESSAGES.money(attr.currency)
        if (!VALIDATORS[kind](value)) { pass = false; defaultMsg = unit; break }
        if (!VALIDATORS.exactRange(value))
          errors.push({ path: [fieldName], message: DEFAULT_MESSAGES.exactRange(kind === 'scale' ? attr.places : null) })
        continue
      }

      // Same two-refusal shape as @scale above and for the same reason: *this is
      // not a whole number* and *this whole number does not fit* want different
      // sentences, and the range one is the framework's own refusal about the
      // column rather than the rule the author wrote about its meaning.
      case 'big': {
        if (!VALIDATORS.big(value))      { pass = false; defaultMsg = DEFAULT_MESSAGES.big(); break }
        if (!VALIDATORS.bigRange(value))
          errors.push({ path: [fieldName], message: DEFAULT_MESSAGES.bigRange() })
        continue
      }

      case 'time':
        // @time(seconds: true) accepts HH:MM:SS as well as HH:MM. Default
        // (seconds: false) accepts HH:MM only — strict 24-hour clock format
        // with leading zeros required so admin tools can sort lexicographically.
        pass       = VALIDATORS.time(value, attr.seconds === true)
        defaultMsg = DEFAULT_MESSAGES.time(attr.seconds === true)
        break

      // The grammar's sentence is the useful half — `minute value is 61` names
      // the field to fix, where a bare *not a cron expression* does not.
      case 'cron': {
        const why  = cronRefusal(value)
        pass       = why === null
        defaultMsg = DEFAULT_MESSAGES.cron(why)
        break
      }

      case 'rank':
        pass       = VALIDATORS.rank(value)
        defaultMsg = DEFAULT_MESSAGES.rank()
        break

      case 'regex':
        pass       = VALIDATORS.regex(value, attr.pattern)
        defaultMsg = DEFAULT_MESSAGES.regex(attr.pattern)
        break

      case 'length':
        pass       = VALIDATORS.length(value, attr.min, attr.max)
        defaultMsg = DEFAULT_MESSAGES.length(attr.min, attr.max)
        break

      case 'startsWith':
      case 'endsWith':
      case 'contains':
        pass       = VALIDATORS[kind](value, attr.text)
        defaultMsg = DEFAULT_MESSAGES[kind](attr.text)
        break

      case 'lt':
      case 'lte':
      case 'gt':
      case 'gte':
        pass       = VALIDATORS[kind](value, attr.value)
        defaultMsg = boundMessage(attr, attributes)
        break

      case 'minItems':
      case 'maxItems':
      case 'uniqueItems':
        // A non-array here has already been reported for its shape; asking a
        // count rule about it would answer the same complaint twice in
        // different words.
        if (!Array.isArray(value)) continue
        pass       = VALIDATORS[kind](value, attr.value)
        defaultMsg = DEFAULT_MESSAGES[kind](attr.value)
        break

      default:
        continue
    }

    if (!pass) {
      errors.push({ path: [fieldName], message: customMsg ?? defaultMsg })
    }
  }

  return errors
}

// ─── Model validation ─────────────────────────────────────────────────────────
// Runs all field-level validators + model-level $validate rules from extensions.
// `enums` (optional) is a Map<enumName, string[]> — separate from `typeMap`
// rather than folded into it because the parser accepts a type and an enum
// under one name, so a single lookup could not say which was meant.
//
// `typeMap` (optional) is a Map<typeName, typeDecl> used when a field has
// `Json @type(T)` — the JSON value is recursively validated against the type's
// shape. Throws ValidationError if anything fails.

export function validate(data, model, computedFns, typeMap, enums = null, offsets = null) {
  const errors = []
  for (const name of offsets ?? []) {
    const v = data[name]
    if (typeof v === 'number' && !(Number.isInteger(v) && v >= OFFSET_MIN && v <= OFFSET_MAX))
      errors.push({ path: [name], message: DEFAULT_MESSAGES.offset() })
  }

  // Field-level validators
  for (const field of model.fields) {
    if (!(field.name in data)) continue
    const value = data[field.name]

    // Auto-validate DateTime fields — ISO 8601 is the enforced convention
    if (field.type.name === 'DateTime' && value != null) {
      if (!ISO_DATE_RE.test(String(value))) {
        errors.push({
          path:    [field.name],
          message: 'must be a valid ISO 8601 datetime (e.g. 2024-01-15T09:30:00Z)',
        })
      }
    }

    // A plain Int past 2^53 reads back a rounded Number on bun:sqlite and an
    // exact BigInt on the wasm engine, which JSON.stringify throws on. Refused
    // on the way in so neither engine is asked to read it; @big carries digits
    // and @scale/@money refuse the same range themselves (`FJS-2403`).
    if (isPlainInt(field) && typeof value === 'number' && !Number.isSafeInteger(value) && Number.isInteger(value)) {
      errors.push({ path: [field.name], message: DEFAULT_MESSAGES.intRange() })
    }

    // SQLite stores NaN as NULL and reads +-Infinity back as Infinity, so a
    // Float given either would not read back as written (`FJS-2037`).
    if (isPlainFloat(field) && typeof value === 'number' && !Number.isFinite(value)) {
      errors.push({ path: [field.name], message: DEFAULT_MESSAGES.finite() })
    }

    // An array column's SHAPE, before its rules. `@minItems` asked about a
    // string answers by its length, which is a plausible wrong answer rather
    // than a refusal; and the element check exists because SQLite stores the
    // column as a JSON document whichever type the elements are.
    if (field.type.array && value != null) {
      if (!Array.isArray(value)) {
        errors.push({ path: [field.name], message: DEFAULT_MESSAGES.array() })
        continue
      }
      const el = ARRAY_ELEMENTS[field.type.name]
      if (el && !value.every(el.test)) {
        errors.push({ path: [field.name], message: DEFAULT_MESSAGES.arrayItems(el.label) })
        continue
      }
    }

    // A rule on an array column grades each ELEMENT, as it does on an array
    // inside a typed document above: `@email` on `String[]` asked of the whole
    // list graded `String(list)` — one address passed, and any two were
    // refused, their joined text holding two @. Only the item-count rules are
    // about the list itself.
    if (field.type.array && Array.isArray(value)) {
      errors.push(...validateField(field.name, value, field.attributes.filter(a => ITEM_COUNT_RULES.has(a.kind))))
      const perElement = field.attributes.filter(a => !ITEM_COUNT_RULES.has(a.kind))
      value.forEach((el, i) => {
        for (const err of validateField(field.name, el, perElement))
          errors.push({ path: [field.name, i], message: err.message })
      })
    } else {
      const fieldErrors = validateField(field.name, value, field.attributes)
      errors.push(...fieldErrors)
    }

    // Typed JSON: if this is a Json field with @type(T), validate the value
    // against the type's shape. Skips if no typeMap was passed.
    if (typeMap && field.type.name === 'Json' && value != null) {
      const typeAttr = field.attributes.find(a => a.kind === 'type')
      if (typeAttr) {
        validateTypedBinding(value, typeAttr, typeMap, [field.name], errors, 'full', enums)
      }
    }
  }

  // Model-level cross-field validators from extensions ($validate array)
  const modelExts  = computedFns?.[model.name]
  const modelRules = modelExts?.$validate ?? []

  for (const rule of modelRules) {
    let pass
    try {
      pass = rule.check(data)
    } catch (e) {
      errors.push({ path: rule.path ?? ['_model'], message: `Validator threw: ${e.message}` })
      continue
    }
    if (!pass) {
      errors.push({ path: rule.path ?? ['_model'], message: rule.message ?? 'Validation failed' })
    }
  }

  if (errors.length > 0) throw new ValidationError(errors)
}

// ─── Schema analysis ──────────────────────────────────────────────────────────
// Pre-compute which models have any validators — skip validate() call if none.

// Which attribute kinds are a rule a VALUE is graded against. Read here to
// decide whether a model needs the pass at all, and by `advise` to ask
// whether a rule declared on a column can ever be reached.
export const VALIDATOR_KINDS = new Set([
  'email','url','phone','date','datetime','time','zone','cron','regex','length','startsWith','endsWith',
  'contains','lt','lte','gt','gte','trim','lower','upper',
  'minItems','maxItems','uniqueItems',
  // A scaled column's rule is *a whole number of minor units*, and without it
  // here the model skips the pass entirely and the refusal comes from SQLite
  // naming a physical column.
  'scale','money',
  // Same reason as the pair above: without it here the model skips the pass
  // and a caller sending `1.5` to a @big column is refused by the CHECK,
  // which names a physical column and no way to fix it.
  'big',
  // And again, with the sharpest consequence of the three. `@vector`'s CHECK
  // grades LENGTH alone, so without this entry a zero vector and a NaN both
  // store cleanly — and neither is visible afterwards: the zero scores NULL,
  // NULL sorts first, and the row is the best match for every query with a
  // 200. The pass is the only place either can be refused.
  'vector',
  'rank',
  // The field's rule is a `$validate` entry in computed.js, which this map
  // never sees: without the marker here a model of plain String columns skips
  // the pass and stores what the rule refuses (`FJS-4221`).
  'validate',
])

// The `Int @unit(min)` columns a `@zoned` reads as a fixed offset (`FJS-D1290`),
// by model. -12:00..+14:00 is every offset a clock has kept, and `due()` filters
// by the day at +14:00 (`LATEST_DAY`), so a larger offset would never be due.
export const OFFSET_MIN = -720
export const OFFSET_MAX = 840
export function zoneOffsetFields(schema) {
  /** @type {Record<string, Set<string>>} */ const out = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const path = field.attributes.find(a => a.kind === 'zoned')?.path
      if (!path?.length || path.length > 2) continue
      const owner = path.length === 1 ? model
        : schema.models.find(m => m.name === model.fields.find(f => f.name === path[0])?.type.name)
      const target = owner?.fields.find(f => f.name === path.at(-1))
      if (target?.type.name === 'Int') (out[owner.name] ??= new Set()).add(target.name)
    }
  }
  return out
}

// An Int column whose value is a JS number on the way in and out: not an array,
// and not one of the attributes that grade the same range under their own name.
const OWN_RANGE = new Set(['big', 'scale', 'money'])
function isPlainInt(field) {
  return field.type.name === 'Int' && !field.type.array && !field.attributes.some(a => OWN_RANGE.has(a.kind))
}

function isPlainFloat(field) {
  return field.type.name === 'Float' && !field.type.array
}

export function buildValidationMap(schema) {
  const map = {}
  const offsets = zoneOffsetFields(schema)
  for (const model of schema.models) {
    // Flag if any explicit validator attribute OR any DateTime field
    // (DateTime fields get ISO-8601 auto-validation in validate())
    // OR any Json @type(T) field (typed JSON validates against the type's shape)
    const hasExplicitValidator = model.fields.some(
      f => f.attributes.some(a => VALIDATOR_KINDS.has(a.kind))
    )
    const hasDateTimeField = model.fields.some(
      f => f.type.name === 'DateTime'
    )
    const hasTypedJson = model.fields.some(
      f => f.type.name === 'Json' && f.attributes.some(a => a.kind === 'type')
    )
    // An array field with no attribute at all still needs validate() to run:
    // its shape and its element type are checked there, and a model whose only
    // array column is a bare `String[]` would otherwise skip the pass entirely.
    const hasArrayField = model.fields.some(f => f.type.array)
    const hasPlainInt = model.fields.some(isPlainInt)
    const hasPlainFloat = model.fields.some(isPlainFloat)
    const hasRowRule = (model.attributes ?? []).some(a => a.kind === 'validate')
    map[model.name] = hasExplicitValidator || hasDateTimeField || hasTypedJson || hasArrayField || hasPlainInt || hasPlainFloat || hasRowRule
      || Boolean(offsets[model.name])
  }
  return map
}
