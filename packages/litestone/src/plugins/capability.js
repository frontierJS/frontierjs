// @ts-check
// capability.js — the grid the ladder cannot express, enforced.
//
// A `@@gate` grades WHO is asking on one axis; a capability grades WHAT is being
// asked for, and the two are ANDed with the gate as the floor (`FJS-D146`). Both
// checks therefore fire at the same seam — this plugin's hooks and GatePlugin's
// run off the same twenty-odd call sites, so a read path that grades one grades
// the other and neither can be checked where the other is not.
//
// ─── How this differs from a policy, and why it may ──────────────────────────
//
// A `@@allow` compiles into the WHERE: it FILTERS, and a wrong one is an empty
// screen. A capability THROWS. That is safe here and is not safe there — a policy
// decides WHICH ROWS, so refusing by name would answer *there is a row you may not
// see*, while a capability is verb-scoped and row-independent: `Invoice.void`
// leaks nothing about any invoice. Refusing is also the only useful answer, since
// a caller who does not hold it will not hold it for the next row either.
//
// ─── What asSystem() does to it ──────────────────────────────────────────────
//
// Drops it. A capability is PERMISSION, not scope — the distinction `FJS-519`
// draws — so it goes the way the gate and the row policies go, and unlike the
// tenancy denies, which are scope and survive.
//
// Nothing enforces read unless the model wrote `@@capabilities(all)` (`FJS-D140`):
// a missing write capability announces itself in the error, a missing read one is
// a blank screen, so the silent half is the one you opt into.

import { LitestonePlugin, AccessDeniedError } from '../core/plugin.js'
import { collectNestedOps, collectIncludedModels, collectNamedModels } from './reach.js'
import { capabilityDeclarations } from '../core/capabilities.js'
import { standingCtxs } from '../core/delegation.js'

// The caller's set. `FJS-D151` names it `auth().capabilities`, and `FJS-D149` makes
// it per tenant — so no principal is an empty set rather than a bypass, which is
// what makes an anonymous caller fail closed on a model that declares a grid.
//
// A principal carrying the key as something other than a list is an application
// bug in the resolver that built it, and it is thrown for rather than read as
// nothing: an empty set looks exactly like *this person was granted nothing*, and
// that is a refusal somebody would spend an afternoon debugging in the data.
function heldBy(/** @type {any} */ auth, /** @type {any} */ model) {
  const held = auth?.capabilities
  if (held == null) return EMPTY
  if (held instanceof Set)  return held
  if (Array.isArray(held))  return new Set(held)
  throw new Error(
    `auth().capabilities must be an array or a Set — got ${typeof held}, grading "${model}". ` +
    `The principal resolver that built this caller is what sets it`)
}

const EMPTY = new Set()

// What the caller holds. With a delegate acting, only what both hold.
function heldIn(/** @type {any} */ ctx, /** @type {any} */ model) {
  const pair = standingCtxs(ctx)
  if (!pair) return heldBy(ctx.auth, model)
  const [person, delegate] = pair.map(half => heldBy(half.auth, model))
  return new Set([...person].filter(name => delegate.has(name)))
}

// By brand, as `isGatePlugin`: a second litestone copy's plugin is another class.
const CAPABILITY_PLUGIN = Symbol.for('litestone.capabilityPlugin')
export const isCapabilityPlugin = (/** @type {any} */ p) => p?.[CAPABILITY_PLUGIN] === true

export class CapabilityPlugin extends LitestonePlugin {
  get [CAPABILITY_PLUGIN]() { return true }

  // Nothing read from the schema is kept on the instance. A tenant registry
  // forwards one plugin to every client it opens, and a second onInit on `this`
  // replaced the FIRST client's grid with the second schema's (`FJS-1380`). The
  // declarations live on the client's ctx, which every hook is handed.
  onInit(/** @type {any} */ schema, /** @type {any} */ ctx) {
    ctx.capabilityDecls = capabilityDeclarations(schema)
  }

  _check(/** @type {any} */ model, /** @type {any} */ op, /** @type {any} */ ctx) {
    const decl = ctx.capabilityDecls[model]
    if (!decl) return                       // no grid declared, nothing to hold
    if (ctx.isSystem) return                // permission, not scope
    if (op === 'read' && !decl.read) return // writes-and-moves is the default
    if (op === 'create' && !decl.create) return // the gate admits a stranger (`FJS-D1048`)

    requireCapability(model, op, ctx)
  }

  /**
   * The model-wide `update` grant, required only for the part of the payload no
   * FINER grant covers.
   *
   * A finer tier REPLACES the coarse one for the action it names; it does not
   * add to it. The whole complaint the column tier answers is that *set a
   * variable* arrives bundled with *edit everything else about the environment*
   * — so if writing a `@capability` column ALSO demanded `Model.update`, the
   * grant could still only be handed to somebody who already held the one it
   * was meant to withhold, and the tier would be decoration. Measured that way
   * round first.
   *
   * So an update naming only graded columns is graded by those columns alone. An
   * update naming anything else needs `Model.update` as well, because the rest
   * of the payload is exactly what that grant is about. A write naming NO
   * columns at all (a bare touch) is an ordinary update.
   */
  _checkUpdate(/** @type {any} */ model, /** @type {any} */ args, /** @type {any} */ ctx) {
    const decl = ctx.capabilityDecls[model]
    if (!decl) return
    if (ctx.isSystem) return

    const data = args?.data
    const keys = data && typeof data === 'object' && !Array.isArray(data) ? Object.keys(data) : []

    // Three kinds of key, not two. A transitions field is graded by the MOVE it
    // resolves to, which needs the stored row — so it is checked where the
    // transition is, and is neither graded nor charged to `update` here.
    // Otherwise a grant of `Server.reboot` alone could not reboot anything.
    // A column the call names in `system: [...]` is written by the application,
    // not edited by the caller, so no grant is charged for it, alone or beside
    // other keys (FJS-D1263): a commitment's fire stamps its row as a principal
    // holding no grants. The client has already refused an entry that is not a
    // @system or @guarded column or a move field.
    const named    = new Set(Array.isArray(args?.system) ? args.system : args?.system ? [args.system] : [])
    const graded   = keys.filter(k => decl.columns.has(k))
    const ungraded = keys.filter(k => !decl.columns.has(k) && !decl.transitionFields.has(k) && !named.has(k))

    for (const k of graded) requireCapability(model, k, ctx)
    if (ungraded.length || !keys.length) requireCapability(model, 'update', ctx)
  }

  async onBeforeRead(/** @type {any} */ model, /** @type {any} */ args, /** @type {any} */ ctx) {
    this._check(model, 'read', ctx)
    for (const target of collectIncludedModels(args, model, ctx.shapes))
      this._check(target, 'read', ctx)
    this._checkNamed(model, args, ctx)
  }

  // A related model a where or an orderBy names is read by it (`FJS-4919`).
  _checkNamed(/** @type {any} */ model, /** @type {any} */ args, /** @type {any} */ ctx) {
    for (const m of collectNamedModels(args, model, ctx.shapes).keys())
      if (m !== model) this._check(m, 'read', ctx)
  }

  async onBeforeCreate(/** @type {any} */ model, /** @type {any} */ args, /** @type {any} */ ctx) {
    this._check(model, 'create', ctx)
    for (const { model: m, op } of collectNestedOps(args?.data, model, ctx.shapes))
      this._check(m, op, ctx)
  }

  async onBeforeUpdate(/** @type {any} */ model, /** @type {any} */ args, /** @type {any} */ ctx) {
    this._checkUpdate(model, args, ctx)
    this._checkNamed(model, args, ctx)
    for (const { model: m, op } of collectNestedOps(args?.data, model, ctx.shapes))
      this._check(m, op, ctx)
  }

  async onBeforeDelete(/** @type {any} */ model, /** @type {any} */ args, /** @type {any} */ ctx) {
    this._check(model, 'delete', ctx)
    this._checkNamed(model, args, ctx)
  }
}

/**
 * The one refusal. Exported because two checks live outside this plugin's hooks and
 * must refuse identically: a named move, which is graded where the transition's own
 * `@gate` is, and a `@capability` column, which is graded against the payload.
 *
 * `AccessDeniedError` rather than a class of its own — every layer above already
 * maps it to a 403, and the capability name travels as its own field so a reader
 * does not have to parse the sentence. `required` stays the gate's numeric level
 * and is left absent here.
 */
export function requireCapability(/** @type {any} */ model, /** @type {any} */ action, /** @type {any} */ ctx) {
  const name = `${model}.${action}`
  if (heldIn(ctx, model).has(name)) return
  throw new AccessDeniedError(
    `You do not hold the "${name}" capability`,
    { model, operation: action, capability: name })
}

/**
 * The escalation guard: **you may only grant what you hold**.
 *
 * A property of the COLUMN rather than a predicate each application restates
 * (`FJS-D147`) — a `Capability[]` says what it holds, so the rule comes with it and
 * there is no model that can forget to write it. Without one, a role editor is a
 * route from any tenant administrator to every capability in the application.
 *
 * A SUBSET rather than a comparison of two ranks, and that is the substance. This
 * repo's own hand-written version grades role LEVELS ordinally, so a developer (2)
 * may hand out billing (1) — two sets neither of which contains the other, and a
 * sideways move is invisible to any comparison of two numbers (`FJS-529`).
 *
 * Seeding roles therefore belongs to `asSystem()`: a caller holding nothing can
 * grant nothing, which is the rule working rather than an obstacle to route around.
 *
 * Separation of duties — *the person who administers access must not use it* — is
 * the real exception this forbids, it is squarely in the 20%, and the hatch is a
 * service method that writes its own rule. `grantable Capability[]` is the shape
 * that would generalize it and is deliberately not shipped: a blunt off-switch on a
 * security rule is the worse of the two.
 */
export function requireGrantSubset(/** @type {any} */ model, /** @type {any} */ field, /** @type {any} */ values, /** @type {any} */ ctx) {
  const held   = heldIn(ctx, model)
  const wanted = Array.isArray(values) ? values : values == null ? [] : [values]
  const over   = wanted.filter(v => !held.has(String(v)))
  if (!over.length) return

  throw new AccessDeniedError(
    `${model}.${field}: cannot grant ${over.map(v => `"${v}"`).join(', ')} — a caller may only grant ` +
    `capabilities they hold themselves, and this one holds ${held.size ? `${held.size} of them` : 'none'}. ` +
    `Seeding roles is asSystem()'s job; handing out authority you do not have is what this refuses.`,
    { model, operation: 'write', capability: over[0] })
}
