// @ts-check
// include.js — the rows read through a relation: `include`, and `@from` on
// the paths that assemble their own SQL.

import { modelToTableName } from './ddl.js'
import { coerceBooleans, deserializeRow, buildWhere, buildOrderBy, parseSelectArg, quoteIdent, inList, keyIn, tupleOf, tuplesOf } from './query.js'
import { ValidationError } from './validate.js'
import { buildPolicyFilter } from './policy.js'
import { truth } from '@frontierjs/toolbelt/predicate'
import { CapabilityNotDeclaredError } from './errors.js'
import { nowISO, shapesRead, aggModelsOf } from './schema-maps.js'
import { nearest } from '@frontierjs/toolbelt/typo'
import { applyComputed } from './computed.js'
import { wideDb, mappedDb, plainDb } from './databases.js'
import { applyFieldPolicyTo } from './field-policy.js'
import { emitQuery, queryTapped } from './hooks.js'
import { gatedFromFields } from './from-gate.js'
import { zonedDayCompare } from './zoned.js'

/** @import { DbHandle } from './databases.js' */
/** @import { Ctx } from './field-policy.js' */

// An include's target window, read at the client's clock: the include and its
// `_count` build their own SQL, and both must drop what `findMany` on the target
// drops — a zoned day in its row's zone included. Null where nothing filters.
function targetWindowSql(/** @type {any} */ shape, /** @type {string} */ mode, /** @type {any} */ ctx,
  /** @type {DbHandle} */ readDb, /** @type {(f: string) => string} */ col) {
  const win = shape.effective
  if (!win?.imposed || mode === 'withExpired') return null
  const now = nowISO(ctx.now)
  const at  = win.kind === 'day' ? now.slice(0, 10) : now
  /** @type {string[]} */ const parts = []
  /** @type {unknown[]} */ const binds = []
  const edge = (/** @type {string} */ field, /** @type {string} */ op) => {
    const src = shape.zonedWindow?.[field]
    if (src) {
      const z = zonedDayCompare(src, op, now, sql => readDb.query(sql).all())
      binds.push(...z.params)
      return z.sql
    }
    binds.push(at)
    return `${quoteIdent(col(field))} ${op} ?`
  }
  if (mode === 'onlyExpired') {
    if (win.from) parts.push(edge(win.from, '>'))
    if (win.to)   parts.push(edge(win.to, '<='))
    return { sql: `(${parts.join(' OR ')})`, params: binds }
  }
  if (win.from) parts.push(`(${quoteIdent(col(win.from))} IS NULL OR ${edge(win.from, '<=')})`)
  if (win.to)   parts.push(`(${quoteIdent(col(win.to))} IS NULL OR ${edge(win.to, '>')})`)
  return { sql: parts.join(' AND '), params: binds }
}

/** @typedef {Record<string, any>} Row  a row as SQLite handed it back, keyed by column */
/**
 * A model's `@from` entries by field name, as `client.js` builds them
 * (`subquerySql`, `isObject`, `refCols`, …) — a shape nothing has typed yet.
 * @typedef {Record<string, Record<string, any>>} FromFields
 */

// ─── @from on a path that builds its own SQL ─────────────────────────────────
//
// makeTable holds a table's own @from entries in a closure, which is right for
// the query pipeline and reaches none of the paths that assemble SQL
// themselves. Those paths — resolveIncludes, and findManyCursor for its own
// table — ask here instead of growing a third copy of the rule.
//
// Both halves matter and only one of them is visible: without the SELECT
// expression the field is absent, and without the deserializer a
// `@from(X, last: true)` arrives as the JSON string SQLite returned. Absent is
// the dangerous one, because applyComputed still runs — a @computed field
// reading a missing @from field answers a plausible 0 rather than throwing.

/** @param {FromFields | null | undefined} fromFields @param {boolean} [aliased] */
export function fromSelectExpr(fromFields, aliased = false) {
  const entries = Object.entries(fromFields ?? {})
  if (!entries.length) return null
  return entries
    .map(([n, f]) => `${aliased ? f.subquerySqlAliased : f.subquerySql} AS "${n}"`)
    .join(', ')
}

// ─── @from(first/last) — the row behind the reference ────────────────────────
// The subquery answers an id; the row comes back through a real read of the
// target, so it carries the target's @computed and @from fields and is stripped
// of its @guarded / @omit / @encrypted ones. One query per field across all the
// rows in hand, not one per row.
//
// **The pick is redone here whenever the target declares a read policy.** The
// subquery in the SELECT is built once at startup and a `@@allow` binds
// ctx.auth per request, so the id it chose is the newest row that EXISTS, not
// the newest one this caller may read. Fetching that id and finding it filtered
// answers `null` — *no last order* — where the truth is *your last order is the
// one below it*. So the policy goes into the WHERE and ROW_NUMBER() picks per
// parent, which is the same answer a direct `findFirst` would give. FJS-224.
//
// It costs one window function over the children of the parents in hand, and
// only on a policied target: with no policy the id from SQL is already right
// and the cheaper fetch-by-id runs. The repick needs the parent's correlation
// column in the row, so `parseSelectArg` injects it the way it injects an FK —
// a `select` naming the @from field and not the key still repicks, and does not
// get the key back in the answer.
//
// `depth` bounds a chain of references — A.last → B, B.last → A is a cycle, and
// a cycle here is an infinite fetch rather than a wrong answer.
/**
 * @param {DbHandle} readDb
 * @param {Row[]} rows
 * @param {FromFields | null | undefined} fromFields
 * @param {Ctx} ctx
 * @param {number} [depth]
 */
export function resolveFromRowRefs(readDb, rows, fromFields, ctx, depth = 0) {
  if (!rows?.length || !fromFields || depth > 3) return rows
  const hidden = gatedFromFields(fromFields, ctx)
  for (const [name, def] of Object.entries(fromFields)) {
    if (def.aggRef && !hidden?.has(name)) recountFromAggregate(readDb, rows, name, def.aggRef, ctx)
    if (!def.rowRef) continue
    // Below the target's read gate: no pick, no fetch. The repick below keys on
    // the parent's correlation column, not on the id in the row, so a value
    // already nulled by the deserializer would be fetched again here.
    if (hidden?.has(name)) {
      for (const r of rows) if (name in r) r[name] = null
      continue
    }
    /** @type {{ model: string, pk: string, fkCols: string[], refCols: string[], orderField: string, dir: string, extra?: string[], parent: { table: string, refCols: string[] } | null }} */
    const { model: target, pk, fkCols, refCols, orderField, dir, extra, parent } = def.rowRef
    const tModel = ctx.schema?.models.find(m => m.name === target)
    const tTable = tModel ? modelToTableName(tModel, ctx.pluralize ?? false) : target
    const tShape = ctx.shapes[target]
    const tFrom  = Object.keys(tShape.fromFields).length ? tShape.fromFields : null
    const policy = ctx.hasPolicies ? buildPolicyFilter(target, 'read', ctx) : null
    const fromCols = tFrom ? fromSelectExpr(tFrom) : null
    const tHidden  = gatedFromFields(tFrom, ctx)
    const T        = `"${tTable}"`
    const tCol     = (/** @type {string} */ f) => quoteIdent(tShape.columnMap[f] ?? f)

    // Repick under the policy, or fetch the id SQL already chose. `refCols` is
    // usually the parent's primary key, so the second condition only fails for
    // a `select` that named the @from field and not the key it correlates on.
    //
    // A composite key is a TUPLE at every step here — the IN list, the
    // partition and the lookup map — because the correlation is over all of it.
    // `keyOf` is that tuple as one string, JSON so two columns cannot join into
    // one value the way a separator would.
    const keyOf   = (/** @type {Row} */ r, /** @type {string[]} */ cols) => JSON.stringify(cols.map(c => r[c] ?? null))
    const refVals = refCols?.length ? rows.map(r => refCols.map(c => r[c])) : []
    const refs    = [...new Map(refVals
      .filter(vals => vals.every(v => v != null))
      .map(vals => [JSON.stringify(vals), vals])).values()]
    const repick  = Boolean(policy && fkCols?.length && refs.length &&
                            refVals.every(vals => vals.every(v => v !== undefined)))

    let sql, binds
    if (repick) {
      /** @type {unknown[]} */
      const keyBinds = []
      const keyCols  = fkCols.map(c => `${T}.${tCol(c)}`)
      const parts = [
        keyIn(keyCols, refs, keyBinds),
        ...(extra ?? []).map(part => parentColumns(part.replaceAll('%T%', T), parent, keyCols)),
        ...(policy ? [`(${policy.sql})`] : []),
      ]
      // The window runs INSIDE the policy, not over it: partitioning first and
      // filtering after would rank the rows this caller cannot see and then
      // delete the winner, which is the null this fixes wearing a second hat.
      sql = `SELECT * FROM (SELECT ${T}.*${fromCols ? `, ${fromCols}` : ''}, ` +
            `ROW_NUMBER() OVER (PARTITION BY ${keyCols.join(', ')} ORDER BY ${T}.${tCol(orderField)} ${dir}) AS "__fromrn" ` +
            `FROM ${T} WHERE ${parts.join(' AND ')}) WHERE "__fromrn" = 1`
      binds = [...keyBinds, ...(policy?.params ?? [])]
    } else {
      const ids = [...new Set(rows.map(r => r[name]).filter(v => v != null))]
      if (!ids.length) {
        for (const r of rows) if (name in r) r[name] = null
        continue
      }
      binds = /** @type {unknown[]} */ ([])
      sql = `SELECT *${fromCols ? `, ${fromCols}` : ''} FROM ${T} ` +
            `WHERE ${inList(tCol(pk), ids, binds)}${policy ? ` AND (${policy.sql})` : ''}`
      binds.push(...(policy?.params ?? []))
    }

    // This read is of the TARGET's rows, so its wideness is the target's and
    // not the caller's — the same reason the two maps below are keyed by
    // `target`. Asked here rather than inherited from a wrapper, which would be
    // the wrong model's answer in both directions.
    // The @from repick reads the TARGET's rows, so wideness is the target's —
    // and the handle may already be wrapped for the PARENT, which would narrow
    // against the wrong field set.
    //
    // The names are the target's too: a row left keyed by column is one the
    // field policy below strips nothing from, so a mapped @guarded value would
    // be handed over under its column's name.
    let fromDb = tShape.bigFields.size ? wideDb(readDb, tShape.bigFields) : plainDb(readDb)
    if (Object.keys(tShape.columnMap).length) fromDb = mappedDb(fromDb, tShape.columnMap)
    const stmt  = fromDb.query(sql)
    let got = stmt.all(...binds)
      .map((r) => {
        if (repick) delete r.__fromrn
        return deserializeFromRow(
          coerceBooleans(deserializeRow(r, tShape.jsonFields), tShape.boolFields),
          tFrom, tHidden)
      })
    // A referenced row may reference one of its own.
    resolveFromRowRefs(readDb, got, tFrom, ctx, depth + 1)
    got = got.map(r => applyComputed(r, target, ctx.computedFns, ctx))
    const fp = tShape.fieldPolicy
    if (shapesRead(fp))
      got = got.map(r => applyFieldPolicyTo(r, target, fp, ctx, { mode: 'single' }))

    if (repick) {
      const byRef = new Map(got.map(r => [keyOf(r, fkCols), r]))
      for (const r of rows)
        if (name in r)
          r[name] = refCols.some(c => r[c] == null) ? null : (byRef.get(keyOf(r, refCols)) ?? null)
    } else {
      const byId = new Map(got.map(r => [r[pk], r]))
      for (const r of rows) if (name in r) r[name] = r[name] == null ? null : (byId.get(r[name]) ?? null)
    }
  }
  // A @derived over an @from read its value off the startup subquery, which
  // counts rows this caller may not see; once that @from is recounted above, the
  // derived is answered again from the recount (`FJS-D1364`).
  if (ctx.hasPolicies) {
    for (const [name, def] of Object.entries(fromFields)) {
      if (!def.recompute || hidden?.has(name)) continue
      if (!aggModelsOf(def).some(m => buildPolicyFilter(m, 'read', ctx))) continue
      const now = nowISO(ctx.now)
      for (const r of rows) {
        if (!(name in r)) continue
        const v = def.recompute(r, now)
        r[name] = def.isBool ? truth(v) === true : v
      }
    }
  }
  return rows
}

// ─── @from(count/sum/max/min/exists) — under the caller's policy ─────────────
// The same constraint as the pick above: the subquery counted every row that
// exists, so a caller reading one of two kids read `kidCount: 2` (FJS-1647).
// With a read policy on the target the value is recomputed here, one GROUP BY
// over the children of the parents in hand. A row missing its correlation
// column keeps the startup value, which is why parseSelectArg injects it.
/**
 * @param {DbHandle} readDb
 * @param {Row[]} rows
 * @param {string} name
 * @param {{ model: string, fkCols: string[], refCols: string[], op: string, opValue: string, extra?: string[], valueSql: string, reads?: string | null, isBool?: boolean, through?: { joinTable: string, targetCol: string, targetKey: string }, parent?: { table: string, refCols: string[] } | null }} aggRef  one `@from` entry's aggregate half
 * @param {Ctx} ctx
 */
function recountFromAggregate(readDb, rows, name, aggRef, ctx) {
  if (!ctx.hasPolicies) return
  const { model: target, fkCols, refCols, op, opValue, extra, valueSql, reads, isBool, through, parent } = aggRef
  const policy = buildPolicyFilter(target, 'read', ctx)
  if (!policy || !fkCols?.length) return
  // A to-one column that is the parent's own aggregate counts rows of `reads`,
  // and this recompute does not apply that model's policy: unseen is null.
  const readsPolicied = !!reads && !!buildPolicyFilter(reads, 'read', ctx)
  const tModel = ctx.schema?.models.find(m => m.name === target)
  const T      = `"${tModel ? modelToTableName(tModel, ctx.pluralize ?? false) : target}"`

  const keyOf   = (/** @type {Row} */ r, /** @type {string[]} */ cols) => JSON.stringify(cols.map(c => r[c] ?? null))
  const inHand  = rows.filter(r => name in r && refCols.every(c => r[c] !== undefined))
  const refs    = [...new Map(inHand
    .filter(r => refCols.every(c => r[c] != null))
    .map(r => [keyOf(r, refCols), refCols.map(c => r[c])])).values()]
  const empty   = op === 'count' || op === 'sum' ? 0 : op === 'exists' ? false : null
  const byRef   = new Map()
  if (refs.length) {
    const tMap = ctx.shapes[target].columnMap
    const tCol = (/** @type {string} */ f) => quoteIdent(tMap[f] ?? f)
    const col  = `${T}.${tCol(opValue)}`
    const agg = op === 'column' ? valueSql.replaceAll('%T%', T)
              : op === 'count' ? 'COUNT(*)'
              : op === 'exists' ? '1'
              : op === 'sum' ? `COALESCE(SUM(${col}), 0)`
              : `${op.toUpperCase()}(${col})`
    /** @type {unknown[]} */
    const keyBinds = []
    // Through a join table the parent's key is a column of that table, joined
    // to the target on its own key.
    const K       = through ? 'J' : T
    const keyCols = fkCols.map(c => `${K}.${through ? quoteIdent(c) : tCol(c)}`)
    const parts = [
      keyIn(keyCols, refs, keyBinds),
      ...(extra ?? []).map(part => parentColumns(part.replaceAll('%T%', T), parent, keyCols)),
      `(${policy.sql})`,
    ]
    const keys = keyCols.map((c, i) => `${c} AS "__fk${i}"`).join(', ')
    const from = through
      ? `${T} JOIN ${quoteIdent(through.joinTable)} AS J ON J.${quoteIdent(through.targetCol)} = ${T}.${tCol(through.targetKey)}`
      : T
    const sql  = `SELECT ${keys}, ${agg} AS "__agg" FROM ${from} WHERE ${parts.join(' AND ')} ` +
                 `GROUP BY ${keyCols.join(', ')}`
    const tBig   = ctx.shapes[target].bigFields
    const fromDb = tBig.size ? wideDb(readDb, tBig) : plainDb(readDb)
    for (const g of fromDb.query(sql).all(...keyBinds, ...policy.params))
      byRef.set(JSON.stringify(fkCols.map((_, i) => g[`__fk${i}`] ?? null)),
        op === 'exists' ? true : readsPolicied ? null : isBool ? g.__agg == null ? null : !!g.__agg : g.__agg)
  }
  for (const r of inHand) r[name] = byRef.has(keyOf(r, refCols)) ? byRef.get(keyOf(r, refCols)) : empty
}

// A `this.col` in an @from where: (`FJS-D1027`) is `%SELF%."col"`, and a re-run
// selects from the target alone. A JOIN to the parent would make every column
// name the two tables share ambiguous in the where: and the policy, so the
// column is read off the parent by the key the child row carries.
/**
 * @param {string} part
 * @param {{ table: string, refCols: string[] } | null | undefined} parent
 * @param {string[]} keyCols  the child's key columns, qualified
 */
function parentColumns(part, parent, keyCols) {
  if (!parent) return part
  const on = parent.refCols.map((r, i) => `"__self".${quoteIdent(r)} = ${keyCols[i]}`).join(' AND ')
  return part.replace(/%SELF%\.("(?:[^"]|"")*")/g, (_, col) =>
    `(SELECT "__self".${col} FROM ${quoteIdent(parent.table)} AS "__self" WHERE ${on})`)
}

// `hidden` is gatedFromFields' answer for these rows: each is read as null.
/**
 * @template {Row | null | undefined} T
 * @param {T} row
 * @param {FromFields | null | undefined} fromFields
 * @param {Set<string> | null} [hidden]
 * @returns {T}  the row handed in, deserialized in place; the caller owns it
 */
export function deserializeFromRow(row, fromFields, hidden = null) {
  if (!row || !fromFields) return row
  const out = /** @type {Record<string, any>} */ (row)
  for (const [name, f] of Object.entries(fromFields)) {
    if (!(name in row)) continue
    if (hidden?.has(name)) {
      out[name] = null
    } else if (f.isObject) {
      out[name] = out[name] != null
        ? (typeof out[name] === 'string' ? JSON.parse(out[name]) : out[name])
        : null
    } else if (f.isBool) {
      out[name] = out[name] === 1 || out[name] === true
    }
  }
  return row
}

// ─── Include resolution ───────────────────────────────────────────────────────
// One query per relation level, batched with IN — never N queries per row.
// Uses readDb for all include fetches.
//
// ── Access rules apply here too, and they are applied by hand ────────────────
//
// These paths build their own SQL and bypass buildWhere entirely, which is why
// the soft-delete and @@hasTemplates filters below are hand-appended. @@allow
// was not, until 2026-08-10: a policy declared on a model filtered every direct
// read of it and none reached through a parent's `include`, so a tenant scoped
// out of a row by `@@allow(read, workspaceId == auth().workspaceId)` still
// received it as `appServer.server`. Same for the field rules — see
// applyFieldPolicyTo above. The gate is the third of the three and is checked
// before the query runs, in GatePlugin.onBeforeRead, because getLevel is async
// and everything here is not.

// Coerce a raw edge column value (from a join/side table) to its JS type.
/** @param {any} raw @param {{ type?: { name?: string } }} desc */
export function coerceEdgeValue(raw, desc) {
  if (raw == null) return raw
  const tn = desc.type?.name
  if (tn === 'Boolean') return !!raw
  if (tn === 'Json')    { try { return JSON.parse(raw) } catch { return raw } }
  return raw
}

/**
 * @param {DbHandle} readDb
 * @param {Row[]} rows
 * @param {Record<string, any> | null | undefined} include  the caller's `include` arg
 * @param {string} modelName
 * @param {Ctx} ctx
 */
export function resolveIncludes(readDb, rows, include, modelName, ctx) {
  if (!include || !rows.length) return rows

  const { shapes, computedFns } = ctx
  const tableRelations = shapes[modelName].relations

  // Resolve a PascalCase model name to its SQL table name. Relations in relationMap
  // carry the target as a model name; SQL emits the table name.
  const modelToTable = (/** @type {string} */ mName) => {
    const m = ctx.schema?.models.find(x => x.name === mName)
    return m ? modelToTableName(m, ctx.pluralize ?? false) : mName
  }

  // Run one include statement and TELL THE TAP about it.
  //
  // An include is a second SELECT and it was reported nowhere: `fireQuery` runs
  // before `withIncludes`, so neither the count nor the parent's `duration`
  // covered it, and a hundred-row populate read as one statement. The statement
  // is against the TARGET model, so that is the `model` and the `database` this
  // event names — a relation may live in another database block.
  /**
   * @param {DbHandle} dbh
   * @param {string} targetModel
   * @param {string} operation
   * @param {string} sql
   * @param {any[]} params
   */
  const runInclude = (dbh, targetModel, operation, sql, params) => {
    const tapped = queryTapped(ctx)
    const t0     = tapped ? performance.now() : 0
    const out    = dbh.query(sql).all(...params)
    if (tapped)
      emitQuery(ctx, modelToTable(targetModel), shapes[targetModel].db,
        { operation, sql, params, duration: performance.now() - t0, rowCount: out.length })
    return out
  }

  // Append the target's @from subqueries to a nested SELECT list. A bare
  // include takes them all; an explicit nested select takes only what it named.
  /**
   * @param {string} sqlCols
   * @param {FromFields | null | undefined} targetFrom
   * @param {{ requestedFrom?: Set<string> } | null | undefined} parsedNested
   */
  const withFromCols = (sqlCols, targetFrom, parsedNested) => {
    if (!targetFrom) return sqlCols
    if (sqlCols === '*') {
      const all = fromSelectExpr(targetFrom)
      return all ? `*, ${all}` : sqlCols
    }
    if (!parsedNested?.requestedFrom?.size) return sqlCols
    const picked = [...parsedNested.requestedFrom]
      .map(n => `${targetFrom[n].subquerySql} AS "${n}"`).join(', ')
    return `${sqlCols}, ${picked}`
  }

  // ── _count in include ──────────────────────────────────────────────────────
  // Supports three forms per key:
  //   posts: true                                        — unfiltered count
  //   posts: { where: { published: true } }             — filtered, key = relation name
  //   published_posts: { relation: 'posts', where: { published: true } }  — filtered alias
  //
  // Multiple filtered counts of the same relation are supported via aliases.
  // All counts are batched — one GROUP BY query per distinct (relation, where) pair.
  if (include._count) {
    const countSpec = include._count === true
      ? Object.fromEntries(Object.keys(tableRelations).filter(k => {
          const r = tableRelations[k]
          return r.kind === 'hasMany' || r.kind === 'manyToMany'
        }).map(k => [k, true]))
      : (include._count.select ?? include._count)

    const idField = shapes[modelName].model.fields.find(f => f.attributes.some(a => a.kind === 'id'))?.name ?? 'id'
    const pkValues = [...new Set(rows.map(r => r[idField]).filter(v => v != null))]
    // The parents' keys, bound first in every statement below.
    const pkIn = (/** @type {string} */ lhs) => {
      /** @type {unknown[]} */
      const binds = []
      return /** @type {const} */ ([inList(lhs, pkValues, binds), binds])
    }

    for (const [alias, spec] of Object.entries(countSpec)) {
      if (!spec) continue

      // Resolve relation name and optional where filter
      const relName  = (typeof spec === 'object' && spec.relation) ? spec.relation : alias
      const where    = (typeof spec === 'object' && spec !== true)  ? (spec.where ?? null) : null

      const rel      = tableRelations[relName]
      if (!rel) continue
      if (rel.kind !== 'hasMany' && rel.kind !== 'manyToMany') continue

      let sql, results

      // A count of rows the caller may not read is a read of them — one number
      // at a time. The join table alone cannot answer it once the TARGET is
      // policied, so the count joins through to the target in that case.
      const countPolicy = ctx.hasPolicies
        ? buildPolicyFilter(rel.targetModel, 'read', ctx)
        : null

      const targetCol = (/** @type {string} */ f) => quoteIdent(shapes[rel.targetModel].columnMap[f] ?? f)
      const sdExtra = shapes[rel.targetModel].softDelete ? ` AND ${targetCol('deletedAt')} IS NULL` : ''
      // Default _count behavior mirrors normal reads — exclude templates.
      // The relInclude here is `spec`, parsed above; we don't currently
      // surface withTemplates/onlyTemplates on _count selectors (matches
      // soft-delete: no withDeleted on _count either).
      const targetHt = shapes[rel.targetModel].hasTemplates
      const htExtra  = targetHt ? ` AND ${targetCol(targetHt)} = 0` : ''
      // The window, same terms: no flag is surfaced here, so it is always
      // read at `now`. Bound rather than inlined — the two above are literals
      // because a column name and a constant are all they need.
      const cntMap   = shapes[rel.targetModel].columnMap
      const cntWin   = targetWindowSql(shapes[rel.targetModel], 'inForce', ctx, readDb, f => cntMap[f] ?? f)
      const cntBinds = cntWin?.params ?? []
      const effExtra = cntWin ? ` AND ${cntWin.sql}` : ''

      // The caller's where is about the TARGET's columns, on either kind.
      let whereExtra = ''
      /** @type {any[]} */
      const whereParams = []
      if (where) {
        const ws = buildWhere(where, whereParams, null, null, null, null, shapes[rel.targetModel].fieldKinds, cntMap)
        if (ws) whereExtra = ` AND (${ws})`
      }

      if (rel.kind === 'manyToMany') {
        // A join row outlives its target's removal, expiry and turn into a
        // template, and carries none of the target's columns, so any of those
        // and the where join through to the target the way the policy does —
        // the count otherwise counts what the include leaves out.
        const targetExtra = `${sdExtra}${htExtra}${effExtra}${whereExtra}${countPolicy ? ` AND (${countPolicy.sql})` : ''}`
        const [selfIn, selfBinds] = pkIn(targetExtra ? `j."${rel.selfKey}"` : `"${rel.selfKey}"`)
        sql = targetExtra
          ? `SELECT j."${rel.selfKey}" as __pk, COUNT(*) as __n FROM "${rel.joinTable}" j ` +
            `WHERE ${selfIn} ` +
            `AND j."${rel.targetKey}" IN (SELECT ${targetCol(rel.targetPk ?? 'id')} FROM "${modelToTable(rel.targetModel)}" WHERE 1=1${targetExtra}) ` +
            `GROUP BY j."${rel.selfKey}"`
          : `SELECT "${rel.selfKey}" as __pk, COUNT(*) as __n FROM "${rel.joinTable}" WHERE ${selfIn} GROUP BY "${rel.selfKey}"`
        results = runInclude(readDb, rel.targetModel, 'include:count', sql,
          [...selfBinds, ...cntBinds, ...whereParams, ...(countPolicy?.params ?? [])])
      } else {
        // Grouped by every column of the key, and matched back by the parent's
        // own referenced columns, which need not be its id.
        const polExtra = countPolicy ? ` AND (${countPolicy.sql})` : ''
        const fks   = rel.foreignKeys.map(targetCol)
        /** @type {unknown[]} */
        const fkBinds = []
        const fkIn  = keyIn(fks, tuplesOf(rows, rel.referencedKeys), fkBinds)
        sql = `SELECT ${fks.map((/** @type {string} */ f, /** @type {number} */ i) => `${f} as __k${i}`).join(', ')}, COUNT(*) as __n FROM "${modelToTable(rel.targetModel)}" ` +
          `WHERE ${fkIn}${sdExtra}${htExtra}${effExtra}${whereExtra}${polExtra} GROUP BY ${fks.join(', ')}`
        results = runInclude(readDb, rel.targetModel, 'include:count', sql,
          [...fkBinds, ...cntBinds, ...whereParams, ...(countPolicy?.params ?? [])])
        const kCols = fks.map((/** @type {string} */ _, /** @type {number} */ i) => `__k${i}`)
        for (const r of results) r.__pk = tupleOf(r, kCols)
      }

      const counts = new Map(results.map(r => [r.__pk, r.__n]))
      const ownKey = rel.kind === 'manyToMany' ? [idField] : rel.referencedKeys
      for (const row of rows) {
        if (!row._count) row._count = {}
        row._count[alias] = counts.get(tupleOf(row, ownKey)) ?? 0
      }
    }
  }

  for (const [relName, relInclude] of Object.entries(include)) {
    if (relName === '_count') continue
    if (!relInclude) continue

    const rel = tableRelations[relName]
    if (!rel) {
      // A bare `Error` reaches a boundary as a 500 quoting a relation name the
      // CALLER supplied — `?$populate=nope` was one (`FJS-776`). It is the same
      // class as an unknown filter key: a caller naming something that is not
      // there, which the boundary can answer 400 to. `ValidationError` is what
      // `checkWhereKeys` already throws for that, so the two agree without this
      // layer knowing anything about HTTP.
      const names = Object.keys(tableRelations).sort()
      throw new ValidationError([{
        path:    ['include', relName],
        message: `Unknown relation '${relName}' on ${modelName}.` +
                 (nearest(relName, new Set(names)) ? ` Did you mean: ${nearest(relName, new Set(names))}?` : '') +
                 (names.length ? ` Relations: ${names.join(', ')}` : ` ${modelName} declares none`),
      }])
    }

    // An include reads the TARGET's rows, so `@big` is the target's fact. One
    // decision per relation, covering the three SELECT shapes the branches below
    // build; `readDb` itself stays plain, because the nested include and the
    // @from resolver each answer for a model of their own. The `_count` query
    // above is deliberately not on it — a count is a count, not the column.
    const relBig = shapes[rel.targetModel].bigFields
    // The same reasoning for `@map`, and the two compose: the target's rows come
    // back keyed by ITS columns, and every key read out of them below — the join
    // key most of all — is a field name. `tcol` is the same fact in the other
    // direction, for the identifiers these branches write into SQL.
    const relMap = shapes[rel.targetModel].columnMap
    const tcol   = Object.keys(relMap).length
      ? (/** @type {string} */ name) => relMap[name] ?? name
      : (/** @type {string} */ name) => name
    let relDb    = relBig.size ? wideDb(readDb, relBig) : plainDb(readDb)
    if (Object.keys(relMap).length) relDb = mappedDb(relDb, relMap)

    // ── The target model's own read policy ──────────────────────────────────
    // Built once here and appended by each branch below, because the three
    // branches emit three different SQL shapes. `policyFor` is the plain form
    // for a single-table FROM; `policyIn` re-scopes it through a subquery for
    // the m2m branch, where the target is aliased `t` beside the join table `j`
    // and the compiler's unqualified column names would be ambiguous.
    const targetPolicy = ctx.hasPolicies
      ? buildPolicyFilter(rel.targetModel, 'read', ctx)
      : null
    const policyClause = targetPolicy ? ` AND (${targetPolicy.sql})` : ''
    const policyParams = targetPolicy ? targetPolicy.params : []
    const policyInClause = targetPolicy
      ? ` AND t."${rel.targetPk ?? 'id'}" IN (SELECT "${rel.targetPk ?? 'id'}" FROM "${modelToTable(rel.targetModel)}" WHERE ${targetPolicy.sql})`
      : ''

    // Field rules on the target — @guarded, @encrypted, @omit, field @allow.
    const targetFieldPolicy = shapes[rel.targetModel].fieldPolicy
    /** @param {Row[]} rows_ @param {{ mode?: 'list' | 'single' | 'select', selectedFields?: Set<string> | null }} opts */
    const shapeRelated = (rows_, opts) =>
      targetFieldPolicy && shapesRead(targetFieldPolicy)
        ? rows_.map(r => applyFieldPolicyTo(r, rel.targetModel, targetFieldPolicy, ctx, opts))
        : rows_

    // Deserialize → resolve any @from row references → compute → apply the
    // target's field rules. One definition: the three branches below build three
    // different SELECTs and each used to finish its rows with its own copy of
    // this expression, so a step added to one was absent from the other two.
    /**
     * @param {Row[]} rawRows
     * @param {{ mode?: 'list' | 'single' | 'select', selectedFields?: Set<string> | null }} opts
     * @param {Set<string> | null} [requested]
     */
    const finishRelated = (rawRows, opts, requested = null) => {
      const hidden = gatedFromFields(targetFrom, ctx)
      const staged = rawRows.map(r => deserializeFromRow(
        coerceBooleans(deserializeRow(r, targetJsonFields), shapes[rel.targetModel].boolFields),
        targetFrom, hidden))
      resolveFromRowRefs(readDb, staged, targetFrom, ctx)
      const shaped = shapeRelated(
        staged.map(r => applyComputed(r, rel.targetModel, computedFns, ctx, requested)),
        opts)
      if (readSink?.hears && shaped.length) readSink.emit(shaped)
      return shaped
    }

    // A read through a relation is a read of the target, so the target's own
    // `reads: true` trail files it (FJS-3709). An entry names its row by id and
    // is filed under its tenant, so what a nested `select` leaves out of the two is
    // read and stripped again (FJS-4994).
    const readSink = ctx.readSinkFor?.(rel.targetModel) ?? null
    const parseNested = () => {
      if (!nestedSelect) return null
      const wanted = readSink?.hears ? readSink.keys.filter((/** @type {string} */ k) => !nestedSelect[k]) : []
      const parsed = parseSelectArg(
        { ...nestedSelect, ...Object.fromEntries(wanted.map((/** @type {string} */ k) => [k, true])) },
        rel.targetModel, shapes, nestedInclude, computedFns)
      for (const k of wanted) /** @type {NonNullable<typeof parsed>} */ (parsed).injectedFKs.add(k)
      return parsed
    }

    const nestedInclude = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.include ?? null : null
    const nestedSelect  = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.select  ?? null : null
    // Optional per-include filter: include: { posts: { where: { published: true } } }
    const relWhere = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.where ?? null : null
    const relWhereSql = (/** @type {string | null | undefined} */ extraAlias) => {
      if (!relWhere) return { clause: '', params: [] }
      /** @type {any[]} */
      const p = []
      const ws = buildWhere(relWhere, p, null, extraAlias ?? null, null, null, shapes[rel.targetModel].fieldKinds)
      return { clause: ws ? ` AND (${ws})` : '', params: p }
    }
    // Order and window. The order is the relation's ORDER BY, so it holds inside
    // each parent's group; the window is cut per parent after grouping, because
    // the query is one batch across every parent and a LIMIT there would cap the
    // batch. The target's columns are named bare, which the m2m join resolves
    // against its result columns before the join table's.
    const relOrderBy = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.orderBy ?? null : null
    /** @type {any[]} */
    const orderParams = []
    const orderSql    = relOrderBy
      ? buildOrderBy(relOrderBy, orderParams, Object.keys(relMap).length ? relMap : null)
      : ''
    const orderClause = orderSql ? ` ORDER BY ${orderSql}` : ''
    const relOffset   = typeof relInclude === 'object' && relInclude !== true ? relInclude.offset ?? 0 : 0
    const relLimit    = typeof relInclude === 'object' && relInclude !== true ? relInclude.limit ?? null : null
    const windowed    = (/** @type {Row[]} */ group) =>
      relOffset || relLimit != null
        ? group.slice(relOffset, relLimit == null ? undefined : relOffset + relLimit)
        : group
    // Soft delete mode for related table
    const nestedMode   = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.withDeleted ? 'withDeleted' : relInclude.onlyDeleted ? 'onlyDeleted' : 'live'
      : 'live'
    // @@hasTemplates mode for related table — same shape as soft-delete mode.
    const nestedHtMode  = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.withTemplates ? 'withTemplates' : relInclude.onlyTemplates ? 'onlyTemplates' : 'instances'
      : 'instances'
    // The window's mode for the related table — the third of the same shape. `asOf`
    // is deliberately NOT surfaced per include: one read is read at one moment,
    // and a parent read at now holding children read at a different instant is
    // a row nobody could explain.
    const nestedEffMode = typeof relInclude === 'object' && relInclude !== true
      ? relInclude.withExpired ? 'withExpired' : relInclude.onlyExpired ? 'onlyExpired' : 'inForce'
      : 'inForce'

    // An include takes the same flags as a read, so it owes the same refusal:
    // `onlyDeleted` against a target that declares no @@softDelete answers that
    // target's live rows, which is the opposite of the question (FJS-293). The
    // top-level read refuses in sdMode/htMode; this path builds its own SQL and
    // reaches neither.
    if (nestedMode === 'onlyDeleted' && !shapes[rel.targetModel].softDelete)
      throw new CapabilityNotDeclaredError(rel.targetModel, 'onlyDeleted', '@@softDelete',
        'Every row here is live, so there is no deleted-only view to include.')
    if (nestedHtMode === 'onlyTemplates' && shapes[rel.targetModel].hasTemplates === null)
      throw new CapabilityNotDeclaredError(rel.targetModel, 'onlyTemplates', '@@hasTemplates',
        'This model has no template rows, so there is no template-only view to include.')
    if (nestedEffMode === 'onlyExpired') {
      const targetEffective = shapes[rel.targetModel].effective
      if (targetEffective === null)
        throw new CapabilityNotDeclaredError(rel.targetModel, 'onlyExpired', '@@expires or @@effective',
          'Every row here counts at every instant, so there is no out-of-window view to include.')
      if (!targetEffective.imposed)
        throw new ValidationError([{ path: ['include', relName, 'onlyExpired'], message:
          `onlyExpired on an include of ${rel.targetModel} has no moment to be out of force at — its ` +
          `@@effective window is asked rather than imposed, and an include takes no asOf. Read ` +
          `${rel.targetModel} with asOf instead` }])
    }

    const targetJsonFields  = shapes[rel.targetModel].jsonFields
    // The target's @from fields. These paths build their own SQL, so nothing
    // appends the subqueries unless this does — before which an included row
    // carried no @from field at all and a @computed field reading one computed
    // from undefined, silently, on the include path only.
    const targetFrom        = Object.keys(shapes[rel.targetModel].fromFields).length ? shapes[rel.targetModel].fromFields : null
    const targetSoftDelete  = shapes[rel.targetModel].softDelete
    const targetHtField     = shapes[rel.targetModel].hasTemplates
    const targetHasTemplates = targetHtField !== null

    // Build the @@hasTemplates SQL fragment for nested includes. Same logic as
    // injectHasTemplatesFilter but emitted as raw SQL alongside the existing
    // hand-built sdWhere — these include paths bypass buildWhere entirely for
    // performance, so the filter has to be appended manually here.
    const htClause = (targetHasTemplates && nestedHtMode !== 'withTemplates')
      ? (nestedHtMode === 'onlyTemplates'
          ? `"${targetHtField}" = 1`
          : `"${targetHtField}" = 0`)
      : null

    // The @@effective window for the target table, as SQL plus its binds.
    //
    // It is BOUND rather than inlined, where `htClause` is a literal: the edge
    // is a value and a value in a SQL string is how a window starts answering a
    // caller's text. A relation read under an expired parent is the shape this
    // closes — `cart.findMany({ include: { reservations: true } })` returned
    // dead holds while `stockReservation.findMany()` did not, which is one
    // model answering two ways.
    //
    // Only an IMPOSED window reaches here. An `@@effective` target is history
    // that this row points at — `subscription.planVersion` is the price still
    // being charged — and filtering it would answer the pointer with null.
    const effWhere  = targetWindowSql(shapes[rel.targetModel], nestedEffMode, ctx, readDb, tcol)

    if (rel.kind === 'belongsTo') {
      const fkValues = tuplesOf(rows, rel.foreignKeys)
      if (!fkValues.length) { rows.forEach(r => r[relName] = null); continue }

      const parsedNested = parseNested()

      let sqlCols = parsedNested?.sqlCols ?? '*'
      if (parsedNested && sqlCols !== '*')
        for (const ref of rel.referencedKeys) {
          if (sqlCols.includes(`"${tcol(ref)}"`)) continue
          sqlCols = `"${tcol(ref)}", ${sqlCols}`
          parsedNested.injectedFKs.add(ref)
        }
      sqlCols = withFromCols(sqlCols, targetFrom, parsedNested)

      // Build WHERE with soft delete filter for target table
      /** @type {unknown[]} */
      const sdParams = []
      let sdWhere = ''
      const keyMatch = keyIn(rel.referencedKeys.map((/** @type {string} */ r) => `"${tcol(r)}"`), fkValues, sdParams)
      if (targetSoftDelete && nestedMode !== 'withDeleted') {
        sdWhere = `"${tcol('deletedAt')}" IS ${nestedMode === 'onlyDeleted' ? 'NOT NULL' : 'NULL'} AND ${keyMatch}`
      } else {
        sdWhere = keyMatch
      }
      // Append @@hasTemplates filter — composes onto whatever sdWhere produced.
      if (htClause) sdWhere = `${sdWhere} AND ${htClause}`
      if (effWhere) { sdWhere = `${sdWhere} AND ${effWhere.sql}`; sdParams.push(...effWhere.params) }
      // Per-include where filter (belongsTo: filters the parent → nulls if excluded)
      const rw = relWhereSql(null)

      const related = finishRelated(
        runInclude(relDb, rel.targetModel, 'include',
          `SELECT ${sqlCols} FROM "${modelToTable(rel.targetModel)}" WHERE ${sdWhere}${rw.clause}${policyClause}`,
          [...sdParams, ...rw.params, ...policyParams]),
        parsedNested
          ? { mode: 'select', selectedFields: parsedNested.requestedFields }
          : { mode: 'single' },
        parsedNested?.requestedFields)

      const mergedInclude = { ...(nestedInclude ?? {}), ...(parsedNested?.relationSelects ?? {}) }
      if (Object.keys(mergedInclude).length)
        resolveIncludes(readDb, related, mergedInclude, rel.targetModel, ctx)

      const byKey = new Map(related.map(r => [tupleOf(r, rel.referencedKeys), r]))
      for (const row of rows) {
        const raw = byKey.get(tupleOf(row, rel.foreignKeys)) ?? null
        row[relName] = raw && parsedNested
          ? Object.fromEntries(Object.entries(raw).filter(([k]) => parsedNested.requestedFields.has(k) && !parsedNested.injectedFKs.has(k)))
          : raw
      }

    } else if (rel.kind === 'manyToMany') {
      // Implicit m2m — JOIN through the join table.
      // Select j.selfKey alongside t.* so we can group in one pass — no second query.
      const pkField  = rel.selfPk ?? 'id'
      const pkValues = [...new Set(rows.map(r => r[pkField]).filter(v => v != null))]
      if (!pkValues.length) { rows.forEach(r => r[relName] = rel.toOne ? null : []); continue }

      /** @type {unknown[]} */
      const selfBinds = []
      const selfIn    = inList(`j."${rel.selfKey}"`, pkValues, selfBinds)
      const rwM = relWhereSql('t')   // target aliased `t` in the m2m join query

      // @edge fields on the target that decorate THIS join → surface under their
      // namespace, pulled from the join row (the traversal binds the dimension).
      const edgeDescs = Object.values(shapes[rel.targetModel].edges)
        .filter(d => d.storage === 'decorate' && d.table === rel.joinTable)
      const edgeSelect = edgeDescs.map(d => `, j."${d.col}" AS "__edge_${d.col}"`).join('')

      const parsedNested = parseNested()
      const narrowed = !!parsedNested?.dbCols

      // The target is aliased `t` here, so the @from correlation has to be too.
      // A narrowed select reads the target's columns by name, plus only the
      // @from fields it asked for.
      const m2mFrom = !targetFrom ? ''
        : !narrowed ? `, ${fromSelectExpr(targetFrom, true)}`
        : [...parsedNested.requestedFrom].map(n => `, ${targetFrom[n].subquerySqlAliased} AS ${quoteIdent(n)}`).join('')
      const targetCols = parsedNested?.dbCols
        ? parsedNested.dbCols.map((/** @type {string} */ c) => `t.${quoteIdent(c)}`).join(', ')
        : 't.*'

      // A join row outlives its target's removal, expiry and turn into a
      // template, so the target's lifecycle filters apply here as they do on
      // every other branch. `htClause` and `effWhere` name bare columns, so
      // they are re-scoped through a subquery the way the policy is.
      const lifeParts = []
      if (targetSoftDelete && nestedMode !== 'withDeleted')
        lifeParts.push(`${quoteIdent(tcol('deletedAt'))} IS ${nestedMode === 'onlyDeleted' ? 'NOT NULL' : 'NULL'}`)
      if (htClause) lifeParts.push(htClause)
      if (effWhere) lifeParts.push(effWhere.sql)
      const m2mPk      = quoteIdent(tcol(rel.targetPk ?? 'id'))
      const lifeClause = lifeParts.length
        ? ` AND t.${m2mPk} IN (SELECT ${m2mPk} FROM ${quoteIdent(modelToTable(rel.targetModel))} WHERE ${lifeParts.join(' AND ')})`
        : ''

      const rawRows = runInclude(relDb, rel.targetModel, 'include',
        `SELECT ${targetCols}${targetCols ? ', ' : ''}j."${rel.selfKey}" AS __jSelfKey${edgeSelect}${m2mFrom} FROM "${modelToTable(rel.targetModel)}" t ` +
        `INNER JOIN "${rel.joinTable}" j ON j."${rel.targetKey}" = t.${m2mPk} ` +
        `WHERE ${selfIn}${lifeClause}${rwM.clause}${policyInClause}${orderClause}`,
        [...selfBinds, ...(effWhere?.params ?? []), ...rwM.params, ...policyParams, ...orderParams])

      // Strip __jSelfKey before processing so it doesn't leak into the output row
      const selfKeys = rawRows.map(r => { const k = r.__jSelfKey; delete r.__jSelfKey; return k })

      // Pull edge values off each raw row (and strip the temp cols) before shaping.
      const edgeBags = rawRows.map(r => {
        if (!edgeDescs.length) return null
        /** @type {Record<string, Record<string, unknown>>} */
        const bag = {}
        for (const d of edgeDescs) {
          const alias = `__edge_${d.col}`
          const raw = r[alias]
          delete r[alias]
          ;(bag[d.as] ??= {})[d.field] = coerceEdgeValue(raw, d)
        }
        return bag
      })

      const related = finishRelated(rawRows,
        parsedNested
          ? { mode: 'select', selectedFields: parsedNested.requestedFields }
          : { mode: 'list' },
        parsedNested?.requestedFields)

      // Attach namespaced edge values onto each shaped target row.
      if (edgeDescs.length) {
        for (let i = 0; i < related.length; i++) {
          const bag = edgeBags[i]
          if (bag) for (const ns in bag) related[i][ns] = { ...(related[i][ns] ?? {}), ...bag[ns] }
        }
      }

      const mergedInclude = { ...(nestedInclude ?? {}), ...(parsedNested?.relationSelects ?? {}) }
      if (Object.keys(mergedInclude).length)
        resolveIncludes(readDb, related, mergedInclude, rel.targetModel, ctx)

      // Edge namespaces are the join's, not columns the select could name.
      const edgeNs = new Set(edgeDescs.map(d => d.as))
      const grouped = new Map()
      for (const row of rows) grouped.set(row[pkField], [])
      for (let i = 0; i < related.length; i++) {
        const arr = grouped.get(selfKeys[i])
        if (!arr) continue
        arr.push(parsedNested
          ? Object.fromEntries(Object.entries(related[i]).filter(([k]) =>
            edgeNs.has(k) || (parsedNested.requestedFields.has(k) && !parsedNested.injectedFKs.has(k))))
          : related[i])
      }

      for (const row of rows) {
        row[relName] = windowed(grouped.get(row[pkField]) ?? [])
      }

    } else {
      const pkValues = tuplesOf(rows, rel.referencedKeys)
      if (!pkValues.length) { rows.forEach(r => r[relName] = rel.toOne ? null : []); continue }

      const parsedNested = parseNested()

      let sqlCols = parsedNested?.sqlCols ?? '*'
      if (parsedNested && sqlCols !== '*')
        for (const fk of rel.foreignKeys) {
          if (sqlCols.includes(`"${tcol(fk)}"`)) continue
          sqlCols = `"${tcol(fk)}", ${sqlCols}`
          parsedNested.injectedFKs.add(fk)
        }
      sqlCols = withFromCols(sqlCols, targetFrom, parsedNested)

      /** @type {unknown[]} */
      const keyBinds = []
      const keyMatch = keyIn(rel.foreignKeys.map((/** @type {string} */ f) => `"${tcol(f)}"`), pkValues, keyBinds)
      let sdWhere
      if (targetSoftDelete && nestedMode !== 'withDeleted') {
        const sdClause = nestedMode === 'onlyDeleted'
          ? `"${tcol('deletedAt')}" IS NOT NULL` : `"${tcol('deletedAt')}" IS NULL`
        sdWhere = `${sdClause} AND ${keyMatch}`
      } else {
        sdWhere = keyMatch
      }
      if (htClause) sdWhere = `${sdWhere} AND ${htClause}`
      const effBinds = []
      if (effWhere) { sdWhere = `${sdWhere} AND ${effWhere.sql}`; effBinds.push(...effWhere.params) }
      const rwH = relWhereSql(null)

      const related = finishRelated(
        runInclude(relDb, rel.targetModel, 'include',
          `SELECT ${sqlCols} FROM "${modelToTable(rel.targetModel)}" WHERE ${sdWhere}${rwH.clause}${policyClause}${orderClause}`,
          [...keyBinds, ...effBinds, ...rwH.params, ...policyParams, ...orderParams]),
        parsedNested
          ? { mode: 'select', selectedFields: parsedNested.requestedFields }
          : { mode: 'list' },
        parsedNested?.requestedFields)

      const mergedInclude = { ...(nestedInclude ?? {}), ...(parsedNested?.relationSelects ?? {}) }
      if (Object.keys(mergedInclude).length)
        resolveIncludes(readDb, related, mergedInclude, rel.targetModel, ctx)

      /** @type {Map<unknown, Row[]>} */
      const grouped = new Map()
      for (const r of related) {
        const k = tupleOf(r, rel.foreignKeys)
        if (!grouped.has(k)) grouped.set(k, [])
        grouped.get(k)?.push(r)
      }

      for (const row of rows) {
        const group = windowed(grouped.get(tupleOf(row, rel.referencedKeys)) ?? [])
        const shaped = parsedNested
          ? group.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => parsedNested.requestedFields.has(k) && !parsedNested.injectedFKs.has(k))))
          : group
        row[relName] = rel.toOne ? (shaped[0] ?? null) : shaped
      }
    }
  }

  return rows
}
