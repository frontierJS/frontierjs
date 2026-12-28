// ─── advise ───────────────────────────────────────────────────────────────────
//
// Two things the catalog cannot say, because both are about a COMBINATION rather
// than a word.
//
// VISIBILITY is the truth table that separates the five attributes people
// confuse — @computed, @transient, @system, @guarded, @encrypted. It is the same
// table the parser carries in prose above @transient, written so it can be
// looked up rather than read: three yes/no answers in, one word out. A wizard
// that walked a hand-drawn tree instead would be a second shape of the same
// fact, free to disagree with it.
//
// RULES are the refusals a schema earns by being legal and wrong. Every one of
// them parses — measured — so the parser will never say them, and each has cost
// somebody a runtime failure that named nothing useful.
//
// Both are here rather than in Studio so a terminal and an editor can ask them
// too. Neither reads the database: this is a judgement about a schema, and it
// must be answerable about a schema that has never been migrated.

import { parseGateString } from '../plugins/gate.js'
import { authClaimsUsed, buildClaimSet, livePredicate, pickWhere, policyExprToString } from './policy.js'
import { inferFromHop, buildRelationMap, buildSoftDeleteCascadeMap, cascadeReach, softCascadeReach } from './schema-maps.js'
import { ID_GENERATORS }   from './ids.js'
import { sealingModels }   from './seal.js'
import { VALIDATOR_KINDS, ITEM_COUNT_RULES } from './validate.js'

// ─── The visibility table ─────────────────────────────────────────────────────
//
// stored       — is there a column?
// callerWrites — may a request put a value in it?
// callerReads  — does a request get it back?
//
// All eight combinations are named, including the three that are not a word:
// leaving a hole would make the wizard answer "nothing" where the truth is
// "you have described an ordinary column" or "that cannot be expressed".

export const VISIBILITY = [
  { stored: true,  callerWrites: true,  callerReads: true,
    word: null, answer: 'an ordinary column',
    note: 'Nothing to declare — this is what a field is without any of these attributes.' },

  { stored: true,  callerWrites: true,  callerReads: false,
    word: 'encrypted', answer: '@encrypted',
    note: 'Hidden from a reader and still writable, which is what a caller submitting a secret needs. Add @guarded as well and you have written @secret out longhand.' },

  { stored: true,  callerWrites: false, callerReads: true,
    word: 'system', answer: '@system',
    note: 'The application writes it by naming the column on the write — update({ …, system: [\'trackingCode\'] }) — which keeps the gate, the row policies and the audit actor that asSystem() would drop.' },

  { stored: true,  callerWrites: false, callerReads: false,
    word: 'guarded', answer: '@guarded',
    note: 'A system-context lock both ways. If the column is required, nothing below level 8 can create the row.' },

  { stored: false, callerWrites: false, callerReads: true,
    word: 'computed', answer: '@computed',
    note: 'Produced on read by application code. It cannot be filtered, sorted or paginated by; @derived is the one that can, because it is computed in SQL.' },

  { stored: false, callerWrites: true,  callerReads: false,
    word: 'transient', answer: '@transient',
    note: 'Validated with the model\'s own rules and then lifted onto ctx.transients, so nothing below the API boundary sees it.' },

  { stored: false, callerWrites: false, callerReads: false,
    word: null, answer: 'nothing at all',
    note: 'A value nobody writes and nobody reads is not a field. Delete it.' },

  { stored: false, callerWrites: true,  callerReads: true,
    word: null, answer: 'not expressible',
    note: 'A value read back has to be stored or computed. If the application computes it, that is @computed and the caller does not write it; if the caller writes it, it needs a column.' },
]

/** The word for three answers, or the row saying why there is not one. */
export function visibilityFor({ stored, callerWrites, callerReads }) {
  return VISIBILITY.find(r =>
    r.stored === !!stored && r.callerWrites === !!callerWrites && r.callerReads === !!callerReads) ?? null
}

/**
 * The question that is not in the table: an answer that depends on WHO is
 * asking is a field policy, not a visibility mode. Kept beside the table rather
 * than as a fourth axis, because it multiplies with every row instead of
 * partitioning them.
 */
export const PER_CALLER = {
  word: 'allow',
  answer: "@allow(read, …) on the field",
  note: 'The column is stripped from results when the expression is false. Several @allow on one field OR together, and asSystem() bypasses them. This is the answer whenever "may they see it" has a different answer for different callers.',
}

// ─── Rules ────────────────────────────────────────────────────────────────────

const isOptional = f => f.type?.optional === true
const has        = (f, kind) => (f.attributes ?? []).some(a => a.kind === kind)
// A scalar array column is NOT NULL DEFAULT '[]' (columnDefaultExpr), so a create that never names it succeeds.
const hasDefault = f => f.type?.array === true || has(f, 'default') || has(f, 'generated') || has(f, 'sequence') || has(f, 'rank')
const modelAttr  = (m, kind) => (m.attributes ?? []).find(a => a.kind === kind)
// `@immutable(after: …)` and a bare `@immutable` on a sealing model both stay writable while the row is a draft.
const frozenAtCreate = (f, model, sealing) =>
  (f.attributes ?? []).some(a => a.kind === 'immutable' && !a.after) && !sealing.has(model.name)

// A model whose rows may be WRITTEN on a device. `@@sync(read)` holds the table
// there and writes nothing, so the rules about a held write have nothing to say.
const syncsWrites = m => { const s = modelAttr(m, 'sync'); return !!s && s.policy !== 'read' }

// A model whose rows may be CREATED on a device. `on:` without `create` says
// the rows arrive another way (an upload), so a held create cannot exist.
const createsOffline = m => syncsWrites(m) && (modelAttr(m, 'sync').on?.includes('create') ?? true)

// ─── reading a JSON path out of a @generated expression ───────────────────────
//
// Three spellings reach the same place: `json_extract(col, 'path')`, and
// SQLite's two arrow operators. They are not interchangeable — `->` answers the
// JSON REPRESENTATION, so a string member comes back still carrying its quotes.
//
// A regex and not a SQL parser, which is a real limit and the reason every rule
// below fails QUIET: an expression this does not recognize is one nothing here
// says anything about. Grading the common spelling beats grading none, and a
// half-parse of arbitrary SQL would make a confident claim about an expression
// it had not understood.
const JSON_PATH_FORMS = [
  /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(->>?)\s*'([^']*)'\s*$/,
  /^\s*json_extract\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*'([^']*)'\s*\)\s*$/,
]

/** `{ column, op, path }` for an expression that is exactly one JSON read, else null. */
function jsonPathRead(expr) {
  if (typeof expr !== 'string') return null
  const arrow = JSON_PATH_FORMS[0].exec(expr)
  if (arrow) return { column: arrow[1], op: arrow[2], path: arrow[3] }
  const call = JSON_PATH_FORMS[1].exec(expr)
  if (call) return { column: call[1], op: 'json_extract', path: call[2] }
  return null
}

/**
 * The single member a path names, or null where it names something else.
 * `$.city` and `city` are the same member; `$.a.b` and `$[0]` are a deeper
 * read this does not follow, and a rule that cannot see the member says nothing.
 */
function topMember(path) {
  const bare = path.startsWith('$.') ? path.slice(2) : path
  if (bare !== path && path.startsWith('$[')) return null
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(bare) ? bare : null
}

/** The `type` a `Json @type(T)` column declares, or null. */
function typeOfJsonColumn(schema, model, columnName) {
  const f = (model.fields ?? []).find(x => x.name === columnName)
  if (!f || f.type?.name !== 'Json') return null
  const attr = (f.attributes ?? []).find(a => a.kind === 'type')
  if (!attr) return null
  return (schema.types ?? []).find(t => t.name === attr.name) ?? null
}

/** Every `@generated` that is exactly one JSON read, with its field. */
function jsonGeneratedColumns(model) {
  const out = []
  for (const f of model.fields ?? []) {
    const g = (f.attributes ?? []).find(a => a.kind === 'generated')
    // A template compiles to a concat and carries its own source; it is a
    // string being BUILT rather than a value being read out, so it is not this.
    if (!g || g.template) continue
    const read = jsonPathRead(g.expr)
    if (read) out.push({ field: f, read })
  }
  return out
}

/** The gate levels for a model, or null where none is declared. */
function gateOf(model) {
  const a = modelAttr(model, 'gate')
  if (!a) return null
  try { return parseGateString(a.value) } catch { return null }
}

/**
 * Column names a gate ladder is commonly graded from. A NAME heuristic and
 * nothing more — `Server.role` in basecamp is a fleet role and has nothing to do
 * with who may do what — so the name alone never raises this past a warning.
 */
const STANDING = new Set(['isAdmin', 'isOwner', 'isSystemAdmin', 'role', 'level', 'isStaff', 'isSuperuser'])

/**
 * Is this the model a caller's STANDING is read from?
 *
 * Two shapes litestone can actually see, and it is worth being exact about why
 * only these two:
 *
 *   @@auth              — the model auth() resolves to, said outright.
 *   the claim source    — under row tenancy, the model that carries the claim
 *                         column AND declares @@tenant(none). Carrying the
 *                         column makes it about a tenant; @@tenant(none) says
 *                         it is not SCOPED by one, which leaves the row that
 *                         defines the membership rather than a row inside it.
 *
 * Everything else is a guess. A gate resolver is application code and litestone
 * cannot read it, so a column that merely LOOKS like a standing gets a warning
 * phrased as a condition — measured on basecamp, where the same name is a real
 * privilege ladder on one model and a machine's job on another.
 */
function isStandingModel(model, schema) {
  if (modelAttr(model, 'auth')) return 'auth'
  const claim = schema.tenancy?.column ?? schema.tenancy?.claim
  if (!claim) return null
  const tenant = modelAttr(model, 'tenant')
  const spansTenants = tenant?.mode === 'none'
  const carriesClaim = (model.fields ?? []).some(f => f.name === claim)
  return spansTenants && carriesClaim ? 'claim' : null
}

/** The single `@id` a client can state, or null. The offline rules all ask it. */
function mintableIdField(model) {
  const ids = (model.fields ?? []).filter(f => has(f, 'id'))
  if (ids.length !== 1) return null
  const gen = (ids[0].attributes ?? []).find(a => a.kind === 'default')?.value
  return gen?.kind === 'call' && ID_GENERATORS[gen.fn] ? ids[0] : null
}

export const RULES = [
  {
    id:       'required-guarded-uncreatable',
    severity: 'error',
    title:    'a required @guarded column makes the model uncreatable',
    blurb:    'A @guarded column without @system is writable only from asSystem(). Required with no default, every ' +
              'create below level 8 must supply a value nothing at that level may write, so the model ' +
              'cannot be created through the ordinary path at all.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        const gate = gateOf(model)
        if (gate && gate.create >= 8) continue   // already system-only; nothing is lost
        for (const f of model.fields ?? []) {
          if (!has(f, 'guarded') || isOptional(f) || hasDefault(f)) continue
          // `@guarded @system` is a minted column the application fills by
          // naming it, so `required-system-unfilled` is the rule that grades it.
          if (has(f, 'system')) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} is @guarded and required, so every create must supply a value nothing below level 8 may write. Four ways out and they are not equivalent: a @default generates it at the Data boundary; making it optional says a row without one is legitimate; @guarded @system says the application mints it on the caller's own create by naming it (system: ['${f.name}']), which keeps the gate and the row policies; or the service creates the row through asSystem(), which is the right answer for a credential the caller must never see — and is the reason a service reaches for asSystem() rather than a sign it has gone wrong. What asSystem() costs is the gate, the row policies and the audit actor, for the whole create.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'required-system-unfilled',
    severity: 'warn',
    title:    'a required @system column has to be filled on every create',
    blurb:    '@system is out of create-mode required on purpose, so a generated form never asks for ' +
              'it. A required one with no default therefore has no filler unless the application names ' +
              'the column on the write, and the failure lands at the write rather than at the form.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        for (const f of model.fields ?? []) {
          if (!has(f, 'system') || isOptional(f) || hasDefault(f)) continue
          // A mirror's columns are the sync's to fill, and no form creates one.
          if (f.attributes.some(a => a.kind === 'system' && a.generated === 'mirror')) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} is @system and required. It is out of create-mode required, so a generated form will not ask for it — the application must name it on the write (system: ['${f.name}']) or the create fails. This reads the schema alone: a hook that fills it (a bearer's mintOnCreate(), ctx.system.add) is invisible here, and \`fli check required-system-unfilled\` is the rule that reads the code and grades it.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'gate-over-own-standing',
    severity: 'warn',
    title:    'the gate may let a caller rewrite the column it is graded from',
    blurb:    'A @@gate is per model, so a gate low enough to let a signed-in caller update the model ' +
              'that grades them lets them update the column they are graded from. Severity depends on ' +
              'whether the column is one a caller may write.',
    run(schema) {
      const out = []
      const sealing = sealingModels(schema)
      for (const model of schema.models ?? []) {
        const gate = gateOf(model)
        if (!gate || gate.update >= 8) continue
        const why = isStandingModel(model, schema)
        const rowPolicy = (model.attributes ?? []).some(a =>
          (a.kind === 'allow' || a.kind === 'deny') && a.operations?.some(op => op === 'update' || op === 'all'))

        for (const f of model.fields ?? []) {
          if (!STANDING.has(f.name)) continue
          const fieldPolicy = (f.attributes ?? []).some(a =>
            a.kind === 'fieldAllow' && a.operations?.some(op => op === 'write' || op === 'all'))
          if (fieldPolicy) continue
          if (frozenAtCreate(f, model, sealing) || has(f, 'system')) continue
          // @guarded is system-only both ways, which no @allow(write, …) could tighten.
          if (has(f, 'guarded') || has(f, 'secret')) continue

          const head = why
            ? `${model.name} is ${why === 'auth' ? 'the @@auth model' : 'where the tenancy claim is read from'}, is gated at update=${gate.update}, and carries '${f.name}'.`
            : `${model.name} is gated at update=${gate.update} and carries '${f.name}', which is a name a gate ladder is often graded from — and often is not, so this is a question rather than a finding.`
          const fix = rowPolicy
            ? `A row policy decides WHOSE row; add @allow(write, …) on the column to decide WHICH columns, or @immutable if it is set once at create.`
            : `Add @@allow(update, id == auth().id || auth().isAdmin) for whose row, and @allow(write, auth().isAdmin) on the column — or @immutable on it if it is set once at create.`
          const nudge = why ? '' : ` If a getLevel is graded from it, declare @@auth on the identity model and this becomes decidable rather than guessed.`

          out.push({
            model: model.name, field: f.name,
            severity: why ? 'error' : 'warn',
            message: `${head} A gate is per MODEL, so at that level a caller may write any other row's '${f.name}'. ${fix}${nudge}`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'guarded-and-encrypted-is-secret',
    severity: 'info',
    title:    '@guarded with @encrypted is @secret written out',
    blurb:    'The two together are exactly what @secret expands into. Writing both by hand is legal ' +
              'and means the same thing; the shorter spelling says the intent.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        for (const f of model.fields ?? []) {
          if (has(f, 'secret') || !has(f, 'guarded') || !has(f, 'encrypted')) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} declares both. @secret expands into exactly @encrypted @guarded plus a log entry, so saying @secret keeps the pair from drifting apart.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'fts-over-a-column-search-cannot-read',
    severity: 'error',
    title:    'a @@fts index names a column whose stored text is not the value',
    blurb:    'FTS5 indexes what the COLUMN HOLDS. For @encrypted that is a ciphertext and for @hashed a ' +
              'digest, so no query can ever match one — the index builds, the search runs and returns ' +
              'nothing. A Json column is the serialized document, keys included, so a key name matches ' +
              'every row holding it. A @guarded column is the other half: it matches, and then read() strips it from ' +
              'every result, so callers can search text they may never see and highlight/snippet render it.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        const fts = (model.attributes ?? []).filter(a => a.kind === 'fts')
        if (!fts.length) continue
        for (const attr of fts)
          for (const name of attr.fields ?? []) {
            const f = (model.fields ?? []).find(x => x.name === name)
            if (!f) continue                                  // parse already names an unknown column
            // Order matters: @secret is @encrypted AND @guarded, and the
            // encrypted half is the one that makes the search impossible.
            if (has(f, 'encrypted') || has(f, 'hashed')) {
              const how = has(f, 'encrypted') ? '@encrypted' : '@hashed'
              out.push({
                model: model.name, field: f.name,
                message: `${model.name}.${f.name} is in @@fts and is ${how}, so the index holds ` +
                  `${has(f, 'encrypted') ? 'a ciphertext' : 'a one-way digest'} rather than the text. ` +
                  `search() can never match it and nothing says so — the query succeeds with no rows. ` +
                  `Take the column out of the @@fts, or store a searchable column beside it.`,
              })
            } else if (f.type?.name === 'Json' && !f.type.array) {
              out.push({
                model: model.name, field: f.name, severity: 'warn',
                message: `${model.name}.${f.name} is in @@fts and is Json, so the index holds the serialized ` +
                  `document: its keys are searchable words (search('pt') answers every row with a pt member) ` +
                  `while orderBy refuses the same column as opaque. Search a String column that holds the text, ` +
                  `or store the member you mean to search beside it.`,
              })
            } else if (has(f, 'guarded')) {
              out.push({
                model: model.name, field: f.name, severity: 'warn',
                message: `${model.name}.${f.name} is in @@fts and is @guarded. The match works and the ` +
                  `column is then stripped from every result, so a caller can search text they may not ` +
                  `read — and highlight()/snippet() render the matched fragment, which is that text.`,
              })
            }
          }
      }
      return out
    },
  },

  {
    id:       'validator-on-a-column-no-caller-writes',
    severity: 'error',
    title:    'a validator on a column no caller can write never runs',
    blurb:    'A validator grades a value a request sent. @computed, @derived, @from and @generated are ' +
              'refused by name on every write, so a rule declared on one is unreachable — the schema ' +
              'states a constraint, the boundary never asks it, and the read schema carries it where it ' +
              'reads as one that holds.',
    run(schema) {
      const out = []
      // @transient and @system are the other two the caller does not own outright
      // and both ARE validated — @transient with the model's own rules before it
      // is lifted onto ctx.transients, @system when the application names the
      // column on the write. Measured, not assumed.
      const UNWRITABLE = {
        computed:  'is @computed, so its value comes from JS after the row is read',
        derived:   'is @derived, so its value comes from its expression',
        from:      'is @from, so its value is a subquery over another table',
        generated: 'is @generated, so its value comes from its expression in SQLite',
      }
      // A rule that grades a value against a LIMIT is the set; the rest of
      // VALIDATOR_KINDS is not a refusal. `@money`/`@scale`/`@big`/`@vector`
      // declare what the column physically holds and how a reader renders it,
      // which is exactly why `priceFrom Int @from(ProductVariant, min: price)
      // @money(USD)` is correct; `@trim`/`@lower`/`@upper` canonicalize a value
      // on the way in, which is a different statement about a different path.
      // `@time`/`@date`/`@datetime` are the kind an `@@exclude` range orders by,
      // and a range end read through `@from` is refused as unordered without one.
      const NOT_A_REFUSAL = new Set(['money', 'scale', 'big', 'vector', 'trim', 'lower', 'upper', 'time', 'date', 'datetime'])
      for (const model of schema.models ?? []) {
        for (const f of model.fields ?? []) {
          const kind = Object.keys(UNWRITABLE).find(k => has(f, k))
          if (!kind) continue
          const rules = (f.attributes ?? [])
            .filter(a => VALIDATOR_KINDS.has(a.kind) && !NOT_A_REFUSAL.has(a.kind))
            .map(a => `@${a.kind}`)
          if (!rules.length) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} ${UNWRITABLE[kind]}, and every write naming it is refused by ` +
              `name — so ${rules.join(' and ')} on it can never run. The value it grades is one litestone ` +
              `produced, not one a caller sent. Put the rule on the columns the value is computed FROM, or ` +
              `take it off; a minimum over a @from count is a cross-row invariant, which is a @@check or a ` +
              `service, never a field validator.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'value-rule-on-a-relation',
    severity: 'error',
    title:    'a value validator on a relation grades nothing',
    blurb:    'A relation field is a collection of ROWS, not a value, so a rule written to grade a value ' +
              'has nothing to read. @minItems and @maxItems are the two that do count there — they mean ' +
              'the same thing on a relation as they already mean on a Json array.',
    run(schema) {
      const out = []
      // The counting pair is the point of the rule rather than an exception to
      // it, so it is named here and nowhere else.
      const COUNTS = new Set(['minItems', 'maxItems'])
      for (const model of schema.models ?? []) {
        for (const f of model.fields ?? []) {
          const kind = f.type?.kind
          if (kind !== 'relation' && kind !== 'implicitM2M') continue
          const rules = (f.attributes ?? [])
            .filter(a => VALIDATOR_KINDS.has(a.kind) && !COUNTS.has(a.kind))
            .map(a => `@${a.kind}`)
          if (!rules.length) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} is a relation, so ${rules.join(' and ')} on it reads no ` +
              `value and never runs. ${f.type.array ? `How MANY rows is @minItems/@maxItems, which count ` +
              `the relation the same way they count a Json array.` : `A to-one relation is made required ` +
              `or optional by its own '?'.`} A rule about the rows themselves belongs on ` +
              `${f.type.name}'s own columns.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'validator-on-the-wrong-type',
    severity: 'error',
    title:    'a validator written for a type the column is not',
    blurb:    'A rule grades a value of one kind: @gte a number, @length a string, @minItems a list. ' +
              'Written on any other column it parses, then either never runs or compares the wrong ' +
              'thing -- Number("abc") is NaN and fails every bound, String(5).length counts digits -- ' +
              'and a generated form is handed a numeric minimum on a checkbox.',
    run(schema) {
      const out = []
      // Json holds any kind, so no rule is wrong for it. A relation is its own
      // rule above.
      const NUMBER = { kinds: ['lt', 'lte', 'gt', 'gte'],  holds: ['Int', 'Float'],      says: 'a number' }
      const TEXT   = { kinds: ['length', 'startsWith', 'endsWith', 'contains', 'regex', 'email', 'url',
                               'phone', 'date', 'datetime', 'time', 'zone', 'cron'],
                       holds: ['String', 'DateTime', 'File'],                         says: 'text' }
      for (const model of schema.models ?? []) {
        for (const f of model.fields ?? []) {
          const kind = f.type?.kind
          if (kind === 'relation' || kind === 'implicitM2M' || f.type?.name === 'Json') continue
          for (const a of f.attributes ?? []) {
            const group = [NUMBER, TEXT].find(g => g.kinds.includes(a.kind))
            const wrong = group
              ? kind === 'enum' || !group.holds.includes(f.type.name)
              : ITEM_COUNT_RULES.has(a.kind) && !f.type.array
            if (!wrong) continue
            out.push({
              model: model.name, field: f.name,
              message: group
                ? `${model.name}.${f.name} is ${f.type.name}, and @${a.kind} grades ${group.says} -- on this ` +
                  `column it ${group === NUMBER ? 'compares NaN or nothing' : 'counts the wrong thing'}. ` +
                  `Put the rule on a ${group.holds[0]} column, or take it off.`
                : `${model.name}.${f.name} is not a list, and @${a.kind} counts a list's elements -- it never ` +
                  `runs here. Declare the column as ${f.type.name}[], or use @length for the size of a string.`,
            })
          }
        }
      }
      return out
    },
  },

  {
    id:       'foreign-key-without-index',
    severity: 'warn',
    title:    'a foreign key column with no index',
    blurb:    'SQLite indexes a PRIMARY KEY and a UNIQUE and nothing else — a foreign key column gets no ' +
              'index unless the schema asks for one, and litestone emits CREATE INDEX only for @@index. ' +
              'So every lookup by that key, every include of the children, and every @@softDelete(cascade) ' +
              'walk is a full table scan that is fast on the rows a test writes.',
    run(schema) {
      const out = []
      // Aggregate @from fields by the child model and key columns they read
      // through. One correlated subquery per parent row makes an unindexed key
      // 7.1 ms per 100 rows against 56 µs indexed, so the finding names them.
      const readers = new Map()
      for (const parent of schema.models ?? []) {
        for (const f of parent.fields ?? []) {
          const from = (f.attributes ?? []).find(a => a.kind === 'from')
          if (!from || from.op === 'column') continue
          const child = schema.models.find(m => m.name === from.target)
          const hop   = child && inferFromHop(parent, child, schema, from.via)
          if (!hop?.fkCols || hop.through) continue
          const key = `${child.name}.${hop.fkCols.join(',')}`
          readers.set(key, [...(readers.get(key) ?? []), `${parent.name}.${f.name}`])
        }
      }

      for (const model of schema.models ?? []) {
        // Covered means "an index whose LEADING columns are the key's" — a
        // composite is usable for a prefix and useless for anything else, which
        // is the same rule SQLite applies. A composite key is one key: the
        // lookup binds every column, so the prefix is the whole set, in any order.
        // A PARTIAL unique is deliberately not on this list: it indexes only the
        // rows its predicate admits, so a foreign-key lookup over the others is
        // still a scan. The predicate @@softDelete writes is the exception, since
        // every @@index on that model carries it too and would reach no more rows.
        const live = modelAttr(model, 'softDelete') ? livePredicate(model.name, schema) : null
        const indexes = (model.attributes ?? [])
          .filter(a => (a.kind === 'index' || a.kind === 'uniqueIndex' ||
            (a.kind === 'partialUnique' && a.whereSql === live)) && a.fields?.length)
          .map(a => a.fields)

        for (const f of model.fields ?? []) {
          const rel = (f.attributes ?? []).find(a => a.kind === 'relation')
          if (!rel?.fields?.length) continue
          const cols    = rel.fields
          const scalars = cols.map(col => (model.fields ?? []).find(x => x.name === col))
          if (scalars.some(s => !s)) continue
          // `@@id([a, b])` desugars to `@id` on each field, so all-`@id` is the tuple itself;
          // a lone `@unique` covers only a single-column key.
          if (scalars.every(s => has(s, 'id')) || (cols.length === 1 && has(scalars[0], 'unique'))) continue
          if (indexes.some(ix => ix.length >= cols.length && cols.every(c => ix.slice(0, cols.length).includes(c)))) continue
          const list = cols.join(', ')
          const read = readers.get(`${model.name}.${cols.join(',')}`)
          out.push({
            model: model.name, field: list,
            message: `${model.name}.${list} ${cols.length > 1 ? 'together are' : 'is'} the foreign key for ${f.name} ` +
              `and nothing indexes ${cols.length > 1 ? 'them' : 'it'}. ` +
              (read ? `${read.join(', ')} ${read.length > 1 ? 'are @from aggregates that scan' : 'is a @from aggregate that scans'} ` +
                `${model.name} once per parent row. ` : '') +
              `Add @@index([${list}]) — or a composite starting with ${cols.length > 1 ? 'those columns' : 'it'}, ` +
              `if there is a filter that always accompanies ${cols.length > 1 ? 'them' : 'it'}.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'transition-to-a-state-nothing-reaches',
    severity: 'warn',
    title:    'an enum value no transition can reach',
    blurb:    'A @@transitions field is a closed machine: once declared, the only way the column moves is ' +
              'transition(). A value that is not the default and is on no transition\'s right-hand side ' +
              'is therefore unreachable — a state the application names, can write at create and can ' +
              'never move a row into.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        for (const attr of (model.attributes ?? []).filter(a => a.kind === 'transitions')) {
          const field = (model.fields ?? []).find(f => f.name === attr.field)
          const en    = (schema.enums ?? []).find(e => e.name === field?.type?.name)
          if (!en) continue
          const moves    = Object.values(attr.transitions ?? {})
          const reached  = new Set(moves.map(m => m.to))
          const defaults = (field?.attributes ?? []).find(a => a.kind === 'default')
          // A default is the state every row starts in, so it is reached by
          // being created rather than by a transition.
          const start = defaults?.value?.value ?? defaults?.value?.name ?? defaults?.value
          for (const value of en.values ?? []) {
            const name = typeof value === 'string' ? value : value.name
            if (reached.has(name) || name === start) continue
            out.push({
              model: model.name, field: attr.field,
              message: `${model.name}.${attr.field} declares @@transitions and no move ends at ` +
                `'${name}', which is not the default either. Nothing can put a row in that state. ` +
                `Add the move, or drop the value from enum ${en.name}.`,
            })
          }
        }
      }
      return out
    },
  },

  {
    id:       'label-column-that-may-be-null',
    severity: 'warn',
    title:    '@@label names a column that may be null',
    blurb:    '@@label is what a picker SHOWS for a foreign key, and the options query sorts by that ' +
              'column and matches it with contains. A null there is a blank row in the list, sorted ' +
              'together at one end and matching no search — which reads as a broken picker rather than ' +
              'as a row with no name.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        const attr = modelAttr(model, 'labelField')
        if (!attr) continue
        // A list drops a null part and shows the rest, so only a lone own column can leave a blank row.
        if (attr.parts.length !== 1 || attr.parts[0].via) continue
        const name = attr.parts[0].field
        const f = (model.fields ?? []).find(x => x.name === name)
        if (!f || !isOptional(f)) continue
        out.push({
          model: model.name, field: name,
          message: `${model.name}.${name} is the @@label and is optional, so a row without one ` +
            `shows blank in every picker. Make it required, give it a @default, or point @@label at a ` +
            `column that is always there.`,
        })
      }
      return out
    },
  },

  {
    id:       'unique-on-an-optional-column',
    severity: 'info',
    title:    '@unique on an optional column admits any number of nulls',
    blurb:    'SQLite treats NULLs as distinct in a UNIQUE index, so an optional unique column permits ' +
              'unlimited rows holding null. Usually what was wanted — an external id most rows do not ' +
              'have — and worth saying once, because "at most one row may have no value" is what people ' +
              'read the declaration as saying.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? [])
        for (const f of model.fields ?? [])
          if (has(f, 'unique') && isOptional(f))
            out.push({
              model: model.name, field: f.name,
              message: `${model.name}.${f.name} is optional and @unique, so any number of rows may hold ` +
                `null. The constraint applies only to rows that have a value.`,
            })
      return out
    },
  },

  {
    id:       'index-another-index-already-covers',
    severity: 'info',
    title:    'an index a longer one already answers',
    blurb:    'SQLite uses an index for any PREFIX of its columns, so @@index([a]) beside @@index([a, b]) ' +
              'is never chosen and @@index([email]) on a column that is already @unique duplicates the ' +
              'index the constraint built. Each one is a second B-tree written on every insert and update ' +
              'for no read it can serve. A @@softDelete model is exempt and that is not a hedge: there ' +
              'ddl.js emits every @@index WHERE deletedAt IS NULL and every UNIQUE in full, so the short ' +
              'one is a different, smaller index rather than a duplicate.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        // On a soft-delete model the two are not the same index: `createIndexes`
        // appends WHERE deletedAt IS NULL to every @@index and to nothing else,
        // so @@index([a]) beside @@unique([a, b]) is the smaller partial index
        // over exactly the rows an ordinary read wants. Measured on basecamp,
        // where this rule's first cut told it to delete nine of those.
        if (modelAttr(model, 'softDelete')) continue

        const indexes = (model.attributes ?? [])
          .filter(a => (a.kind === 'index' || a.kind === 'uniqueIndex') && a.fields?.length)

        for (const idx of indexes) {
          if (idx.kind !== 'index') continue          // a unique index is a constraint, not a choice
          const cols = idx.fields.join(', ')

          const single = idx.fields.length === 1
            ? (model.fields ?? []).find(f => f.name === idx.fields[0] && (has(f, 'unique') || has(f, 'id')))
            : null
          if (single) {
            out.push({
              model: model.name, field: idx.fields[0],
              message: `@@index([${cols}]) on ${model.name} duplicates the index ` +
                `${has(single, 'id') ? '@id' : '@unique'} already builds on that column.`,
            })
            continue
          }

          const longer = indexes.find(other =>
            other !== idx &&
            other.fields.length > idx.fields.length &&
            idx.fields.every((c, i) => other.fields[i] === c))
          if (longer)
            out.push({
              model: model.name, field: idx.fields[0],
              message: `@@index([${cols}]) on ${model.name} is a prefix of ` +
                `@@${longer.kind === 'index' ? 'index' : 'unique'}([${longer.fields.join(', ')}]), ` +
                `which SQLite already uses for it.`,
            })
        }
      }
      return out
    },
  },

  {
    id:       'declared-and-unreferenced',
    severity: 'info',
    title:    'a declaration nothing references',
    blurb:    'An enum, type, trait, function, valueset or claim nothing names. Usually a rename that left the ' +
              'old declaration behind, but a type may legitimately exist for an API payload the seed ' +
              'never stores, which is reported as external rather than as a finding.',
    run(schema) {
      const referenced = new Set()
      for (const owner of [...(schema.models ?? []), ...(schema.views ?? []), ...(schema.types ?? [])])
        for (const f of owner.fields ?? []) {
          if (f.type?.name) referenced.add(f.type.name)
          for (const a of f.attributes ?? []) if (a.kind === 'type' && a.name) referenced.add(a.name)
        }
      const out = []
      for (const e of schema.enums ?? [])
        if (!referenced.has(e.name))
          out.push({ model: e.name, field: null, message: `enum ${e.name} is declared and no field uses it.` })
      // A type has a second consumer this cannot see: Junction's validateInput
      // names one from a service's `methods:`, so an unreferenced type is a
      // question rather than a finding, and the message has to say which.
      for (const t of schema.types ?? [])
        if (!referenced.has(t.name))
          out.push({ model: t.name, field: null, external: true,
            message: `type ${t.name} is not used by any Json @type(${t.name}). That is only half the answer — a service may name it as an \`input:\`, which is outside the schema and invisible here.` })
      // The other direction is a parse-time refusal, so this is the only half
      // that can be silent: a claim nothing names is a claim the app is still
      // resolving per request for nobody, and after a rename it is the reason
      // a policy that reads correctly denies every reader (`FJS-666`).
      const usedClaims = authClaimsUsed(schema)
      for (const c of schema.claims ?? [])
        if (!usedClaims.has(c))
          out.push({ model: null, field: null,
            message: `claim ${c} is declared and no @@allow, @@deny or @@scope reads auth().${c}.` })
      return out
    },
  },

  {
    id:       'materialized-view-full-refresh',
    severity: 'info',
    title:    'a materialized view is rebuilt in full on every row written to its sources',
    blurb:    '@@refreshOn installs INSERT, UPDATE and DELETE triggers on each source table, and each ' +
              'one runs DELETE + the whole @@sql again. SQLite fires a row trigger per row, so the ' +
              'cost is one full recomputation per row written, inside the writing transaction.',
    run(schema) {
      const out = []
      for (const view of schema.views ?? []) {
        if (!view.materialized || !(view.refreshOn ?? []).length) continue
        const sources = view.refreshOn.join(', ')
        out.push({
          model: view.name, field: null,
          message: `${view.name} is @@materialized on ${sources}. The refresh is a full rebuild — DELETE plus the whole @@sql — and it runs once per ROW written to ${view.refreshOn.length > 1 ? 'any of those tables' : 'that table'}, synchronously, inside the write's own transaction. A createMany of 10,000 rows therefore re-aggregates ${view.refreshOn.length > 1 ? 'the sources' : 'the source'} 10,000 times. That is the right trade where the sources take single writes and a stale answer is unacceptable, and the wrong one wherever bulk writes or a large source table are ordinary — there, drop @@refreshOn and keep @@materialized — the table is then rebuilt only when db.${view.name}.refresh() is called, which is the same aggregate at a cost somebody chose — or drop @@materialized and read the plain view.`,
        })
      }
      return out
    },
  },

  {
    id:       'sync-reference-to-a-server-assigned-id',
    severity: 'warn',
    title:    'a queued write references a model whose id only the server can assign',
    blurb:    '@@sync says a write may be made with no server reachable. Two of them in one session is the ' +
              'ordinary case — a parent and then its children — and the child has to name a parent that ' +
              'has no id yet, because the id is assigned by the INSERT that has not happened. Unless the ' +
              'parent declares an id the client can mint, there is nothing to write in the foreign key.',
    run(schema) {
      const out = []
      const models = schema.models ?? []
      const byName = new Map(models.map(m => [m.name, m]))

      for (const child of models) {
        if (!syncsWrites(child)) continue
        for (const f of child.fields ?? []) {
          // The OWNING side only — the back-reference carries no foreign key, so
          // it is the same relation read from the end that has nothing to write.
          const rel = (f.attributes ?? []).find(a => a.kind === 'relation' && a.fields?.length)
          if (!rel || f.type?.kind !== 'relation') continue

          const parent = byName.get(f.type.name)
          // A parent that is not created offline already exists and already
          // has an id. Nothing is owed here.
          if (!parent || !createsOffline(parent)) continue
          if (mintableIdField(parent)) continue

          const idField = (parent.fields ?? []).find(x => has(x, 'id'))
          out.push({
            model: parent.name, field: idField?.name ?? 'id',
            message: `${parent.name} declares @@sync and ${child.name}.${f.name} references it, but ` +
              `${parent.name}.${idField?.name ?? 'id'} is assigned by the server. A ${child.name} made in ` +
              `the same offline session has nothing to put in ${rel.fields.join(', ')}, because the ` +
              `${parent.name} it belongs to is still in the queue. Declare an id the client can mint — ` +
              `${idField?.name ?? 'id'} String @id @default(uuid()) — and both writes drain in order with ` +
              `the reference already correct. Keep it as it stands only where a ${parent.name} is never ` +
              `created offline, which @@sync on it says is not the case.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'sync-file-with-no-key-to-attach-to',
    severity: 'warn',
    title:    'a syncable model carries bytes and has no key a client can state',
    blurb:    'A write held on a device is replayed in two halves — the row, then its bytes as a patch ' +
              'naming that row. The patch needs an id, and a model whose @id only the server assigns has ' +
              'none until the row has landed, so a write carrying a file is not held at all.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        if (!createsOffline(model)) continue
        if (mintableIdField(model)) continue
        for (const f of model.fields ?? []) {
          if (f.type?.name !== 'File') continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name} declares @@sync and ${model.name}.${f.name} is a File, but this ` +
              `model's key is the server's to assign. The bytes are replayed as a patch naming the row, ` +
              `and offline there is no row and no id — so a write carrying ${f.name} is not held, and ` +
              `fails the way it would with no @@sync at all. Give the model an id the client can mint — ` +
              `id String @id @default(uuid()) — or accept that this model's files need a network.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'sync-required-file',
    severity: 'warn',
    title:    'a required File on a syncable model cannot be written offline',
    blurb:    'The row half of a held write replays WITHOUT its bytes — that is what makes a small ' +
              'correction independent of a large photograph. A File column that is required therefore ' +
              'has no value on the replayed create, and the boundary refuses the row the device thought ' +
              'it had saved.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        if (!createsOffline(model)) continue
        for (const f of model.fields ?? []) {
          if (f.type?.name !== 'File' || isOptional(f) || hasDefault(f)) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} is a required File on a model that declares @@sync. A held ` +
              `write replays the row first and its bytes after, so the create arrives with no ${f.name} ` +
              `and is refused — offline, this model cannot be created at all. Make it optional, which is ` +
              `the truth about a row whose photograph is still on the phone, or drop @@sync from a model ` +
              `whose whole point is the file.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'json-arrow-answers-json',
    severity: 'error',
    title:    'a @generated column reads a JSON path with `->`, which keeps the quotes',
    blurb:    'SQLite has two arrow operators and they differ in one character and in what comes back. ' +
              '`->` answers the JSON REPRESENTATION, so a string member arrives still quoted — the column ' +
              'holds `"Reno"` where the row holds `Reno`, and every comparison against a plain value ' +
              'misses. `->>` answers the SQL value. Nothing catches this downstream: the column builds, ' +
              'an index over it builds, EXPLAIN reports SEARCH ... USING INDEX, and the query returns no ' +
              'rows. `->` also stringifies a number, so an Int member lands in a TEXT column.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? [])
        for (const { field, read } of jsonGeneratedColumns(model)) {
          if (read.op !== '->') continue
          out.push({
            model: model.name, field: field.name,
            message: `${model.name}.${field.name} is generated from \`${read.column} -> '${read.path}'\`, ` +
              `which answers the JSON representation — a string member keeps its quotes, so the stored ` +
              `value is \`"…"\` and a filter comparing it to a plain value matches nothing. An index over ` +
              `this column builds and is used, which is what makes the empty answer look like a working ` +
              `query. Write \`->>\` for the value, or json_extract(), which is the same thing.`,
          })
        }
      return out
    },
  },

  {
    id:       'json-path-outside-the-declared-type',
    severity: 'error',
    title:    'a @generated column reads a member the Json column\'s type does not declare',
    blurb:    'A `Json @type(T)` column has a declared shape and the SQL that reads it is graded against ' +
              'that shape by nothing. A misspelled member is valid SQL over valid JSON: json_extract ' +
              'answers NULL for a path that is not there, so the column is null for every row, forever, ' +
              'and no write is ever refused. The type declaration is the only thing that knows better.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? [])
        for (const { field, read } of jsonGeneratedColumns(model)) {
          const type = typeOfJsonColumn(schema, model, read.column)
          if (!type) continue                       // an untyped Json column declares no members
          const member = topMember(read.path)
          if (!member) continue                     // a deeper path is not followed
          const declared = (type.fields ?? []).find(m => m.name === member)

          if (!declared) {
            const names = (type.fields ?? []).map(m => m.name).join(', ')
            out.push({
              model: model.name, field: field.name,
              message: `${model.name}.${field.name} reads '${read.path}' out of ${read.column}, and ` +
                `type ${type.name} declares no member '${member}'. The read is legal SQL and answers ` +
                `NULL on every row rather than failing, so the column is empty for the life of the ` +
                `table with nothing saying why. ${type.name} declares: ${names}.`,
            })
            continue
          }

          // The member's declared type and the column's are two statements about
          // one value, and `->>` preserves the JSON type — so an Int member in a
          // String column arrives as text and sorts and compares as text.
          const want = declared.type?.name
          const got  = field.type?.name
          if (want && got && want !== got && !declared.type?.array)
            out.push({
              model: model.name, field: field.name, severity: 'warn',
              message: `${model.name}.${field.name} is ${got} and reads ${type.name}.${member}, which is ` +
                `declared ${want}. \`->>\` and json_extract both preserve the JSON type, so the value ` +
                `arrives as ${want.toLowerCase()} and is stored in a ${got} column — it then orders and ` +
                `compares the way ${got} does, which for a number in TEXT puts 10 before 9.`,
            })
        }
      return out
    },
  },

  {
    id:       'index-over-a-json-document',
    severity: 'warn',
    title:    'an index over a Json column indexes the document, not anything inside it',
    blurb:    'The column holds one serialized document, so the index holds one entry per document — ' +
              'which answers *this exact document* and nothing else. A path filter cannot use it: ' +
              'json_extract() is opaque to the planner, so the query is a full scan with the index sitting ' +
              'beside it being written on every insert. What indexes a path is a @generated column over ' +
              'that path with an @@index on THAT.',
    run(schema) {
      const out = []
      for (const model of schema.models ?? []) {
        const jsonCols = new Set((model.fields ?? [])
          .filter(f => f.type?.name === 'Json' && !f.type?.array)
          .map(f => f.name))
        if (!jsonCols.size) continue

        for (const attr of model.attributes ?? []) {
          if (attr.kind !== 'index' && attr.kind !== 'uniqueIndex' && attr.kind !== 'partialUnique') continue
          for (const name of attr.fields ?? []) {
            if (!jsonCols.has(name)) continue
            const word = attr.kind === 'index' ? '@@index' : '@@unique'
            // A UNIQUE over a document is a real constraint and is not this
            // warning's business; what it cannot do is serve a path lookup.
            const why = attr.kind === 'index'
              ? `it answers an equality test against the whole document and nothing else`
              : `it constrains the whole document, which may be what was meant — it still cannot serve a path lookup`
            out.push({
              model: model.name, field: name,
              message: `${word} names ${model.name}.${name}, a Json column, so ${why}. A filter through a ` +
                `path compiles to json_extract(), which the planner cannot match to this index, so those ` +
                `reads stay full scans while every write pays for the index. Extract the path into a ` +
                `@generated column and index that.`,
            })
          }
        }
      }
      return out
    },
  },

  {
    id:       'unit-in-the-column-name',
    severity: 'info',
    title:    'the unit is in the identifier, where nothing can read it',
    blurb:    'timeoutSeconds Int states the unit and states it to a human only — no form renders it, ' +
              'no agent describing the model repeats it, and nothing checks that the value being written ' +
              'was measured in the same thing. @unit(s) puts the fact where those can reach it, and the ' +
              'name goes back to being the name. It changes no stored value: a unit declares what the ' +
              'number counts, it does not convert it.',
    run(schema) {
      const out = []
      // The suffix a developer actually writes, mapped to the symbol the
      // language knows. Written out rather than derived from MEASURE_UNITS,
      // because the two spellings are different things: `Seconds` is English
      // and `s` is the unit, and the mapping between them is not a rule any
      // table here holds. Single letters and short words that are also
      // ordinary English are deliberately absent — `In` would fire on
      // `signedIn` and `loggedIn`, which is how advice stops being read.
      const SUFFIXES = {
        Millis: 'ms', Ms: 'ms', Seconds: 's', Secs: 's', Minutes: 'min', Mins: 'min',
        Hours: 'h', Hrs: 'h', Days: 'd', Weeks: 'wk', Months: 'mo', Years: 'yr',
        Bytes: 'B', Kb: 'KB', Mb: 'MB', Gb: 'GB', Tb: 'TB',
        Grams: 'g', Mg: 'mg', Kg: 'kg', Lbs: 'lb', Oz: 'oz',
        Mm: 'mm', Cm: 'cm', Km: 'km', Metres: 'm', Meters: 'm', Miles: 'mi', Inches: 'in', Feet: 'ft',
        Percent: '%', Pct: '%',
      }
      for (const model of schema.models ?? []) {
        for (const f of model.fields ?? []) {
          if (f.type?.name !== 'Int' && f.type?.name !== 'Float') continue
          if (f.type?.array) continue
          // A currency IS the unit, so a @money column has already answered
          // this; so has one that declares @unit.
          if (has(f, 'unit') || has(f, 'money')) continue

          const suffix = Object.keys(SUFFIXES).find(x => f.name.endsWith(x) && f.name.length > x.length)
          if (!suffix) continue
          // The suffix has to be a camelCase boundary — `alarms` is not a
          // duration and `holidays` is not a count of days.
          if (!/[a-z0-9]$/.test(f.name.slice(0, -suffix.length))) continue

          const symbol = SUFFIXES[suffix]
          const bare   = f.name.slice(0, -suffix.length)
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}.${f.name} carries its unit in its name, so the only reader of it is a ` +
              `person. Declare it: ${bare} ${f.type.name} @unit(${symbol}) — the value is unchanged, and ` +
              `the unit then reaches the generated form, the JSON Schema and anything describing this ` +
              `model. Renaming the column is a migration, so keep the name and add the attribute if the ` +
              `rename is not worth it.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'check-without-an-operation-in-a-write-rule',
    severity: 'warn',
    title:    'a bare check() in a write rule asks the parent the same write',
    blurb:    'check(rel) with no operation takes the operation of the rule it sits in, so ' +
              "@@allow(create, check(inbox)) asks whether the caller may create an INBOX, not whether " +
              'they may see it. Chained, that climbs to whoever may write the root; against a parent held ' +
              'only by @@gate it restricts nothing. Read rules are exempt: there the inherited op is read.',
    run(schema) {
      const out = []
      const checksIn = (node, acc = []) => {
        if (!node || typeof node !== 'object') return acc
        if (Array.isArray(node)) { for (const n of node) checksIn(n, acc); return acc }
        if (node.type === 'check') { acc.push(node); return acc }
        for (const v of Object.values(node)) checksIn(v, acc)
        return acc
      }
      for (const model of schema.models ?? []) {
        for (const a of model.attributes ?? []) {
          if ((a.kind !== 'allow' && a.kind !== 'deny') || a.generated) continue
          const writes = (a.operations ?? []).filter(op => op !== 'read')
          if (!writes.length) continue
          for (const c of checksIn(a.expr)) {
            if (c.operation) continue
            const target = model.fields?.find(f => f.name === c.field)?.type?.name ?? c.field
            const ops    = writes.join(', ')
            out.push({
              model: model.name, field: c.field,
              message: `${model.name}: @@${a.kind}('${a.operations.join(', ')}', …) holds check(${c.field}) with no ` +
                `operation, so it asks whether the caller may ${ops} the ${target} — not whether they may see ` +
                `it. Write check(${c.field}, 'read') for "a member of it", or check(${c.field}, '${writes[0]}') ` +
                `to keep the inherited question and say so. A ${target} held by @@gate alone answers a delegated ` +
                `write as no restriction at all.`,
            })
          }
        }
      }
      return out
    },
  },
  {
    id:       'write-policy-reads-a-parent-without-post-update',
    severity: 'warn',
    title:    'a create or update policy reads a parent through a key the caller can move, with no post-update beside it',
    blurb:    "An 'update' policy compiles to a WHERE over the row as it IS, so a PATCH moving the foreign " +
              "key into somebody else's parent is graded against the parent the row is leaving and admitted. " +
              "Only @@allow(postUpdate, …) reads the row as it WOULD BE, and 'all' includes it where " +
              "'update' and 'write' do not. A create policy naming the same parent is refused for a new row " +
              'and bypassed by a move.',
    run(schema) {
      const out = []
      const sealing = sealingModels(schema)
      const readsOf = (node, acc = new Set()) => {
        if (!node || typeof node !== 'object') return acc
        if (Array.isArray(node)) { for (const n of node) readsOf(n, acc); return acc }
        // A chain reads its first parent through this row's key as one hop does.
        if (node.type === 'path' && node.rel) acc.add(node.via?.[0] ?? node.rel)
        if (node.type === 'some' && node.via) acc.add(node.via[0])
        if (node.type === 'check' && node.field) acc.add(node.field)
        for (const v of Object.values(node)) readsOf(v, acc)
        return acc
      }
      for (const model of schema.models ?? []) {
        const allows = (model.attributes ?? []).filter(a => a.kind === 'allow' && !a.generated)
        if (!allows.some(a => a.operations?.includes('update'))) continue
        if (allows.some(a => a.operations?.includes('postUpdate'))) continue
        const seen = new Set()
        for (const allow of allows) {
          if (!allow.operations?.some(op => op === 'create' || op === 'update')) continue
          for (const rel of readsOf(allow.expr)) {
            const field = model.fields?.find(f => f.name === rel)
            const fks   = field?.attributes?.find(a => a.kind === 'relation')?.fields
            if (field?.type?.kind !== 'relation' || field.type.array || !fks?.length || seen.has(rel)) continue
            // `@system` and a create-only `@immutable` are refused by name in an update payload.
            const movable = fks.filter(name => {
              const fk = model.fields.find(f => f.name === name)
              return !(fk && (has(fk, 'system') || frozenAtCreate(fk, model, sealing)))
            })
            if (!movable.length) continue
            seen.add(rel)
            out.push({
              model: model.name, field: movable[0],
              message: `${model.name}.${movable[0]}: a policy reads ${rel} through ${movable.join(', ')}, which a caller ` +
                `may write, and ${model.name} declares no @@allow(postUpdate, …). An 'update' policy grades the row ` +
                `before the write, so a PATCH moving ${movable[0]} into another ${field.type.name} is admitted by the ` +
                `${field.type.name} the row is leaving. Add @@allow(postUpdate, …) naming the same ${rel} condition, ` +
                `or make ${movable[0]} @immutable.`,
            })
          }
        }
      }
      return out
    },
  },
  {
    id:       'anonymous-create-auth-default',
    severity: 'warn',
    title:    'a public create on a model whose required column defaults to auth()',
    blurb:    'A required column with @default(auth().id) is filled from the signed-in principal. ' +
              'With create at level 0 a visitor has none, so the runtime refuses the create (401, ' +
              'naming the field) unless the visitor states the column — and a visitor naming a user ' +
              'it cannot read is refused too. A `claim … bearer` is exempt: the link or widget ' +
              'principal carrying it grades at 0. Raise the create level, or make the column optional.',
    run(schema) {
      const out = []
      // A bare claim stays flagged: it may be a signed-in member's, which a visitor lacks (`FJS-D1134`).
      const bearers = new Set(schema.bearerClaims ?? [])
      for (const model of schema.models ?? []) {
        if (gateOf(model)?.create !== 0) continue
        for (const f of model.fields ?? []) {
          if (f.type.optional || f.type.kind === 'relation' || f.type.kind === 'implicitM2M') continue
          const def = (f.attributes ?? []).find(a => a.kind === 'default')
          // `generated` marks the tenancy stamp, which the claim fills for a visitor too.
          if (def?.value?.kind !== 'call' || def.value.fn !== 'auth' || def.generated) continue
          if (bearers.has(def.value.field)) continue
          out.push({
            model: model.name, field: f.name,
            message: `${model.name}: @@gate gives create level 0 while ${f.name} is required and defaults to ` +
              `auth().${def.value.field}, so a visitor's create is refused 401 naming ${f.name}. ` +
              `Raise the create level to 1 or more, or make ${f.name} optional.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'anonymous-beside-logged',
    severity: 'warn',
    title:    'an @@anonymous model in a schema where other models log their writes',
    blurb:    'An anonymous row has no writer, and a log on ANOTHER model can give it one back: the ' +
              'logged write carries the actor and a millisecond clock, and the two tables line up in ' +
              'order (FJS-D349). The client refuses the pairing inside one transaction; nothing ' +
              'refuses a roster logged in a separate one. Ask whether any model named here is written ' +
              'when someone answers.',
    run(schema) {
      const models = schema.models ?? []
      const logsWrites = m =>
        (m.attributes ?? []).some(a => a.kind === 'trail' && a.writes) ||
        (m.fields ?? []).some(f => (f.attributes ?? []).some(a => a.kind === 'trail' && a.writes))
      const logged = models.filter(m => !m.attributes?.some(a => a.kind === 'anonymous') && logsWrites(m))
      if (!logged.length) return []

      // The owning side of each relation a model holds: the models its foreign keys point at.
      const parentsOf = m => new Set((m.fields ?? [])
        .filter(f => f.type?.kind === 'relation' &&
          (f.attributes ?? []).some(a => a.kind === 'relation' && a.fields?.length))
        .map(f => f.type.name))

      return models.filter(m => m.attributes?.some(a => a.kind === 'anonymous')).map(m => {
        // A roster flipped when someone answers hangs off the same parent as the answer, or off
        // the answer itself; auth's Session shares neither, so it goes in the note.
        const mine  = parentsOf(m)
        const near  = logged.filter(l => {
          const theirs = parentsOf(l)
          return theirs.has(m.name) || mine.has(l.name) || [...mine].some(p => theirs.has(p))
        })
        const named = near.length ? near : logged
        const rest  = near.length ? logged.filter(l => !near.includes(l)) : []
        return {
          model: m.name,
          message: `${m.name}: @@anonymous, while ${named.map(l => l.name).join(', ')} log${named.length === 1 ? 's' : ''} ` +
            `writes with the actor and a millisecond clock. A model written in the same request as a ${m.name} ` +
            `row (a roster flipped when someone answers) re-attributes it by order, so the client refuses the ` +
            `pair inside one transaction and cannot see a separate one. Drop the log from any such model, or ` +
            `confirm none is written when a ${m.name} is.` +
            (rest.length ? ` Also logged: ${rest.map(l => l.name).join(', ')}.` : ''),
        }
      })
    },
  },

  {
    id:       'anonymous-quiets-its-transaction',
    severity: 'info',
    title:    'a transaction that writes an @@anonymous row announces none of its other writes',
    blurb:    'An event for a row written beside an anonymous one names who answered at the instant ' +
              'the anonymous table grows, so the client drops it: no tap, onEvent hook or ' +
              'cross-process subscriber hears it (FJS-D1704). A screen watching such a model ' +
              'refetches to see the change.',
    run(schema) {
      const anonymous = m => m.attributes?.some(a => a.kind === 'anonymous')
      const models = schema.models ?? []
      if (!models.some(m => !anonymous(m))) return []
      return models.filter(anonymous).map(m => ({
        model: m.name,
        message: `${m.name}: @@anonymous, so a transaction that writes a ${m.name} row announces only its ` +
          `${m.name} writes. A model flipped in the same transaction (a roster marked answered) changes ` +
          `with no event; a screen subscribed to it sees the change on its next read.`,
      }))
    },
  },

  {
    id:       'create-reaches-unpickable-relation',
    severity: 'warn',
    title:    'a create policy reaches through a relation the picker cannot be narrowed by',
    blurb:    'A create @@allow that reads a related row (schedule.hostId == auth().id) accepts only some ' +
              'of that model, and a generated picker offers every row the caller can READ. Litestone ' +
              'derives the narrowing for a top-level rel.col == auth().claim conjunct (x-pick-where); ' +
              'any other shape — an ||, an in, a computed value — it cannot state, so the picker offers ' +
              'rows the write refuses unless the related model\'s own read policy already narrows them.',
    run(schema) {
      const byName = new Map((schema.models ?? []).map(m => [m.name, m]))
      const reads  = m => (m?.attributes ?? []).some(a =>
        a.kind === 'allow' && a.operations?.some(op => op === 'read' || op === 'all'))
      const pathsIn = (node, acc = []) => {
        if (!node || typeof node !== 'object') return acc
        if (node.type === 'path' && node.rel)
          acc.push(node.via ? { rel: node.via[0], name: [...node.via.slice(1), node.rel, node.name].join('.') } : node)
        for (const v of Object.values(node)) pathsIn(v, acc)
        return acc
      }

      const out = []
      for (const model of schema.models ?? []) {
        const allows = (model.attributes ?? []).filter(a => a.kind === 'allow' && a.operations?.includes('create'))
        if (!allows.length) continue
        const pinned = pickWhere(model)
        const seen   = new Set()
        for (const allow of allows) {
          for (const { rel, name } of pathsIn(allow.expr)) {
            const field = (model.fields ?? []).find(f => f.name === rel)
            const fk    = field?.attributes?.find(a => a.kind === 'relation')?.fields
            if (field?.type?.kind !== 'relation' || field.type.array || fk?.length !== 1) continue
            if (pinned[fk[0]]?.[name] || seen.has(rel)) continue
            const target = byName.get(field.type.name)
            if (reads(target)) continue
            seen.add(rel)
            out.push({
              model: model.name, field: fk[0],
              message: `${model.name}.${fk[0]}: a create @@allow reads ${rel}.${name}, so the write accepts only some ` +
                `${field.type.name} rows, and ${field.type.name} has no read @@allow to narrow what a picker over ` +
                `${fk[0]} lists. Narrow ${field.type.name}'s read policy, or give the field an optionsQuery where: ` +
                `stating the same rows.`,
            })
          }
        }
      }
      return out
    },
  },

  {
    id:       'create-allow-blind-to-a-read-ruled-parent',
    severity: 'warn',
    title:    'a create rule admits a caller the row\'s other foreign key refuses',
    blurb:    'A foreign key is a read (FJS-D576): a create naming a parent its caller cannot read is ' +
              'refused as naming no such row, after the create @@allow has admitted it. A rule that ' +
              'admits through one relation (job.runnerId == auth().runnerId) while the row also names ' +
              'a parent with its own read rule admits only the callers that parent\'s read rule admits ' +
              'too — a runner on a private repository never. Make the parent\'s read rule admit that ' +
              'caller, or write the row asSystem() after the app\'s own check of the same thing; ' +
              'where only callers who read the parent are meant, check(rel) in the rule says so.',
    run(schema) {
      const byName = new Map((schema.models ?? []).map(m => [m.name, m]))
      // A parent its every reader may not see: a read rule filters it, a read
      // gate of 8 is system-only, and a model declaring no gate and no rule is
      // system-only by default. Allows OR together, so one `@@allow(read, true)`
      // with no read @@deny filters nothing.
      const readRuled = p => {
        const rules = (p?.attributes ?? []).filter(a => (a.kind === 'allow' || a.kind === 'deny') && !a.generated)
        const gate  = gateOf(p)
        const onRead = a => a.operations?.includes('read')
        const open   = rules.some(a => a.kind === 'allow' && onRead(a) && a.expr?.type === 'literal' && a.expr.value === true) &&
          !rules.some(a => a.kind === 'deny' && onRead(a))
        const ruled  = rules.some(onRead) && !open
        if (!gate) return !rules.length || ruled
        return gate.read >= 8 || ruled
      }
      // A disjunct that never touches the relation admits a caller who has not
      // been asked about the parent at all. The key compared to a claim
      // (cartId == auth().cartId) names the caller's own parent, so it counts
      // as asked; compared to another row's column it does not.
      const pins = (a, b, fks) => a?.type === 'field' && fks.includes(a.name) && b?.type === 'auth'
      const reads = (n, rel, fks) => {
        if (!n || typeof n !== 'object') return false
        if (n.type === 'or') return reads(n.left, rel, fks) && reads(n.right, rel, fks)
        if ((n.type === 'path' || n.type === 'some') && (n.via?.[0] ?? n.rel) === rel) return true
        if (n.type === 'check' && n.field === rel) return true
        if (n.type === 'compare' && (pins(n.left, n.right, fks) || pins(n.right, n.left, fks))) return true
        return Object.values(n).some(v => Array.isArray(v) ? v.some(x => reads(x, rel, fks)) : reads(v, rel, fks))
      }
      const stamped = f => (f?.attributes ?? []).some(a =>
        a.kind === 'createdBy' || (a.kind === 'default' && a.value?.kind === 'call' && a.value.fn === 'auth'))

      const out = []
      for (const model of schema.models ?? []) {
        const allows = (model.attributes ?? []).filter(a => a.kind === 'allow' && !a.generated && a.operations?.includes('create'))
        if (!allows.length) continue
        for (const field of model.fields ?? []) {
          const fks = field.attributes?.find(a => a.kind === 'relation')?.fields
          if (field.type?.kind !== 'relation' || field.type.array || !fks?.length) continue
          const cols = fks.map(k => model.fields.find(f => f.name === k))
          // An optional key is named only by a caller choosing a parent, which
          // is the ruling's intent rather than a rule nobody can pass.
          if (cols.every(stamped) || cols.every(f => f?.type?.optional)) continue
          const parent = byName.get(field.type.name)
          if (!readRuled(parent)) continue
          const blind = allows.find(a => !reads(a.expr, field.name, fks))
          if (!blind) continue
          out.push({
            model: model.name, field: fks.join(', '),
            message: `${model.name}.${fks.join(', ')}: @@allow(create, ${policyExprToString(blind.expr)}) admits a ` +
              `caller without reading ${field.name}, and ${parent.name} restricts who reads it — a foreign key is a ` +
              `read (FJS-D576), so that caller naming a ${parent.name} it cannot read is refused as naming no ` +
              `${parent.name}. Make ${parent.name}'s read rule admit the caller, or write the row asSystem() after ` +
              `the app's own check; if only callers who read it are meant, say so with check(${field.name}) in the rule.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'read-allow-hides-tenant-members',
    severity: 'warn',
    title:    'a read @@allow written for a claim the tenant\'s members do not carry hides the model from them',
    blurb:    'Under row tenancy a read @@allow is the WHOLE of who reads, not an addition to the ' +
              'tenant\'s scope: the generated @@deny still narrows to the tenant, and the allow then ' +
              'admits only the rows it names. One that compares a row to a claim only some principals ' +
              'carry (a share-link or widget bearer claim) reads as "and the link\'s holder may read ' +
              'this one", and is "only the link\'s holder" — every member reads an empty screen.',
    run(schema) {
      let names
      try { names = buildClaimSet(schema).names } catch { return [] }
      const tenantClaim = schema.tenancy?.claim ?? null
      // A claim a signed-in member's principal carries: the framework's, the @@auth
      // model's and the tenant's own. Only a declared `claim` is anyone's guess.
      const bearer = n => n !== tenantClaim && ['claim', 'declared'].includes(names.get(n))

      const reach = (node, acc = { claims: [], row: false }) => {
        if (!node || typeof node !== 'object') return acc
        if (node.type === 'auth') acc.claims.push(node.field ?? 'id')
        if (node.type === 'field' || node.type === 'path') acc.row = true
        for (const v of Object.values(node)) reach(v, acc)
        return acc
      }
      const branches = (node) => node?.type === 'or' ? [...branches(node.left), ...branches(node.right)] : [node]

      const out = []
      for (const model of schema.models ?? []) {
        const scoped = (model.attributes ?? []).some(a => a.kind === 'deny' && a.generated === 'tenancy')
        if (!scoped) continue
        const reads = (model.attributes ?? []).filter(a =>
          a.kind === 'allow' && a.operations?.some(op => op === 'read' || op === 'all'))
        if (!reads.length) continue
        const claims = new Set()
        // A branch a member can satisfy: it reads no claim a bearer carries, or it
        // never asks a ROW (`auth().memberRole != null` admits the whole tenant).
        const admitsMembers = reads.some(a => branches(a.expr).some(b => {
          const r = reach(b)
          if (!r.row || !r.claims.some(bearer)) return true
          r.claims.filter(bearer).forEach(c => claims.add(c))
          return r.claims.some(c => !bearer(c))
        }))
        if (admitsMembers || !claims.size) continue
        const list = [...claims].map(c => `auth().${c}`).join(', ')
        out.push({
          model: model.name,
          message: `${model.name} is scoped by the tenant, and every read @@allow on it compares a row to ${list}, ` +
            `which a member of the tenant does not carry. An allow is the whole of who reads, so members read nothing. ` +
            `Add a branch for them: ${tenantClaim ? `${tenantClaim} == auth().${tenantClaim}` : 'auth().memberRole != null'} || …`,
        })
      }
      return out
    },
  },

  {
    id:       'allow-needs-bearer-claim-under-gate',
    severity: 'warn',
    title:    'an @@allow only a bearer can satisfy sits under a gate a bearer cannot pass',
    blurb:    'A `claim … bearer` is carried by a principal the app mints for a link or widget ' +
              'holder, and that principal grades at STRANGER(0). When every @@allow for ' +
              'an operation reads only such claims and the gate for that operation is above 0, the gate ' +
              'refuses the one caller who could satisfy the rule, and whoever passes the gate carries no ' +
              'claim and fails it. The rule never holds and nothing else says so. Lower the gate to 0 ' +
              'and let the rule decide, or add a branch the gated callers can satisfy.',
    run(schema) {
      // Only a claim the schema marks `bearer` (`FJS-D1134`): a bare one may be
      // a signed-in member's, emitted by a resolver advise cannot see.
      const bearers = new Set(schema.bearerClaims ?? [])
      const bare = n => bearers.has(n)

      const authRefs = (node, acc = []) => {
        if (!node || typeof node !== 'object') return acc
        if (node.type === 'auth') acc.push(node.field ?? 'id')
        for (const v of Object.values(node)) authRefs(v, acc)
        return acc
      }
      const branches = node => node?.type === 'or' ? [...branches(node.left), ...branches(node.right)] : [node]

      const out = []
      for (const model of schema.models ?? []) {
        const gate = gateOf(model)
        if (!gate) continue
        for (const op of ['read', 'create', 'update', 'delete']) {
          if (!(gate[op] > 0)) continue
          const allows = (model.attributes ?? []).filter(a =>
            a.kind === 'allow' && a.operations?.some(o => o === op || o === 'all'))
          if (!allows.length) continue
          const claims = new Set()
          // A branch that names no claim, or a claim a signed-in caller carries, is one the gated can pass.
          const live = allows.some(a => branches(a.expr).some(b => {
            const refs = authRefs(b)
            if (!refs.length || !refs.every(bare)) return true
            refs.forEach(c => claims.add(c))
            return false
          }))
          if (live) continue
          const list = [...claims].map(c => `auth().${c}`).join(', ')
          out.push({
            model: model.name,
            message: `${model.name}: every @@allow for ${op} reads only ${list}, which a bearer carries, and @@gate ` +
              `requires level ${gate[op]} for ${op}. A bearer grades at 0 and is refused at the gate; a caller ` +
              `who passes the gate carries no ${list}, so the rule admits nobody. Lower the ${op} gate to 0 ` +
              `or add a branch the gated callers can satisfy.`,
          })
        }
      }
      return out
    },
  },

  {
    id:       'deny-reads-nullable-column',
    severity: 'warn',
    title:    'an @@deny compares a column that can be NULL, and a NULL row is refused',
    blurb:    'SQL compares with three values and a `@@deny` fires on TRUE and on UNKNOWN alike, so ' +
              '`@@deny(\'update\', ok == false)` over an optional `ok` refuses every row where `ok` is ' +
              'NULL, not only the ones where it is false. `x == null` is the one compare that answers a ' +
              'boolean. Say what NULL does: `ok != null && ok == false` to let a NULL row through, or ' +
              '`ok == null || ok == false` to refuse it on purpose.',
    run(schema) {
      const branches = (node, type) => node?.type === type ? [...branches(node.left, type), ...branches(node.right, type)] : [node]
      const nullTest = (node, op) => node?.type === 'compare' && node.op === op &&
        node.right?.type === 'literal' && node.right.value === null && node.left?.type === 'field'
      const isNull = node => node?.type === 'literal' && node.value === null

      const out = []
      for (const model of schema.models ?? []) {
        const nullable = new Set((model.fields ?? [])
          .filter(f => f.type?.kind === 'scalar' && f.type.optional && !f.type.array).map(f => f.name))
        if (!nullable.size) continue

        for (const attr of model.attributes ?? []) {
          if (attr.kind !== 'deny' || attr.generated) continue
          const hit = new Set()
          // A conjunct `f != null` or a disjunct `f == null` is the rule stating what NULL does.
          const visit = (node, said) => {
            if (!node || typeof node !== 'object') return
            if (node.type === 'and' || node.type === 'or') {
              const op   = node.type === 'and' ? '!=' : '=='
              const list = branches(node, node.type)
              const next = new Set([...said, ...list.filter(b => nullTest(b, op)).map(b => b.left.name)])
              for (const b of list) visit(b, next)
              return
            }
            if (node.type === 'not') return visit(node.expr, said)
            if (node.type !== 'compare' || isNull(node.left) || isNull(node.right)) return
            for (const side of [node.left, node.right])
              if (side?.type === 'field' && nullable.has(side.name) && !said.has(side.name)) hit.add(side.name)
          }
          visit(attr.expr, new Set())
          for (const field of hit)
            out.push({
              model: model.name,
              message: `${model.name}: @@deny compares ${field}, which can be NULL, and a deny fires on UNKNOWN, ` +
                `so a row where ${field} is NULL is refused too. Write \`${field} != null && …\` to let a NULL row through, ` +
                `or \`${field} == null || …\` to refuse it on purpose.`,
            })
        }
      }
      return out
    },
  },

  {
    id:       'locked-under-cascade',
    severity: 'warn',
    title:    'a model locked for delete under a cascade makes its parents undeletable',
    blurb:    'A parent delete, or a soft remove, whose cascade would take a row graded 9 for delete is refused, ' +
              'asSystem() included (FJS-D1281), so a parent the cascade reaches the locked model from cannot go ' +
              'while one such row exists. The schema parses, so otherwise the first sign is a delete refused at runtime.',
    run(schema) {
      const out       = []
      const models    = schema.models ?? []
      const relations = buildRelationMap({ ...schema, models })
      const soft      = buildSoftDeleteCascadeMap({ models })
      const shapes    = Object.fromEntries(models.map(m =>
        [m.name, { relations: relations[m.name] ?? {}, softDelete: !!modelAttr(m, 'softDelete') }]))
      const deleteGate = new Map(models.map(m => [m.name, gateOf(m)?.delete ?? 0]))
      const parents    = models.filter(m => deleteGate.get(m.name) < 9).map(m => m.name)
      const deletes    = parents.map(p => cascadeReach(p, shapes))
      const removes    = parents.filter(p => soft[p]).map(p => softCascadeReach(p, shapes))

      for (const { name } of models) {
        if (deleteGate.get(name) !== 9) continue
        const pathsTo = reaches => reaches.map(r => r.get(name)).filter(Boolean)
        const deleted = pathsTo(deletes)
        const removed = pathsTo(removes)
        if (!deleted.length && !removed.length) continue
        const chain  = paths => paths.reduce((a, b) => (b.length > a.length ? b : a)).join(' > ')
        const roots  = paths => paths.map(p => p[0]).join(', ')
        const refused = [
          deleted.length && `a delete of ${roots(deleted)} is refused (onDelete: Cascade, ${chain(deleted)})`,
          removed.length && `a soft remove of ${roots(removed)} is refused (@@softDelete(cascade), ${chain(removed)})`,
        ].filter(Boolean).join(' and ')
        const outs = [
          deleted.length && 'write onDelete: Restrict on the relation if the parent must wait for it, so the schema says what the runtime does',
          removed.length && 'write @keep on the parent\'s list field if the parent may be removed without it',
        ].filter(Boolean).join('; ')
        out.push({
          model: name,
          message: `${name} is @@gate delete 9, so ${refused} while any ${name} row it would take exists, asSystem() ` +
            `included. Grade its delete at 8 if asSystem() may remove it with its parent; ${outs}.`,
        })
      }
      return out
    },
  },
]

/** Every rule, over one schema. */
export function checkRules(schema) {
  const out = []
  // A finding may state its own severity: `gate-over-own-standing` is an error
  // where litestone can see that the model IS the standing, and a question
  // everywhere else, and one rule answering at two levels beats two rules whose
  // conditions have to stay each other's complement.
  for (const rule of RULES)
    for (const finding of rule.run(schema) ?? [])
      out.push({ id: rule.id, severity: finding.severity ?? rule.severity, title: rule.title, ...finding })
  return out
}
