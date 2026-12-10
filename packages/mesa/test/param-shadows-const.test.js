/**
 * param-shadows-const.test.js
 *
 * FJS-2490 — the names a const's initializer reads were collected without the
 * scope its own arrow parameters open, so a parameter named like another
 * top-level const was read as a reference to it. Two consts that call each
 * other's neighbour but never depend on each other closed a loop in Pass 4 and
 * the file was refused as a circular dependency.
 *
 * Run: npx vitest run param-shadows-const.test.js
 */

import { describe, it, expect } from 'vitest'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'

// Each const is a derived over the reactive `list`: a const that is a function
// literal is a value with no triggers (`FJS-D2389`), so it is never in a cycle.
async function emit(script) {
  const ctx = await compile(`<script>\nlet list = [1]\n${script}\n</script><b>x</b>`, {
    filename: 'Shadow.mesa',
    warning: () => {}
  })
  acorn.parse(ctx.result, { sourceType: 'module', ecmaVersion: 'latest' })
  return ctx.analysis?.errors ?? []
}

describe('an arrow parameter named like a top-level const', () => {
  it('is not an edge to that const', async () => {
    expect(await emit('const across = list.map((bar, e) => bar + e)\nconst bar = list.map((el) => across[el])')).toEqual([])
  })

  it('a destructured and a defaulted parameter are bindings too', async () => {
    expect(await emit('const a = list.map(({ x: bar }, [baz] = []) => bar + baz)\nconst bar = list.map((el) => a[el])\nconst baz = list.map((el) => a[el])')).toEqual([])
  })

  it('a real cycle is still refused', async () => {
    const errors = await emit('const a = list.map(() => b)\nconst b = list.map(() => a)')
    expect(errors.some((e) => e.includes('Circular dependency'))).toBe(true)
  })

  it('a read of the const outside the parameter list is still an edge', async () => {
    const errors = await emit('const a = list.map((x) => b[x])\nconst b = list.map((bar) => bar + a[0])')
    expect(errors.some((e) => e.includes('Circular dependency'))).toBe(true)
  })
})
