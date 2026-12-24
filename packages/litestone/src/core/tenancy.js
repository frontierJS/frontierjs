// @ts-check
// core/tenancy.js — what a `tenancy { }` block MEANS, resolved once.
//
// The block is parsed in parser.js and desugared there for strategy row; this
// module is the other half — the declaration turned into the values a caller
// can act on: absolute paths, env vars read, defaults filled.
//
// It exists because four readers ask the same question and none of them may
// answer it differently: `createTenantRegistry` (which files, which registry,
// which key), the CLI's `tenant` commands and Studio's tenant switcher, and
// Junction's per-request resolution. Before the block there were three answers
// — a JS call, a partial `litestone.config.js` slice, and nothing at all in the
// schema — so `litestone tenant create` and the running app could disagree
// about where a tenant lives while both looked right.
//
// Precedence is the same everywhere and stated once here: an explicit option
// beats the declaration, which beats the default. A caller passing nothing gets
// what the seed says.

import { resolve, dirname, basename, envVar } from '#host'
import { sharedClaim } from './delegation.js'

const DEFAULTS = {
  dir:      'tenants',
  registry: 'tenants-registry.db',
  maxOpen:  100,
}

// ─── Admitted is not a member ────────────────────────────────────────────────
//
// Under `tenancy { strategy row }` the generated deny reads two claims: the
// tenant claim a MEMBER carries, and this twin, which a caller admitted into the
// tenant without being one of its members carries instead — a guest on the
// roster, a share-link holder. A policy saying `workspaceId == auth().workspaceId`
// reads only the first, so admission never widens the common policy by accident
// and the app grants a guest something narrower on purpose (`FJS-D1100`).
export const tenantAdmission = (/** @type {any} */ claim) => `${claim}Admitted`

// The claim a PLATFORM principal carries: an operator of the app rather than
// somebody holding a role in one tenant, however high (`FJS-D2320`). No policy
// reads it, so it reaches no row; junction asks for it at a method that spans
// tenants.
export const tenantPlatform = (/** @type {any} */ claim) => `${claim}Platform`

export const isUrl = (/** @type {string} */ s) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s)

// { kind:'literal', value } | { kind:'env', var, default } → string | null
function readValue(/** @type {any} */ def, /** @type {any} */ what) {
  if (def == null) return null
  if (def.kind === 'env') {
    const val = envVar(def.var) ?? def.default
    if (!val) throw new Error(`tenancy: ${what} reads env var '${def.var}', which is not set and has no default`)
    return val
  }
  return def.value
}

/**
 * The tenancy declaration, resolved.
 *
 * @param {any}  schema           parsed schema (parseResult.schema)
 * @param {object}  [opts]
 * @param {string|null}  [opts.schemaPath] the .lite file, when the caller has one — relative
 *                                    paths in the block resolve against ITS directory,
 *                                    the same rule the CLI applies to `migrations`
 * @param {any}  [opts.overrides]  explicit values that beat the declaration
 * @returns {any} null when the schema declares no tenancy
 *
 * database → { strategy, dir, registry, maxOpen, key, resolve, places }
 *            places is { [name]: absolute dir }, empty when none is declared
 *            backups is { [name]: absolute dir or url } for each place declaring one
 * row      → { strategy, column, claim, admission, platform }
 */
export function resolveTenancy(schema, { schemaPath = null, overrides = {} } = {}) {
  const t = schema?.tenancy
  if (!t) return null

  const base = schemaPath ? dirname(resolve(schemaPath)) : process.cwd()
  const at   = (/** @type {any} */ p) => (p == null ? null : resolve(base, p))

  // Row tenancy has no `resolve`: the tenant is a claim on the principal, and
  // where a request names it is the app resolver's `tenantFrom` (`FJS-D360`).
  if (t.strategy === 'row') {
    return {
      strategy: 'row',
      column:   overrides.column ?? t.column,
      claim:    overrides.claim  ?? t.claim,
      admission: tenantAdmission(overrides.claim ?? t.claim),
      platform:  tenantPlatform(overrides.claim ?? t.claim),
    }
  }

  // No default: which of a subdomain, a header and a claim names the tenant is
  // a deployment fact nothing can infer, and guessing would route every
  // request at one tenant in silence.
  const resolution = overrides.resolve ?? t.resolve ?? null

  return {
    strategy: 'database',
    dir:      at(overrides.dir      ?? readValue(t.dir,      'dir')      ?? DEFAULTS.dir),
    registry: at(overrides.registry ?? readValue(t.registry, 'registry') ?? DEFAULTS.registry),
    maxOpen:  overrides.maxOpen ?? t.maxOpen ?? DEFAULTS.maxOpen,
    // The key is a SECRET and never a path: it is read as a value, whatever
    // spelling the block used, and resolving it as a path would turn a 64-char
    // hex string into an absolute filename.
    key:      overrides.key ?? readValue(t.key, 'key'),
    resolve:  resolution,
    places:   Object.fromEntries((t.places ?? []).map((/** @type {any} */ p) => [p.name, at(readValue(p.dir, `place ${p.name}`))])),
    // A url stays a url: resolving `s3://eu/app` as a path would back the place
    // up into a local directory named `s3:`.
    backups:  Object.fromEntries((t.places ?? []).filter((/** @type {any} */ p) => p.backup != null).map((/** @type {any} */ p) => {
      const dest = String(readValue(p.backup, `place ${p.name} backup`))
      return [p.name, isUrl(dest) ? dest : at(dest)]
    })),
  }
}

/**
 * Every trail database's copy inside each declared place: a placed tenant's
 * trail entries name a record, an actor and an ip, so they live where its file
 * does, under the declared trail's own name (`FJS-D1727`). The registry opens a
 * placed tenant on these and `backup`/`restore` copy them, so the two cannot
 * disagree about where one is. A tenant in no place keeps the declared path.
 *
 * `name` is `<database>-<place>`: a hyphen no declared database name can hold.
 *
 * @param {any} schema                  parsed schema (parseResult.schema)
 * @param {Record<string, string>} places  `resolveTenancy(...).places`
 * @returns {Array<{ name: string, database: string, place: string, driver: 'trail', path: string }>}
 */
export function placedTrails(schema, places) {
  const trails = (schema?.databases ?? []).filter((/** @type {any} */ d) => d.driver === 'trail' && d.path)
  return Object.entries(places ?? {}).flatMap(([place, dir]) => trails.map((/** @type {any} */ d) => ({
    name:     `${d.name}-${place}`,
    database: d.name,
    place,
    driver:   /** @type {'trail'} */ ('trail'),
    path:     resolve(dir, basename(String(readValue(d.path, `database ${d.name} path`)).replace(/[\\/]+$/, ''))),
  })))
}

/**
 * Which tenant is this request for?
 *
 * The `resolve` half of the declaration, applied. Deliberately takes plain
 * values rather than a request object — Litestone has no HTTP layer and
 * Junction has two transports whose shapes differ, so the caller supplies the
 * three things any of them can produce.
 *
 * @param {any} resolution  { kind: 'subdomain'|'header'|'claim', name }
 * @param {any} from        { host, headers, principal }
 * @returns {string|null}
 */
export function tenantFrom(resolution, { host = null, headers = null, principal = null } = {}) {
  if (!resolution) return null
  switch (resolution.kind) {
    case 'subdomain': {
      if (!host) return null
      // Port first — `acme.example.com:8100` has a colon, and a bare
      // `localhost:8100` must not answer 'localhost' as a tenant.
      const name  = String(host).split(':')[0]
      const parts = name.split('.')
      // `acme.localhost` is TWO labels and is a tenant, because `.localhost` is
      // a reserved TLD (RFC 6761) that every browser and resolver already sends
      // to the loopback. Without this, `resolve subdomain` is the one
      // resolution nobody can develop against: the first thing anyone types is
      // `acme.localhost:8000`, and it answered null — which reads as the
      // registry not knowing the tenant rather than the host never naming one.
      const floor = parts[parts.length - 1] === 'localhost' ? 2 : 3
      if (parts.length < floor) return null
      return parts[0] || null
    }
    case 'header': {
      if (!headers) return null
      const key = String(resolution.name).toLowerCase()
      // Header names are case-insensitive and the two transports disagree about
      // which case they hand over.
      for (const [k, v] of Object.entries(headers))
        if (k.toLowerCase() === key) return v == null ? null : String(v)
      return null
    }
    case 'claim': {
      const v = sharedClaim(principal, resolution.name)
      return v == null ? null : String(v)
    }
    default:
      return null
  }
}

// ─── The column a model carries its tenant in ────────────────────────────────

/**
 * The column a model carries its tenant in under `strategy row`: the one its own
 * `@@tenant(column:)` names, else the block's. Null under no row tenancy and
 * where the model has no such field. `schema.tenancy.column` alone answers wrong
 * for a model naming its own. A `@@tenant(none)` model that carries the column
 * answers it: a membership row spans tenants and is still unique per one.
 * @param {any} schema
 * @param {any} model
 * @returns {string | null}
 */
export function tenantColumnOf(schema, model) {
  const t = schema?.tenancy
  if (t?.strategy !== 'row') return null
  const tag = model?.attributes?.find((/** @type {any} */ a) => a.kind === 'tenant')
  const column = tag?.column ?? t.column
  return model?.fields?.some((/** @type {any} */ f) => f.name === column) ? column : null
}

// ─── The path to a row's tenant ──────────────────────────────────────────────
//
// Under strategy row a model scoped through its parent (`@@tenant(via:)`)
// carries no tenant column: its tenant is the parent's, along the relation its
// generated tenancy deny follows. Write routing, the commitment sweep and
// `$tenantPath` all read it here, so a second walk cannot pick another parent.

/**
 * The belongsTo hops from `modelName` to the model carrying a tenant column,
 * and the column that model carries it in (`tenantColumnOf`), which need not be
 * the block's. No hops when the model carries it itself; null under no row
 * tenancy or when no path reaches one.
 * @param {any} schema
 * @param {Record<string, any>} shapes
 * @param {string} modelName
 * @returns {{ hops: Array<{ field: string, fks: string[], target: string, refs: string[] }>, column: string } | null}
 */
export function tenantHops(schema, shapes, modelName) {
  if (schema?.tenancy?.strategy !== 'row' || !shapes[modelName]) return null
  /** @type {(m: string, seen: Set<string>) => any} */
  const walk = (m, seen) => {
    const column = tenantColumnOf(schema, shapes[m]?.model)
    if (column) return { hops: [], column }
    for (const a of shapes[m]?.model.attributes ?? []) {
      const ref = a.generated === 'tenancy' && a.expr?.type === 'not' && a.expr.expr?.type === 'check' ? a.expr.expr : null
      const rel = ref && shapes[m].relations?.[ref.field]
      if (rel?.kind !== 'belongsTo' || seen.has(rel.targetModel)) continue
      const rest = walk(rel.targetModel, new Set([...seen, rel.targetModel]))
      if (rest) return {
        hops:   [{ field: ref.field, fks: rel.foreignKeys, target: rel.targetModel, refs: rel.referencedKeys }, ...rest.hops],
        column: rest.column,
      }
    }
    return null
  }
  return walk(modelName, new Set([modelName]))
}
