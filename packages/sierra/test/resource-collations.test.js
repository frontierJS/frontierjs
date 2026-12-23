/**
 * test/resource-collations.test.js
 *
 * `resource.collations` (`FJS-3402`): the column -> how-it-orders map a
 * `<Table>` that sorts its own rows is handed, since the kit holds no schema.
 * Paired with a model that declares none, because a map that always names a
 * column and one that never does each pass a one-sided test.
 */

import { describe, test, expect, vi } from 'vitest'
import { comparatorFor } from '@frontierjs/toolbelt/query'

vi.mock('@frontierjs/sierra/resource', () => ({
  getClient: () => ({
    service: () => ({ on: () => {}, invoke: async () => [] }),
    resource: () => ({
      tether: { get: () => [], subscribe: (fn) => { fn([]); return () => {} }, set: () => {} },
      load: async () => [],
    }),
  }),
}))

const { createResource } = await import('../src/resource/resource.js')
const { registerSchemas } = await import('../src/resource/schema-registry.js')

const str = { type: 'string' }
registerSchemas({
  Source: {
    type: 'object', title: 'Source',
    properties: { id: { type: 'integer' }, label: { ...str, 'x-collate': 'nocase' }, code: str },
  },
  Payment: {
    type: 'object', title: 'Payment',
    properties: { id: { type: 'integer' }, externalId: { type: ['string', 'null'], 'x-big': true }, memo: str },
  },
  Plain: {
    type: 'object', title: 'Plain',
    properties: { id: { type: 'integer' }, label: str },
  },
}, ['Source', 'Payment', 'Plain'])

describe('resource.collations', () => {
  test('names the columns the schema declares a collation on, and no other', () => {
    expect(createResource('sources', { model: 'Source' }).collations).toEqual({ label: 'nocase' })
  })

  test('orders a @big column by number, since its digits travel as text', () => {
    const { collations } = createResource('payments', { model: 'Payment' })
    expect(collations).toEqual({ externalId: 'numeric' })
    const rows = ['100', '9', null, '10'].map(externalId => ({ externalId }))
    expect(rows.sort(comparatorFor('externalId', collations)).map(r => r.externalId)).toEqual([null, '9', '10', '100'])
  })

  test('is empty for a model that declares none', () => {
    expect(createResource('plains', { model: 'Plain' }).collations).toEqual({})
  })
})
