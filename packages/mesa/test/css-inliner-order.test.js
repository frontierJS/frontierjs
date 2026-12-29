// inlineCSS promises to "sort matched declarations by specificity — higher wins",
// so a longhand from a stronger rule must be written after a weaker rule's
// shorthand: inside one style="" the later declaration is the one that applies.
import { describe, it, expect } from 'vitest'
import { inlineCSS } from '../src/css-inliner.js'

// The declaration that decides margin-top: the last margin / margin-top written.
function effectiveMarginTop(html) {
  const style = html.match(/style="([^"]*)"/)[1]
  return style.split(';').filter((d) => /^margin(-top)?:/.test(d)).at(-1)
}

describe('inlineCSS — a longhand and a shorthand from different rules', () => {
  const html = '<p id="i" class="a">x</p>'

  it('control: the #id longhand wins when its rule comes last', () => {
    expect(effectiveMarginTop(inlineCSS(html, '.a{margin:0} #i{margin-top:5px}'))).toBe('margin-top:5px')
  })

  it('the #id longhand still wins when the .class shorthand comes later', () => {
    expect(effectiveMarginTop(inlineCSS(html, '#i{margin-top:5px} .a{margin:0}'))).toBe('margin-top:5px')
  })
})
