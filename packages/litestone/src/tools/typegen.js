// src/typegen.js — TypeScript type generation from .lite schema
//
// Generates a .d.ts file with:
//   - Enum union types
//   - Row types     (what findMany/findFirst returns)
//   - Create types  (what create({ data: ... }) accepts)
//   - Update types  (what update({ data: ... }) accepts — all optional)
//   - Where types   (what where: { ... } accepts)
//   - WhereOp<T>    (gt, gte, lt, lte, in, not, contains, startsWith, endsWith)
//   - ServiceTypes  (service name → row — what the API realm answers)
//   - Typed LitestoneClient interface

import { pluralize as pluralizeWord } from '@frontierjs/toolbelt/inflect'
// The verbs a view refuses, read from the one place that refuses them. Restated
// here it would be a second list beside the thing that owns the answer, and the
// two would part company on the day a verb is added — which is exactly the shape
// that left a view without `findManyAndCount` (`FJS-997`).
import { VIEW_REFUSED } from '../core/args.js'
import { evaluate, truth, onlyWhen } from '@frontierjs/toolbelt/predicate'
import { checkPredicate } from '../check-sql.js'
import { callerlessKey } from '../core/ids.js'

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Model names in .lite are PascalCase singular (User, Post). TypeScript interfaces
// should always be PascalCase.
function pascal(name) {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

// The runtime accessor for `model User` is `db.user` — see modelToAccessor in
// core/ddl.js. The LitestoneClient interface must declare THAT name, not the model
// name. Under the old lowercase convention the two coincided (`model users` →
// `db.users`), so emitting `model.name` looked right; under PascalCase it emits
// `readonly User` for a property that is actually `db.user`, and every typed query
// fails to compile.
function accessor(name) {
  return name.charAt(0).toLowerCase() + name.slice(1)
}

// `model Post` → service `posts`. The accessor is the singular the Data realm
// uses; a service is the plural the API realm mounts, and both are one reading
// of the same inflection table.
function serviceName(name) {
  return pluralizeWord(accessor(name))
}

// A model's write and read shapes are its name plus a suffix, and `XUpdate` is
// an ordinary noun (an append-only timeline), so `model Incident` beside
// `model IncidentUpdate` declares `interface IncidentUpdate` twice. TypeScript
// merges the two without a word and every `incident.update()` then wants the
// timeline's required columns (`FJS-3118`). Refused here, naming both (`FJS-D1282`).
// `declarationCollisions` is the list; the importers read it too, so they name a
// collision when they emit one (`FJS-3423`).
function refuseCollidingDeclarations(schema) {
  const [first] = declarationCollisions(schema)
  if (first) throw new Error(
    `litestone types: ${first.what} collides with ${first.with} — both declare \`${first.name}\` in the generated types, ` +
    `and TypeScript would merge them into one. Rename one of them (FJS-D1282).`
  )
}

export function declarationCollisions(schema) {
  const collisions = []
  const declared = new Map()
  const declare = (name, what) => {
    const first = declared.get(name)
    if (first) collisions.push({ name, what, with: first })
    else declared.set(name, what)
  }
  for (const en of schema.enums ?? []) declare(en.name, `enum \`${en.name}\``)
  for (const t of schema.types ?? []) declare(pascal(t.name), `type \`${t.name}\``)
  for (const m of schema.models ?? []) declare(pascal(m.name), `model \`${m.name}\``)
  for (const v of schema.views ?? []) declare(pascal(v.name), `view \`${v.name}\``)
  for (const m of schema.models ?? []) {
    const shapes = ['Create', 'Update', 'Where', 'OrderBy', 'Relations']
    if (m.fields.some(f => f.type.kind !== 'relation' && isSystemField(f))) shapes.push('System')
    for (const s of shapes) declare(pascal(m.name) + s, `\`${m.name}\`'s ${s} type`)
  }
  for (const v of schema.views ?? []) declare(pascal(v.name) + 'Where', `\`${v.name}\`'s Where type`)
  return collisions
}

// ─── A field's doc block ──────────────────────────────────────────────────────

/** The lines a field's JSDoc carries: its comments, an extra note, then `@deprecated` so an editor strikes the property through. */
function fieldDocLines(field, note = null) {
  const docs = field.comments?.length ? [...field.comments] : []
  if (note) docs.push(note)
  const dep = field.attributes?.find(a => a.kind === 'deprecated')
  if (dep) docs.push(dep.reason ? `@deprecated ${dep.reason}` : '@deprecated')
  return docs
}

function pushDoc(lines, docs) {
  if (docs.length === 1) {
    lines.push(`  /** ${docs[0]} */`)
  } else if (docs.length > 1) {
    lines.push(`  /**`)
    for (const c of docs) lines.push(`   * ${c}`)
    lines.push(`   */`)
  }
}

// ─── Entry point ──────────────────────────────────────────────────────────────

/**
 * Generate TypeScript declarations from a parsed Litestone schema.
 *
 * @param {object} schema   parseResult.schema
 * @param {object} [opts]
 * @param {string} [opts.audience='client']   'client' strips @guarded/@secret; 'system' includes all
 * @param {boolean} [opts.includeComments=true]  emit JSDoc comments on fields
 * @param {string} [opts.augment]   'junction' also emits the module augmentation
 *                                  that makes `client.service('posts')` infer
 * @returns {string}  contents of a .d.ts file
 */
export function generateTypeScript(schema, opts = {}) {
  const {
    audience        = 'client',
    includeComments = true,
    augment         = null,
  } = opts

  refuseCollidingDeclarations(schema)

  const lines = []

  // Header
  lines.push(
    `// Generated by @frontierjs/litestone`,
    `// Do not edit — re-run \`litestone types\` to regenerate`,
    ``,
  )

  // ── WhereOp utility type (emitted once at top) ───────────────────────────────
  lines.push(
    `// ── Utility types ────────────────────────────────────────────────────────────`,
    ``,
    `export type WhereOp<T> = {`,
    `  not?:        T | null`,
    `  in?:         T[]`,
    `  notIn?:      T[]`,
    `  lt?:         T`,
    `  lte?:        T`,
    `  gt?:         T`,
    `  gte?:        T`,
    `  contains?:   string`,
    `  startsWith?: string`,
    `  endsWith?:   string`,
    `}`,
    ``,
    `export type OrderDir = 'asc' | 'desc'`,
    ``,
    `/** Base type mixed into every Where interface — adds the $raw escape hatch. */`,
    `export interface WhereBase {`,
    `  /** Raw SQL predicate, as a sql\`\` tag value -- a string is refused (FJS-D613). */`,
    `  $raw?: { _litestoneRaw: true; sql: string; params: unknown[] }`,
    `}`,
    ``,
  )

  // ── Enums ────────────────────────────────────────────────────────────────────
  if (schema.enums.length) {
    lines.push(`// ── Enums ────────────────────────────────────────────────────────────────────`, ``)
    for (const en of schema.enums) {
      const values = en.values.map(v => `'${v.name}'`).join(' | ')
      lines.push(`export type ${en.name} = ${values}`, ``)
    }
  }

  // ── Types ────────────────────────────────────────────────────────────────────
  // `type T { ... }` declarations become TypeScript interfaces. They're emitted
  // once at the top level so they can be referenced by every Json @type(T) field
  // and by application code that needs to construct or read these values.
  const modelNames = schema.models.map(m => m.name)
  if (schema.types?.length) {
    lines.push(`// ── Types ────────────────────────────────────────────────────────────────────`, ``)
    for (const t of schema.types) {
      if (includeComments && t.comments?.length) {
        lines.push(`/**`)
        for (const c of t.comments) lines.push(` * ${c}`)
        lines.push(` */`)
      }
      lines.push(`export interface ${pascal(t.name)} {`)
      for (const field of t.fields) {
        const tsType = fieldToTs(field, schema, modelNames, /* nullable */ field.type.optional)
        const optional = field.type.optional
        if (includeComments) pushDoc(lines, fieldDocLines(field))
        lines.push(`  ${field.name}${optional ? '?' : ''}: ${tsType}`)
      }
      lines.push(`}`, ``)
    }
  }

  // ── FileRef (if any model has File fields) ───────────────────────────────────
  const hasFileFields = schema.models.some(m =>
    m.fields.some(f => f.type.name === 'File' && f.type.kind === 'scalar')
  )
  if (hasFileFields) {
    lines.push(
      `// ── FileRef — stored JSON reference for File fields ─────────────────────────`,
      ``,
      `export interface FileRef {`,
      `  key:        string`,
      `  name?:      string`,
      `  bucket:     string`,
      `  provider:   string`,
      `  size:       number`,
      `  sha256:     string`,
      `  type:       string`,
      `  uploadedAt: string`,
      `}`,
      ``,
      `// What a write sends a File column: bytes, never the ref. Over JSON, a base64`,
      `// data URL or { name, type, data }; in code, a Blob, a buffer, fromPath(path) or fromStream(body).`,
      `export type FileInput =`,
      `  | Blob | Uint8Array | ArrayBuffer`,
      `  | string`,
      `  | { name?: string; type?: string; data: string }`,
      `  | { readonly path: string }`,
      `  | { readonly readable: ReadableStream<Uint8Array> }`,
      ``,
    )
  }

  // ── Per-model types ──────────────────────────────────────────────────────────
  lines.push(`// ── Models ───────────────────────────────────────────────────────────────────`, ``)

  for (const model of schema.models) {
    const _isSoftDelete = model.attributes.some(a => a.kind === 'softDelete')
    const dbAttr       = model.attributes.find(a => a.kind === 'db')
    const _dbName       = dbAttr?.name ?? 'main'

    lines.push(`// ─── ${pascal(model.name)} ${'─'.repeat(Math.max(0, 60 - model.name.length))}`)
    lines.push(``)

    // ── Row type ─────────────────────────────────────────────────────────────
    // Model-level doc comment above the Row interface
    if (includeComments && model.comments?.length) {
      lines.push(`/**`)
      for (const c of model.comments) lines.push(` * ${c}`)
      lines.push(` */`)
    }
    const arms = rowArms(model, schema, audience, modelNames)
    lines.push(arms ? `export type ${pascal(model.name)} = {` : `export interface ${pascal(model.name)} {`)
    for (const field of model.fields) {
      if (isRelation(field)) continue
      const spec = fieldRowSpec(field, schema, audience, modelNames)
      if (!spec) continue
      if (includeComments) pushDoc(lines, fieldDocLines(field, spec.comment))
      lines.push(`  ${spec.name}${spec.optional ? '?' : ''}: ${spec.tsType}`)
    }
    if (arms) lines.push(`} & (`, ...arms.map(a => `  | ${a}`), `)`)
    else      lines.push(`}`)
    lines.push(``)

    // ── Create type ──────────────────────────────────────────────────────────
    // A belongsTo write fills its key (nested-writes.js), so a required key is
    // required only when the create names no relation: one either-or per relation.
    const createSpecs = new Map()
    for (const field of model.fields) {
      if (isRelation(field) || isSystemField(field)) continue
      const spec = fieldCreateSpec(field, schema, audience, modelNames, model)
      if (spec) createSpecs.set(field.name, spec)
    }
    const eitherOr = []
    const keyedByRelation = new Set()
    for (const field of model.fields) {
      if (!isRelation(field)) continue
      const write = relationWriteTs(field, model, schema)
      const keys = field.attributes.find(a => a.kind === 'relation')?.fields
      if (!write || !keys || field.type.array) continue
      const required = keys.map(k => createSpecs.get(k)).filter(s => s && !s.optional)
      if (!required.length) continue
      for (const s of required) keyedByRelation.add(s.name)
      eitherOr.push(`{ ${required.map(s => `${s.name}: ${s.tsType}`).join('; ')} } | { ${field.name}: ${write} }`)
    }
    lines.push(eitherOr.length
      ? `export type ${pascal(model.name)}Create = {`
      : `export interface ${pascal(model.name)}Create {`)
    for (const field of model.fields) {
      if (isRelation(field)) {
        const write = relationWriteTs(field, model, schema)
        if (write) lines.push(`  ${field.name}?: ${write}`)
        continue
      }
      const spec = createSpecs.get(field.name)
      if (!spec) continue
      if (includeComments) pushDoc(lines, fieldDocLines(field))
      lines.push(`  ${spec.name}${spec.optional || keyedByRelation.has(spec.name) ? '?' : ''}: ${spec.tsType}`)
    }
    lines.push(eitherOr.length ? `} & ${eitherOr.map(u => `(${u})`).join(' & ')}` : `}`)
    lines.push(``)

    // ── Update type (all optional — except @version) ─────────────────────────
    // Patch semantics make every field optional, but a @version column is a
    // precondition rather than a value: update() throws VersionRequiredError
    // without it. Marking it required is the type saying what the runtime does.
    lines.push(`export interface ${pascal(model.name)}Update {`)
    for (const field of model.fields) {
      if (isRelation(field)) {
        const write = relationWriteTs(field, model, schema)
        if (write) lines.push(`  ${field.name}?: ${write}`)
        continue
      }
      if (isSystemField(field)) continue
      const spec = fieldUpdateSpec(field, schema, audience, modelNames)
      if (!spec) continue
      const required = field.attributes.some(a => a.kind === 'version')
      lines.push(`  ${spec.name}${required ? '' : '?'}: ${spec.tsType}`)
    }
    lines.push(`}`)
    lines.push(``)

    // ── System type ──────────────────────────────────────────────────────────
    // A @system column is written by the application and by nothing else: the
    // write is refused unless `system: ['col']` names it. Create and Update
    // leave it out and the TableClient's write signatures bring it back for
    // exactly the names `system` carries, so a write that would be refused at
    // run time does not typecheck. asSystem() is not refused and its client
    // (`__Sudo`) takes the column in data bare. Optional throughout: whether the column is
    // required is the runtime's to say, and it does.
    const systemFields = model.fields.filter(f => f.type.kind !== 'relation' && isSystemField(f))
    if (systemFields.length) {
      lines.push(`export interface ${pascal(model.name)}System {`)
      for (const field of systemFields) {
        const spec = fieldUpdateSpec(field, schema, audience, modelNames)
        if (spec) lines.push(`  ${spec.name}?: ${spec.tsType}`)
      }
      lines.push(`}`)
      lines.push(``)
    }

    // ── Where type ───────────────────────────────────────────────────────────
    lines.push(`export interface ${pascal(model.name)}Where extends WhereBase {`)
    for (const field of model.fields) {
      if (isRelation(field)) {
        if (modelNames.includes(field.type.name)) lines.push(`  ${field.name}?: ${relationWhereTs(field)}`)
        continue
      }
      const spec = fieldWhereSpec(field, schema, modelNames)
      if (!spec) continue
      lines.push(`  ${spec.name}?: ${spec.tsType}`)
    }
    lines.push(`  AND?: ${pascal(model.name)}Where[]`)
    lines.push(`  OR?:  ${pascal(model.name)}Where[]`)
    lines.push(`  NOT?: ${pascal(model.name)}Where`)
    lines.push(`}`)
    lines.push(``)

    // ── OrderBy type ─────────────────────────────────────────────────────────
    lines.push(`export type ${pascal(model.name)}OrderBy =`)
    lines.push(`  | { [K in keyof Omit<${pascal(model.name)}, never>]?: OrderDir }`)
    lines.push(`  | Array<{ [K in keyof Omit<${pascal(model.name)}, never>]?: OrderDir }>`)
    lines.push(``)

    // ── Relations type ───────────────────────────────────────────────────────
    // What `include` can add to a row: each relation field at the type a read
    // answers it with. TableClient reads this to shape the row an `include`
    // names, so a relation not asked for is not on the type.
    lines.push(`export interface ${pascal(model.name)}Relations {`)
    for (const field of model.fields) {
      if (!isRelation(field) || !modelNames.includes(field.type.name)) continue
      const target = pascal(field.type.name)
      lines.push(`  ${field.name}: ${field.type.array ? `${target}[]` : `${target} | null`}`)
    }
    lines.push(`}`)
    lines.push(``)
  }

  // ── Views ────────────────────────────────────────────────────────────────────
  // A projection gets a Row and a Where and nothing else. There is no Create and
  // no Update because there is no write: a view refuses all thirteen write verbs
  // by name at the Data boundary, which is what `ViewClient` says in the type
  // system rather than restating.
  //
  // Every spec helper below reads `attributes`, and a schema built by hand may
  // omit it on a view column, so it is backfilled here the same way
  // `createClient` does for its view-as-model stubs.
  const views = (schema.views ?? []).map(v => ({
    ...v,
    fields: (v.fields ?? []).map(f => ({ ...f, attributes: f.attributes ?? [] })),
  }))

  if (views.length) {
    lines.push(`// ── Views ────────────────────────────────────────────────────────────────────`, ``)
    for (const view of views) {
      lines.push(`// ─── ${pascal(view.name)} ${'─'.repeat(Math.max(0, 60 - view.name.length))}`, ``)

      if (includeComments && view.comments?.length) {
        lines.push(`/**`)
        for (const c of view.comments) lines.push(` * ${c}`)
        lines.push(` */`)
      }
      lines.push(`export interface ${pascal(view.name)} {`)
      for (const field of view.fields) {
        const spec = fieldRowSpec(field, schema, audience, modelNames)
        if (!spec) continue
        if (includeComments) pushDoc(lines, fieldDocLines(field))
        lines.push(`  ${spec.name}${spec.optional ? '?' : ''}: ${spec.tsType}`)
      }
      lines.push(`}`, ``)

      lines.push(`export interface ${pascal(view.name)}Where extends WhereBase {`)
      for (const field of view.fields) {
        const spec = fieldWhereSpec(field, schema, modelNames)
        if (!spec) continue
        lines.push(`  ${spec.name}?: ${spec.tsType}`)
      }
      lines.push(`  AND?: ${pascal(view.name)}Where[]`)
      lines.push(`  OR?:  ${pascal(view.name)}Where[]`)
      lines.push(`  NOT?: ${pascal(view.name)}Where`)
      lines.push(`}`, ``)
    }
  }

  // ── Service map ──────────────────────────────────────────────────────────────
  // `model Post` → `db.post` → service `posts`, which is the name a browser
  // calls `client.service('posts')` with. The plural comes from
  // @frontierjs/toolbelt/inflect, the one owner of English singular ⇄ plural
  // here — the same rules the table name and Sierra's schema registry run, so a
  // service name derived here and the model name derived back from it cannot
  // disagree (Invariant 2).
  //
  // The value is the ROW type alone, because that is the one type a service
  // proxy is generic over: `find()` answers rows, `create()` takes a partial of
  // one. The Create/Update/Where types above are the Data boundary's, and a
  // service does not expose them.
  //
  // A service name is the APP's decision and this is the convention it follows.
  // A service mounted under a name of its own is a line the app adds to the
  // registry itself; being wrong here costs a missing inference, never a wrong one.
  lines.push(
    `// ── Services ─────────────────────────────────────────────────────────────────`,
    ``,
    `/**`,
    ` * Service name → the row it answers. Feeds @frontierjs/junction's ServiceTypes`,
    ` * registry, so \`client.service('posts')\` needs no type argument.`,
    ` */`,
    `export interface ServiceTypes {`,
  )
  for (const model of schema.models) {
    lines.push(`  ${serviceName(model.name)}: ${pascal(model.name)}`)
  }
  // Views take the same convention. It is likelier to be wrong for a projection
  // than for a model — a report's service is named for the report rather than
  // for the grain it groups at — and the convention is followed anyway, because
  // being wrong here costs a missing inference and never a wrong one, and an
  // exception is a rule two readers have to remember.
  for (const view of views) {
    lines.push(`  ${serviceName(view.name)}: ${pascal(view.name)}`)
  }
  lines.push(`}`, ``)

  // Seed `type` name → its interface: what a method's `input:` names. Emitted
  // with the interfaces it points at, so a schema declaring none has no registry.
  const seedTypes = schema.types ?? []
  if (seedTypes.length) {
    lines.push(
      `/**`,
      ` * Seed \`type\` name → its interface. Feeds @frontierjs/junction's SeedTypes`,
      ` * registry, so a method's \`input:\` is checked and its \`ctx.data\` is typed.`,
      ` */`,
      `export interface SeedTypes {`,
    )
    for (const t of seedTypes) lines.push(`  ${pascal(t.name)}: ${pascal(t.name)}`)
    lines.push(`}`, ``)
  }

  if (augment === 'junction') {
    // Written only when asked for, because a module augmentation names a package:
    // emitted unconditionally it is a type error in every app that installed
    // litestone alone. The browser's module takes the client audience's map
    // only: an app's api/ and web/ files sit in one tsc program, and two
    // registrations with different rows are TS2320 there (FJS-D454, FJS-4507).
    if (audience !== 'system') lines.push(
      `// ── @frontierjs/junction/client ──────────────────────────────────────────────`,
      ``,
      `// The alias is what breaks the name collision — inside the augmentation`,
      `// \`ServiceTypes\` is junction's own interface, so the map above has to be`,
      `// reached under a second name.`,
      `type GeneratedServiceTypes = ServiceTypes`,
      ``,
      `declare module '@frontierjs/junction/client' {`,
      `  interface ServiceTypes extends GeneratedServiceTypes {}`,
      `}`,
      ``,
    )
    if (seedTypes.length) {
      lines.push(
        `type GeneratedSeedTypes = SeedTypes`,
        ``,
        `declare module '@frontierjs/junction' {`,
        `  interface SeedTypes extends GeneratedSeedTypes {}`,
        `}`,
        ``,
      )
    }
  }

  // ── Cursor result ────────────────────────────────────────────────────────────
  lines.push(
    `// ── Cursor pagination result ─────────────────────────────────────────────────`,
    ``,
    `export interface TransitionOption {
  name:    string | null
  field:   string
  from:    string | null
  to:      string
  gate:    number | null
  allowed: boolean
}

export interface CursorResult<T> {`,
    `  items:      T[]`,
    `  nextCursor: string | null`,
    `  hasMore:    boolean`,
    `}`,
    ``,
  )

  // ── TableClient generic ──────────────────────────────────────────────────────
  const graphLines = schema.models.map(model => {
    const hops = model.fields
      .filter(f => isRelation(f) && modelNames.includes(f.type.name))
      .map(f => `${f.name}: '${pascal(f.type.name)}'`)
    return `  ${pascal(model.name)}: { rel: ${pascal(model.name)}Relations; hop: { ${hops.join('; ')} } }`
  })
  lines.push(
    `// ── Table client interface ───────────────────────────────────────────────────`,
    ``,
    `// Read through a generic signature (a factory inferring its row), I and S arrive as`,
    `// their constraints: the whole row, no relation, no _count.`,
    `type __Off = false | null | undefined`,
    `type __Flat<T> = { [K in keyof T]: T[K] }`,
    ``,
    `/** The \`@system\` columns a write may carry in its data: the ones its \`system\` names. */`,
    `type __SystemData<TSys, K> = NoInfer<Pick<TSys, Extract<K, keyof TSys>>>`,
    `/** A \`createMany\` or \`upsertMany\` row. Both refuse a nested write, so the row names no relation, and the Create branch where a relation write stands in for a key is dropped: the key stays required. */`,
    `type __BulkCreate<C, Rel> = C extends unknown ? ({} extends Pick<C, Extract<keyof Rel, keyof C>> ? Omit<C, keyof Rel> : never) : never`,
    `/** The client \`asSystem()\` returns: it writes a \`@system\` column with no \`system\` naming it, so every table takes the column in data. It has no claim to stamp the tenancy column from, so a create names it (\`_TSudoCreate\`, a phantom only \`infer\` reads). */`,
    `type __Sudo<T> = { [K in keyof T]: T[K] extends TableClient<infer R, infer C, infer U, infer W, infer Rel, infer M, infer S, infer D, infer Q, infer N> ? TableClient<R, C & D & Q, U & D, W, Rel, M, S, D, Q, N> : T[K] }`,
    ``,
    `/** What \`include\` may name: a relation, or \`_count\`. A relation takes \`true\` or its own read options. */`,
    `export type IncludeArg<TRel> = { [K in keyof TRel]?: boolean | __RelOptions } & { _count?: boolean | Record<string, unknown> }`,
    `/** What \`select\` may name: a column or a relation, \`true\` or an options object — or a list of names and paths (FJS-D2332). */`,
    `export type SelectArg<TRow, TRel> = { [K in keyof TRow | keyof TRel]?: boolean | __RelOptions } | readonly string[]`,
    `// A nested \`select\` is typed as booleans so an inferred \`false\` stays \`false\`, which a`,
    `// bare Record<string, unknown> widens to boolean and ReadShape would then read as on.`,
    `type __RelOptions = { select?: { [field: string]: boolean | __RelOptions }; [option: string]: unknown }`,
    ``,
    `/** Each model's relations by name, and the model each one reaches: what a nested select and a select path hop through. */`,
    `export interface __Models {`,
    ...graphLines,
    `}`,
    `type __Hop<N, K> = N extends keyof __Models ? K extends keyof __Models[N]['hop'] ? __Models[N]['hop'][K] : never : never`,
    `type __RelOf<N> = [N] extends [never] ? {} : N extends keyof __Models ? __Models[N]['rel'] : {}`,
    `type __RowOf<T> = T extends (infer E)[] ? E : NonNullable<T>`,
    ``,
    `// A select LIST is the object it stands for (FJS-D2332): \`'id'\` a column,`,
    `// \`'a.b:x+y'\` a path whose every hop nests as \`select\`. Entries naming one`,
    `// relation intersect, which is the merge the client does.`,
    `type __Split<S extends string, D extends string> = S extends \`\${infer H}\${D}\${infer T}\` ? [H, ...__Split<T, D>] : [S]`,
    `type __PathSel<P, L> = P extends [infer H extends string] ? { [K in H]: L } : P extends [infer H extends string, ...infer R] ? { [K in H]: { select: __PathSel<R, L> } } : never`,
    `type __EntrySel<E> = E extends \`\${infer P}:\${infer F}\` ? __PathSel<__Split<P, '.'>, { select: { [K in __Split<F, '+'>[number]]: true } }> : E extends string ? __PathSel<__Split<E, '.'>, true> : never`,
    `type __U2I<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never`,
    `type __Sel<S> = S extends readonly string[] ? __U2I<{ [I in keyof S]: __EntrySel<S[I]> }[number]> : S`,
    `// A name the model lacks, a hop that is not a relation, or a leaf field the`,
    `// last model lacks makes that entry \`never\`, so the call does not compile.`,
    `type __CheckHops<P, Rel, N, F> = P extends [infer H extends string, ...infer R]`,
    `  ? H extends keyof Rel`,
    `    ? R extends [] ? ([F] extends [never] ? true : F extends string ? (__Split<F, '+'>[number] extends keyof __RowOf<Rel[H]> ? true : false) : false)`,
    `      : __CheckHops<R, __RelOf<__Hop<N, H>>, __Hop<N, H>, F>`,
    `    : false`,
    `  : false`,
    `type __CheckEntry<E, TRow, TRel, N> = E extends \`\${infer P}:\${infer F}\` ? __CheckHops<__Split<P, '.'>, TRel, N, F>`,
    `  : E extends \`\${string}.\${string}\` ? __CheckHops<__Split<E, '.'>, TRel, N, never>`,
    `  : E extends keyof TRow | keyof TRel ? true : false`,
    `type __SelectCheck<S, TRow, TRel, N> = S extends readonly string[] ? { readonly [I in keyof S]: __CheckEntry<S[I], TRow, TRel, N> extends true ? S[I] : never } : unknown`,
    ``,
    `/** A nested write through a relation, each kind taking the operations the client runs for it. */`,
    `type __BelongsToWrite<W, C> = { connect?: W; create?: C; connectOrCreate?: { where: W; create: C } }`,
    `/** A Create is a union once a belongsTo key may be written as its relation, and a plain Omit would flatten it. */`,
    `type __OmitEach<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never`,
    `type __HasManyWrite<W, C, U> = { create?: C | C[]; connect?: W | W[]; disconnect?: W | W[]; delete?: W | W[]; update?: { where: W; data: U } | Array<{ where: W; data: U }> }`,
    `type __ManyToManyWrite<W, C> = { create?: C | C[]; connect?: W | W[]; disconnect?: W | W[]; set?: W | W[]; delete?: W | W[] }`,
    `/** What \`search()\` adds to a hit: \`_rank\` unless \`withRank: false\`, and the \`highlight\` and \`snippet\` asked for. */`,
    `type __SearchHit = { _rank?: number | null; _highlight?: string | null; _snippet?: string | null }`,
    `type __FtsMarks = { field: string; open?: string; close?: string }`,
    ``,
    `/**`,
    ` * The row a read answers: the whole row, or only the columns \`select\` named, and`,
    ` * in either case the relations \`include\` (or \`select\`) named. A relation takes its`,
    ` * own nested \`select\` to only the columns that names; a nested \`include\` adds nothing.`,
    ` */`,
    `export type ReadShape<TRow, TRel, I, S, N = never> = __Shape<TRow, TRel, I, __Sel<S>, N>`,
    `type __Shape<TRow, TRel, I, S, N> = __Flat<`,
    `  (undefined extends S ? TRow : __SelectedColumns<TRow, S>)`,
    `  & { [K in keyof TRel as __On<I, K> extends true ? K : __On<S, K> extends true ? K : never]: __Narrow<TRel[K], __RelOpts<I, S, K>, __Hop<N, K>> }`,
    `  & (__On<I, '_count'> extends true ? { _count: Record<string, number> } : {})`,
    `>`,
    `/** What a create, update or upsert answers: a read of the row written, or \`null\` under \`select: false\`. */`,
    `export type WriteShape<TRow, TRel, I, S, N = never> = S extends false ? null : ReadShape<TRow, TRel, I, S, N>`,
    `type __On<A, K> = K extends keyof A ? (A[K] extends true | Record<string, unknown> ? true : false) : false`,
    `type __RelOpts<I, S, K> = K extends keyof I ? (I[K] extends Record<string, unknown> ? I[K] : __RelOptsOf<S, K>) : __RelOptsOf<S, K>`,
    `type __RelOptsOf<S, K> = K extends keyof S ? S[K] : {}`,
    `type __Narrow<T, O, M> = [O] extends [{ select: infer NS }] ? __Rows<T, NS, M> : T`,
    `type __Rows<T, NS, M> = T extends null ? null : T extends (infer E)[] ? __Picked<E, NS, M>[] : __Picked<T, NS, M>`,
    `type __Picked<E, NS, M> = __Flat<__SelectedColumns<E, NS> & { [K in keyof __RelOf<M> as __On<NS, K> extends true ? K : never]: __Narrow<__RelOf<M>[K], __RelOptsOf<NS, K>, __Hop<M, K>> }>`,
    `type __SelectedColumns<TRow, S> = Pick<TRow, { [K in keyof S & keyof TRow]: S[K] extends __Off ? never : K }[keyof S & keyof TRow]>`,
    ``,
    `/** What \`recursive\` takes: \`true\` is every descendant of the rows \`where\` finds. \`via\` names one self relation, or its foreign key. */`,
    `export type RecursiveArg = boolean | { direction?: 'descendants' | 'ancestors'; nested?: boolean; maxDepth?: number; via?: string }`,
    `// A row of a tree read: its distance from the anchor, the foreign key it was reached by`,
    `// where the walk followed several, and its own branch under \`nested\`. An R not known`,
    `// to walk (absent, \`boolean\`) is the row alone.`,
    `type __TreeRow<TShape, R> = [R] extends [true | object] ? TShape & { _depth: number; _via?: string } & (R extends { nested: true } ? { children: __TreeRow<TShape, R>[] } : {}) : TShape`,
    ``,
    `export interface TableClient<TRow, TCreate, TUpdate, TWhere, TRel = {}, TMove extends string = never, TSys extends string = string, TSysData = {}, _TSudoCreate = {}, TName = never> {`,
    `  findMany<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined, const R extends RecursiveArg | undefined = undefined>(args?: { where?: TWhere; orderBy?: any; limit?: number; offset?: number; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean; recursive?: R }): Promise<__TreeRow<ReadShape<TRow, TRel, I, S, TName>, R>[]>`,
    `  findFirst<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined>(args?: { where?: TWhere; orderBy?: any; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean }): Promise<ReadShape<TRow, TRel, I, S, TName> | null>`,
    `  findUnique<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined>(args: { where: TWhere; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean }): Promise<ReadShape<TRow, TRel, I, S, TName> | null>`,
    `  findFirstOrThrow<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined>(args?: { where?: TWhere; orderBy?: any; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean }): Promise<ReadShape<TRow, TRel, I, S, TName>>`,
    `  findUniqueOrThrow<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined>(args: { where: TWhere; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean }): Promise<ReadShape<TRow, TRel, I, S, TName>>`,
    `  findManyCursor(args?: { where?: TWhere; orderBy?: any; limit?: number; cursor?: string }): Promise<CursorResult<TRow>>`,
    `  /** The cursor of a row already taken, for the ordering it was scanned in; \`null\` where the row lacks a sort key. Throws where the ordering is not total. */`,
    `  cursorFor(row: Partial<TRow> | null | undefined, orderBy: any): string | null`,
    `  count(args?: { where?: TWhere; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean }): Promise<number>`,
    `  create<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | false | undefined = undefined, K extends TSys = never>(args: { data: TCreate & __SystemData<TSysData, K>; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; system?: K[] }): Promise<WriteShape<TRow, TRel, I, S, TName>>`,
    `  /** \`select\` adds \`rows\`: the written rows the caller may read, in insert order; \`count\` stays the number written. */`,
    `  createMany<const S extends SelectArg<TRow, TRel> | undefined = undefined, K extends TSys = never>(args: { data: Array<__BulkCreate<TCreate, TRel> & __SystemData<TSysData, K>>; select?: S & __SelectCheck<S, TRow, TRel, TName>; system?: K[] }): Promise<S extends undefined ? { count: number } : { count: number; rows: ReadShape<TRow, TRel, {}, S, TName>[] }>`,
    `  update<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | false | undefined = undefined, K extends TSys = never>(args: { where: TWhere; data: TUpdate & __SystemData<TSysData, K>; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; system?: K[] }): Promise<WriteShape<TRow, TRel, I, S, TName> | null>`,
    `  updateMany<K extends TSys = never>(args: { where?: TWhere; data: TUpdate & __SystemData<TSysData, K>; system?: K[] }): Promise<{ count: number }>`,
    `  upsert<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | false | undefined = undefined, K extends TSys = never>(args: { where: TWhere; create: TCreate & __SystemData<TSysData, K>; update: TUpdate & __SystemData<TSysData, K>; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; system?: K[] }): Promise<WriteShape<TRow, TRel, I, S, TName>>`,
    `  upsertMany<K extends TSys = never>(args: { data: Array<__BulkCreate<TCreate, TRel> & __SystemData<TSysData, K>>; conflictTarget?: string[]; update?: string[]; system?: K[] }): Promise<{ count: number }>`,
    `  remove(args: { where: TWhere }): Promise<TRow | null>`,
    `  removeMany(args?: { where?: TWhere }): Promise<{ count: number }>`,
    `  restore(args: { where: TWhere }): Promise<{ count: number }>`,
    `  delete(args: { where: TWhere }): Promise<TRow | null>`,
    `  deleteMany(args?: { where?: TWhere }): Promise<{ count: number }>`,
    `  search<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined>(query: string, args?: { where?: TWhere; orderBy?: any; limit?: number; offset?: number; raw?: boolean; prefix?: boolean; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName>; highlight?: __FtsMarks; snippet?: __FtsMarks & { ellipsis?: string; length?: number }; withRank?: boolean; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; asOf?: string | Date; withExpired?: boolean; onlyExpired?: boolean }): Promise<(ReadShape<TRow, TRel, I, S, TName> & __SearchHit)[]>`,
    `  optimizeFts(): Promise<{ optimized: boolean; table: string }>`,
    ``,
    `  // Reads whose shape is not one row or a count. Emitted because an app`,
    `  // calls them: leaving one out types a real call as an error, which is`,
    `  // the failure that makes a generated .d.ts worse than no types at all.`,
    `  findManyAndCount<I extends IncludeArg<TRel> = {}, const S extends SelectArg<TRow, TRel> | undefined = undefined>(args?: { where?: TWhere; orderBy?: any; limit?: number; offset?: number; include?: I; select?: S & __SelectCheck<S, TRow, TRel, TName> }): Promise<{ rows: ReadShape<TRow, TRel, I, S, TName>[]; total: number }>`,
    `  exists(args?: { where?: TWhere }): Promise<boolean>`,
    `  aggregate(args?: Record<string, unknown>): Promise<Record<string, any>>`,
    `  groupBy(args: Record<string, unknown>): Promise<Record<string, any>[]>`,
    `  query(args?: Record<string, unknown>): Promise<any>`,
    `  /** A named move of a @@transitions machine; \`system: true\` makes one declared @system. TMove is never on a model with no machine, so the call is a type error there. */`,
    `  transition(id: TRow | string | number | null, name: TMove, opts?: { system?: boolean; by?: string; where?: TWhere }): Promise<TRow>`,
    `  /** @@transitions — [] on a model that declares none. */`,
    `  transitions(idOrRow: TRow | string | number): Promise<TransitionOption[]>`,
    `  /** @@trail — one row's entries since it was created, oldest first, cut to what the caller may read; [] where they may not read the row. */`,
    `  history(id: string | number): Promise<Array<{ operation: string; model: string; field: string | null; transition?: string | null; recordId: string; before: unknown; after: unknown; actorId?: string | number | null; actorType?: string | null; subjectId?: string | number | null; createdAt: string; [column: string]: unknown }>>`,
    `  /** @@commitment — the rows owing a declared transition by \`by\` (the client's clock unless stated). */`,
    `  due(args?: { by?: Date | string; timeZone?: string; transition?: string; where?: TWhere }): Promise<Array<{ transition: string; id: any; dueAt: string; target: { model: string; accessor: string; transition: string; id: any } }>>`,
    `}`,
    ``,
  )

  // Emitted only where a view is declared, the way FileRef is emitted only
  // where a File column is. A schema with no projection pays nothing for one.
  if (views.length) lines.push(
    `// ── View client interface ────────────────────────────────────────────────────`,
    ``,
    `// A projection reads and does not write. The set removed is litestone's own`,
    `// \`VIEW_REFUSED\` — the list the client refuses by name — so a verb added`,
    `// to one is removed from the other with nothing here to edit.`,
    `export type ViewRefusedVerb =`,
    ...[...VIEW_REFUSED].sort().map(v => `  | '${v}'`),
    ``,
    `export type ViewClient<TRow, TWhere> =`,
    `  Omit<TableClient<TRow, never, never, TWhere>, ViewRefusedVerb>`,
    ``,
  )

  // ── QueryEvent (for onQuery) ──────────────────────────────────────────────────
  lines.push(
    `// ── onQuery event ────────────────────────────────────────────────────────────`,
    ``,
    `export interface QueryEvent {`,
    `  model:     string`,
    `  operation: 'aggregate' | 'count' | 'create' | 'createMany' | 'delete' | 'deleteMany' | 'exists' | 'findFirst' | 'findMany' | 'findManyCursor' | 'findUnique' | 'groupBy' | 'include' | 'include:count' | 'remove' | 'removeMany' | 'restore' | 'search' | 'update' | 'updateMany' | 'upsert' | 'upsertMany'`,
    `  database:  string`,
    `  actorId:   string | number | null`,
    `  system:    boolean`,
    `  sql:       string`,
    `  params:    unknown[]`,
    `  duration:  number`,
    `  rowCount:  number`,
    `  // The call's own arguments. Absent on include/include:count, whose`,
    `  // arguments are the parent read's.`,
    `  args?:     Record<string, unknown>`,
    `}`,
    ``,
    `// ── write event ($tapEvents / onEvent) ───────────────────────────────────────`,
    ``,
    `export interface WriteEvent {`,
    `  event:       'create' | 'update' | 'remove' | 'transition'`,
    `  model:       string`,
    `  operation?:  'create' | 'update' | 'remove'`,
    `  result?:     unknown`,
    `  transition?: string`,
    `  field?:      string`,
    `  from?:       string`,
    `  to?:         string`,
    `  record?:     unknown`,
    `}`,
    ``,
  )

  // ── LitestoneClient interface ────────────────────────────────────────────────
  // Built apart and pushed whole: the system audience's header has to name
  // every member the body declares (below).
  const clientStart = lines.length

  // One entry per model
  for (const model of schema.models) {
    // A machine whose moves are rows (declaredBy) has no names to state here.
    const machines = (model.attributes ?? []).filter(a => a.kind === 'transitions')
    const moves = machines.some(a => a.declaredBy) ? 'string'
      : [...new Set(machines.flatMap(a => Object.keys(a.transitions)))].map(n => `'${n}'`).join(' | ')
    // What a write's `system: [...]` may name: a @system column, a @guarded one
    // the audience can see, a field with declared moves, a key the server
    // assigns, and the gate itself.
    const lifts = [
      ...model.fields.filter(f => f.type.kind !== 'relation' && f.attributes.some(a =>
        a.kind === 'system' || (a.kind === 'guarded' && audience === 'system'))).map(f => f.name),
      ...machines.map(a => a.field),
      ...[callerlessKey(model)].filter(Boolean),
      ...((model.attributes ?? []).some(a => a.kind === 'gate') ? ['@@gate'] : []),
    ]
    const sys = [...new Set(lifts)].map(n => `'${n}'`).join(' | ') || 'never'
    const hasSystemData = model.fields.some(f => f.type.kind !== 'relation' && isSystemField(f))
    // asSystem() has no principal to stamp from, so a create names every
    // `auth()`-stamped column the principal's client leaves optional.
    const tenantCols = model.fields
      .filter(f => f.type.kind !== 'relation' && (isTenantStamp(f) || (isAuthStamp(f) && !f.type.optional)))
      .filter(f => fieldCreateSpec(f, schema, audience, modelNames, model))
      .map(f => `'${f.name}'`)
    const tail = tenantCols.length
      ? `, ${hasSystemData ? `${pascal(model.name)}System` : '{}'}, Required<Pick<${pascal(model.name)}Create, ${tenantCols.join(' | ')}>>`
      : hasSystemData ? `, ${pascal(model.name)}System, {}` : ', {}, {}'
    lines.push(
      `  readonly ${accessor(model.name)}: TableClient<${pascal(model.name)}, ${pascal(model.name)}Create, ${pascal(model.name)}Update, ${pascal(model.name)}Where, ${pascal(model.name)}Relations, ${moves || 'never'}, ${sys}${tail}, '${pascal(model.name)}'>`
    )
  }
  // And one per view. A view is reached exactly as a table is — `db.<name>` —
  // and its accessor IS its declared name, a projection being named like one
  // already. Missing, a real read of a declared report was a type error in the
  // one place a generated .d.ts is supposed to help.
  for (const view of views) {
    lines.push(
      `  readonly ${accessor(view.name)}: ViewClient<${pascal(view.name)}, ${pascal(view.name)}Where>`
    )
  }

  lines.push(
    ``,
    `  // Auth scoping`,
    `  asSystem(): __Sudo<LitestoneClient>`,
    `  $setAuth(user: object | null): LitestoneClient`,
    `  $scopedBy(scope: Record<string, unknown>): LitestoneClient`,
    ``,
    `  // Is this key filterable / sortable? Asked rather than copied — every`,
    `  // flavor of client answers, because it is a fact about the schema.`,
    `  $checkWhere(accessor: string, where: Record<string, unknown>): { key: string; suggestion?: string; allowed?: string[] }[]`,
    `  $checkOrderBy(accessor: string, orderBy: unknown): { key: string; reason: string; suggestion?: string; sortable?: string[]; message?: string }[]`,
    `  // Which columns must never be written down in plain text — asked for the`,
    `  // same reason, by an application keeping a trail of its own.`,
    "  $protectedFields(accessor: string): Record<string, 'guarded' | 'encrypted' | 'hashed'>",
    `  // What the trail writes in place of each field's value — [redacted],`,
    `  // [personal] or [opaque:<digest>].`,
    `  $trailMarks(accessor: string): Record<string, (value: unknown) => string>`,
    ``,
    `  // Transactions`,
    `  $transaction<T>(fn: (tx: LitestoneClient) => Promise<T>): Promise<T>`,
    ``,
    `  // Raw SQL`,
    `  sql(strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>`,
    ``,
    `  // Query tap (temporary capture)`,
    `  $tapQuery(fn: (event: QueryEvent) => void): () => void`,
    ``,
    `  // Write-event tap — onEvent's post-construction half. Many subscribers;`,
    `  // each is an OBSERVER: dispatched after the write's transaction commits,`,
    `  // deferred, and a throw is swallowed rather than failing the write.`,
    `  // At-most-once — a crash between the commit and the dispatch loses the`,
    `  // event with nothing recorded that it was owed, so work that may not be`,
    `  // lost belongs in a durable mechanism and not here (FJS-D247).`,
    `  $tapEvents(fn: (event: WriteEvent) => void): () => void`,
    ``,
    `  // Utilities. The four ops writes run on asSystem() only, and every other`,
    `  // flavor refuses them by name (FJS-D2363).`,
    `  $backup(dest: string, opts?: { vacuum?: boolean }): Promise<{ path: string; size: number }>`,
    `  $attach(path: string, alias: string): this`,
    `  $detach(alias: string): this`,
    `  $rotateKey(newKey: string): Promise<Record<string, { rows: number; fields: number }>>`,
    `  $close(): void`,
    ``,
    `  // Introspection`,
    `  readonly $schema:     Record<string, unknown>`,
    `  readonly $databases:  Record<string, { driver: string; access: string; path: string }>`,
    `  readonly $softDelete: Record<string, boolean>`,
    `  /** Every declared \`@@commitment\` — what a sweep walks, asking \`due()\` of each accessor. */`,
    `  readonly $commitments: Array<{ model: string; accessor: string; transition: string }>`,
    `  readonly $enums:      Record<string, string[]>`,
    `  readonly $cacheSize:  { read: number; write: number }`,
    `  readonly $attached:   string[]`,
    `  readonly $rawDbs:     Record<string, unknown>`,
    `  readonly $walStatus:  Record<string, unknown>`,
    `  /** The instant the backup this database came out of holds, else null. */`,
    `  $backupStamp(): { takenAt: string } | null`,
    `  $clearBackupStamp(): void`,
    `  $ping(): true`,
    `  $schemaGaps(): Promise<{ db: string; model: string; table: string; missing: 'table' | string[] }[]>`,
    `  /** Is a transaction open on this connection right now? */`,
    `  readonly $inTransaction: boolean`,
    `  /** The clock this client reads and writes: the now option, else the wall clock. A deadline is minted from it. */`,
    `  $now(): Date`,
    `}`,
    ``,
  )

  // The system audience's interface is REGISTERED as the client `createClient()`
  // returns (below), so it has to carry everything the package's own client
  // does — a member listed here by hand and missing is a method the server
  // still has and its own code can no longer call (`FJS-2502`: `$retain()`, the
  // scaffold's retention job, and ten more). So it extends the package's
  // interface for every NAMED member it does not redeclare. Named, because the
  // package's carries `[model: string]: unknown` and a plain `Omit` over an
  // index signature keeps the signature and drops every name. The client
  // audience is never registered and stays the list above.
  const body = lines.splice(clientStart)
  const declared = [...new Set(body
    .map(l => /^ {2}(?:readonly\s+)?([$\w]+)\s*[(<:?]/.exec(l)?.[1])
    .filter(Boolean))]
  const header = audience === 'system'
    ? [
        `type __PackageLitestoneClient = import('@frontierjs/litestone').LitestoneClient`,
        `type __NamedKeys<T> = keyof { [K in keyof T as string extends K ? never : number extends K ? never : K]: unknown }`,
        ``,
        `export interface LitestoneClient extends Pick<__PackageLitestoneClient, Exclude<__NamedKeys<__PackageLitestoneClient>,`,
        `  ${declared.map(n => `'${n}'`).join(' | ')}>> {`,
      ]
    : [`export interface LitestoneClient {`]
  lines.push(
    `// ── LitestoneClient ──────────────────────────────────────────────────────────`,
    ``,
    ...header,
    ...body,
  )

  // The server's client is the system audience's: the client audience strips
  // what `createClient()` reads, so registering it would type `db` as a client
  // that lacks the columns it returns.
  if (audience === 'system') {
    lines.push(
      `// ── Register ─────────────────────────────────────────────────────────────────`,
      ``,
      `// The alias is what breaks the name collision — inside the augmentation`,
      `// \`LitestoneClient\` is the package's own, so this one is reached under a`,
      `// second name.`,
      `type GeneratedLitestoneClient = LitestoneClient`,
      ``,
      `declare module '@frontierjs/litestone' {`,
      `  interface Register { client: GeneratedLitestoneClient }`,
      `}`,
      ``,
    )
    // Junction's \`app.db\` and \`$.db\` read this one interface.
    // Named only on request, for the reason the ServiceTypes block gives.
    if (augment === 'junction') {
      lines.push(
        `declare module '@frontierjs/junction' {`,
        `  interface AppDb extends GeneratedLitestoneClient {}`,
        `}`,
        ``,
      )
    }
  }

  // ── createClient ─────────────────────────────────────────────────────────────
  lines.push(
    `// ── createClient ─────────────────────────────────────────────────────────────`,
    ``,
    `export interface CreateClientOptions {`,
    `  /** Path to a .lite schema file */`,
    `  path?:        string`,
    `  /** Inline schema string */`,
    `  schema?:      string`,
    `  /** Pre-parsed result from parseFile() */`,
    `  parsed?:      Record<string, unknown>`,
    `  /** MAIN's path. Overrides a declared \`database main\`; a second declared database keeps its own. */`,
    `  db?:            string`,
    `  /** ':memory:' moves every declared database, jsonl and trail included. */`,
    `  databases?:     string | Record<string, { path?: string }>`,
    `  /** 64 hex characters = 32 bytes. Required for @encrypted / @secret. */`,
    `  encryptionKey?: string`,
    `  computed?:      Record<string, Record<string, (row: unknown, ctx: unknown) => unknown>> | string`,
    `  plugins?:       unknown[]`,
    `  onQuery?:       (event: QueryEvent) => void | Promise<void>`,
    `  onEvent?:       Record<string, (event: unknown, ctx: unknown) => void>`,
    `  onLog?:         (entry: unknown, ctx: unknown) => Record<string, unknown> | void`,
    `  filters?:       Record<string, Record<string, unknown> | ((ctx: unknown) => Record<string, unknown>)>`,
    `  policyDebug?:   boolean | 'verbose'`,
    `  hooks?:         Record<string, unknown>`,
    `  access?:        Record<string, string>`,
    `  readOnly?:      boolean`,
    `  pluralize?:     boolean`,
    `  scopes?:        Record<string, Record<string, unknown>>`,
    `  now?:           () => Date | string`,
    `}`,
    ``,
    `export declare function createClient(`,
    `  options: CreateClientOptions`,
    `): Promise<LitestoneClient>`,
    ``,
  )

  return lines.join('\n')
}

// ─── Field spec helpers ───────────────────────────────────────────────────────
// Each returns { name, tsType, optional, comment } or null (skip field)

function fieldRowSpec(field, schema, audience, modelNames) {
  const { name, type, attributes } = field

  // Always skip relations — virtual
  if (isRelation(field)) return null

  // @guarded / @secret — strip for client audience
  const isGuarded = attributes.some(a => a.kind === 'guarded' || a.kind === 'secret')
  if (isGuarded && audience === 'client') return null

  // @hashed — stripped for EVERY audience, asSystem() included. The row type says
  // what a read returns, and a read of a digest returns nothing.
  if (attributes.some(a => a.kind === 'hashed')) return null

  // @transient — same reason from the other direction: the API accepts it and
  // nothing stores it, so no read ever answers it. It stays in the create and
  // update specs below, which is where a caller sends it.
  if (attributes.some(a => a.kind === 'transient')) return null

  const tsType  = fieldToTs(field, schema, modelNames)
  const _optional = type.optional || isGuarded  // guarded fields may be absent even in system reads

  const commentParts = []
  if (attributes.some(a => a.kind === 'guarded'))  commentParts.push('@guarded')
  if (attributes.some(a => a.kind === 'updatedBy')) commentParts.push('@updatedBy')
  if (attributes.some(a => a.kind === 'createdBy')) commentParts.push('@createdBy')
  if (attributes.some(a => a.kind === 'version'))   commentParts.push('@version')
  if (attributes.some(a => a.kind === 'encrypted')) commentParts.push('@encrypted')
  if (attributes.some(a => a.kind === 'secret'))    commentParts.push('@secret')
  if (attributes.some(a => a.kind === 'computed'))  commentParts.push('@computed')
  if (attributes.some(a => a.kind === 'from'))       commentParts.push('@from')
  if (attributes.some(a => a.kind === 'generated' || a.kind === 'funcCall')) commentParts.push('generated')

  return { name, tsType, optional: type.optional, comment: commentParts.join(' ') || null }
}

// A File column is written as bytes and read as a ref (FJS-D666): typed as the
// ref on a write, a caller's data URL failed to compile and the ref it did
// compile is refused at runtime. A File[] update carries the refs it keeps.
function fileInputTs(field, mode) {
  if (field.type.name !== 'File') return null
  if (!field.type.array) return 'FileInput'
  return mode === 'update' ? '(FileInput | FileRef)[]' : 'FileInput[]'
}

const isSystemField = field => field.attributes.some(a => a.kind === 'system')

// An implicit many-to-many parses as its own kind, and tested by `relation`
// alone it was typed as a column: required on create, `Label[]` on update and
// an array predicate in a where (FJS-4576).
const isRelation = field => field.type.kind === 'relation' || field.type.kind === 'implicitM2M'

// What a where may ask of a relation: a to-many takes some/every/none and a
// to-one is/isNot, each over the target's own Where.
function relationWhereTs(field) {
  const where = `${pascal(field.type.name)}Where`
  return field.type.array
    ? `{ some?: ${where}; every?: ${where}; none?: ${where} }`
    : `{ is?: ${where}; isNot?: ${where} }`
}

// The nested write a create or update may carry through a relation, as
// `nested-writes.js` runs it. The back side of a one-to-one holds no key and
// takes none. A hasMany child's create leaves out the columns that point back
// here, which the write fills from this row.
function relationWriteTs(field, model, schema) {
  const targetModel = schema.models.find(m => m.name === field.type.name)
  if (!targetModel) return null
  const target = pascal(field.type.name)
  const where = `${target}Where`, create = `${target}Create`
  if (field.type.kind === 'implicitM2M') return `__ManyToManyWrite<${where}, ${create}>`
  if (field.type.array) {
    const backKeys = targetModel.fields
      .filter(f => f.type.kind === 'relation' && f.type.name === model.name)
      .flatMap(f => f.attributes.find(a => a.kind === 'relation')?.fields ?? [])
    const child = backKeys.length ? `__OmitEach<${create}, ${[...new Set(backKeys)].map(k => `'${k}'`).join(' | ')}>` : create
    return `__HasManyWrite<${where}, ${child}, ${target}Update>`
  }
  if (field.attributes.some(a => a.kind === 'relation' && a.fields)) return `__BelongsToWrite<${where}, ${create}>`
  return null
}

// The column row tenancy stamps from the claim (`@default(auth().<claim>)`, generated).
// A column `@default(auth().<claim>)`, tenancy's or the schema's own: the write fills it from the principal.
const isAuthStamp = field => field.attributes.some(a => a.kind === 'default' && a.value?.kind === 'call' && a.value.fn === 'auth')

const isTenantStamp = field => field.attributes.some(a => a.kind === 'default' && a.generated === 'tenancy' && a.value?.kind === 'call' && a.value.fn === 'auth')

function fieldCreateSpec(field, schema, audience, modelNames, model) {
  const { name, type, attributes } = field

  if (isRelation(field)) return null

  // Skip computed / generated / derived — db handles these
  if (attributes.some(a => a.kind === 'computed' || a.kind === 'derived' || a.kind === 'generated' || a.kind === 'funcCall' || a.kind === 'from' || (a.kind === 'zoned' && a.sources?.length))) return null

  // Skip @guarded / @secret for client audience
  const isGuarded = attributes.some(a => a.kind === 'guarded' || a.kind === 'secret')
  if (isGuarded && audience === 'client') return null

  // Skip auto-managed timestamps, @updatedBy and @createdBy — all stamped from
  // ctx.auth, and a value in the payload loses to the principal anyway
  if (name === 'createdAt' || name === 'updatedAt' || name === 'deletedAt') return null
  if (attributes.some(a => a.kind === 'updatedBy' || a.kind === 'createdBy')) return null
  // @version is always 1 on create — supplying it is ignored
  if (attributes.some(a => a.kind === 'version')) return null

  const isId      = attributes.some(a => a.kind === 'id')
  const hasDefault = attributes.some(a => a.kind === 'default')

  // A nullable column accepts an explicit null on write, and that is not the
  // same as omitting it: `null` CLEARS, absent leaves the column alone. Typing
  // it `T` only made the documented idiom an error, which an app fixes by
  // casting the client back to any.
  const tsType = (fileInputTs(field, 'create') ?? fieldToTs(field, schema, modelNames, false, true)) + (type.optional ? ' | null' : '')

  // @rank and @sequence are minted on a create that names no value, so the
  // column carries no @default and would otherwise type as required
  const isMinted = attributes.some(a => a.kind === 'rank' || a.kind === 'sequence')

  // The column a File's @digest names is filled from the bytes by the write
  // pass (FJS-D1292); typed required, the documented write that leaves it out
  // does not compile
  const isDigestTarget = model.fields.some(f => f.attributes.some(a => a.kind === 'digest' && a.column === name))

  // Optional in create if: has @default (an `auth()` one included: a principal's
  // client stamps it, and asSystem()'s table clients re-require it, see __Sudo),
  // is nullable, is @id (auto-increment), is minted, is a @digest target, or is
  // an array, whose column defaults to '[]' in ddl.js
  const optional = type.optional || isId || isMinted || isDigestTarget || hasDefault || type.array

  return { name, tsType, optional, comment: null }
}

function fieldUpdateSpec(field, schema, audience, modelNames) {
  const { name, type, attributes } = field

  if (isRelation(field)) return null
  if (attributes.some(a => a.kind === 'computed' || a.kind === 'derived' || a.kind === 'generated' || a.kind === 'funcCall' || a.kind === 'from' || (a.kind === 'zoned' && a.sources?.length))) return null
  if (name === 'createdAt' || name === 'updatedAt' || name === 'deletedAt') return null

  const isGuarded = attributes.some(a => a.kind === 'guarded' || a.kind === 'secret')
  if (isGuarded && audience === 'client') return null

  // Same as create, and it matters more here: clearing a nullable column is
  // only expressible as an explicit null (Invariant 9 — test key presence, not
  // `??`), so without this the one way to clear a field does not typecheck.
  const tsType = (fileInputTs(field, 'update') ?? fieldToTs(field, schema, modelNames, false, true)) + (type.optional ? ' | null' : '')
  return { name, tsType, optional: true, comment: null }
}

function fieldWhereSpec(field, schema, modelNames) {
  const { name, attributes } = field
  if (isRelation(field)) return null

  // @transient has no column, so the client refuses it in a `where` by name —
  // offering it here would make a filter that cannot work compile.
  if (attributes.some(a => a.kind === 'transient')) return null

  const base = fieldToTs(field, schema, modelNames, false, true)
  // Where accepts the scalar value OR a WhereOp object
  const tsType = `${base} | WhereOp<${base}> | null`
  return { name, tsType, optional: true, comment: null }
}

// ─── TypeScript type string for a field ──────────────────────────────────────

/**
 * The per-type shapes of a model whose enum column decides which columns a row
 * holds, or `null` for an ordinary model.
 *
 * A column belongs to a type when its two conditions agree: `@required(where:)`
 * needs it in exactly the rows its `@check` lets it hold a value. Both are
 * CHECKs on the table, so the arm is a fact about every stored row. A pair that
 * disagrees, or half a pair, is right in no arm and stays as the flat type
 * states it. Values owning the same columns share an arm.
 *
 * @returns {string[] | null}
 */
function rowArms(model, schema, audience, modelNames) {
  for (const by of model.fields) {
    const values = schema.enums.find(e => e.name === by.type.name)?.values.map(v => v.name)
    if (!values || by.type.optional || by.type.array || !fieldRowSpec(by, schema, audience, modelNames)) continue

    const owned = []
    for (const field of model.fields) {
      const need = field.attributes.find(a => a.kind === 'required')?.where
      const may  = need && onlyWhen(checkPredicate(field, model, schema), field.name)
      const spec = may && fieldRowSpec(field, schema, audience, modelNames)
      if (!spec) continue
      // Graded with the enum column alone, so a condition reading any other
      // column answers UNKNOWN somewhere and is not one the type decides.
      const at = (node, value) => truth(evaluate(node, { record: { [by.name]: value } }))
      const types = values.filter(v => at(need, v) === true)
      if (!types.length || types.length === values.length) continue
      if (values.some(v => at(need, v) === null || at(may, v) !== at(need, v))) continue
      owned.push({ name: spec.name, types, tsType: fieldToTs(field, schema, modelNames, /* nullable */ false) })
    }
    if (!owned.length) continue

    const arms = new Map()
    for (const v of values) {
      const shape = owned.map(o => o.types.includes(v) ? `${o.name}: ${o.tsType}` : `${o.name}?: null`).join('; ')
      arms.set(shape, [...(arms.get(shape) ?? []), `'${v}'`])
    }
    return [...arms].map(([shape, of]) => `{ ${by.name}: ${of.join(' | ')}; ${shape} }`)
  }
  return null
}

// `input` types a value a caller SENDS: the client turns a Date into its ISO text on a
// write and in a where, so a DateTime takes either there and reads back a string.
function fieldToTs(field, schema, modelNames, nullable = true, input = false) {
  const { type, attributes } = field
  let base

  // Enum types
  if (type.kind === 'enum' || isEnumName(type.name, schema)) {
    base = pascal(type.name)
  } else {
    switch (type.name) {
      // `@big` reads back as digits (a double cannot hold it); a write takes
      // digits or a safe-integer number, so a literal `42` still typechecks.
      case 'Int':  base = attributes.some(a => a.kind === 'big') ? (input ? 'string | number' : 'string') : 'number';  break
      case 'Float':     base = 'number';  break
      case 'String':     base = 'string';  break
      case 'Boolean':  base = 'boolean'; break
      case 'DateTime': base = input ? 'string | Date' : 'string';  break   // ISO-8601 string
      case 'Json': {
        // Json @type(T) → use the type's interface name. Otherwise unknown.
        const typeAttr = attributes.find(a => a.kind === 'type')
        if (typeAttr) {
          base = pascal(typeAttr.name) + (typeAttr.array ? '[]' : '')
        } else {
          base = 'unknown'
        }
        break
      }
      case 'Bytes':     base = 'Uint8Array';  break   // the client returns one; a Buffer method would throw
      case 'File':     base = 'FileRef'; break
      default:
        // Could be a model name (M2M) — use generic
        if (modelNames.includes(type.name)) {
          base = pascal(type.name)
        } else {
          base = 'unknown'
        }
    }
  }

  // @encrypted fields — stored as ciphertext string, returned as string (decrypted by ORM)
  // Keep as string (the ORM handles encrypt/decrypt transparently)

  if (type.array) base = base.includes(' | ') ? `(${base})[]` : `${base}[]`

  if (nullable && type.optional) base = `${base} | null`

  return base
}

function isEnumName(name, schema) {
  return schema.enums.some(e => e.name === name)
}
