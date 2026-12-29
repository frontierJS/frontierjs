/**
 * String-mode SSR: an `{#await}` branch that throws while an EARLIER `{#await}`
 * is still pending must reject `renderToHTML`, as it does in the other order,
 * and must not escape as an unhandled rejection, which ends a Node process.
 *
 * Each render runs in a child process: whether the process survives is the
 * question, and vitest's own unhandledRejection listener would hide the answer.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import path from 'node:path'
import { compile } from '../src/compiler.js'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const src = (f) => pathToFileURL(path.join(PKG, 'src', f)).href

const PAGE = `<script>
  export let a
  export let b
</script>
{#await a}<i>wait</i>{:then v}<p>{v.name}</p>{/await}
{#await b}<i>wait</i>{:then v}<p>{v.name}</p>{/await}`

// The second branch holds an {#await} of its own.
const NESTED = `<script>
  export let a
  export let b
  export let c
</script>
{#await a}<i>wait</i>{:then v}<p>{v.name}</p>{/await}
{#await b}<i>wait</i>{:then v}<p>{v.name}</p>{#await c}<i>wait</i>{:then w}<p>{w.name}</p>{/await}{/await}`

let dir
beforeAll(async () => {
  dir = mkdtempSync(path.join(PKG, '_tmp_audit-42_'))
  for (const [name, source] of [['page', PAGE], ['nested', NESTED]]) {
    const { result } = await compile(source, { target: 'server', filename: 'Page.mesa', dev: false, css: false, warning: () => {} })
    writeFileSync(path.join(dir, name + '.mjs'), result
      .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'${src('runtime-server.js')}'`)
      .replace(/'@frontierjs\/mesa\/runtime'/g, `'${src('runtime.js')}'`))
  }
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Render in a child; `props` is source text, `after(ms, value)` a promise. */
function render(name, props) {
  const file = path.join(dir, 'run.mjs')
  writeFileSync(file, `
import { renderToHTML } from '${src('render.js')}'
import Page from './${name}.mjs'
const after = (ms, v) => new Promise((r) => setTimeout(r, ms, v))
let said
try { said = 'HTML ' + await renderToHTML(Page, ${props}, { target: 'server', label: 'Page' }) }
catch (e) { said = 'REJECTED ' + e.message.split('\\n')[0] }
await after(150)
console.log(said + ' | ALIVE')
`)
  const r = spawnSync(process.execPath, [file], { cwd: dir, encoding: 'utf8', timeout: 15000 })
  return { code: r.status, stdout: r.stdout.trim(), stderr: r.stderr }
}

const FAILED = /^REJECTED \[Mesa renderToHTML\] Component threw during render in Page: .*name.* \| ALIVE$/

describe('string-mode SSR: a throwing {#await} branch behind a pending one', () => {
  it('control: both settle, the later block first, and the page is written', () => {
    const r = render('page', `{ a: after(50, { name: 'A' }), b: after(1, { name: 'B' }) }`)
    expect(r.stdout, r.stderr).toMatch(/^HTML <p>A<\/p>\s*<p>B<\/p> \| ALIVE$/)
    expect(r.code).toBe(0)
  })

  it('control: the throwing block settles last, and the render rejects', () => {
    const r = render('page', `{ a: after(1, { name: 'A' }), b: after(50, null) }`)
    expect(r.stdout, r.stderr).toMatch(FAILED)
    expect(r.code).toBe(0)
  })

  it('the throwing block settles first: the render rejects and the process lives', () => {
    const r = render('page', `{ a: after(50, { name: 'A' }), b: after(1, null) }`)
    expect(r.stdout, r.stderr).toMatch(FAILED)
    expect(r.code).toBe(0)
  })

  it('so does an {#await} inside the later branch', () => {
    const r = render('nested', `{ a: after(80, { name: 'A' }), b: after(1, { name: 'B' }), c: after(20, null) }`)
    expect(r.stdout, r.stderr).toMatch(FAILED)
    expect(r.code).toBe(0)
  })

  it('and one that throws after the render has already failed', () => {
    const r = render('page', `{ a: after(1, null), b: after(50, null) }`)
    expect(r.stdout, r.stderr).toMatch(FAILED)
    expect(r.code).toBe(0)
  })
})
