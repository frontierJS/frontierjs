/**
 * An empty close tag (`</>`, `</:x>`) names no element, so it closes nothing.
 * Every other close tag that matches nothing is refused by name; these two were
 * let through and ended whatever was open. At the root that ends the parse, and
 * the rest of the file was dropped with no error and no warning.
 */
import { describe, it, expect } from 'vitest'
import { compileSource, parseHTML } from '../src/compiler.js'

const refusal = async (src) => {
  try {
    await compileSource(src, { filename: 'T.mesa', css: false, debug: false, dev: false })
  } catch (e) { return e.message }
  return null
}

describe('an empty close tag closes nothing', () => {
  const rows = [
    ['</> at the root, where the rest of the file was dropped', '<p>a</p></><p>b</p>', '</> closes nothing here', 'T.mesa:1:9'],
    ['</:x> at the root', '<p>a</p></:x><p>b</p>', '</:x> closes nothing here', 'T.mesa:1:9'],
    ['</> inside {#if}', '<div>{#if true}<b>x</b></></div>', '{#if true} is still open', 'T.mesa:1:24'],
    ['</> inside an element', '<div>a</><p>b</p>', '<div> is still open', 'T.mesa:1:7'],
  ]
  for (const [label, src, says, at] of rows) {
    it(`refuses ${label}`, async () => {
      const msg = await refusal(src)
      expect(msg, 'it must be refused, not compiled clean').not.toBeNull()
      expect(msg).toContain(says)
      expect(msg).toContain(at)
    })
  }

  it('control: a stray </p> in the same place is already refused', async () => {
    expect(await refusal('<p>a</p></p><p>b</p>')).toContain('</p> closes nothing here')
  })

  it('control: named close tags still close, and nothing after them is lost', async () => {
    expect(await refusal('<p>a</p><p>b</p>')).toBeNull()
    expect(parseHTML('<p>a</p><p>b</p>').body.map((n) => n.name)).toEqual(['p', 'p'])
    expect(await refusal('<mesa:window onkeydown={() => {}}></mesa:window><p>b</p>')).toBeNull()
  })
})
