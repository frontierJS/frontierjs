// The reference model: what the docs say each verb does, over plain arrays.
// Nothing here may be imported or copied from src/ — an oracle derived from the
// code it grades proves nothing. Every rule it applies names its sentence in
// docs/differential.md; a case the docs leave open throws Skip and is never run.
//
// Two models, Box and Doc, carry the same columns and the same rule kinds; Doc
// belongs to Box through `boxId`. Every rule can be switched off by key
// (`predict(op, i, 'doc.soft')`), which is how the runner learns whether a rule
// DECIDED an answer: the same case predicted without it reads differently.

// Open disagreements, each an ISSUES.md row named where the model bends to it
// (FJS-5032 to FJS-5037). With the switch on, the model answers as litestone
// does at each one so a run can see past them; DIFFERENTIAL_KNOWN=off grades
// them again, and the excuse goes when its row closes.
export const KNOWN = process.env.DIFFERENTIAL_KNOWN !== 'off'

export const BASE = Date.UTC(2030, 0, 1)
export const stampAt = t => new Date(BASE + t * 1000).toISOString()

export class Skip extends Error {}
export class Refusal extends Error {
  constructor(errs) { super('refusal'); this.errs = errs }
}

const clone = v => structuredClone(v)
const byId = (a, b) => a.id - b.id
const NAMES = { box: 'Box', doc: 'Doc' }

// Classes the docs do not name; docs/differential.md § Observed only.
const GUARDED_WRITE = 'AccessDeniedError'
const GUARDED_WHERE = 'AccessDeniedError'

// ── the policy language, three-valued: true · false · null (UNKNOWN) ─────────

function operand(o, row, auth, ctx) {
  if ('lit' in o) return o.lit
  if ('col' in o) return row[o.col] ?? null
  if ('path' in o) return ctx.model.parentValue(ctx, row, o.path)
  if (auth == null) return null
  if (o.authId) return auth.id ?? null
  return auth[o.claim] ?? null
}

const ORDER = {
  '==': (l, r) => l === r, '!=': (l, r) => l !== r,
  '>': (l, r) => l > r, '>=': (l, r) => l >= r, '<': (l, r) => l < r, '<=': (l, r) => l <= r,
}

export function evalPred(p, row, auth, ctx) {
  const ev = q => evalPred(q, row, auth, ctx)
  switch (p.t) {
    case 'true': return true
    case 'isnull': {
      const isNull = operand(p.x, row, auth, ctx) === null
      return p.neg ? !isNull : isNull
    }
    case 'cmp': {
      const l = operand(p.l, row, auth, ctx), r = operand(p.r, row, auth, ctx)
      if (l === null || r === null) return null
      return ORDER[p.op](l, r)
    }
    case 'in': {
      const l = operand(p.l, row, auth, ctx)
      if (l === null) return null
      return p.list.includes(l)
    }
    case 'and': {
      const a = ev(p.a), b = ev(p.b)
      if (a === false || b === false) return false
      return a === null || b === null ? null : true
    }
    case 'or': {
      const a = ev(p.a), b = ev(p.b)
      if (a === true || b === true) return true
      return a === null || b === null ? null : false
    }
    case 'not': {
      const a = ev(p.a)
      return a === null ? null : !a
    }
    case 'some': case 'every': case 'none': return ctx.model.quantify(ctx, p, row)
    case 'check': return ctx.model.check(ctx, p, row)
  }
  throw new Error(`unknown predicate ${p.t}`)
}

// ── the gate ladder ──────────────────────────────────────────────────────────

export function levelOf(as) {
  if (as === 'sys') return 8
  if (as == null || as.id == null) return 0
  if (as.isSystemAdmin) return 7
  if (as.isOwner) return 6
  if (as.isAdmin) return 5
  if ('verifiedAt' in as && as.verifiedAt === null) return 1
  return as.role != null ? 4 : 3
}

const authed = as => as !== 'sys' && as != null && as.id != null

// ── a where clause ───────────────────────────────────────────────────────────

const WHERE_OPS = {
  gt: (x, y) => x > y, gte: (x, y) => x >= y, lt: (x, y) => x < y, lte: (x, y) => x <= y,
  not: (x, y) => x !== y, in: (x, y) => y.includes(x),
}

export function matchWhere(row, where) {
  if (!where) return true
  for (const [k, v] of Object.entries(where)) {
    if (k === 'AND') { if (!v.every(w => matchWhere(row, w))) return false; continue }
    if (k === 'OR') { if (!v.some(w => matchWhere(row, w))) return false; continue }
    if (k === 'NOT') { if (matchWhere(row, v)) return false; continue }
    const x = row[k] ?? null
    if (v === null) { if (x !== null) return false; continue }
    if (Array.isArray(v)) { if (!v.includes(x)) return false; continue }
    if (typeof v === 'object') {
      if (x === null) return false
      for (const [op, y] of Object.entries(v)) if (!WHERE_OPS[op](x, y)) return false
      continue
    }
    if (x !== v) return false
  }
  return true
}

const ev = (m, event, operation, scope, count, id) => `${NAMES[m]}:${event}/${operation}/${scope}/${count}/${id ?? '-'}`

// ── the model ────────────────────────────────────────────────────────────────

export class Model {
  constructor(spec) {
    this.spec = spec
    // seq is the highest id a table ever held: an omitted Int key takes the next, and a removed row's is not reused.
    this.tables = { box: [], doc: [], seq: { box: 0, doc: 0 } }
    this.off = null
    this.hits = []
    this.half = null
  }

  on(key) { return this.off !== key }

  // A rule taking effect on a row: what the coverage report reads its shapes from.
  hit(key, m, row, extra = null) {
    this.hits.push({ key, id: row?.id ?? null, parent: row == null ? null : m === 'doc' ? row.boxId ?? null : row.id ?? null, half: this.half, extra })
  }

  // What the docs say `op` answers from the current tables, with rule `off`
  // switched off. Nothing is kept: commit() takes the prediction.
  predict(op, i, off = null) {
    this.off = off
    this.hits = []
    this.half = null
    const hits = this.hits
    const w = { box: clone(this.tables.box), doc: clone(this.tables.doc), seq: { ...this.tables.seq }, touched: new Set(), touchedBox: new Set(), events: [], inTx: op.v === 'tx' }
    try {
      if (op.v === 'tx') {
        const outs = []
        for (let j = 0; j < op.ops.length; j++) {
          const r = this.step(w, op.ops[j], i * 32 + j)
          if (r.also) throw new Skip('a transaction step with two documented answers')
          outs.push(r.value)
        }
        if (op.rollback && this.on('tx.rollback')) {
          this.hit('tx.rollback', 'doc', null)
          return { out: { ok: { rolledBack: outs } }, events: [], tables: this.tables, hits }
        }
        this.grade(w)
        return { out: { ok: op.rollback ? { rolledBack: outs } : outs }, events: w.events, tables: { box: w.box, doc: w.doc, seq: w.seq }, hits }
      }
      const r = this.step(w, op, i * 32)
      this.grade(w)
      return { out: { ok: r.value, also: r.also }, events: w.events, tables: { box: w.box, doc: w.doc, seq: w.seq }, hits }
    } catch (e) {
      if (e instanceof Skip) return { skip: e.message }
      if (e instanceof Refusal) return { out: { errs: e.errs }, events: [], tables: this.tables, hits }
      throw e
    } finally {
      this.off = null
    }
  }

  // Single writes as a door that loops makes them: a refused row rolls back
  // alone and the rest stand. `oneCommit` is one transaction with a savepoint a
  // row, so what a commit grades is graded once, after the last, and refuses
  // the whole; without it each row commits and is graded on its own.
  predictEach(ops, i, { off = null, oneCommit = false } = {}) {
    this.off = off
    this.hits = []
    this.half = null
    const hits = this.hits
    const w = { box: clone(this.tables.box), doc: clone(this.tables.doc), seq: { ...this.tables.seq }, touched: new Set(), touchedBox: new Set(), events: [], inTx: oneCommit }
    const rows = []
    try {
      for (const op of ops) {
        const save = { box: clone(w.box), doc: clone(w.doc), seq: { ...w.seq }, touched: new Set(w.touched), touchedBox: new Set(w.touchedBox) }
        const heard = w.events.length
        try {
          const r = this.step(w, op, i * 32)
          if (r.also) throw new Skip('a row of a write of many with two documented answers')
          if (!oneCommit) { this.grade(w); w.touched.clear(); w.touchedBox.clear() }
          rows.push({ ok: r.value })
        } catch (e) {
          if (!(e instanceof Refusal)) throw e
          Object.assign(w, save)
          w.events.length = heard
          rows.push({ errs: e.errs })
        }
      }
      if (oneCommit) this.grade(w)
      return { rows, events: w.events, tables: { box: w.box, doc: w.doc, seq: w.seq }, hits }
    } catch (e) {
      if (e instanceof Skip) return { skip: e.message }
      if (e instanceof Refusal) return { out: { errs: e.errs }, events: [], tables: this.tables, hits }
      throw e
    } finally {
      this.off = null
    }
  }

  commit(r) { this.tables = r.tables }

  apply(op, i) {
    const r = this.predict(op, i)
    if (!r.skip) this.commit(r)
    return r
  }

  step(w, op, t) {
    this.half = null
    this.guard = null
    w.start = { box: w.box.map(x => ({ ...x })), doc: w.doc.map(x => ({ ...x })) }
    w.pending = []
    w.rowIndex = null
    w.born = new Set()
    const fn = this[`v_${op.v}`]
    if (!fn) throw new Error(`the model has no ${op.v}`)
    // A where naming a @guarded column is refused as the arguments are read, ahead of the gate.
    this.guardWhere(op.m, op.a ?? {}, op.as)
    let value
    try { value = fn.call(this, op.m, w, op.a ?? {}, op.as, t) }
    catch (e) {
      if (e instanceof Refusal && this.guard) throw new Refusal([...e.errs, this.guard])
      throw e
    }
    if (this.guard) throw new Refusal([this.guard, ...(value?.__also ?? [])])
    if (value && value.__also) return { value: value.value, also: value.__also }
    return { value }
  }

  // ── access ─────────────────────────────────────────────────────────────────

  // pos: 0 read · 1 create · 2 update · 3 delete
  gate(m, pos, as) {
    if (as === 'sys' || !this.on(`${m}.gate`)) return null
    const S = this.spec[m]
    const got = levelOf(as)
    if (!S.gate && !S.rules.length) { this.hit(`${m}.gate`, m, null, 'system-only'); return { name: 'AccessDeniedError' } }
    if (!S.gate || got >= S.gate[pos]) return null
    this.hit(`${m}.gate`, m, null)
    return { name: 'AccessDeniedError', required: S.gate[pos], got }
  }

  need(m, pos, as) {
    const g = this.gate(m, pos, as)
    if (g) throw new Refusal([g])
  }

  // The gate alone, for a door whose call is refused ahead of its rows.
  atGate(m, pos, as, off = null) {
    this.off = off
    this.hits = []
    try {
      const g = this.gate(m, pos, as)
      return { errs: g ? [g] : null, hits: this.hits }
    } finally {
      this.off = null
    }
  }

  // A row as a principal who did not ask for it is shown it, which is what a
  // door that pushes rows needs: the gate, the row policy, then the field
  // rules. No statement runs, so no soft-delete or template filter does.
  shownTo(tables, m, row, as, off = null) {
    this.off = off
    this.hits = []
    const hits = this.hits
    const w = { box: tables.box, doc: tables.doc }
    try {
      if (this.gate(m, 0, as) || !this.admit(m, 'read', row, as, w)) return { row: null, hits }
      return { row: this.shape(m, w, row, as), hits }
    } catch (e) {
      if (e instanceof Skip) return { skip: e.message, hits }
      throw e
    } finally {
      this.off = null
    }
  }

  // FJS-5035: a bare create of a bounded parent answers its ValidationError
  // ahead of the gate, so either refusal is taken there.
  needCreate(m, as, bare) {
    const g = this.gate(m, 1, as)
    if (!g) return
    throw new Refusal(KNOWN && m === 'box' && bare && this.spec.rel.min != null ? [g, { name: 'ValidationError' }] : [g])
  }

  ctx(m, w, as, op, creating = false) { return { model: this, w, m, as, op, creating } }

  admitRaw(m, op, row, as, w, creating = false) {
    if (as === 'sys') return true
    const rules = this.spec[m].rules.filter(r => r.op === op)
    if (!rules.length || !this.on(`${m}.${op}`)) return true
    const ctx = this.ctx(m, w, as, op, creating)
    const allows = rules.filter(r => r.kind === 'allow'), denies = rules.filter(r => r.kind === 'deny')
    if (allows.length && !allows.some(r => evalPred(r.pred, row, as, ctx) === true)) return false
    return !denies.some(r => evalPred(r.pred, row, as, ctx) !== false)
  }

  admit(m, op, row, as, w, creating = false) {
    const ok = this.admitRaw(m, op, row, as, w, creating)
    if (!ok) this.hit(`${m}.${op}`, m, row)
    return ok
  }

  // `box.column` in a Doc rule: the parent's stored value, NULL when there is
  // no parent. On create a parent the caller cannot read answers as missing.
  parentValue(ctx, row, col) {
    const box = ctx.w.box.find(x => x.id === row.boxId)
    if (!box) return null
    if (ctx.creating && !this.parentVisible(ctx.w, box, ctx.as)) {
      // FJS-5033: a batch is graded against the tables as the statement found them, so a parent an earlier row closed still answers.
      const before = KNOWN ? ctx.w.start?.box.find(x => x.id === box.id) : null
      if (!before || !this.parentVisible(ctx.w.start, before, ctx.as)) return null
    }
    return box[col] ?? null
  }

  // `docs.some(…)` in a Box rule: an EXISTS over the children reached through
  // their key; a soft-deleted child is not one of the relation's rows.
  quantify(ctx, p, row) {
    const kids = ctx.w.doc.filter(r => r.boxId === row.id && r.deletedAt == null)
    if (kids.some(k => k.isTemplate === true)) throw new Skip('a quantifier over a template child')
    const inner = { ...ctx, m: 'doc' }
    const holds = k => evalPred(p.cond, k, ctx.as, inner) === true
    if (p.t === 'some') return kids.some(holds)
    if (p.t === 'none') return !kids.some(holds)
    return kids.every(holds)
  }

  // `check(box)`: whatever the parent's row policy decides, for this rule's
  // operation or the one named. A gate is not part of it.
  check(ctx, p, row) {
    const box = ctx.w.box.find(x => x.id === row.boxId)
    if (!box) return true
    if (box.deletedAt != null || box.isTemplate === true) throw new Skip('check() through a parent a read leaves out')
    return this.admitRaw('box', p.op ?? ctx.op, box, ctx.as, ctx.w)
  }

  parentVisible(w, box, as) {
    if (as === 'sys') return true
    const B = this.spec.box
    if (this.on('box.gate')) {
      if (!B.gate && !B.rules.length) return false
      if (B.gate && levelOf(as) < B.gate[0]) return false
    }
    if (B.soft && this.on('box.soft') && box.deletedAt != null) return false
    if (B.templates && this.on('box.tmpl') && box.isTemplate === true) return false
    return this.admitRaw('box', 'read', box, as, w)
  }

  // A foreign key is a read: a parent the caller cannot read — gate, soft
  // delete, read policy — answers as missing. asSystem() is the blind
  // reference and needs only the row to exist.
  parentOk(w, boxId, as) {
    const box = w.box.find(x => x.id === boxId)
    if (!box) return false
    if (as === 'sys' || !this.on('rel.fk')) return true
    const B = this.spec.box
    const fail = key => { this.hit(key, 'box', box); this.hit('rel.fk', 'doc', { id: null, boxId }, key); return false }
    if (this.on('box.gate')) {
      if (!B.gate && !B.rules.length) return fail('box.gate')
      if (B.gate && levelOf(as) < B.gate[0]) return fail('box.gate')
    }
    if (B.templates && box.isTemplate === true) throw new Skip('a child naming a template parent')
    if (B.soft && this.on('box.soft') && box.deletedAt != null) return fail('box.soft')
    if (!this.admitRaw('box', 'read', box, as, w)) return fail('box.read')
    return true
  }

  // What a statement is about: soft delete, templates, then the row policy.
  reach(m, w, row, a, as, polOp, skipSoft = false) {
    const S = this.spec[m]
    if (S.soft && !skipSoft && this.on(`${m}.soft`)) {
      const del = row.deletedAt != null
      const ok = a.onlyDeleted ? del : a.withDeleted ? true : !del
      if (!ok) { this.hit(`${m}.soft`, m, row); return false }
    }
    if (S.templates && this.on(`${m}.tmpl`)) {
      const tm = row.isTemplate === true
      const ok = a.onlyTemplates ? tm : a.withTemplates ? true : !tm
      if (!ok) { this.hit(`${m}.tmpl`, m, row); return false }
    }
    return this.admit(m, polOp, row, as, w)
  }

  // ── field rules ────────────────────────────────────────────────────────────

  cellOk(m, w, row, as) {
    const S = this.spec[m]
    if (as === 'sys' || !S.noteRead || !this.on(`${m}.fieldRead`)) return true
    return evalPred(S.noteRead, row, as, this.ctx(m, w, as, 'read')) === true
  }

  // A row as a caller is handed it: @guarded and a refused field @allow(read) stripped.
  shape(m, w, row, as) {
    const out = clone(row)
    if (as === 'sys') return out
    const S = this.spec[m]
    if (S.guarded && this.on(`${m}.guarded`)) { delete out.secret; this.hit(`${m}.guarded`, m, row, 'read') }
    if (S.note && !this.cellOk(m, w, row, as)) { delete out.note; this.hit(`${m}.fieldRead`, m, row) }
    return out
  }

  // A where naming a read-policied field is ANDed with its predicate.
  matches(m, w, row, a, as) {
    if (!matchWhere(row, a.where)) return false
    if (a.where && 'note' in a.where && !this.cellOk(m, w, row, as)) { this.hit(`${m}.fieldRead`, m, row, 'where'); return false }
    return true
  }

  guardWhere(m, a, as) {
    if (as !== 'sys' && this.spec[m].guarded && this.on(`${m}.guarded`) && a.where && 'secret' in a.where) {
      this.hit(`${m}.guarded`, m, null, 'where')
      throw new Refusal([{ name: GUARDED_WHERE }])
    }
  }

  // A @guarded column named by a caller refuses the write whatever else would
  // have happened to it; which refusal answers first is not said, so step()
  // adds this one to whatever the verb throws.
  guardWrite(m, as, payloads) {
    if (as === 'sys' || !this.spec[m].guarded || !this.on(`${m}.guarded`)) return
    if (!payloads.some(p => p && 'secret' in p)) return
    this.hit(`${m}.guarded`, m, null, 'write')
    this.guard = { name: GUARDED_WRITE }
  }

  // A key the server assigns is not the caller's to choose (docs/modeling.md):
  // a create stating one is refused unless the call names it in system.
  // A nested create has no system of its own to name it in.
  chosenKey(as, system, payloads) {
    if (as === 'sys' || system?.includes('id')) return
    if (payloads.some(p => p?.id != null)) this.guard = { name: GUARDED_WRITE }
  }

  // What the caller sent, less what a field rule drops; a @guarded column refuses.
  cleaned(m, w, p, as, stored) {
    const S = this.spec[m]
    const data = { ...p }
    const errs = []
    if (as === 'sys') return { data, errs }
    if (S.guarded && 'secret' in data && this.on(`${m}.guarded`)) delete data.secret
    if (S.noteWrite && 'note' in data && this.on(`${m}.fieldWrite`)) {
      if (!stored && S.noteWriteRow) throw new Skip('a field write rule that reads the row, on a create')
      if (evalPred(S.noteWrite, stored ?? {}, as, this.ctx(m, w, as, 'update')) !== true) {
        delete data.note
        this.hit(`${m}.fieldWrite`, m, stored ?? p)
      }
    }
    return { data, errs }
  }

  // ── rows ───────────────────────────────────────────────────────────────────

  stampless(m, as) {
    const S = this.spec[m]
    if ((S.createdBy || S.updatedBy) && as !== 'sys' && as != null && as.id == null)
      throw new Skip('a stamp from a principal that carries no id')
  }

  buildRow(m, p, as) {
    const S = this.spec[m]
    const row = { id: p.id, title: p.title, code: p.code ?? null, org: p.org ?? null, owner: p.owner ?? null, status: p.status ?? 'draft', n: p.n ?? 0 }
    if (m === 'doc') row.boxId = p.boxId
    if (S.note) row.note = p.note ?? null
    if (S.guarded) row.secret = p.secret ?? null
    if (S.version) row.ver = 1
    if (S.createdBy) {
      if (authed(as) && this.on(`${m}.stamp`)) {
        row.madeBy = as.id
        this.hit(`${m}.stamp`, m, row, 'madeBy' in p && p.madeBy !== as.id ? 'forged' : 'stamped')
      } else row.madeBy = p.madeBy ?? null
    }
    if (S.updatedBy) {
      if (authed(as) && 'editBy' in p) throw new Skip('@updatedBy named in a create payload by a signed-in caller')
      row.editBy = p.editBy ?? null
    }
    if (S.soft) row.deletedAt = null
    if (S.templates) row.isTemplate = p.isTemplate ?? false
    return row
  }

  buildRowQuiet(m, p, as) {
    const kept = this.hits.length
    const row = this.buildRow(m, p, as)
    this.hits.length = kept
    return row
  }

  uniqueErrs(m, w, row, selfId = null) {
    const S = this.spec[m]
    const errs = []
    for (const h of w[m]) {
      if (h.id === selfId || h === row) continue
      const idClash = selfId == null && h.id === row.id
      const codeClash = S.unique && this.on(`${m}.unique`) && row.code != null && h.code === row.code
      if (!idClash && !codeClash) continue
      if (!idClash) this.hit(`${m}.unique`, m, row)
      const gone = h.deletedAt != null && this.on(`${m}.soft`)
      if (gone) this.hit(`${m}.soft`, m, h, 'unique')
      errs.push(gone ? { name: 'SoftDeletedUniqueError', status: 409 } : { name: 'UniqueConflictError' })
    }
    return errs
  }

  // The row lands, then the parent is asked again under the caller: a row that
  // opens its own parent is admitted. A refused row still holds its keys
  // against the rows after it in a batch.
  tryInsert(m, w, row, as, hasKids = false) {
    const errs = []
    let admitted = this.admitRaw(m, 'create', row, as, w, true)
    errs.push(...this.uniqueErrs(m, w, row))
    if (m === 'box' && this.spec.rel.min != null && !hasKids && this.on('rel.card')) {
      if (w.inTx) throw new Skip('a bare create of a bounded parent inside a transaction')
      this.hit('rel.card', 'box', row, 'bare')
      errs.push({ name: 'ValidationError' })
    }
    // FJS-5033: litestone admits a row whose parent was readable BEFORE it landed, though the row closes it.
    // A batch is graded against the tables as the statement found them.
    const start = w.start ?? w
    const parent = m === 'doc' ? start.box.find(x => x.id === row.boxId) : null
    const openBefore = KNOWN && parent != null && this.parentVisible(start, parent, as)
    // A nested create's children land one at a time, each graded against the parent as it found it:
    // the child after the one that closed their parent is refused, the one before it is not.
    const born = KNOWN && m === 'doc' && w.born.has(row.boxId) ? w.box.find(x => x.id === row.boxId) : null
    const openBorn = born != null && this.parentVisible(w, born, as)
    w[m].push(row)
    const seen = m === 'doc' ? w.box.find(x => x.id === row.boxId) : null
    // A create rule that refuses while the parent is hidden is graded again once the row has landed and may have opened it.
    if (!admitted && m === 'doc' && this.readsParent('create')) {
      admitted = this.admitRaw(m, 'create', row, as, w, true)
      // The docs give the second look to a parent the row opened. One readable all along, whose own rule
      // now counts the new row among its children, is not said either way.
      if (admitted && as !== 'sys' && parent != null && this.parentVisible(start, parent, as) && seen && this.parentVisible(w, seen, as))
        throw new Skip('a create rule that holds only once the parent counts the row being created')
    }
    // FJS-5159: answers as missing, then graded again, is all the docs say of a parent the row opens.
    // Litestone reads that parent as it stood before the row, which neither look does.
    if (as !== 'sys' && parent != null && seen != null && this.readsParent('create') && !this.parentVisible(start, parent, as) && this.parentVisible(w, seen, as)
      && admitted !== this.admitRaw(m, 'create', row, as, start))
      throw new Skip('a create rule whose verdict on the parent its row opens turns on how that parent is read')
    if (!admitted) { this.hit(`${m}.create`, m, row); errs.unshift({ name: 'AccessDeniedError' }) }
    if (m === 'doc') {
      w.touched.add(row.boxId)
      w.pending.push({ boxId: row.boxId, index: w.rowIndex, open: openBefore || openBorn })
    } else w.touchedBox.add(row.id)
    return errs
  }

  // The parent is asked again once the unit's rows have landed.
  settleFk(w, as) {
    const errs = []
    for (const p of w.pending.splice(0)) {
      const after = this.parentOk(w, p.boxId, as)
      // Inside a transaction litestone refuses the row that closes its parent; outside one it admits it (FJS-5033).
      if (w.inTx && p.open && !after) throw new Skip('a row that closes its own parent inside a transaction')
      if (p.open || after) continue
      errs.push({ name: 'ForeignKeyError', row: p.index ?? undefined })
      // A create rule reading a parent the caller cannot read: the docs give two accounts of what it sees.
      if (this.readsParent('create')) errs.push({ name: 'AccessDeniedError', row: p.index ?? undefined })
    }
    return errs
  }

  readsParent(op) { return this.spec.doc.rules.some(x => x.op === op && /"path"|"check"/.test(JSON.stringify(x.pred))) }

  insertOne(m, w, p, as, hasKids = false) {
    const { data, errs } = this.cleaned(m, w, p, as, null)
    data.id ??= w.seq[m] + 1
    w.seq[m] = Math.max(w.seq[m], data.id)
    const row = this.buildRow(m, data, as)
    errs.push(...this.tryInsert(m, w, row, as, hasKids))
    return { row, errs }
  }

  // The update half every path shares. `patch` is what the caller sent.
  patched(m, w, target, patch, as) {
    const S = this.spec[m]
    const { data, errs } = this.cleaned(m, w, patch, as, target)
    const next = { ...target }
    for (const [k, v] of Object.entries(data)) {
      if (k === 'ver' || k === 'madeBy' || k === 'editBy') continue
      next[k] = v
    }
    if (S.version && this.on(`${m}.bump`)) { next.ver = target.ver + 1; this.hit(`${m}.bump`, m, target) }
    if (S.createdBy && 'madeBy' in data) {
      if (authed(as)) throw new Skip('@createdBy named in an update payload by a signed-in caller')
      next.madeBy = data.madeBy
    }
    if (S.updatedBy) {
      if (authed(as) && this.on(`${m}.stamp`)) {
        next.editBy = as.id
        this.hit(`${m}.stamp`, m, target, 'editBy' in data && data.editBy !== as.id ? 'forged' : 'stamped')
      } else if ('editBy' in data) next.editBy = data.editBy
    }
    // An update restating the key it already holds names no new parent; the docs
    // do not say whether that is a read, so only a move is graded.
    if (m === 'doc' && 'boxId' in data && next.boxId !== target.boxId && !this.parentOk(w, next.boxId, as)) errs.push({ name: 'ForeignKeyError' })
    if ('code' in data && next.code !== target.code) errs.push(...this.uniqueErrs(m, w, next, target.id))
    // The row is graded as it WOULD BE, inside the transaction: the tables hold it while the rule is asked,
    // so a parent's rule that counts its children counts this one's new values.
    const at = w[m].indexOf(target)
    w[m][at] = next
    const admitted = this.admit(m, 'postUpdate', next, as, w)
    w[m][at] = target
    if (!admitted) errs.push({ name: 'AccessDeniedError' })
    if (errs.length) throw new Refusal(errs)
    return next
  }

  replace(m, w, target, next) {
    w[m][w[m].indexOf(target)] = next
    if (m === 'doc') { w.touched.add(target.boxId); w.touched.add(next.boxId) }
  }

  one(m, w, where) { return w[m].find(r => matchWhere(r, where)) ?? null }

  // @minItems/@maxItems: graded once, when the outermost write unit commits,
  // over the parents the unit touched; a soft-deleted child and a template are
  // not counted.
  grade(w) {
    const rel = this.spec.rel
    if ((rel.min == null && rel.max == null) || !this.on('rel.card')) return
    for (const id of new Set([...w.touched, ...w.touchedBox])) {
      const box = w.box.find(x => x.id === id)
      if (!box) continue
      // FJS-5032: litestone holds a soft-deleted parent to its bound when a child is written.
      if (box.deletedAt != null && !KNOWN) continue
      const n = w.doc.filter(r => r.boxId === id && r.deletedAt == null && r.isTemplate !== true).length
      const under = rel.min != null && n < rel.min
      if (under || (rel.max != null && n > rel.max)) {
        this.hit('rel.card', 'box', box, under ? 'min' : 'max')
        throw new Refusal([{ name: 'ValidationError' }])
      }
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  rows(m, w, a, as) {
    this.need(m, 0, as)
    this.guardWhere(m, a, as)
    if (a.include?.box) this.need('box', 0, as)
    if (a.include?.docs) this.need('doc', 0, as)
    return w[m].filter(r => this.matches(m, w, r, a, as) && this.reach(m, w, r, a, as, 'read')).sort(byId)
  }

  page(rows, a) {
    const ordered = a.orderBy?.id === 'desc' ? [...rows].reverse() : rows
    const off = a.offset ?? 0
    return ordered.slice(off, a.limit != null ? off + a.limit : undefined)
  }

  // A relation is a read of the model it points at: its filters, its policy.
  shaped(m, w, row, a, as) {
    const out = this.shape(m, w, row, as)
    if (a.include?.box) {
      const box = w.box.find(x => x.id === row.boxId)
      out.box = box && this.reach('box', w, box, {}, as, 'read') ? this.shape('box', w, box, as) : null
    }
    if (a.include?.docs)
      out.docs = w.doc.filter(r => r.boxId === row.id && this.reach('doc', w, r, {}, as, 'read')).sort(byId).map(r => this.shape('doc', w, r, as))
    return out
  }

  v_findMany(m, w, a, as) { return this.page(this.rows(m, w, a, as), a).map(r => this.shaped(m, w, r, a, as)) }
  v_findFirst(m, w, a, as) { const r = this.page(this.rows(m, w, a, as), a)[0]; return r ? this.shape(m, w, r, as) : null }
  v_findUnique(m, w, a, as) { const r = this.rows(m, w, a, as)[0]; return r ? this.shape(m, w, r, as) : null }
  v_count(m, w, a, as) { return this.rows(m, w, a, as).length }
  v_exists(m, w, a, as) { return this.rows(m, w, a, as).length > 0 }

  v_findManyAndCount(m, w, a, as) {
    const rows = this.rows(m, w, a, as)
    return { rows: this.page(rows, a).map(r => this.shape(m, w, r, as)), total: rows.length }
  }

  v_aggregate(m, w, a, as) {
    const ns = this.rows(m, w, a, as).map(r => r.n)
    const sum = ns.reduce((x, y) => x + y, 0)
    const some = ns.length > 0
    return {
      _count: ns.length,
      _sum: { n: some ? sum : null }, _avg: { n: some ? sum / ns.length : null },
      _min: { n: some ? Math.min(...ns) : null }, _max: { n: some ? Math.max(...ns) : null },
    }
  }

  v_groupBy(m, w, a, as) {
    const groups = new Map()
    for (const r of this.rows(m, w, a, as)) {
      const g = groups.get(r.status) ?? { status: r.status, _count: 0, _sum: { n: 0 } }
      g._count++
      g._sum.n += r.n
      groups.set(r.status, g)
    }
    return [...groups.values()]
  }

  // ── writes ─────────────────────────────────────────────────────────────────

  // A nested write is the plain writes it stands for, in one unit, by the same
  // caller: a parent created first, children after, `connect` the key itself.
  v_create(m, w, a, as) {
    this.needCreate(m, as, !a.data.docs?.create?.length)
    this.stampless(m, as)
    const p = { ...a.data }
    const errs = []
    this.guardWrite(m, as, [p])
    this.chosenKey(as, a.system, [p])
    if (m === 'doc' && p.box) {
      const rel = p.box
      delete p.box
      if (rel.connect) {
        p.boxId = rel.connect.id
        const named = w.box.find(x => x.id === p.boxId)
        if (as === 'sys' && named && (named.deletedAt != null || named.isTemplate === true)) throw new Skip('asSystem() connecting to a parent a read leaves out')
        // A nested connect passes the target model's update gate (test/litestone.test.ts, named by FJS-2770).
        if (this.gate('box', 2, as)) throw new Refusal([{ name: 'AccessDeniedError' }])
        // FJS-5037: litestone reads a connected parent before the row lands, so a row that would open it is refused.
        if (KNOWN && named && !this.parentVisible(w, named, as)) errs.push({ name: 'ForeignKeyError' })
      } else {
        this.need('box', 1, as)
        this.stampless('box', as)
        this.guardWrite('box', as, [rel.create])
        this.chosenKey(as, null, [rel.create])
        const parent = this.insertOne('box', w, rel.create, as, true)
        if (!this.parentVisible(w, parent.row, as)) throw new Skip('a nested create under a parent its creator cannot read')
        errs.push(...parent.errs)
        p.boxId = parent.row.id
        w.born.add(parent.row.id)
      }
    }
    const kids = m === 'box' ? p.docs?.create ?? null : null
    delete p.docs
    if (kids) { this.need('doc', 1, as); this.stampless('doc', as); this.guardWrite('doc', as, kids); this.chosenKey(as, null, kids) }
    const made = this.insertOne(m, w, p, as, !!kids?.length)
    if (kids?.length && !this.parentVisible(w, made.row, as)) throw new Skip('a nested create under a parent its creator cannot read')
    errs.push(...made.errs)
    if (kids?.length) w.born.add(made.row.id)
    for (const kid of kids ?? []) errs.push(...this.insertOne('doc', w, { ...kid, boxId: made.row.id }, as).errs)
    errs.push(...this.settleFk(w, as))
    if (errs.length) throw new Refusal(errs)
    w.events.push(ev(m, 'create', 'create', 'row', 1, made.row.id))
    return this.shape(m, w, made.row, as)
  }

  v_createMany(m, w, a, as) {
    this.needCreate(m, as, true)
    this.stampless(m, as)
    this.guardWrite(m, as, a.data)
    this.chosenKey(as, a.system, a.data)
    const all = []
    a.data.forEach((p, i) => { w.rowIndex = i; for (const e of this.insertOne(m, w, p, as).errs) all.push({ ...e, row: i }) })
    all.push(...this.settleFk(w, as))
    if (all.length) throw new Refusal(all)
    w.events.push(ev(m, 'create', 'createMany', 'collection', a.data.length))
    return { count: a.data.length }
  }

  v_update(m, w, a, as) {
    this.need(m, 2, as)
    this.stampless(m, as)
    this.guardWrite(m, as, [a.data])
    const S = this.spec[m]
    const target = this.one(m, w, a.where)
    const needVer = S.version && as !== 'sys' && this.on(`${m}.version`)
    if (as === 'sys' && 'ver' in a.data) throw new Skip('asSystem() carrying a version: FJS-5034')
    if (!target || !this.reach(m, w, target, a, as, 'update')) {
      const also = []
      if (needVer && !('ver' in a.data)) also.push({ name: 'VersionRequiredError', status: 400 })
      // A caller who can read the row is told why the write missed; one who cannot gets the answer a missing id gets
      // (docs/access-control.md, Rule one).
      if (needVer && target && 'ver' in a.data && a.data.ver !== target.ver && this.admit(m, 'read', target, as, w)) also.push({ name: 'VersionConflictError', status: 409 })
      return also.length ? { value: null, __also: also } : null
    }
    if (needVer) {
      if (!('ver' in a.data)) { this.hit(`${m}.version`, m, target, 'required'); throw new Refusal([{ name: 'VersionRequiredError', status: 400 }]) }
      if (a.data.ver !== target.ver) { this.hit(`${m}.version`, m, target, 'stale'); if (!this.admit(m, 'read', target, as, w)) return null; throw new Refusal([{ name: 'VersionConflictError', status: 409 }]) }
    }
    const next = this.patched(m, w, target, a.data, as)
    this.replace(m, w, target, next)
    // FJS-5032: update() holds a soft-deleted parent to its bound; updateMany() does not grade it at all.
    if (m === 'box') w.touchedBox.add(next.id)
    w.events.push(ev(m, 'update', 'update', 'row', 1, next.id))
    return this.shape(m, w, next, as)
  }

  v_updateMany(m, w, a, as) {
    this.need(m, 2, as)
    this.stampless(m, as)
    this.guardWrite(m, as, [a.data])
    this.guardWhere(m, a, as)
    const S = this.spec[m]
    const targets = w[m].filter(r => this.matches(m, w, r, a, as) && this.reach(m, w, r, a, as, 'update'))
    const errs = []
    let count = 0
    // One @unique value written to several rows collides in the statement itself.
    if (S.unique && this.on(`${m}.unique`) && a.data.code != null) {
      const moved = targets.filter(t => t.code !== a.data.code)
      const holders = w[m].filter(h => h.code === a.data.code)
      if (moved.length && moved.length + holders.length > 1) {
        this.hit(`${m}.unique`, m, moved[0])
        errs.push({ name: 'UniqueConflictError' })
        if ([...moved, ...holders].some(x => x.deletedAt != null)) errs.push({ name: 'SoftDeletedUniqueError', status: 409 })
      }
    }
    for (const target of targets) {
      try {
        this.replace(m, w, target, this.patched(m, w, target, a.data, as))
        // FJS-5032: updateMany grades the parent it writes only on a model that declares a postUpdate rule.
        if (KNOWN && m === 'box' && S.rules.some(x => x.op === 'postUpdate')) w.touchedBox.add(target.id)
        count++
      }
      catch (e) { if (!(e instanceof Refusal)) throw e; errs.push(...e.errs) }
    }
    if (errs.length) throw new Refusal(errs)
    if (count) w.events.push(ev(m, 'update', 'updateMany', 'collection', count))
    return { count }
  }

  bothGates(m, as) {
    const c = this.gate(m, 1, as), u = this.gate(m, 2, as)
    if (!c !== !u) throw new Skip('an upsert by a caller who clears one of the create and update gates')
    if (c) throw new Refusal(KNOWN && m === 'box' && this.spec.rel.min != null ? [{ name: 'AccessDeniedError' }, { name: 'ValidationError' }] : [{ name: 'AccessDeniedError' }])
  }

  v_upsert(m, w, a, as) {
    this.bothGates(m, as)
    this.stampless(m, as)
    const holder = this.one(m, w, a.where)
    this.half = 'conflict'
    if (holder && this.reach(m, w, holder, {}, as, 'read')) {
      this.guardWrite(m, as, [a.update])
      if (!this.admit(m, 'update', holder, as, w)) {
        if (this.guard) throw new Skip('an upsert the update rule refuses that names a @guarded column')
        return null
      }
      const next = this.patched(m, w, holder, a.update, as)
      this.replace(m, w, holder, next)
      if (m === 'box') w.touchedBox.add(next.id)
      w.events.push(ev(m, 'update', 'update', 'row', 1, next.id))
      return this.shape(m, w, next, as)
    }
    this.half = 'insert'
    this.guardWrite(m, as, [a.create])
    this.chosenKey(as, a.system, [a.create])
    const made = this.insertOne(m, w, a.create, as)
    made.errs.push(...this.settleFk(w, as))
    if (made.errs.length) throw new Refusal(made.errs)
    w.events.push(ev(m, 'create', 'create', 'row', 1, made.row.id))
    return this.shape(m, w, made.row, as)
  }

  v_upsertMany(m, w, a, as) {
    this.bothGates(m, as)
    this.stampless(m, as)
    this.guardWrite(m, as, a.data)
    const S = this.spec[m]
    const all = []
    let count = 0
    a.data.forEach((p, i) => {
      const holder = w[m].find(r => r.id === p.id)
      if (!holder) {
        this.half = 'insert'
        this.chosenKey(as, a.system, [p])
        w.rowIndex = i
        const made = this.insertOne(m, w, p, as)
        // FJS-5036: litestone stamps @updatedBy on an upsertMany insert, where create leaves it null.
        if (KNOWN && S.updatedBy && authed(as)) made.row.editBy = as.id
        for (const e of made.errs) all.push({ ...e, row: i })
        count++
        return
      }
      this.half = 'conflict'
      if ('secret' in p) throw new Skip('upsertMany: a conflicting row naming a @guarded column')
      const named = m === 'doc' ? w.start.box.find(x => x.id === p.boxId) : null
      const hiddenAtStart = m === 'doc' && as !== 'sys' && !(named && this.parentVisible(w.start, named, as))
      if (m === 'doc' && (hiddenAtStart || !this.parentOk(w, p.boxId, as))) throw new Skip('upsertMany: a conflicting row names a parent the caller cannot read')
      if (holder.deletedAt != null && this.on(`${m}.soft`)) { this.hit(`${m}.soft`, m, holder); all.push({ name: 'SoftDeletedUniqueError', status: 409, row: i }); return }
      if (S.templates && holder.isTemplate === true && this.on(`${m}.tmpl`)) { this.hit(`${m}.tmpl`, m, holder); return }
      if (p.code != null) throw new Skip('upsertMany: a conflicting row that also names a @unique value')
      if ('secret' in p || 'note' in p) throw new Skip('upsertMany: a conflicting row naming a field-ruled column')
      if (!this.admitRaw(m, 'create', this.buildRowQuiet(m, p, as), as, w, true)) throw new Skip('upsertMany: the create rule refuses a row that conflicts')
      // FJS-5032: the parent a conflicting payload names is graded though the row does not move,
      // and though the update rule keeps the row from being written at all.
      if (KNOWN && m === 'doc') w.touched.add(p.boxId)
      if (!this.admit(m, 'update', holder, as, w)) return
      const patch = Object.fromEntries(a.update.map(f => [f, p[f]]))
      try {
        const next = this.patched(m, w, holder, patch, as)
        this.replace(m, w, holder, next)
        // FJS-5032: a parent a conflict updated is graded at the commit, though a later step of the unit soft-deleted it.
        if (KNOWN && m === 'box') w.touchedBox.add(next.id)
        count++
      } catch (e) {
        if (!(e instanceof Refusal)) throw e
        for (const x of e.errs) all.push({ ...x, row: i })
      }
    })
    this.half = null
    all.push(...this.settleFk(w, as))
    if (all.length) throw new Refusal(all)
    if (count) w.events.push(ev(m, 'update', 'upsertMany', 'collection', count))
    return { count }
  }

  // A parent leaving: restrict or cascade through the key.
  purge(w, box) {
    const kids = w.doc.filter(r => r.boxId === box.id)
    if (kids.length && this.on('rel.fkDelete')) {
      for (const k of kids) this.hit('rel.fkDelete', 'doc', k, this.spec.rel.onDeleteCascade ? 'cascade' : 'restrict')
      if (!this.spec.rel.onDeleteCascade) throw new Refusal([{ name: 'ForeignKeyError' }])
      w.doc = w.doc.filter(r => r.boxId !== box.id)
    }
    w.box.splice(w.box.indexOf(box), 1)
  }

  retire(m, w, target, t) {
    const S = this.spec[m]
    if (m === 'doc') w.touched.add(target.boxId)
    if (!S.soft) {
      if (m === 'box') this.purge(w, target)
      else w.doc.splice(w.doc.indexOf(target), 1)
      return target
    }
    const next = { ...target, deletedAt: stampAt(t) }
    w[m][w[m].indexOf(target)] = next
    if (m === 'box' && this.spec.rel.softCascade && this.on('rel.cascade'))
      for (const r of w.doc) if (r.boxId === next.id && r.deletedAt == null) { r.deletedAt = next.deletedAt; this.hit('rel.cascade', 'doc', r, 'stamp') }
    return next
  }

  v_remove(m, w, a, as, t) {
    this.need(m, 3, as)
    const target = this.one(m, w, a.where)
    if (!target || !this.reach(m, w, target, a, as, 'delete')) return null
    const next = this.retire(m, w, target, t)
    w.events.push(ev(m, 'remove', 'remove', 'row', 1, next.id))
    return this.shape(m, w, next, as)
  }

  v_removeMany(m, w, a, as, t) {
    this.need(m, 3, as)
    this.guardWhere(m, a, as)
    const targets = w[m].filter(r => this.matches(m, w, r, a, as) && this.reach(m, w, r, a, as, 'delete'))
    for (const target of targets) this.retire(m, w, target, t)
    if (targets.length) w.events.push(ev(m, 'remove', 'removeMany', 'collection', targets.length))
    return { count: targets.length }
  }

  drop(m, w, target) {
    if (m === 'box') return this.purge(w, target)
    w.doc.splice(w.doc.indexOf(target), 1)
    w.touched.add(target.boxId)
  }

  // A hard delete is the purge hatch: it reaches a soft-deleted row unasked.
  v_delete(m, w, a, as) {
    this.need(m, 3, as)
    const target = this.one(m, w, a.where)
    if (!target || !this.reach(m, w, target, a, as, 'delete', true)) return null
    const out = this.shape(m, w, target, as)
    this.drop(m, w, target)
    w.events.push(ev(m, 'remove', 'delete', 'row', 1, target.id))
    return out
  }

  v_deleteMany(m, w, a, as) {
    this.need(m, 3, as)
    this.guardWhere(m, a, as)
    const targets = w[m].filter(r => this.matches(m, w, r, a, as) && this.reach(m, w, r, a, as, 'delete', true))
    for (const target of targets) this.drop(m, w, target)
    if (targets.length) w.events.push(ev(m, 'remove', 'deleteMany', 'collection', targets.length))
    return { count: targets.length }
  }

  // restore() is graded as an update, and a parent's matches the stamp: a
  // child deleted on its own stays deleted.
  v_restore(m, w, a, as) {
    this.need(m, 2, as)
    this.guardWhere(m, a, as)
    const gone = w[m].filter(r => this.matches(m, w, r, a, as) && r.deletedAt != null).sort(byId)
    if (gone.some(r => r.isTemplate === true)) throw new Skip('restore of a soft-deleted template')
    const out = []
    for (const target of gone) {
      if (!this.admit(m, 'update', target, as, w)) continue
      const at = target.deletedAt
      const next = { ...target, deletedAt: null }
      w[m][w[m].indexOf(target)] = next
      if (m === 'doc') w.touched.add(next.boxId)
      else {
        w.touchedBox.add(next.id)
        if (this.spec.rel.softCascade && this.on('rel.cascade'))
          for (const r of w.doc) if (r.boxId === next.id && r.deletedAt === at) { r.deletedAt = null; this.hit('rel.cascade', 'doc', r, 'restore') }
      }
      w.events.push(ev(m, 'update', 'restore', 'row', 1, next.id))
      out.push(this.shape(m, w, next, as))
    }
    return out
  }

  // The tables as raw SQL shows them: @map'd names, booleans as 0/1.
  dump(tables = this.tables) {
    const cell = v => v === true ? 1 : v === false ? 0 : v
    const out = {}
    for (const m of ['box', 'doc']) {
      const map = this.spec[m].map
      out[m] = [...tables[m]].sort(byId).map(r => Object.fromEntries(Object.entries(r).map(([k, v]) => [map[k] ?? k, cell(v)])))
    }
    return out
  }
}
