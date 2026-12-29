import { describe, it, expect, afterEach } from 'vitest'
import { compile } from '../src/compiler.js'
import * as rt from '../src/runtime.js'

rt.setRenderEnvironment(true)

let live
afterEach(() => { live?.app.destroy(); live?.host.remove(); live = null })

// A masked field with its bound variable shown beside it.
async function field() {
  const ctx = await compile(
    `<script>let d = ''</script><input bind:value|mask({"99/99"})={d} /><p>{d}</p>`,
    { debug: false, css: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result
    .replace(/^import .*$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ')
  const Comp = new Function('$$runtime', code + '\nreturn __component')(rt)
  const host = document.createElement('div')
  const label = document.createComment('')
  host.appendChild(label)
  document.body.appendChild(host)
  live = { host, app: rt.mount(label, Comp, { props: {} }) }
  rt.flushSync()
  const input = host.querySelector('input')
  const state = () => ({ box: input.value, held: host.querySelector('p').textContent })
  // What a browser does on a keystroke: change the text, then fire `input`.
  const edit = text => {
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    rt.flushSync()
    return state()
  }
  return { edit }
}

describe('bind:value|mask — deleting characters', () => {
  it('control: typing writes the bound variable on each input event', async () => {
    const { edit } = await field()
    expect(edit('12')).toEqual({ box: '12', held: '12' })
    expect(edit('123')).toEqual({ box: '12/3', held: '12/3' })
    expect(edit('12/34')).toEqual({ box: '12/34', held: '12/34' })
  })

  it('a backspace writes the shorter text to the bound variable', async () => {
    const { edit } = await field()
    expect(edit('1234')).toEqual({ box: '12/34', held: '12/34' })
    expect(edit('12/3')).toEqual({ box: '12/3', held: '12/3' })
  })

  it('clearing the box empties the bound variable', async () => {
    const { edit } = await field()
    expect(edit('1234')).toEqual({ box: '12/34', held: '12/34' })
    expect(edit('')).toEqual({ box: '', held: '' })
  })
})
