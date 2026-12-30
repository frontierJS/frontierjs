// @ts-check
// upsert-many.js — upsertMany's two planning halves: what it decides before its
// unit opens, and one INSERT … ON CONFLICT per row as a write plan. Graded as a
// create and an update at once (FJS-720): the insert half against the create
// gate and policy, the ON CONFLICT half as an updateMany over rows nobody read.
// `writeUnit` runs the plan, so every rule a write owes is applied there.

import { BulkTransitionError, SoftDeletedUniqueError } from './errors.js'
import { buildPolicyFilter } from './policy.js'
import { quoteIdent } from './query.js'
import { authStamped } from './stamps.js'
import { enforceValueSets } from './valuesets.js'
import { monotonicFields, historyFields } from './schema-maps.js'
import { ValidationError } from './validate.js'
import { tenantColumnOf } from './tenancy.js'
import { keyChangeRefusal } from './key-writes.js'

export function makeUpsertMany(/** @type {any} */ shape, /** @type {any} */ ctx, /** @type {any} */ deps) {
  const { tableName, modelName, softDelete } = shape
  const {
    _bulkTransitionField, refuseSoftDeleteWrite, refuseOffEntry, refuseBulkNested, refuseSystemEntries,
    extractWriteOps, idField, plugins, writeDb, col, stampSets, hasTemplatesField, hiddenParents, checkCreate,
    deferrable, holdDenial, firstRefusal, _sealInsertSql, sealInsertGuard, asBatchRowError, tableHasLogWork,
    announceFor, notesParents, mintsParent, zoneTouched, stampPaths, stampBatch,
    keyCols, chosenKeyRefusal,
  } = deps

  // ── upsertMany ──────────────────────────────────────────────────────────
  // Bulk upsert — one SQL statement, one round trip.
  //
  // conflictTarget — the column(s) that define uniqueness (default: idField).
  // All supplied fields are updated on conflict; unspecified fields keep
  // their existing values.
  //
  //   await db.post.upsertMany({
  //     data: [{ id: 1, title: 'A' }, { id: 2, title: 'B' }],
  //   })
  //
  //   // Custom conflict target (e.g. unique slug)
  //   await db.post.upsertMany({
  //     data: [{ slug: 'hello', title: 'Hello' }],
  //     conflictTarget: ['slug'],
  //     update: ['title'],   // only update these fields on conflict
  //   })

  /** @param {{ data?: any, conflictTarget?: any, update?: any, system?: any, announce?: any }} [args] */
  async function prepareUpsertMany({ data, conflictTarget, update: updateFields, system, announce } = {}) {
    // The `update:` half is an ON CONFLICT SET over rows nobody read, which is
    // `updateMany`'s problem exactly. The insert half is a create, graded
    // against the entry below.
    const _upMove = _bulkTransitionField(updateFields, 'upsertMany')
    if (_upMove) throw new BulkTransitionError(modelName, _upMove, 'upsertMany')
    // SQLite's DO UPDATE … WHERE would skip a row going backwards and count it
    // as nothing, where update() and updateMany() refuse it by name.
    const _upMono = monotonicFields(shape.model).find(m => updateFields == null
      ? data?.some((/** @type {any} */ d) => d?.[m.field] !== undefined)
      : [updateFields].flat().includes(m.field))
    if (_upMono) throw new ValidationError([{ path: [_upMono.field], message:
      `${modelName}.${_upMono.field} is @monotonic, and upsertMany cannot hold its conflict half to a direction. ` +
      `Leave it out of update:, or write it with update() or updateMany(), which refuse a backwards write by name` }])
    // The insert half's guard checked the payload's key and day. A conflict half
    // writing some of the fold's columns and keeping the others lands the row
    // on a key and day nobody checked, which may be a folded one.
    if (shape.fold) {
      const foldCols = [...shape.fold.keys, shape.fold.clock].map((/** @type {any} */ c) => c.field)
      const halves   = updateFields == null
        ? (data ?? []).map((/** @type {any} */ d) => foldCols.filter(f => d?.[f] !== undefined))
        : [foldCols.filter(f => [updateFields].flat().includes(f))]
      const partial  = halves.find((/** @type {string[]} */ n) => n.length && n.length < foldCols.length)
      if (partial) throw new ValidationError([{ path: [partial[0]], message:
        `${modelName} folds into ${shape.fold.into} by ${foldCols.join(', ')}, and upsertMany's conflict half would write ` +
        `${partial.join(', ')} and keep the rest, so a row could move into a folded day its create half never checked. ` +
        `Write all of them or none, or write it with update(), which refuses that move by name` }])
    }
    const _upHist = historyFields(ctx.schema?.models ?? [], shape.model)
      .find(h => data?.some((/** @type {any} */ d) => d?.[h.field] !== undefined))
    if (_upHist) throw new ValidationError([{ path: [_upHist.field], message:
      `${modelName}.${_upHist.field} is @history(into: ${_upHist.target}), and upsertMany does not append to it. ` +
      `Write it with create(), update() or upsert(), which do` }])
    // No `update:` list sets every key the rows carry on a conflict.
    refuseSoftDeleteWrite(updateFields == null ? data?.find((/** @type {any} */ d) => d?.deletedAt !== undefined) : [updateFields].flat(), 'upsertMany')
    if (!data?.length) return null
    // Under row tenancy a `@unique` was built as (tenant, field) (`FJS-D310`),
    // so a target naming the field alone matches no index and SQLite refuses
    // it without naming the model or the column (`FJS-1918`). The target is
    // widened only when that scoped constraint exists, so a target the caller
    // already led with the tenant column, or one of a `@unique(global)`, is
    // taken as written.
    const target = (() => {
      const named = conflictTarget
        ? (Array.isArray(conflictTarget) ? conflictTarget : [conflictTarget])
        : [idField]
      const column = tenantColumnOf(ctx.schema, shape.model)
      if (!column || named.includes(column)) return named
      const scoped = shape.model.attributes?.some((/** @type {any} */ a) =>
        (a.kind === 'uniqueIndex' || a.kind === 'partialUnique') && a.generated === 'tenancy' &&
        a.fields.length === named.length + 1 && a.fields[0] === column &&
        named.every((/** @type {any} */ c, /** @type {number} */ i) => a.fields[i + 1] === c))
      return scoped ? [column, ...named] : named
    })()
    const keyNamed = updateFields == null ? []
      : [updateFields].flat().filter((/** @type {string} */ c) => keyCols.includes(c) && !target.includes(c))
    if (keyNamed.length) throw keyChangeRefusal(modelName, keyNamed,
      'Leave it out of update: — on a conflict the stored row keeps its key.')
    refuseBulkNested(data, 'upsertMany')
    for (const row of data) extractWriteOps(row, { where: 'upsertMany' })
    refuseSystemEntries(system, ['create', 'update'])
    const { mode, wantRows } = announceFor(announce)
    // The create/update split costs one SELECT per row and is what a logged
    // model already pays for its trail. At the `rows` tier it is worth paying
    // again: the caller asked for precision, and knowing which half a row fell
    // in is the difference between announcing `create` and announcing `update`
    // — the compromise the collection form has to make and this one does not.
    // The conflict half's post-update rule reads the row as it is now, which
    // only RETURNING carries — updateMany's reason (FJS-1730).
    const post     = ctx.hasPolicies && !!shape.policy['postUpdate']
    const needRows = tableHasLogWork || wantRows || post || !!plugins?.hearsWrites || mintsParent || data.some(zoneTouched)
    if (plugins?.hasPlugins) await plugins.beforeCreate(modelName, { data, system }, ctx)
    // The conflict half is an update and is graded as one — without this a
    // caller below the update gate overwrote any row by naming its key
    // (`FJS-1700`). Graded whether or not a row conflicts, as updateMany is
    // for a where that matches nothing: the standing is the call's, not the
    // row's. Only an explicit `update: []` is insert-only. The shape carries
    // the KEYS the conflict would set, which is what a capability grades.
    if (plugins?.hasPlugins && !(Array.isArray(updateFields) && !updateFields.length)) {
      const _usKeys = updateFields
        ? [updateFields].flat()
        : [...new Set(data.flatMap((/** @type {any} */ d) => Object.keys(d)))]
            .filter((/** @type {any} */ k) => !target.includes(k) && !keyCols.includes(k))
      await plugins.beforeUpdate(modelName, { data: Object.fromEntries(_usKeys.map((/** @type {any} */ k) => [k, undefined])), system }, ctx)
    }
    await enforceValueSets(modelName, data, ctx)
    data = refuseOffEntry(data)
    const paths = await stampPaths(data)
    data = paths.data
    // Taken before the unit: a column the engine stamps is not the caller's.
    const supplied = new Set(data.flatMap((/** @type {any} */ d) => Object.keys(d ?? {})))
    const hidden = await hiddenParents(data, paths.stamped, system, true)
    // A row of the insert half whose hidden parent it may open is asked again
    // once the batch is written, as createMany's is (FJS-D576). Which rows
    // insert is known only under the lock, so the unit awaits when any could.
    // `hidden` is sparse, so the rows are walked and not it.
    const mayDefer = data.some((/** @type {any} */ _, /** @type {number} */ i) => deferrable(hidden[i]) || ctx.hasPolicies && hidden.absent.has(i))
    return { data, conflictTarget, updateFields, target, system, hidden, mayDefer, mode, post, needRows, supplied }
  }

  // Built INSIDE the unit: the stamps write (a @sequence), and which half a row
  // falls in is what the table holds under the lock.
  /** @param {any} prepared */
  function upsertManyPlan({ data, conflictTarget, updateFields, target, system, hidden, mode, post, needRows, supplied }) {
    // Which author columns WE are about to fill. An upsert is an insert for
    // some rows and an update for others, and a create-time column must not
    // ride the ON CONFLICT SET clause — a conflict is an update, and an update
    // may not rewrite who created the row. Columns the CALLER supplied are not
    // in this set: naming one is an explicit request, and excluding it would
    // change behavior that predates the stamps.
    const authorCols = new Set(
      [...shape.createdBy, ...shape.authDefaults]
        .map((/** @type {any} */ s) => s.field).filter((/** @type {any} */ f) => !supplied.has(f)))

    // The last editor, for an explicit `update:` list that leaves the column out:
    // the row changes, so who changed it does. `cols` holds the column only where
    // there is a principal to stamp.
    const withEditor = (/** @type {string[]} */ named, /** @type {string[]} */ cols) => !named.length ? named
      : [...named, ...shape.updatedBy.map((/** @type {any} */ s) => s.field)
        .filter((/** @type {string} */ f) => cols.includes(f) && !named.includes(f))]

    const usVersion = shape.version
    const { rows, minted } = stampBatch(data, { system, updatedBy: true, keyGraded: true })
    // Owed only by a row that inserts: naming the key is how a batch says which
    // rows to update.
    const chosenKeys = data.map((/** @type {any} */ d) => chosenKeyRefusal(d, system))

    // The live row a payload's key names; null when it names none, since a NULL
    // in the key conflicts with nothing.
    const keyed = (/** @type {any} */ row) => target.some((/** @type {any} */ c) => row[c] == null) ? null : {
      sql:    target.map((/** @type {any} */ c) => `${quoteIdent(col(c))} = ?`).join(' AND '),
      params: target.map((/** @type {any} */ c) => row[c]),
    }
    const keyOf = (/** @type {any} */ row) => JSON.stringify(target.map((/** @type {any} */ c) => row[c] ?? null))

    // ON CONFLICT DO UPDATE is resolved by SQLite, which has never heard of
    // soft delete — so a batch whose conflict key matched a DELETED row
    // wrote the update INTO that row and reported `{count: 1}`. The write
    // landed where no read returns it and `deletedAt` was never cleared, so
    // it was invisible for good and the caller was told it succeeded
    // (FJS-276). Asked BEFORE the statement runs, because afterwards the
    // write has already happened.
    if (softDelete) {
      for (const [i, row] of rows.entries()) {
        const at = keyed(row)
        const hit = at && writeDb.query(
          `SELECT * FROM ${quoteIdent(tableName)} WHERE ${at.sql} AND ${quoteIdent(col('deletedAt'))} IS NOT NULL LIMIT 1`
        ).get(...at.params)
        if (hit) throw asBatchRowError(new SoftDeletedUniqueError(
          modelName, target, target.map((/** @type {any} */ c) => row[c]), hit[idField], idField), i, rows.length, row)
      }
    }

    // ── Which rows are inserts and which are updates ─────────────────────
    //
    // Both halves are policied and they are policied by DIFFERENT rules, so
    // the split has to be known before either can be applied: a row that
    // will insert is a create and a row that will conflict is an update.
    // It was neither — `create()` refused planting a row owned by somebody
    // else and `upsertMany` planted it, `update()` refused writing to their
    // row and `upsertMany` wrote it (`FJS-720`). `createMany` has always
    // checked the create policy one verb along, which is what makes the
    // cost known rather than guessed: the same lookup the audit trail
    // already pays for on a logged model.
    // The lookup is what the CREATE half needs, so it is paid for policies
    // alone: the template guard rides the statement's own WHERE and knows
    // nothing about which rows already exist.
    const split   = needRows || ctx.hasPolicies || notesParents || chosenKeys.some(Boolean)
    const present = new Set()
    if (split) for (const row of rows) {
      const at = keyed(row)
      if (at && writeDb.query(`SELECT 1 FROM ${quoteIdent(tableName)} WHERE ${at.sql} LIMIT 1`).get(...at.params)) present.add(keyOf(row))
    }

    for (const [i, row] of rows.entries())
      if (chosenKeys[i] && !present.has(keyOf(row))) throw asBatchRowError(chosenKeys[i], i, rows.length, data[i])

    // The INSERT half, refused whole like `createMany`'s — a batch is one
    // call, and half of it landing is a worse answer than none of it.
    const refusals = [...hidden]
    const deferred = new Map()
    if (ctx.hasPolicies) {
      for (const [i, row] of rows.entries()) {
        if (present.has(keyOf(row))) continue
        const graded = authStamped(data[i], modelName, ctx)
        const chains = hidden.chains.get(i)
        let parent, denied = null, trial
        try { parent = checkCreate(graded, hidden[i], chains) }
        catch (e) {
          try { trial = holdDenial(e, hidden[i], hidden.absent.has(i)) }
          catch (e2) { throw asBatchRowError(e2, i, rows.length, data[i]) }
          denied = e
        }
        trial ??= !parent && deferrable(hidden[i])
        if (trial) deferred.set(i, { refusal: hidden[i] ?? null, denied, row: graded, chains })
        refusals[i] = trial ? null : denied ?? firstRefusal(parent, hidden[i])
      }
    }

    // The UPDATE half rides SQLite's own `DO UPDATE … WHERE`, where an
    // unqualified column is the EXISTING row — which is exactly the row the
    // update policy is about, and the same predicate `updateMany` puts in
    // its WHERE. A row the policy excludes is skipped rather than refused,
    // for `updateMany`'s reason: a bulk write narrows, it does not throw.
    const updPolicy = ctx.hasPolicies
      ? buildPolicyFilter(modelName, 'update', ctx)
      : null
    // A template is a live row in a parallel category, so a bulk write must
    // not reach one it did not ask for — the rule `updateMany` applies
    // through `applyHtFilter` and this statement builds no WHERE to carry.
    const guards = [
      ...(updPolicy ? [updPolicy.sql] : []),
      ...(hasTemplatesField ? [`${quoteIdent(col(hasTemplatesField))} = 0`] : []),
    ]
    const guardSql    = guards.length ? guards.join(' AND ') : null
    const guardParams = updPolicy?.params ?? []

    // One statement per row shape — see createMany. The SET clause is
    // derived from the shape's own columns, so a row carrying a column the
    // batch's first row omitted updates it on conflict rather than losing it.
    const stmts = new Map()
    const stmtFor = (/** @type {any} */ cols, /** @type {any[]} */ minted = []) => {
      const key = cols.join(' ') + (minted.length ? ' | ' + minted.map((/** @type {any} */ r) => r.field).join(' ') : '')
      let entry = stmts.get(key)
      if (entry) return entry

      // Build UPDATE SET clause — only the fields that aren't in the conflict target
      // An explicit `update:` list still wins outright — naming an author
      // column there is a deliberate request to move it on conflict.
      const updateCols = updateFields
        ? withEditor([updateFields].flat().filter((/** @type {any} */ c) => cols.includes(c)), cols)
        : cols.filter((/** @type {any} */ c) => !target.includes(c) && !authorCols.has(c) && !keyCols.includes(c))

      let s = _sealInsertSql
        ? `INSERT INTO "${tableName}" (${cols.map((/** @type {any} */ c) => `"${col(c)}"`).join(', ')}) SELECT ${cols.map(() => '?').join(', ')} WHERE ${_sealInsertSql}`
        : `INSERT INTO "${tableName}" (${cols.map((/** @type {any} */ c) => `"${col(c)}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`

      // The SET speaks columns, as the INSERT above does: a field name on a
      // @map model is `no such column: excluded.<field>`.
      const _qt = quoteIdent(tableName)
      const _qc = (/** @type {string} */ c) => quoteIdent(col(c))
      const _mintedRank = (/** @type {any} */ c) => minted.find((/** @type {any} */ r) => r.field === c)
      const _rankSet = (/** @type {any} */ r) => {
        const same = r.scope.map((/** @type {any} */ f) => `${_qt}.${_qc(f)} IS excluded.${_qc(f)}`).join(' AND ')
        return `${_qc(r.field)} = CASE WHEN ${same} THEN ${_qt}.${_qc(r.field)} ELSE excluded.${_qc(r.field)} END`
      }
      // @version rides the INSERT at 1 and is BUMPED on conflict, never taken
      // from `excluded` — that would reset an existing row to 1 and make every
      // stale editor's version look current again.
      const setPairs = updateCols
        .filter((/** @type {any} */ c) => c !== usVersion)
        .map((/** @type {any} */ c) => _mintedRank(c) ? _rankSet(_mintedRank(c)) : `${_qc(c)} = excluded.${_qc(c)}`)
      // `update: []` is insert-only: a row it leaves alone keeps its version.
      if (usVersion && updateCols.length) setPairs.push(`${_qc(usVersion)} = ${_qt}.${_qc(usVersion)} + 1`)
      // A conflict is an update, so it stamps. `setPairs.length` is what
      // decides whether this row updates at all, so the stamp is added
      // after that test and never turns a DO NOTHING into a DO UPDATE.
      if (setPairs.length) setPairs.push(...stampSets(updateCols))

      if (setPairs.length) {
        const conflictSql = target.map(_qc).join(', ')
        s += ` ON CONFLICT(${conflictSql}) DO UPDATE SET ${setPairs.join(', ')}`
        if (guardSql) s += ` WHERE ${guardSql}`
      } else if (!updateFields && cols.some((/** @type {any} */ c) => keyCols.includes(c) && !target.includes(c))) {
        // Named, so a payload key another row holds is still a refusal. The bare
        // form below would skip that row without a word.
        s += ` ON CONFLICT(${target.map(_qc).join(', ')}) DO NOTHING`
      } else {
        s += ` ON CONFLICT DO NOTHING`
      }

      // RETURNING on a logged model, so the entry names rows by their real id —
      // see createMany. ON CONFLICT DO NOTHING returns nothing for a skipped row.
      if (needRows) s += ` RETURNING *`
      entry = { cols, updateCols, sql: s, skips: !setPairs.length }
      stmts.set(key, entry)
      return entry
    }

    const statements = rows.map((/** @type {any} */ row, /** @type {number} */ i) => {
      const { cols, updateCols, sql, skips } = stmtFor(Object.keys(row), minted[i])
      const seal = sealInsertGuard(row)
      const st = {
        // The guard's binds are last: ON CONFLICT … WHERE is the statement's tail.
        sql, params: [...cols.map((/** @type {any} */ c) => row[c] ?? null), ...(seal?.params ?? []), ...guardParams],
        data: row, seal, refusal: refusals[i] ?? null, one: !guardSql && !skips,
      }
      if (!split) return st
      const at = keyed(row)
      return {
        ...st,
        key:  at ? keyOf(row) : null,
        sets: Object.fromEntries(updateCols.map((/** @type {any} */ c) => [c, row[c]])),
        // A template in the way is a miss, as it is to updateMany.
        reaches: skips || !at ? null
          : { ...at, sql: at.sql + (hasTemplatesField ? ` AND ${quoteIdent(col(hasTemplatesField))} = 0` : '') },
      }
    })
    return {
      verb: 'upsertMany', op: 'upsert', statements, count: null, returning: needRows, where: null,
      args: { data, conflictTarget, update: updateFields },
      query: { sql: [...stmts.values()].map((/** @type {any} */ e) => e.sql).join('\n'), params: null },
      prefetch: false, moves: null, exclusion: null, post, softCascade: null, batch: true,
      logs: tableHasLogWork, system,
      // Every row named here now exists with new values, so the collection form
      // says `update`; `create` would be wrong for the conflicting majority.
      announce: { mode, event: 'update', operation: 'upsertMany', where: undefined },
      result: null, bare: false, refuse: null, before: null, transition: null, deferred, present: split ? present : null,
    }
  }

  return { prepareUpsertMany, upsertManyPlan }
}
