// batch.js — the rows of one hand-started fix-loop run. What is pinned is what
// a wrong answer costs: a row run that nobody approved, or an owner's tick
// undone by a later prep.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SESSION } from '../core/autopilot.js'
import { batchRun, listBatches, newStamp, perRow, readBatch, rowFacts, rowHash, runs, saveBatch, verdictsIn, withVerdicts } from '../core/batch.js'

const issue  = (id, more = {}) => ({ id, title: `${id} breaks`, severity: 'S3', pkg: ['mesa'], body: '', closed: false, ...more })
const issues = [issue('FJS-1'), issue('FJS-2'), issue('FJS-3', { closed: true }), issue('FJS-4', { body: 'x · blocked by `FJS-D9`' }), issue('FJS-5', { body: 'x · blocked by `FJS-3`' }), issue('FJS-D9', { severity: 'decision' })]
const batch  = rows => ({ stamp: '20260102-030405', made: '2026-01-02T03:04:05Z', lanes: 2, spend: 10, rows })

let state
beforeAll(() => { state = mkdtempSync(join(tmpdir(), 'fli-batch-')) })
afterAll(() => rmSync(state, { recursive: true, force: true }))

describe('the file', () => {
  test('is read back as it was saved, newest first', () => {
    const b = batch([{ id: 'FJS-1', verdict: 'in', why: 'there' }])
    saveBatch(b, { state, issues })
    saveBatch({ ...b, stamp: '20260103-000000' }, { state, issues })
    expect(readBatch(b.stamp, { state, issues })).toEqual(b)
    expect(listBatches({ state })).toEqual(['20260103-000000', '20260102-030405'])
    expect(newStamp(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102-030405')
  })

  test('refuses by name, on the way in and on the way out', () => {
    const save = rows => () => saveBatch(batch(rows), { state, issues })
    expect(save([{ id: 'FJS-99', verdict: 'in', why: 'w' }])).toThrow('no register holds "FJS-99"')
    expect(save([{ id: 'FJS-1', verdict: 'maybe', why: 'w' }])).toThrow("'maybe' is not a verdict")
    expect(save([{ id: 'FJS-1', verdict: 'in', why: ' ' }])).toThrow('no reason')
    expect(save([{ id: 'FJS-1', verdict: 'ruling', why: 'w' }])).toThrow('names its question')
    expect(save([{ id: 'FJS-1', verdict: 'fixed', why: 'w' }])).toThrow('names its evidence')
    expect(save([{ id: 'FJS-1', verdict: 'in', why: 'w' }, { id: 'FJS-1', verdict: 'out', why: 'w' }])).toThrow('listed twice')
    expect(() => saveBatch({ ...batch([]), lanes: 9 }, { state, issues })).toThrow('lanes is 9')
    expect(() => saveBatch({ ...batch([]), spend: 0 }, { state, issues })).toThrow('spend is 0')
    expect(() => readBatch('../../etc/passwd', { state, issues })).toThrow('not a batch stamp')

    writeFileSync(join(state, 'batches', '20260104-000000.json'), JSON.stringify({ ...batch([{ id: 'FJS-1', verdict: 'nope', why: 'w' }]), stamp: '20260104-000000' }))
    expect(() => readBatch('20260104-000000', { state, issues })).toThrow("'nope' is not a verdict")
  })
})

describe('withVerdicts', () => {
  test("a new verdict never moves the owner's tick, and says which it stands against", () => {
    const was = batch([{ id: 'FJS-1', verdict: 'in', why: 'a', tick: false }, { id: 'FJS-2', verdict: 'out', why: 'b' }])
    const { batch: next, kept } = withVerdicts(was, [{ id: 'FJS-1', verdict: 'in', why: 'c' }, { id: 'FJS-2', verdict: 'in', why: 'd' }], issues)
    expect(next.rows.map(runs)).toEqual([false, true])
    expect(kept).toEqual(['FJS-1'])
    expect(next.rows[1].hash).toBe(rowHash(issues[1]))
    expect(was.rows[1].verdict).toBe('out')
  })

  test('the hash moves with the row a verdict judged', () => {
    expect(rowHash(issue('FJS-1'))).toBe(rowHash(issue('FJS-1')))
    expect(rowHash(issue('FJS-1', { body: 'measured again' }))).not.toBe(rowHash(issue('FJS-1')))
  })
})

test('verdictsIn takes the last json block, none from an answer, and throws on half of one', () => {
  expect(verdictsIn('Because it is a design choice.')).toBe(null)
  expect(verdictsIn('```json\n[]\n```\nso\n```json\n[{"id":"FJS-1"}]\n```')).toEqual([{ id: 'FJS-1' }])
  expect(() => verdictsIn('```json\n[{"id":\n```')).toThrow('does not parse')
  expect(() => verdictsIn('```json\n{"id":"FJS-1"}\n```')).toThrow('not a list of rows')
})

test('rowFacts refuses what the loop would not run, and a blocker that closed blocks nothing', () => {
  const log = ['failed', 'blocked'].map(outcome => ({ id: 'FJS-2', cost: 1, outcome }))
  const by  = Object.fromEntries(rowFacts(state, issues.map(i => i.id), { issues, log }).map(f => [f.id, f]))
  expect(by['FJS-1']).toMatchObject({ refused: null, sentBack: 0, dirty: [] })
  expect(by['FJS-2']).toMatchObject({ refused: null, sentBack: 2 })
  expect(by['FJS-3'].refused).toBe('closed since')
  expect(by['FJS-4'].refused).toBe('waits on FJS-D9')
  expect(by['FJS-5'].refused).toBe(null)
  expect(by['FJS-D9'].refused).toBe('a question, not a defect')
})

test("perRow is the mean at the loop's own model, or null", () => {
  const e = SESSION
  expect(perRow([{ ...e, cost: 1, minutes: 10 }, { ...e, cost: 2, minutes: 20 }, { ...e, model: 'haiku', cost: 90, minutes: 1 }, { ...e, outcome: 'started' }])).toEqual({ cost: 1.5, minutes: 15, of: 2, ...SESSION })
  expect(perRow([{ model: SESSION.model, effort: 'max', cost: 4, minutes: 8 }])).toMatchObject({ cost: 4, effort: null })
  expect(perRow([])).toBe(null)
})

describe('batchRun', () => {
  const at  = '2026-01-02T03:00:00.000Z'
  const run = (pid, more) => ({ ...batch([]), run: { at, pid, log: join(state, 'out.log'), ids: ['FJS-1', 'FJS-2'], lanes: 1, spend: 5, ...more } })
  const log = [
    { id: 'FJS-1', at: '2026-01-01T00:00:00.000Z', outcome: 'failed', cost: 9 },
    { id: 'FJS-1', at: '2026-01-02T03:01:00.000Z', outcome: 'closed', cost: 2, lane: 1 },
  ]

  test("a live pid is the run only while it holds a lane, past the loop's first minutes", () => {
    const root = join(state, 'tree')
    const of   = now => batchRun(run(process.pid), { root, state, log, now })
    expect(of(Date.parse(at) + 1000).running).toBe(true)
    expect(of(Date.parse(at) + 3_600_000).running).toBe(false)
    mkdirSync(join(state, 'lanes'), { recursive: true })
    writeFileSync(join(state, 'lanes', 'tree-1.lock'), String(process.pid))
    expect(of(Date.parse(at) + 3_600_000).running).toBe(true)
  })

  test("counts this run's lines and no earlier attempt's, and ends on the loop's own words", () => {
    writeFileSync(join(state, 'out.log'), '$ bun x\n[fix-loop] 1 closed · 0 waiting on a ruling · $2.00 spent\n[fix-loop] stopped: $5.10 spent reaches --spend 5\n')
    const r = batchRun(run(0), { root: '/x', state, log })
    expect(r).toMatchObject({ running: false, spent: 2, rows: [{ id: 'FJS-1', outcome: 'closed', lane: 1, cost: 2 }, { id: 'FJS-2', outcome: 'waiting' }] })
    expect(r.summary).toHaveLength(2)
  })
})
