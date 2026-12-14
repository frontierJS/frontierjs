/*
 * test/envelope-vectors.test.js — the one question sierra asks of a list's
 * envelope, graded against the cases junction's envelope is graded against
 * (`FJS-D2528`).
 *
 * The cases are junction's file, read by path: the envelope is junction's, and
 * it may not read anything of sierra's (Invariant 1). `whole` on a case says
 * whether its rows are every row the filter matches. `answeredWhole()` answers
 * that from `total`, `hasMore`, `offset` and the directives sent, and a wrong
 * yes takes rows off the device that the server still holds.
 */

import { describe, test, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseQueryString } from '@frontierjs/toolbelt/query'
import { splitParams }      from '@frontierjs/toolbelt/directives'

import { answeredWhole } from '../src/resource/local-db.js'

const HERE    = dirname(fileURLToPath(import.meta.url))
const vectors = JSON.parse(readFileSync(join(HERE, '../../junction/test/fixtures/envelope-vectors.json'), 'utf8'))

const asked = vectors.answers.filter((c) => typeof c.whole === 'boolean')

describe('the shared envelope vectors, as a list a device holds', () => {
  test('the file asks the question of every find it answers in a list envelope', () => {
    const lists = vectors.answers.filter((c) => c.find !== undefined && c.body?.kind === 'list')
    expect(asked.map((c) => c.id)).toEqual(lists.map((c) => c.id))
    expect(asked.some((c) => c.whole)).toBe(true)
    expect(asked.some((c) => !c.whole)).toBe(true)
  })

  for (const c of asked) {
    test(`${c.id} is ${c.whole ? 'the whole list' : 'a slice'} — ${c.why}`, () => {
      const { directives } = splitParams(parseQueryString(c.find))
      expect(answeredWhole(c.body, directives)).toBe(c.whole)
    })
  }
})
