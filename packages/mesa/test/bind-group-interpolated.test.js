// `bind:group` on an input whose `value` holds an interpolation: the value put
// into the group must be the one the element carries, not the template source.
import { describe, it, expect, afterEach } from 'vitest'
import { compile } from '../src/compiler.js'
import * as rt from '../src/runtime.js'

rt.setRenderEnvironment(true)

const live = []
afterEach(() => { for (const { app, host } of live.splice(0)) { app.destroy(); host.remove() } })

async function run(src) {
  const ctx = await compile(src, { debug: false, css: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result
    .replace(/^import .*$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  const component = new Function('$$runtime', code)(rt)
  const host = document.createElement('div')
  const anchor = document.createComment('')
  host.appendChild(anchor)
  document.body.appendChild(host)
  live.push({ app: rt.mount(anchor, component, { props: {} }), host })
  rt.flushSync()
  return host
}

function tick(input) {
  input.checked = !input.checked
  input.dispatchEvent(new Event('change', { bubbles: true }))
  rt.flushSync()
}

const page = (value) =>
  `<script>let g = []; let id = 3</script>` +
  `<input type="checkbox" bind:group={g} value=${value}><p>{g.join(',')}</p>`

describe('bind:group with an interpolated value', () => {
  it.each([
    ['a plain string', '"item-3"'],
    ['an expression', '{`item-${id}`}'],
  ])('control: %s value adds item-3', async (_, value) => {
    const host = await run(page(value))
    tick(host.querySelector('input'))
    expect(host.querySelector('p').textContent).toBe('item-3')
  })

  it('value="item-{id}" adds item-3, the value the input carries', async () => {
    const host = await run(page('"item-{id}"'))
    const input = host.querySelector('input')
    expect(input.getAttribute('value')).toBe('item-3')
    tick(input)
    expect(host.querySelector('p').textContent).toBe('item-3')
  })

  it('in an {#each}, ticking one box leaves the others alone', async () => {
    const host = await run(
      `<script>let g = []; let ids = [1, 2]</script>` +
      `{#each ids as id}<input type="checkbox" bind:group={g} value="item-{id}">{/each}<p>{g.join(',')}</p>`)
    const [a, b] = host.querySelectorAll('input')
    tick(a)
    expect([a.checked, b.checked]).toEqual([true, false])
    expect(host.querySelector('p').textContent).toBe('item-1')
  })
})
