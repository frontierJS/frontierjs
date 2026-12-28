// oneSierraPlugin and mesaPlugin over a Sierra and a Mesa INSTALLED in an app's
// node_modules, on a real dev server. Vite stamps `?v=…` on a file there, so an import the plugin answers with
// a bare path is a second instance of the router: the outlet watches a `page`
// nobody writes and every page is blank, with no error. A second Mesa runtime is
// quieter: a `persisted()` value is saved and the page never redraws. The workspace
// links both from outside node_modules, where no file is stamped, so nothing else
// sees it.

import { afterAll, beforeAll, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'vite'

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let app, sierra, mesa, server

const linkAll = (from, to, skip) => {
  mkdirSync(to, { recursive: true })
  for (const f of readdirSync(from)) if (f !== skip) symlinkSync(realpathSync(join(from, f)), join(to, f))
}

beforeAll(async () => {
  app = realpathSync(mkdtempSync(join(tmpdir(), 'one-sierra-')))
  sierra = join(app, 'node_modules/@frontierjs/sierra')
  mkdirSync(sierra, { recursive: true })
  for (const f of ['src', 'package.json']) cpSync(join(PKG, f), join(sierra, f), { recursive: true })
  mesa = join(app, 'node_modules/@frontierjs/mesa')
  mkdirSync(mesa, { recursive: true })
  const mesaPkg = join(PKG, '../mesa')
  for (const f of ['src', 'mesa-vite', 'package.json']) cpSync(join(mesaPkg, f), join(mesa, f), { recursive: true })
  symlinkSync(join(mesaPkg, 'node_modules'), join(mesa, 'node_modules'))
  // What the copy's own modules import. Not Mesa: findMesaFile asks Sierra's
  // node_modules first, and the workspace's Mesa there is a linked one.
  linkAll(join(PKG, 'node_modules'), join(sierra, 'node_modules'), '@frontierjs')
  linkAll(join(PKG, 'node_modules/@frontierjs'), join(sierra, 'node_modules/@frontierjs'), 'mesa')
  writeFileSync(join(app, 'package.json'), '{ "type": "module" }')
  writeFileSync(join(app, 'main.js'), '')
  const own = (file) => import(/* @vite-ignore */ pathToFileURL(join(sierra, file)).href)
  const { oneSierraPlugin } = await own('src/virtual/virtual-sierra.js')
  const { mesaPlugin } = await own('src/build/mesa-plugin.js')
  server = await createServer({
    root: app, configFile: false, logLevel: 'silent', server: { port: 0, ws: false }, plugins: [oneSierraPlugin(), mesaPlugin()],
  })
  // The stamp comes from the dependency optimizer, which starts with the listener.
  await server.listen()
})
afterAll(async () => { await server?.close(); rmSync(app, { recursive: true, force: true }) })

const idOf = async (spec, importer) => (await server.pluginContainer.resolveId(spec, importer))?.id

it('the app and Sierra\'s own modules reach one router and one session', async () => {
  for (const [spec, own, from] of [
    ['@frontierjs/sierra/router/internals', './internals.js', 'src/router/index.js'],
    ['@frontierjs/sierra/resource', './index.js', 'src/resource/SupportBanner.mesa'],
  ]) {
    const inside = await idOf(own, join(sierra, from))
    expect(inside, 'the file is stamped, or this proves nothing').toMatch(/\?v=/)
    expect(await idOf(spec, join(app, 'main.js'))).toBe(inside)
  }
})

it('an import from another package is this Sierra too, and a query is kept', async () => {
  expect(await idOf('@frontierjs/sierra/router', join(app, 'main.js'))).toContain(join(sierra, 'src/router/entry.js'))
  expect(await idOf('@frontierjs/sierra/router?raw', join(app, 'main.js'))).toMatch(/[?&]raw/)
})

it('a compiled component and Mesa\'s own modules reach one runtime', async () => {
  const inside = await idOf('../runtime.js', join(mesa, 'src/browser/persisted.js'))
  expect(inside, 'the file is stamped, or this proves nothing').toMatch(/\?v=/)
  expect(await idOf('@frontierjs/mesa/runtime', join(app, 'main.js'))).toBe(inside)
})
