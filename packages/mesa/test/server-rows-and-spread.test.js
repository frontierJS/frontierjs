/**
 * What the server writes and the client adopts: an `{#each}` row's id when its
 * key has no text of its own, and a spread key that holds `undefined`
 * (FJS-5111).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { mount, hydrate, flushSync } from '../src/runtime.js'
import { renderToParts } from '../src/render.js'

const DIR = process.cwd()
let n = 0
const made = []
afterEach(() => {
  document.body.innerHTML = ''
  for (const file of made.splice(0)) unlinkSync(file)
})

async function build(source, options, children = {}) {
  const { result } = await compile(source, { filename: '/x/Rows.mesa', css: false, dev: false, warning() {}, ...options })
  let code = result
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'${path.join(DIR, 'src/runtime-server.js')}'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`)
  for (const [name, child] of Object.entries(children)) {
    code = code.replace(new RegExp(`(['"])\\./${name}\\.mesa\\1`, 'g'), `'${(await build(child, options)).file}'`)
  }
  const file = path.join(DIR, `_rows_${process.pid}_${n++}.mjs`)
  writeFileSync(file, code)
  made.push(file)
  return { file, Component: (await import('file://' + file)).default }
}

describe('rows whose keys read alike', () => {
  it.each([
    ['objects', "[{t:'x'},{t:'y'},{t:'z'}]", 'it'],
    ["1 and '1'", "[{t:'x',k:1},{t:'y',k:'1'},{t:'z',k:2}]", 'it.k'],
    ['a repeated key', "[{t:'x',k:'a'},{t:'y',k:'a'},{t:'z',k:'b'}]", 'it.k'],
    ['keys apart', "[{t:'x',k:'a'},{t:'y',k:'b'},{t:'z',k:'c'}]", 'it.k'],
  ])('%s', async (_, items, key) => {
    const source = `<script>let n=1; let items=${items}</script><button onclick={() => n++}>g</button>{#each items as it (${key})}<i>{it.t}{n}</i>{/each}`
    const server = await build(source, { target: 'server', hydratable: true })
    const client = await build(source, { hydratable: true })
    const { html } = await renderToParts(server.Component, {}, { target: 'server', hydratable: true })
    const ids = html.match(/<!--r [^>]*-->/g)
    expect(new Set(ids).size).toBe(3)

    const root = document.body.appendChild(document.createElement('div'))
    root.innerHTML = html
    const served = [...root.querySelectorAll('i')]
    hydrate(root, client.Component)
    root.querySelector('button').click()
    flushSync()
    const now = [...root.querySelectorAll('i')]
    expect(now.map((i) => i.textContent)).toEqual(['x2', 'y2', 'z2'])
    expect(now.every((i, at) => i === served[at])).toBe(true)
  })
})

it('a spread key holding undefined leaves what is written before it, on both sides', async () => {
  const source = '<script>import B from "./B.mesa"; let t</script><B type={t} style={t}/><p title="st" id="k" {...{title:undefined,id:undefined,lang:null}} >x</p>'
  const children = { B: '<button type="button" style="color:red" {...$attributes}>x</button>' }
  const server = await build(source, { target: 'server' }, children)
  const { html } = await renderToParts(server.Component, {}, { target: 'server' })
  const client = await build(source, {}, children)
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), client.Component, { props: {} })
  flushSync()
  const served = document.createElement('div')
  served.innerHTML = html
  for (const root of [served, host]) {
    expect(root.querySelector('button').getAttribute('type')).toBe('button')
    expect(root.querySelector('button').getAttribute('style')).toContain('red')
    expect(root.querySelector('p').getAttribute('title')).toBe('st')
    expect(root.querySelector('p').id).toBe('k')
  }
})
