/**
 * A key that leaves a spread, or whose value turns null, is removed.
 *
 * `spreadAttributes` wrote `el[k] = null` for every key with a DOM setter, and
 * a string-typed property stringifies null: the element ended up with
 * title="null" id="null" lang="null".
 */
import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

async function mount(src) {
  const js = (await compile(src, { debug: false, css: false })).result
  const code = js
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .trim()
    .replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  const component = new Function('$$runtime', code)(runtime)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createComment('')
  host.appendChild(anchor)
  component(anchor, {}, null)
  runtime.flushSync()
  return host
}

const spread = (next) =>
  `<script>\n  let a = { title: 't', id: 'q', lang: 'x', 'data-a': '1' }\n</script>\n` +
  `<p {...a}>x</p><button onclick={() => (a = ${next})}>go</button>`

const attrs = (el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value]))

async function after(next) {
  const host = await mount(spread(next))
  const p = host.querySelector('p')
  expect(attrs(p)).toEqual({ title: 't', id: 'q', lang: 'x', 'data-a': '1' })
  host.querySelector('button').__click()
  runtime.flushSync()
  const out = attrs(p)
  host.remove()
  return out
}

describe('a spread key with no value left', () => {
  it('control: changed values are written, and a key with no DOM property is removed', async () => {
    expect(await after(`{ title: 't2', id: 'q2', lang: 'y' }`))
      .toEqual({ title: 't2', id: 'q2', lang: 'y' })
  })

  it('a key that leaves the spread is removed, not written as "null"', async () => {
    expect(await after(`{}`)).toEqual({})
  })

  it('a key whose value turns null is removed, not written as "null"', async () => {
    expect(await after(`{ title: null, id: null, lang: null }`)).toEqual({})
  })
})
