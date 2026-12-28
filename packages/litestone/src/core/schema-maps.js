// schema-maps.js — the schema read once, into the maps the client runs on
//
// Every function here is (schema) -> a plain Map/Set/object. No connection, no
// principal, no context: these are what the DECLARATION says, derived once when
// the client is built and identical for every flavor of it. `makeTable` then
// reads them per model, which is why `shape` and `ctx` are separate arguments
// there — this file is where `shape` comes from.
//
// That purity is the property worth keeping. A pass that needs a row, a caller
// or a database is not one of these, and putting one here would make the whole
// set unsafe to memoize at build time.
//
// Three doc blocks in here had drifted away from the function they describe —
// something was inserted between them — so each is reunited with its own pass.

import { isSoftDelete, modelToTableName, isUpdatedAtField, detectM2MPairs, sqlType, columnMapFor, mapExprCols, columnCollation } from './ddl.js'
import { quoteIdent }                                            from './query.js'
import { shiftInstant }                                          from '@frontierjs/toolbelt/predicate'
import { compileDerived, compileFromWhere, checkDerivedType, dependsOnClock, evalDerived } from './policy.js'
import { ID_GENERATORS, GENERATED_DEFAULTS }                       from './ids.js'
import { tenantAdmission }                                         from './tenancy.js'

// ─── Relation keys ────────────────────────────────────────────────────────────

/**
 * How a `@from(Target, …)` on `model` correlates its subquery to the outer row.
 *
 * The ONE owner of that rule: `validate()` rejects an `@from` this cannot
 * resolve, and `buildFromMap()` in client.js builds the subquery from what it
 * returns. They used to be one inline block in the SQL builder guarded by
 * `if (!fkCol) continue  // validation catches this` — validation did not, so a
 * derived field with no relation behind it was silently absent from every row.
 *
 * Returns `{ fkCols, refCols }` — the FK columns on the target table and the
 * columns they reference on `model`, index-aligned — or `null` when no relation
 * joins them. ARRAYS, because a composite key correlated on its first column
 * alone answers a count of every row sharing that column: plausible, real, and
 * an answer to a question nobody asked (`FJS-377`).
 */
export function inferFromFk(model, targetModel, via = null) {
  const idField = model.fields.find(f => f.attributes.some(a => a.kind === 'id'))?.name ?? 'id'

  // Every field on the target whose type is this model and which owns the FK.
  // More than one is not exotic — sender/recipient both point at User, and a
  // self-relational model offers parent and children before an app writes
  // anything unusual. Picking the first silently is the failure this collects
  // for: the count that comes back is plausible and answers the other question.
  const candidates = []
  for (const f of targetModel.fields) {
    if (f.type.name !== model.name) continue
    const rel = f.attributes.find(a => a.kind === 'relation' && a.fields)
    if (!rel) continue
    const fkCols  = Array.isArray(rel.fields) ? rel.fields : [rel.fields]
    // Relations may reference a non-PK @unique column, so read it rather than
    // assuming the primary key.
    const refCols = rel.references
      ? (Array.isArray(rel.references) ? rel.references : [rel.references])
      : [idField]
    candidates.push({ field: f.name, name: rel.name ?? null, fkCols, refCols })
  }

  if (via) {
    // `via` may name the field on the target (`sender`), its FK column
    // (`senderId`), the @relation name, or the field on THIS model (`sent`) —
    // which reaches the target through the relation name they share.
    const own     = model.fields.find(f => f.name === via && f.type.name === targetModel.name)
    const ownName = own?.attributes.find(a => a.kind === 'relation')?.name ?? null
    const hit = candidates.find(c =>
      c.field === via || c.fkCols.includes(via) || (c.name && c.name === via) ||
      (ownName && c.name === ownName))
    return hit
      ? { fkCols: hit.fkCols, refCols: hit.refCols }
      : { unresolvedVia: via, candidates }
  }

  if (candidates.length > 1) return { ambiguous: candidates }
  if (candidates.length === 1) return { fkCols: candidates[0].fkCols, refCols: candidates[0].refCols }

  // Fallback: a column named after the model, e.g. Account → AccountId.
  const fallback = targetModel.fields.find(f => f.name === `${model.name}Id`)
  return fallback ? { fkCols: [fallback.name], refCols: [idField] } : null
}

/**
 * `inferFromFk` widened to the other way two models join: an implicit
 * many-to-many, whose key lives in a join table neither model declares.
 *
 * The ONE owner of which relation an aggregate `@from` reads through —
 * `validate()` and `buildFromMap()` both ask it. Answers `inferFromFk`'s shape,
 * and for a many-to-many adds `through`: `{ joinTable, targetCol, targetKey }`,
 * with `fkCols` naming the join table's column for THIS model rather than a
 * column on the target. A foreign key and a many-to-many between the same two
 * models are ambiguous for the reason two foreign keys are: either answer is a
 * plausible number for the other question.
 */
export function inferFromHop(model, targetModel, schema, via = null) {
  const fk  = inferFromFk(model, targetModel, via)
  const rel = buildRelationMap(schema)[model.name] ?? {}
  const m2m = model.fields
    .filter(f => f.type.kind === 'implicitM2M' && f.type.name === targetModel.name && rel[f.name]?.kind === 'manyToMany')
    .map(f => ({ field: f.name, name: f.attributes.find(a => a.kind === 'relation')?.name ?? null,
                 display: `${model.name}.${f.name}`, edge: rel[f.name] }))
  if (!m2m.length) return fk

  const through = (c) => ({
    fkCols: [c.edge.selfKey], refCols: [c.edge.selfPk],
    through: { joinTable: c.edge.joinTable, targetCol: c.edge.targetKey, targetKey: c.edge.targetPk },
  })
  if (via) {
    const hit = m2m.find(c => c.field === via || (c.name && c.name === via))
    if (hit) return through(hit)
    return fk?.unresolvedVia
      ? { unresolvedVia: via, candidates: [...fk.candidates, ...m2m.map(c => ({ field: c.field, display: c.display }))] }
      : fk
  }
  // A single foreign key is named by its column, which `via` accepts.
  const fkOnes = fk?.ambiguous ?? (fk ? [{ field: fk.fkCols[0] }] : [])
  const all    = [...fkOnes, ...m2m]
  return all.length > 1 ? { ambiguous: all } : through(m2m[0])
}

/**
 * How a to-one `@from(rel, column)` reaches the row it reads: the relation
 * field on `model`, the model it points at, the FK fields on `model` and the
 * fields they reference on that model, index-aligned.
 *
 * The ONE owner, as `inferFromFk` is for the aggregate forms: `validate()`
 * refuses what this cannot resolve and `buildFromMap()` builds from what it
 * returns. Answers `{ error }` rather than throwing so each caller words it
 * with its own prefix.
 */
export function inferToOneFrom(model, schema, attr) {
  const relField = model.fields.find(f => f.name === attr.rel)
  if (!relField)
    return { error: `'${attr.rel}' is not a field on '${model.name}'. The first argument names a to-one relation field here; to read DOWN a relation, name the model: @from(Model, count: true)` }
  const rel = relField.attributes.find(a => a.kind === 'relation' && a.fields)
  if (relField.type.array || !rel)
    return { error: `'${attr.rel}' is not a to-one relation holding its own key. The first argument names a field such as 'state WorkflowState @relation(fields: [stateId], references: [id])'` }
  const targetModel = schema.models.find(m => m.name === relField.type.name)
  if (!targetModel) return { error: `'${attr.rel}' points at unknown model '${relField.type.name}'` }
  const idField = targetModel.fields.find(f => f.attributes.some(a => a.kind === 'id'))?.name ?? 'id'
  const fkFields  = Array.isArray(rel.fields) ? rel.fields : [rel.fields]
  const refFields = rel.references
    ? (Array.isArray(rel.references) ? rel.references : [rel.references])
    : [idField]
  return { relField, targetModel, fkFields, refFields }
}

// ─── Schema analysis ──────────────────────────────────────────────────────────


// ─── Auto-ID map ──────────────────────────────────────────────────────────────
// Detects @id fields with @default(uuid()), @default(ulid()), @default(cuid())
// or @default(nanoid()). When the id field is missing from create data, the
// client generates it. The generators themselves are core/ids.js — the jsonl
// driver fills the same defaults and cannot import this file.

export function buildAutoIdMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const isId  = field.attributes.find(a => a.kind === 'id')
      const def   = field.attributes.find(a => a.kind === 'default')
      if (!isId || !def || def.value?.kind !== 'call') continue
      const fn = def.value.fn
      if (ID_GENERATORS[fn]) {
        map[model.name] = { field: field.name, generate: ID_GENERATORS[fn] }
      }
    }
  }
  return map
}

// ─── Generated-default map ────────────────────────────────────────────────────
// { modelName: [{ field, generate }] } — the same generators for a field that is
// NOT the id.
//
// `uuid()` is absent on purpose: it is the one kind ddl.js can express as a SQL
// DEFAULT, so SQLite fills it. The other three emit no DDL default, so a
// required column declaring one could not be inserted at all — the insert
// reached SQLite with the column missing and failed NOT NULL (FJS-423).
//
// `now()` IS here, and it is the exception that proves the rule: ddl.js can
// express it and does, and the column DEFAULT stays as the floor for a raw
// INSERT. What it cannot do is read the client's clock, so a create that omits
// the column is stamped here instead — otherwise a frozen clock stamps a fresh
// row with today (`FJS-531`). `@updatedAt` is stamped for the same reason and
// is a THIRD mechanism: on create it is neither the trigger nor a `@default`,
// it is an implied column DEFAULT that ddl.js writes from the attribute.
//
// Key PRESENCE decides, not `== null`: a stated null is a caller asking for
// null, which is what a SQL DEFAULT does too, so a nullable `@default(cuid())`
// answers the same as a nullable `@default(uuid())` either way. The id path
// above differs on purpose — an id is never legitimately null.
export function buildGeneratedDefaultMap(schema, now) {
  const map = {}
  for (const model of schema.models) {
    const entries = []
    for (const field of model.fields) {
      if (field.attributes.some(a => a.kind === 'id')) continue
      // The stamp columns, by the same rule ddl.js uses — the ATTRIBUTE, or the
      // name `updatedAt` on a DateTime. Reading only the attribute would leave a
      // column named for the job unstamped now that no trigger covers it.
      if (isUpdatedAtField(field)) {
        entries.push({ field: field.name, generate: () => nowISO(now), clock: true })
        continue
      }
      const def = field.attributes.find(a => a.kind === 'default')
      if (def?.value?.kind !== 'call') continue
      const clock = def.value.fn === 'now'
      const shift = def.value.shift
      const generate = clock
        ? () => shift ? shiftInstant(nowISO(now), shift) : nowISO(now)
        : GENERATED_DEFAULTS[def.value.fn]
      if (generate) entries.push(clock ? { field: field.name, generate, clock } : { field: field.name, generate })
    }
    if (entries.length) map[model.name] = entries
  }
  return map
}

// ─── Literal default map ─────────────────────────────────────────────────────
// { modelName: [{ field, value }] }
// For fields with @default(<literal>) — a string, number, boolean or enum value.
// SQLite writes these from the DDL's DEFAULT, so the engine never puts them in
// the payload; this map exists for the one reader that runs BEFORE the INSERT
// and must see the row as it will land: a create policy. Graded on the bare
// payload, `channel Channel @default(email)` under
// `@@allow(create, channel == 'email')` refuses every create that leaves the
// column at its default, which is every create a form makes without showing it.
// Json is left out: its default is text the column parses, and a policy over a
// Json value is not one this can answer by substitution.

export function buildLiteralDefaultMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      if (field.type?.name === 'Json') continue
      const def = field.attributes.find(a => a.kind === 'default')
      const kind = def?.value?.kind
      if (kind !== 'string' && kind !== 'number' && kind !== 'boolean' && kind !== 'enum') continue
      if (!map[model.name]) map[model.name] = []
      map[model.name].push({ field: field.name, value: def.value.value })
    }
  }
  return map
}

// ─── Auth default map ────────────────────────────────────────────────────────
// { modelName: [{ field, authField, fillsNull }] }
// For fields with @default(auth().someField) — value stamped from ctx.auth at create time.
// These are runtime-only; no SQL DEFAULT expression is emitted in DDL.
// `fillsNull` marks the claim column row tenancy generates: the tenancy create
// deny passes a null column, so a null left standing there is a row in no
// tenant. A declared default is beaten by an explicit null like any default.

export function buildAuthDefaultMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const def = field.attributes.find(a => a.kind === 'default')
      if (def?.value?.kind !== 'call' || def.value.fn !== 'auth') continue
      if (!map[model.name]) map[model.name] = []
      const fillsNull = def.generated === 'tenancy'
      map[model.name].push({
        field: field.name, authField: def.value.field, fillsNull,
        ...(fillsNull ? { admission: tenantAdmission(def.value.field) } : {}),
      })
    }
  }
  return map
}

// ─── Self-relation map ────────────────────────────────────────────────────────
// { modelName: [{ relationField, fkField, referencedField }] }
// Detects self-referential relations for recursive CTE queries.
// e.g. categories.children → parentId → id

export function buildSelfRelationMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const selfRels = []
    for (const field of model.fields) {
      if (field.type.kind !== 'relation') continue
      if (field.type.name !== model.name) continue
      const rel = field.attributes.find(a => a.kind === 'relation' && a.fields)
      if (!rel) continue  // hasMany side — skip, we want the belongsTo (FK) side
      const { foreignKeys, referencedKeys } = relationKeys(rel, model)
      // A tree walk follows one column. A composite self-relation is not one
      // here, and a recursive read over it is refused by name (`FJS-2790`).
      if (foreignKeys.length > 1) continue
      selfRels.push({
        relationField:   field.name,
        fkField:         foreignKeys[0],
        referencedField: referencedKeys[0],
      })
    }
    if (selfRels.length) map[model.name] = selfRels
  }
  return map
}

// ─── @default(fieldName) — field reference defaults ──────────────────────────
// { modelName: [{ field, sourceField }] }
// On create, if `field` is absent from data, copy value from `sourceField`.
// Applied BEFORE @slug and other transforms so @default(title) @slug works.

export function buildFieldRefDefaultMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const fieldNames = new Set(model.fields.map(f => f.name))
    for (const field of model.fields) {
      const def = field.attributes.find(a => a.kind === 'default')
      if (def?.value?.kind !== 'fieldRef' || def.value.through) continue
      const sourceField = def.value.field
      if (!fieldNames.has(sourceField)) continue
      if (!map[model.name]) map[model.name] = []
      map[model.name].push({ field: field.name, sourceField })
    }
  }
  return map
}

// ─── @default(relation.column) — one-hop defaults ────────────────────────────
// { modelName: [{ field, relation, target, foreignKeys, references, sourceField }] }
// On create, if `field` is absent, read the parent the row names through the
// caller's own accessor and copy `sourceField`. Async, unlike a sibling copy,
// so it has its own applier (`write-data.js` applyPathDefaults).

export function buildPathDefaultMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const def = field.attributes.find(a => a.kind === 'default')
      if (def?.value?.kind !== 'fieldRef' || !def.value.through) continue
      const relField = model.fields.find(f => f.name === def.value.through)
      const rel      = relField?.attributes.find(a => a.kind === 'relation' && a.fields?.length)
      if (!rel) continue
      if (!map[model.name]) map[model.name] = []
      map[model.name].push({
        field:       field.name,
        relation:    relField.name,
        target:      relField.type.name,
        foreignKeys: [...rel.fields],
        references:  [...(rel.references ?? ['id'])],
        sourceField: def.value.field,
      })
    }
  }
  return map
}

// ─── @updatedBy map ───────────────────────────────────────────────────────────
// { modelName: [{ field, authField }] }
// @updatedBy          → stamps ctx.auth.id on every update
// @updatedBy(auth().field) → stamps ctx.auth[field] on every update
// Skipped silently if ctx.auth is null.

export function buildUpdatedByMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const attr = field.attributes.find(a => a.kind === 'updatedBy')
      if (!attr) continue
      if (!map[model.name]) map[model.name] = []
      map[model.name].push({ field: field.name, authField: attr.authField ?? 'id' })
    }
  }
  return map
}

// ─── @version map ─────────────────────────────────────────────────────────────
// { modelName: fieldName } — at most one per model, enforced in the parser.

// ─── @monotonic columns ───────────────────────────────────────────────────────
// [{ field, direction: 'up' | 'down' }] for one model (`FJS-D1291`).

export function monotonicFields(model) {
  const out = []
  for (const f of model?.fields ?? []) {
    const a = f.attributes.find(x => x.kind === 'monotonic')
    if (a) out.push({ field: f.name, direction: a.direction ?? 'up' })
  }
  return out
}

// ─── @history columns ─────────────────────────────────────────────────────────
// `@history(into: Slug)` (`FJS-D1294`): the target is an ordinary model with
// ONE belongsTo back to the owner and one @id/@unique field of the column's
// type to hold the value. Read here once for the parser's refusal and the
// client's append, so the two cannot name a different column.

/** @returns {{ target: string, value: string, fk: string, key: string } | { error: string }} */
export function resolveHistory(models, model, field, attr) {
  const target = models.find(m => m.name === attr.into)
  if (!target) return { error: `names no model — '${attr.into}' is not declared` }
  const back = target.fields.filter(f => f.type.name === model.name && !f.type.array
    && f.attributes.some(a => a.kind === 'relation' && a.fields))
  if (back.length !== 1)
    return { error: `needs '${target.name}' to hold exactly one @relation(fields: …) back to '${model.name}', and it holds ${back.length}` }
  const rel = back[0].attributes.find(a => a.kind === 'relation' && a.fields)
  if (rel.fields.length !== 1)
    return { error: `needs '${target.name}'s relation back to '${model.name}' to be one column, not ${rel.fields.length}` }
  const keyed = target.fields.filter(f => f.type.name === field.type.name && !f.type.array
    && !rel.fields.includes(f.name) && f.attributes.some(a => a.kind === 'id' || a.kind === 'unique'))
  if (keyed.length !== 1)
    return { error: `needs '${target.name}' to hold one ${field.type.name} field marked @id or @unique for the value, and it holds ${keyed.length}` }
  return { target: target.name, value: keyed[0].name, fk: rel.fields[0], key: rel.references?.[0] ?? 'id' }
}

// [{ field, target, value, fk, key }] for one model; the parser has refused a broken one.
export function historyFields(models, model) {
  const out = []
  for (const f of model?.fields ?? []) {
    const a = f.attributes.find(x => x.kind === 'history')
    if (!a) continue
    const got = resolveHistory(models, model, f, a)
    if (!('error' in got)) out.push({ field: f.name, ...got })
  }
  return out
}

export function buildVersionMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const field = model.fields.find(f => f.attributes.some(a => a.kind === 'version'))
    if (field) map[model.name] = field.name
  }
  return map
}

/**
 * What each model declares about a collision — `@@sync`'s argument, by model.
 *
 * Only the write path reads it, and only for the policies that do something to
 * a HELD write; a model that declares nothing is absent, which is what
 * `FJS-D298`'s no-default means at runtime.
 */
export function buildSyncMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const sync = model.attributes.find(a => a.kind === 'sync')
    if (sync) map[model.name] = sync.policy
  }
  return map
}

// ─── @createdBy map ───────────────────────────────────────────────────────────
// { modelName: [{ field, authField }] }
// @createdBy               → stamps ctx.auth.id on create
// @createdBy(auth().field) → stamps ctx.auth[field] on create
//
// A STAMP, not a default — unlike @default(auth().id) the principal wins over a
// caller-supplied value, so an authenticated caller cannot forge authorship by
// putting the column in the payload. Skipped entirely when ctx.auth is null,
// which is what lets asSystem() seeders and backfills carry authorship in.

export function buildCreatedByMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const attr = field.attributes.find(a => a.kind === 'createdBy')
      if (!attr) continue
      if (!map[model.name]) map[model.name] = []
      map[model.name].push({ field: field.name, authField: attr.authField ?? 'id' })
    }
  }
  return map
}
// { modelName: [{ field, scope }] }
// field: the field that gets the auto-incremented value
// scope: the fields whose values define the partition (e.g. [accountId])
//
// Example: quoteNumber @sequence(scope: accountId)
//   → { quotes: [{ field: 'quoteNumber', scope: ['accountId'] }] }

export function buildSequenceMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const seqs = []
    for (const field of model.fields) {
      const attr = field.attributes.find(a => a.kind === 'sequence')
      if (attr) seqs.push({ field: field.name, scope: attr.scope })
    }
    if (seqs.length) map[model.name] = seqs
  }
  return map
}
// ─── @rank ─────────────────────────────────────────────────────────────────────
// { Model: [{ field, scope: [col, …] }] } — `scope` is field names, the order
// the declaration gave them.
export function buildRankMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const ranks = []
    for (const field of model.fields) {
      const attr = field.attributes.find(a => a.kind === 'rank')
      if (attr) ranks.push({ field: field.name, scope: [...attr.scope] })
    }
    if (ranks.length) map[model.name] = ranks
  }
  return map
}

// ─── Does this schema declare anything raw SQL would bypass? ─────────────────
//
// FJS-005. `sql` goes straight to the read connection: no @@gate, no @@allow,
// no @guarded, no @scoped, no @@softDelete. For a deliberate escape hatch that
// is defensible. What was not defensible is that it was the SAME function on
// every proxy — `db.$setAuth(user).sql` closed over the user and never read it,
// so a caller who had done everything right got every row in the table.
//
// Measured on one model with @@allow + @guarded + @@softDelete:
//
//   $setAuth({id:1}).invoice.findMany()   → 1 row,  ssn absent
//   $setAuth({id:1}).sql`SELECT * ...`    → 3 rows, ssn in plaintext, incl.
//                                            another owner's and a deleted one
//
// The unscoped client is the wider gap, not the narrower one: an unauthenticated
// `db.invoice.findMany()` returns **0** rows, because the policy evaluates with
// auth() == null and matches nothing, while `db.sql` returns all 3. So this is
// not "the scoped proxy drops its scope" — it is that `sql` ignores the schema
// on every path and the ORM never does.
//
// The rule: when a schema declares access rules, raw SQL is available through
// asSystem() only. Coarse on purpose — deciding per statement means parsing the
// statement, and a hand-written SQL validator that is subtly wrong grants a
// FALSE guarantee, which is worse than an honest raw hatch. (SQLite's own
// authorizer would be the right mechanism; bun:sqlite does not expose it.)
//
// Scoped raw SQL as a real capability — a per-identity view set — is designed in
// IDEAS/scoped-sql.md and deliberately not built: it is a feature, this is the
// defect, and the consumer that made it urgent does not exist yet.

/** Model-level attributes the ORM enforces and raw SQL does not. */
const ACCESS_MODEL_ATTRS = new Set(['gate', 'allow', 'deny'])

/**
 * Field-level ones. `@omit` and `@@softDelete` are deliberately NOT here: they
 * shape what a read returns rather than who may read it, and refusing raw SQL
 * for a soft-delete column would fire on most schemas for a lifecycle rule
 * rather than an access one.
 */
const ACCESS_FIELD_ATTRS = new Set(['guarded', 'encrypted', 'secret', 'fieldAllow', 'scoped', 'system'])

export function schemaDeclaresAccessRules(schema) {
  for (const model of schema.models ?? []) {
    if ((model.attributes ?? []).some(a => ACCESS_MODEL_ATTRS.has(a.kind))) return true
    for (const field of model.fields ?? [])
      if ((field.attributes ?? []).some(a => ACCESS_FIELD_ATTRS.has(a.kind))) return true
  }
  return false
}
// ─── Field policy map ─────────────────────────────────────────────────────────
// Per model, per field:
//   omit:      'lists' | 'all' | null
//   guarded:   true | false             — DECLARED @guarded/@secret only
//   encrypted: { deterministic: bool } | null
//   hashed:    bool
//   personal:  { category: string | null } | null   — @personal (FJS-D657)
//   opaque:    bool                                 — @opaque (FJS-D1157)
//   redacted:  bool                                 — @redacted (FJS-D1288)
//
// An entry that carries only `personal`, `opaque` or `redacted` shapes no read: they decide
// what the audit trail keeps and what a filter or sort may do, never who sees
// the column.
// `shapesRead` is the question a read path asks before taking the slow path.
//
// `guarded` is a system-context lock in BOTH directions: the read strips it and
// writeData refuses it. That is why @encrypted no longer sets it. @encrypted
// hides a value from a non-system reader too — applyFieldPolicyTo tests it on
// its own branch — but the caller who supplies a secret is routinely not the
// system, and folding it in here made every @encrypted column system-write-only.

export function buildFieldPolicyMap(schema) {
  const map = {}
  for (const model of schema.models) {
    map[model.name] = {}
    for (const field of model.fields) {
      const omitAttr      = field.attributes.find(a => a.kind === 'omit')
      const guardedAttr   = field.attributes.find(a => a.kind === 'guarded')
      const encryptedAttr = field.attributes.find(a => a.kind === 'encrypted')
      const hashedAttr    = field.attributes.find(a => a.kind === 'hashed')
      const systemAttr    = field.attributes.find(a => a.kind === 'system')
      const immutableAttr = field.attributes.find(a => a.kind === 'immutable')
      const vectorAttr    = field.attributes.find(a => a.kind === 'vector')
      const personalAttr  = field.attributes.find(a => a.kind === 'personal')
      const opaqueAttr    = field.attributes.find(a => a.kind === 'opaque')
      const redactedAttr  = field.attributes.find(a => a.kind === 'redacted')
      const fieldAllows   = field.attributes.filter(a => a.kind === 'fieldAllow')

      if (!omitAttr && !guardedAttr && !encryptedAttr && !hashedAttr && !systemAttr && !immutableAttr && !vectorAttr && !personalAttr && !opaqueAttr && !redactedAttr && !fieldAllows.length) continue

      // Build per-op allow expression lists: { read: [expr,...], write: [expr,...] }
      const allow = fieldAllows.length ? { read: [], write: [] } : null
      for (const fa of fieldAllows) {
        if (fa.operations.includes('read'))  allow.read.push(fa.expr)
        if (fa.operations.includes('write')) allow.write.push(fa.expr)
      }

      map[model.name][field.name] = {
        // `@vector` is `@omit(all)` by declaration (`FJS-D328`) — four bytes a
        // dimension is 6 kB on a 1536-dimension column, so twenty rows of a
        // list carry 123 kB nobody asked for, and the failure is a slow screen
        // that gets attributed to anything but the schema. The DECLARATION
        // already knows the size class, so this restates nothing; naming the
        // field in `select` is how you get it, which is `@omit(all)`'s own
        // contract and needs no second mechanism.
        omit:      omitAttr?.level ?? (vectorAttr ? 'all' : null),
        // Carried so a message can name the attribute the schema actually
        // wrote. `@omit(all)` and `@vector` produce one behavior and are two
        // different sentences to a reader looking for the word in their file.
        vector:    vectorAttr ? { dim: vectorAttr.dim } : null,
        guarded:   !!guardedAttr,
        encrypted: encryptedAttr ? { deterministic: encryptedAttr.deterministic ?? false } : null,
        // @hashed is not a flavor of encrypted — no ciphertext, no decrypt, and it
        // strips from asSystem() too, which no other protection does.
        hashed:    !!hashedAttr,
        personal:  personalAttr ? { category: personalAttr.category ?? null } : null,
        opaque:    !!opaqueAttr,
        redacted:  !!redactedAttr,
        // @system — readable by anyone, writable only by the system. The
        // orthogonal sibling of @guarded, which locks both directions.
        system:    !!systemAttr,
        // @immutable — written once, at create. Unlike every other entry here
        // it is not about WHO is asking, which is why the write path tests it
        // outside the `!ctx.isSystem` guard the others share.
        immutable: !!immutableAttr && !immutableAttr.after,
        // `@immutable(after: <move>)` — frozen by the machine's state rather
        // than by create or the seal, so the write path guards it in the WHERE.
        immutableAfter: immutableAttr?.after ?? null,
        allow,    // null if no @allow on this field
        // Whether the DECLARED type is Json. Captured here, beside the other
        // per-field facts, because the encrypt/decrypt steps both need it and
        // neither has the schema in scope. Without it `@encrypted` on a Json
        // field silently destroyed the value: encryptField does
        // String(plaintext), an object stringifies to '[object Object]', and
        // what got encrypted was a faithful ciphertext of that — unrecoverable,
        // with nothing thrown.
        json:      field.type?.name === 'Json',
      }
    }
  }
  return map
}

/**
 * One model's field policy, for a caller holding the model and not the client.
 * The AST tools ask this rather than listing protection attributes themselves,
 * so a new protection lands in one place.
 */
const _policyOf = new WeakMap()
export function fieldPolicyOf(model) {
  let p = _policyOf.get(model)
  if (!p) {
    const fields = (model.fields ?? []).map(f => f.attributes ? f : { ...f, attributes: [] })
    p = buildFieldPolicyMap({ models: [{ ...model, fields }] })[model.name] ?? {}
    _policyOf.set(model, p)
  }
  return p
}

/**
 * Whether a column's value is protected: hidden from a non-system reader and
 * kept out of the audit trail, a default extract and a redacted copy. @personal
 * is not — a reader the gate admits sees it.
 */
export function isProtected(p) {
  return !!(p && (p.encrypted || p.guarded || p.hashed))
}

/** Whether one model's field policy holds an entry that is more than a trail mark. */
export function shapesRead(fieldPolicy) {
  for (const name in fieldPolicy) {
    const { personal, opaque, redacted, json, ...rest } = fieldPolicy[name]
    if (Object.values(rest).some(v => v)) return true
  }
  return false
}

// ─── Secret map ───────────────────────────────────────────────────────────────
// Tracks @secret fields for key rotation.  Only fields with rotate:true
// are re-encrypted when db.$rotateKey(newKey) is called.

export function buildSecretMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const field of model.fields) {
      const secretAttr = field.attributes.find(a => a.kind === 'secret')
      if (!secretAttr) continue
      if (!map[model.name]) map[model.name] = {}
      map[model.name][field.name] = { rotate: secretAttr.rotate !== false }
    }
  }
  return map
}

export function buildJsonMap(schema) {  const map = {}
  for (const model of schema.models) {
    map[model.name] = new Set(
      // Include Json fields, array fields and a single File — all stored as JSON
      // text. A File left out came back as that text from every read that does not
      // resolve it, where a File[] item beside it was an object (FJS-2422).
      // Exclude @edge fields — they live on a join/side table, not the host row.
      model.fields.filter(f => (f.type.name === 'Json' || f.type.name === 'File' || f.type.array) && !f.attributes.find(a => a.kind === 'edge')).map(f => f.name)
    )
  }
  return map
}

export function buildGeneratedMap(schema) {
  const map = {}
  for (const model of schema.models) {
    map[model.name] = new Set(
      model.fields
        .filter(f => f.attributes.find(a => a.kind === 'generated' || a.kind === 'funcCall'))
        .map(f => f.name)
    )
  }
  return map
}

// ─── @from map ───────────────────────────────────────────────────────────────
// { modelName: { fieldName: { subquerySql, subquerySqlAliased, subquerySqlFor, isObject } } }
// subquerySql: the correlated subquery string to inject into SELECT
// isObject: true for last/first (returns JSON-encoded row), false for scalars
//
// FK inference lives in the parser as inferFromFk() — the same call validate()
// makes, so a schema that parses always produces a subquery here.
//
// TWO variants of every subquery, because the correlation names the outer table
// and a relation orderBy aliases that table to `t`. With one variant the query
// either dropped the field silently or died on `no such column: <table>.<pk>`,
// depending on whether the caller had named the field in `select`.

// ─── @derived rides this map ─────────────────────────────────────────────────
//
// A derived field is the same KIND of thing as an `@from`: a virtual column
// carried in the SELECT, filterable and sortable through the same
// `_fromExprMap`, stripped from writes by the same `stripVirtual`. So it is
// built into the same map rather than beside it — which is the whole reason it
// reaches all six SELECT-building sites, the WHERE substitution and the ORDER BY
// without any new plumbing. A seventh site that forgot it would be silent, the
// way a forgotten `@from` is.
//
// It carries no parameters: the expression is compiled once at startup, and
// `now()` becomes a marker on SQLite's clock, which SQLite fixes for the
// duration of a statement. A client given `{ now }` has the marker swapped for
// that instant by `clockedDb`. That keeps `subquerySql` a static string.
//
// One that names an @from splices that field's subquery and inherits its
// rules (`FJS-D1364`): `through` puts the models it reads under the gate,
// `aggModels` under `policiedAggregates`, `needs` brings its inputs into a
// `select`, and `recompute` answers it again once an aggregate it read has been
// recounted under the caller's row policy.
// The models whose read policy decides an entry's value: an aggregate's target,
// or every target a @derived over an @from reads.
/** @param {any} def @returns {string[]} */
export function aggModelsOf(def) {
  return def?.aggRef ? [def.aggRef.model] : def?.aggModels ?? []
}

function addDerivedField(map, model, schema, field, pluralize) {
  const attr = field.attributes.find(a => a.kind === 'derived')
  const own  = map[model.name] ??= {}
  const fromNames = new Set()
  const fromOf = (name) => {
    const entry = own[name]
    if (!entry) return { why: `'${name}' is @from and has no subquery` }
    if (entry.rowRef) return { why: `'${name}' is @from(…, first/last) — a row of another model, not a value. ` +
                                    `Bring the column on with @from(${name}, <column>) or count it` }
    if (entry.derivedFrom) return { why: `'${name}' reads a @derived over an @from — one derived field cannot read another yet` }
    fromNames.add(name)
    return entry.subquerySqlFor('%SELF%')
  }
  checkDerivedType(model, schema, field, attr.expr)
  const sql  = `(${compileDerived(model, field.name, attr.expr, fromOf)})`
  const self = quoteIdent(modelToTableName(model, pluralize))
  const reads = [...fromNames].map(n => own[n])
  const named = []
  ;(function walk(n) {
    if (!n || typeof n !== 'object') return
    if (n.type === 'field') named.push(n.name)
    for (const k of ['left', 'right', 'expr', 'cond', 'then', 'else']) walk(n[k])
  })(attr.expr)
  own[field.name] = {
    target:             null,
    through:            [...new Set(reads.flatMap(e => [e.target, ...(e.through ?? [])]).filter(Boolean))],
    subquerySql:        sql.replaceAll('%SELF%', self),
    subquerySqlAliased: sql.replaceAll('%SELF%', 't'),
    subquerySqlFor:     alias => sql.replaceAll('%SELF%', alias),
    isObject: false,
    isBool:   field.type?.name === 'Boolean',
    derived:  true,
    clock:    dependsOnClock(attr.expr),
    ...(fromNames.size && {
      derivedFrom: [...fromNames],
      aggModels:   [...new Set(reads.map(e => e.aggRef?.model).filter(Boolean))],
      needs:       [...new Set(named)],
      recompute:   (row, now) => evalDerived(model, attr.expr, row, now),
    }),
  }
}

export function buildFromMap(schema, pluralize = false) {
  const map = {}
  for (const model of schema.models) {
    const fromFields = model.fields.filter(f => f.attributes.find(a => a.kind === 'from')?.op !== 'column' &&
                                                 f.attributes.find(a => a.kind === 'from'))
    if (!fromFields.length) continue
    map[model.name] ??= {}

    // Outer table — model.name is PascalCase, SQL uses the derived table name.
    const selfTable = modelToTableName(model, pluralize)

    for (const field of fromFields) {
      const attr = field.attributes.find(a => a.kind === 'from')
      const { target, op, opValue, where, orderBy, via, withDeleted, withTemplates } = attr

      const targetModel = schema.models.find(m => m.name === target)
      if (!targetModel) continue
      const targetTable = modelToTableName(targetModel, pluralize)

      // FK column on the target table + the column it references on THIS model.
      const fk = inferFromHop(model, targetModel, schema, via)
      // Unreachable for a validated schema — validate() refuses an @from with
      // no relation behind it, an ambiguous one, and a via naming nothing.
      if (!fk || fk.ambiguous || fk.unresolvedVia) continue
      const { fkCols, refCols, through } = fk
      // `fkCols` and `refCols` stay FIELDS in the entry, since a row is matched by
      // them; the SQL below reads their columns.
      const tCols = columnMapFor(targetModel)
      const sCols = columnMapFor(model)
      const tCol  = (f) => quoteIdent(tCols[f] ?? f)
      const sCol  = (f) => quoteIdent(sCols[f] ?? f)
      const _idField = model.fields.find(f => f.attributes.some(a => a.kind === 'id'))?.name ?? 'id'

      // The target model's own defaults apply, the same ones a direct read or an
      // include gets. Without this a @from counted rows the app had deleted, and
      // every schema had to repeat `where: "deletedAt IS NULL"` by hand — which
      // is a default nobody remembers to write on the second model.
      const targetSoftDelete = !!targetModel.attributes.find(a => a.kind === 'softDelete')
      const targetHtField    = targetModel.attributes.find(a => a.kind === 'hasTemplates')?.field ?? null

      // `%SELF%` is substituted per variant below — it is the only part of the
      // subquery that has to know what the outer table is called in this query.
      //
      // The target is aliased because a self-referential @from correlates a
      // table to itself: unaliased, `"task"."id"` inside the subquery binds to
      // the subquery's OWN task, so `@from(Task, count: true)` counted rows
      // whose FK equalled their own id — none — and answered 0 for every row.
      // Aliased once here rather than only when the names collide: a rule that
      // holds conditionally is a rule with two implementations.
      //
      // Every @from subquery uses the SAME alias, and that is safe only while a
      // correlation names `%SELF%` — the outer table, or `t` under a relation
      // orderBy — and never `_from`. Two subqueries side by side are separate
      // scopes; one nested in another shadows the name harmlessly because the
      // inner never has to reach the outer's alias. Correlate via `_from` and
      // this becomes a silent wrong answer again.
      // Every key column, AND-joined. A composite correlated on its first
      // column alone is a count of every row sharing that column — 8, 8, 7
      // where the truth was 3, 5, 7, measured, and nothing to say so.
      // Through a join table the target holds no key to the parent: its own key
      // is looked up in the pairs the parent owns. A pair is unique, so the IN
      // counts each target row once.
      const whereParts = through
        ? [`_from.${tCol(through.targetKey)} IN (SELECT ${quoteIdent(through.targetCol)} ` +
           `FROM ${quoteIdent(through.joinTable)} WHERE ${quoteIdent(fkCols[0])} = %SELF%.${sCol(refCols[0])})`]
        : fkCols.map((c, i) => `_from.${tCol(c)} = %SELF%.${sCol(refCols[i])}`)
      if (targetSoftDelete && !withDeleted)   whereParts.push(`_from.${tCol('deletedAt')} IS NULL`)
      if (targetHtField    && !withTemplates) whereParts.push(`_from.${tCol(targetHtField)} = 0`)
      const { sql: whereSql = null, self = [] } = where
        ? compileFromWhere(targetModel, `${model.name}.${field.name}: @from(${target}, where: …)`, where, schema, model)
        : {}
      if (whereSql) whereParts.push(`(${whereSql})`)
      const whereClause = whereParts.join(' AND ')

      let subquerySql, isObject = false, rowRef = null, aggRef = null
      // The parts every re-run under the caller's row policy shares — see
      // resolveFromRowRefs. `%T%` rather than the `_from` alias, because a
      // policy compiles `check(parent)` against the table's own name and an
      // alias puts it out of scope.
      const extra = [
        ...(targetSoftDelete && !withDeleted ? [`%T%.${tCol('deletedAt')} IS NULL`] : []),
        ...(targetHtField    && !withTemplates ? [`%T%.${tCol(targetHtField)} = 0`] : []),
        ...(whereSql ? [`(${whereSql})`] : []),
      ]
      // A `this.col` in the where: is `%SELF%."col"`, and a re-run has no outer
      // table to name — it reads the column off the parent by the key it binds.
      const parent = self.length ? { table: selfTable, refCols: refCols.map(r => sCols[r] ?? r) } : null

      switch (op) {
        case 'last':
        case 'first': {
          // Resolve the row's ID here and fetch the row itself through a real
          // read of the target (resolveFromRowRefs). Encoding it as a
          // json_object of the target's columns meant this was the one @from
          // shape that returned a row without read() ever seeing it: the
          // target's @computed and @from fields were absent and its @guarded,
          // @omit and @encrypted ones were present, in plaintext or ciphertext.
          // Those protections live in read(), and hand-built JSON never reaches
          // it. Same shape as the recursive walk: ids in SQL, rows through the
          // ordinary path.
          const targetPk = targetModel.fields.find(f => f.attributes.some(a => a.kind === 'id'))?.name ?? 'id'
          // Ordering is over the TARGET, so the default is the target's own id
          // column — `idField` here is the declaring model's, which is the same
          // name often enough to hide the difference.
          const orderField = orderBy ?? targetPk
          const dir = op === 'last' ? 'DESC' : 'ASC'
          subquerySql = `(SELECT _from.${tCol(targetPk)} FROM "${targetTable}" AS _from WHERE ${whereClause} ORDER BY _from.${tCol(orderField)} ${dir} LIMIT 1)`
          // Everything the pick needs, so it can be REDONE under the caller's
          // row policy — see resolveFromRowRefs.
          rowRef = { model: targetModel.name, pk: targetPk, fkCols, refCols, orderField, dir, extra, parent }
          break
        }
        case 'count':
          subquerySql = `(SELECT COUNT(*) FROM "${targetTable}" AS _from WHERE ${whereClause})`
          break
        case 'sum':
          subquerySql = `(SELECT COALESCE(SUM(_from.${tCol(opValue)}), 0) FROM "${targetTable}" AS _from WHERE ${whereClause})`
          break
        case 'avg':
        case 'max':
        case 'min':
          subquerySql = `(SELECT ${op.toUpperCase()}(_from.${tCol(opValue)}) FROM "${targetTable}" AS _from WHERE ${whereClause})`
          break
        case 'exists':
          subquerySql = `(SELECT EXISTS(SELECT 1 FROM "${targetTable}" AS _from WHERE ${whereClause}))`
          break
      }
      // An aggregate counts every row that EXISTS, since a policy binds auth per
      // request and this string is built once. So it is recomputed under the
      // caller's policy after the read (resolveFromRowRefs), and naming it in a
      // `where` or an `orderBy` — which run this string — is refused while the
      // target has a policy for the caller (guardArgs).
      if (op !== 'first' && op !== 'last')
        aggRef = { model: targetModel.name, fkCols, refCols, op, opValue, extra, through, parent }
      // The target columns the value reads, so a write moving none of them
      // leaves it as it was (`fromColumns`). A picked row is read whole and a
      // join table's pair is written on another model: neither narrows.
      const whereFields = []
      ;(function walk(n) {
        if (!n || typeof n !== 'object') return
        if (Array.isArray(n)) { n.forEach(walk); return }
        if (n.type === 'field') whereFields.push(n.name)
        for (const v of Object.values(n)) walk(v)
      })(where)
      const reads = aggRef && !through ? [...new Set([
        ...fkCols,
        ...(op !== 'count' && op !== 'exists' && typeof opValue === 'string' ? [opValue] : []),
        ...(targetSoftDelete && !withDeleted ? ['deletedAt'] : []),
        ...(targetHtField && !withTemplates ? [targetHtField] : []),
        ...whereFields,
      ])] : null

      map[model.name][field.name] = {
        // The model whose rows the value is read off. Its read gate is the one
        // a caller must clear to see the value at all (gatedFromFields).
        target:             targetModel.name,
        subquerySql:        subquerySql.replaceAll('%SELF%', `"${selfTable}"`),
        subquerySqlAliased: subquerySql.replaceAll('%SELF%', 't'),
        // A relation filter names the model under whatever alias its depth gave it.
        subquerySqlFor:     alias => subquerySql.replaceAll('%SELF%', alias),
        isObject,
        isBool: op === 'exists',
        rowRef,
        aggRef,
        reads,
        keys: refCols,
        // The declaring row's columns a `this.col` reads, which a policy's JS
        // half binds beside the key.
        self,
      }
    }
  }
  // After every aggregate entry exists. A to-one column may read a parent's
  // aggregate or @derived and a @derived may read this row's @from, so each is
  // built once what it names is: built in source order, a name not built yet
  // read as a plain column -- a string constant to SQLite.
  let pending = []
  for (const model of schema.models) for (const field of model.fields) {
    if (field.attributes.find(a => a.kind === 'from')?.op === 'column') pending.push({ model, field, toOne: true })
    else if (field.attributes.some(a => a.kind === 'derived'))          pending.push({ model, field, toOne: false })
  }
  const virtual = (m, name) => m?.fields.find(f => f.name === name)?.attributes
    .some(a => a.kind === 'derived' || a.kind === 'from') ?? false
  const ready = ({ model, field, toOne }) => {
    if (toOne) {
      const hop = inferToOneFrom(model, schema, field.attributes.find(a => a.kind === 'from'))
      const name = field.attributes.find(a => a.kind === 'from').opValue
      return hop.error || !virtual(hop.targetModel, name) || !!map[hop.targetModel.name]?.[name]
    }
    const waits = []
    ;(function walk(n) {
      if (!n || typeof n !== 'object') return
      if (n.type === 'field' && model.fields.find(f => f.name === n.name)?.attributes.find(a => a.kind === 'from')?.op === 'column')
        waits.push(n.name)
      for (const k of ['left', 'right', 'expr', 'cond', 'then', 'else']) walk(n[k])
    })(field.attributes.find(a => a.kind === 'derived').expr)
    return waits.every(name => map[model.name]?.[name])
  }
  while (pending.length) {
    const next = pending.filter(p => {
      if (!ready(p)) return true
      if (p.toOne) addToOneFromField(map, p.model, schema, p.field, pluralize)
      else addDerivedField(map, p.model, schema, p.field, pluralize)
      return false
    })
    if (next.length === pending.length)
      throw new Error(`${next.map(p => `${p.model.name}.${p.field.name}`).join(', ')}: each reads another ` +
        `through @from or @derived, round in a circle, so none of them has a value to start from`)
    pending = next
  }
  return map
}

// ─── @from(rel, column) ───────────────────────────────────────────────────────
// A column of the parent row a to-one relation points at, as a correlated
// scalar subquery -- the SQL a policy's `rel.column` path builds (`FJS-D911`).
//
// The parent row is aliased `_to`, never `_from`: a target column that is
// itself an aggregate carries its own `_from` subquery correlated to the row it
// is read off, and one alias on both levels binds that correlation to the
// inner table, so every count comes back 0.
//
// `aggRef` is the same half an aggregate has -- the value recomputed under the
// caller's row policy on the parent after the read, and the reason a where or
// an orderBy naming it is refused while that policy applies. `valueSql` is the
// column (or the parent's own derived/aggregate expression) with `%T%` for the
// parent's table.
function addToOneFromField(map, model, schema, field, pluralize) {
  const attr = field.attributes.find(a => a.kind === 'from')
  const hop = inferToOneFrom(model, schema, attr)
  if (hop.error) return                         // validate() named it
  const { targetModel, fkFields, refFields } = hop
  const tCols = columnMapFor(targetModel)
  const sCols = columnMapFor(model)
  const t     = (f) => tCols[f] ?? f
  const selfTable   = modelToTableName(model, pluralize)
  const targetTable = modelToTableName(targetModel, pluralize)
  const inner = map[targetModel.name]?.[attr.opValue]
  // Its recount re-reads the parent's value and not the @from beneath it, so
  // the rows that @from counts would go uncounted under the caller's policy.
  if (inner?.derivedFrom) throw new Error(
    `${model.name}.${field.name}: @from(${attr.rel ?? targetModel.name}, ${attr.opValue}) reads a @derived over an ` +
    `@from on ${targetModel.name}. Bring that @from on instead and derive on this side`)
  const value = inner ? inner.subquerySqlFor('_to') : `_to.${quoteIdent(t(attr.opValue))}`
  const where = refFields.map((r, i) =>
    `_to.${quoteIdent(t(r))} = %SELF%.${quoteIdent(sCols[fkFields[i]] ?? fkFields[i])}`).join(' AND ')
  const sql   = `(SELECT ${value} FROM ${quoteIdent(targetTable)} AS _to WHERE ${where})`
  map[model.name] ??= {}
  map[model.name][field.name] = {
    target:             targetModel.name,
    // The models whose rows the value is counted off beyond the parent, for
    // the read gate.
    through:            inner?.target ? [inner.target] : [],
    subquerySql:        sql.replaceAll('%SELF%', quoteIdent(selfTable)),
    subquerySqlAliased: sql.replaceAll('%SELF%', 't'),
    subquerySqlFor:     alias => sql.replaceAll('%SELF%', alias),
    isObject:           false,
    isBool:             field.type?.name === 'Boolean',
    rowRef:             null,
    aggRef: {
      model:   targetModel.name,
      fkCols:  refFields,
      refCols: fkFields,
      op:      'column',
      isBool:  field.type?.name === 'Boolean',
      opValue: attr.opValue,
      valueSql: inner ? inner.subquerySqlFor('%T%') : `%T%.${quoteIdent(t(attr.opValue))}`,
      // The parent's own aggregate counts rows the caller's policy on THEIR
      // model may hide, which this recompute does not apply.
      reads:   inner?.aggRef?.model ?? null,
      extra:   [],
    },
  }
}

// ─── Relation cardinality ─────────────────────────────────────────────────────
//
// `lines OrderLine[] @minItems(1) @maxItems(50)` — how many children a parent
// must and may have. The words already mean *count of this collection* on a
// Json array and enforce there; this is the same question asked of the
// collection that is a relation.
//
// Two indexes out of one declaration, because both ends of the relation can
// move the count: writing a PARENT can create one that is empty, and writing a
// CHILD can take an existing parent below its minimum or above its maximum.
//
// The count a bound is graded against is the one a READ would answer — a
// soft-deleted line is not a line, and a template is not an order — or a
// @@softDelete model could never reach its minimum again after a `delete`
// that the app considers reversible.
export function buildCardinalityMap(schema, pluralize = false) {
  const byParent = {}          // parent model  -> [rule], graded at commit
  const byChild  = {}          // child model   -> [rule], writes that dirty a parent

  for (const model of schema.models) {
    for (const field of model.fields) {
      if (field.type?.kind !== 'relation' || field.type.array !== true) continue
      const min = field.attributes.find(a => a.kind === 'minItems')?.value ?? null
      const max = field.attributes.find(a => a.kind === 'maxItems')?.value ?? null
      if (min == null && max == null) continue

      const child = schema.models.find(m => m.name === field.type.name)
      if (!child) continue                       // validate() already named it
      // The relation's own NAME is the `via`: two list fields pointing at one
      // model are ambiguous without it, and answering that with `continue`
      // would drop the declaration silently — which is the failure the whole
      // feature exists to stop. The parser refuses the genuinely uncountable
      // shapes, so reaching one here means the schema was built rather than
      // parsed.
      const via = field.attributes.find(a => a.kind === 'relation')?.name ?? null
      const fk  = inferFromFk(model, child, via)
      if (!fk || fk.ambiguous || fk.unresolvedVia) continue

      // `inferFromFk` answers FIELD names — `@relation(fields: [orderId])` is a
      // field list — so the SQL half translates through the child's own map or
      // a `@map` sends the COUNT at a column that is not there. A missed
      // identifier in a WHERE is silent: SQLite reads an unknown `"ident"` as a
      // string literal, so the count would be 0 for every parent and every
      // minimum would refuse (`FJS-761`).
      const childCols  = columnMapFor(child)
      const parentCols = columnMapFor(model)
      const col = (map, f) => map[f] ?? f

      const softDelete = isSoftDelete(child)
      const htField    = child.attributes.find(a => a.kind === 'hasTemplates')?.field ?? null
      const filters    = []
      if (softDelete) filters.push(`"${col(childCols, 'deletedAt')}" IS NULL`)
      if (htField)    filters.push(`"${col(childCols, htField)}" = 0`)

      const rule = {
        parent:      model.name,
        field:       field.name,
        child:       child.name,
        childTable:  modelToTableName(child, pluralize),
        parentTable: modelToTableName(model, pluralize),
        fkFields:    fk.fkCols,
        refFields:   fk.refCols,
        fkColumns:   fk.fkCols.map(f => col(childCols, f)),
        refColumns:  fk.refCols.map(f => col(parentCols, f)),
        min, max, filters,
      }
      ;(byParent[model.name] ??= []).push(rule)
      ;(byChild[child.name]  ??= []).push(rule)
    }
  }

  // `requiresChildren` is what keeps the single-row create fast path intact for
  // everybody else (`FJS-1106`): a create of one of these models with no nested
  // children can never satisfy its minimum, so it is refused before the INSERT
  // with no COUNT and no transaction, and a create that DOES carry children has
  // already left that path. `fkColumns` is the same trick for the update fast
  // path — only an update naming one of these columns can move a row between
  // two parents.
  const requiresChildren = {}
  for (const [name, rules] of Object.entries(byParent)) {
    const needs = rules.filter(r => r.min > 0)
    if (needs.length) requiresChildren[name] = needs
  }
  const fkColumns = {}
  for (const [name, rules] of Object.entries(byChild))
    fkColumns[name] = new Set(rules.flatMap(r => r.fkFields))

  // `@@rate` is the same count with the key on the row itself rather than on
  // a parent, and a window (`FJS-D2295`), so it is graded by the same ledger.
  // A soft-deleted comment still counts toward its author's quota: deleting
  // the flood must not reopen the window it filled.
  const byRate = {}
  for (const model of schema.models) {
    const cols = columnMapFor(model)
    const col  = f => cols[f] ?? f
    const htField = model.attributes.find(a => a.kind === 'hasTemplates')?.field ?? null
    for (const attr of model.attributes) {
      if (attr.kind !== 'rate') continue
      // `per: days(account.gap)` and `max: slot.cap` — the parent the written
      // row names holds the number, read at the grade (`FJS-D1119`, `FJS-D2295`).
      const readFrom = path => {
        const hop = inferToOneFrom(model, schema, { rel: path[0] })
        if (hop.error) return undefined                           // validate() already named it
        const pcols = columnMapFor(hop.targetModel)
        const pcol  = f => pcols[f] ?? f
        return {
          fkFields:   hop.fkFields,
          table:      modelToTableName(hop.targetModel, pluralize),
          refColumns: hop.refFields.map(pcol),
          column:     pcol(path[1]),
        }
      }
      const perFrom = attr.perPath ? readFrom(attr.perPath) : null
      const maxFrom = attr.maxPath ? readFrom(attr.maxPath) : null
      if (perFrom === undefined || maxFrom === undefined) continue
      const filters = htField ? [`${quoteIdent(col(htField))} = 0`] : []
      // `where:` — a row outside it is not one the limit counts: a waitlisted
      // Signup does not take a confirmed place.
      if (attr.whereSql) filters.push(`(${mapExprCols(attr.whereSql, cols)})`)
      ;(byRate[model.name] ??= []).push({
        model:      model.name,
        table:      modelToTableName(model, pluralize),
        keyFields:  attr.key,
        keyColumns: attr.key.map(col),
        max:        attr.maxPath ? null : attr.max,
        per:        attr.per,
        perFrom,
        maxFrom,
        // The parents a note carries, in this order: the window's, then the limit's.
        viaFields:  [...(perFrom?.fkFields ?? []), ...(maxFrom?.fkFields ?? [])],
        viaColumns: [...(perFrom?.fkFields ?? []), ...(maxFrom?.fkFields ?? [])].map(col),
        whereFields: attr.whereFields ?? [],
        atColumn:   attr.at ? col(attr.at) : null,
        filters,
      })
    }
  }

  return { byParent, byChild, requiresChildren, fkColumns, byRate,
           any: Object.keys(byParent).length > 0 || Object.keys(byRate).length > 0 }
}

// ─── Exclusion scopes ─────────────────────────────────────────────────────────
//
// `scope person(employeeId, …)` + `@@exclude(person, range: [a, b])` on each member
// (`FJS-D474`). Indexed both ways because a write on ONE member is graded
// against EVERY member: a Shift written for a person is checked against that
// person's leave, which is the pair a per-model rule would never compare.
//
// The rows a member contributes are the ones a read would answer, for the
// reason the cardinality map gives: a soft-deleted shift is not a shift, and a
// template is not one either. Its own `where:` narrows them further.
//
// A range end may be a to-one `@from(rel, column)` — a roster's Assignment
// reading its Shift's time (`FJS-D989`). The grade reads it through the
// relation's key, and the PARENT gets a reverse edge: a write to the Shift's
// time names no Assignment, yet moves every one under it, so it notes the keys
// those children hold. An Assignment with no Shift row holds no time; read as
// two nulls it would be *always, and still going*, and overlap everything.
export function buildExclusionMap(schema, pluralize = false) {
  const byModel  = {}          // member model -> [scope name], writes that dirty a key
  const byParent = {}          // parent model -> [edge], writes to a range a member @froms
  const scopes   = {}          // scope name   -> { name, fields, members: [member] }

  const declared = new Map((schema.scopes ?? []).map(s => [s.name, s]))
  for (const model of schema.models) {
    for (const attr of model.attributes) {
      if (attr.kind !== 'exclude') continue
      const scope = declared.get(attr.scope)
      if (!scope) continue                       // validate() already named it
      const cols = columnMapFor(model)
      const col  = (f) => cols[f] ?? f
      const field = (n) => model.fields.find(f => f.name === n)
      const idField = model.fields.find(f => f.attributes.some(a => a.kind === 'id'))?.name ?? null

      const htField = model.attributes.find(a => a.kind === 'hasTemplates')?.field ?? null
      const filters = []
      if (isSoftDelete(model)) filters.push(`"${col('deletedAt')}" IS NULL`)
      if (htField)             filters.push(`"${col(htField)}" = 0`)
      // `where:` — a row outside it holds no time (`FJS-1569`).
      if (attr.whereSql)       filters.push(`(${mapExprCols(attr.whereSql, cols)})`)

      const table = modelToTableName(model, pluralize)
      const hops  = new Map()        // rel -> { parent, table, pairs, fields }
      // A key may be read through the relation too (`FJS-D2443`): a roster's day
      // is the Shift's, and an Assignment holding a copy of it goes stale on the
      // Shift's next move.
      const through = (n) => {
        const from = field(n)?.attributes.find(a => a.kind === 'from' && a.op === 'column')
        const hop  = from ? inferToOneFrom(model, schema, from) : null
        if (!hop || hop.error) return null                   // validate() already named an error
        const pcols = columnMapFor(hop.targetModel)
        const pcol  = (f) => pcols[f] ?? f
        const ptable = modelToTableName(hop.targetModel, pluralize)
        const pairs  = hop.fkFields.map((f, i) => [col(f), pcol(hop.refFields[i])])
        const on     = pairs.map(([c, r]) => `_to.${quoteIdent(r)} = ${quoteIdent(table)}.${quoteIdent(c)}`).join(' AND ')
        // A soft-deleted or template parent is not a parent: its children hold no
        // time, and the write that stamps or clears either regrades them.
        const pht   = hop.targetModel.attributes.find(a => a.kind === 'hasTemplates')?.field ?? null
        const live  = []
        if (isSoftDelete(hop.targetModel)) live.push('deletedAt')
        if (pht)                           live.push(pht)
        const h = hops.get(from.rel) ?? {
          parent: hop.targetModel.name, table: ptable, pairs, on, fkFields: hop.fkFields, refFields: hop.refFields,
          fields: [...live],
          filters: [
            ...(live.includes('deletedAt') ? [`_to.${quoteIdent(pcol('deletedAt'))} IS NULL`] : []),
            ...(pht ? [`_to.${quoteIdent(pcol(pht))} = 0`] : []),
          ],
        }
        h.fields.push(from.opValue)
        hops.set(from.rel, h)
        return { sql: `(SELECT _to.${quoteIdent(pcol(from.opValue))} FROM ${quoteIdent(ptable)} _to WHERE ${on})`,
                 fkFields: hop.fkFields, fkColumns: hop.fkFields.map(col),
                 live: `EXISTS (SELECT 1 FROM ${quoteIdent(h.table)} _to WHERE ${[h.on, ...h.filters].join(' AND ')})` }
      }
      const reads    = attr.range.map(n => through(n)?.sql ?? quoteIdent(col(n)))
      const keyHops  = scope.fields.map(n => through(n))
      const keyReads = scope.fields.map((n, i) => keyHops[i]?.sql ?? quoteIdent(col(n)))
      for (const h of hops.values()) filters.push(`EXISTS (SELECT 1 FROM ${quoteIdent(h.table)} _to WHERE ${[h.on, ...h.filters].join(' AND ')})`)

      const s = (scopes[scope.name] ??= { name: scope.name, fields: scope.fields, members: [] })
      s.members.push({
        model:      model.name,
        table,
        keyFields:  scope.fields,
        keyColumns: scope.fields.map(col),
        // What the grade matches a key on: the column, or the parent's column
        // through the relation, read against the member table unaliased.
        keyReads,
        // Per key field, the FK a written row resolves it by, or null.
        keyHops:    keyHops.map(k => k && { fkFields: k.fkFields, fkColumns: k.fkColumns, sql: k.sql, live: k.live }),
        idColumn:   idField ? col(idField) : null,
        range:      attr.range,
        reads,
        kinds:      attr.range.map(n => rangePointKind(field(n))),
        // A write naming one of these can move a row INTO the predicate — a
        // cancelled shift restored — so it notes the key like a range end does.
        whereFields: attr.whereFields ?? [],
        // The key of a relation a range end is read through: an Assignment
        // moved to another Shift takes that Shift's time.
        viaFields:  [...hops.values()].flatMap(h => h.fkFields),
        filters,
      })
      ;(byModel[model.name] ??= []).push(scope.name)
      for (const h of hops.values())
        (byParent[h.parent] ??= []).push({
          scope:      scope.name,
          member:     model.name,
          table,
          keyFields:  scope.fields,
          keyColumns: scope.fields.map(col),
          keyReads,
          fields:     h.fields,
          // [member FK column, parent column], index-aligned with refFields.
          pairs:      h.pairs,
          refFields:  h.refFields,
        })
    }
  }
  return { byModel, byParent, scopes, any: Object.keys(byModel).length > 0 }
}

// What one end of a range is as a POINT: a number, an instant, or a day. Two
// members may differ — a DateTime shift against a `@date` leave request is the
// case the ruling was asked for — so the grade compares points, never text.
export function rangePointKind(field) {
  if (!field) return null
  const t = field.type?.name
  if (t === 'Int' || t === 'Float') return 'number'
  if (t === 'DateTime') return 'instant'
  if (t === 'String' && field.attributes.some(a => a.kind === 'datetime')) return 'instant'
  if (t === 'String' && field.attributes.some(a => a.kind === 'date'))     return 'day'
  if (t === 'String' && field.attributes.some(a => a.kind === 'time'))     return 'clock'
  return null
}

export function buildComputedSet(schema) {
  const map = {}
  for (const model of schema.models) {
    map[model.name] = new Set(
      model.fields.filter(f => f.attributes.find(a => a.kind === 'computed')).map(f => f.name)
    )
  }
  return map
}


// ─── Big map ──────────────────────────────────────────────────────────────────
// { modelName: Set<fieldName> } — the columns declared `@big`, whose values use
// the whole 64 bits and therefore cross as decimal STRINGS rather than as JS
// numbers (`FJS-643`).
//
// Two readers and they need different keys. The row read is per MODEL, like
// every other shape pass. The statement side is per TABLE: `safeIntegers` is a
// property of a prepared statement, so what has to be decided is *does this SQL
// touch a wide table*, and the SQL carries the table name.
export function buildBigMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const wide = model.fields.filter(f => f.attributes.some(a => a.kind === 'big')).map(f => f.name)
    if (wide.length) map[model.name] = new Set(wide)
  }
  return map
}

// ─── Affinity map ─────────────────────────────────────────────────────────────
// { modelName: { fieldName: 'NUMERIC' | 'TEXT' | 'BLOB' } }
//
// Which affinity SQLite applies to the OTHER operand when this column is
// compared. The JS policy evaluator needs it to answer a comparison the way the
// WHERE does, and `$readAs` runs it once per broadcast cohort — a scan of the
// model list there is 188 string compares per operand on the scale fixture.
//
// Derived through `sqlType`, so it cannot drift from the column the DDL emits.
export function buildAffinityMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const cols = {}
    for (const f of model.fields) {
      if (!f.type) continue
      const t = sqlType(f.type)
      cols[f.name] = t === 'INTEGER' || t === 'REAL' ? 'NUMERIC' : t === 'BLOB' ? 'BLOB' : 'TEXT'
    }
    map[model.name] = cols
  }
  return map
}

// { modelName: { fieldName: 'nocase' | 'rtrim' } } — only the columns that
// declare `@collate`. The WHERE compares under it, so the JS policy half has to
// (`FJS-4816`).
export function buildCollationMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const cols = {}
    for (const f of model.fields) {
      const c = columnCollation(f)
      if (c) cols[f.name] = c
    }
    map[model.name] = cols
  }
  return map
}

export function buildBoolMap(schema) {
  const map = {}
  for (const model of schema.models) {
    map[model.name] = new Set(
      model.fields.filter(f => f.type.name === 'Boolean').map(f => f.name)
    )
  }
  return map
}


// ─── Filter kind map ──────────────────────────────────────────────────────────
// { modelName: Map<fieldName, 'array' | 'json' | 'file' | 'boolean' | 'number' | 'any'> }
//
// What a column HOLDS — the fact `buildWhere` cannot read off the operand, and
// which three of its questions need. Whether a bare array means `IN` or `hasSome`
// (`{ id: [1,2] }` and `{ tags: ['x','y'] }` are the same shape and different
// SQL), and whether a string operator can ask this column anything at all: a
// serialization answers about its own punctuation and a Boolean is 0/1, so both
// answer plausibly and wrongly rather than failing (`FJS-210`). And whether a
// long IN list may cast its values, which a column with no affinity may not.
//
// Anything absent is a plain scalar. A DateTime (`instant`) or `@date` (`day`)
// is ISO text a string operator asks a real question of; the kind is there so a
// comparison against a string that is not ISO is refused (FJS-3583).
export function buildFilterKindMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const kinds = new Map()
    for (const f of model.fields) {
      if (f.type.kind === 'relation' || f.type.kind === 'implicitM2M') continue
      if (f.type.array)                   kinds.set(f.name, 'array')
      else if (f.type.name === 'Json')    kinds.set(f.name, 'json')
      else if (f.type.name === 'File')    kinds.set(f.name, 'file')
      else if (f.type.name === 'Boolean') kinds.set(f.name, 'boolean')
      else if (f.type.name === 'Int' || f.type.name === 'Float') kinds.set(f.name, 'number')
      else if (f.type.name === 'DateTime') kinds.set(f.name, 'instant')
      else if (f.attributes?.some(a => a.kind === 'date')) kinds.set(f.name, 'day')
      // Only the synthesized trail model declares one.
      else if (f.type.name === 'Any')     kinds.set(f.name, 'any')
    }
    map[model.name] = kinds
  }
  return map
}


// ─── Enum map ─────────────────────────────────────────────────────────────────
// { modelName: { fieldName: Set<string> } }
// Used for friendly validation before writes hit SQLite's CHECK constraint.

// ─── Transition map ───────────────────────────────────────────────────────────
// { modelName: { fieldName: { enumName, transitions: { name: { from, to, gate } } } } }
//
// Reads @@transitions model attributes only. The `enum X { transitions { ... } }`
// shorthand was already desugared into those attributes by resolveTransitions()
// in the parser, so there is exactly one representation to enforce against.

export function buildTransitionMap(schema) {
  const map = {}
  for (const model of schema.models) {
    for (const attr of model.attributes ?? []) {
      if (attr.kind !== 'transitions') continue
      const field = model.fields.find(f => f.name === attr.field)
      if (!map[model.name]) map[model.name] = {}
      map[model.name][attr.field] = {
        enumName:    field?.type?.name ?? null,
        // A boolean column is stored 1/0 and the write payload is coerced the
        // same way, while the declared states are real booleans — so both sides
        // of every comparison below need normalizing or nothing ever matches.
        isBoolean:   field?.type?.name === 'Boolean',
        // Where a row may start: the column's @default and nothing else
        // (`FJS-D470`). The parser refuses a machine without one, so null here
        // is a schema that never validated.
        entry:       field?.attributes?.find(a => a.kind === 'default')?.value?.value ?? null,
        transitions: attr.transitions,
        lastMover:   attr.lastMover ?? null,
        // A machine whose moves are rows (`FJS-D365`): read per write from the
        // declaring model, scoped by the column both models carry.
        declaredBy:  attr.declaredBy ?? null,
        scope:       attr.scope ?? null,
      }
    }
  }
  return map
}

export function buildEnumMap(schema) {
  const enumValues = {}
  for (const e of schema.enums) {
    enumValues[e.name] = new Set(e.values.map(v => v.name))
  }
  const map = {}
  for (const model of schema.models) {
    map[model.name] = {}
    for (const field of model.fields) {
      if (field.type.kind === 'enum' && enumValues[field.type.name]) {
        map[model.name][field.name] = {
          values:   enumValues[field.type.name],
          enumName: field.type.name,
          optional: field.type.optional,
          array:    !!field.type.array,
        }
      }
    }
  }
  return map
}


// ─── Soft delete cascade map ──────────────────────────────────────────────────
// { modelName: boolean } — true if the model declares @@softDelete(cascade)

export function buildSoftDeleteCascadeMap(schema) {
  const map = {}
  for (const model of schema.models) {
    map[model.name] = !!model.attributes.find(a => a.kind === 'softDelete' && a.cascade)
  }
  return map
}

// Walk the hasMany edges of the relation graph (`shapes[m].relations`) to collect all child tables
// that also have soft delete. Returns an array of
// { childModel, childTable, parentModel, parentTable, foreignKeys, referencedKeys, hardDelete }
// in BFS order.
//
// `shapes` is keyed by PascalCase model name (e.g. "User"), and rel.targetModel
// is also PascalCase, so the BFS traverses model names. SQL table names are derived
// on the way out via modelToTable, which converts the PascalCase model to its
// snake_case (or plural) SQL name.
//
// The result is a list of EDGES, one per relation, and a model can be the
// child of several of them: a self-relation (Page → Page) and a child two
// parents share are both edges into a model already reached. Skipping those
// left every page under a trashed page live (`FJS-1723`). Each model is
// expanded once, so a cycle terminates here; following an edge back into the
// rows it reached is the walker's job — `walkCascade` in client.js.
export function getCascadeTargets(modelName, shapes, modelToTable) {
  const targets  = []
  const expanded = new Set([modelName])
  const queue    = [modelName]

  while (queue.length) {
    const parent = queue.shift()
    for (const [_relName, rel] of Object.entries(shapes[parent].relations)) {
      if (rel.kind !== 'hasMany') continue
      const child = rel.targetModel
      // @keep is the opt-out: these children stay live when the parent goes,
      // and so does everything below them through this relation — a kept child
      // is not a door into a subtree, it is a statement that the subtree is not
      // the parent's.
      if (rel.keep) continue
      // @hardDelete children are always included regardless of their own softDelete setting.
      // Non-hardDelete children must also be a soft-delete table to cascade.
      if (!rel.hardDelete && !shapes[child].softDelete) continue
      targets.push({
        childModel:    child,
        childTable:    modelToTable(child),
        parentModel:   parent,
        parentTable:   modelToTable(parent),
        foreignKeys:    rel.foreignKeys,
        referencedKeys: rel.referencedKeys,
        hardDelete:    rel.hardDelete ?? false,
      })
      // Only recurse into soft-delete children — hard-delete children are terminal
      if (!rel.hardDelete && !expanded.has(child)) { expanded.add(child); queue.push(child) }
    }
  }

  return targets
}

// Every model a DELETE of `from` takes rows of through `onDelete: Cascade`, as
// model → the path to it. The runtime refusal and the schema advisor both read
// this and `softCascadeReach`, so what is warned about is what is refused
// (`FJS-D1281`).
export function cascadeReach(from, shapes) {
  const reach = new Map()
  const queue = [[from, [from]]]
  while (queue.length) {
    const [parent, path] = queue.shift()
    for (const rel of Object.values(shapes[parent].relations)) {
      const child = rel.targetModel
      if (rel.kind !== 'hasMany' || rel.onDelete !== 'Cascade' || child === from || reach.has(child)) continue
      reach.set(child, [...path, child])
      queue.push([child, reach.get(child)])
    }
  }
  return reach
}

// The same for a soft remove of `from`: the children it stamps, the
// @hardDelete ones it deletes, and what a deleted one cascades into.
export function softCascadeReach(from, shapes) {
  const reach = new Map()
  const add = (model, path) => { if (model !== from && !reach.has(model)) reach.set(model, path) }
  for (const { parentModel, childModel, hardDelete } of getCascadeTargets(from, shapes, m => m)) {
    const path = [...(reach.get(parentModel) ?? [from]), childModel]
    add(childModel, path)
    if (hardDelete) for (const [model, below] of cascadeReach(childModel, shapes)) add(model, [...path, ...below.slice(1)])
  }
  return reach
}

// ─── Relation keys, as pairs ──────────────────────────────────────────────────
//
// A relation's key is a LIST of index-aligned pairs: `foreignKeys[i]` on the
// row holding the FK references `referencedKeys[i]` on the other. A relation
// over `(scheduleId, personId)` joined on its first pair alone answers every
// row sharing a scheduleId — an include returns a sibling's children and a
// policy path grades a row by some other row, with no error (`FJS-2790`).
// Every consumer joins on all of them — `pairsOn`, `keyIn` and `tupleOf` in
// query.js are the shared spellings.

export function relationKeys(rel, targetModel) {
  const foreignKeys = Array.isArray(rel.fields) ? rel.fields : [rel.fields]
  const declared    = rel.references == null ? null
    : Array.isArray(rel.references) ? rel.references : [rel.references]
  const ids = targetModel?.fields.filter(f => f.attributes.some(a => a.kind === 'id')).map(f => f.name) ?? []
  return { foreignKeys, referencedKeys: declared ?? (ids.length ? ids : ['id']) }
}

export function buildRelationMap(schema) {
  const map = {}
  for (const model of schema.models) {
    if (!map[model.name]) map[model.name] = {}
    for (const field of model.fields) {
      if (field.type.kind !== 'relation') continue
      const rel = field.attributes.find(a => a.kind === 'relation' && a.fields)
      if (!rel) continue
      const target = field.type.name
      const { foreignKeys, referencedKeys } = relationKeys(rel, schema.models.find(m => m.name === target))
      map[model.name][field.name] = {
        kind:          'belongsTo',
        targetModel:   target,
        foreignKeys,
        referencedKeys,
      }
      if (!map[target]) map[target] = {}
      // Find the parent's hasMany back-ref field — its name is what users use
      // in include/orderBy/select. Under PascalCase singular models, the field
      // name will differ from model.name (e.g. books Book[] on Author).
      const parentModel = schema.models.find(m => m.name === target)
      // Match the back-ref array by relation LABEL (Prisma parity): an FK
      // labeled "sentByUser" pairs with the parent array labeled "sentByUser";
      // unlabeled FKs pair with unlabeled arrays. This lets two hasMany
      // relations coexist between the same pair of models.
      const relLabel = rel.name ?? null
      const backrefMatches = (f, wantArray) =>
        f.type.name === model.name && f.type.array === wantArray && f.type.kind === 'relation' &&
        ((f.attributes.find(a => a.kind === 'relation')?.name ?? null) === relLabel)
      // The plural back-reference is looked for first; a SINGULAR one is the
      // non-owning side of a one-to-one, which the parser pairs the same way
      // (FJS-563). Without this the field name was never found and the entry
      // landed under the model's own name, so `include: { profile: true }` was
      // `Unknown relation "profile"`.
      const backrefField = parentModel?.fields.find(f => backrefMatches(f, true))
        ?? parentModel?.fields.find(f => backrefMatches(f, false))
      const backrefName = backrefField?.name ?? model.name  // fallback to old behavior if no field declared
      const backrefToOne = backrefField ? !backrefField.type.array : false
      if (!map[target][backrefName]) {
        // @hardDelete, @keep and @sealed all live on the PARENT's hasMany
        // back-ref field (accounts.sessions[] @hardDelete, customers.orders[]
        // @keep, invoices.lines[] @sealed) — each is a statement the parent
        // makes about children it owns.
        const hardDelete = backrefField?.attributes.some(a => a.kind === 'hardDelete') ?? false
        const keep       = backrefField?.attributes.some(a => a.kind === 'keep')       ?? false
        const sealed     = backrefField?.attributes.some(a => a.kind === 'sealed')     ?? false
        map[target][backrefName] = {
          kind:          'hasMany',
          // Same shape and the same correlated subquery; `toOne` only decides
          // whether the caller is handed the row or a list of one. A fourth
          // relation kind would mean auditing every site that branches on kind.
          toOne:         backrefToOne,
          targetModel:   model.name,
          foreignKeys,
          referencedKeys,
          hardDelete,
          keep,
          sealed,
          // The FK's own action. `Cascade` means SQLite removes these rows
          // inside the parent's DELETE, where no plugin and no log can see
          // them — so the client walks it first (FJS-1497).
          onDelete:      rel.onDelete ?? null,
        }
      }
    }
  }

  // Implicit m2m — one manyToMany entry per relation END, keyed by field name.
  // detectM2MPairs is label-aware: several m2m relations may exist between the
  // same two models (each with its own join table), including self-relations.
  const m2mPairs = detectM2MPairs(schema)
  for (const pair of m2mPairs) {
    if (!map[pair.modelA]) map[pair.modelA] = {}
    if (!map[pair.modelB]) map[pair.modelB] = {}

    if (pair.self) {
      // Self m2m: both ends live on the same model with distinct fields.
      // selfFields maps each field to its (selfKey, targetKey) direction.
      for (const [fieldName, dir] of Object.entries(pair.selfFields ?? {})) {
        map[pair.modelA][fieldName] = {
          kind:        'manyToMany',
          targetModel: pair.modelA,
          joinTable:   pair.joinTable,
          selfKey:     dir.selfKey,
          targetKey:   dir.targetKey,
          selfPk:      pair.pkA,
          targetPk:    pair.pkA,
        }
      }
      continue
    }

    if (pair.fieldA) {
      map[pair.modelA][pair.fieldA] = {
        kind:        'manyToMany',
        targetModel: pair.modelB,
        joinTable:   pair.joinTable,
        selfKey:     pair.colA,    // join table column for THIS model
        targetKey:   pair.colB,    // join table column for TARGET model
        // The @id column each side is keyed by. Every m2m path used to write
        // `id` literally, so a model whose key is named anything else silently
        // wrote nothing (INSERT OR IGNORE swallows the NOT NULL) and read back
        // an empty list.
        selfPk:      pair.pkA,
        targetPk:    pair.pkB,
      }
    }
    if (pair.fieldB) {
      map[pair.modelB][pair.fieldB] = {
        kind:        'manyToMany',
        targetModel: pair.modelA,
        joinTable:   pair.joinTable,
        selfKey:     pair.colB,    // join table column for THIS model
        targetKey:   pair.colA,    // join table column for TARGET model
        selfPk:      pair.pkB,
        targetPk:    pair.pkA,
      }
    }
  }

  return map
}

export function guardedKeysFor(model) {
  const out = new Set()
  // @secret synthesizes @guarded onto the field at parse, so one condition
  // answers both — the same single fact buildFieldPolicyMap reads for the write.
  for (const f of model.fields ?? [])
    if (f.attributes?.some(a => a.kind === 'guarded')) out.add(f.name)
  return out
}

// ─── @allow(read, …) on a FIELD ─────────────────────────────────────────────
//
// The same hole `FJS-393` closed for `@guarded`, wearing a predicate: the column
// is stripped from the answer and stays fully filterable and sortable, so its
// value comes back by binary search — measured, a salary recovered exactly in
// seventeen requests (`FJS-442`).
//
// `@guarded`'s answer does not extend to it. That refusal is a set-membership
// test decided once per model; this is a predicate, and refusing every filter on
// a predicated column would also refuse the one a caller may legitimately run
// over the rows they CAN read it on — which is the case the feature exists for.
//
// So the predicate is compiled and AND-ed into the caller's arguments, OUTSIDE
// their own expression (`FJS-D129`). Outside is the whole of it: a per-clause
// conjunction is complemented by the caller's own `NOT` — `NOT ((pred) AND
// (salary > X))` is TRUE for every row they may not read, which is the same
// oracle with a minus sign — while a sibling of their where under one AND
// cannot be.
//
// The walk is `@guarded`'s, unchanged: those functions take the `own` map as an
// argument, so a second map is a second question asked of one implementation.
export function fieldReadKeysFor(model) {
  const out = new Set()
  for (const f of model.fields ?? [])
    if (f.attributes?.some(a => a.kind === 'fieldAllow' && a.operations?.includes('read')))
      out.add(f.name)
  return out
}

export function buildFieldReadMap(schema, relationMap) {
  const own = {}
  for (const m of schema.models) own[m.name] = fieldReadKeysFor(m)
  const reaches = new Set(Object.keys(own).filter(n => own[n].size))
  for (let grew = true; grew; ) {
    grew = false
    for (const m of schema.models) {
      if (reaches.has(m.name)) continue
      for (const rel of Object.values(relationMap?.[m.name] ?? {})) {
        if (reaches.has(rel.targetModel)) { reaches.add(m.name); grew = true; break }
      }
    }
  }
  return { own, reaches }
}

export function buildGuardedMap(schema, relationMap) {
  const own = {}
  for (const m of schema.models) own[m.name] = guardedKeysFor(m)
  const reaches = new Set(Object.keys(own).filter(n => own[n].size))
  // A relation is a path a caller's arguments can walk, so a model reaches a
  // guarded column when anything it can reach does. Fixed point rather than
  // recursion because the relation graph has cycles in every real schema.
  for (let grew = true; grew; ) {
    grew = false
    for (const m of schema.models) {
      if (reaches.has(m.name)) continue
      for (const rel of Object.values(relationMap?.[m.name] ?? {})) {
        if (reaches.has(rel.targetModel)) { reaches.add(m.name); grew = true; break }
      }
    }
  }
  return { own, reaches }
}
// ─── Soft delete map ──────────────────────────────────────────────────────────
// { modelName: boolean } — true if the model uses soft delete

export function buildSoftDeleteMap(schema) {
  const map = {}
  for (const model of schema.models) {
    map[model.name] = isSoftDelete(model)
  }
  return map
}

// ─── @@hasTemplates map ───────────────────────────────────────────────────────
// { modelName: string | null } — name of the marker column if the model has
// @@hasTemplates, otherwise null. Lookup is hot-path on every read query so
// we keep it as a pre-computed plain object.

export function buildHasTemplatesMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const attr = model.attributes.find(a => a.kind === 'hasTemplates')
    map[model.name] = attr ? attr.field : null
  }
  return map
}

// ─── @@expires / @@effective map ──────────────────────────────────────────────
// { modelName: { from, to, kind, imposed } | null } — the window's columns, what
// they are read against, and whether a read that states nothing is filtered.
// Pre-computed for `buildHasTemplatesMap`'s reason: this is consulted on every
// read of every model.
//
// `imposed` is the whole difference between the two words (`FJS-D352`). An
// `@@expires` row is dead after its edge, so every read filters; an
// `@@effective` row out of its window is history that other rows point at, so
// only a read stating `asOf` does. One predicate, two defaults.
//
// `kind` is not a convenience. The live instances in one schema disagree —
// `PlanVersion.effectiveFrom` is a `DateTime` and `PayWindow.effectiveFrom` is
// a `String @date` (`FJS-D143`: a price changes at a moment, a salary changes
// on a day) — so a window is over instants or over days, per model, and the
// value `asOf` carries takes the column's kind rather than a global one.

export function buildEffectiveMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const exp = model.attributes.find(a => a.kind === 'expires')
    const eff = model.attributes.find(a => a.kind === 'effective')
    if (!exp && !eff) { map[model.name] = null; continue }
    const from  = eff?.from ?? null
    const to    = exp ? exp.column : (eff.to ?? null)
    // The parser has already refused a pair that disagrees, so either column
    // answers for both.
    const named = model.fields.find(f => f.name === (from ?? to))
    map[model.name] = {
      from, to,
      kind:    named?.attributes?.some(a => a.kind === 'date') ? 'day' : 'instant',
      imposed: Boolean(exp),
    }
  }
  return map
}

// ─── Co-FK map ────────────────────────────────────────────────────────────────
// For nested writes, identify FK columns that exist on BOTH the parent and the
// child and reference the same target table. These are propagated from parent
// to child during nested create/update — preventing referential drift like a
// child line item ending up with a different tenantId than its parent order.
//
// Shape: { parentModel: { childModel: [<fk_col_name>, ...] } }
//
// A column qualifies as a co-FK when:
//   1. Both parent and child have a belongsTo relation with the same FK name
//   2. Both relations point at the same target model
//   3. Both reference the same target column (always 'id' in practice, but
//      we check explicitly so multi-PK targets don't surprise us)
//
// The PK of the parent that becomes the child's FK in a hasMany relation
// (e.g. `account.id` → `users.accountId`) is excluded — that's already
// handled by the existing FK injection at processHasManyNested time.

export function buildCoFkMap(schema, relationMap) {
  // Index every belongsTo by its FK column list once, so a parent reads only the
  // children that name the same columns instead of walking every model per parent.
  const byColumns = new Map()
  const belongsTo = schema.models.map((model, index) => {
    const list = []
    let ord = 0
    for (const rel of Object.values(relationMap[model.name] ?? {})) {
      if (rel.kind !== 'belongsTo') continue
      const entry = { index, ord: ord++, key: rel.foreignKeys.join(','), target: rel.targetModel, references: rel.referencedKeys.join(','), foreignKeys: rel.foreignKeys }
      list.push(entry)
      let bucket = byColumns.get(entry.key)
      if (!bucket) byColumns.set(entry.key, bucket = [])
      bucket.push(entry)
    }
    return list
  })

  const map = {}
  for (let p = 0; p < schema.models.length; p++) {
    // Parent's belongsTo FKs: { columnName: { target, references } }
    const parentBT = {}
    for (const rel of belongsTo[p]) parentBT[rel.key] = { target: rel.target, references: rel.references }
    const keys = Object.keys(parentBT)
    if (!keys.length) continue

    // A child whose belongsTo overlaps the parent's on column name AND target IS a co-FK candidate.
    const hits = new Map()
    for (const key of keys) {
      const parent = parentBT[key]
      for (const rel of byColumns.get(key)) {
        if (rel.index === p || rel.target !== parent.target || rel.references !== parent.references) continue
        let list = hits.get(rel.index)
        if (!list) hits.set(rel.index, list = [])
        list.push(rel)
      }
    }
    if (!hits.size) continue

    const parentName = schema.models[p].name
    map[parentName] = {}
    for (const index of [...hits.keys()].sort((a, b) => a - b)) {
      const overlaps = []
      for (const rel of hits.get(index).sort((a, b) => a.ord - b.ord)) overlaps.push(...rel.foreignKeys)
      map[parentName][schema.models[index].name] = overlaps
    }
  }
  return map
}


// ─── FTS map ──────────────────────────────────────────────────────────────────
// { modelName: string[] | null } — indexed field names if @@fts, else null

export function buildFtsMap(schema) {
  const map = {}
  for (const model of schema.models) {
    const attr = model.attributes.find(a => a.kind === 'fts')
    map[model.name] = attr ? attr.fields : null
  }
  return map
}

// Current ISO timestamp for soft deletes. Takes the client's clock when one was
// injected, so a frozen `now` freezes every timestamp litestone writes rather
// than only the ones a policy compares against.
export function nowISO(clock) {
  const raw = typeof clock === 'function' ? clock() : new Date()
  return raw instanceof Date ? raw.toISOString() : String(raw)
}

// ─── A view's @@sql and protected columns (FJS-D1047) ─────────────────────────
// A view's @@sql is raw SQL that runs for whoever the view's own @@gate admits,
// and its columns take no attributes, so a @guarded/@secret/@hashed/@encrypted
// column it selects reaches that caller in plaintext or ciphertext. Reading one
// is asSystem()'s, so the view omits it. Matching is on the word, never on a
// result column, because an alias (`score AS s`) walks past the second.
//
// Returns the first offence as { table, column, star }, or null. A word inside
// a string literal is skipped; a column merely filtered or counted on is still
// refused, which the ruling accepts for soundness.
export function viewProtectedRead(schema, view, pluralize = false) {
  const sql  = String(view.sql ?? '').replace(/'(?:[^']|'')*'/g, "''")
  const word = (name) => new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`, 'i')
  const held = []
  for (const model of schema.models ?? []) {
    const policy = fieldPolicyOf(model)
    const cols   = columnMapFor(model)
    const table  = modelToTableName(model, pluralize)
    const bad    = (model.fields ?? []).filter(f => isProtected(policy[f.name])).map(f => cols[f.name] ?? f.name)
    if (bad.length) held.push({ table, bad, named: word(table).test(sql) })
  }
  for (const h of held.filter(x => x.named).concat(held.filter(x => !x.named))) {
    const column = h.bad.find(c => word(c).test(sql))
    if (column) return { table: h.table, column, star: false }
  }
  const star = /(?:\bselect\s+(?:distinct\s+|all\s+)?|,\s*)(?:(?:"[^"]+"|\w+)\.)?\*/i.test(sql)
  const read = star && held.find(x => x.named)
  return read ? { table: read.table, column: read.bad[0], star: true } : null
}


// ─── Derived once per parse ────────────────────────────────────────────────

const _derived = new WeakMap()

/**
 * `build()` once per `(schema object, key, deps)`. A tenant registry reopens an
 * evicted tenant over the same parse, and every map here is a pure function of
 * that parse, so rebuilding them is the whole cost of a reopen that is not SQLite.
 * `deps` are the other inputs a builder takes (compared by `===`): a different
 * one rebuilds rather than answering the first caller's value. The result is
 * SHARED between clients, so a caller treats it as read-only.
 */
export function derivedOnce(schema, key, deps, build) {
  let per = _derived.get(schema)
  if (!per) _derived.set(schema, per = new Map())
  const hit = per.get(key)
  if (hit && hit.deps.length === deps.length && hit.deps.every((d, i) => d === deps[i])) return hit.value
  const value = build()
  per.set(key, { deps, value })
  return value
}
