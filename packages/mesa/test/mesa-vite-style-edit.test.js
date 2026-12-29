// @vitest-environment node
//
// `mesaVite()` hands a component's scoped rules to Vite as a virtual
// `<id>.mesa.css` module. Nothing on disk backs that module, so an edit to the
// `.mesa` invalidates the component alone and Vite keeps answering the
// stylesheet request with the css it transformed first.

import { test, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir }        from 'node:os'
import { join }          from 'node:path'
import { fileURLToPath } from 'node:url'

import { mesaVite } from '../src/compiler.js'

const RUNTIME = fileURLToPath(new URL('../src/runtime.js', import.meta.url))
const source  = (word, color) => `<p class="x">${word}</p>\n\n<style>.x { color: ${color} }</style>\n`

let dir, file, server

beforeAll(async () => {
  dir  = realpathSync(mkdtempSync(join(tmpdir(), 'mesa-audit-44-')))
  file = join(dir, 'A.mesa')
  writeFileSync(file, source('first', 'red'))

  const { createServer } = await import('vite')
  server = await createServer({
    root:       dir,
    logLevel:   'silent',
    configFile: false,
    // The test reports the save itself, through the same watcher event.
    server:       { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    resolve:      { alias: { '@frontierjs/mesa/runtime': RUNTIME } },
    plugins:      [mesaVite()],
  })
}, 30_000)

afterAll(async () => {
  await server?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

/** What a page load receives: the component, then the stylesheet it imports. */
async function load() {
  const js  = (await server.transformRequest('/A.mesa')).code
  const url = js.match(/import\s*["']([^"']+\.mesa\.css[^"']*)["']/)[1]
  const css = (await server.transformRequest(url)).code
  return { js, css }
}

/** Save the file, and wait until Vite has dropped the component it had cached. */
async function save(text) {
  const mod = await server.environments.client.moduleGraph.getModuleByUrl('/A.mesa')
  writeFileSync(file, text)
  server.watcher.emit('change', file)
  await expect.poll(() => mod.transformResult, { timeout: 5000 }).toBeNull()
}

test('an edited <style> reaches the next page load', async () => {
  const before = await load()
  expect(before.js).toContain('first')
  expect(before.css).toContain('color: red')

  await save(source('second', 'blue'))
  const after = await load()

  // Control: the markup half of the same save does arrive.
  expect(after.js).toContain('second')

  expect(after.css).toContain('color: blue')
  expect(after.css).not.toContain('color: red')
})
