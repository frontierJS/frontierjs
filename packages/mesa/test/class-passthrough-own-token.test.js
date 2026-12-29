/**
 * `{class}` merges the parent's class into the element's own. When the parent
 * passes a token the element already carries, a later change of the parent's
 * class must take back only the parent's copy, never the element's own class
 * (VISION 10.8, RULE 32).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileSource } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

const RUNTIME = pathToFileURL(path.resolve(process.cwd(), 'src/runtime.js')).href
let dir

beforeEach(() => { dir = mkdtempSync(path.join(process.cwd(), '_tmp_audit-40_')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }); document.body.innerHTML = '' })

async function write(name, src) {
  const { result } = await compileSource(src, { filename: `/${name}.mesa`, dev: false })
  const file = path.join(dir, `${name}.mjs`)
  writeFileSync(file, result
    .replace(/(['"])@frontierjs\/mesa\/runtime\1/g, `'${RUNTIME}'`)
    .replace(/\.mesa(['"])/g, '.mjs$1'))
  return file
}

/** The child's own class list, before and after the parent moves `from` -> `to`. */
async function classes(child, from, to) {
  await write('C', child)
  const file = await write('P', `<script>
  import C from './C.mesa'
  let c = '${from}'
</script>
<C class={c} /><button onclick={() => c = '${to}'}>go</button>`)
  const { default: P } = await import(/* @vite-ignore */ pathToFileURL(file).href)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createElement('span')
  host.appendChild(anchor)
  mount(anchor, P, { props: {} })
  flushSync()
  // The scope hash is an implementation detail of the child, so it is left out.
  const read = () => [...host.querySelector('b').classList].filter((c) => !/^m[0-9a-z]{9,}$/.test(c)).sort().join(' ')
  const before = read()
  host.querySelector('button').click()
  flushSync()
  return { before, after: read() }
}

describe('{class} given a token the element already has', () => {
  it('control: a token only the parent passed is swapped, the own class stays', async () => {
    expect(await classes('<b class="btn" {class}>x</b>', 'big', 'wide'))
      .toEqual({ before: 'big btn', after: 'btn wide' })
  })

  it('keeps the static class of the element', async () => {
    expect(await classes('<b class="btn" {class}>x</b>', 'btn', 'wide'))
      .toEqual({ before: 'btn', after: 'btn wide' })
  })

  it('keeps the class another dynamic class on the element put there', async () => {
    expect(await classes(`<script>export let size = 'lg'</script><b class={size} {class}>x</b>`, 'lg', 'wide'))
      .toEqual({ before: 'lg', after: 'lg wide' })
  })

  it('keeps the class a class: directive holds on', async () => {
    expect(await classes(`<script>export let on = true</script><b class="btn" class:active={on} {class}>x</b>`, 'active', 'wide'))
      .toEqual({ before: 'active btn', after: 'active btn wide' })
  })
})
