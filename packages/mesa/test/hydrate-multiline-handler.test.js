/**
 * hydrate(): a multi-line handler on a root-level element must not stop the
 * page from being adopted. `_adoptRoots` (src/compiler.js) looks for the line
 * that closes the component body to learn which walked nodes the body reads;
 * a handler's own closing `}` is not that line.
 */
// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { renderToHTML } from '../src/render.js'
import { hydrate, flushSync } from '../src/runtime.js'

const written = []
let n = 0
afterEach(() => {
  for (const f of written.splice(0)) try { unlinkSync(f) } catch {}
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

async function build(src) {
  const out = {}, name = `Hunt50${n++}`
  for (const target of ['server', undefined]) {
    const { result } = await compile(src, { target, filename: `${name}.mesa`, css: false, warning: () => {}, hydratable: true })
    const file = path.join(process.cwd(), `_tmp_${name}_${target ?? 'dom'}.mjs`)
    writeFileSync(file, result
      .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
      .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
    written.push(file)
    out[target ?? 'dom'] = (await import('file://' + file)).default
  }
  return out
}

const page = (handler) => `<script>
  let n = 1
  const label = 'Total'
</script>

<button
  onclick={${handler}}
>
  x
</button>
<p>{label}</p>
<b>{n}</b>`

async function hydrateAndClick(handler) {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const c = await build(page(handler))
  const root = document.createElement('div')
  root.innerHTML = await renderToHTML(c.server, {}, { target: 'server', hydratable: true })
  document.body.append(root)
  const text = () => [root.querySelector('p').textContent, root.querySelector('b').textContent]
  expect(text()).toEqual(['Total', '1'])
  hydrate(root, c.dom)
  root.querySelector('button').click()
  flushSync()
  return text()
}

describe('hydrate() a page whose root-level handler spans lines', () => {
  it('control: the one-line handler comes alive', async () => {
    expect(await hydrateAndClick('() => n++')).toEqual(['Total', '2'])
  })

  it('the same handler over three lines comes alive too', async () => {
    expect(await hydrateAndClick('() => {\n    n++\n  }')).toEqual(['Total', '2'])
  })
})
