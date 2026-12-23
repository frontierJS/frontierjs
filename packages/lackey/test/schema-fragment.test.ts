// The models this package requires, and the file it ships them in.
//
// `fli check`'s `package-model-drift` compares an app's copy against this file
// only while it is exported AND packed, and the loop's rebuild of a request
// reads columns by name, so a column renamed here that the loop does not follow
// is a turn that fails. These ask all three.

import { describe, expect, test } from 'bun:test'
import { readFileSync, existsSync } from 'node:fs'
import { join }                    from 'node:path'
import { parse }                   from '../../litestone/src/core/parser.js'

const root     = join(import.meta.dir, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const FRAGMENT = './db/lackey.lite'
const HOST     = 'database main { path "./x.db" }\n'

// The parser is plain JS with no .d.ts and infers `models` as never[], so the
// shape read here is named on the container.
type Field = { name: string, type: { name: string, optional?: boolean }, attributes: Array<{ kind: string }> }
type Model = { name: string, fields: Field[] }

const parsed = () => parse(HOST + readFileSync(join(root, FRAGMENT), 'utf8'))
const model  = (name: string) => {
  const found = (parsed().schema!.models as Model[]).find(m => m.name === name)
  expect(found, `the fragment declares model ${name}`).toBeDefined()
  return found!
}
const columns = (name: string) => new Set(model(name).fields.map(f => f.name))

describe('the schema fragment', () => {
  test('is exported under the name an app imports it by', () => {
    // `shippedSchemas` in the cli reads the exports map and nothing else.
    expect(manifest.exports['./schema.lite']).toBe(FRAGMENT)
  })

  test('and is packed: a declared entry point files: leaves out is a broken install', () => {
    expect(manifest.files).toContain('db')
    expect(existsSync(join(root, FRAGMENT))).toBe(true)
  })

  test('parses standalone against a host that declares database main', () => {
    const out = parsed()
    expect(out.errors).toEqual([])
    expect(out.valid).toBe(true)
  })

  test('declares all five models (FJS-D2438)', () => {
    const names = (parsed().schema!.models as Model[]).map(m => m.name).sort()
    expect(names).toEqual(['LackeyApproval', 'LackeyMessage', 'LackeyTask', 'LackeyThread', 'LackeyUsage'])
  })

  test('the install command names exactly the models the fragment declares', () => {
    // The command is plain JS in the cli and cannot import MODELS, so a model
    // added here and not there is appended to no app.
    const command = readFileSync(join(root, '../cli/commands/lackey/install.md'), 'utf8')
    const listed  = command.match(/^const MODELS = \[([^\]]*)\]/m)![1].match(/'([A-Za-z]+)'/g)!.map(s => s.slice(1, -1))
    const names   = (parsed().schema!.models as Model[]).map(m => m.name)
    expect([...listed].sort()).toEqual([...names].sort())
  })

  test('LackeyThread carries what the loop and the dev door write', () => {
    // claudeSessionId is the dev door's `--resume` handle (FJS-D2441, step 1.7).
    for (const column of ['userId', 'title', 'isPinned', 'archivedAt', 'lastContext', 'lastMessageAt', 'claudeSessionId', 'botId'])
      expect(columns('LackeyThread').has(column), column).toBe(true)
    // Last and optional: an installed app adds it with one ALTER, and null is the app's own assistant.
    const bot = model('LackeyThread').fields.at(-1)!
    expect([bot.name, bot.type.optional]).toEqual(['botId', true])
    const session = model('LackeyThread').fields.find(f => f.name === 'claudeSessionId')!
    expect(session.type.optional, 'a deployed thread has no Claude session').toBe(true)
  })

  test('LackeyMessage carries the blocks the request is rebuilt from, and the cost', () => {
    for (const column of ['threadId', 'taskId', 'userId', 'role', 'content', 'blocks', 'context',
                          'model', 'tokensIn', 'tokensOut', 'cacheRead', 'cacheWrite', 'costMicros'])
      expect(columns('LackeyMessage').has(column), column).toBe(true)
    // costOf() answers null for an unpriced model; a NOT NULL column would
    // store that answer as a free one.
    const cost = model('LackeyMessage').fields.find(f => f.name === 'costMicros')!
    expect(cost.type.optional).toBe(true)
  })

  test('LackeyApproval carries what parking, deciding and the outcome write (step 2.2)', () => {
    for (const column of ['threadId', 'taskId', 'userId', 'messageId', 'toolUseId', 'toolName',
                          'args', 'summary', 'costNote', 'status', 'outcome', 'decidedAt'])
      expect(columns('LackeyApproval').has(column), column).toBe(true)
    const text = readFileSync(join(root, FRAGMENT), 'utf8')
    const body = text.match(/enum LackeyApprovalStatus \{([^}]*)\}/)![1]
    const values = [...body.matchAll(/^\s*([a-z_]+)\s+@label/gm)].map(m => m[1])
    expect(values).toEqual(['pending', 'approved', 'declined', 'failed', 'expired'])
  })

  test('LackeyUsage carries one person-day, and LackeyTask ships for Phase 5', () => {
    for (const column of ['userId', 'day', 'tokensIn', 'tokensOut', 'cacheRead', 'cacheWrite', 'costMicros'])
      expect(columns('LackeyUsage').has(column), column).toBe(true)
    for (const column of ['threadId', 'userId', 'title', 'instruction', 'status', 'result', 'error', 'steps'])
      expect(columns('LackeyTask').has(column), column).toBe(true)
  })

  test('userId is String, with no relation to an app User the package cannot see', () => {
    for (const name of ['LackeyThread', 'LackeyMessage', 'LackeyApproval', 'LackeyUsage', 'LackeyTask']) {
      const fields = model(name).fields
      expect(fields.find(f => f.name === 'userId')!.type.name, name).toBe('String')
      expect(fields.some(f => f.type.name === 'User'), name).toBe(false)
    }
  })

  test('every gate is SYSTEM for writes and not LOCKED: 9 would stop the loop writing a row', () => {
    // A person who could write a LackeyMessage row could put words in the
    // model's mouth on the next rebuild, so no write slot is a person's.
    const text  = readFileSync(join(root, FRAGMENT), 'utf8')
    const gates = [...text.matchAll(/^\s*@@gate\(([\d.]+)\)/gm)].map(m => m[1])
    expect(gates).toEqual(Array(5).fill('0.8.8.8'))
    const policies = [...text.matchAll(/^\s*@@allow\(([a-z]+),/gm)].map(m => m[1])
    expect(policies).toEqual(Array(5).fill('read'))
  })
})
