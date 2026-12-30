// @ts-check
// batch-rows.js — a batch's payloads as the rows that will be written: what the
// engine puts in a row the caller did not, in the one order createMany and
// upsertMany both owe. Built once per table by `makeTable`.

import {
  applyAuthDefaults, applyGeneratedDefaults, applySequences, noteStamp, stampFromAuth,
} from './stamps.js'

export function makeBatchRows(/** @type {any} */ shape, /** @type {any} */ ctx, /** @type {any} */ deps) {
  const { modelName } = shape
  const { writeDb, _ranks, applyPathDefaults, applyFieldRefDefaults, applyRanks, writeData, asBatchRowError } = deps

  // Ahead of the unit: a one-hop default reads another row, which a stamp
  // inside the unit cannot. `stamped` excuses it from the parent check.
  async function stampPaths(/** @type {any[]} */ data) {
    const stamped = data.map(() => new Set())
    if (!shape.pathDefaults.length) return { data, stamped }
    const out = []
    for (const [i, row] of data.entries()) out.push(await applyPathDefaults(row, stamped[i]))
    return { data: out, stamped }
  }

  // INSIDE the unit, because a @sequence bumps its counter in the database: run
  // before it, that was 2 auto-commit statements per row (~16x slower) and a
  // counter stayed bumped when the batch failed.
  function stampBatch(/** @type {any[]} */ data, { system = /** @type {any} */ (null), updatedBy = false, keyGraded = false } = {}) {
    const rankMemo = _ranks.length ? new Map() : null
    /** @type {any[]} */
    const minted = []
    const rows = data.map((item, i) => {
      let d = item
      // Per ROW — rows are not required to be uniform, so one shared set
      // would let row 0's stamp excuse row 1's caller-supplied column.
      const stamped = new Set()
      const stamp = (/** @type {string} */ field, /** @type {any} */ value) => {
        noteStamp(stamped, d, field)
        d = { ...(d ?? {}), [field]: value }
      }
      if (shape.autoId && d?.[shape.autoId.field] == null) stamp(shape.autoId.field, shape.autoId.generate())
      d = applyGeneratedDefaults(d, shape.generatedDefaults, stamped)
      d = applyAuthDefaults(d, shape.authDefaults, ctx.auth, stamped)
      d = stampFromAuth(d, shape.createdBy, ctx.auth, stamped)
      if (updatedBy) d = stampFromAuth(d, shape.updatedBy, ctx.auth, stamped)
      d = applyFieldRefDefaults(d, stamped)
      if (shape.version) stamp(shape.version, 1)
      d = applySequences(d, modelName, shape.sequences, writeDb, stamped)
      d = applyRanks(d, stamped, rankMemo)
      minted[i] = _ranks.filter((/** @type {any} */ r) => stamped.has(r.field))
      // A validation failure here names the field and, without this, no row.
      // The row itself is NOT passed on: it is the caller's payload before
      // writeData ran, so a @encrypted value in it is still plaintext.
      try { return writeData(d, { requireAll: true, system, stamped, creating: true, keyGraded }) }
      catch (e) { throw asBatchRowError(e, i, data.length, null) }
    })
    return { rows, minted }
  }

  return { stampPaths, stampBatch }
}
