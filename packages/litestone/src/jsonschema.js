// jsonschema.js — Generate JSON Schema (draft-07) from a Litestone schema.
//
// Usage:
//   import { generateJsonSchema } from '@frontierjs/litestone'
//   const schema = generateJsonSchema(parseResult.schema, options)
//
// Or via CLI:
//   litestone jsonschema                        → ./schema.json, beside the .lite
//   litestone jsonschema --out=./schemas/
//   litestone jsonschema --format=flat          → every definition at the root
//   litestone jsonschema --format=definitions   → $defs with $ref (default)
//
// docs/jsonschema.md is the full key reference — every key this file can emit,
// which mode and audience produces it, and who reads it.
//
// ─── Output shape (format=definitions) ───────────────────────────────────────
//
// $defs is keyed by MODEL name (PascalCase) and holds everything a $ref can
// point at — models, enums, `type T` declarations, and FileRef when any model
// has a File field. It travels whole or the refs dangle.
//
// {
//   "$schema": "https://json-schema.org/draft-07/schema",
//   "$defs": {
//     "User": {
//       "type": "object",
//       "title": "User",
//       "properties": { "plan": { "$ref": "#/$defs/Plan" } },
//       "required": [...],
//       "additionalProperties": false
//     },
//     "Plan": { "type": "string", "enum": ["starter", "pro", "enterprise"], "title": "Plan" }
//   }
// }
//
// ─── Output shape (format=flat) ───────────────────────────────────────────────
//
// The same entries, at the document root instead of under $defs. $refs still
// read "#/$defs/Plan" — consumers here resolve them by name, not by pointer.
//
// {
//   "$schema": "...",
//   "User": { "type": "object", ... },
//   "Plan": { "type": "string", "enum": [...] }
// }
//
// ─── Type mappings ────────────────────────────────────────────────────────────
//
//  Litestone   JSON Schema type
//  ─────────── ──────────────────────────────────────────────────────────────
//  String      string
//  Int         integer
//  Float       number
//  Boolean     boolean
//  DateTime    string  + format: date-time  + @datetime validator implicit
//  Json        {}  (any — JSON Schema has no opaque JSON type)
//  Bytes       string  + contentEncoding: base64
//  EnumName    $ref to enum definition (or inline enum array)
//
// ─── Validator mappings ───────────────────────────────────────────────────────
//
//  @email                → format: "email"
//  @url                  → format: "uri"
//  @datetime             → format: "date-time"
//  @time                 → pattern (NOT format: "time" — see applyValidators)
//  @regex(pattern)       → pattern: "pattern"
//  @length(min, max)     → minLength / maxLength
//  @gt(n)                → exclusiveMinimum: n
//  @gte(n)               → minimum: n
//  @lt(n)                → exclusiveMaximum: n
//  @lte(n)               → maximum: n
//  @startsWith(s)        → pattern: "^s"
//  @endsWith(s)          → pattern: "s$"
//  @contains(s)          → pattern: "s" (as substring)
//
// ─── What is intentionally excluded ─────────────────────────────────────────
//
//  - Relation fields (@relation) — FK integers are included but the relation
//    field itself (e.g. `account accounts`) is omitted, it has no JSON meaning
//  - @computed / @generated fields — read-only, no write validation needed
//    (computed and generated fields are emitted as readOnly in full mode)
//  - Internal fields: deletedAt — opt-in via options.includeDeletedAt
//  - @id fields — included by default (needed for update payloads)
//
// ─── Write vs Full schemas ───────────────────────────────────────────────────
//
//  By default generateJsonSchema() produces schemas for CREATE payloads:
//   - @id fields are excluded (auto-generated)
//   - required[] only lists non-optional fields that have no @default
//
//  Pass { mode: 'full' } for complete schemas including IDs and all fields.
//  Pass { mode: 'update' } for PATCH schemas (all fields optional).

/**
 * Which JSON Schema keyword each message-carrying validator compiles to.
 *
 * Mirrors the attribute→keyword mapping documented at the top of this file, and
 * exists so `x-messages` can be keyed by the keyword a consumer actually checks
 * rather than by the rule name it would then have to translate. Verified against
 * emitted output, not assumed — @gt is `exclusiveMinimum`, not `minimum`.
 *
 * A validator absent from here still publishes its message under its rule name;
 * it simply has no keyword alias. `required` is its own key either way — it is
 * not a keyword on the field at all, it lives in the model's `required` array.
 */
const MESSAGE_KEYWORDS = {
  email:      ['format'],
  url:        ['format'],
  date:       ['format'],
  datetime:   ['format'],
  // `pattern`, not `format` — see the emitter. This row said `format` for as
  // long as the emitter produced nothing at all, so an author's `@time` message
  // was keyed to a keyword no consumer could ever have checked.
  time:       ['pattern'],
  regex:      ['pattern'],
  startsWith: ['pattern'],
  endsWith:   ['pattern'],
  contains:   ['pattern'],
  length:     ['minLength', 'maxLength'],
  gte:        ['minimum'],
  gt:         ['exclusiveMinimum'],
  lte:        ['maximum'],
  lt:         ['exclusiveMaximum'],
  minItems:   ['minItems'],
  maxItems:   ['maxItems'],
  uniqueItems: ['uniqueItems'],
}

/**
 * Generate JSON Schema from a Litestone parse result schema.
 *
 * @param {object} schema        — parseResult.schema
 * @param {object} [options]
 * @param {'definitions'|'flat'}   [options.format='definitions']
 * @param {'create'|'update'|'full'} [options.mode='create']
 * @param {boolean} [options.includeDeletedAt=false]
 * @param {boolean} [options.includeTimestamps=false]   — createdAt, updatedAt
 * @param {'client'|'system'} [options.audience='client'] — 'client' omits @guarded/@secret fields;
 *                                                           'system' includes everything
 * @param {string}  [options.title]                       — top-level $schema title
 * @returns {object}  JSON Schema object (not stringified)
 */
import { checkPredicate } from './check-sql.js'
import { parseGateString } from './plugins/gate.js'
import { LEVELS } from '@frontierjs/toolbelt/gate'
import { unitInfo } from '@frontierjs/toolbelt/units'
import { contentTypeFor, isTextType } from '@frontierjs/toolbelt/mime'
import { TIME_PATTERNS, transformNames, typeMemberDefault } from './core/validate.js'
import { dependsOnClock, determinedColumns, pickWhere, writeClaims } from './core/policy.js'
import { capabilitiesForModel } from './core/capabilities.js'
import { isServerAssignedId, isServerFilled, ID_GENERATORS } from './core/ids.js'
import { SYNC_OPERATIONS } from './core/parser.js'

/**
 * May the CALLER state this model's key, and how is one made?
 *
 * Two readers and one answer: the create-mode subtraction above, which must
 * offer the column, and `x-mint` below, which tells a client how to fill it.
 * Asked of `@@sync` because that is the declaration that makes a client-stated
 * key necessary — a row written with no server reachable is named by its
 * children before any INSERT has happened. `@@sync(read)` writes nothing on a
 * device, so it answers null and its create form offers no key (`FJS-D488`);
 * nor does an `on:` that omits `create` (`FJS-D1289`).
 *
 * A composite key answers null: minting one member of a key is not minting the
 * key, and the other members are offered for the caller to supply already.
 */
function mintableId(model) {
  const sync = model.attributes?.find(a => a.kind === 'sync')
  if (!sync || sync.policy === 'read' || (sync.on && !sync.on.includes('create'))) return null
  const ids = (model.fields ?? []).filter(f => f.attributes.some(a => a.kind === 'id'))
  if (ids.length !== 1) return null
  const gen = ids[0].attributes.find(a => a.kind === 'default')?.value
  if (gen?.kind !== 'call' || !ID_GENERATORS[gen.fn]) return null
  return { field: ids[0].name, kind: gen.fn }
}
import { filterableKeysFor, sortableKeysFor, aggregatableKeysFor, identifyingKeysFor } from './core/query.js'
import { sealedStates, frozenAfterMove, machineWithMove } from './core/seal.js'
import { buildCommitmentMap } from './core/commitment.js'
import { buildEffectiveMap } from './core/schema-maps.js'

export function generateJsonSchema(schema, options = {}) {
  const {
    format            = 'definitions',
    mode              = 'create',
    includeDeletedAt  = false,
    includeTimestamps = false,
    inlineEnums       = false,   // true → emit enum values inline on each field instead of $ref
    audience          = 'client', // 'client' strips @guarded/@secret; 'system' includes them
    title,
  } = options

  // Build enum definitions first — referenced by $ref in model fields
  const enumDefs = {}
  for (const en of schema.enums) {
    // Transitions are NOT emitted here. An `enum { transitions { ... } }` block
    // is desugared onto every model that uses the enum, and the model is where a
    // per-transition @gate can exist — so x-transitions on the model def is the
    // resolved truth and the only thing a client should read. Emitting both
    // would give the UI two sources that drift the moment one model narrows.
    // `x-labels` rather than switching `enum` to `oneOf: [{const, title}]`,
    // which is the spec-compliant spelling of the same idea. The `enum` array
    // is what three readers validate against — junction's validator, sierra's
    // field-rules, the form generator — and changing its SHAPE to carry a
    // label is three chances to break validation for a presentation win.
    // Additive keeps a schema that labels nothing byte-identical to before.
    //
    // Only stated labels are emitted. A member with none is absent from the
    // map rather than present with its own name, so a reader can tell "the
    // schema says call it this" from "nobody said", and keep whatever
    // fallback it already had.
    const labels = {}
    for (const v of en.values) if (v.label !== undefined) labels[v.name] = v.label

    enumDefs[en.name] = {
      type:  'string',
      enum:  en.values.map(v => v.name),
      title: en.name,
      ...(Object.keys(labels).length ? { 'x-labels': labels } : {}),
    }
  }

  // Build type definitions for `type T { ... }` declarations. Referenced by
  // $ref from any `Json @type(T)` field. Each gets a proper object schema
  // with required keys, validators, and nested $ref for nested types.
  const typeDefs = {}
  for (const t of (schema.types ?? [])) {
    const props = {}
    const required = []
    for (const f of t.fields) {
      // Reuse fieldToJsonSchema so validators/transforms/nested @type work
      // identically inside types as on columns.
      const fs = fieldToJsonSchema(f, schema, enumDefs, inlineEnums, audience, typeDefs)
      if (f.comments?.length) fs.description = f.comments.join(' ')
      props[f.name] = applyPresentation(fs, f)
      // A member with a literal @default is filled when the document omits
      // it, so a caller validating against this schema must not be told the key
      // is required.
      if (!f.type.optional && !typeMemberDefault(f)) required.push(f.name)
    }
    const def = {
      type:                 'object',
      title:                t.name,
      'x-litestone-kind':   'type',   // a payload shape — no table, no rows, no gate
      ...(t.comments?.length ? { description: t.comments.join(' ') } : {}),
      properties:           props,
      additionalProperties: false,    // reflects strict-by-default at the type
    }
    if (required.length) def.required = required
    typeDefs[t.name] = def
  }

  // Build model schemas
  const modelDefs = {}
  for (const model of schema.models) {
    modelDefs[model.name] = modelToJsonSchema(model, schema, enumDefs, typeDefs, { mode, includeDeletedAt, includeTimestamps, inlineEnums, audience })
  }

  // Views, through the same generator. A projection carries the same access
  // attributes a model does — `@@gate`, `@@allow`, `@@deny` — compiled against
  // the columns IT declares, and a client that cannot see them has no
  // affordance for a report at all: `x-gate` was emitted for no view, so
  // `can('read', 4)` answered YES against a gate of 5 and a screen resting on
  // it showed a caller who may not read an EMPTY TABLE instead of a reason
  // (`FJS-999`). Invariant 6 still holds — the API grades it again — which is
  // why this is worth having and not worth trusting.
  //
  // The definition table is where they go rather than a list of their own: a
  // `$ref` points into `$defs` and a consumer resolving one must not have to
  // know whether the target was a table.
  for (const view of (schema.views ?? [])) {
    modelDefs[view.name] = viewToJsonSchema(view, schema, enumDefs, typeDefs, { mode, includeDeletedAt, includeTimestamps, inlineEnums, audience })
  }

  // Add FileRef definition if any model has a File field
  const hasFileFields = schema.models.some(m => m.fields.some(f => f.type.name === 'File'))
  const fileRefDef = hasFileFields ? {
    FileRef: {
      type:  'object',
      title: 'FileRef',
      description: 'Litestone file reference — stored as JSON in SQLite, bytes in object storage.',
      // A `type` because that is what it IS to a consumer: a payload shape a
      // `$ref` points at, with no table and no rows. It is not user-declared,
      // which is what `x-litestone-file` says; the kind answers a different
      // question and every definition answers it, or absence stops meaning
      // *a reader that predates this kind*.
      'x-litestone-kind': 'type',
      'x-litestone-file': true,
      properties: {
        key:        { type: 'string',              description: 'Object storage key' },
        name:       { type: 'string',              description: 'Original filename, as the bytes arrived' },
        bucket:     { type: 'string',              description: 'Bucket name' },
        provider:   { type: 'string', enum: ['r2', 's3', 'b2', 'minio', 'local'], description: 'Storage provider' },
        endpoint:   { type: ['string', 'null'],    description: 'S3-compatible endpoint URL' },
        size:       { type: 'integer', minimum: 0, description: 'File size in bytes' },
        type:       { type: 'string',              description: 'MIME type' },
        uploadedAt: { type: 'string', format: 'date-time', description: 'Upload timestamp' },
      },
      required: ['key', 'bucket', 'provider', 'size', 'type', 'uploadedAt'],
      additionalProperties: false,
    },
    // What a writer SENDS, which is never the ref: the server is a ref's only
    // author (FJS-D666). Described here because a create tool's input is lifted
    // from this document, and over JSON these are the only file values there
    // are; a browser's File goes as multipart and is not described by either.
    ...(fileDefFor(mode) === 'FileInput' ? { FileInput: {
      title: 'FileInput',
      description: 'A file\'s bytes, sent inline: a base64 data URL, or { name, type, data } with base64 data. ' +
        'The stored reference is written by the server and is never sent. The type the bytes are found to be wins over the one claimed.',
      'x-litestone-kind': 'type',
      'x-litestone-file': true,
      oneOf: [
        { type: 'string', pattern: '^data:[^,]*;base64,', description: 'A data URL: data:<type>;base64,<data>' },
        {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'The file\'s name, kept for a download' },
            type: { type: 'string', description: 'The MIME type claimed for the bytes' },
            data: { type: 'string', contentEncoding: 'base64', description: 'The bytes, base64' },
          },
          required: ['data'],
          additionalProperties: false,
        },
      ],
    } } : {}),
  } : {}

  // Assemble top-level schema
  const root = {
    '$schema': 'https://json-schema.org/draft-07/schema',
  }
  if (title) root.title = title

  // Always present: an empty list is the claim that the document is exactly as
  // strict as the schema, and an absent one would read the same as an old export.
  root['x-opaque'] = schema.models.flatMap(m => (modelDefs[m.name]['x-opaque'] ?? []).map(({ field, rule, message }) =>
    ({ path: field ? `${m.name}.${field}` : m.name, rule, message })))

  if (format === 'definitions') {
    root['$defs'] = { ...modelDefs, ...enumDefs, ...typeDefs, ...fileRefDef }
  } else {
    // flat — everything at root
    Object.assign(root, modelDefs, enumDefs, typeDefs, fileRefDef)
  }

  return root
}

// A File column READ is the stored ref; WRITTEN it is the bytes. One shape for
// both handed a create tool the ref, which the ORM refuses (FJS-2062).
function fileDefFor(mode) {
  return mode === 'create' || mode === 'update' ? 'FileInput' : 'FileRef'
}

// ─── Per-model schema ─────────────────────────────────────────────────────────

// What a caller may SORT and FILTER by, answered from the same two functions the
// Data boundary refuses with — `$checkOrderBy` and `$checkWhere` are the runtime
// half of this and there is one owner for both (Invariant 4). Without it a
// generated table renders a sortable header for a column whose sort throws, which
// a hand-written one gets right only by its author knowing (`FJS-553`/`FJS-554`).
//
// ONLY THE EXCEPTIONS ARE EMITTED. Absent means yes, and a string says why not —
// most columns are ordinary, and this ships in a bundle whose size is already an
// argument (`FJS-785`). The two are separate keys because they are separate
// answers: a `@from` field does both, a `@computed` field neither, an `@@fts`
// `$search` filters and cannot be ordered by.
function queryabilityFor(model) {
  const { sortable, computed, transient, opaque } = sortableKeysFor(model)
  const { filterable, encrypted }                 = filterableKeysFor(model)
  // A third answer, and it is narrower than either: a `@from` field sorts fine
  // and cannot be aggregated, because it is a subquery aliased into the SELECT
  // rather than a column SUM can be handed (`FJS-D226`).
  const agg = aggregatableKeysFor(model)
  return (name) => {
    const out = {}
    if (!agg.columns.has(name)) {
      out['x-aggregatable'] = agg.computed.has(name)  ? 'computed'
                            : agg.transient.has(name) ? 'transient'
                            : agg.from.has(name) || agg.fromDerived.has(name) ? 'from'
                            : agg.relations.has(name) ? 'relation' : 'unknown'
    } else if (agg.opaque.has(name)) {
      // A real column SQLite can aggregate the STORAGE of, which answers a
      // question about ciphertext or serialized text rather than about values.
      out['x-aggregatable'] = agg.opaque.get(name)
    }
    if (!sortable.has(name)) {
      out['x-sortable'] = opaque.get(name) ?? (computed.has(name) ? 'computed'
                        : transient.has(name) ? 'transient' : 'unknown')
    }
    if (!filterable.has(name)) {
      out['x-filterable'] = computed.has(name)  ? 'computed'
                          : transient.has(name) ? 'transient'
                          : encrypted.has(name) ? 'encrypted' : 'unknown'
    }
    return out
  }
}

/**
 * One `view` as a definition — the model generator, with the read-only truth
 * applied afterwards.
 *
 * Not a second walk. A view declares columns and access attributes and nothing
 * else, so `modelToJsonSchema` already answers every question about it
 * correctly; what it cannot know is that a projection has NO WRITABLE MODE, and
 * that is stated here once rather than threaded through the loop as a flag the
 * per-field branches would each have to honor.
 *
 * Two things follow from read-only and both matter to a generated screen:
 * `required` is dropped, because a required column on a create schema for
 * something no caller creates is an assertion nobody can satisfy; and the two
 * modes come out identical, so `diffSchemaModes` emits no patch and a view
 * costs the bundle one definition rather than two.
 *
 * A schema built by hand may omit `attributes` on a view column, so it is
 * backfilled, the same shape `createClient` backfills for its view-as-model stubs.
 */
function viewToJsonSchema(view, schema, enumDefs, typeDefs, opts) {
  const decl = {
    name:       view.name,
    comments:   view.comments   ?? [],
    attributes: view.attributes ?? [],
    fields:     (view.fields ?? []).map(f => ({ ...f, attributes: f.attributes ?? [] })),
  }

  const result = modelToJsonSchema(decl, schema, enumDefs, typeDefs, opts)

  for (const prop of Object.values(result.properties ?? {})) prop.readOnly = true
  delete result.required

  // ── x-gate on a projection ───────────────────────────────────────────────
  // The three writes are LOCKED and the declaration does not get a say. A
  // view's write verbs refuse by name at the Data boundary for every caller
  // and for `asSystem()` alike, which is what LOCKED means on the scale — so
  // emitting the declared `@@gate(5)` across all four would tell a screen
  // that an ADMINISTRATOR may create one, which is false at every level.
  //
  // Read is the declaration's, and stays ABSENT when there is none: an unknown
  // affordance is permissive (Invariant 6) and a view that gates nothing reads
  // like any other row the caller may already reach.
  const declared = result['x-gate']
  result['x-gate'] = {
    ...(typeof declared?.read === 'number' ? { read: declared.read } : {}),
    create: LEVELS.LOCKED,
    update: LEVELS.LOCKED,
    delete: LEVELS.LOCKED,
  }

  // What tells a consumer this is a projection at all. A `<Form>` over one is a
  // bug rather than an empty form, and readOnly properties alone do not say so:
  // a model of nothing but `@computed` columns emits the same shape.
  //
  // It overwrites the `model` this was built as, which is the arrangement: a
  // view is generated through `modelToJsonSchema` because a projection is
  // described exactly as a table is, and the kind is the one thing that differs.
  result['x-litestone-kind'] = 'view'

  return result
}

// An aggregate @from, as much of it as a screen needs to answer it over a
// draft's unsaved children (`FJS-D1368`): `rel` is the list field on this row
// that holds them — absent where none or several could, so nothing guesses —
// and `where` the filter's AST, which `evaluate` reads.
function aggregateFrom(model, from) {
  const lists = model.fields.filter(f => f.type.kind === 'relation' && f.type.array && f.type.name === from.target)
  const rel   = (from.via && lists.find(f => f.name === from.via)) || (lists.length === 1 ? lists[0] : null)
  return {
    target: from.target, op: from.op,
    ...(rel                              && { rel: rel.name }),
    ...(typeof from.opValue === 'string' && { field: from.opValue }),
    ...(from.where                       && { where: from.where }),
  }
}

function modelToJsonSchema(model, schema, enumDefs, typeDefs, opts) {
  const { mode, includeDeletedAt, includeTimestamps, inlineEnums, audience } = opts
  const fileDef   = fileDefFor(mode)
  const queryable = queryabilityFor(model)
  const properties = {}
  const required   = []

  // Detect row-level policies on this model
  const hasPolicies = model.attributes.some(a => a.kind === 'allow' || a.kind === 'deny')

  // @edge / @scoped fields are columns of the join table, not of this model:
  // they are read and written under their namespace (`mine`, `projectEdge`),
  // so listing one at the top level describes a write the boundary refuses and
  // the namespace a browser must send is described nowhere (`FJS-3571`).
  const edgeFields = []

  for (const field of model.fields) {
    if (field.edge) { edgeFields.push(field); continue }

    // Skip relation fields — they have no JSON representation.
    //
    // implicitM2M belongs here too. It is set by the parser's second pass for
    // `tags Category[]`, and it used to fall through to typeToJsonSchema, where
    // `type.array` made it `{type:'array', items:{type:'string'}}` — a wire
    // shape the relation does not have. Worse, being non-optional with no
    // @default put it in `required[]`, so every consumer of this schema
    // demanded a relation array on create: Junction's autoValidate rejected
    // payloads without it, and Sierra's make() seeded a meaningless `[]`.
    // The relation is still described, structurally, in x-relations below.
    if (field.type.kind === 'relation' || field.type.kind === 'implicitM2M') continue

    // ── Virtual / derived fields — emit as readOnly with x-litestone-kind ──
    // These are real fields in query results but have no DB column and cannot
    // be written. Emit them so consumers know they exist.
    const fromAttr = field.attributes.find(a => a.kind === 'from')
    if (fromAttr) {
      if (mode !== 'create' && mode !== 'update') {
        const fs = fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)
        properties[field.name] = { ...fs, readOnly: true, 'x-litestone-kind': 'from',
          'x-litestone-from': fromAttr.op === 'column'
            ? { rel: fromAttr.rel, column: fromAttr.opValue, op: fromAttr.op }
            : aggregateFrom(model, fromAttr) }
      }
      continue
    }

    // ── @derived — readOnly, and it says whether it goes stale on its own ───
    //
    // A flag, deliberately, not the expression. A consumer needs to know two
    // things and only two: this value is not something you write, and — when
    // `x-litestone-volatile` is set — it depends on the clock, so the copy you
    // are holding can become wrong with no write, no event and nothing to
    // announce it. Shipping the expression instead would invite a third
    // implementation of the language in the browser; the server's answer is the
    // only one, and this says how long to trust it.
    const derivedAttr = field.attributes.find(a => a.kind === 'derived')
    if (derivedAttr) {
      if (mode !== 'create' && mode !== 'update') {
        const fs = fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)
        properties[field.name] = { ...fs, readOnly: true, 'x-litestone-kind': 'derived' }
        if (dependsOnClock(derivedAttr.expr)) properties[field.name]['x-litestone-volatile'] = 'clock'
      }
      continue
    }

    // ── DateTime @zoned(date, time, zone) — stored, but litestone writes it ──
    // The write path refuses it from every caller (`FJS-D963`), so a form box
    // for it can only fail.
    const zonedAttr = field.type.name === 'DateTime' && field.attributes.find(a => a.kind === 'zoned' && a.sources?.length)
    if (zonedAttr) {
      if (mode !== 'create' && mode !== 'update') {
        const { 'x-zoned': _wall, ...fs } = fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)
        properties[field.name] = { ...fs, readOnly: true, 'x-litestone-kind': 'zoned' }
      }
      continue
    }

    // ── @version — readOnly everywhere, present in update ───────────────────
    // A caller never chooses the value: create writes 1, every write bumps it.
    // But an update must CARRY the one it read, so unlike a computed field it
    // stays in the update schema — readOnly so a generated form round-trips it
    // instead of rendering a number input, and never required on create.
    if (field.attributes.some(a => a.kind === 'version')) {
      if (mode !== 'create') {
        const fs = fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)
        properties[field.name] = { ...fs, readOnly: true, 'x-litestone-kind': 'version' }
      }
      continue
    }

    // ── @transient — the mirror of @computed, so the mode test is mirrored ──
    // A computed field is emitted in the READ modes and absent from the write
    // ones; a transient field is emitted in the WRITE modes and absent from the
    // read ones, because it is never in a result.
    //
    // It falls through rather than being emitted here: the label, the
    // per-rule messages and the required list are what a caller sending this
    // field most needs, and they are added below. `writeOnly` goes on beside
    // `readOnly`, which is the keyword pair this is one half of.
    const isTransient = field.attributes.some(a => a.kind === 'transient')
    if (isTransient && mode !== 'create' && mode !== 'update') continue

    // An @@extensible slot is one tenant's Severity and another's Region, so a
    // screen offering `t1` by name asks a different question per tenant under
    // one label. The declared keys travel through the column itself. The mirror
    // feeding them is refused to a caller, so a box for it can only fail.
    if (field.extKind || field.generated === 'extensible') continue

    const isComputed  = field.attributes.find(a => a.kind === 'computed')
    const isGenerated = field.attributes.find(a => a.kind === 'generated' || a.kind === 'funcCall')
    if (isComputed || isGenerated) {
      if (mode !== 'create' && mode !== 'update') {
        const fs = fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)
        const kind = isComputed ? 'computed' : 'generated'
        properties[field.name] = { ...fs, readOnly: true, 'x-litestone-kind': kind }
        // The rule itself, where a screen can answer it for a draft
        // (FJS-D1112). A quoted SQL string is the server's alone.
        const gen = field.attributes.find(a => a.kind === 'generated')
        if (gen?.ast)                    properties[field.name]['x-litestone-generated'] = { expr: gen.ast }
        else if (gen?.template != null) properties[field.name]['x-litestone-generated'] = { template: gen.template }
      }
      continue
    }

    // Skip deletedAt unless opted in
    if (field.name === 'deletedAt' && !includeDeletedAt) continue

    // Skip timestamp fields unless opted in
    if ((field.name === 'createdAt' || field.name === 'updatedAt') && !includeTimestamps) continue

    // Skip @id in create mode only where the SERVER assigns it — an
    // autoincrementing rowid alias, or a declared default. A key the caller must
    // supply (a slug, an external identifier, any member of a composite key) is
    // offered like any other column, because nobody else can produce it: this
    // excluded every `@id`, so with `additionalProperties: false` beside it a
    // create carrying the key was refused and a generated form had no box to
    // type it into (`FJS-608`). `isServerAssignedId` is the one owner — the
    // required pre-flight in client.js asks the same question.
    //
    // A model that declares `@@sync` is the exception, and it is the same
    // statement rather than a second one: writing with no server reachable
    // means a parent is named by its children before any INSERT has happened,
    // so the caller must be able to state the key. It stays OPTIONAL — a create
    // made on the network omits it and the server assigns it exactly as before.
    const isId = field.attributes.find(a => a.kind === 'id')
    if (isId && mode === 'create' && isServerAssignedId(field, model) && !mintableId(model)) continue

    // @guarded / @secret — excluded for the client audience entirely, in every
    // mode. There were two branches here, and the second advertised a bare
    // @guarded column in the client's READ schema on the strength of a
    // distinction the runtime never made: an explicit select does not unlock a
    // guarded column and never did (`FJS-D205`), so the schema was offering a
    // field no client can be answered.
    const isGuarded = field.attributes.some(a => a.kind === 'guarded' || a.kind === 'secret')
    if (isGuarded && audience === 'client') continue

    const fieldSchema = fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)

    // @hashed — writable, never readable. `writeOnly` is the standard keyword for
    // exactly this, and it is the one protection where the read side cannot be
    // unlocked by anything, so a form generator can render an input and must never
    // render a value. NOT excluded from the client audience like @guarded: a
    // password is submitted by the person it belongs to.
    if (field.attributes.some(a => a.kind === 'hashed')) fieldSchema.writeOnly = true

    // Inject doc comment as "description"
    if (field.comments?.length) {
      fieldSchema.description = field.comments.join(' ')
    }

    applyPresentation(fieldSchema, field)

    // @required(where: expr) — required in the rows the predicate admits.
    //
    // The AST and not a flag, which is the opposite of the decision one comment
    // down — and the difference is what the browser can DO with it. A write
    // predicate reads the caller, so a client cannot answer it and a flag is
    // all that is honest. A `@required(where:)` predicate reads THIS ROW's own
    // columns and nothing else (`FJS-D259` refuses auth(), now(), check() and a
    // relation hop by name), so the record on screen is the whole of what
    // answering it takes — and it has to be answered against that record
    // rather than against the stored one, because the person may have just
    // picked the status that makes the column required.
    //
    // `@frontierjs/toolbelt/predicate` is the evaluator on both ends: the same
    // function litestone's own `evalJs` is, so the affordance and the boundary
    // cannot disagree about a row.
    //
    // Client audience only. A system caller is not a form.
    const reqWhere = field.attributes.find(a => a.kind === 'required' && a.where)
    if (reqWhere && audience === 'client') {
      fieldSchema['x-litestone-required-where'] = reqWhere.where
    }

    // @check — the other half of the same sentence. `type = 'todo' OR checked IS
    // NULL` says which rows may hold the column at all, and with only the
    // message crossing, a form offered a heading a checkbox the table refuses.
    if (audience === 'client') {
      const predicate = checkPredicate(field, model, schema)
      if (predicate) fieldSchema['x-litestone-check-where'] = predicate
    }

    // @allow(write, expr) — whether this caller may write this column depends
    // on the ROW, so no keyword on this schema can answer it and `readOnly`
    // would be a lie for every caller the predicate admits. What the boundary
    // does when it does not admit them is DROP the value, silently and
    // deliberately: the same payload is legitimate for somebody else, so a
    // refusal by name is the wrong answer (the `@system`/`@guarded`/`@computed`
    // grid in CLAUDE.md rules that). Silent to the boundary is one thing;
    // silent to the CLIENT is another, and it was both — the column arrived
    // indistinguishable from an unpoliced one, so a generated form offered a
    // box, a person typed in it and the save button went green over a write
    // that never happened (`FJS-1071`).
    //
    // The FLAG and not the expression: carrying the predicate would put a
    // second reader on the policy language in the browser. What rides beside the
    // bit is the CALLER-ONLY subset (`writeClaims`, `FJS-D303`), which the
    // session answers without a row; a predicate outside it stays the bare bit.
    //
    // Emitted before the read block below, which `continue`s on a non-optional
    // field — `@allow(all, …)` is both halves on one column, and ordering it
    // the other way drops the write flag for exactly those.
    if (audience === 'client' &&
        field.attributes.some(a => a.kind === 'fieldAllow' && a.operations.includes('write'))) {
      fieldSchema['x-litestone-write-policy'] = true
      const claims = writeClaims(field)
      if (claims) fieldSchema['x-litestone-write-claims'] = claims
    }

    // Whether the CALLER owes this column on a create. Decided before the read
    // block below, which `continue`s: a read policy says the value may be absent
    // on a READ, and the create form is built from this same schema, so a
    // NOT NULL column dropped from `required` there is labelled optional and
    // refused only by the server (`FJS-1674`).
    const tenancyStamped = field.attributes.some(
      a => a.kind === 'default' && a.generated === 'tenancy')
    const isSystemWritten = field.attributes.some(a => a.kind === 'system') || tenancyStamped
    const authStamped = field.attributes.some(a => a.kind === 'createdBy' || a.kind === 'updatedBy')
    const owedByCaller = mode !== 'update' && !isSystemWritten && !authStamped &&
      !field.type.optional && !isServerFilled(field, model) && (!isId || !isServerAssignedId(field, model))

    // @allow(read, expr) — field is conditionally visible; mark as optional + annotate
    const readAllows = field.attributes.filter(a => a.kind === 'fieldAllow' && a.operations.includes('read'))
    if (readAllows.length && audience === 'client') {
      fieldSchema['x-litestone-read-policy'] = true
      // Always treat as optional in the schema — value may be absent depending on auth
      if (!field.type.optional) {
        const adjusted = Object.assign({}, fieldSchema)
        delete adjusted['x-litestone-read-policy']
        // The write flag is hoisted with it. `@allow(all, …)` on a
        // non-optional column takes this branch, and a flag left inside
        // `anyOf[0]` is one a consumer reads only if it unwraps the union
        // first — which is the difference between a rule that carries it and
        // one that silently does not.
        const wrote = adjusted['x-litestone-write-policy']
        const claims = adjusted['x-litestone-write-claims']
        delete adjusted['x-litestone-write-policy']
        delete adjusted['x-litestone-write-claims']
        properties[field.name] = {
          anyOf: [adjusted, { type: 'null' }],
          'x-litestone-read-policy': true,
          ...(wrote ? { 'x-litestone-write-policy': true } : {}),
          ...(claims ? { 'x-litestone-write-claims': claims } : {}),
        }
        if (owedByCaller) required.push(field.name)
        continue
      }
    }

    // @system — readable by anyone, written by the application rather than by
    // its caller. `readOnly` is the standard keyword and the one Sierra's
    // control table already skips, so a generated form stops offering a text
    // box whose value a worker overwrites a second later.
    // A column the TENANCY declaration stamps is the same case wearing a
    // different annotation: `tenancy { strategy row }` desugars a
    // `@default(auth().<claim>)`, the Data boundary fills it from the
    // principal, and a client naming its own tenant is a client choosing its
    // own tenant — refused by the generated rule. Leaving it writable was not
    // just untidy: `make()` seeds every writable column, blank-strip turns the
    // seed into an explicit `null`, and a stated null is a VALUE, so the
    // default never applied and the write came back 400 `must be a string`.
    // Being out of `required` was not enough to save it (`FJS-387`).
    //
    // `@@tenant(none)` carries no generated default, so a model where the
    // column IS a caller-supplied value is untouched.
    // A column @@mirror made @system is the Provider's, and a claimed
    // mirror's create and update take it as the Provider verb's input
    // (FJS-D1125). Its own kind lets a client send it rather than strip it,
    // and the server still judges: an unclaimed mirror refuses it by name.
    if (isSystemWritten) {
      fieldSchema.readOnly = true
      fieldSchema['x-litestone-kind'] = tenancyStamped ? 'tenancy'
        : field.attributes.some(a => a.kind === 'system' && a.generated === 'mirror') ? 'mirror'
        : 'system'
    }

    // @createdBy / @updatedBy — the principal WINS (`core/stamps.js`), so a
    // value a caller sends is overwritten and requiring one made every caller
    // send an id that was thrown away (`FJS-1737`). Readonly for the client
    // audience, and out of `required` for both: an `asSystem()` write has no
    // principal to stamp from and states the author itself, and the client's
    // own pre-flight still names the column when it does not.
    if (authStamped && audience === 'client') fieldSchema.readOnly = true

    // A column `@default(auth().x)` fills when the caller leaves it out. Still
    // writable, since a caller may name someone else, so the kind is all that
    // says the SERVER owns the blank. A nullable one cannot be told from
    // `String?` otherwise, and a `make()` that seeds it sends a stated null,
    // which beats the stamp (`FJS-2032`) and records no author (`FJS-2108`).
    const authDefault = field.attributes.find(a => a.kind === 'default')
    if (mode !== 'update' && !isSystemWritten &&
        authDefault?.value?.kind === 'call' && authDefault.value.fn === 'auth')
      fieldSchema['x-litestone-kind'] = 'stamped'

    // @immutable — readOnly in the UPDATE schema and writable in every other
    // mode, which is the one keyword pair that says *written once*. A create
    // form must still offer the box: this is the only column kind here whose
    // answer differs by mode, and emitting it readOnly in create would make the
    // model uncreatable through a generated form.
    const immutable = field.attributes.find(a => a.kind === 'immutable')
    if (mode === 'update' && immutable?.after) {
      // Frozen from a named move rather than create or the seal; the row's
      // state is the only thing that says which, so `readOnly` is withheld.
      const frozen = frozenAfterMove(machineWithMove(model, immutable.after), immutable.after)
      if (frozen) {
        fieldSchema['x-litestone-kind']   = 'immutable-after'
        fieldSchema['x-litestone-frozen'] = { field: frozen.field, states: [...frozen.states], after: immutable.after }
      }
    } else if (mode === 'update' && immutable) {
      // On a SEALING model the freeze has a moment, so `readOnly` is the wrong
      // answer for a row that is still a draft — and no schema can tell the two
      // apart, because the difference is in the ROW. The keyword is withheld and
      // the consumer is told what to read instead: the state column, and the set
      // of values that means sealed.
      const seal = sealedStates(model.attributes?.find(
        a => a.kind === 'transitions' && sealedStates(a)))
      if (seal) {
        fieldSchema['x-litestone-kind']  = 'immutable-until-seal'
        fieldSchema['x-litestone-seal']  = { field: seal.field, states: [...seal.states] }
      } else {
        fieldSchema.readOnly = true
        fieldSchema['x-litestone-kind'] = 'immutable'
      }
    }

    // @sequence — the counter's number, refused on every update with no seal to
    // wait for. A create may state one, so only the update schema withholds it.
    if (mode === 'update' && field.attributes.some(a => a.kind === 'sequence')) {
      fieldSchema.readOnly = true
      fieldSchema['x-litestone-kind'] = 'sequence'
      delete fieldSchema['x-litestone-seal']
    }

    // What the UPDATE schema withholds from every caller by what the column IS
    // rather than by an attribute on it: the three row stamps, the tenant
    // column, and the field a @@transitions names -- a caller moves that one by
    // a MOVE and never by naming it (`FJS-D1243`). The key is not in the set: a
    // client sends the row's id in its patch body, so `db.$primaryKey` is what
    // names it.
    if (mode === 'update' && !fieldSchema.readOnly) {
      const moved = model.attributes?.some(a => a.kind === 'transitions' && a.field === field.name)
      const kind = moved ? 'transition'
        : field.name === 'workspaceId' ? 'tenancy'
        : ['createdAt', 'updatedAt', 'deletedAt'].includes(field.name) ? 'stamp'
        : null
      if (kind) {
        fieldSchema.readOnly = true
        fieldSchema['x-litestone-kind'] = kind
      }
    }

    // @transient — accepted on the wire, stored nowhere. The write-mode-only
    // half is decided above; this is what says so to a consumer, which is how a
    // generated form knows to offer a control for a value no read answers.
    if (isTransient) {
      fieldSchema.writeOnly = true
      fieldSchema['x-litestone-kind'] = 'transient'
    }

    // ── x-values ─────────────────────────────────────────────────────────
    // The binding: which named list this column draws from, and how legal a
    // value outside it is. Resolved here rather than on the client, so the
    // browser is handed the model and the two columns and never has to read a
    // `valueset` declaration it does not have. `strength` travels because it
    // decides the control — `open` gets one that can add, `suggested` one that
    // takes free text — but it is an affordance there and the check is at the
    // Data boundary, like `x-gate` (Invariant 6).
    const bind = field.attributes.find(a => a.kind === 'values')
    if (bind) {
      const vs = (schema.valuesets ?? []).find(v => v.name === bind.set)
      if (vs) fieldSchema['x-values'] = {
        set:      vs.name,
        strength: bind.strength,
        model:    vs.source,
        value:    vs.valueField,
        label:    vs.labelField ?? vs.valueField,
        // Every narrowing the set applies, as NAMES. A declared `@@scope` is
        // one; a declared `where` is SQL and mints a scope named after the set,
        // so both cross the same way and a picker asks for the same rows the
        // Data boundary will accept. The predicates themselves never travel —
        // a browser may not send SQL and does not need to (Invariant 8).
        ...(vs.scopes?.length ? { scopes: vs.scopes } : {}),
        // A dependent set: `field` is the column on THIS model whose value
        // narrows the list, `match` the column on the source it is compared
        // against. Both are names, like the scopes above — the picker sends an
        // ordinary column filter and the Data boundary grades the pair, so the
        // list offered is the list accepted (`FJS-D122`).
        ...(bind.dependsOn ? { dependsOn: { field: bind.dependsOn, match: bind.dependsOnField } } : {}),
        // What the picker offers first, when the set states it. Only a DECLARED
        // order is emitted — the default is the label column ascending and is
        // resolved where the label is, so a set that says nothing about order
        // travels byte-identical to before (`FJS-D121`). It is a directive, not
        // a rule: nothing here changes what the column may hold, and a column
        // the caller may not sort by is refused by `$checkOrderBy` the same as
        // any other orderBy.
        ...(vs.order?.length ? { order: vs.order } : {}),
        // The HEAD — which model, which column and which clock the rank is read
        // off. Three names, like the scopes above: the picker asks an ordinary
        // `aggregate` and the Data boundary grades that read the way it grades
        // every other one, so what a person sees at the top of the list is what
        // they could have queried themselves (`FJS-D121`).
        ...(vs.recent ? { recent: vs.recent } : {}),
      }
    }

    properties[field.name] = fieldSchema

    // Required: non-optional, not filled by the Data boundary, not in update
    // mode. `isServerFilled` is shared with client.js's required pre-flight,
    // which answers the same question for the same create.
    //
    // A @system column is never required OF THE CALLER. It is still NOT NULL
    // in SQLite, so a service that forgets to fill it fails at the write —
    // loud, at the layer that owns the value. Listing it here instead made
    // the browser refuse before the request, naming fields the caller was
    // never meant to send: basecamp's ApiKey has three of them, and every
    // create was refused with "the button does nothing" (FJS-095).
    //
    // A required @transient field lands here like any other, and this is
    // the only layer that can hold the rule: there is no column, so no
    // NOT NULL catches a caller who omitted it.
    if (owedByCaller) required.push(field.name)
  }

  // Applied over the assembled properties rather than inside the loop: @from,
  // @derived, @version and @computed each emit and `continue`, so a per-field
  // call reaches none of them — and @computed is the case this exists for. A
  // fifth virtual kind gets the right answer without touching this.
  for (const name of Object.keys(properties)) Object.assign(properties[name], queryable(name))

  // Optional in every mode: an unset edge reads as its @default, and a write
  // names only the values it sets.
  for (const field of edgeFields) {
    const ns = field.edge.as
    properties[ns] ??= { type: 'object', properties: {}, additionalProperties: false }
    properties[ns].properties[field.name] =
      fieldToJsonSchema(field, schema, enumDefs, inlineEnums, audience, typeDefs, fileDef)
  }

  const result = {
    type:       'object',
    title:      model.name,
    // WHAT THIS DEFINITION IS. `$defs` holds three kinds — a model, a `type`
    // declaration and a view — and until this key they were told apart by
    // guessing: `type === 'object' && properties` is true of all three, so a
    // consumer counting models counted `type` declarations among them and a
    // consumer warning about a missing `@@gate` warned about payload shapes
    // that cannot carry one. Stated on every kind rather than flagged on the
    // exceptions, because absence then means *a kind this reader predates*
    // rather than *a model*, which is the mistake being removed.
    'x-litestone-kind': 'model',
    ...(model.comments?.length ? { description: model.comments.join(' ') } : {}),
    properties,
    additionalProperties: false,
  }

  if (required.length) result.required = required

  // Annotate models with row-level policies so Junction knows to enforce them
  if (hasPolicies) result['x-litestone-policies'] = true

  // ── x-determined ───────────────────────────────────────────────────────────
  // `{ hostId: 'auth().id' }` — a column a create policy pins to the caller, so
  // a form offers no choice for it and the client supplies it (`FJS-D303`). An
  // affordance like `x-gate`: the policy enforces it regardless (Invariant 6).
  const determined = determinedColumns(model)
  if (Object.keys(determined).length) result['x-determined'] = determined

  // ── x-pick-where ───────────────────────────────────────────────────────────
  // `{ scheduleId: { hostId: 'auth().id' } }` — the related rows a create
  // policy will accept for a relation column, so a picker lists only those
  // (`FJS-D303`). An affordance; the policy enforces it regardless.
  const pick = pickWhere(model)
  if (Object.keys(pick).length) result['x-pick-where'] = pick

  // ── x-version ──────────────────────────────────────────────────────────────
  // Names the column an update must carry back. One string, so a client knows
  // which field to round-trip without scanning properties for a readOnly Int.
  const versionField = model.fields.find(f => f.attributes.some(a => a.kind === 'version'))
  if (versionField) result['x-version'] = versionField.name

  // ── x-effective ────────────────────────────────────────────────────────────
  // The window, as the Data boundary reads it. A tether needs it because a
  // row leaving an imposed window is a move of the CLOCK, which emits no frame,
  // so the store holding the row is the only thing that can drop it (`FJS-1274`).
  // A `@zoned` day edge names its zone's path, or the store drops the row at
  // UTC's midnight rather than the row's own (`FJS-D2311`).
  const win = buildEffectiveMap({ models: [model] })[model.name]
  if (win) {
    const zone = win.kind === 'day' && model.fields.find(f => f.name === win.to)
      ?.attributes.find(a => a.kind === 'zoned')?.path
    result['x-effective'] = zone?.length ? { ...win, zone: zone.join('.') } : win
  }

  // ── x-sync ─────────────────────────────────────────────────────────────────
  // May this model's rows be written with no server reachable, and under which
  // collision policy (`FJS-D298`)? A model that declares nothing emits nothing,
  // and a client with no answer refuses to queue — so the absence is the
  // refusal, not a default.
  // `on` is always the list, so a client never has to know the default.
  const syncAttr = model.attributes?.find(a => a.kind === 'sync')
  if (syncAttr) result['x-sync'] = { policy: syncAttr.policy, on: syncAttr.on ?? [...SYNC_OPERATIONS] }

  // ── x-mint ─────────────────────────────────────────────────────────────────
  // May the CALLER state this row's key, and how is one made? An `@id` with a
  // generated default is server-assigned (`isServerAssignedId`) and is therefore
  // absent from create mode entirely — which is right on a network and is the
  // thing that breaks offline, where a parent has to be named by its children
  // before any INSERT has happened. Naming the generator lets a client mint the
  // same value the server would; its absence means only the server can key this
  // model, which is today's behavior and stays the default.
  //
  // The FIELD is carried because the property is not here to be read off: it was
  // subtracted for being server-assigned. A composite key emits nothing — minting
  // one member of a key is not minting the key.
  const mint = mintableId(model)
  if (mint) result['x-mint'] = mint

  // ── x-label-field ──────────────────────────────────────────────────────────
  // Which column a picker SHOWS for a row of this model — FHIR's `display`.
  // A field NAME, not a caption: `x-labels` on an enum def maps value → label,
  // and this is the other question. Emitted on every mode, because which column
  // identifies a row does not depend on whether you are writing one.
  const labelAttr = model.attributes.find(a => a.kind === 'labelField')
  if (labelAttr) {
    const spelled = labelAttr.parts.map(p => p.via ? `${p.via}.${p.field}` : p.field)
    result['x-label-field'] = spelled.length === 1 && !labelAttr.parts[0].via ? spelled[0] : spelled
  }

  // ── x-templates ────────────────────────────────────────────────────────────
  // The column `@@hasTemplates` marks a template with. Every write leaves a
  // template out unless it asks, so a client saving a row it read with
  // `$withTemplates` has to know the row IS one, or its save answers 404.
  const templatesAttr = model.attributes.find(a => a.kind === 'hasTemplates')
  if (templatesAttr) result['x-templates'] = templatesAttr.field

  // ── x-identify ─────────────────────────────────────────────────────────────
  // The same question for a SET: which columns identify a row to a person, so a
  // generated table can rank its columns by something other than the order they
  // sit in the file. Answered here rather than in the browser because the
  // subtraction reads `@relation(fields:)` and the tenancy block, and a client
  // re-deriving it off `x-relations` would answer the same question from a
  // different input. Emitted only when there is one — a FACT key, see below.
  const identifying = identifyingKeysFor(model, schema)
  if (identifying.length) result['x-identify'] = identifying

  // ── x-search ───────────────────────────────────────────────────────────────
  // Whether `$search` will answer for this model, and over which columns. A
  // Litestone table serves `search()` only under `@@fts`, and refuses by name
  // below it, so a client without this either offers a search box on every
  // model — where nearly all of them answer with a 400 — or on none.
  //
  // The `x-` keys come in TWO POLARITIES and reading one by the other's rule is
  // silent both ways. `x-sortable` and `x-filterable` are REFUSALS: absent
  // means permitted, a string says why not. `x-label-field`, `x-identify`,
  // `x-gate` and this are FACTS: absent means there is none. That is why the
  // name is not `x-searchable` — the `-able` suffix is what both refusal keys
  // wear, and a reader who carries the convention across answers backwards
  // about every model in the schema.
  //
  // The FIELDS rather than a flag, because they cost one array on the one model
  // in a schema that usually declares this, and they are the same answer
  // `buildFtsMap` gives the server — one shape, two readers. A box can then say
  // what it searches, which is the question a person asks when it misses.
  // Emitted on every mode, like the two above: whether a model is searchable
  // does not depend on whether you are writing one.
  const ftsAttr = model.attributes.find(a => a.kind === 'fts')
  if (ftsAttr?.fields?.length) result['x-search'] = ftsAttr.fields

  // ── x-extensible ───────────────────────────────────────────────────────────
  // The column whose keys a tenant declares. The keys themselves are per
  // tenant and never in this shared schema; this names the column a client
  // reads them under (`fields.<key>`) and tells it to ask the service for the
  // list (`FJS-D487`). Emitted on every mode, like `x-search`.
  const extAttr = model.attributes.find(a => a.kind === 'extensible')
  if (extAttr) result['x-extensible'] = extAttr.column

  // ── x-gate ─────────────────────────────────────────────────────────────────
  // Emitted when the model has @@gate — structural metadata, emitted on all modes.
  // Consumers (the console's :map, gap analysis) read gate levels without raw schema.
  const gateAttr = model.attributes.find(a => a.kind === 'gate')
  if (gateAttr) {
    const gate = parseGateString(gateAttr.value)
    result['x-gate'] = {
      read:   gate.read,
      create: gate.create,
      update: gate.update,
      delete: gate.delete,
    }
  }

  // ── x-capabilities ─────────────────────────────────────────────────────────
  // Which of this model's actions need a grant, so a screen can render exactly
  // the buttons this caller could actually press. An AFFORDANCE and never a
  // boundary, like `x-gate` beside it (Invariant 6): what a browser believes
  // changes nothing about what the Data boundary does.
  //
  // Names rather than a verdict — the CALLER's set is on the principal, not in
  // the schema, so this says which capability each action requires and the
  // client compares. `read` is absent unless the model wrote `@@capabilities(all)`,
  // which is exactly the shape of the declaration: absent means nothing is
  // required, not that reading is refused.
  //
  // A move already appears in `x-transitions` and a column in the field's own
  // schema; carrying the capability NAME here, in one place, is what stops a
  // client from rebuilding `Model.action` by string concatenation — the one
  // spelling that must never be guessed, since a wrong guess is an affordance
  // that silently never matches.
  // Derived, never rebuilt. This file used to re-expand the three kinds itself
  // and got the machine-move filter wrong — it read the gate and not `@system`,
  // so a browser was offered five grants the boundary never consults. That is
  // the third author one rule collected (Invariant 4); `capabilitiesForModel`
  // is the only one now.
  const derived = capabilitiesForModel(model)
  if (derived.length) {
    const operations = {}, transitions = {}, columns = {}
    for (const c of derived) {
      if (c.kind === 'operation') operations[c.target] = c.name
      if (c.kind === 'transition') transitions[c.target] = c.name
      if (c.kind === 'column')    columns[c.target]    = c.name
    }
    result['x-capabilities'] = { operations, transitions, columns }
  }

  // ── x-transitions ──────────────────────────────────────────────────────────
  // The model's state machines, keyed by field (a model can have more than one
  // status column). This is what lets the UI render exactly the legal buttons
  // for a record without hand-written logic — see sierra's
  // resource.transitions(row, level). `gate` and `system` are UI affordances
  // only: the move is enforced at the Data boundary regardless of what the
  // client believes. `system` says the APPLICATION makes this move, so no
  // caller's level changes the answer and a screen renders no button rather
  // than a disabled one — always present rather than only when true, so a
  // reader tests a boolean instead of distinguishing false from absent.
  const transitionAttrs = model.attributes.filter(a => a.kind === 'transitions')
  if (transitionAttrs.length) {
    result['x-transitions'] = Object.fromEntries(
      transitionAttrs.map(a => [
        a.field,
        Object.fromEntries(
          Object.entries(a.transitions).map(([name, { from, to, gate, system }]) =>
            [name, { from, to, gate: gate ?? null, system: Boolean(system) }])
        ),
      ])
    )
  }

  // ── x-commitments ──────────────────────────────────────────────────────────
  // What the system owes a row and when, keyed by the transition owed
  // (`FJS-D353`). Beside `x-transitions` rather than inside it because a
  // commitment is a separate declaration (`FJS-D356`) — and because a screen
  // reading *will be abandoned on 5 Oct* has everything it needs here and on
  // the row: the anchor and the offset column are both fields, and `while` is
  // the AST `@frontierjs/toolbelt/predicate` evaluates, as
  // `x-litestone-required-where` is. The due time itself is never emitted; it
  // is derived from the row, and a copy would be stale the moment the row
  // moved.
  //
  // `target`, `field` and `from` are the move's own, so a screen grading *is
  // this still owed* reads the row it reaches without a second document —
  // `Subscription`'s `x-transitions` for `subscription.lapse` on an invoice.
  // Read off `buildCommitmentMap`, which is what `due()` filters by.
  const commitments = buildCommitmentMap(schema)[model.name]
  if (commitments) {
    result['x-commitments'] = Object.fromEntries(commitments.map(c => [c.name, {
      // `via` is the to-one relation the move is made across, and
      // `transition` the move on the row it reaches — this row's own where
      // `via` is null (`FJS-D362`).
      via:        c.via,
      transition: c.transition,
      target:     c.target,
      field:      c.field,
      from:       c.from,
      on:         c.on,
      kind:       c.kind,
      offset:     !c.offset ? null : c.offset.field
        ? { sign: c.offset.sign, field: c.offset.field, unit: c.offset.unit ?? null }
        : { sign: c.offset.sign, value: c.offset.value, unit: c.offset.unit },
      while:      c.while,
    }]))
  }

  // ── x-relations ─────────────────────────────────────────────────────────────
  // Relation fields are excluded from properties (no wire representation) but
  // their structural meaning is useful for relation panels + useProjectMap.
  // Correction from spec: implicitM2M is a real type.kind in this AST,
  // set by the parser's second-pass validation (field.type.kind = 'implicitM2M').
  const relations = []
  for (const field of model.fields) {
    const kind = field.type.kind
    if (kind !== 'relation' && kind !== 'implicitM2M') continue

    if (kind === 'implicitM2M') {
      relations.push({
        field: field.name,
        model: field.type.name,
        type:  'm2m',
      })
      continue
    }

    // Explicit @relation — belongsTo (has FK fields) or hasMany (no FK fields)
    const relAttr = field.attributes.find(a => a.kind === 'relation')
    const fields     = relAttr?.fields     ? (Array.isArray(relAttr.fields)     ? relAttr.fields     : [relAttr.fields])     : []
    const references = relAttr?.references ? (Array.isArray(relAttr.references) ? relAttr.references : [relAttr.references]) : []
    const entry = {
      field:      field.name,
      model:      field.type.name,
      type:       fields.length ? 'belongsTo' : 'hasMany',
      fields,
      references,
      onDelete:   relAttr?.onDelete ?? null,
      optional:   field.type.optional,
    }
    // @sealed — a relation has no property to carry `x-litestone-seal`, and the
    // children it freezes are frozen by the PARENT's state, so the same
    // { field, states } pair rides on the entry. Without it no screen can tell
    // that a document's lines are locked.
    if (field.attributes.some(a => a.kind === 'sealed')) {
      const seal = sealedStates(model.attributes?.find(
        a => a.kind === 'transitions' && sealedStates(a)))
      if (seal) entry.seal = { field: seal.field, states: [...seal.states] }
    }
    relations.push(entry)
  }
  if (relations.length) result['x-relations'] = relations

  const opaque = opaqueRules(model, properties)
  if (opaque.length) result['x-opaque'] = opaque

  return result
}

// ─── x-opaque ─────────────────────────────────────────────────────────────────
// A rule the Data boundary refuses by and no JSON Schema keyword states. Left
// out in silence, a client validating against this document accepts a row the
// server refuses (`FJS-D2130`). A field check on a column this audience is not
// sent is not listed: the document offers no way to write it.
function opaqueRules(model, properties) {
  const out = []
  for (const field of model.fields) {
    if (!(field.name in properties)) continue
    for (const a of field.attributes) {
      if (a.kind === 'check' && a.expr)
        out.push({ field: field.name, rule: `@check(${JSON.stringify(a.expr)})`, message: a.message ?? null })
      // The host's ICU zone table is the list, and it differs between hosts.
      if (a.kind === 'zone')
        out.push({ field: field.name, rule: '@zone', message: a.message ?? null })
      // Out-of-range fields and impossible dates are no pattern a client can hold.
      if (a.kind === 'cron')
        out.push({ field: field.name, rule: '@cron', message: a.message ?? null })
      // The rule is code in computed.js; its message lives there too.
      if (a.kind === 'validate')
        out.push({ field: field.name, rule: '@validate', message: null })
    }
  }
  for (const a of model.attributes ?? []) {
    if (a.kind === 'validate')
      out.push({ rule: '@@validate', message: null })
    if (a.kind === 'check')
      out.push({ rule: `@@check(${JSON.stringify(a.expr)})`, message: a.message ?? null })
    if (a.kind === 'arc' && Array.isArray(a.fields))
      out.push({ rule: `@@arc([${a.fields.join(', ')}]${a.optional ? ', optional: true' : ''})`, message: a.message ?? null })
  }
  return out
}

// ─── Per-field schema ─────────────────────────────────────────────────────────

/**
 * What a field is CALLED and what it says when it refuses — onto its schema.
 *
 * Split out because it has two callers and used to have one. A `type T { … }`
 * field went through fieldToJsonSchema for its structure and never through
 * this, so `@label` and an authored validator message were emitted for a model
 * column and silently dropped for the identical declaration inside a type —
 * every realm then wrote the default sentence over the author's, for a nested
 * `Json @type(T)` value and for a custom method's declared input alike.
 *
 * @label("Customer") → JSON Schema `title`, the standard slot for a
 * human-readable name. Every realm builds its generated messages from this
 * rather than the column, so an error stops reading `customerId` under a form
 * label that says "customer".
 *
 * Messages are keyed BOTH by the rule name ('length', 'gte', 'required') and by
 * the JSON Schema keyword it compiles to ('minLength', 'minimum', …). One
 * authored string, several lookup aliases — never two sources. Keying by
 * keyword is the point: a consumer checking `minLength` looks up `minLength`.
 * The alternative — publish the rule name and make each consumer map
 * keyword→rule — puts the same table in Junction AND Sierra, and this file
 * already owns that translation.
 */
function applyPresentation(fieldSchema, field) {
  const label = field.attributes.find(a => a.kind === 'label')
  if (label?.text) fieldSchema.title = label.text
  if (field.attributes.some(a => a.kind === 'deprecated')) fieldSchema.deprecated = true

  const messages = {}
  for (const attr of field.attributes) {
    if (typeof attr?.message !== 'string' || !attr.message) continue
    messages[attr.kind] = attr.message
    for (const kw of MESSAGE_KEYWORDS[attr.kind] ?? []) messages[kw] = attr.message
  }
  if (Object.keys(messages).length) fieldSchema['x-messages'] = messages

  return fieldSchema
}

function fieldToJsonSchema(field, schema, enumDefs, inlineEnums = false, audience = 'client', typeDefs = null, fileDef = 'FileRef') {
  const { type, attributes } = field
  const result = {}

  // Handle optional — wrap in anyOf with null, or just mark nullable
  // JSON Schema draft-07 uses { type: [..., 'null'] } for nullable
  const nullable = type.optional

  // Json @type(T) — reference the named type's schema instead of the
  // permissive {} that an untyped Json column gets. Carries shape, required
  // keys, validators, the works. When typeDefs hasn't been built (callers
  // that haven't wired it through), falls back to {}. Asked of the schema's
  // types, not of `typeDefs`: inside a type, `typeDefs` holds only the types
  // declared above it, and a later one read as {} accepted anything.
  let typeSchema
  const typeAttr = attributes.find(a => a.kind === 'type')
  if (type.name === 'Json' && typeAttr && typeDefs && schema.types?.some(t => t.name === typeAttr.name)) {
    // strict: false → loose schema (allow extras); strict (default) → tight.
    typeSchema = { '$ref': `#/$defs/${typeAttr.name}` }
    if (typeAttr.array) typeSchema = { type: 'array', items: typeSchema }
  } else {
    // Base type schema
    typeSchema = typeToJsonSchema(type, schema, enumDefs, inlineEnums, fileDef)
  }

  // Apply validators from attributes. On an array column a value rule is
  // about each ELEMENT, so it goes on `items` — `@email` on `String[]` put
  // `format: 'email'` on the array, and a realm reading the field graded the
  // list as one address (the Data boundary grades each element, validate.js).
  // Only the item-count rules are about the list.
  if (type?.array && typeSchema.type === 'array' && typeSchema.items && !typeSchema.items.$ref) {
    applyValidators(typeSchema, attributes.filter(a => ITEM_COUNT_KINDS.has(a.kind)))
    applyValidators(typeSchema.items, attributes.filter(a => !ITEM_COUNT_KINDS.has(a.kind)))
  } else {
    applyValidators(typeSchema, attributes)
  }

  // A secret string is typed into a box someone may be standing behind, and
  // OpenAPI's `format: 'password'` is the hint every consumer reads for it
  // (`FJS-D1334`). A format already set wins: `email` is graded at the
  // boundary, and `password` would drop that check to change a control.
  if (type.name === 'String' && !type.array && !typeSchema.format &&
      attributes.some(a => a.kind === 'encrypted' || a.kind === 'secret' || a.kind === 'hashed'))
    typeSchema.format = 'password'

  // Apply @default as JSON Schema default (skip auth() — runtime-only)
  const defaultAttr = attributes.find(a => a.kind === 'default')
  if (defaultAttr) {
    const dv = defaultValueToJson(defaultAttr.value, type)
    // `@big` made the type a string of digits, so its default is one too.
    if (dv !== undefined) typeSchema.default = typeSchema['x-big'] && typeof dv === 'number' ? String(dv) : dv
  } else if (type?.array && type.kind !== 'relation' && type.kind !== 'implicitM2M' && !nullable) {
    // A required list is NOT NULL DEFAULT '[]'; saying it here is what lets a
    // form, a factory and a generated type answer the same as the column. A
    // `T[]?` gets none: a boundary filling `[]` for an absent key would store
    // "an empty list" where the caller said nothing (`FJS-D2114`), and refuse
    // it outright under `@minItems` (`FJS-3328`).
    typeSchema.default = []
  }

  // Annotate @guarded / @secret fields in system audience schemas
  if (audience === 'system') {
    const isGuarded = attributes.some(a => a.kind === 'guarded')
    const isSecret  = attributes.some(a => a.kind === 'secret')
    if (isSecret)  typeSchema['x-litestone-secret']  = true
    else if (isGuarded) typeSchema['x-litestone-guarded'] = true
  }

  if (nullable) {
    // Nullable: allow the type OR null
    if (Object.keys(typeSchema).length === 1 && typeSchema.type) {
      // Simple case: just add null to the type array
      result.type = [typeSchema.type, 'null']
      // Copy over any other keys (format, pattern, etc.)
      Object.assign(result, { ...typeSchema, type: [typeSchema.type, 'null'] })
    } else if (typeSchema['$ref']) {
      // Nullable $ref — use anyOf
      Object.assign(result, { anyOf: [typeSchema, { type: 'null' }] })
    } else {
      Object.assign(result, { anyOf: [typeSchema, { type: 'null' }] })
    }
  } else {
    Object.assign(result, typeSchema)
  }

  return result
}

// ─── Type mapping ─────────────────────────────────────────────────────────────

function typeToJsonSchema(type, schema, enumDefs, inlineEnums = false, fileDef = 'FileRef') {
  if (type.kind === 'enum') {
    // inlineEnums: true → emit values directly so consumers don't need $ref resolution
    // Inlining exists so a consumer need not resolve a $ref, so it has to
    // carry everything the $def would have answered — a label map left behind
    // here is a picker that reads member names under one option and human text
    // under the other, decided by a flag it never sees.
    const item = inlineEnums && enumDefs[type.name]
      ? {
          type: 'string',
          enum: enumDefs[type.name].enum,
          ...(enumDefs[type.name]['x-labels'] ? { 'x-labels': enumDefs[type.name]['x-labels'] } : {}),
        }
      : { '$ref': `#/$defs/${type.name}` }
    // An enum ARRAY is a set of the declared values. The $ref belongs on the
    // items, not on the field — a picker reading the field's own schema would
    // otherwise offer one choice for a column that holds several.
    return type.array ? { type: 'array', items: item } : item
  }

  // A File[] holds files, and each item is the same value a File column is.
  // Read as `string[]` it named no file at all, so a form drew a text list.
  if (type.array && type.name === 'File') return { type: 'array', items: { '$ref': `#/$defs/${fileDef}` } }

  // An item is what the scalar column of the same type is. Every array but
  // Int[] read as string items, so a realm grading by this refused a Json[]
  // of objects with `volumes[0] must be a string`.
  if (type.array) return { type: 'array', items: typeToJsonSchema({ ...type, array: false }, schema, enumDefs, inlineEnums, fileDef) }

  switch (type.name) {
    case 'String':     return { type: 'string' }
    case 'Int':  return { type: 'integer' }
    case 'Float':     return { type: 'number' }
    case 'Boolean':  return { type: 'boolean' }
    case 'DateTime': return { type: 'string', format: 'date-time' }
    case 'Json':     return {}   // any JSON value — no type constraint
    case 'Bytes':     return { type: 'string', contentEncoding: 'base64' }
    case 'File':     return { '$ref': `#/$defs/${fileDef}` }  // FileRef read, FileInput written — see fileDefFor
    default:         return { type: 'string' }
  }
}

// ─── Validator → JSON Schema keyword mappings ─────────────────────────────────

// The rules about an array column's list rather than its elements.
const ITEM_COUNT_KINDS = new Set(['minItems', 'maxItems', 'uniqueItems'])

function applyValidators(schema, attributes) {
  // Not a validator: the value a validator below is asked about. A realm that
  // grades before the Data boundary runs these first, in this order, or it
  // refuses what this boundary would have stored (`FJS-401`).
  const transforms = transformNames(attributes)
  if (transforms.length) schema['x-transforms'] = transforms

  for (const attr of attributes) {
    switch (attr.kind) {
      case 'email':
        schema.format = 'email'
        break
      case 'url':
        schema.format = 'uri'
        break
      case 'phone':
        schema.format = 'phone'
        break
      // `x-syntax` is what a form and a cell read, and it is always there.
      // `contentMediaType` is the standard keyword for the same fact, so a
      // reader outside the framework gets it too — but only where the language
      // HAS a registered type, which `sql` and `lite` do not.
      case 'syntax': {
        schema['x-syntax'] = attr.lang
        const type = contentTypeFor(attr.lang, { fallback: null })
        if (type && isTextType(type)) schema.contentMediaType = type
        break
      }
      case 'accept':
        schema['x-litestone-accept'] = attr.types
        break
      case 'digest':
        schema['x-litestone-digest'] = attr.column
        break
      case 'date':
        schema.format = 'date'
        break
      case 'datetime':
        schema.format = 'date-time'
        // A `DateTime` column carries the same format and takes a `Date`; this one
        // is TEXT and takes the string, so a reader that parses needs telling.
        schema['x-datetime'] = { text: true }
        break
      // The path to the zone this wall clock is read in, as the schema spells
      // it, so a browser grading a day's commitment reads the row's zone.
      case 'zoned':
        schema['x-zoned'] = attr.path.join('.')
        break
      // A wall-clock time, and it is a `pattern` rather than `format: 'time'`
      // on purpose: that format means RFC 3339 full-time, which requires
      // seconds AND an offset, where `@time` requires neither and admits no
      // offset at all — so a consumer honouring the format would refuse
      // `09:30`, which the Data boundary accepts. The pattern is the
      // validator's own regex, imported rather than restated, so the two
      // boundaries cannot come to disagree about what a time is.
      case 'time':
        schema.pattern  = attr.seconds === true ? TIME_PATTERNS.hms : TIME_PATTERNS.hm
        schema['x-time'] = { seconds: attr.seconds === true }
        break
      // Exact numbers. The JSON type stays `integer` — the value on the wire IS
      // the scaled integer — and the scale travels beside it so a client can
      // render 1299 as 12.99 without being told a second time.
      case 'scale':
        schema['x-scale'] = attr.places
        break
      // `@big` is the one attribute that changes its field's JSON TYPE, and it
      // has to: the column's values do not fit a JSON number, which is the
      // double. So the wire carries digits — `type: 'string'` with a pattern —
      // which is what the column reads back as, so a client round-tripping a
      // row sends back exactly what it was handed. `x-big` is the marker a
      // control resolver keys on, since `type: 'string'` alone would offer a
      // plain text box for a value that is a whole number.
      case 'big':
        schema.type    = 'string'
        schema.pattern = '^-?\\d+$'
        schema['x-big'] = true
        break
      // A `@point` column is a `Json` column, and `Json` is the one thing this
      // schema deliberately stops describing — so without this the control
      // table offers a JSON document editor for a coordinate, which is the
      // workaround the whole feature exists to retire.
      //
      // The two KEY NAMES travel, because they are the model's: `@point(lat,
      // lng)` and `@point(latitude, longitude)` are both ordinary, and a
      // control that assumed one writes a document the CHECK refuses. An
      // affordance like `x-gate` and `x-values` — the range is enforced at the
      // Data boundary whatever a form does with it (Invariant 6).
      //
      // Emitted HERE, beside `x-money` and `x-time`, because a nullable column
      // is `anyOf: [<the type>, {type: null}]` and a consumer reads the
      // non-null branch: a keyword on the outer object is carried for a
      // required column and silently absent for an optional one, which is most
      // of them.
      case 'point':
        schema['x-geo'] = { lat: attr.lat, lng: attr.lng }
        break

      case 'money':
        // Two shapes and a reader has to tell them apart: a stated currency,
        // and one held per row in a sibling column. The scale is NOT resolved
        // here: for `field:` it is not knowable from the schema, and a number
        // that is right for most rows is worse than an absent one.
        // `places` rides only where stated: it is the digits past the
        // currency's minor unit, and a reader adds it to the exponent it
        // already derives from the code.
        schema['x-money'] = attr.currency ? { currency: attr.currency } : { field: attr.field }
        if (attr.places) schema['x-money'].places = attr.places
        break

      // Beside `x-money` for its reason, and carrying the same two facts it
      // does: what the number is, and nothing a reader would have to trust.
      // The FACTOR is deliberately absent — it is derivable from the symbol by
      // anything holding `@frontierjs/toolbelt/units`, and a calendar unit has
      // none, so carrying it would put a null on the wire for every consumer to
      // decide about.
      // A board reads which column orders it and which columns are its scope
      // off this, rather than being told; `resource.move()` reads it to know
      // what a move into another column writes.
      case 'rank':
        schema['x-rank'] = { scope: [...attr.scope] }
        break

      case 'unit':
        schema['x-unit'] = { symbol: attr.symbol, dimension: unitInfo(attr.symbol)?.dimension ?? null }
        break

      // The order the column sorts in. A live list places a pushed row without
      // asking the server, and only the schema can tell it the column is not BINARY.
      case 'collate':
        schema['x-collate'] = attr.name
        break

      case 'regex':
        if (attr.pattern) schema.pattern = attr.pattern
        break
      case 'length':
        if (attr.min != null) schema.minLength = attr.min
        if (attr.max != null) schema.maxLength = attr.max
        break
      case 'gt':
        if (attr.value != null) schema.exclusiveMinimum = attr.value
        break
      case 'gte':
        if (attr.value != null) schema.minimum = attr.value
        break
      case 'lt':
        if (attr.value != null) schema.exclusiveMaximum = attr.value
        break
      case 'lte':
        if (attr.value != null) schema.maximum = attr.value
        break
      // The `pattern` enforces; the `x-` key beside it carries the literal, which
      // a regex cannot be read back into. Without it a refusal can only say
      // "not in the expected format" and never what the value needed.
      case 'startsWith':
        if (attr.text) {
          schema.pattern = `^${escapeRegex(attr.text)}`
          schema['x-starts-with'] = attr.text
        }
        break
      case 'endsWith':
        if (attr.text) {
          schema.pattern = `${escapeRegex(attr.text)}$`
          schema['x-ends-with'] = attr.text
        }
        break
      case 'contains':
        if (attr.text) {
          schema.pattern = escapeRegex(attr.text)
          schema['x-contains'] = attr.text
        }
        break
      // Array validators
      case 'minItems':
        if (attr.value != null) schema.minItems = attr.value
        break
      case 'maxItems':
        if (attr.value != null) schema.maxItems = attr.value
        break
      case 'uniqueItems':
        schema.uniqueItems = true
        break
    }
  }
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ─── Default value serialization ─────────────────────────────────────────────

/**
 * A `@default(…)` literal → the JSON value a consumer should fill in.
 *
 * `type` matters for exactly one case, and it is the one that broke: an ARRAY
 * or `Json` field spells its default as a STRING in the `.lite` source, because
 * that is how it is stored — `tags String[] @default("[]")`. Emitted verbatim
 * that becomes `{"type":"array", "default":"[]"}`, a JSON Schema whose own
 * default fails its own type check. Junction's `autoValidate` fills the default
 * in and then refuses it: **every create that omitted the field 400'd with
 * "tags must be an array"**, naming a field the caller never sent. Found
 * declaring basecamp's feature flags.
 *
 * Parsed rather than passed through, so the emitted default is the value the
 * column will actually hold. A literal that does not parse is dropped — a
 * default nobody can use is better absent than wrong.
 */
function defaultValueToJson(value, type) {
  if (!value) return undefined
  if (value.kind === 'call')     return undefined  // now(), uuid() etc — runtime only

  const wantsStructured = type?.array || type?.name === 'Json'
  if (wantsStructured && value.kind === 'string') {
    try { return JSON.parse(value.value) } catch { return undefined }
  }

  // An array literal is already the value; its enum elements carry their member
  // name, which is what the column stores and what a form has to offer back.
  if (value.kind === 'array')    return value.values.map(e => e.value)

  if (value.kind === 'string')   return value.value
  if (value.kind === 'number')   return value.value
  if (value.kind === 'boolean')  return value.value
  if (value.kind === 'enum')     return value.value
  return undefined
}
