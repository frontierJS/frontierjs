/*
 * directives.js — the `$` convention, one definition.
 *
 * FrontierJS carries two different kinds of thing in one bag of parameters: the
 * FILTERS (`status=active` — columns, values, a WHERE) and the DIRECTIVES
 * (`$limit=20` — how much, in what order, which fields). The `$` is what tells
 * them apart, and it is transport syntax: nothing past the boundary that reads
 * it should ever see one (repo Invariant 10).
 *
 * There are two boundaries that read it, not one, which is why this is here
 * rather than in either of them:
 *
 *   Junction's bridge   — an HTTP query string / a WS frame → ctx.query + ctx.directives
 *   Sierra's router     — a URL's search string             → page.query + page.directives
 *
 * Same grammar, same table, two realms. `/inflect` is in this package for the
 * identical reason, and it is worth repeating the lesson: five copies of the
 * inflection rules answered one invariant and disagreed. A directive this table
 * does not name lands in the WHERE clause as a column nobody declared — which
 * the Data boundary reports as a filter typo, three layers from the cause.
 *
 * BOTH directions, off one table. `parseDirectives` reads and `directiveParams`
 * writes, because a URL is round-tripped rather than only consumed: Junction's
 * client sends one and Sierra's router hands one back to a page that has to
 * write the next. Junction's client held its own field-by-field copy of the
 * write half and named itself the one table in its own comment, which is the
 * shape `FJS-306` is about — a directive added to a list somebody has to
 * remember is a directive half wired.
 */

/*
 * How a value arrives. Over HTTP everything is a string; a caller that has
 * already coerced (a URL parser, an internal call) passes numbers and booleans.
 * Every reader takes both, and answers `undefined` for *not asked* — an absent
 * key must stay absent, since a caller merging these over its own values
 * depends on the difference between "no opinion" and "the default".
 */
// The one flag grammar, for the directive flags and `$first`/`$wrap` alike.
// `1` as a number is the HTTP spelling: the query parser reads `?$withDeleted=1`
// as a number before this table sees it (FJS-D125). A bare flag is empty text and
// is true. Anything else answers `undefined` -- not false, which would answer
// 200 without the rows a caller who wrote `=yes` asked for.
const flagOf = (v) => {
  if (v === true || v === 1 || v === 'true' || v === '1' || v === '') return true
  if (v === false || v === 0 || v === 'false' || v === '0') return false
  return undefined
}

// A count is decimal digits. `Number()` also reads `true` as 1, `[]` as 0 and
// `0x10` as 16, each answering 200 with a window nobody asked for. A number the
// wire already typed passes: the query parser reads `?$limit=5` as 5 first, so
// `0x10` and a quoted `"5"` reach here as text.
const countOf = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v)
  return undefined
}

const asCount = (v) => (v === undefined || v === null || v === '' ? undefined : countOf(v))

// A shape this module does not fix: `-createdAt`, `{name:'asc'}` and `[{…}]`
// are all legal orderBys, and only the query builder can say which. Empty text
// is not asked, as it is for a count: passed on, `?$orderBy=` was a sort by a
// field named '' and a 400 where `?$limit=` is the default page (`FJS-D2527`).
const asShape = (v) => (v === '' ? undefined : v)

// `$recursive` alone travels untouched: it is a flag or a structure, and a
// bare flag is empty text.
const asIs = (v) => v

// A text directive is text the wire may have typed: `?$search=603` and
// `?$after=123` arrive as the number, `?$asOf=20260101` too, and `=true` as a
// boolean. Dropping either answers the unfiltered page, 200, where `=zzz` is
// refused. The number rule round-trips (`String(603) === '603'`), so the text
// is the caller's own.
const asText = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : undefined
  if (typeof v === 'boolean') return String(v)
  return typeof v === 'string' && v !== '' ? v : undefined
}

const asBool = flagOf

// Names, and a list of them is the value: `?$scope=a` is one, `$scope[]=a&…`
// several. Each name is passed on as it arrived — a number or an empty list is
// refused by the Data boundary, which holds the names a model declares; dropped
// here it would answer the unnarrowed list with a 200.
const asNames = (v) => (v === undefined || v === null || v === '' ? undefined : Array.isArray(v) ? v : [v])

/*
 * The write direction, for the two rows that do not travel as themselves. A
 * list of field names is a comma-joined string on the wire, where the parser
 * takes `$select` as-is — so writing the array would put `[object Object]` or a
 * JSON string where a reader expects names.
 */
const asCsv = (v) => (Array.isArray(v) ? v.join(',') : v)

/*
 * `$count`, a relation count (`FJS-D945`). `surveys,notes` counts each, and
 * `{"surveys":{"where":{…}}}` counts the related rows the where matches. The
 * structure arrives as JSON text or as itself (`$count[surveys][where][day][$lt]=…`),
 * and both read to `{ relation: true | { where } }`. Anything else answers
 * `undefined`, which `invalidDirectives` reports: a `limit` inside a spec, or a
 * number where a spec goes, would otherwise count every related row with a 200.
 * The result is built by `fromEntries` because JSON text may hold `__proto__`.
 */
const asCounts = (v) => {
  if (typeof v === 'string' && v.trimStart().startsWith('{')) {
    try { v = JSON.parse(v) } catch { return undefined }
  }
  if (typeof v === 'string') v = v.split(',').map((n) => n.trim())
  const entries = Array.isArray(v) ? v.map((n) => [n, (typeof n === 'string' && n !== '') || undefined])
    : isBag(v) ? Object.entries(v).map(([n, spec]) => [n, countSpecOf(spec)])
    : []
  return entries.length && entries.every(([, spec]) => spec) ? Object.fromEntries(entries) : undefined
}

const isBag = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

const countSpecOf = (spec) =>
  flagOf(spec) || (isBag(spec) && isBag(spec.where) && Object.keys(spec).length === 1 ? { where: spec.where } : undefined)

// Names alone go back out as the bare list; a filtered count as its JSON.
const asCountsParam = (v) => {
  if (Array.isArray(v)) return v.join(',')
  if (!isBag(v)) return v
  return Object.values(v).every((spec) => spec === true) ? Object.keys(v).join(',') : JSON.stringify(v)
}

/*
 * What each reader promises about a value, as a JSON Schema — the half a
 * DESCRIBER needs, where `read` is the half a parser needs. An agent's tool
 * schema and a command line's flags are both written from it. `asIs` rows promise
 * nothing, for `asIs`'s reason: only the query builder knows which shapes are
 * legal, so their schema is empty and says so rather than guessing.
 */
const COUNT  = Object.freeze({ type: 'integer' })
const TEXT   = Object.freeze({ type: 'string' })
const FLAG   = Object.freeze({ type: 'boolean' })
const OPAQUE = Object.freeze({ description: 'Any shape the query builder reads; this table does not fix one.' })
const NAMES  = Object.freeze({ type: 'array', items: { type: 'string' } })
const COUNTS = Object.freeze({
  description: 'Relations to count, answered as row._count: "a,b", or { relation: true | { where } } over the related rows.',
  type: ['string', 'object'],
})

/*
 * The directives proper — each has a structured form on the other side, and
 * this is the ONE place the pairing is written down.
 *
 * A Data-realm feature that grows a per-call option (`@@softDelete`,
 * `@@hasTemplates`) is invisible to every wire until it is named here; before
 * this was a table the wire name, the parse and the reserved-key set were three
 * hand-written lists, and `@@hasTemplates` had all three empty — an app
 * declaring it had a template screen it could not build over HTTP (FJS-306).
 * A new directive is one row, and its schema is in the row.
 */
const DIRECTIVES = Object.freeze([
  { param: '$limit',         name: 'limit',         read: asCount, schema: COUNT  },
  { param: '$offset',        name: 'offset',        read: asCount, schema: COUNT  },
  // The window's far edge, opaque. A cursor is minted by the server and handed
  // back verbatim — `asText` and never `asCount`, because the token is base64
  // and a numeric-looking one must not be read as a number (`FJS-D145`).
  // `asText` also takes the wire's typed spelling of it (`?$after=123`).
  { param: '$after',         name: 'after',         read: asText,  schema: TEXT   },
  // `false` skips the page's COUNT(*), which scales with the rows the filter
  // matches and not the page (`FJS-D1713`). Unstated counts.
  { param: '$total',         name: 'total',         read: asBool,  schema: FLAG   },
  { param: '$orderBy',       name: 'orderBy',       read: asShape, schema: OPAQUE },
  { param: '$select',        name: 'select',        read: asShape, schema: OPAQUE, write: asCsv },
  { param: '$populate',      name: 'populate',      read: asShape, schema: OPAQUE, write: asCsv },
  { param: '$count',         name: 'count',         read: asCounts, schema: COUNTS, write: asCountsParam },
  { param: '$search',        name: 'search',        read: asText,  schema: TEXT   },
  { param: '$withDeleted',   name: 'withDeleted',   read: asBool,  schema: FLAG   },
  { param: '$onlyDeleted',   name: 'onlyDeleted',   read: asBool,  schema: FLAG   },
  { param: '$withTemplates', name: 'withTemplates', read: asBool,  schema: FLAG   },
  { param: '$onlyTemplates', name: 'onlyTemplates', read: asBool,  schema: FLAG   },
  // `@@expires` / `@@effective` — the window, and the one member of this family
  // whose value is not a flag. `asOf` is read as TEXT and validated nowhere here: what a
  // legal instant is depends on the model, whose window is over instants or
  // over days, and this kit has no schema to ask. The Data boundary refuses an
  // unparseable one by name, which is the only place that question has an
  // answer. `withExpired` / `onlyExpired` are the flags, and they are sugar
  // over `asOf` rather than the other way round — a boolean-only spelling here
  // is what would have committed the family to a flag permanently.
  { param: '$asOf',          name: 'asOf',          read: asText,  schema: TEXT   },
  { param: '$withExpired',   name: 'withExpired',   read: asBool,  schema: FLAG   },
  { param: '$onlyExpired',   name: 'onlyExpired',   read: asBool,  schema: FLAG   },
  // `@@scope` — a declared predicate asked for by NAME, the one spelling of one
  // a browser can send (`FJS-D63`), and what a value set's `where` mints so a
  // picker offers the list the Data boundary accepts (`FJS-430`). A directive
  // and not a filter, because a `$` key never reaches the filters; junction
  // hands it to Litestone as `where.$scope` (`FJS-2561`).
  { param: '$scope',         name: 'scope',         read: asNames, schema: NAMES  },
  // A tree read (`FJS-D1098`): `true`, or `{ direction, maxDepth, nested, via }`
  // travelling as a structure (`$recursive[direction]=ancestors`). The keys and
  // the combinations litestone refuses are graded at the Data boundary, which
  // holds the walk; this table only carries the value.
  { param: '$recursive',     name: 'recursive',     read: asIs,    schema: OPAQUE },
  // The per-row ask (`FJS-D2283`): each row the read returned answers
  // `_can = { update, remove, moves }`, graded as the caller. A row policy is
  // not a gate, so without it a screen offers Edit on a row the PATCH refuses.
  { param: '$can',           name: 'can',           read: asBool,  schema: FLAG   },
].map(Object.freeze))

/** Every `$` name that has a structured form. Derived — never restated. */
export const DIRECTIVE_PARAMS = Object.freeze(DIRECTIVES.map((d) => d.param))

/** Each directive's value schema, by its bare name. Derived — never restated. */
export const DIRECTIVE_SCHEMAS = Object.freeze(Object.fromEntries(DIRECTIVES.map((d) => [d.name, d.schema])))

/*
 * Transport-only, with no structured form: they change how the answer is
 * shaped, not what is asked. They are stripped from the filters exactly like a
 * directive, and that is the whole of their handling here.
 */
export const TRANSPORT_PARAMS = Object.freeze(['$first', '$wrap'])

/*
 * The third class: filters written with a `$`. `$or`/`$and` hold a list of
 * filter bags and `$not` one, in the grammar `parseWhere` and `matchesQuery`
 * both read (`FJS-D910`). They stay in the filters, so neither the refusal nor
 * the split may treat them as directives or as unknown.
 */
export const COMBINATORS = Object.freeze(['$or', '$and', '$not'])

/*
 * The fourth class: a filter VALUE written with a `$`. `{ $auth: 'employeeId' }`
 * stands for the caller's own claim (`FJS-D1730`), so a screen can ask for
 * "not mine" without holding its own id. A structure and never a string: a
 * string token is told apart by its text, and a user-typed value equal to it
 * would be substituted. The boundary that holds the principal replaces it
 * before the Data boundary sees the where.
 */
export const CALLER_TOKEN = '$auth'

/** Every `$` key the wire understands. Neither kind is a filter. */
export const RESERVED_PARAMS = new Set([...DIRECTIVE_PARAMS, ...TRANSPORT_PARAMS])

/**
 * `$first` and `$wrap` → the flags they carry, read by ONE grammar.
 *
 * `true`/`1` are true, `false`/`0` are false, and a bare `?$first` (empty text
 * or `true`) is true. Anything else is reported in `invalid` and left out of
 * the answer — JS truthiness made `?$first=no` and `?$wrap=0` both TRUE, and
 * left a bare `?$first` false. The kit reports and the boundary refuses, as
 * `unknownDirectives` does (`FJS-D26`).
 *
 * @param {Record<string, unknown>} params
 * @returns {{ first?: boolean, wrap?: boolean, invalid: string[] }}
 */
export function transportFlags(params) {
  const flags = {}
  const invalid = []
  if (!params || typeof params !== 'object') return { invalid }
  for (const name of ['first', 'wrap']) {
    const v = params['$' + name]
    if (v === undefined) continue
    const flag = flagOf(v)
    if (flag === undefined) invalid.push('$' + name)
    else flags[name] = flag
  }
  return { ...flags, invalid }
}

/**
 * The flag directives (`$withDeleted` and its siblings) and the counts
 * (`$limit`, `$offset`) given a value outside their grammar, in table order.
 * `parseDirectives` drops such a value rather than guessing false or reading
 * `true` as 1; the boundary that refuses is the one that calls this, as it
 * calls `unknownDirectives` (`FJS-D237`). A `null` is *not asked*, as it is to
 * `parseDirectives`, and so is empty text for a count.
 *
 * @param {Record<string, unknown>} params
 * @returns {string[]}
 */
export function invalidDirectives(params) {
  if (!params || typeof params !== 'object') return []
  return GRAMMAR_DIRECTIVES
    .filter(({ read, param }) => params[param] != null && params[param] !== '' && read(params[param]) === undefined)
    .map(({ param }) => param)
}

const GRAMMAR_DIRECTIVES = DIRECTIVES.filter(({ read }) => read === asBool || read === asCount || read === asCounts)

/**
 * The single-valued directives (count, text, flag, and `$first`/`$wrap`) given a
 * LIST, in table order. `?$limit=5&$limit=6`, `?$limit[]=5` and a socket bag
 * `{ $limit: [5, 6] }` all arrive as an array, which no reader here can take as
 * one value: the filter half makes a repeated key a list by design, and a
 * directive reading it as `Number([5, 6])` answers the default page with a 200.
 * `$select`, `$populate`, `$count` and `$orderBy` are lists by nature and are not graded.
 * The kit reports and the boundary refuses (`FJS-D237`).
 *
 * @param {Record<string, unknown>} params
 * @returns {string[]}
 */
export function listedDirectives(params) {
  if (!params || typeof params !== 'object') return []
  return SINGLE_VALUED_PARAMS.filter((param) => Array.isArray(params[param]))
}

const SINGLE_VALUED_PARAMS = Object.freeze([
  ...DIRECTIVES.filter(({ read }) => read !== asIs && read !== asShape && read !== asNames && read !== asCounts).map(({ param }) => param),
  ...TRANSPORT_PARAMS,
])

/**
 * The `$` keys this table does not know, in the order they arrived.
 *
 * The kit REPORTS and the boundary REFUSES, because this package is a pure
 * function below the dependency graph (`FJS-D26`) and a refusal is a decision
 * about a request. It is here rather than at either boundary so the list a
 * refusal names is derived from the same table `splitParams` strips by — a
 * second list would go stale the moment a directive is added, which is the
 * failure the table itself was built to end (`FJS-306`).
 *
 * `$` alone is included: it is not a name this table holds, and a caller who
 * wrote it meant something.
 *
 * @param {Record<string, unknown>} params
 * @returns {string[]}
 */
export function unknownDirectives(params) {
  if (!params || typeof params !== 'object') return []
  return Object.keys(params).filter((k) => k.startsWith('$') && !RESERVED_PARAMS.has(k) && !COMBINATORS.includes(k))
}

/**
 * The `$` keys of a parameter bag → the structured directives.
 *
 * Absent keys stay absent — an empty object means *nothing was asked*, which is
 * not the same as asking for the defaults.
 *
 * @param {Record<string, unknown>} params
 * @returns {{ limit?: number, offset?: number, after?: string, orderBy?: unknown, select?: unknown,
 *             populate?: unknown, count?: Record<string, true | { where: object }>, search?: string,
 *             withDeleted?: boolean, onlyDeleted?: boolean,
 *             withTemplates?: boolean, onlyTemplates?: boolean,
 *             asOf?: string, withExpired?: boolean, onlyExpired?: boolean, can?: boolean }}
 */
export function parseDirectives(params) {
  const d = {}
  if (!params || typeof params !== 'object') return d

  for (const { param, name, read } of DIRECTIVES) {
    const value = read(params[param])
    if (value !== undefined) d[name] = value
  }

  return d
}

/**
 * The structured directives → the `$` keys that carry them.
 *
 * `parseDirectives`' inverse, off the same table, which is the whole reason it
 * is here. Junction's browser client held a hand-written copy of this list and
 * called itself the one table in its own comment; sierra needs the same inverse
 * to hand a URL's directives to a component that speaks `$` (Invariant 10 makes
 * the `$` form the transport vocabulary, so anything ROUND-TRIPPING a URL needs
 * both directions). A second list goes stale on the next directive, which is
 * the failure this table was built to end (`FJS-306`).
 *
 * Values keep their own types — `encodeQueryString` and the transport's parser
 * are inverses by construction (`FJS-D125`), so a structure travels AS a
 * structure and a JSON string here would be read back as text (`FJS-962`). The
 * two rows that do NOT travel as themselves say so in the table.
 *
 * Absent stays absent, for `parseDirectives`' reason: an empty object means
 * nothing was asked, which is not asking for the defaults.
 *
 * @param {object | null | undefined} directives
 * @returns {Record<string, unknown>}
 */
export function directiveParams(directives) {
  const p = {}
  if (!directives || typeof directives !== 'object') return p

  for (const { param, name, write } of DIRECTIVES) {
    const value = directives[name]
    if (value === undefined || value === null) continue
    p[param] = write ? write(value) : value
  }

  return p
}

/*
 * ─── the orderBy pair ──────────────────────────────────────────────────────
 *
 * `$orderBy` is the one directive whose VALUE has more than one legal shape,
 * and the table above says so and declines to fix one: `-createdAt`,
 * `{name:'asc'}` and `[{…}]` all reach the Data boundary intact, because only
 * the query builder can say which a model takes.
 *
 * A screen cannot decline. A sorted header has to mark itself — `aria-sort` is
 * what a screen reader announces, and `<Table>` derives the NEXT direction from
 * the one it was handed, so a component with no current pair has a header that
 * never reverses. Three pages wrote that derivation out by hand and the three
 * disagreed: one assumed a string and THREW on the object form, two answered a
 * key of `"0"` and a direction that was itself an object on `$orderBy[0][…]`,
 * which marks a column that does not exist and reverses nothing (`FJS-1077`).
 *
 * So the pair is here, beside the table that admits the shapes, and the reading
 * is the marker's question rather than the boundary's: what is the FIRST column
 * this ordering sorts by, and which way. It validates nothing and refuses
 * nothing — an ordering the Data boundary will reject still has a first column,
 * and reporting that is strictly better than throwing on the way to a 400.
 */

/** A direction as a marker reads it. Everything that is not descending is `asc`. */
const asDir = (v) => (String(v).toLowerCase() === 'desc' ? 'desc' : 'asc')

/**
 * An `orderBy` directive → the `(key, direction)` pair a sorted header marks.
 *
 * Every legal shape: inside an ARRAY, a value that is not a direction is
 * itself an ordering and the descent reaches the column. A plain object is
 * read the way the boundary reads it, so `{0: {name: 'desc'}}` answers
 * the column `0`. An empty key
 * means *nothing is sorted*, which is not the same as sorted ascending by
 * nothing — a caller marking a header tests the key.
 *
 * A `near` value is the one structure that is not an ordering and stops the
 * descent — see below.
 *
 * @param {unknown} orderBy
 * @returns {{ key: string, dir: 'asc' | 'desc' }}
 */
export function orderByPair(orderBy) {
  const none = { key: '', dir: 'asc' }
  if (orderBy === undefined || orderBy === null || orderBy === '') return none

  if (typeof orderBy === 'string') {
    const first = orderBy.split(',')[0].trim()
    return first.startsWith('-')
      ? { key: first.slice(1), dir: 'desc' }
      : { key: first, dir: 'asc' }
  }

  if (typeof orderBy !== 'object') return none

  // The first entry of an array `[{name:'desc'}, …]` or of an object.
  const entries = Object.entries(orderBy)
  if (entries.length === 0) return none

  const [key, value] = entries[0]

  // `{0: {name:'desc'}}` is an OBJECT with a column called `0` — a prop built
  // by hand, since a URL's `$orderBy[0][…]` parses to an array — and the
  // boundary refuses it as one. Descending would mark `name` where the server
  // says `0`.
  if (!Array.isArray(orderBy) && key === String(Number(key))) {
    const structured = value !== null && typeof value === 'object'
    return { key, dir: asDir(structured ? value.dir : value) }
  }

  // A distance ordering is an ordering ARGUMENT, not another ordering: the
  // column a header marks is the point field, and descending into
  // `{site:{near:{lat,lng}}}` answers `lat` — a column no table has, so the
  // header that is sorted shows nothing and never reverses (`FJS-1077`'s shape
  // on a value the wire now carries).
  if (value !== null && typeof value === 'object' && !Array.isArray(value) && (value.near !== undefined || value.nulls !== undefined)) {
    return { key, dir: asDir(value.dir) }
  }

  // Anything else structured in the value position is one level further down.
  if (value !== null && typeof value === 'object') return orderByPair(value)

  // `['-name']` — an array of strings. Decided on the VALUE and not on the key
  // alone: `['desc']` is a direction, so the numeric key is the column there
  // and the descent would answer `desc` as a column name. An empty direction
  // is a missing one and falls through to `asc`, which is why this asks for a
  // direction WORD rather than for any string.
  const isDirection = value === 'asc' || value === 'desc'
  if (!isDirection && key === String(Number(key))) return orderByPair(value)

  return { key, dir: asDir(value) }
}

/**
 * The `(key, direction)` pair → the `orderBy` a page writes back.
 *
 * `orderByPair`'s inverse, and it exists for that function's reason one
 * direction over: two pages wrote the next sort in two different shapes, so the
 * same click produced `{name:'desc'}` on one screen and `-name` on the other.
 * The string form is what this answers — it is what a URL carries most
 * compactly, and it round-trips through `orderByPair` unchanged.
 *
 * An empty key answers `undefined`, so a caller spreading the result removes
 * the directive rather than sending an ordering by nothing.
 *
 * @param {string} key
 * @param {'asc' | 'desc'} [dir]
 * @returns {string | undefined}
 */
export function orderByValue(key, dir = 'asc') {
  if (!key) return undefined
  return asDir(dir) === 'desc' ? `-${key}` : key
}

/**
 * One bag of parameters → everything a boundary needs from it, in one call.
 *
 * `query` is the filters, with every `$` key removed but the combinators — a
 * directive left in it is a WHERE clause on a column that does not exist.
 * `directives` is the structured form and never contains a `$`. `flags` is
 * `$first` / `$wrap`, and `unknown`, `listed` and `invalid` are what a boundary
 * refuses (`FJS-D237`) — reported here so a request is graded off the bag it
 * was split from, rather than walked once per question (`FJS-3749`).
 *
 * @param {Record<string, unknown>} params
 * @returns {{ query: Record<string, unknown>, directives: object, flags: { first?: boolean, wrap?: boolean },
 *             unknown: string[], listed: string[], invalid: string[] }}
 */
export function splitParams(params) {
  const query = {}
  let dollar = false
  if (params && typeof params === 'object') {
    // Own keys, and defined rather than assigned. A WS frame's query bag is
    // `JSON.parse`d, so `__proto__` arrives as an OWN key — `query[k] = v`
    // reaches Object.prototype's setter, which drops the filter and replaces
    // the bag's prototype, leaving an object that `Object.keys` and a spread
    // see one way and a property read sees another. `for...in` compounds it by
    // enumerating what a previous pass put there (`FJS-996`).
    for (const k of Object.keys(params)) {
      // The prefix, not the known names, is what holds the invariant. Asking
      // only whether the name is a KNOWN directive let every other `$` key
      // through — `$nope`, `$$limit`, a misspelled `$limitt` — each landing in
      // the filters as a WHERE on a column that cannot exist (FJS-988).
      // Every name RESERVED_PARAMS holds starts with `$`.
      if (k[0] === '$') {
        dollar = true
        if (!COMBINATORS.includes(k)) continue
      }
      Object.defineProperty(query, k, { value: params[k], writable: true, enumerable: true, configurable: true })
    }
  }
  if (!dollar) return { query, directives: {}, flags: {}, unknown: NONE, listed: NONE, invalid: NONE }

  const { invalid: badFlags, ...flags } = transportFlags(params)
  return {
    query,
    directives: parseDirectives(params),
    flags,
    unknown:    unknownDirectives(params),
    listed:     listedDirectives(params),
    invalid:    [...invalidDirectives(params), ...badFlags],
  }
}

const NONE = Object.freeze([])

/**
 * A filter bag with every `{ $auth: '<claim>' }` replaced by that claim's value.
 *
 * The kit reports and the boundary refuses (`FJS-D26`). `unknown` names a claim
 * the caller does not hold, a null one included: substituting `null` would turn
 * "my rows" into "rows nobody owns". `malformed` is a token that is not one
 * name alone, which would otherwise reach the Data boundary as an operator. A
 * claim holding an object is unknown too, since an object in a where is read
 * as operators.
 *
 * @param {Record<string, unknown>} query
 * @param {Record<string, unknown> | null | undefined} claims
 * @returns {{ query: Record<string, unknown>, found: boolean, unknown: string[], malformed: string[] }}
 */
export function resolveCallerTokens(query, claims) {
  const unknown = []
  const malformed = []
  let found = false

  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk)
    if (!v || typeof v !== 'object' || v instanceof Date) return v
    if (Object.hasOwn(v, CALLER_TOKEN)) {
      found = true
      const name = v[CALLER_TOKEN]
      if (Object.keys(v).length !== 1 || typeof name !== 'string' || name === '') {
        malformed.push(JSON.stringify(v))
        return v
      }
      const held = claims && Object.hasOwn(claims, name) ? claims[name] : undefined
      if (!isClaimValue(held)) { unknown.push(name); return v }
      return held
    }
    const out = {}
    for (const k of Object.keys(v))
      Object.defineProperty(out, k, { value: walk(v[k]), writable: true, enumerable: true, configurable: true })
    return out
  }

  const resolved = query && typeof query === 'object' ? walk(query) : query
  return found ? { query: resolved, found, unknown, malformed } : { query, found, unknown: NONE, malformed: NONE }
}

const isClaimValue = (v) =>
  v !== undefined && v !== null && (typeof v !== 'object' || Array.isArray(v) || v instanceof Date)
