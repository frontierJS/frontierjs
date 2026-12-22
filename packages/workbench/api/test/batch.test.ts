// The Batch tab's Start (api domain/atlas/batch.ts): it spends money on what
// the owner saw, so each way the batch can have moved since is a refusal that
// names it. The registers, the state dir and the loop are scratch ones.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join }   from 'node:path'

import { askBatch, askPrompt, closeFixed, prepBatch, readBatchScreen, startBatch, stopBatch, tickRow } from '../src/domain/atlas/batch.ts'

const STAMP = '20260102-030405'
let root: string, state: string, loop: string

const file  = () => join(state, 'batches', `${STAMP}.json`)
const saved = () => JSON.parse(readFileSync(file(), 'utf8'))
const issue = (id: string, pkg: string) => `| <a id="${id.toLowerCase()}"></a>${id} | ${pkg} | **${id} breaks** | open | 2026-01-01 | a body |`
const registers = (...rows: string[]) => writeFileSync(join(root, 'ISSUES.md'),
  ['# Issues', '', '## S3 — medium', '', '| Id | Area | Title | Status | Verified | Detail |', '| --- | --- | --- | --- | --- | --- |', ...rows, ''].join('\n'))
const start = (more = {}) => startBatch(root, STAMP, { ids: ['FJS-1'], lanes: 1, spend: 5, dirty: [], ...more }, { env: process.env, script: loop, state })

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'batch-root-'))
  state = mkdtempSync(join(tmpdir(), 'batch-state-'))
  loop = join(root, 'loop.mjs')
  writeFileSync(loop, `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(join(root, 'argv.json'))}, JSON.stringify(process.argv.slice(2)))
process.on('SIGUSR2', () => process.exit(0))
setTimeout(() => {}, 20000)
`)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'scratch', registers: { prefix: 'FJS', dir: '.' } }))
  execFileSync('git', ['init', '-q'], { cwd: root })
})
afterAll(() => {
  for (const d of [root, state]) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => {
  registers(issue('FJS-1', 'mesa'), issue('FJS-2', 'cli'), issue('FJS-3', 'css'))
  mkdirSync(join(state, 'batches'), { recursive: true })
  writeFileSync(file(), JSON.stringify({ stamp: STAMP, made: '2026-01-02T03:04:05Z', lanes: 2, spend: null, rows: [
    { id: 'FJS-1', verdict: 'in', why: 'there' }, { id: 'FJS-2', verdict: 'out', why: 'later' }, { id: 'FJS-3', verdict: 'fixed', why: 'done', evidence: 'css/a.css:1' },
  ] }))
})

describe('startBatch refuses', () => {
  const refused = async (more = {}) => { const out = await start(more); return 'refused' in out ? out.refused : 'started' }

  test('with nothing ticked, or no dollars approved', async () => {
    expect(await refused({ ids: [] })).toContain('no row is ticked')
    expect(await refused({ spend: undefined })).toContain('dollars')
    expect(await refused({ spend: -1 })).toContain('spend is -1')
    expect(saved().run).toBeUndefined()
  })

  test('a row that closed, or was ticked, since the owner looked', async () => {
    await tickRow(root, STAMP, { row: 'FJS-2', on: true }, state)
    registers(issue('FJS-2', 'cli'), issue('FJS-3', 'css'),
      '', '## Closed', '', '| Id | Title | Closed | How |', '| --- | --- | --- | --- |', '| <a id="fjs-1"></a>FJS-1 | mesa — **FJS-1 breaks** | 2026-01-02 | Fixed |')
    const said = await refused()
    expect(said).toContain('FJS-1 closed since')
    expect(said).toContain('FJS-2 was ticked')
  })

  test('while another loop holds a lane', async () => {
    const lanes = join(state, 'lanes')
    mkdirSync(lanes, { recursive: true })
    writeFileSync(join(lanes, `${root.split('/').pop()}-1.lock`), String(process.pid))
    expect(await refused()).toContain(`lane 1 is held by pid ${process.pid}`)
    rmSync(lanes, { recursive: true })
  })

  test('uncommitted files in a package the owner was not shown', async () => {
    mkdirSync(join(root, 'packages', 'mesa'), { recursive: true })
    writeFileSync(join(root, 'packages', 'mesa', 'a.js'), '')
    expect(await refused()).toContain('Uncommitted files in mesa')
    rmSync(join(root, 'packages'), { recursive: true })
  })
})

test('a started batch runs what was approved, is settled, and stops once', async () => {
  const out = await start()
  if ('refused' in out) throw new Error(out.refused)
  for (let i = 0; i < 100 && !existsSync(join(root, 'argv.json')); i++) await Bun.sleep(50)
  await Bun.sleep(200)
  expect(JSON.parse(readFileSync(join(root, 'argv.json'), 'utf8'))).toEqual(['--ids', 'FJS-1', '--lanes', '1', '--spend', '5'])
  expect(await tickRow(root, STAMP, { row: 'FJS-2', on: true }, state)).toMatchObject({ refused: expect.stringContaining('settled') })
  expect(await start()).toMatchObject({ refused: expect.stringContaining('already started') })
  expect(await stopBatch(root, STAMP, state)).toMatchObject({ stopAt: expect.any(String) })
  for (let i = 0; i < 100 && (await readBatchScreen(root, STAMP, state)).batch!.run!.running; i++) await Bun.sleep(50)
  expect(await stopBatch(root, STAMP, state)).toMatchObject({ refused: expect.stringContaining('not running') })
})

test('only a row found already fixed is closed from the screen', async () => {
  expect(await closeFixed(root, STAMP, 'FJS-1', state)).toMatchObject({ refused: expect.stringContaining('not a row') })
})

test('a prep of no rows, or away from the scripts, is refused', async () => {
  expect(await prepBatch(root, { rows: 0 }, { env: process.env })).toMatchObject({ refused: expect.stringContaining('whole number') })
  expect(await prepBatch(root, {}, { env: process.env })).toMatchObject({ refused: expect.stringContaining('batch-prep.mjs') })
})

test("an Ask is told each row's verdict and the owner's tick, and the instructions once", async () => {
  await tickRow(root, STAMP, { row: 'FJS-1', on: false }, state)
  const { batch } = await readBatchScreen(root, STAMP, state)
  const first = askPrompt(batch!.rows, { cost: 1.24, minutes: 15 }, 'only cli', false)
  expect(first).toContain('- FJS-1 · mesa · S3 · in · owner ticked it out · not running')
  expect(first).toContain('$1.24')
  expect(first.endsWith('only cli')).toBe(true)
  expect(askPrompt(batch!.rows, null, 'why', true)).not.toContain('read-only')
})

describe('askBatch', () => {
  /** A stand-in `claude` that answers with `verdicts`, after `ms`. */
  const claude = (verdicts: unknown[], ms = 0) => {
    const bin    = join(root, 'claude.mjs')
    const answer = 'Moved.\n```json\n' + JSON.stringify(verdicts) + '\n```'
    writeFileSync(bin, `#!/usr/bin/env node
const out = l => console.log(JSON.stringify(l))
setTimeout(() => {
  out({ type: 'system', subtype: 'init', session_id: '0b5b4c3e-6a51-4c8e-9a52-0d1f3c7e2a10' })
  out({ type: 'assistant', message: { content: [{ type: 'text', text: ${JSON.stringify(answer)} }] } })
  out({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.1, num_turns: 1 })
}, ${ms})
`)
    chmodSync(bin, 0o755)
    return bin
  }
  const answered = async () => {
    for (let i = 0; i < 200; i++) {
      const { thread } = await readBatchScreen(root, STAMP, state)
      if (thread && thread.state !== 'working') return thread
      await Bun.sleep(25)
    }
    throw new Error('the ask never finished')
  }

  test('writes the verdicts it was given, keeps the tick, and names a row it added', async () => {
    writeFileSync(file(), JSON.stringify({ ...saved(), rows: saved().rows.filter((r: { id: string }) => r.id !== 'FJS-3') }))
    await tickRow(root, STAMP, { row: 'FJS-2', on: false }, state)
    await askBatch(root, STAMP, 'more', claude([{ id: 'FJS-2', verdict: 'in', why: 'x' }, { id: 'FJS-3', verdict: 'in', why: 'y' }]), state)
    const text = (await answered()).turns.at(-1)!.text
    expect(text).toContain('Changed: FJS-2.')
    expect(text).toContain('New in this batch: FJS-3.')
    expect(text).toContain('Your own tick stands on FJS-2')
    expect(saved().rows.map((r: { verdict: string, tick?: boolean }) => [r.verdict, r.tick])).toEqual([['in', undefined], ['in', false], ['in', undefined]])
  })

  test('changes nothing once the batch was started while Claude was answering', async () => {
    await askBatch(root, STAMP, 'more', claude([{ id: 'FJS-2', verdict: 'in', why: 'x' }], 400), state)
    writeFileSync(file(), JSON.stringify({ ...saved(), run: { at: '2026-01-02T03:05:00.000Z', pid: 0, log: '', ids: ['FJS-1'], lanes: 1, spend: 5 } }))
    expect((await answered()).turns.at(-1)!.text).toContain('Not applied')
    expect(saved().rows[1].verdict).toBe('out')
  })

  test('says why when an answer names a row no register holds, and writes nothing', async () => {
    await askBatch(root, STAMP, 'more', claude([{ id: 'FJS-99', verdict: 'in', why: 'x' }]), state)
    const thread = await answered()
    expect(thread.state).toBe('error')
    expect(thread.error).toContain('FJS-99')
    expect(saved().rows).toHaveLength(3)
  })
})
