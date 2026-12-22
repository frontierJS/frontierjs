import { expect, test } from 'bun:test'

import { estimate, roughly } from '../src/lib/batch.js'

const per  = { cost: 1.5, minutes: 10 }
const rows = (...pkgs: string[]) => pkgs.map(p => ({ pkg: p.split('+') }))

test('lanes divide the time but never under the longest package, and never the cost', () => {
  expect(estimate(rows('a', 'b', 'c', 'd'), 2, per)).toEqual({ rows: 4, cost: 6, minutes: 20, chain: null })
  expect(estimate(rows('a', 'a+b', 'a', 'c'), 4, per)).toEqual({ rows: 4, cost: 6, minutes: 30, chain: { pkg: 'a', rows: 3 } })
  expect(estimate([], 2, per)).toMatchObject({ cost: 0, minutes: 0 })
  expect(estimate(rows('a'), 1, null)).toBe(null)
})

test('a time is said to five minutes', () => {
  expect([1, 52, 60, 134].map(roughly)).toEqual(['5 min', '50 min', '1 h', '2 h 15 min'])
})
