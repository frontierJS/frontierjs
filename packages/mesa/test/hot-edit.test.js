// @vitest-environment happy-dom
/**
 * What an edit in dev does to things outside the edited component: the names
 * its `<script module>` exports, and the stylesheet it had already placed.
 * `test/browser/vite/specs/hmr.spec.mjs` drives both through a real server.
 */
import { describe, it, expect } from 'vitest'
import { parse } from 'acorn'
import { compileSource } from '../src/compiler.js'
import { injectHMR } from '../mesa-vite/hmr.js'
import { addStyles, hotStyles } from '../src/runtime.js'

async function served(src) {
  const { result } = await compileSource(src, { filename: '/app/C.mesa', css: true, dev: true, sourceMarks: true })
  const js = injectHMR(result, '/app/C.mesa', '/app', '/@client')
  parse(js, { ecmaVersion: 'latest', sourceType: 'module' })
  return js
}
const exportsKey = async (src) => (await served(src)).match(/__exports = '(\w*)'/)[1]

describe('an edit to what <script module> exports', () => {
  const src = (k, text = 'x', local = 1) =>
    `<script>\nlet n = ${local}\n</script>\n<script module>\nexport const K = ${k}\n</script>\n<pre>${text}\nexport {n}</pre>`

  it('changes the key an importer is re-run on', async () => {
    expect(await exportsKey(src(1))).not.toBe(await exportsKey(src(2)))
  })

  it('and an edit to the markup or the instance script does not', async () => {
    const key = await exportsKey(src(1))
    expect(key).not.toBe('')
    expect(await exportsKey(src(1, 'a longer text'))).toBe(key)
    expect(await exportsKey(src(1, 'x', 22222))).toBe(key)
  })

  it('has no key in a module that exports only its component', async () => {
    expect(await exportsKey('<script module>\nconst K = 1\n</script>\n<i>{K}</i>')).toBe('')
  })
})

describe('an edit to a <style>', () => {
  const sheets = () => document.adoptedStyleSheets.map((s) => s.__mesaId)

  it('takes the sheet it replaces off the page, and a revert puts it back', () => {
    const place = (id) => { hotStyles('/A.mesa', id); addStyles(id, 'h1 { color: red }') }
    place('mone')
    place('mtwo')
    expect(sheets()).toEqual(['mtwo'])
    place('mone')
    expect(sheets()).toEqual(['mone'])
  })

  it('keeps a sheet another component places too', () => {
    hotStyles('/B.mesa', 'mshared')
    hotStyles('/C.mesa', 'mshared')
    addStyles('mshared', 'h2 { color: red }')
    hotStyles('/B.mesa', 'mown')
    expect(sheets()).toContain('mshared')
    hotStyles('/C.mesa', '')
    expect(sheets()).not.toContain('mshared')
  })

  it('the served module names the sheet it places', async () => {
    const js = await served('<h1>t</h1><style>:global(h1) { color: red }</style>')
    expect(js).toContain(`$$runtime.hotStyles('/C.mesa', '${js.match(/addStyles\('([^']+)'/)[1]}')`)
  })
})
