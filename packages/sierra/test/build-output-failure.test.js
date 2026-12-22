/**
 * test/build-output-failure.test.js — a build that fails while emitting
 *
 * Rolldown closes the bundle after a failed generate or write too, and calls
 * neither `buildEnd(error)` nor `renderError` on the way. The postbuild plugin
 * prerendered over output that was never written, and the check that then
 * failed was the only error printed (`FJS-4774`).
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { cp, mkdir, rm } from 'fs/promises'
import { existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { build } from 'vite'

import { createSierraViteConfig } from '../src/build/index.js'
import sierraConfig from './fixtures/island-site/config/sierra.config.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SOURCE = join(__dirname, 'fixtures/island-site')
const TMP    = join(__dirname, 'tmp-build-output-failure')
const PAGE   = join(TMP, 'dist/client/plain/index.html')

beforeAll(async () => {
  await rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  await mkdir(TMP, { recursive: true })
  for (const entry of ['src', 'config', 'index.html']) {
    await cp(join(SOURCE, entry), join(TMP, entry), { recursive: true })
  }
}, 120_000)

afterAll(async () => {
  await rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** Build with one app plugin that throws in `hook`, beside a post-build check that throws too. */
function buildBrokenIn(hook) {
  const plugins = [{
    name: 'app:broken',
    [hook]() { throw new Error(`the real error, in ${hook}`) },
    closeBundle() { throw new Error('a post-build check that never should have run') },
  }]
  return build({
    ...createSierraViteConfig({ ...sierraConfig, plugins }),
    root: TMP,
    logLevel: 'silent',
  })
}

describe('a static build that fails while emitting', () => {
  test.each(['renderChunk', 'generateBundle', 'writeBundle'])(
    'a throw in %s is the error reported, and nothing is prerendered',
    async (hook) => {
      await rm(join(TMP, 'dist'), { recursive: true, force: true })
      await expect(buildBrokenIn(hook)).rejects.toThrow(`the real error, in ${hook}`)
      expect(existsSync(PAGE)).toBe(false)
    },
    180_000,
  )
})
