// @ts-check
// ledger-notes.js — what a write tells the two commit-time grades: the
// parents a relation cardinality counts and the keys an exclusion scope
// compares. A note is cheap and the grade is not, so a table that declares
// neither pays one boolean per write.
//
// Built once per table by `makeTable`, which hands it the transaction manager
// and the write connection, and takes back the noters.

import { quoteIdent } from './query.js'
import { sourcesOf } from './zoned.js'

export function makeLedgerNotes(/** @type {any} */ shape, /** @type {any} */ deps) {
  const { tableName, modelName } = shape
  const { tx, writeDb } = deps

  // ── Relation cardinality ───────────────────────────────────────────────────
  //
  // Both ends move a count, so both are noted: writing a PARENT can leave one
  // with no children, and writing a CHILD moves the parent it names. The grade
  // itself is at the outermost commit (`cardinality.js`).
  const _cardNotes = tx.ledger
    && (shape.cardinality.byParent.length
      + shape.cardinality.byChild.length
      + shape.cardinality.byRate.length) > 0
  function noteCardinality(/** @type {any} */ row, before = null) {
    if (!_cardNotes || !row) return
    tx.ledger.noteParent(modelName, row)
    tx.ledger.noteChild(modelName, row, before)
    tx.ledger.noteRate(modelName, row)
  }
  // A write that names its rows with a WHERE moves parents only the database
  // knows, and only BEFORE the statement runs. Takes the SQL the caller has
  // already built rather than a where object, so the rows noted are exactly the
  // rows written — a second compile of the same filter is a second answer.
  //
  // The columns are aliased back to FIELD names because that is what the ledger
  // reads; under `@map` the two differ and an unaliased row would note
  // `undefined` for every parent, which is silently no parents at all.
  //
  // A bulk update passes its payload: a `@@rate` key is the one the row holds
  // AFTER it, and the WHERE that named the rows may no longer match them once
  // they are written (a waitlist promoted by `status: 'waitlisted'`), so the
  // rows are read before and the payload laid over them.
  function noteCardinalityBySql(/** @type {any} */ whereSql, /** @type {any} */ params, /** @type {any} */ data = null) {
    if (!_cardNotes) return
    const where = whereSql ? ` WHERE ${whereSql}` : ''
    const rules = shape.cardinality.byChild
    if (rules.length) {
      const pairs = [...new Map(rules.flatMap((/** @type {any} */ r) =>
        r.fkColumns.map((/** @type {any} */ c, /** @type {any} */ i) => [c, r.fkFields[i]]))).entries()]
      const sel = pairs.map(([c, f]) => `"${c}" AS "${f}"`).join(', ')
      for (const row of writeDb.query(`SELECT DISTINCT ${sel} FROM "${tableName}"${where}`).all(...params)) tx.ledger.noteChild(modelName, row)
    }
    // Only a payload naming a key, a parent or a field of `where:` can take a
    // key over its limit.
    const rates = data ? shape.cardinality.byRate.filter((/** @type {any} */ r) =>
      [...r.keyFields, ...r.viaFields, ...r.whereFields].some(f => Object.hasOwn(data, f))) : []
    if (!rates.length) return
    const pairs = [...new Map(rates.flatMap((/** @type {any} */ r) => [
      ...r.keyFields.map((/** @type {string} */ f, /** @type {number} */ i) => [f, r.keyColumns[i]]),
      ...r.viaFields.map((/** @type {string} */ f, /** @type {number} */ i) => [f, r.viaColumns[i]]),
    ])).entries()]
    const sel  = pairs.map(([f, c]) => `${quoteIdent(c)} AS ${quoteIdent(f)}`).join(', ')
    // An operator payload (`{ increment: 1 }`) is no value to bind (`FJS-199`).
    const over = Object.fromEntries(pairs.filter(([f]) => Object.hasOwn(data, f) && (data[f] === null || typeof data[f] !== 'object'))
      .map(([f]) => [f, data[f]]))
    for (const row of writeDb.query(`SELECT DISTINCT ${sel} FROM ${quoteIdent(tableName)}${where}`).all(...params))
      tx.ledger.noteRate(modelName, { ...row, ...over })
  }

  // ── Exclusion scopes ───────────────────────────────────────────────────────
  //
  // A write that lands a row, or moves its key or its range, notes the key; the
  // grade over every member of the scope is at the outermost commit
  // (`exclusion.js`). A delete is never noted: removing a row cannot make two
  // overlap, and grading the key would refuse a delete for an overlap it did
  // not cause.
  const _exclMembers = tx.exclusions ? shape.exclusions : []
  // A parent whose column some member's range `@from`s: a Shift's time moves
  // every Assignment under it, and the write names none of them (`FJS-D989`).
  const _exclParents = tx.exclusions ? shape.exclusionParents : []
  const _exclNotes   = _exclMembers.length > 0 || _exclParents.length > 0
  // A payload names a derived instant's sources and never the instant, so a
  // watched field is watched through them.
  const _zonedFrom   = (/** @type {string[]} */ fields) => fields.flatMap(f =>
    (shape.zoned ?? []).filter((/** @type {any} */ z) => z.field === f).flatMap(sourcesOf))
  const _exclFields  = new Set([
    ..._exclMembers.flatMap((/** @type {any} */ m) => [...m.keyFields, ...m.range, ...m.whereFields, ...m.viaFields]),
    ..._exclParents.flatMap((/** @type {any} */ p) => p.fields),
  ])
  for (const f of _zonedFrom([..._exclFields])) _exclFields.add(f)
  // Only a write naming the key, an end of the range, a field of `where:` or
  // the relation a range is read through can move a row into another's range;
  // every other update keeps its fast path.
  const exclTouched = (/** @type {any} */ data) => _exclNotes && data != null && Object.keys(data).some(k => _exclFields.has(k))
  const parentTouched = (/** @type {any} */ p, /** @type {any} */ data) => data == null
    || [...p.fields, ..._zonedFrom(p.fields)].some((/** @type {any} */ f) => Object.hasOwn(data, f))
  function noteExclusion(/** @type {any} */ row) {
    if (!_exclNotes || !row) return
    if (_exclMembers.length) tx.exclusions.note(modelName, row)
    for (const p of _exclParents) if (parentTouched(p, row)) tx.exclusions.noteThrough(p, [row])
  }
  // The key a row holds BEFORE an update: a write that leaves the key alone
  // still moves the range under it, and the payload does not name it. A scope
  // of several fields is moved by a payload naming only one of them (a row to
  // another day), so the key it moves TO is the row's own with the payload laid
  // over it.
  function noteExclusionBySql(/** @type {any} */ whereSql, /** @type {any} */ params, /** @type {any} */ data) {
    if (!_exclNotes) return
    const where = whereSql ? ` WHERE ${whereSql}` : ''
    if (_exclMembers.length) {
      // A key read through a to-one @from is the parent's column as it stands,
      // and its FK is selected too so a payload moving the row to another
      // parent resolves the key it moves TO (`FJS-D2443`).
      const sel = [...new Map(_exclMembers.flatMap((/** @type {any} */ m) => [
        ...m.keyReads.map((/** @type {any} */ r, /** @type {any} */ i) => [m.keyFields[i], r]),
        ...m.keyHops.flatMap((/** @type {any} */ h) => h ? h.fkFields.map((/** @type {any} */ f, /** @type {any} */ i) => [f, quoteIdent(h.fkColumns[i])]) : []),
      ])).entries()].map(([f, r]) => `${r} AS ${quoteIdent(f)}`).join(', ')
      for (const row of writeDb.query(`SELECT DISTINCT ${sel} FROM "${tableName}"${where}`).all(...params)) {
        tx.exclusions.note(modelName, row)
        if (data) tx.exclusions.note(modelName, { ...row, ...data })
      }
    }
    for (const p of _exclParents) {
      if (!parentTouched(p, data)) continue
      const sel = p.pairs.map((/** @type {any} */ [, c], /** @type {any} */ i) => `${quoteIdent(c)} AS ${quoteIdent(p.refFields[i])}`).join(', ')
      tx.exclusions.noteThrough(p, writeDb.query(`SELECT DISTINCT ${sel} FROM ${quoteIdent(tableName)}${where}`).all(...params))
    }
  }

  return { _cardNotes, noteCardinality, noteCardinalityBySql, _exclNotes, exclTouched, noteExclusion, noteExclusionBySql }
}
