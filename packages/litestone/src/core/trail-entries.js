// @ts-check
// trail-entries.js — the trail's record of a completed verb: which fields
// and models this table logs, the entry each verb emits, and the redaction
// that keeps a protected value out of the trail (root `CLAUDE.md` § 7). The
// log configuration is read once per table, so an unlogged table pays one
// boolean on its hot path.
//
// Built once per table by `makeTable`, which hands it the transaction manager,
// the id field and the select parser, and takes back the emitters.

import { GATE_LIFT, liftsGate } from '../plugins/gate.js'
import { opaqueMark } from './encryption.js'
import { REDACTED } from '@frontierjs/toolbelt/redact'
import { isProtected } from './schema-maps.js'
import { trailModelName, buildLogEntry, trailRowValues, fireLog, provenanceOf } from './audit-log.js'

// The trail's mark per field: what it writes in place of the value. The one
// reading of that rule — `$trailMarks` hands it to an app's own trail, which
// would otherwise log what this one redacts (FJS-3599). A mark that is a
// function takes the value.
export function trailMarksOf(/** @type {any} */ fieldPolicy) {
  const marks = new Map()
  for (const [f, p] of Object.entries(fieldPolicy)) {
    if (isProtected(p) || p.redacted) marks.set(f, REDACTED)
    else if (p.personal)  marks.set(f, '[personal]')
    else if (p.opaque)    marks.set(f, opaqueMark)
  }
  return marks
}

// A read the engine makes to grade or fill a write (a parent's column for a path
// default, a connect target, a value set) is not a read anybody asked for, so
// it files no entry: the trail would hold reads of charts nobody opened, under
// whichever principal the engine happened to ask as (FJS-3714).
export const UNTRAILED = Symbol.for('litestone.untrailed')
export const untrailed = (/** @type {any} */ args) => ({ ...args, [UNTRAILED]: true })

// A read whose verb files the row's entry itself. A refused one is still filed
// here, since the verb is only told of a miss.
export const refusalTrailed = (/** @type {any} */ args) => ({ ...args, [UNTRAILED]: 'row' })

export const markOf = (/** @type {any} */ mark, /** @type {any} */ value) => (typeof mark === 'function' ? mark(value) : mark)

export function makeTrailEntries(/** @type {any} */ shape, /** @type {any} */ ctx, /** @type {any} */ deps) {
  const { modelName, fieldPolicy } = shape
  const { tx, idField, parseArgs } = deps

  // ── Logging helpers ───────────────────────────────────────────────────────
  //
  // All log configuration is pre-computed once at makeTable() time.
  // Tables with no @trail / @@trail get tableHasLogWork = false — the hot path
  // (findMany, create, update, remove, delete) checks this single boolean and
  // exits immediately with zero allocation cost.
  //
  // Design:
  //   tableFieldLogs  — Map<fieldName, [{db, reads, writes}]> for THIS table only
  //   tableModelLogs  — [{db, reads, writes}] for THIS table only, or null
  //   tableHasLogWork  — pre-computed boolean: skip all log work if false
  //   tableNeedsModel — pre-computed: does any @@trail declaration exist for this table
  //   tableNeedsField — pre-computed: does any @trail declaration exist for this table

  // Both keyed by THIS model in `shapeFor`, by model name: keyed by table name
  // they matched only while the two spellings agreed, and under PascalCase
  // every field-level @trail recorded nothing and said nothing.
  const tableFieldLogs   = shape.fieldLogs
  const tableModelLogs   = shape.modelLogs
  // An @@anonymous table has no log (the parser refuses one) and still takes
  // this path, because its writes are what a logged write in the same
  // transaction is refused against (`FJS-D349`).
  const tableAnonymous   = shape.model.attributes.some((/** @type {any} */ a) => a.kind === 'anonymous')
  const tableLogsWrites  = !!tableModelLogs?.some((/** @type {any} */ l) => l.writes) || [...tableFieldLogs.values()].some((/** @type {any} */ cs) => cs.some((/** @type {any} */ c) => c.writes))
  const tableHasLogWork  = tableFieldLogs.size > 0 || (tableModelLogs?.length > 0) || tableAnonymous
  const tableNeedsField  = tableFieldLogs.size > 0
  const tableNeedsModel  = tableModelLogs?.length > 0

  const fieldLogsReads   = [...tableFieldLogs.values()].some((/** @type {any} */ cs) => cs.some((/** @type {any} */ c) => c.reads))

  // Inside a support episode every `@@trail` hears reads whatever its `reads`
  // says, or an operator opens a customer's record and *who looked at my
  // record* answers nobody (`FJS-D834`). The provider is asked per read, and
  // only by a log that would otherwise not hear one. A field's own `@trail`
  // keeps its setting: the model entry already names the row.
  const inEpisode  = () => provenanceOf(ctx)?.episodeId != null
  const hearsRead  = (/** @type {any} */ log) => log.reads || inEpisode()
  const readsHeard = () => fieldLogsReads || !!tableModelLogs?.some(hearsRead)

  // Pre-resolve log tables at startup so getLogTable() is O(1) on hot paths.
  // Map<dbName, logTable>
  const _logTableCache = new Map()
  function getLogTable(/** @type {any} */ dbName) {
    if (_logTableCache.has(dbName)) return _logTableCache.get(dbName)
    const dbEntry = ctx.trailDbMap?.[dbName]
    // A SQL trail is an ordinary table and is written through a SYSTEM context:
    // the row is the engine's record of what happened, not something the
    // calling principal is asking to insert, so it must not be graded by the
    // trail model's own `@@gate` — which is exactly the gate an app puts there
    // to make the trail append-only and readable by staff alone.
    const table   = !dbEntry ? null
      : dbEntry.kind === 'sql'
        ? (ctx.sqlLogTableFor?.(dbEntry.trailModel) ?? null)
        : (ctx.jsonlTableCache?.[dbEntry.trailModel ?? trailModelName(dbName)] ?? null)
    // Only cache hits — a null result may mean jsonlTableCache wasn't ready yet
    // (timing: initial makeAllTables runs before ctx.jsonlTableCache is assigned).
    if (table) _logTableCache.set(dbName, table)
    return table
  }

  // Extract record ids from an array of rows using this table's @id field.
  function extractIds(/** @type {any} */ rows) {
    if (!rows?.length) return []
    return rows.map((/** @type {any} */ r) => r[idField]).filter((/** @type {any} */ id) => id != null)
  }

  // What an entry reads off a row: its id, and the tenant it is filed under.
  const trailKeys = () => tenantColumn() ? [idField, tenantColumn()] : [idField]

  // A logged read whose `select` leaves out the id still has to name its rows:
  // the entry was written with actor and clock and no `recordId`, a trail with
  // a hole a reviewer cannot see (FJS-1422). One that leaves out the tenant
  // files a system read under none, where the tenant's own reader never sees it
  // (FJS-4994). So the STATEMENT selects both, and `finalize` with the caller's
  // own parse strips them again. `distinct` keeps the caller's select, since an
  // id would make every row distinct.
  function logReadParse(/** @type {any} */ select, /** @type {any} */ include, /** @type {any} */ ps, /** @type {any} */ distinct, windowNames = null) {
    if (!tableHasLogWork || tableAnonymous || !select || distinct === true) return ps
    const missing = trailKeys().filter(k => !select[k])
    if (!missing.length) return ps
    return parseArgs({ ...select, ...Object.fromEntries(missing.map(k => [k, true])) }, include, windowNames)
  }

  // Emit a log entry fire-and-forget to a trail database.
  function emitLog(/** @type {any} */ dbName, /** @type {any} */ entry) {
    const table = getLogTable(dbName)
    if (!table) return
    const built = buildLogEntry(entry, ctx, ctx.onLog)
    const values = trailRowValues(built)
    // The entry is BUILT now, so its clock and actor are the write's own; only
    // its filing waits. A write's line goes with its transaction (`FJS-3712`);
    // a read or a refusal happened whether or not the transaction that asked
    // for it did. A jsonl trail files those now; a SQL one is a table on a
    // connection the transaction holds, so it files them once that has ended,
    // however it ended (`FJS-4992`).
    const fire = () => fireLog(table, values, ctx._logStats)
    if (!tx.owns()) return fire()
    if (entry.operation !== 'read' && entry.operation !== 'denied') tx.queueLog(fire)
    else if (ctx.trailDbMap[dbName].kind === 'sql') tx.keepLog({ fire })
    else fire()
  }

  // ── Audit redaction ─────────────────────────────────────────────────────
  // A protected field's VALUE must never reach a log entry. The audit trail
  // exists to record THAT a field was written — by whom, to which rows, when —
  // not what it holds. Logging the plaintext would defeat the @encrypted it
  // sits next to: the database row is ciphertext while the JSONL beside it is
  // not, and the log file has none of the column's read protections.
  //
  // This matters most for @secret, which expands to
  // @encrypted + @guarded + @trail(<first trail db>) — so declaring a
  // trail database is on its own enough to start logging every @secret field.
  // Redaction is what makes that expansion safe.
  //
  // null is preserved rather than redacted: it holds nothing to leak, and
  // keeping it means a null → value transition is still visible in the trail.
  //
  // A @hashed digest is redacted too: it is the value every read path refuses
  // to hand back, and a stable keyed identifier, so a digest in a 409 lets a
  // caller ask whose value matches whose (FJS-1250).
  //
  // A @personal value is not a secret, and a reader of the row may see it, but
  // the trail outlives the row: an erased person's email would otherwise stay
  // in every snapshot for the trail's whole retention (FJS-D657). It logs as
  // `[personal]` so the entry still says which kind of value was dropped. A
  // column that is both protected and personal logs as `[redacted]`.
  //
  // An @opaque value is stored sealed by a client, so the trail writes a digest
  // of the stored bytes and not the bytes (FJS-D1158): an edit's entry still
  // says WHICH sealed column moved. A mark that is a function takes the value.
  const logMarks = trailMarksOf(fieldPolicy)
  const hasProtectedLogFields = logMarks.size > 0

  // Field-level entries: the entry IS about this field, so it stays — only the
  // value is replaced.
  function redactValue(/** @type {any} */ field, /** @type {any} */ value) {
    if (value == null) return null
    return markOf(logMarks.get(field) ?? value, value)
  }

  // Model-level entries: before/after are whole rows. Copy on write — these
  // objects are the rows handed back to the caller and must not be mutated.
  function redactSnapshot(/** @type {any} */ row) {
    if (!row || !hasProtectedLogFields || typeof row !== 'object') return row
    /** @type {any} */
    let out = null
    for (const [f, mark] of logMarks) {
      if (row[f] == null) continue
      if (!out) out = { ...row }
      out[f] = markOf(mark, row[f])
    }
    return out ?? row
  }

  // The trail's image of a row a write read back. That row is shaped for the
  // CALLER, whose read strips a protected column, so a scoped caller's
  // `system: ['apiKey']` write logged null to null and an image without the
  // column (FJS-2297). Where the stored row holds a value the caller's row
  // lacks, the image carries its mark — never the value.
  function trailImage(/** @type {any} */ raw, /** @type {any} */ shaped) {
    if (!raw || !shaped || !hasProtectedLogFields) return shaped
    /** @type {any} */
    let out = null
    for (const [f, mark] of logMarks) {
      if (raw[f] == null || f in shaped) continue
      if (!out) out = { ...shaped }
      out[f] = markOf(mark, raw[f])
    }
    return out ?? shaped
  }

  // ── The tenant an entry is filed under (FJS-D1745) ────────────────────────
  // A call carrying no tenant -- a system write, a seed -- filed its entry
  // under none, and no tenant's reader policy ever saw it (FJS-3783). It takes
  // the tenant of the rows it describes instead: one tenant, or none where the
  // rows span two. A marked tenant column names none, since the entry's own
  // `tenant` column is never redacted; a model scoped through a parent
  // (`@@tenant(via:)`) carries no column and stays null. Resolved on first use:
  // the schema's tenancy is not settled when the table is built.
  /** @type {string | null | undefined} */
  let _tenantColumn
  function tenantColumn() {
    if (_tenantColumn !== undefined) return _tenantColumn
    const t   = ctx.schema?.tenancy
    const tag = shape.model.attributes.find((/** @type {any} */ a) => a.kind === 'tenant')
    const column = t?.strategy !== 'row' || tag?.mode === 'none' || tag?.mode === 'via' ? null : (tag?.column ?? t.column)
    const carried = !!column && shape.model.fields.some((/** @type {any} */ f) => f.name === column) && !logMarks.has(column)
    return _tenantColumn = carried ? column : null
  }

  function rowTenantOf(/** @type {any[]} */ rows) {
    const column = tenantColumn()
    if (!column || !rows?.length) return null
    const seen = new Set(rows.map(r => r?.[column]))
    if (seen.size !== 1) return null
    const [only] = seen
    return only == null ? null : String(only)
  }

  // One entry per row (FJS-D1744): a reader asks about one record, and a page
  // of ids in one entry answers that to no policy and no index. Each entry's
  // tenant is its own row's. A call that names no row still files one entry.
  function perRow(/** @type {any[]} */ rows) {
    const ids = extractIds(rows)
    if (!ids.length) return [{ recordId: null, rowTenant: rowTenantOf(rows) }]
    const aligned = rows?.length === ids.length
    return ids.map((/** @type {any} */ id, /** @type {number} */ i) => ({ recordId: id, rowTenant: rowTenantOf(aligned ? [rows[i]] : rows) }))
  }

  // The same, taken while a read's rows still hold what its `select` left out:
  // `finalize` strips the id and the tenant before the entry is filed.
  const nameRows = (/** @type {any[]} */ rows) => readsHeard() ? perRow(rows) : null

  // Emit field-level and model-level log entries for a completed operation.
  // Called once per operation — extracts ids once, shared by both helpers.
  // operation: 'read' | 'write' | 'create' | 'update' | 'delete'
  function emitLogs(/** @type {any} */ operation, /** @type {any} */ rows, /** @type {{ before?: any, after?: any, transition?: any, named?: any, system?: any, written?: any }} */ { before: beforeMap, after: afterMap, transition = null, named: readNamed = null, system = null, written = null } = {}) {
    const lifted = liftsGate(system) ? [GATE_LIFT] : null
    if (!tableHasLogWork) return          // ← fast exit for unlogged tables
    if (operation !== 'read' && (tableAnonymous || tableLogsWrites) && tx.owns()) {
      const other = tx.noteWrite(modelName, tableAnonymous)
      if (other) {
        const [anon, logged] = tableAnonymous ? [modelName, other] : [other, modelName]
        throw new Error(
          `${modelName}: refused a write in a transaction that also wrote ${other}. ${anon} is @@anonymous and ` +
          `${logged} is logged, and the trail's clock in order re-attributes every ${anon} row. ` +
          `Drop the log on ${logged} — writing the two in separate transactions leaves the same join and only escapes this check (FJS-D349)`)
      }
    }
    if (tableAnonymous) return
    if (operation === 'read' && !readsHeard()) return
    const each = readNamed ?? perRow(rows)

    // ── Field-level logs ──────────────────────────────────────────────────
    if (tableNeedsField) {
      const isReadOp  = operation === 'read'
      const isWriteOp = !isReadOp   // create, update, delete are all writes
      for (const [field, configs] of tableFieldLogs) {
        for (const { db, reads, writes } of configs) {
          if (isReadOp  && !reads)  continue
          if (isWriteOp && !writes) continue

          // A write of the ROW is a write of this field only where the data
          // named it: otherwise creating an account with no password logs
          // `create · account · saPassword`, and so does an update of its time
          // zone (FJS-2048). The returned row can't say, since read() strips a
          // guarded or hashed field; `written` is the data as it was bound.
          // A path with no `written` logs the field as it always did. One
          // datum per row (upsertMany, createMany) narrows the entries to the
          // rows that named it.
          let named = each
          if (written && (operation === 'create' || operation === 'update')) {
            const names = operation === 'create'
              ? (/** @type {any} */ d) => d?.[field] != null
              : (/** @type {any} */ d) => field in d || Object.keys(d).some((/** @type {any} */ k) => k.startsWith(`${field}.`))
            const given = written.flatMap((/** @type {any} */ d, /** @type {number} */ i) => names(d) ? [i] : [])
            if (!given.length) continue
            if (given.length < written.length && rows.length === written.length) {
              const picked = given.map((/** @type {number} */ i) => rows[i])
              named = perRow(picked)
            }
          }

          for (const { recordId, rowTenant } of named) emitLog(db, {
            operation,
            model:   modelName,
            field,
            transition,
            recordId,
            before:  beforeMap ? redactValue(field, beforeMap[field] ?? null) : null,
            after:   afterMap  ? redactValue(field, afterMap[field]  ?? null) : null,
            lifted,
            rowTenant,
          })
        }
      }
    }

    // ── Model-level logs ──────────────────────────────────────────────────
    if (tableNeedsModel) {
      for (const log of tableModelLogs) {
        const isWrite = operation === 'create' || operation === 'update' || operation === 'delete'
        if (operation === 'read' && !hearsRead(log)) continue
        if (isWrite && !log.writes) continue

        for (const { recordId, rowTenant } of each) emitLog(log.db, {
          operation,
          model:   modelName,
          field:   null,
          transition,
          recordId,
          before:  beforeMap ? redactSnapshot(beforeMap) : null,
          after:   afterMap  ? redactSnapshot(afterMap)  : null,
          lifted,
          rowTenant,
        })
      }
    }
  }

  // ── Refused access (FJS-D1707) ────────────────────────────────────────────
  //
  // One model-level entry per refused call, heard by the logs that hear a read
  // for a read and by a log's `writes` flag for a write. It names no row read from storage:
  // only the id the caller wrote in a single-key `where`, which the caller
  // already holds. A caller's string can be anything, so it is kept only when it
  // reads as the id field's type and is no longer than an id is.
  const idType = shape.model.fields.find((/** @type {any} */ f) => f.name === idField)?.type?.name
  const NAMED_ID_MAX = 128

  function hearsDenied(/** @type {string} */ attempted) {
    if (!tableNeedsModel || tableAnonymous) return false
    return tableModelLogs.some((/** @type {any} */ l) => attempted === 'read' ? hearsRead(l) : l.writes)
  }

  // Whether `hearsDenied` can ever answer true, asked once when the table is
  // built: whether a read is heard depends on the call, a write never does.
  const mayHearDenied = (/** @type {string} */ attempted) =>
    tableNeedsModel && !tableAnonymous && (attempted === 'read' || hearsDenied(attempted))

  function namedId(/** @type {any} */ where) {
    if (!where || typeof where !== 'object') return null
    const keys = Object.keys(where)
    if (keys.length !== 1 || keys[0] !== idField) return null
    const v = where[idField]
    if (idType === 'Int') {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?\d{1,16}$/.test(v) ? Number(v) : NaN
      return Number.isSafeInteger(n) ? n : null
    }
    if (idType === 'String') return typeof v === 'string' && v.length > 0 && v.length <= NAMED_ID_MAX ? v : null
    return null
  }

  // Not held for the commit: the refusal happened whether or not the
  // transaction that tried it commits, and a refused write is usually why it
  // rolls back.
  function emitDenied(/** @type {string} */ attempted, /** @type {any} */ where) {
    const recordId = namedId(where)
    for (const log of tableModelLogs) {
      if (attempted === 'read' ? !hearsRead(log) : !log.writes) continue
      emitLog(log.db, { operation: 'denied', model: modelName, field: null, transition: null, recordId, before: null, after: null, attempted })
    }
  }

  return { tableHasLogWork, trailKeys, nameRows, logReadParse, redactValue, trailImage, emitLogs, hearsDenied, mayHearDenied, emitDenied, getLogTable }
}
