/**
 * In a `.md` file a `{…}` that is not a bare path is literal prose (RULE 63),
 * and a body is content, never code. A `$` in front of the brace changed that on
 * the client: `${a + b}` was written open into the template literal the module
 * hands `$$runtime.template`, so the prose ran as JavaScript on import. The
 * server's string mode escapes it, so its output is the control.
 */
import { afterEach, describe, expect, it } from 'vitest'
import * as runtime from '../src/runtime.js'
import { compileMd } from '../src/compiler-md.js'
import { renderComponent } from '../src/render-component.js'

/** Compile for the client, evaluate the module, mount it, answer its HTML. */
async function mountMd(body) {
  const ctx = await compileMd(body, { filename: 'Page.md', css: false, debug: false })
  expect(ctx.analysis?.errors ?? []).toEqual([])
  const js = ctx.result
    .replace(/^import \* as \$\$runtime from .*$/m, '')
    .replace(/^export const /gm, 'const ')
    .replace('export default function', 'return function')
  const Page = new Function('$$runtime', js)(runtime)
  const host = document.createElement('div')
  const anchor = document.createComment('')
  host.appendChild(anchor)
  const instance = runtime.mount(anchor, Page, { props: {} })
  runtime.flushSync()
  const text = host.textContent
  instance.destroy()
  return text
}

afterEach(() => { delete globalThis.__proseRan })

describe('`${…}` in Markdown prose is text on the client', () => {
  it('control: the same prose without the `$` mounts as written', async () => {
    expect(await mountMd('Total {a + b} x\n')).toBe('Total {a + b} x')
    expect(await mountMd('---\ntitle: Ada\n---\n\nCosts $5 for {title}\n')).toBe('Costs $5 for Ada')
  })

  it('control: the server renders it as written', async () => {
    const md = async (body) => (await renderComponent(body, { filename: 'Page.md', target: 'html' })).html
    expect(await md('Total ${1, 2, 3} x\n')).toContain('Total ${1, 2, 3} x')
    expect(await md('---\ntitle: Ada\n---\n\nTotal ${1, 2} for {title}\n')).toContain('Total ${1, 2} for Ada')
  })

  it('is never executed', async () => {
    const text = await mountMd('Total ${globalThis.__proseRan = 1} x\n')
    expect(globalThis.__proseRan).toBeUndefined()
    expect(text).toBe('Total ${globalThis.__proseRan = 1} x')
  })

  it.each([
    'Total ${a + b} x',
    'Total ${1, 2, 3} x',
    'Pass ${{ github.ref }} to the job',
    'Set ${PORT:-3000} first',
  ])('mounts as written: %s', async (line) => {
    expect(await mountMd(line + '\n')).toBe(line)
  })

  it('beside a real {path} it is still text', async () => {
    expect(await mountMd('---\ntitle: Ada\n---\n\nTotal ${1, 2} for {title}\n')).toBe('Total ${1, 2} for Ada')
  })
})
