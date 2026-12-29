// @vitest-environment node
/**
 * The circular-dependency pass must visit each const once. Walking every path
 * doubles the work per const when each reads two or more earlier ones, and an
 * acyclic script of 30 such consts never finishes compiling.
 */

import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { compileSource } from '../src/compiler.js'

const compilerUrl = new URL('../src/compiler.js', import.meta.url).href
const LIMIT_MS = 10000

// The compile is synchronous once it starts, so only another process can bound it.
function compileWithin(src) {
  const probe = `
    import(${JSON.stringify(compilerUrl)})
      .then(({ compileSource }) => compileSource(${JSON.stringify(src)}, { filename: 'Consts.mesa' }))
      .then((ctx) => console.log('RESULT' + JSON.stringify({ errors: ctx.analysis.errors, emitted: ctx.result.length > 0 })))`
  let out
  try {
    out = execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8', timeout: LIMIT_MS, killSignal: 'SIGKILL' })
  } catch (e) {
    if (e.code === 'ETIMEDOUT') return `compile not finished after ${LIMIT_MS} ms`
    throw e
  }
  return JSON.parse(out.split('RESULT')[1])
}

const page = (lines, last) => `<script>\n${lines.join('\n')}\n</script>\n<p>{${last}}</p>`

// const xi = x0 + ... + x(i-1)
const dense = (n) => page(
  ['let x0 = 1', ...Array.from({ length: n }, (_, k) =>
    `const x${k + 1} = ${Array.from({ length: k + 1 }, (_, j) => `x${j}`).join(' + ')}`)],
  `x${n}`,
)
// const xi = x(i-1) + 1
const chain = (n) => page(
  ['let x0 = 1', ...Array.from({ length: n }, (_, k) => `const x${k + 1} = x${k} + 1`)],
  `x${n}`,
)

describe('consts that each read earlier consts', () => {
  it('control: 30 consts in a chain compile within the limit', () => {
    expect(compileWithin(chain(30))).toEqual({ errors: [], emitted: true })
  }, LIMIT_MS + 5000)

  it('control: 6 consts that each read every earlier one compile within the limit', () => {
    expect(compileWithin(dense(6))).toEqual({ errors: [], emitted: true })
  }, LIMIT_MS + 5000)

  it('30 consts that each read every earlier one compile within the limit', () => {
    expect(compileWithin(dense(30))).toEqual({ errors: [], emitted: true })
  }, LIMIT_MS + 5000)

  it('control: a real cycle is still refused, wherever the walk enters it', async () => {
    const src = page(['let n = 1', 'const c = a + n', 'const a = b + n', 'const b = a + n'], 'c')
    const ctx = await compileSource(src, { filename: 'Cycle.mesa', warning: () => {} })
    expect(ctx.analysis.errors.some((e) => e.includes('Circular dependency') && e.includes('a → b → a'))).toBe(true)
  })
})
