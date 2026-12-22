/**
 * test/filter-through-relator.test.js
 *
 * `resource.filters()` over a to-many (`FJS-2557`): contacts carrying a tag,
 * across a join model that points back here and at the model being picked.
 * The Data boundary already takes `{ tags: { some: { tagId: { in } } } }`; what
 * was missing is the OFFER, so a screen wrote its own filter beside the bar.
 *
 * Each claim is a pair with a to-many that is not a join, because an offer made
 * for every `hasMany` would put a filter on a child list nobody picks from.
 */

import { describe, test, expect, vi } from 'vitest'

const OPTIONS = []

vi.mock('@frontierjs/sierra/resource', () => ({
  getClient: () => ({
    service: (name) => ({
      on: () => {},
      invoke: async () => OPTIONS,
      find: async () => OPTIONS,
      // A page of two, as a capped picker answers; a lookup by id reaches past it.
      getOptions: async (q) => q?.id?.in ? OPTIONS.filter(r => q.id.in.includes(r.id)) : OPTIONS.slice(0, 2),
    }),
    resource: () => ({
      tether: { get: () => [], subscribe: (fn) => { fn([]); return () => {} }, set: () => {} },
      load: async () => [],
    }),
  }),
}))

const { createResource } = await import('../src/resource/resource.js')
const { registerSchemas } = await import('../src/resource/schema-registry.js')

const str = { type: 'string' }
const int = { type: 'integer' }

const DEFS = {
  Contact: {
    type: 'object', title: 'Contact',
    properties: { id: int, name: str },
    'x-label-field': 'name',
    'x-relations': [
      { field: 'tags',  model: 'ContactTag',  type: 'hasMany', fields: [], references: [] },
      { field: 'notes', model: 'ContactNote', type: 'hasMany', fields: [], references: [] },
      { field: 'invoices', model: 'Invoice', type: 'hasMany', fields: [], references: [] },
      { field: 'badges', model: 'Badge', type: 'hasMany', fields: [], references: [] },
    ],
  },
  Tag: {
    type: 'object', title: 'Tag',
    properties: { id: int, name: str },
    'x-label-field': 'name',
  },
  ContactTag: {
    type: 'object', title: 'ContactTag',
    properties: {
      id: int, contactId: int,
      tagId: { ...int, 'x-values': { set: 'ContactTags', model: 'Tag', value: 'id', label: 'name' } },
    },
    'x-relations': [
      { field: 'contact', model: 'Contact', type: 'belongsTo', fields: ['contactId'], references: ['id'] },
      { field: 'tag',     model: 'Tag',     type: 'belongsTo', fields: ['tagId'],     references: ['id'] },
    ],
  },
  ContactNote: {
    type: 'object', title: 'ContactNote',
    properties: { id: int, contactId: int, body: str },
    'x-relations': [
      { field: 'contact', model: 'Contact', type: 'belongsTo', fields: ['contactId'], references: ['id'] },
    ],
  },
}

// Two belongsTo each, one of them optional: a row that stands without the
// other end is a record of its own, whichever end that is.
const pair = (title, contactOptional, tagOptional) => ({
  type: 'object', title,
  properties: { id: int, contactId: int, tagId: int },
  'x-relations': [
    { field: 'contact', model: 'Contact', type: 'belongsTo', fields: ['contactId'], references: ['id'], optional: contactOptional },
    { field: 'tag',     model: 'Tag',     type: 'belongsTo', fields: ['tagId'],     references: ['id'], optional: tagOptional },
  ],
})
DEFS.Invoice = pair('Invoice', false, true)
DEFS.Badge   = pair('Badge', true, false)

registerSchemas(DEFS, ['Contact', 'Tag', 'ContactTag', 'ContactNote', 'Invoice', 'Badge'])

describe('filters() through a to-many', () => {
  test('offers the join\'s other end as a set filter named for the relation', () => {
    const contacts = createResource('contacts', { model: 'Contact' })
    const f = contacts.filters({ limit: 99 }).filters.find(x => x.name === 'tags')

    expect(f).toBeTruthy()
    expect(f.op).toBe('in')
    expect(f.kind).toBe('set')
    expect(f.label).toBe('Tags')
    expect(f.through).toEqual({ field: 'tagId', model: 'ContactTag' })
    expect(f.rule.values.set).toBe('ContactTags')
  })

  test('offers nothing for a to-many that is not a join', () => {
    const contacts = createResource('contacts', { model: 'Contact' })
    const names = contacts.filters({ limit: 99 }).filters.map(x => x.name)

    expect(names).not.toContain('notes')
  })

  test('offers nothing for a child whose link to either end is optional', () => {
    const contacts = createResource('contacts', { model: 'Contact' })
    const names = contacts.filters({ limit: 99 }).filters.map(x => x.name)

    expect(names).not.toContain('invoices')
    expect(names).not.toContain('badges')
  })

  test('options() answers the other end\'s declared set', async () => {
    OPTIONS.length = 0
    OPTIONS.push({ id: 1, name: 'vip' }, { id: 2, name: 'lapsed' })

    const contacts = createResource('contacts', { model: 'Contact' })
    const { options } = await contacts.options('tags')

    expect(options).toEqual([{ value: 1, label: 'vip' }, { value: 2, label: 'lapsed' }])
  })

  test('the entry carries optionsFor where options are fetched, and a plain column none', () => {
    const contacts = createResource('contacts', { model: 'Contact' })
    const all = contacts.filters({ limit: 99 }).filters

    expect(typeof all.find(x => x.name === 'tags').optionsFor).toBe('function')
    expect(all.find(x => x.name === 'name').optionsFor).toBeUndefined()
  })

  test('optionsFor labels a held pick the first page does not reach', async () => {
    OPTIONS.length = 0
    OPTIONS.push({ id: 1, name: 'vip' }, { id: 2, name: 'lapsed' }, { id: 3, name: 'dormant' })

    const contacts = createResource('contacts', { model: 'Contact' })
    const f = contacts.filters({ limit: 99 }).filters.find(x => x.name === 'tags')
    const { options } = await f.optionsFor({ record: { tags: [3] } })

    expect(options.find(o => o.value === 3)).toEqual({ value: 3, label: 'dormant' })
  })
})
