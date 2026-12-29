// A rule whose SUBJECT is an ordinary element, but which starts with a
// document-root compound (`:root[data-theme="dark"] .card`, `body .card`), is a
// component rule: VISION RULE 55 puts the scope class on the subject. Only a
// selector whose subject IS the document root is emitted unscoped.
import { describe, it, expect } from 'vitest'
import { compileSource } from '../src/compiler.js'

async function scoped(style) {
  const ctx = await compileSource(`<div class="card">x</div>\n<style>${style}</style>`,
    { filename: '/Hunt20.mesa', css: false, dev: false, warning: () => {} })
  expect(ctx.analysis?.errors ?? []).toEqual([])
  return { css: ctx.css.result, id: ctx.css.id }
}

/** Does the emitted rule hit a `.card` the component does not own? And its own? */
function hits(css, id) {
  const selector = css.slice(0, css.indexOf('{')).trim()
  const own = document.createElement('div'); own.className = `card ${id}`
  const foreign = document.createElement('div'); foreign.className = 'card'
  document.body.append(own, foreign)
  try { return { own: own.matches(selector), foreign: foreign.matches(selector) } }
  finally { own.remove(); foreign.remove() }
}

describe('a document-root compound followed by a descendant keeps the subject scoped', () => {
  it('control: `:root .card` is scoped, and `body` alone is not', async () => {
    const a = await scoped(':root .card { color: red }')
    expect(a.css).toContain(`:root .card.${a.id} {`)
    expect(hits(a.css, a.id)).toEqual({ own: true, foreign: false })
    const b = await scoped('body { color: red }')
    expect(b.css).toContain('body {')
    expect(b.css).not.toContain(b.id)
  })

  for (const sel of [':root[data-theme="dark"] .card', 'body .card']) {
    it(`\`${sel}\` does not reach another component's .card`, async () => {
      document.documentElement.setAttribute('data-theme', 'dark')
      try {
        const { css, id } = await scoped(`${sel} { color: red }`)
        expect(hits(css, id)).toEqual({ own: true, foreign: false })
        expect(css).toContain(`${sel}.${id} {`)
      } finally { document.documentElement.removeAttribute('data-theme') }
    })
  }
})
