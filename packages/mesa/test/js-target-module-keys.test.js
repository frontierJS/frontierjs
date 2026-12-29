// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { renderComponent } from '../src/render-component.js'

let dir
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'mesa-js-target-'))
  for (const [file, src] of [
    ['a/Card.mesa',  `<p>card from a</p>`],
    ['b/Card.mesa',  `<p>card from b</p>`],
    ['b/Other.mesa', `<p>other from b</p>`],
  ]) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true })
    await writeFile(path.join(dir, file), src)
  }
})
afterAll(() => rm(dir, { recursive: true, force: true }))

const page = (second) =>
  `<script>import A from './a/Card.mesa'; import B from '${second}'</script><main>page<A /><B /></main>`

describe("renderComponent target: 'js' — one module per file", () => {
  it('control: children with different file names are both in the map', async () => {
    const { modules, entry } = await renderComponent(page('./b/Other.mesa'), { cwd: dir, filename: 'Page.mesa', target: 'js' })
    const js = [...modules.values()].join('\n')
    expect(modules.size).toBe(3)
    expect(modules.get(entry)).toContain('<main>')
    expect(js).toContain('card from a')
    expect(js).toContain('other from b')
  })

  it('two children that share a file name are both in the map', async () => {
    const { modules } = await renderComponent(page('./b/Card.mesa'), { cwd: dir, filename: 'Page.mesa', target: 'js' })
    const js = [...modules.values()].join('\n')
    expect(js.match(/card from \w/g).sort()).toEqual(['card from a', 'card from b'])
    expect(modules.size).toBe(3)
  })

  it('a child named like the root does not replace the root module', async () => {
    const { modules, entry } = await renderComponent(
      `<script>import A from './a/Card.mesa'</script><main>root<A /></main>`,
      { cwd: dir, filename: 'Card.mesa', target: 'js' })
    expect(modules.get(entry).match(/<main>|card from \w/g)).toEqual(['<main>'])
    expect(modules.size).toBe(2)
  })
})
