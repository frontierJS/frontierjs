// @ts-check
// exclusion.js — no two rows sharing a scope's key may overlap on their range
//
// `scope person(employeeId)` declared once; `@@exclude(person, range: [a, b])`
// on every model that holds a slice of that person's time (`FJS-D474`). What is
// here is the runtime half: a ledger of the keys a write unit touched, and the
// grade run over every member when that unit ends.
//
// ── Why at the END of the write unit, and why that is the lock ──────────────
//
// The grade runs where the cardinality grade runs: the outermost commit, with
// `BEGIN IMMEDIATE` held on every file a write can reach. That write lock is
// what the hand-written `$lock('person:…')` in each scheduling service was
// standing in for, and it covers more than the key does — so a second writer,
// in this process or another, cannot land a row between the read and the
// COMMIT. A `_locks` row taken on top would serialize nothing more.
//
// ── Under the Data boundary ─────────────────────────────────────────────────
//
// The members are read on the raw connection, never through the caller's row
// policy. The manager assigning a shift may not read the employee's leave, and
// the leave still decides whether the shift may exist (FJS-1215 finding 5).
// What leaves the grade is the refusal, which names both rows by model and id
// and carries neither row's contents.
//
// ── What a range is ─────────────────────────────────────────────────────────
//
// Half-open, `[start, end)`, the interval `@@effective` already reads by: a
// shift ending at 17:00 and one starting at 17:00 do not overlap. A null start
// is *always has been* and a null end is *still going*, which is the clock-in
// with no clock-out. A day crosses to an instant at UTC midnight, the one
// crossing `FJS-D351` allows until somebody says whose midnight it is.
//
// A key that already holds an overlap is graded whole the next time a write
// touches it, as a touched parent's count is. Rows no write touched are
// `verifyConstraints`' question, not this one's.

import { OverlapConflictError } from './errors.js'
import { quoteIdent }           from './query.js'

// The ledger is an ARRAY for the reason cardinality's is: a SAVEPOINT rollback
// truncates it to a mark, and a key noted by a rolled-back write must go with it.
export function createExclusionLedger(/** @type {any} */ map, /** @type {any} */ connFor) {
  /** @type {any[]} */
  const dirty = []

  return {
    get length() { return dirty.length },
    truncate(/** @type {number} */ mark) { dirty.length = mark },

    // A row was written, is about to be, or was removed. Its key is the one
    // whose members are graded; a removal grades clean, and costs one read.
    note(/** @type {any} */ model, /** @type {any} */ row) {
      if (!row) return
      for (const name of map.byModel[model] ?? []) {
        const member = map.scopes[name].members.find((/** @type {any} */ m) => m.model === model)
        const key = keyOf(member, row)
        if (key.some((/** @type {any} */ v) => v == null)) continue    // a row with no person excludes nothing
        // An operator payload (`{ increment: 1 }`) is not the stored key, and an
        // object bound into a statement voids every binding in it (FJS-199).
        // The key the row held before is noted from the table instead.
        if (key.some((/** @type {any} */ v) => typeof v === 'object')) continue
        dirty.push({ scope: name, key, model })
      }
    },

    // A parent row whose column a member @froms moved: every key its children
    // hold is graded. `refs` are the parent rows' referenced values, read
    // before the write by the caller's own WHERE. The children's keys are read
    // at the grade, after the write: a key read through the parent (`FJS-D2443`)
    // is the one the write moved them TO, and the key they left cannot overlap.
    noteThrough(/** @type {any} */ edge, /** @type {any} */ refs) {
      if (!connFor(edge.member) || !refs.length) return
      for (const ref of refs) {
        const vals = edge.refFields.map((/** @type {any} */ f) => ref[f])
        if (vals.some((/** @type {any} */ v) => v == null || typeof v === 'object')) continue
        dirty.push({ edge, vals })
      }
    },

    grade() {
      if (!dirty.length) return
      const touched = new Map()
      const add = (/** @type {any} */ scope, /** @type {any} */ key, /** @type {any} */ model) => {
        const sig = `${scope}\u0000${key.map((/** @type {any} */ v) => `${typeof v}:${v}`).join('\u0000')}`
        if (!touched.has(sig)) touched.set(sig, { scope, key, models: new Set() })
        touched.get(sig).models.add(model)
      }
      for (const d of dirty) {
        if (!d.edge) { add(d.scope, d.key, d.model); continue }
        for (const key of childKeys(d.edge, d.vals))
          if (!key.some((/** @type {any} */ v) => v == null)) add(d.edge.scope, key, d.edge.member)
      }
      for (const { scope, key, models } of touched.values())
        gradeKey(map.scopes[scope], key, connFor, models)
    },
  }

  // A key field read through a to-one @from is resolved by the FK the row
  // names, so an Assignment created or moved onto a Shift takes that Shift's
  // day. A parent that is missing, soft-deleted or a template answers no key,
  // and the row is graded against nothing rather than matched on NULL.
  function keyOf(/** @type {any} */ member, /** @type {any} */ row) {
    return member.keyFields.map((/** @type {any} */ f, /** @type {number} */ i) => {
      const hop = member.keyHops?.[i]
      if (!hop || !hop.fkFields.every((/** @type {string} */ k) => Object.hasOwn(row, k))) return row[f] ?? row[member.keyColumns[i]]
      const fks = hop.fkFields.map((/** @type {string} */ k) => row[k])
      if (fks.some((/** @type {any} */ v) => v == null || typeof v === 'object')) return null
      const conn = connFor(member.model)
      if (!conn) return null
      const sql = `SELECT ${hop.sql} AS "k" FROM (SELECT ${hop.fkColumns.map((/** @type {string} */ c) => `? AS ${quoteIdent(c)}`).join(', ')}) ` +
                  `${quoteIdent(member.table)} WHERE ${hop.live}`
      return conn.query(sql).get(...fks)?.k ?? null
    })
  }

  function childKeys(/** @type {any} */ edge, /** @type {any[]} */ vals) {
    const sel = edge.keyReads.map((/** @type {string} */ r, /** @type {number} */ i) => `${r} AS ${quoteIdent(edge.keyFields[i])}`).join(', ')
    const sql = `SELECT DISTINCT ${sel} FROM ${quoteIdent(edge.table)} WHERE ${edge.pairs.map((/** @type {any} */ [c]) => `${quoteIdent(c)} = ?`).join(' AND ')}`
    return connFor(edge.member).query(sql).all(...vals).map((/** @type {any} */ row) => edge.keyFields.map((/** @type {string} */ f) => row[f]))
  }
}

function gradeKey(/** @type {any} */ scope, /** @type {any} */ key, /** @type {any} */ connFor, /** @type {any} */ written) {
  // One field's key is that value; a pair's is the pair.
  const shown = key.length === 1 ? key[0] : key
  const spans = []
  for (const m of scope.members) {
    const conn = connFor(m.model)
    if (!conn) continue
    const id  = m.idColumn ? `"${m.idColumn}"` : 'rowid'
    const sql = `SELECT ${id} AS "id", ${m.reads[0]} AS "a", ${m.reads[1]} AS "b" ` +
                `FROM "${m.table}" WHERE ${[...m.keyReads.map((/** @type {any} */ r) => `${r} = ?`), ...m.filters].join(' AND ')}`
    for (const r of conn.query(sql).all(...key)) {
      const start = toPoint(r.a, m.kinds[0], -Infinity)
      const end   = toPoint(r.b, m.kinds[1],  Infinity)
      // An end before its start covers nothing, and NaN compares false both
      // ways — either would let the row through every check in silence.
      if (Number.isNaN(start) || Number.isNaN(end) || end < start)
        throw new OverlapConflictError(m.model,
          `${m.model} ${r.id} has ${m.range[0]} ${JSON.stringify(r.a)} and ${m.range[1]} ${JSON.stringify(r.b)}, ` +
          `which is not a range — its end must not be before its start`,
          { id: r.id, scope: scope.name, key: shown, field: m.range[1] })
      if (start === end) continue                 // [a, a) is empty and overlaps nothing
      spans.push({ member: m, id: r.id, start, end })
    }
  }
  // Sorted by start, one sweep: a span that begins before the furthest end seen
  // so far overlaps the span that reached it.
  spans.sort((x, y) => x.start - y.start)
  let open = null
  for (const s of spans) {
    if (open && s.start < open.end) {
      // Marked on the model this write touched, so a form puts it under its box.
      const [mine, other] = written.has(s.member.model) ? [s, open] : [open, s]
      throw overlap(scope, shown, mine, other)
    }
    if (!open || s.end > open.end) open = s
  }
}

// The other row may be on a model the caller cannot read, so it is named by
// model and id and nothing of it is quoted.
function overlap(/** @type {any} */ scope, /** @type {any} */ key, /** @type {any} */ mine, /** @type {any} */ other) {
  const m = mine.member, o = other.member
  const range = (/** @type {any} */ x) => `[${x.range.join(', ')}]`
  return new OverlapConflictError(m.model,
    `${m.model} ${mine.id} overlaps ${o.model} ${other.id} on ${range(m)}` +
    (o.model === m.model ? '' : ` against ${range(o)}`) +
    ` — @@exclude(${scope.name}) allows no two rows with the same ${scope.fields.join(' and ')} ${JSON.stringify(key)} to overlap`,
    { id: mine.id, scope: scope.name, key, field: m.range[0], with: /** @type {any} */ ({ model: o.model, id: other.id }) })
}

function toPoint(/** @type {any} */ v, /** @type {any} */ kind, /** @type {number} */ none) {
  if (v == null) return none
  if (kind === 'number' || typeof v === 'number') return Number(v)
  if (kind === 'clock') return clockSeconds(v)
  if (kind === 'day') return Date.parse(`${String(v).slice(0, 10)}T00:00:00.000Z`)
  return Date.parse(v)
}

// A time of day as seconds past midnight. `@time` is HH:MM, or HH:MM:SS where
// the column admits seconds; comparing the text would put '12:00' before
// '12:00:00' and call equal points different.
function clockSeconds(/** @type {any} */ v) {
  const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(v))
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] ?? 0) : NaN
}
