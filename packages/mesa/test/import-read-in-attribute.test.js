// An imported path read only inside a quoted, interpolated attribute
// (`title="is {s.count}"`) is a read like any other (VISION RULE 44 and 47,
// FJS-D2391): once a `$:` in any mounted component watches the path, it follows.

import { describe, it, expect, beforeEach } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const tick = () => new Promise((r) => setTimeout(r, 0))

// `./store.js` and `./Child.mesa` resolve to the objects handed in, the way ESM
// shares one module instance between components.
async function comp(src, scope) {
  const ctx = await compileSource(src, { filename: `/C${Math.random()}.mesa`, dev: false, css: false })
  const code = ctx.result
    .replace(/^import \{ s \} from '\.\/store\.js';$/m, 'const { s } = __scope;')
    .replace(/^import Child from '\.\/Child\.mesa';$/m, 'const { Child } = __scope;')
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    .replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  return { ctx, Comp: new Function('$$runtime', '__scope', code)(runtime, scope) }
}

function place(Comp) {
  const a = document.createElement('span')
  document.body.appendChild(a)
  runtime.mount(a, Comp, {})
}

const WATCHER = `<script>
  import { s } from './store.js'
  $: s.count
</script>
<i class="w">{s.count}</i>`

const reader = (markup, imports = '') => `<script>
  import { s } from './store.js'
  ${imports}
</script>
${markup}`

// Mounts the reader beside a component that watches `s.count`, writes 1 to it,
// and answers what the reader shows before and after.
async function run(src, read) {
  const scope = { s: { count: 0 } }
  scope.Child = (await comp(`<script>\n  export let label = ''\n</script>\n<b class="r">{label}</b>`, scope)).Comp
  place((await comp(WATCHER, scope)).Comp)
  place((await comp(src, scope)).Comp)
  await tick()
  const show = () => read(document.querySelector('.r'))
  const before = show()
  runtime.watchProxy(scope.s).count = 1
  runtime.flushSync(); await tick()
  // The watcher itself moved, so the write was reported and the path is armed.
  expect(document.querySelector('.w').textContent).toBe('1')
  return [before, show()]
}

const title = (el) => el.getAttribute('title')

beforeEach(() => { document.body.innerHTML = '' })

describe('an imported path another component watches, read only in an attribute', () => {
  it('control: title={`is ${s.count}`} follows it', async () => {
    expect(await run(reader('<b class="r" title={`is ${s.count}`}>x</b>'), title)).toEqual(['is 0', 'is 1'])
  })

  it('title="is {s.count}" follows it', async () => {
    expect(await run(reader('<b class="r" title="is {s.count}">x</b>'), title)).toEqual(['is 0', 'is 1'])
  })

  it('class="r a{s.count}" follows it', async () => {
    expect(await run(reader('<b class="r a{s.count}">x</b>'), (el) => el.className)).toEqual(['r a0', 'r a1'])
  })

  it('style:left="{s.count}px" follows it', async () => {
    expect(await run(reader('<b class="r" style:left="{s.count}px">x</b>'), (el) => el.style.left)).toEqual(['0px', '1px'])
  })

  it('a component prop label="is {s.count}" follows it', async () => {
    expect(await run(reader('<Child label="is {s.count}" />', `import Child from './Child.mesa'`), (el) => el.textContent))
      .toEqual(['is 0', 'is 1'])
  })

  it('is listed on analysis.armedElsewhere, as title={s.count} is', async () => {
    const paths = async (markup) => ((await comp(reader(markup), { s: { count: 0 } })).ctx.analysis.armedElsewhere ?? []).map((r) => r.path)
    expect(await paths('<b title={s.count}>x</b>')).toEqual(['s.count'])
    expect(await paths('<b title="is {s.count}">x</b>')).toEqual(['s.count'])
  })
})
