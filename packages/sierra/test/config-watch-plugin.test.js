/**
 * test/config-watch-plugin.test.js — an edit to sierra.config.js under the
 * command a scaffolded app runs: `bun --bun vite --configLoader native`.
 *
 * A child process, since vitest runs under node, where Vite finds the config's
 * imports itself and the defect does not exist. What is asserted is the config
 * the server SERVES: bun can restart it and hand back the module it had cached.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')
const TMP = join(PKG, 'test/tmp-config-watch')

let child
let origin
let out = ''

const write = (file, text) => writeFile(join(TMP, file), text, 'utf8')

const freePort = () => new Promise((done) => {
  const probe = createServer().listen(0, () => {
    const { port } = probe.address()
    probe.close(() => done(port))
  })
})

async function served() {
  try {
    const boot = await (await fetch(`${origin}/@id/__x00__virtual:sierra/boot`)).text()
    return boot.match(/"publicRoutes":\[.*?\]/)?.[0] ?? boot.slice(0, 300)
  } catch (err) { return err.message }
}

const serves = (text) => expect.poll(served, { timeout: 8000, interval: 100 }).toContain(text)

beforeAll(async () => {
  const port = await freePort()
  origin = `http://localhost:${port}`
  await rm(TMP, { recursive: true, force: true })
  await mkdir(join(TMP, 'src/routes'), { recursive: true })
  await mkdir(join(TMP, 'config'), { recursive: true })
  await write('index.html', '<!doctype html><div id="app"></div>')
  await write('src/routes/index.mesa', '<p>home</p>\n')
  await write('config/routes-open.js', "export const open = ['/first']\n")
  await write('config/sierra.config.js',
    "import { open } from './routes-open.js'\n" +
    "export default { target: 'spa', schema: false, junction: { url: '/', auth: { publicRoutes: open } } }\n")
  await write('config/vite.config.js',
    "import { createSierraViteConfig } from '@frontierjs/sierra/build'\n" +
    "import sierraConfig from './sierra.config.js'\n" +
    'const sierra = createSierraViteConfig(sierraConfig)\n' +
    `export default { ...sierra, root: ${JSON.stringify(TMP)}, server: { ...sierra.server, port: ${port} } }\n`)

  child = spawn('bun', ['--bun', join(PKG, 'node_modules/vite/bin/vite.js'), '-c', 'config/vite.config.js', '--configLoader', 'native'],
    { cwd: TMP, env: { ...process.env, FLI_DEV: '1' } })
  child.stdout.on('data', (d) => { out += d })
  child.stderr.on('data', (d) => { out += d })
})

afterAll(async () => {
  child?.kill()
  await rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

describe('a config edit under bun', () => {
  test('sierra.config.js is served without a restart by hand, and the log says so', async () => {
    await serves('/first')
    await write('config/sierra.config.js',
      "import { open } from './routes-open.js'\n" +
      "export default { target: 'spa', schema: false, junction: { url: '/', auth: { publicRoutes: [...open, '/second'] } } }\n")
    await serves('/second')
    expect(out).toContain('sierra.config.js changed, restarting server')
    // Vite logs this through the NEW server's logger, which never prints URLs.
    await expect.poll(() => out).toContain('server restarted')
  }, 30_000)

  test('so is a file it imports, after a save that did not parse', async () => {
    await write('config/routes-open.js', 'export const open = [\n')
    await expect.poll(() => out, { timeout: 8000 }).toContain('server restart failed')
    await write('config/routes-open.js', "export const open = ['/third']\n")
    await serves('/third')
  }, 30_000)
})
