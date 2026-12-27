// @ts-check
// history.js — the history verb: one row's trail, read by whoever may read the
// row (FJS-D1055). The row is read through the caller's own table first, so the
// gate and the row policy decide and no second policy is written over the trail;
// the entries are then read as the system and cut to what that read showed.
//
// Built once per table by `makeTable`, and takes back the one verb.

import { drainPendingLogs } from './audit-log.js'
import { CapabilityNotDeclaredError } from './errors.js'
import { ident } from './query.js'
import { ValidationError } from './validate.js'
import { isProtected } from './schema-maps.js'
import { refusalTrailed } from './trail-entries.js'

// What a graded reader sees of an entry. The rest of the columns are about the
// request and the person who made it (an address, a browser, whatever the app
// put in `meta`), and being allowed to read a row says nothing about those.
const READER_COLUMNS = [
  'operation', 'model', 'field', 'transition', 'recordId', 'before', 'after',
  'actorId', 'actorType', 'subjectId', 'createdAt',
]

// Where the latest create begins, or 0. One create files several entries (a
// field's, then the model's), so it is the first of that group.
function createStart(/** @type {any[]} */ entries) {
  let start = entries.findLastIndex(e => e.operation === 'create')
  if (start < 0) return 0
  const seen = new Set()
  for (let i = start; i >= 0; i--) {
    const { operation, field } = entries[i]
    if (operation !== 'create' || seen.has(field ?? null)) break
    seen.add(field ?? null)
    start = i
  }
  return start
}

// The last entry that ended a row, or -1. A soft remove files `delete` as well,
// and only its after-image says the row was kept. A bulk one files no image, so
// it counts as an end: that hides a row's own past, where the other guess would
// show somebody else's. A field's `delete` never says which it was, so it
// decides only in a trail that holds no model entries.
function lastEnd(/** @type {any[]} */ entries, /** @type {boolean} */ modelEntries) {
  return entries.findLastIndex(e => {
    if (e.operation !== 'delete') return false
    if (e.field != null) return !modelEntries
    return imageRow(e.after)?.deletedAt == null
  })
}

/**
 * The entries of the row now holding the id, oldest first. SQLite hands a purged
 * row's Int id to the next insert, so without this a new row's reader is given
 * the images of somebody else's.
 *
 * Each trail is cut on its own, in the order it was filed: entries of one
 * millisecond in two trails have no order between them. A trail that hears no
 * writes has no create or delete to cut at, so it takes the time of the cut in
 * one that does.
 * @param {{ entries: any[], writes: boolean, modelEntries: boolean }[]} trails
 * @param {{ pastEnds: boolean }} opts  pastEnds: a delete does not end the
 *   history, for the system and for a row that is itself gone
 */
export function currentHolder(trails, { pastEnds }) {
  let since = ''
  const kept = []
  for (const { entries, modelEntries } of trails.filter(t => t.writes)) {
    const end = pastEnds ? -1 : lastEnd(entries, modelEntries)
    const start = Math.max(createStart(entries), end + 1)
    if (modelEntries && start > 0) {
      const at = String((entries[start] ?? entries[end]).createdAt)
      if (at > since) since = at
    }
    kept.push(...entries.slice(start))
  }
  for (const { entries } of trails.filter(t => !t.writes)) kept.push(...entries.filter(e => String(e.createdAt) > since))
  const at = (/** @type {any} */ e) => String(e.createdAt)
  return kept.sort((a, b) => (at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0))
}

/**
 * One entry as a graded reader sees it, or null where it is not theirs to see:
 * a field they cannot read, or somebody's refused access.
 * @param {any} entry
 * @param {Set<string>} readable
 */
export function entryFor(entry, readable) {
  if (entry.operation === 'denied') return null
  if (entry.field != null && !readable.has(entry.field)) return null
  /** @type {Record<string, any>} */
  const out = {}
  for (const column of READER_COLUMNS) if (column in entry) out[column] = entry[column]
  if (entry.field != null) return out
  for (const image of ['before', 'after']) if (image in out) out[image] = cutImage(out[image], readable)
  return out
}

// A jsonl trail can hand an image back as its text. Anything that is not a row
// has no columns to grade, so it answers null rather than passing whole.
function imageRow(/** @type {any} */ image) {
  let row = image
  if (typeof row === 'string') try { row = JSON.parse(row) } catch { return null }
  return row && typeof row === 'object' && !Array.isArray(row) ? row : null
}

function cutImage(/** @type {any} */ image, /** @type {Set<string>} */ readable) {
  const row = imageRow(image)
  return row && Object.fromEntries(Object.entries(row).filter(([column]) => readable.has(column)))
}

export function makeHistory(/** @type {any} */ shape, /** @type {any} */ ctx, /** @type {any} */ deps) {
  const { model, modelName, tableName, modelLogs, fieldLogs, fieldPolicy, softDelete, hasTemplates, effective } = shape
  const { readDb, col, idField, getLogTable, scopesRows, tx, emitLogs } = deps

  // Being in the trash, a template or out of its window is no access rule, and
  // each has a flag any reader may pass, so the row is looked for in all three.
  const ANYWHERE = {
    ...(softDelete   && { withDeleted: true }),
    ...(hasTemplates && { withTemplates: true }),
    ...(effective    && { withExpired: true }),
  }

  function refuseUntrailed() {
    if (modelLogs?.some((/** @type {any} */ l) => l.writes)) return
    throw new CapabilityNotDeclaredError(modelName, 'history()', '@@trail that logs writes',
      'A row whose creation is not in the trail cannot be told from an earlier row that held its id.')
  }

  function refuseBadId(/** @type {any} */ id) {
    if (['string', 'number', 'bigint'].includes(typeof id)) return
    throw new ValidationError([{ path: [idField], message: `${modelName}.history(id) takes the value of one ${idField}` }])
  }

  // A write inside a transaction is filed once it commits, so in here the last
  // entries are missing and a row that took a purged id looks like the old one.
  function refuseInTransaction() {
    if (!tx.owns()) return
    throw new Error(`${modelName}.history(id) cannot run inside a $transaction: its writes reach the trail when it commits. Call it after`)
  }

  // What each trail this model files into holds for one id, as it was filed.
  async function trailsOf(/** @type {string} */ recordId) {
    const configs = [...modelLogs, ...[...fieldLogs.values()].flat()]
    const trails = []
    for (const db of new Set(configs.map(l => l.db))) {
      const table = getLogTable(db)
      if (!table) continue
      trails.push({
        entries:      await table.findMany({ where: { model: modelName, recordId }, orderBy: { createdAt: 'asc' } }),
        writes:       configs.some(l => l.db === db && l.writes),
        modelEntries: modelLogs.some((/** @type {any} */ l) => l.db === db && l.writes),
      })
    }
    return trails
  }

  // With the row gone there is no row to grade a field's @allow against, so a
  // conditional field is not shown.
  function unconditionalFields() {
    return model.fields.map((/** @type {any} */ f) => f.name).filter((/** @type {string} */ name) => {
      const p = fieldPolicy?.[name]
      return !p || !(isProtected(p) || p.omit || p.allow?.read?.length)
    })
  }

  const stored = (/** @type {any} */ id) =>
    readDb.query(`SELECT 1 FROM ${ident(tableName).sql} WHERE ${ident(col(idField)).sql} = ?`).get(id) != null

  // ── history ─────────────────────────────────────────────────────────────
  // An unreadable row, a missing one and a row with no entries all answer [],
  // so the answer does not say which ids exist. A purged row has nothing left
  // to grade: its history is the system's, or anybody the gate admits where the
  // gate is the only rule about who reads the model.
  async function history(/** @type {any} */ table, /** @type {any} */ id) {
    refuseUntrailed()
    refuseBadId(id)
    refuseInTransaction()
    const row = await table.findFirst(refusalTrailed({ where: { [idField]: id }, ...ANYWHERE }))
    if (!row && !ctx.isSystem && (scopesRows() || stored(id))) return []

    // An entry is filed a tick after its write, so a row created a moment ago
    // over a purged id would still be read as the purged one.
    await drainPendingLogs()
    const entries = currentHolder(await trailsOf(String(row?.[idField] ?? id)), { pastEnds: ctx.isSystem || !row })
    // Reading a history is a read of the row. Filed after the entries are read,
    // or the answer would hold the call that asked for it.
    if (row) emitLogs('read', [row])
    if (ctx.isSystem) return entries
    const readable = new Set(row ? Object.keys(row) : unconditionalFields())
    return entries.map(e => entryFor(e, readable)).filter(Boolean)
  }

  return { history }
}
