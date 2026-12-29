// A top-level `let` whose initializer holds a function that assigns another
// plain `let` is ordinary code: `let h = () => { x = 'A' }`. The same handler
// spelled `const h`, or assigned after a bare `let h`, compiles and works.
import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

/** Compile a component whose script is `let x = ''` plus `decl`, click it, return the button's text. */
async function clicked(decl) {
  const ctx = await compile(
    `<script>let x = ''; ${decl}</script><button onclick={h}>{x}</button>`,
    { filename: 'T.mesa', dev: false, css: false, warning: () => {} }
  )
  expect(ctx.analysis.errors, decl).toEqual([])

  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  const component = new Function('$$runtime', code)(runtime)

  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createComment('')
  host.appendChild(anchor)
  const instance = runtime.mount(anchor, component, { props: {} })
  try {
    runtime.flushSync()
    const button = host.querySelector('button')
    expect(button.textContent).toBe('')
    button.click()
    runtime.flushSync()
    return button.textContent
  } finally {
    instance.destroy()
    host.remove()
  }
}

describe('a handler that assigns a plain let', () => {
  it('control: works as a const, and as a let assigned after its declaration', async () => {
    expect(await clicked(`const h = () => { x = 'A' }`)).toBe('A')
    expect(await clicked(`let h; h = () => { x = 'A' }`)).toBe('A')
  })

  it('works as the initializer of a let', async () => {
    expect(await clicked(`let h = () => { x = 'A' }`)).toBe('A')
  })
})
