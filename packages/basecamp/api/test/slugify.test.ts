// FJS-2361 -- slugify() once hand-copied toolbelt's slug() and disagreed on accents and apostrophes.
import { test, expect } from 'bun:test'
import { slugify } from '../src/core/resource.ts'
import { slug } from '@frontierjs/toolbelt/inflect'

test('slugify folds accents and deletes apostrophes like toolbelt slug()', () => {
  expect(slugify('Café Prod')).toBe('cafe-prod')
  expect(slugify("It's a C++ thing")).toBe('its-a-c-thing')
  for (const s of ['v1.2', '  Hello  World ', 'Ünïcode—name']) expect(slugify(s)).toBe(slug(s, { max: 63 }))
})

test('slugify caps at a hostname label\'s 63 with no trailing separator', () => {
  const out = slugify(`${'a'.repeat(62)} b c`)
  expect(out).toBe(`${'a'.repeat(62)}`)
  expect(slugify('a'.repeat(80)).length).toBe(63)
})
