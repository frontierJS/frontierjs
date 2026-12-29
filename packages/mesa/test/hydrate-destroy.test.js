/**
 * destroy() on the handle hydrate() returns must take the adopted page off the
 * screen, as mount().destroy() does (FJS-890).
 *
 * Each module is written to the package root so its runtime imports resolve,
 * and removed after the run.
 */
// @vitest-environment happy-dom
import { describe, it, expect, afterAll } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { renderToParts } from '../src/render.js'
import { hydrate, mount, flushSync } from '../src/runtime.js'

const written = []
afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })

async function build(src, name) {
  const out = {}
  for (const target of ['server', undefined]) {
    const { result } = await compile(src, { target, filename: `${name}.mesa`, css: false, warning: () => {}, hydratable: true })
    const side = target ? 'server' : 'dom'
    const js = result
      .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
      .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`)
    const file = path.join(process.cwd(), `_tmp_audit-33_${name}_${side}.mjs`)
    writeFileSync(file, js)
    written.push(file)
    out[side] = (await import('file://' + file)).default
  }
  return out
}

const SRC = `<script>\n  let l = 0\n</script>\n<p>{l}</p><button onclick={() => l++}>x</button>`

describe('destroy() on a root app', () => {
  it('control: mount().destroy() removes what it rendered', async () => {
    const c = await build(SRC, 'Mounted')
    const root = document.createElement('div')
    const label = document.createComment('')
    root.append(label)
    document.body.append(root)
    const app = mount(label, c.dom, { props: {} })
    root.querySelector('button').click()
    flushSync()
    expect(root.textContent).toBe('1x')
    app.destroy()
    expect(root.children).toHaveLength(0)
    expect(root.textContent).toBe('')
    root.remove()
  })

  it('hydrate().destroy() removes the page it adopted', async () => {
    const c = await build(SRC, 'Hydrated')
    const root = document.createElement('div')
    root.innerHTML = (await renderToParts(c.server, {}, { target: 'server', hydratable: true })).html
    document.body.append(root)
    const p = root.querySelector('p')
    const app = hydrate(root, c.dom, {})
    root.querySelector('button').click()
    flushSync()
    // Adopted, not re-rendered, and live.
    expect(root.querySelector('p')).toBe(p)
    expect(root.textContent).toBe('1x')
    // What the host put beside the rendered page is not the app's to remove.
    root.prepend(document.createElement('hr'))
    root.append(document.createElement('footer'))

    app.destroy()
    expect([...root.children].map((n) => n.localName)).toEqual(['hr', 'footer'])
    expect(root.textContent).toBe('')

    // A second call removes nothing more.
    app.destroy()
    expect(root.children).toHaveLength(2)
    root.remove()
  })
})
