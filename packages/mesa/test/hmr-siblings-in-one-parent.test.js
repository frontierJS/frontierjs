// A hot update must reach EVERY live instance of the edited component. Two of
// them in one parent template mount while that template is still a detached
// fragment, so neither anchor is connected when the second one registers.
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

import * as runtime from '../src/runtime.js'
import * as client from '../mesa-vite/client.js'
import { compileSource } from '../src/compiler.js'
import { injectHMR } from '../mesa-vite/hmr.js'

const ROOT = '/app'
const ID = '/src/Box.mesa'

// Runs the injected output with the real runtime and the real HMR client;
// `import.meta.hot` is a stub whose accept callback the test fires, as Vite would.
async function boxVersion(tag) {
  const { result } = await compileSource(`<i>${tag}</i>`, { filename: 'Box.mesa', debug: false, css: false })
  const js = injectHMR(result, ROOT + ID, ROOT, 'virtual:client')
    .replace(/^import .*$/gm, '')
    .replaceAll('import.meta.hot', '__hot')
    .replace(/^export \{.*\}$/m, '')
    .replace(/^export (default )?/gm, '')
  const hot = { accept: (cb) => { hot.update = cb } }
  const mod = new Function('$$runtime', '__mesa_register', '__mesa_hot_update', '__hot',
    `${js}\nreturn { default: __mesaHMRWrap, __mesaOrigFn, __setMark }`,
  )(runtime, client.__mesa_register, client.__mesa_hot_update, hot)
  return { mod, hot }
}

/** Mount a parent with this markup, edit Box from v1 to v2, answer what shows. */
async function editUnder(markup) {
  const v1 = await boxVersion('v1')
  const { result } = await compileSource(
    `<script>\n  import Box from './Box.mesa'\n</script>\n${markup}`,
    { filename: 'Parent.mesa', debug: false, css: false })
  const Parent = new Function('$$runtime', 'Box', result
    .replace(/^import .*$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component',
  )(runtime, v1.mod.default)

  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = host.appendChild(document.createComment(''))
  const shown = () => [...host.querySelectorAll('i')].map((i) => i.textContent)

  runtime.createRoot(() => Parent(anchor, {}))
  runtime.flushSync()
  await new Promise((r) => setTimeout(r, 0))
  const before = shown()
  const registered = client._registry.get(ID)?.size ?? 0

  v1.hot.update((await boxVersion('v2')).mod)
  runtime.flushSync()
  return { before, registered, after: shown() }
}

describe('a hot update of a component used in one parent template', () => {
  beforeEach(() => {
    client._registry.clear()
    vi.spyOn(console, 'debug').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  test('control: a single instance is updated', async () => {
    expect(await editUnder('<main><Box/></main>'))
      .toEqual({ before: ['v1'], registered: 1, after: ['v2'] })
  })

  test('two instances are both updated', async () => {
    expect(await editUnder('<main><Box/><Box/></main>'))
      .toEqual({ before: ['v1', 'v1'], registered: 2, after: ['v2', 'v2'] })
  })
})
