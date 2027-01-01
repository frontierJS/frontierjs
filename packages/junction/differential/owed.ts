// What each socket is owed for one operation: the frames layer's translation.
//
// Pure. The model says which rows a write touched and what each principal may
// read of them; this file holds only what JUNCTION adds, one row of FRAME_ROWS
// per sentence. It never asks `$readAs`, which is what Junction grades with.

import { stable } from '../../litestone/differential/harness.mjs'
import type { Frame, Listener } from './frames.ts'

type Row = { says: string; source: string[]; grade: 'spec' | 'docs' | 'test' | 'observed' }

export const FRAME_ROWS: Record<string, Row> = {
  frameService:  { grade: 'docs', says: 'a write through its service announces `<service> created`, `patched` or `removed`, and a read announces nothing',
                   source: ['.claude/skills/bridge-index/references/api-ui.md', 'packages/junction/README.md'] },
  frameTap:      { grade: 'docs', says: 'a write through no service announces `created`, `updated` or `removed` with the row, and one holding only a count announces `changed`',
                   source: ['.claude/skills/bridge-index/references/api-ui.md'] },
  frameGraded:   { grade: 'docs', says: 'each recipient is sent the row as the gate, the row policy and the field rules show it to them, or nothing',
                   source: ['packages/junction/docs/hazards.md', '.claude/skills/bridge-index/references/data-api.md', 'packages/junction/test/frame-is-graded-on-the-stored-row.test.ts'] },
  frameRemoved:  { grade: 'docs', says: 'a reader the row admitted before an update and refuses after it is sent `removed`, and a write carrying no before-image sends none',
                   source: ['.claude/skills/api-hazards/references/sockets.md'] },
  frameCount:    { grade: 'docs', says: 'a `changed` names no row, so it is graded by the gate alone',
                   source: ['packages/junction/docs/internals.md'] },
  frameRestored: { grade: 'observed', says: 'a restore through its service announces `<service> restored`',
                   source: [] },
  frameJoined:   { grade: 'docs', says: 'a broadcast reaches only a connection that joined the channel, and two tabs of one principal are each sent it',
                   source: ['packages/junction/AGENTS.md', '.claude/skills/bridge-index/references/api-ui.md'] },
  frameShapes:   { grade: 'docs', says: '`channel:` is a name or a function answering the channel, and announces a write through no service too; the `announce()` hook runs for a service call alone',
                   source: ['packages/junction/README.md', 'packages/junction/docs/internals.md'] },
  frameNoTarget: { grade: 'docs', says: 'a count on a model with no tenant reaches no function channel',
                   source: ['packages/junction/docs/internals.md'] },
  frameRegrade:  { grade: 'docs', says: 'a write to a model another model\'s read verdict reads tells that model\'s service `changed`, count-only and graded by the gate; a single-row update that moves none of the columns read tells nothing',
                   source: ['.claude/skills/ui-hazards/references/tethers-and-records.md'] },
  frameUnlisted: { grade: 'docs', says: 'a write that leaves its row soft-deleted or a template is told as `changed`, a count of one graded by the gate, since a list holds no schema to leave the row out by',
                   source: ['.claude/skills/api-hazards/references/sockets.md', 'packages/junction/docs/guide/transport/live-updates.md'] },
  frameGone:     { grade: 'docs', says: 'a removal nobody can be graded for is told as `changed`, a count of one graded by the gate, and names no key: a hard delete whose writer is handed a copy lacking a column the read rule reads, and any removal on a model whose read rule counts children its removal cascades into',
                   source: ['.claude/skills/api-hazards/references/sockets.md'] },
  frameCommit:   { grade: 'docs', says: 'a write announces when the outermost transaction commits, and a rollback announces nothing',
                   source: ['packages/junction/docs/hazards.md', 'packages/junction/docs/guide/transport/live-updates.md'] },
}

// Each is an open disagreement between Junction and its documents, as in `translate.ts`.
export const FRAME_EXCUSES: { id: string; says: string }[] = []

const ACCESSOR: Record<string, string> = { Box: 'box', Doc: 'doc' }
const SERVICE: Record<string, string>  = { create: 'created', update: 'patched', remove: 'removed', restore: 'restored' }
const TAP: Record<string, string>      = { create: 'created', update: 'updated', remove: 'removed' }

type Heard = { model: string; m: string; event: string; operation: string; scope: string; count: number; id: number | null }

// The model's own word for a write event: `Box:update/update/row/1/3`.
function parse(text: string): Heard {
  const [model, rest] = text.split(':')
  const [event, operation, scope, count, id] = rest.split('/')
  return { model, m: ACCESSOR[model], event, operation, scope, count: Number(count), id: id === '-' ? null : Number(id) }
}

const writesBox = (op: any) => op.ops.some((s: any) => s.m === 'box' && !!s.a?.data || s.m === 'box' && ['remove', 'delete', 'removeMany', 'deleteMany', 'restore'].includes(s.v) || s.a?.data?.box?.create)

// Per listener and dependent service: whether a regrade is owed (`true`), owed
// to nobody (`false`), or not said (`null`).
export type Regrades = Record<string, (boolean | null)[]>
export type Owed = { frames: Frame[][] | null; regrades: Regrades; hits: unknown[]; why?: string }

/**
 * The frames each listener is owed, in their order, or `frames: null` with the
 * reason where the documents do not say; and who is owed a regrade.
 */
export function owedFrames(o: { model: any; op: any; exp: any; listeners: Listener[]; path: 'service' | 'tap'; announce: 'channel' | 'function' | 'hook'; off: string | null }): Owed {
  const { model, op, exp, listeners, off } = o
  const spec = model.spec
  const hits: unknown[] = []
  const regrades = owedRegrades(o, hits)
  let events: Heard[] = exp.events.map(parse)
  // A cascade's child writes and a nested write's are announced in an order and a number nothing describes.
  if (op.v !== 'tx') events = events.filter(e => e.m === op.m)
  else if (events.length && (writesBox(op) || events.some(e => e.m === 'box'))) return { frames: null, regrades, hits, why: 'a transaction writing a parent' }
  const ids = events.filter(e => e.scope === 'row').map(e => `${e.m}:${e.id}`)
  if (new Set(ids).size < ids.length) return { frames: null, regrades, hits, why: 'one row written twice in one commit' }
  // Whether a row's frame holds the row as its own step left it or as the commit did is not said.
  if (events.some(e => e.scope === 'row' && events.some(x => x.scope !== 'row' && x.m === e.m))) return { frames: null, regrades, hits, why: 'a row and a bulk statement on one model in one commit' }

  const names  = o.path === 'service' ? SERVICE : TAP
  const before = model.tables, after = exp.tables
  const frames: Frame[][] = listeners.map(() => [])
  // The hook runs for a service call and for nothing else.
  if (o.announce === 'hook' && o.path === 'tap') return { frames, regrades, hits }
  const shown  = (tables: any, m: string, row: any, as: unknown) => {
    const seen = model.shownTo(tables, m, row, as, off)
    hits.push(...seen.hits)
    if (seen.skip) throw new Unsaid(seen.skip)
    return seen.row
  }

  // A parent whose read rule counts its children, and whose removal cascades into them.
  const takesCounted = (m: string) => m === 'box' && reachesOther(spec.box, 'box') && (spec.rel.softCascade || spec.rel.onDeleteCascade)
  // The copy a hard delete hands its writer, asked for a column the read rule
  // reads. A writer who could not read the row is handed a copy nothing describes.
  const lacksReadColumn = (m: string, was: any): boolean => {
    const read = ['secret', 'note'].filter(col => readsColumn(spec[m], col))
    if (!read.length) return false
    // Each statement of a transaction has its own principal, and an event does not name it.
    if (op.v === 'tx') throw new Unsaid('a hard delete inside a transaction, whose writer no event names')
    const copy = shown(before, m, was, op.as)
    if (!copy) throw new Unsaid('a hard delete by a writer who cannot read the row')
    return read.some(col => !(col in copy))
  }

  try {
    for (const e of events) {
      const service = e.m
      listeners.forEach(({ as, only }, k) => {
        if (only && only !== service) return
        if (e.scope !== 'row') {
          // A count names no row for a function to read its channel off.
          if (o.announce === 'function') return
          const gate = model.atGate(e.m, 0, as, off)
          hits.push(...gate.hits)
          if (!gate.errs) frames[k].push({ event: `${service} changed`, data: { model: e.model, operation: e.operation, count: e.count } })
          return
        }
        const was = before[e.m].find((r: any) => r.id === e.id)
        const now = after[e.m].find((r: any) => r.id === e.id)
        if (e.event === 'remove') {
          if (takesCounted(e.m) || (was && !now && lacksReadColumn(e.m, was))) {
            const gate = model.atGate(e.m, 0, as, off)
            hits.push(...gate.hits)
            if (!gate.errs) frames[k].push({ event: `${service} changed`, data: { model: e.model, operation: 'remove', count: 1 } })
            return
          }
          if (was && shown(before, e.m, was, as)) frames[k].push({ event: `${service} removed`, data: { id: e.id } })
          return
        }
        // A row a find that states no lifecycle flag leaves out is told as a count in place of
        // the row, and a reader the write took it from is still owed the removal.
        const unlisted = now && (now.deletedAt != null || now.isTemplate === true)
        if (unlisted) {
          const gate = model.atGate(e.m, 0, as, off)
          hits.push(...gate.hits)
          if (!gate.errs) frames[k].push({ event: `${service} changed`, data: { model: e.model, operation: 'update', count: 1 } })
        }
        const seen = now ? shown(after, e.m, now, as) : null
        const name = o.path === 'service' && e.operation === 'restore' ? names.restore : names[e.event]
        if (seen && !unlisted) frames[k].push({ event: `${service} ${name}`, data: seen })
        if (seen) return
        const carriesBefore = e.event === 'update' && e.operation === 'update'
        if (carriesBefore && was && shown(before, e.m, was, as)) frames[k].push({ event: `${service} removed`, data: { id: e.id } })
      })
    }
  } catch (err) {
    if (err instanceof Unsaid) return { frames: null, regrades, hits, why: err.message }
    throw err
  }
  return { frames, regrades, hits }
}

// ─── a write that moves who may read another model's rows ────────────────────

const OTHER: Record<string, string> = { box: 'doc', doc: 'box' }
const CASCADES = ['remove', 'removeMany', 'delete', 'deleteMany', 'restore']

// Whether `op` may write `m` in a way its own events do not name: a cascade or a nested write.
function mayWriteUnseen(op: any, m: string): boolean {
  if (op.v === 'tx') return op.ops.some((s: any) => mayWriteUnseen(s, m))
  if (op.m === m) return false
  return CASCADES.includes(op.v) || ([] as any[]).concat(op.a?.data ?? [], op.a?.create ?? [], op.a?.update ?? []).some(nests)
}

/** Whether the operation made a row of `m` its end state does not list: a frame names that row as its own step left it. */
export const madeAndSetAside = (events: string[], after: any, m: string): boolean =>
  events.map(parse).some(e => e.m === m && e.event === 'create' && e.id !== null &&
    !after[m].some((r: any) => r.id === e.id && r.deletedAt == null && r.isTemplate !== true))

/** Whether `op` writes `m` through a cascade or a nested write, whose frames nothing describes. */
export const writesUnseen = (op: any, events: string[], m: string): boolean =>
  op.v !== 'tx' && op.m !== m && (events.some(e => parse(e).m === m) || mayWriteUnseen(op, m))

const nests = (data: any) => data != null && typeof data === 'object' && Object.values(data).some(v => v !== null && typeof v === 'object')

function owedRegrades(o: Parameters<typeof owedFrames>[0], hits: unknown[]): Regrades {
  const { model, op, exp, listeners, off } = o
  const spec = model.spec
  const events: Heard[] = exp.events.map(parse)
  const out: Regrades = {}
  for (const dependent of ['box', 'doc']) {
    const reached = OTHER[dependent]
    if (!reachesOther(spec[dependent], dependent)) { out[dependent] = listeners.map(() => false); continue }
    const wrote  = events.filter(e => e.m === reached)
    // A single-row update regrades only when it moved a column the verdict reads, which the model does not follow.
    const surely = wrote.some(e => !(e.scope === 'row' && e.operation === 'update'))
    const unsaid = !surely && (wrote.length > 0 || mayWriteUnseen(op, reached))
    // A regrade is a count, the tap's to send: no function channel takes one, and the hook sends none.
    const silent = o.announce !== 'channel'
    out[dependent] = listeners.map(({ as, only }) => {
      if (only && only !== dependent) return false
      const gate = model.atGate(dependent, 0, as, off)
      hits.push(...gate.hits)
      if (gate.errs || silent) return false
      return unsaid ? null : surely
    })
  }
  return out
}

class Unsaid extends Error {}

const holds = (p: any, test: (p: any) => boolean): boolean =>
  p != null && typeof p === 'object' && (test(p) || Object.values(p).some(v => holds(v, test)))

// Whether a model's read verdict reads the other model: a parent's column, check(), or a quantifier over children.
const reachesOther = (S: any, m: string) => S.rules.some((r: any) => r.op === 'read' && holds(r.pred, p => m === 'box' ? ['some', 'every', 'none'].includes(p.t) : p.t === 'check' || 'path' in p))
// Whether a read rule names a column a writer may not be handed: `secret`, or `note` under its field rule.
const readsColumn  = (S: any, col: string) => S.rules.some((r: any) => r.op === 'read' && holds(r.pred, p => [p.l, p.r, p.x].some((x: any) => x?.col === col)))

// ─── the comparison ──────────────────────────────────────────────────────────

const text = (frames: Frame[]) => frames.length ? frames.map(f => `${f.event} ${stable(f.data)}`).sort().join(' + ') : 'nothing'
const kinds = (frames: Frame[]) => [...new Set(frames.map(f => f.event.split(' ')[1]))].sort().join('+') || 'nothing'

/** Null, or the first socket told a regrade it is not owed, or not told one it is. */
export function gradeRegrades(owed: Regrades, heard: Frame[][], listeners: Listener[], path: string) {
  for (const [service, each] of Object.entries(owed)) {
    for (let k = 0; k < listeners.length; k++) {
      if (each[k] == null) continue
      const told = heard[k].some(f => f.event === `${service} changed` && (f.data as any)?.operation === 'regrade')
      if (told === each[k]) continue
      const who = `a socket of ${JSON.stringify(listeners[k].as)}`
      return { kind: 'frames', exp: `${who} is ${each[k] ? 'told' : 'not told'} ${service} changed (regrade)`, act: `${who} was ${told ? 'told' : 'not told'}`, tag: `${path}:regrade ${each[k] ? 'owed' : 'not owed'}` }
    }
  }
  return null
}

/** Null, or the first socket whose frames are not the ones owed. Frames of one write may arrive in any order. */
export function gradeFrames(owed: Frame[][], heard: Frame[][], listeners: Listener[], path: string) {
  for (let k = 0; k < listeners.length; k++) {
    const want = text(owed[k]), got = text(heard[k])
    if (want === got) continue
    const who = `${listeners[k].only ? `a socket joined to ${listeners[k].only} alone, of` : 'a socket of'} ${JSON.stringify(listeners[k].as)}`
    return { kind: 'frames', exp: `${who} is sent ${want}`, act: `${who} was sent ${got}`, tag: `${path}:${kinds(owed[k])}>${kinds(heard[k])}` }
  }
  return null
}
