/**
 * `<C/>` where `C` is state swaps the component when `C` changes.
 *
 * The tag compiled to one call, `get(C)(anchor, props)`, which read `C` at
 * mount and never again: `const C = on ? A : B` showed A for good, and the
 * kit's `const Control = entry?.component` kept the first field type's control.
 *
 * Trap: each module is written to the package root so its runtime imports
 * resolve, and removed after the run.
 */
// @vitest-environment happy-dom
import { describe, it, expect, afterAll, beforeEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import { renderToHTML } from '../src/render.js'
import { hydrate, mount, flushSync } from '../src/runtime.js'

const written = []
let n = 0

async function emit(src, name, options) {
  const { result } = await compile(src, { filename: `${name}.mesa`, dev: false, css: false, warning: () => {}, ...options })
  acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  return result
}

async function build(src, name, options = {}) {
  const side = `${options.target ?? 'dom'}${options.hydratable ? '_h' : ''}`
  const js = (await emit(src, name, options))
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`)
    .replace(/from '\.\/(\w+)\.mesa'/g, (_, c) => `from './_tmp_held_${c}_${side}.mjs'`)
  const file = path.join(process.cwd(), `_tmp_held_${name}_${side}.mjs`)
  writeFileSync(file, js)
  written.push(file)
  return (await import('file://' + file)).default
}

afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
beforeEach(() => { document.body.innerHTML = ''; globalThis.__held = [] })

const A = `<script>
  export let n = 0
  let own = 0
  export function hello() { return 'A' + own }
  __held.push('+A'); $.onDestroy(() => __held.push('-A'))
</script><i onclick={() => own++}>A{n}/{own}</i>`
const B = `<script>
  export let n = 0
  export function hello() { return 'B' }
  __held.push('+B'); $.onDestroy(() => __held.push('-B'))
</script><b>B{n}</b>`
const IMPORTS = `import A from './A.mesa'\n  import B from './B.mesa'`

async function page(src, options) {
  await build(A, 'A', options)
  await build(B, 'B', options)
  return build(src, `P${n++}`, options)
}

async function show(src, props = {}) {
  const C = await page(src)
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), C, { props })
  flushSync()
  return {
    text: () => host.textContent.trim(),
    html: () => host.innerHTML,
    click(s) { host.querySelector(s).click(); flushSync() },
  }
}

describe('a component held in state', () => {
  it('a derived const swaps both ways and tears the old one down', async () => {
    const p = await show(`<script>${IMPORTS}
  let on = true
  const C = on ? A : B
</script><C/><button onclick={() => on = !on}></button>`)
    expect(p.text()).toBe('A0/0')
    p.click('button'); expect(p.text()).toBe('B0')
    p.click('button'); expect(p.text()).toBe('A0/0')
    expect(__held).toEqual(['+A', '-A', '+B', '-B', '+A'])
  })

  it('a let that is reassigned swaps', async () => {
    const p = await show(`<script>${IMPORTS}
  let C = A
</script><C/><button onclick={() => C = B}></button>`)
    p.click('button'); expect(p.text()).toBe('B0')
  })

  it('a component prop swaps when the parent sends another', async () => {
    await build(`<script>export let Icon</script><u><Icon n={7}/></u>`, 'Slotted')
    const p = await show(`<script>${IMPORTS}
  import Slotted from './Slotted.mesa'
  let on = true
</script><Slotted Icon={on ? A : B}/><button onclick={() => on = !on}></button>`)
    expect(p.text()).toBe('A7/0')
    p.click('button'); expect(p.text()).toBe('B7')
  })

  it('a prop push reaches the component and does not remount it', async () => {
    const p = await show(`<script>${IMPORTS}
  let on = true, k = 1
  const C = on ? A : B
</script><C n={k}/><button onclick={() => k++}></button><em onclick={() => on = false}></em>`)
    p.click('i'); expect(p.text()).toBe('A1/1')
    p.click('button'); expect(p.text()).toBe('A2/1')
    p.click('em'); expect(p.text()).toBe('B2')
    p.click('button'); expect(p.text()).toBe('B3')
    expect(__held).toEqual(['+A', '-A', '+B'])
  })

  it('bind:this holds the component on screen', async () => {
    const p = await show(`<script>${IMPORTS}
  let on = true, ref, said = ''
  const C = on ? A : B
</script><C bind:this={ref}/><button onclick={() => on = false}></button><em onclick={() => said = ref.hello()}>{said}</em>`)
    p.click('em'); expect(p.text()).toBe('A0/0A0')
    p.click('button'); p.click('em'); expect(p.text()).toBe('B0B')
  })

  it('an {#each} item and a {@const} swap, and siblings keep their order', async () => {
    const p = await show(`<script>${IMPORTS}
  let list = [A, B], on = true
</script>{#each list as Item}<Item/>,{/each}{#if true}{@const D = on ? A : B}<D/>{/if}<s>|</s><button onclick={() => { list = [B, A]; on = false }}></button>`)
    expect(p.text().replace(/\s/g, '')).toBe('A0/0,B0,A0/0|')
    p.click('button')
    expect(p.text().replace(/\s/g, '')).toBe('B0,A0/0,B0|')
  })

  it('inside {#if C}, going to null and back never calls null', async () => {
    const p = await show(`<script>${IMPORTS}
  let step = 0
  const entry = [{ c: A }, null, { c: B }][step]
  const C = entry?.c
</script>{#if C}<C/>{:else}none{/if}<button onclick={() => step++}></button>`)
    p.click('button'); expect(p.text()).toBe('none')
    p.click('button'); expect(p.text()).toBe('B0')
  })

  it('the server page is adopted, then swaps', async () => {
    const src = `<script>${IMPORTS}
  let on = true
  const C = on ? A : B
</script><p><C n={1}/></p><button onclick={() => on = !on}></button>`
    const server = await page(src, { target: 'server', hydratable: true })
    n--
    const dom = await page(src, { hydratable: true })
    const root = document.body.appendChild(document.createElement('div'))
    root.innerHTML = await renderToHTML(server, {}, { target: 'server', hydratable: true })
    const i = root.querySelector('i')
    expect(i.textContent).toBe('A1/0')
    hydrate(root, dom)
    expect(root.querySelector('i')).toBe(i)
    root.querySelector('button').click(); flushSync()
    expect(root.querySelector('p').textContent.trim()).toBe('B1')
    expect(root.querySelector('i')).toBe(null)
  })

  it('an imported component pays nothing', async () => {
    expect(await emit(`<script>${IMPORTS}\n  let k = 1</script><A n={k}/>`, 'Plain')).not.toContain('keyBlock')
    expect(await emit(`<script>${IMPORTS}\n  let on = 1\n  const C = on ? A : B</script><C/>`, 'Held')).toContain('keyBlock')
    expect(await emit(`<script>${IMPORTS}\n  let on = 1\n  const C = on ? A : B</script><C/>`, 'HeldT', { target: 'terminal' })).toContain('keyBlock')
  })
})
