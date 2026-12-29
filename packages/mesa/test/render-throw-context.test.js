/**
 * @vitest-environment node
 *
 * RULE 19: `$context` is instance-scoped to its render call. A page that throws
 * mid-render must leave nothing behind for the next page to read.
 */
import { describe, it, expect } from 'vitest'
import { tmpdir } from 'node:os'
import { renderComponent } from '../src/render-component.js'

const PAGE = `<script>\n  const theme = $context.theme\n</script>\n<b>[{theme}]</b>\n`
const provider = (rest) => `<script>\n  export let p = {}\n  $context.theme = 'leaked'\n  ${rest}\n</script>\n<i>{x}</i>\n`

const render = async (name, src, compileOptions) =>
  (await renderComponent(src, { cwd: tmpdir(), filename: `${tmpdir()}/${name}.mesa`, compileOptions })).html

const PATHS = [['string mode (the default)', {}], ['DOM path', { target: undefined }]]

// First, and for both paths: the stacks are module-global, so a failing case
// below would otherwise fail these too.
describe('control: a page that renders leaves no $context for the next page', () => {
  it.each(PATHS)('%s', async (_, opts) => {
    expect(await render('Page', PAGE, opts)).toContain('<b>[]</b>')
    expect(await render('Fine', provider('const x = p.boom'), opts)).toContain('<i></i>')
    expect(await render('Page', PAGE, opts)).toContain('<b>[]</b>')
  })
})

describe('a page that throws leaves no $context for the next page', () => {
  it.each(PATHS)('%s', async (_, opts) => {
    await expect(render('Broken', provider('const x = p.boom.bang'), opts)).rejects.toThrow(/bang/)
    expect(await render('Page', PAGE, opts)).toContain('<b>[]</b>')
  })
})
