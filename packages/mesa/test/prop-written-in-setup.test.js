// The parent's first push, made right after the child mounts, must not write the
// mount-time value back over what the child's own setup script wrote.
// Same rule as FJS-2589: a prop is pushed when the PARENT's value changes.
import { describe, it, expect, afterEach } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

function execCompiled(js, userImports = {}) {
  const importNames = [], importValues = []
  const importRe = /^import\s+(.+?)\s+from\s+'([^']+)';$/gm
  let m
  while ((m = importRe.exec(js)) !== null) {
    if (m[2] === '@frontierjs/mesa/runtime') continue
    importNames.push(m[1].trim())
    importValues.push(userImports[m[2]])
  }
  const code = js
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .trim()
    .replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  return new Function('$$runtime', ...importNames, code)(runtime, ...importValues)
}

const CLAMP = `<script>\n  export let v = 0\n  if (v < 0) v = 0\n</script>\n<p>{v}</p>`

let container
async function mountParent(script, markup) {
  const opts = { debug: false, css: false }
  const Clamp = execCompiled((await compile(CLAMP, opts)).result)
  const Parent = execCompiled(
    (await compile(`<script>\n  import Clamp from './Clamp.mesa'\n${script}\n</script>\n${markup}`, opts)).result,
    { './Clamp.mesa': Clamp },
  )
  container = document.createElement('div')
  document.body.appendChild(container)
  const anchor = document.createComment('')
  container.appendChild(anchor)
  Parent(anchor, {}, null)
  runtime.flushSync()
  return {
    shown: () => container.querySelector('p').textContent,
    click: (sel) => { container.querySelector(sel).__click(); runtime.flushSync() },
  }
}
afterEach(() => container?.remove())

describe('a prop the child writes in its own setup script', () => {
  it('control: is kept when the parent passes a literal', async () => {
    const { shown } = await mountParent('', '<Clamp v={-5} />')
    expect(shown()).toBe('0')
  })

  it('is kept when the parent passes the same value from a `let`', async () => {
    const { shown } = await mountParent('  let a = -5', '<Clamp v={a} />')
    expect(shown()).toBe('0')
  })

  it('control: a value the parent changes later still arrives', async () => {
    const { shown, click } = await mountParent(
      '  let a = 3', '<button onclick={() => (a = 7)}>set</button><Clamp v={a} />')
    expect(shown()).toBe('3')
    click('button')
    expect(shown()).toBe('7')
  })
})
