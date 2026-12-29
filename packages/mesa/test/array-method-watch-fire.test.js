// A watch declared BENEATH an array (`$: cart.items.length`, `$: list.0.name`)
// must fire when an array method called through the proxy changes that value,
// as it does when the array is replaced (RULE 6 names `$: cart.items.length`).

import { describe, test, expect } from 'vitest'
import { watchProxy, watchPath, createEffect, flushSync } from '../src/runtime.js'

/** What an effect on `path` alone reads there, one entry per run. */
function track(state, path, read) {
  const [dep] = watchPath(state, path)
  const seen = []
  createEffect(() => { dep(); seen.push(read()) })
  return seen
}

describe('an array method fires the watches beneath the array', () => {
  test('push() reaches a watch on items.length', () => {
    const state = { items: [1] }
    const p = watchProxy(state)
    const seen = track(state, 'items.length', () => state.items.length)

    p.items.push(2)
    flushSync()
    expect(seen).toEqual([1, 2])
  })

  test('shift() reaches a watch on a path through an element', () => {
    const state = { items: [{ name: 'a' }, { name: 'b' }] }
    const p = watchProxy(state)
    const seen = track(state, 'items.0.name', () => state.items[0].name)

    p.items.shift()
    flushSync()
    expect(seen).toEqual(['a', 'b'])
  })

  test('control: replacing the array reaches the same watch', () => {
    const state = { items: [1] }
    const p = watchProxy(state)
    const seen = track(state, 'items.length', () => state.items.length)

    p.items = [1, 2]
    flushSync()
    expect(seen).toEqual([1, 2])
  })

  test('control: push() reaches a watch on the array and not a sibling', () => {
    const state = { items: [1], other: { length: 0 } }
    const p = watchProxy(state)
    const items = track(state, 'items', () => state.items.length)
    const other = track(state, 'other.length', () => state.other.length)

    p.items.push(2)
    flushSync()
    expect(items).toEqual([1, 2])
    expect(other).toEqual([0])
  })
})
