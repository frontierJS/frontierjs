// Generation: a seeded schema, principals, and an operation list. The generator
// keeps a Model beside it so an op can aim at a row that exists and carry the
// version it would have read; the ops it emits are plain data and replay alone.
//
// DIFFERENTIAL_FAMILIES=nested,field,relation (the default) names the rule
// families a schema may carry; drop one to grade without it.

import { Model, Skip } from './model.mjs'

export const FAMILIES = new Set((process.env.DIFFERENTIAL_FAMILIES ?? 'nested,field,relation').split(',').filter(Boolean))

// sfc32 seeded through splitmix32. An LCG's low bits alternate, which hid whole
// feature combinations from an earlier harness; every draw here is the top of a
// well-mixed 32-bit word.
export function makeRng(seed) {
  let s = ((seed >>> 0) ^ Math.floor(seed / 4294967296) ^ 0x9e3779b9) | 0
  const mix = () => {
    s = (s + 0x9e3779b9) | 0
    let z = s
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b)
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35)
    return (z ^ (z >>> 16)) >>> 0
  }
  let a = mix(), b = mix(), c = mix(), d = 1
  const next = () => {
    const t = (((a + b) | 0) + d) | 0
    d = (d + 1) | 0
    a = b ^ (b >>> 9)
    b = (c + (c << 3)) | 0
    c = (c << 21) | (c >>> 11)
    c = (c + t) | 0
    return t >>> 0
  }
  for (let i = 0; i < 15; i++) next()
  const float = () => next() / 4294967296
  return {
    float,
    int: (lo, hi) => lo + Math.floor(float() * (hi - lo + 1)),
    chance: p => float() < p,
    pick: xs => xs[Math.floor(float() * xs.length)],
  }
}

export const PEOPLE = [
  null,
  { id: 1, org: 1, role: 'm', tag: 'vip' },
  { id: 2, org: 2 },
  { id: 3, org: 1, isAdmin: true },
  { id: 4, isOwner: true, tag: 'live' },
  { id: 5, org: null, role: 'm', verifiedAt: null },
  { id: 7, org: 2, isSystemAdmin: true, tag: 'vip' },
  { org: 1 },
]

export const MODELS = ['box', 'doc']
const NAMES = { box: 'Box', doc: 'Doc' }
const MAXID = { box: 5, doc: 14 }
const STATUSES = ['draft', 'live', 'locked']
const CODES = ['a', 'b', 'c']
export const POLICY_OPS = ['read', 'create', 'update', 'postUpdate', 'delete']
const OP_WEIGHTS = ['read', 'read', 'read', 'create', 'create', 'update', 'update', 'postUpdate', 'postUpdate', 'delete', 'delete']

const col = name => ({ col: name })
const path = name => ({ path: name })
const claim = name => ({ claim: name })
const lit = v => ({ lit: v })
const cmp = (op, l, r) => ({ t: 'cmp', op, l, r })
const isnull = (x, neg) => ({ t: 'isnull', x, neg })

function plainAtom(r) {
  switch (r.int(0, 15)) {
    case 0: return cmp('==', col('org'), claim('org'))
    case 1: return cmp('==', col('owner'), claim('id'))
    case 2: return cmp('==', col('owner'), { authId: true })
    case 3: return cmp(r.pick(['==', '!=']), col('status'), lit(r.pick(STATUSES)))
    case 4: return cmp(r.pick(['>', '>=', '<', '<=']), col('n'), lit(r.int(1, 4)))
    case 5: return { t: 'in', l: col('status'), list: r.chance(0.5) ? ['draft', 'live'] : ['locked'] }
    case 6: return { t: 'in', l: col('org'), list: r.chance(0.5) ? [1] : [1, 2] }
    case 7: return { t: 'in', l: claim('org'), list: [r.pick([1, 2])] }
    case 8: return cmp('==', claim('tag'), lit('vip'))
    case 9: return cmp('==', col('status'), claim('tag'))
    case 10: return isnull(col(r.pick(['org', 'owner'])), r.chance(0.5))
    case 11: return isnull(claim(r.pick(['org', 'tag'])), r.chance(0.5))
    case 12: return isnull({ authId: true }, r.chance(0.7))
    case 13: return cmp('!=', col('org'), claim('org'))
    case 14: return cmp(r.pick(['==', '!=']), col('owner'), lit(r.int(1, 3)))
    default: return r.chance(0.3) ? { t: 'true' } : cmp('==', col('org'), lit(r.pick([1, 2])))
  }
}

// A rule that looks through the relation: a parent's column or its policy from
// the child, any/every/no child from the parent.
function relationAtom(r, m) {
  if (m === 'box') return { t: r.pick(['some', 'some', 'every', 'none']), cond: plainAtom(r) }
  switch (r.int(0, 5)) {
    case 0: return cmp('==', path('org'), claim('org'))
    case 1: return cmp('==', path('owner'), { authId: true })
    case 2: return cmp(r.pick(['==', '!=']), path('status'), lit(r.pick(STATUSES)))
    case 3: return isnull(path('org'), r.chance(0.5))
    default: return { t: 'check', op: r.pick([null, null, 'read', 'update', 'delete']) }
  }
}

function atom(r, m, S) {
  if (FAMILIES.has('relation') && r.chance(0.2)) return relationAtom(r, m)
  if (S.createdBy && r.chance(0.1)) return cmp('==', col('madeBy'), claim('id'))
  return plainAtom(r)
}

const holds = (p, test) => test(p) || [p.a, p.b, p.cond].filter(Boolean).some(q => holds(q, test))

function genPred(r, m, S, depth = 0) {
  const x = r.float()
  if (depth >= 2 || x < 0.5) return atom(r, m, S)
  if (x < 0.7) return { t: 'and', a: genPred(r, m, S, depth + 1), b: genPred(r, m, S, depth + 1) }
  if (x < 0.9) return { t: 'or', a: genPred(r, m, S, depth + 1), b: genPred(r, m, S, depth + 1) }
  const inner = genPred(r, m, S, depth + 1)
  // A negated delegation is documented for a deny alone; it is left out.
  return holds(inner, p => p.t === 'check') ? inner : { t: 'not', a: inner }
}

function fieldPred(r) {
  return r.pick([
    cmp('==', claim('tag'), lit('vip')), isnull(claim('org'), true), isnull({ authId: true }, true), { t: 'in', l: claim('org'), list: [1] },
    cmp('==', col('owner'), claim('id')), cmp('==', col('status'), lit('live')), cmp('==', col('org'), claim('org')), cmp('>', col('n'), lit(2)),
  ])
}

function genGate(r) {
  const read = r.pick([0, 0, 0, 1, 3, 4])
  const update = Math.max(read, r.pick([0, 3, 4, 5]))
  const del = Math.max(update, r.pick([0, 4, 5, 6, 8]))
  const create = Math.min(del, r.pick([0, 1, 3, 4, 5]))
  return [read, create, update, del]
}

function genModel(r, m) {
  const child = m === 'doc'
  const S = {
    map: { title: r.chance(0.25) ? 'ttl' : null, org: r.chance(0.4) ? 'org_no' : null, status: r.chance(0.4) ? 'st' : null, code: r.chance(0.35) ? 'cd' : null, owner: r.chance(0.3) ? 'owner_id' : null },
    unique: r.chance(0.5), version: r.chance(child ? 0.4 : 0.25), createdBy: r.chance(0.35), updatedBy: r.chance(0.35),
    soft: r.chance(0.55), templates: r.chance(child ? 0.4 : 0.2),
    gate: r.chance(child ? 0.5 : 0.3) ? genGate(r) : null, rules: [],
    note: false, noteRead: null, noteWrite: null, noteWriteRow: false, guarded: false,
  }
  if (child) S.map.boxId = r.chance(0.3) ? 'box_id' : null
  const count = r.pick(child ? [0, 1, 1, 2, 2, 3, 4] : [0, 0, 0, 1, 1, 2])
  for (let i = 0; i < count; i++) S.rules.push({ kind: r.chance(0.7) ? 'allow' : 'deny', op: r.pick(OP_WEIGHTS), pred: genPred(r, m, S) })
  const systemOnly = !S.gate && !S.rules.length && r.chance(0.06)
  if (!S.gate && !S.rules.length && !systemOnly) S.gate = [0, 0, 0, 0]
  if (FAMILIES.has('field') && !systemOnly) {
    if (r.chance(0.35)) {
      S.note = true
      if (r.chance(0.65)) S.noteRead = fieldPred(r)
      if (r.chance(0.65)) { S.noteWrite = fieldPred(r); S.noteWriteRow = holds(S.noteWrite, p => [p.l, p.r, p.x].some(o => o && 'col' in o)) }
    }
    S.guarded = r.chance(0.2)
  }
  return S
}


export function genSpec(r, shape = {}) {
  const box = genModel(r, 'box'), doc = genModel(r, 'doc')
  const rel = { softCascade: box.soft && r.chance(0.6), min: null, max: null, onDeleteCascade: r.chance(0.5) }
  if (rel.softCascade) doc.soft = true
  if (!box.templates && (!box.soft || rel.softCascade) && r.chance(0.4)) {
    rel.min = r.chance(0.4) ? 1 : null
    rel.max = r.chance(0.7) ? r.int(2, 3) : null
  }
  // A quantifier's children: the docs say a soft-deleted child is not one, and
  // nothing about a template or a child the caller's read rule hides.
  if (box.rules.some(x => holds(x.pred, p => ['some', 'every', 'none'].includes(p.t)))) {
    doc.templates = false
    doc.rules = doc.rules.filter(x => x.op !== 'read')
    if (doc.gate) doc.gate[0] = 0
    else if (!doc.rules.length) doc.gate = [0, 0, 0, 0]
  }
  // A door that pushes rows asks for a read rule over a column a writer may not
  // be handed, drawn last so every other door's cases stay as they were.
  if (shape.hiddenInPolicy) {
    const quantified = box.rules.some(x => holds(x.pred, p => ['some', 'every', 'none'].includes(p.t)))
    for (const S of quantified ? [box] : [box, doc]) {
      if (S.guarded && r.chance(0.5)) S.rules.push({ kind: 'deny', op: 'read', pred: isnull(col('secret'), true) })
      if (S.noteRead && r.chance(0.3)) S.rules.push({ kind: 'deny', op: 'read', pred: cmp('==', col('note'), lit('x')) })
    }
  }
  return { box, doc, rel }
}

// ── the schema as .lite text ─────────────────────────────────────────────────

const operandText = o => {
  if ('lit' in o) return typeof o.lit === 'string' ? `'${o.lit}'` : String(o.lit)
  if ('col' in o) return o.col
  if ('path' in o) return `box.${o.path}`
  if (o.authId) return 'auth()'
  return `auth().${o.claim}`
}

export function predText(p) {
  switch (p.t) {
    case 'true': return 'true'
    case 'isnull': return `${operandText(p.x)} ${p.neg ? '!=' : '=='} null`
    case 'cmp': return `${operandText(p.l)} ${p.op} ${operandText(p.r)}`
    case 'in': return `${operandText(p.l)} in [${p.list.map(v => operandText({ lit: v })).join(', ')}]`
    case 'and': return `(${predText(p.a)} && ${predText(p.b)})`
    case 'or': return `(${predText(p.a)} || ${predText(p.b)})`
    case 'not': return `!(${predText(p.a)})`
    case 'some': case 'every': case 'none': return `docs.${p.t}(${predText(p.cond)})`
    case 'check': return p.op ? `check(box, '${p.op}')` : 'check(box)'
  }
  throw new Error(`unknown predicate ${p.t}`)
}

function modelText(spec, m) {
  const S = spec[m], rel = spec.rel
  const map = f => S.map[f] ? ` @map("${S.map[f]}")` : ''
  const lines = [`model ${NAMES[m]} {`, '  id     Int @id']
  if (m === 'doc') lines.push(`  boxId  Int${map('boxId')}`, `  box    Box @relation(fields: [boxId], references: [id]${rel.onDeleteCascade ? ', onDelete: Cascade' : ''})`)
  else lines.push(`  docs   Doc[]${rel.min != null ? ` @minItems(${rel.min})` : ''}${rel.max != null ? ` @maxItems(${rel.max})` : ''}`)
  lines.push(
    `  title  String${map('title')}`,
    `  code   String?${S.unique ? ' @unique' : ''}${map('code')}`,
    `  org    Int?${map('org')}`,
    `  owner  Int?${map('owner')}`,
    `  status String @default("draft")${map('status')}`,
    '  n      Int @default(0)')
  if (S.note) lines.push(`  note   String?${S.noteRead ? ` @allow(read, ${predText(S.noteRead)})` : ''}${S.noteWrite ? ` @allow(write, ${predText(S.noteWrite)})` : ''}`)
  if (S.guarded) lines.push('  secret String? @guarded')
  if (S.version) lines.push('  ver    Int @version')
  if (S.createdBy) lines.push('  madeBy Int? @createdBy')
  if (S.updatedBy) lines.push('  editBy Int? @updatedBy')
  if (S.soft) lines.push('  deletedAt DateTime?', m === 'box' && rel.softCascade ? '  @@softDelete(cascade)' : '  @@softDelete')
  if (S.templates) lines.push('  @@hasTemplates')
  if (S.gate) lines.push(`  @@gate(${S.gate.join('.')})`)
  for (const rule of S.rules) lines.push(`  @@${rule.kind}(${rule.op}, ${predText(rule.pred)})`)
  lines.push('}')
  return lines.join('\n')
}

export function schemaText(spec) {
  return ['claim org', 'claim tag', '', 'model User { id Int @id  @@auth  @@gate(8) }', '', modelText(spec, 'box'), '', modelText(spec, 'doc')].join('\n')
}

// ── operations ───────────────────────────────────────────────────────────────

function pickAs(r, spec) {
  if (r.chance(0.14)) return 'sys'
  const stamps = MODELS.some(m => spec[m].createdBy || spec[m].updatedBy)
  const pool = stamps ? PEOPLE.filter(p => p == null || p.id != null) : PEOPLE
  return r.pick(pool)
}

const idsOf = (sim, m) => sim.tables[m].map(x => x.id)

function freshId(r, sim, m, taken = []) {
  const used = idsOf(sim, m)
  for (let k = 0; k < 8; k++) { const id = r.int(1, MAXID[m]); if (!used.includes(id) && !taken.includes(id)) return id }
  return r.int(1, MAXID[m])
}

const namesStamp = (S, op) => S.rules.some(x => x.op === op && holds(x.pred, p => [p.l, p.r, p.x].some(o => o && o.col === 'madeBy')))

// A nested row by an ordinary caller mostly leaves its key to the server, which
// refuses one that is stated.
function unkeyed(r, as, p) {
  if (as === 'sys' || r.chance(0.07)) return p
  const { id, ...rest } = p
  return rest
}

function payload(r, spec, sim, m, id, as, nest = true) {
  const S = spec[m]
  const boxes = idsOf(sim, 'box')
  const p = { id, title: r.pick(['t1', 't2']) }
  if (m === 'doc') p.boxId = boxes.length && r.chance(0.93) ? r.pick(boxes) : 9
  if (r.chance(0.4)) p.code = r.pick(CODES)
  if (r.chance(0.75)) p.org = r.pick([1, 2, null])
  if (r.chance(0.75)) p.owner = r.pick([1, 2, 3, null])
  // A create rule naming a defaulted column is asked about the payload, and the
  // docs do not say whether the default is in it: the column is always stated.
  p.status = r.pick(STATUSES)
  p.n = r.int(0, 5)
  if (S.note && r.chance(0.5)) p.note = r.pick(['x', 'y'])
  if (S.guarded && r.chance(as === 'sys' ? 0.5 : 0.07)) p.secret = 's'
  if (S.templates && r.chance(0.15)) p.isTemplate = true
  // Whether a create rule grades a stamped column as sent or as stamped is not
  // said, so under such a rule the caller sends what the stamp would write.
  if (S.createdBy && as !== 'sys' && as != null && namesStamp(S, 'create')) p.madeBy = as.id
  else if (S.createdBy && r.chance(0.3)) p.madeBy = r.pick([1, 2, 99])
  if (S.updatedBy && as === 'sys' && r.chance(0.2)) p.editBy = 98
  if (S.version && r.chance(0.1)) p.ver = 7
  if (!nest || !FAMILIES.has('nested')) return p
  if (m === 'doc' && r.chance(0.14)) {
    delete p.boxId
    p.box = r.chance(0.5)
      ? { connect: { id: boxes.length && r.chance(0.9) ? r.pick(boxes) : 9 } }
      : { create: unkeyed(r, as, payload(r, spec, sim, 'box', freshId(r, sim, 'box'), as, false)) }
  }
  if (m === 'box' && r.chance(spec.rel.min != null ? 0.8 : 0.2)) {
    const taken = []
    const kids = []
    const count = r.pick([1, 1, 2, 3])
    for (let i = 0; i < count; i++) {
      const { boxId, ...kid } = payload(r, spec, sim, 'doc', freshId(r, sim, 'doc', taken), as, false)
      taken.push(kid.id)
      kids.push(unkeyed(r, as, kid))
    }
    p.docs = { create: kids }
  }
  return p
}

function where(r, spec, sim, m) {
  const S = spec[m]
  const ids = idsOf(sim, m)
  const out = {}
  const n = r.pick([0, 0, 1, 1, 1, 2])
  for (let i = 0; i < n; i++) {
    switch (r.int(0, 10)) {
      case 0: out.id = ids.length ? r.pick(ids) : 1; break
      case 1: out.id = [r.int(1, 6), r.int(1, MAXID[m])]; break
      case 2: out.status = r.pick(STATUSES); break
      case 3: out.n = { [r.pick(['gt', 'gte', 'lt', 'lte'])]: r.int(1, 4) }; break
      case 4: out.org = r.pick([1, 2, null]); break
      case 5: out.owner = r.pick([1, 2, 3]); break
      case 6: if (m === 'doc') out.boxId = r.int(1, 3); else out.status = r.pick(STATUSES); break
      case 7: out.OR = [{ status: r.pick(STATUSES) }, { n: { gte: r.int(2, 4) } }]; break
      case 8: out.NOT = { status: r.pick(STATUSES) }; break
      case 9: if (S.note) out.note = r.pick(['x', 'y']); else if (S.guarded && r.chance(0.3)) out.secret = 's'; break
      default: out.AND = [{ n: { lte: r.int(2, 5) } }, { id: { in: [1, 2, 3, 4, 5, 6] } }]
    }
  }
  return out
}

function flags(r, S, a, soft = true) {
  if (S.soft && soft) {
    const x = r.float()
    if (x < 0.15) a.withDeleted = true
    else if (x < 0.23) a.onlyDeleted = true
  }
  if (S.templates) {
    const x = r.float()
    if (x < 0.15) a.withTemplates = true
    else if (x < 0.23) a.onlyTemplates = true
  }
  return a
}

const VERBS_W = [
  ['findMany', 9], ['findFirst', 3], ['findUnique', 4], ['count', 4], ['exists', 2], ['aggregate', 3], ['groupBy', 2],
  ['findManyAndCount', 3], ['create', 9], ['createMany', 5], ['update', 11], ['updateMany', 6], ['upsert', 6],
  ['upsertMany', 6], ['remove', 6], ['removeMany', 4], ['delete', 4], ['deleteMany', 3], ['restore', 5],
]

function weighted(r, table) {
  const total = table.reduce((s, [, w]) => s + w, 0)
  let x = r.float() * total
  for (const [name, w] of table) { x -= w; if (x < 0) return name }
  return table[0][0]
}

function patch(r, spec, sim, m, as, single) {
  const S = spec[m]
  const boxes = idsOf(sim, 'box')
  const data = {}
  const fields = ['title', 'org', 'owner', 'status', 'status', 'n', 'n', 'code']
  if (single && m === 'doc') fields.push('boxId', 'boxId')
  if (S.templates) fields.push('isTemplate')
  if (S.note) fields.push('note', 'note')
  const count = r.pick([1, 1, 2])
  for (let i = 0; i < count; i++) {
    switch (r.pick(fields)) {
      case 'title': data.title = r.pick(['t1', 't2', 't3']); break
      case 'org': data.org = r.pick([1, 2, null]); break
      case 'owner': data.owner = r.pick([1, 2, 3, null]); break
      case 'status': data.status = r.pick(STATUSES); break
      case 'n': data.n = r.int(0, 6); break
      case 'boxId': data.boxId = boxes.length && r.chance(0.92) ? r.pick(boxes) : 9; break
      case 'code': data.code = r.pick([...CODES, null]); break
      case 'isTemplate': data.isTemplate = r.chance(0.5); break
      case 'note': data.note = r.pick(['x', 'y', null]); break
    }
  }
  if (!Object.keys(data).some(k => k !== 'note')) data.n = r.int(0, 6)
  if (S.guarded && r.chance(as === 'sys' ? 0.3 : 0.06)) data.secret = 's2'
  if (S.updatedBy && r.chance(0.25)) data.editBy = 97
  if (S.createdBy && (as === 'sys' || as == null) && r.chance(0.15)) data.madeBy = 96
  return data
}

function modelOp(r, spec, sim, m, as, shape) {
  const S = spec[m]
  const ids = idsOf(sim, m)
  const anyId = () => ids.length && r.chance(0.87) ? r.pick(ids) : r.int(1, MAXID[m])
  const unique = () => S.unique && r.chance(0.12) ? { code: r.pick(CODES) } : { id: anyId() }
  const wide = () => r.chance(0.35) ? {} : where(r, spec, sim, m)
  const v = weighted(r, VERBS_W)
  const states = as !== 'sys' && ['create', 'createMany', 'upsert', 'upsertMany'].includes(v) && r.chance(0.93)
  // A door that assigns the key sends none: the row lands where the model's sequence says.
  const assigned = shape.assignedKeys && as !== 'sys' && (v === 'create' || v === 'createMany')
  const keyless = p => { if (assigned) delete p.id; return p }
  const op = a => ({ m, v, as, a: states && !assigned ? { ...a, system: ['id'] } : a })
  switch (v) {
    case 'findMany': {
      const a = { where: where(r, spec, sim, m), orderBy: { id: r.chance(0.8) ? 'asc' : 'desc' } }
      if (r.chance(0.3)) a.limit = r.int(1, 3)
      if (r.chance(0.2)) a.offset = r.int(1, 2)
      if (r.chance(m === 'box' ? 0.6 : 0.3)) a.include = m === 'box' ? { docs: true } : { box: true }
      return op(flags(r, S, a))
    }
    case 'findFirst': return op(flags(r, S, { where: where(r, spec, sim, m), orderBy: { id: r.chance(0.5) ? 'asc' : 'desc' } }))
    case 'findUnique': return op(flags(r, S, { where: unique() }))
    case 'count': case 'exists': return op(flags(r, S, { where: where(r, spec, sim, m) }))
    case 'aggregate': return op(flags(r, S, { where: where(r, spec, sim, m), _count: true, _sum: { n: true }, _avg: { n: true }, _min: { n: true }, _max: { n: true } }))
    case 'groupBy': return op(flags(r, S, { by: ['status'], where: where(r, spec, sim, m), _count: true, _sum: { n: true } }))
    case 'findManyAndCount': {
      const a = { where: where(r, spec, sim, m), orderBy: { id: 'asc' }, limit: r.int(1, 3) }
      if (r.chance(0.3)) a.offset = 1
      return op(flags(r, S, a))
    }
    case 'create': return op({ data: keyless(payload(r, spec, sim, m, r.chance(0.85) ? freshId(r, sim, m) : anyId(), as)) })
    case 'createMany': {
      const taken = []
      const data = []
      const count = r.pick([2, 2, 3])
      for (let i = 0; i < count; i++) {
        const id = r.chance(0.88) ? freshId(r, sim, m, taken) : anyId()
        taken.push(id)
        data.push(keyless(payload(r, spec, sim, m, id, as, false)))
      }
      return op({ data })
    }
    case 'update': {
      const w = unique()
      const target = sim.tables[m].find(x => w.id != null ? x.id === w.id : x.code === w.code)
      const a = flags(r, S, { where: w, data: patch(r, spec, sim, m, as, true) })
      if (S.version && as !== 'sys') {
        const cur = target?.ver ?? 1
        const x = r.float()
        if (x < 0.78) a.data.ver = cur
        else if (x < 0.92) a.data.ver = cur + r.pick([-1, 1, 3])
      }
      return op(a)
    }
    case 'updateMany': return op(flags(r, S, { where: wide(), data: patch(r, spec, sim, m, as, false) }))
    case 'upsert': {
      const id = r.chance(0.6) ? anyId() : freshId(r, sim, m)
      return op({ where: { id }, create: payload(r, spec, sim, m, id, as, false), update: patch(r, spec, sim, m, as, true) })
    }
    case 'upsertMany': {
      const taken = []
      const data = []
      const count = r.pick([2, 2, 3])
      for (let i = 0; i < count; i++) {
        const id = r.chance(0.55) ? anyId() : freshId(r, sim, m, taken)
        if (taken.includes(id)) continue
        taken.push(id)
        const p = payload(r, spec, sim, m, id, as, false)
        if (r.chance(0.7)) delete p.code
        delete p.editBy
        p.org ??= null
        p.owner ??= null
        data.push(p)
      }
      const update = [r.pick(['title', 'status', 'n', 'org', 'owner'])]
      if (r.chance(0.4)) update.push(r.pick(['title', 'n'].filter(f => f !== update[0])))
      return op({ data, conflictTarget: ['id'], update })
    }
    case 'remove': return op(flags(r, S, { where: unique() }, false))
    case 'removeMany': return op(flags(r, S, { where: wide() }, false))
    case 'delete': return op(flags(r, S, { where: unique() }, false))
    case 'deleteMany': return op(flags(r, S, { where: wide() }, false))
    case 'restore': {
      if (!S.soft) return null
      const gone = sim.tables[m].filter(x => x.deletedAt != null).map(x => x.id)
      return op({ where: gone.length && r.chance(0.55) ? { id: r.pick(gone) } : wide() })
    }
  }
  return null
}

// A child moved between parents: the one write that grades two parents at once.
function moveOp(r, spec, sim, as) {
  const docs = sim.tables.doc.filter(d => d.deletedAt == null && d.isTemplate !== true)
  const boxes = idsOf(sim, 'box')
  if (!docs.length || boxes.length < 2) return null
  // The sole child of a parent is the move a lower bound refuses.
  const alone = docs.filter(x => docs.filter(y => y.boxId === x.boxId).length === 1)
  const d = alone.length && r.chance(0.7) ? r.pick(alone) : r.pick(docs)
  const data = { boxId: r.pick(boxes.filter(b => b !== d.boxId)) }
  if (spec.doc.version && as !== 'sys') data.ver = d.ver
  return { m: 'doc', v: 'update', as, a: { where: { id: d.id }, data } }
}

function genOp(r, spec, sim, shape, depth = 0) {
  if ((spec.rel.min != null || spec.rel.max != null) && r.chance(0.12)) return moveOp(r, spec, sim, r.chance(0.5) ? 'sys' : pickAs(r, spec))
  if (depth === 0 && r.chance(0.08)) {
    const ops = []
    const count = r.int(2, 4)
    for (let i = 0; i < count; i++) { const sub = genOp(r, spec, sim, shape, 1); if (sub) ops.push(sub) }
    return ops.length ? { m: 'tx', v: 'tx', rollback: r.chance(0.4), ops } : null
  }
  const op = modelOp(r, spec, sim, r.chance(0.62) ? 'doc' : 'box', pickAs(r, spec), shape)
  // What only a door's wire can ask is added to a top-level operation and never reaches a transaction.
  if (op && depth === 0 && shape.dress) shape.dress(r, op, spec)
  return op
}

// `shape` suits the cases to a door. `assignedKeys`: a create by a caller names
// no key. `predict(model, op, i)`: what the door's operation does to the
// tables, where that is not what the statement does. `dress(r, op, spec)`: the
// door's own additions to a top-level operation, drawn from the case's stream.
export function genOps(r, spec, shape = {}) {
  const sim = new Model(spec)
  const ops = []
  const apply = op => {
    if (!shape.predict) return sim.apply(op, ops.length)
    const p = shape.predict(sim, op, ops.length)
    if (!p.skip) sim.commit(p)
    return p
  }
  const push = op => {
    if (!op) return
    try { if (!apply(op).skip) ops.push(op) }
    catch (e) { if (!(e instanceof Skip)) throw e }
  }
  const boxes = r.int(2, 4)
  for (let id = 1; id <= boxes; id++) {
    const data = payload(r, spec, sim, 'box', id, 'sys', false)
    if (spec.rel.min != null) { const { boxId, ...kid } = payload(r, spec, sim, 'doc', 20 + id, 'sys', false); data.docs = { create: [kid] } }
    push({ m: 'box', v: 'create', as: 'sys', a: { data } })
  }
  const seeds = r.int(4, 9)
  for (let i = 0; i < seeds; i++) push({ m: 'doc', v: 'create', as: 'sys', a: { data: payload(r, spec, sim, 'doc', i + 1, 'sys', false) } })
  if (spec.doc.soft) for (let i = r.int(0, 2); i > 0; i--) push({ m: 'doc', v: 'remove', as: 'sys', a: { where: { id: r.int(1, seeds) } } })
  if (spec.box.soft && r.chance(0.25)) push({ m: 'box', v: 'remove', as: 'sys', a: { where: { id: r.int(1, boxes) } } })
  const count = r.int(12, 28)
  for (let i = 0; i < count; i++) push(genOp(r, spec, sim, shape))
  return ops
}

// ── shrinking support ────────────────────────────────────────────────────────

const strip = (o, keys) => { if (o && typeof o === 'object') for (const k of keys) delete o[k] }

function goneKeys(S) {
  const gone = []
  if (!S.version) gone.push('ver')
  if (!S.createdBy) gone.push('madeBy')
  if (!S.updatedBy) gone.push('editBy')
  if (!S.templates) gone.push('isTemplate')
  if (!S.note) gone.push('note')
  if (!S.guarded) gone.push('secret')
  return gone
}

// Fit an op list to a spec the shrinker has simplified: a key naming a column
// the schema no longer has, or a flag the model cannot satisfy, is refused by
// name and would hide the disagreement being reduced.
export function sanitize(spec, ops) {
  const fix = op => {
    if (op.v === 'tx') {
      const subs = op.ops.map(fix).filter(Boolean)
      return subs.length ? { ...op, ops: subs } : null
    }
    const S = spec[op.m], other = spec[op.m === 'doc' ? 'box' : 'doc']
    const gone = goneKeys(S)
    const a = structuredClone(op.a ?? {})
    if (op.v === 'restore' && !S.soft) return null
    if (a.where?.code != null && !S.unique && ['findUnique', 'update', 'remove', 'delete'].includes(op.v)) return null
    if (!S.soft) strip(a, ['withDeleted', 'onlyDeleted'])
    if (!S.templates) strip(a, ['withTemplates', 'onlyTemplates'])
    strip(a.where, gone.filter(k => k === 'note' || k === 'secret'))
    for (const p of [a.data, a.create, a.update].flat()) strip(p, gone)
    if (Array.isArray(a.update)) a.update = a.update.filter(f => !gone.includes(f))
    strip(a.data?.box?.create, goneKeys(other))
    for (const kid of a.data?.docs?.create ?? []) strip(kid, goneKeys(other))
    return { ...op, a }
  }
  return ops.map(fix).filter(Boolean)
}

const inner = p => p.t === 'and' || p.t === 'or' ? [p.a, p.b] : p.t === 'not' ? [p.a] : []
const withModel = (s, m, patch) => ({ ...s, [m]: { ...s[m], ...patch } })
const withRel = (s, patch) => ({ ...s, rel: { ...s.rel, ...patch } })

// Each entry answers a simpler spec, or null when it has nothing to remove. A
// spec litestone refuses to build fails differently and is rejected by the shrinker.
export const SPEC_SIMPLIFIERS = [
  s => s.rel.softCascade ? withRel(s, { softCascade: false, min: null, max: null }) : null,
  s => s.rel.min != null ? withRel(s, { min: null }) : null,
  s => s.rel.max != null ? withRel(s, { max: null }) : null,
  s => s.rel.onDeleteCascade ? withRel(s, { onDeleteCascade: false }) : null,
  ...MODELS.flatMap(m => [
    ...Array.from({ length: 5 }, (_, k) => s => s[m].rules[k] ? withModel(s, m, { rules: s[m].rules.filter((_, i) => i !== k), gate: s[m].gate ?? [0, 0, 0, 0] }) : null),
    ...Array.from({ length: 10 }, (_, k) => s => {
      const rule = s[m].rules[k >> 1]
      const sub = rule && inner(rule.pred)[k & 1]
      return sub ? withModel(s, m, { rules: s[m].rules.map((x, i) => i === (k >> 1) ? { ...x, pred: sub } : x) }) : null
    }),
    s => s[m].gate && s[m].gate.some(x => x) ? withModel(s, m, { gate: [0, 0, 0, 0] }) : null,
    ...['unique', 'version', 'createdBy', 'updatedBy', 'templates', 'guarded'].map(f => s => s[m][f] ? withModel(s, m, { [f]: false }) : null),
    s => s[m].noteRead ? withModel(s, m, { noteRead: null }) : null,
    s => s[m].noteWrite ? withModel(s, m, { noteWrite: null, noteWriteRow: false }) : null,
    s => s[m].note && !s[m].noteRead && !s[m].noteWrite ? withModel(s, m, { note: false }) : null,
    s => s[m].soft && !s.rel.softCascade ? withModel(s, m, { soft: false }) : null,
    ...['boxId', 'title', 'org', 'status', 'code', 'owner'].map(f => s => s[m].map[f] ? withModel(s, m, { map: { ...s[m].map, [f]: null } }) : null),
  ]),
]

// ── a case as something to paste into a test ─────────────────────────────────

const js = v => JSON.stringify(v)
const accessor = (db, as) => as === 'sys' ? `${db}.asSystem()` : as == null ? db : `${db}.$setAuth(${js(as)})`
const callText = (db, op) => `await ${accessor(db, op.as)}.${op.m}.${op.v}(${js(op.a)})`

export function opText(op) {
  if (op.v !== 'tx') return callText('db', op)
  const body = op.ops.map(s => `  ${callText('tx', s)}`)
  if (op.rollback) body.push(`  throw new Error('rollback')`)
  return `await db.$transaction(async tx => {\n${body.join('\n')}\n})${op.rollback ? '.catch(() => {})' : ''}`
}

export function caseText(spec, ops, fail) {
  const lines = [
    `import { createClient } from '@frontierjs/litestone'`, '',
    'const schema = `', schemaText(spec), '`',
    `const db = await createClient({ db: ':memory:', schema })`, '',
  ]
  ops.forEach((op, i) => {
    if (i === fail.i) lines.push(`// ↓ the ${fail.kind} disagrees here`)
    lines.push(opText(op))
  })
  lines.push('', `// the docs say:  ${fail.exp}`, `// litestone:     ${fail.act}`)
  return lines.join('\n')
}

// ── the coverage plan ────────────────────────────────────────────────────────

export const READS = ['findMany', 'findFirst', 'findUnique', 'count', 'exists', 'aggregate', 'groupBy', 'findManyAndCount']
export const WRITES = ['create', 'createMany', 'update', 'updateMany', 'upsert', 'upsertMany', 'remove', 'removeMany', 'delete', 'deleteMany', 'restore']
const SIX = ['create', 'createMany', 'update', 'updateMany', 'upsert', 'upsertMany']

// Which verbs a rule of the model itself can decide.
export const OWN = {
  gate: [...READS, ...WRITES],
  read: [...READS, 'upsert'],
  create: ['create', 'createMany', 'upsert', 'upsertMany'],
  update: ['update', 'updateMany', 'upsert', 'upsertMany', 'restore'],
  postUpdate: ['update', 'updateMany', 'upsert', 'upsertMany'],
  delete: ['remove', 'removeMany', 'delete', 'deleteMany'],
  soft: [...READS, ...SIX, 'remove', 'removeMany'],
  tmpl: [...READS, 'update', 'updateMany', 'upsert', 'upsertMany', 'remove', 'removeMany', 'delete', 'deleteMany'],
  version: ['update'],
  bump: ['update', 'updateMany', 'upsert', 'upsertMany'],
  unique: SIX,
  stamp: SIX,
  fieldRead: [...READS, 'create', 'update', 'upsert', 'remove', 'delete', 'restore'],
  fieldWrite: SIX,
  guarded: ['findMany', 'findFirst', 'findUnique', 'findManyAndCount', 'count', ...SIX],
}

const NEST_DOC_PARENT = 'doc.create(box.create)', NEST_DOC_CONNECT = 'doc.create(box.connect)', NEST_BOX_KIDS = 'box.create(docs.create)'
const INC_BOX = 'doc.findMany(include box)', INC_DOCS = 'box.findMany(include docs)'

export function rowLabel(op) {
  if (op.v === 'tx') return 'tx'
  const a = op.a ?? {}
  if (op.v === 'create' && a.data?.box?.create) return NEST_DOC_PARENT
  if (op.v === 'create' && a.data?.box?.connect) return NEST_DOC_CONNECT
  if (op.v === 'create' && a.data?.docs) return NEST_BOX_KIDS
  if (op.v === 'findMany' && a.include?.box) return INC_BOX
  if (op.v === 'findMany' && a.include?.docs) return INC_DOCS
  return `${op.m}.${op.v}`
}

// Every (operation × rule) cell a case could decide. A cell that is impossible
// is in EXCLUDED with its reason, never silently absent.
export function plannedCells() {
  const cells = []
  for (const m of MODELS) for (const [rule, verbs] of Object.entries(OWN)) for (const v of verbs) cells.push([`${m}.${v}`, `${m}.${rule}`])
  for (const v of ['create', 'createMany', 'update', 'upsert', 'upsertMany']) for (const key of ['rel.fk', 'box.read', 'box.soft', 'box.gate']) cells.push([`doc.${v}`, key])
  for (const k of ['gate', 'read', 'soft', 'tmpl']) cells.push([INC_BOX, `box.${k}`], [INC_DOCS, `doc.${k}`])
  for (const v of WRITES) cells.push([`doc.${v}`, 'rel.card'])
  for (const v of ['create', 'createMany', 'upsert', 'upsertMany']) cells.push([`box.${v}`, 'rel.card'])
  for (const v of ['remove', 'removeMany', 'restore']) cells.push([`box.${v}`, 'rel.cascade'])
  for (const v of ['remove', 'removeMany', 'delete', 'deleteMany']) cells.push([`box.${v}`, 'rel.fkDelete'])
  cells.push(['tx', 'tx.rollback'])
  if (FAMILIES.has('nested')) cells.push(
    [NEST_DOC_CONNECT, 'rel.fk'], [NEST_DOC_CONNECT, 'box.read'], [NEST_DOC_CONNECT, 'doc.create'], [NEST_DOC_CONNECT, 'rel.card'],
    [NEST_DOC_PARENT, 'box.gate'], [NEST_DOC_PARENT, 'box.create'], [NEST_DOC_PARENT, 'doc.create'], [NEST_DOC_PARENT, 'box.stamp'],
    [NEST_BOX_KIDS, 'doc.gate'], [NEST_BOX_KIDS, 'doc.create'], [NEST_BOX_KIDS, 'doc.unique'], [NEST_BOX_KIDS, 'doc.stamp'], [NEST_BOX_KIDS, 'box.create'], [NEST_BOX_KIDS, 'rel.card'])
  return cells.filter(([, key]) => FAMILIES.has('field') || !/field|guarded/.test(key))
}

export const EXCLUDED = [
  ['<m>.restore × <m>.soft', 'restore is soft delete\'s own verb: with the filter off there is nothing for it to reach differently'],
  ['<m>.delete, <m>.deleteMany × <m>.soft', 'a hard delete reaches a soft-deleted row by design (test/verbs-rules.test.ts)'],
  ['<m>.restore × <m>.tmpl', 'restore of a soft-deleted template is not documented and not generated'],
  ['<m>.create, <m>.createMany × <m>.tmpl', 'a create meets no template filter'],
  ['<m>.upsertMany × <m>.read', 'upsertMany does not branch on what the caller can read'],
  ['doc writes × box.tmpl', 'a child naming a template parent is not documented and not generated'],
  ['upsert × either gate alone', 'an upsert by a caller who clears one of the create and update gates is not documented'],
  ['shape `defaulted column` × create rules', 'whether a default is in the payload a create rule grades is not said; the column is always stated'],
  ['a create rule naming a @createdBy column × a payload that omits it', 'whether the rule grades the row as sent or as stamped is not said; the caller always sends the value the stamp writes'],
  ['two-hop paths, `this.col`, many-to-many connect/disconnect', 'need a third model; not built'],
]

const BULK = ['findMany', 'count', 'aggregate', 'groupBy', 'findManyAndCount', 'createMany', 'updateMany', 'upsertMany', 'removeMany', 'deleteMany', 'restore']
const ROW_RULES = ['read', 'create', 'update', 'postUpdate', 'delete', 'soft', 'tmpl', 'unique', 'stamp', 'bump', 'fieldRead', 'fieldWrite']
const HALVES = { create: ['insert'], unique: ['insert'], update: ['conflict'], postUpdate: ['conflict'], soft: ['conflict'], tmpl: ['conflict'], bump: ['conflict'], stamp: ['insert', 'conflict'] }

// The shapes a decided cell should also have been seen in.
export function wantedShapes(row, key) {
  const [m, rest] = row.split('.')
  const verb = (rest ?? '').replace(/\(.*/, '')
  const [km, rule] = key.split('.')
  const out = []
  if (km === m && ROW_RULES.includes(rule) && BULK.includes(verb)) { out.push('several rows'); if (m === 'doc') out.push('several parents') }
  if (key === 'rel.cascade' || key === 'rel.fkDelete') { out.push('several rows'); if (verb.endsWith('Many') || verb === 'restore') out.push('several parents') }
  if ((verb === 'upsert' || verb === 'upsertMany') && km === m && HALVES[rule]) out.push(...HALVES[rule])
  if ((verb === 'upsert' || verb === 'upsertMany') && key === 'rel.fk') out.push('insert')
  if (rule === 'stamp' && km === m) out.push('forged', 'stamped')
  if (km === m && (POLICY_OPS.includes(rule) || rule === 'unique')) out.push('mapped', 'unmapped')
  if (key === 'rel.fk' || key === 'rel.fkDelete') out.push('mapped', 'unmapped')
  if (FAMILIES.has('relation') && km === m && POLICY_OPS.includes(rule) && !row.includes('('))
    out.push(...(m === 'doc' ? ['via path', 'via check'] : ['via quantifier']))
  return out
}

const columnsOf = p => [p.l, p.r, p.x].filter(o => o && 'col' in o).map(o => o.col).concat([p.a, p.b].filter(Boolean).flatMap(columnsOf))

// Shapes a spec fixes for every case it decides. A tag is claimed only when
// EVERY rule of the operation carries the form, so the decision went through it.
export function specShapes(spec, key) {
  const [m, rule] = key.split('.')
  const out = []
  if (m === 'rel') return key === 'rel.card' || key === 'rel.cascade' || key === 'rel.fk' || key === 'rel.fkDelete' ? [spec.doc.map.boxId ? 'mapped' : 'unmapped'] : out
  if (!spec[m]) return out
  if (rule === 'unique') return [spec[m].map.code ? 'mapped' : 'unmapped']
  if (!POLICY_OPS.includes(rule)) return out
  const rules = spec[m].rules.filter(x => x.op === rule)
  if (!rules.length) return out
  const every = test => rules.every(x => holds(x.pred, test))
  const mappedIn = x => columnsOf(x.pred).some(c => spec[m].map[c])
  if (rules.every(mappedIn)) out.push('mapped')
  if (!rules.some(mappedIn)) out.push('unmapped')
  if (every(p => [p.l, p.r, p.x].some(o => o && 'path' in o))) out.push('via path')
  if (every(p => p.t === 'check')) out.push('via check')
  if (every(p => ['some', 'every', 'none'].includes(p.t))) out.push('via quantifier')
  if (every(p => [p.l, p.r, p.x].some(o => o && o.col === 'madeBy'))) out.push('via stamped column')
  return out
}

// Rules that act through another model's rule without the model recording it:
// a delegation asks the parent's policy, a path on create asks whether the
// parent is readable.
export function crossKeys(spec) {
  const keys = new Set()
  if (spec.doc.rules.some(x => holds(x.pred, p => p.t === 'check'))) for (const op of POLICY_OPS) keys.add(`box.${op}`)
  if (spec.doc.rules.some(x => x.op === 'create' && holds(x.pred, p => [p.l, p.r, p.x].some(o => o && 'path' in o)))) for (const k of ['read', 'gate', 'soft', 'tmpl']) keys.add(`box.${k}`)
  return keys
}

// The rule keys a spec carries: the ones worth switching off.
export function ruleKeys(spec) {
  const keys = []
  for (const m of MODELS) {
    const S = spec[m]
    keys.push(`${m}.gate`)
    for (const op of POLICY_OPS) if (S.rules.some(x => x.op === op)) keys.push(`${m}.${op}`)
    if (S.soft) keys.push(`${m}.soft`)
    if (S.templates) keys.push(`${m}.tmpl`)
    if (S.version) keys.push(`${m}.version`, `${m}.bump`)
    if (S.unique) keys.push(`${m}.unique`)
    if (S.createdBy || S.updatedBy) keys.push(`${m}.stamp`)
    if (S.noteRead) keys.push(`${m}.fieldRead`)
    if (S.noteWrite) keys.push(`${m}.fieldWrite`)
    if (S.guarded) keys.push(`${m}.guarded`)
  }
  keys.push('rel.fk', 'rel.fkDelete')
  if (spec.rel.min != null || spec.rel.max != null) keys.push('rel.card')
  if (spec.rel.softCascade) keys.push('rel.cascade')
  return keys
}
