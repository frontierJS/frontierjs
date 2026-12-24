/**
 * test/inapplicable.test.js — a column another type of row has.
 *
 * `@check("type = 'todo' OR checked IS NULL")` lets one type hold the column, so
 * `requiredFields` has a mirror: the columns this row must leave empty
 * (`FJS-D1046`). The schema is parsed rather than hand-written, because the
 * seam is that litestone's AST answers here at all.
 *
 * Every permissive row matters more than the ones that hide: a box hidden from a
 * row that may hold the column cannot be filled at all.
 */

import { describe, test, expect, vi } from 'vitest'
import { parse } from '@frontierjs/litestone/parser'
import { generateJsonSchema } from '@frontierjs/litestone/jsonschema'

vi.mock('@frontierjs/sierra/resource', () => ({
  getClient: () => ({
    service: () => ({}),
    resource: () => ({
      service: {},
      tether: { get: () => [], subscribe: (fn) => { fn([]); return () => {} }, set: () => {} },
      load: async () => [],
    }),
  }),
}))

const { buildFieldRules, createResource } = await import('../src/resource/resource.js')
const { inapplicableFor } = await import('../src/resource/field-rules.js')
const { registerSchemas } = await import('../src/resource/schema-registry.js')

const SOURCE = `
enum BlockType { paragraph heading todo }
model Block {
  id      Int       @id @default(autoincrement())
  type    BlockType
  level   Int?
  text    String?   @check("type IN ('paragraph', 'heading') OR text IS NULL")
  checked Boolean?  @default(false)
                    @required(where: type == 'todo')
                    @check("type = 'todo' OR checked IS NULL")
  anchor  String?   @check("level = 1 OR anchor IS NULL")
  score   Int?      @check("score > 0 OR score IS NULL")
  kept    String    @check("type = 'todo' OR kept IS NULL")
  @@gate(0.0.0.0)
}
`

const json = generateJsonSchema(parse(SOURCE).schema)
registerSchemas(json.$defs, ['Block'])
const block  = createResource('block')
const fields = buildFieldRules(json.$defs.Block, ref => json.$defs[ref.split('/').pop()] ?? null)

describe('inapplicableFields', () => {
  test('answers the columns this type does not have, and moves with the record', () => {
    expect(block.inapplicableFields({ type: 'heading', level: 1 })).toEqual(['checked'])
    expect(block.inapplicableFields({ type: 'todo', level: 1 })).toEqual(['text'])
    expect(block.requiredFields({ type: 'todo' })).toContain('checked')
  })

  test('a type nobody has chosen hides nothing', () => {
    for (const record of [undefined, null, {}, { type: null }, { type: '' }])
      expect(block.inapplicableFields(record)).toEqual([])
  })

  // A control hands back text. Read raw, `level = 1` is false of `'1'` and the
  // box hides from the one row that may hold it; `''` is no value, not a wrong one.
  test('the record is read as the write will send it', () => {
    expect(block.inapplicableFields({ type: null, level: '1' })).toEqual([])
    expect(block.inapplicableFields({ type: null, level: '' })).toEqual([])
    expect(block.inapplicableFields({ type: null, level: '2' })).toEqual(['anchor'])
  })
})

describe('inapplicableFor', () => {
  test('a rule about the value itself says nothing about the row', () => {
    expect(fields.score['x-litestone-check-where']).toBeDefined()
    expect(inapplicableFor(fields.score, 'score', { score: -1 })).toBe(false)
  })

  test('a column that cannot be empty is never one', () => {
    expect(inapplicableFor(fields.kept, 'kept', { type: 'heading' })).toBe(false)
  })

  test('a condition this client does not know is permissive', () => {
    const rule = { nullable: true, 'x-litestone-check-where': {
      type: 'or', left: { type: 'nosuchnode' },
      right: { type: 'compare', op: '==', left: { type: 'field', name: 'v' }, right: { type: 'literal', value: null } },
    } }
    expect(inapplicableFor(rule, 'v', { v: 1 })).toBe(false)
  })
})
