// @vitest-environment node
//
// drive.test.js — what `@frontierjs/mesa/drive` answers without a browser.
//
// `findChrome` is tested with its world passed in, because the answer a caller
// SKIPS on has to be right on a machine that has none. `openChrome`'s refusals
// happen before it launches anything. Everything that launches Chrome is the
// drive at `test/browser/drive/`.

import { describe, test, expect, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openChrome, findChrome, driveTurn } from '../src/drive.js'

const world =({ have = [], files = [], env = {} } = {}) => ({
  run:    (bin) => have.includes(bin),
  exists: (p)   => files.includes(p),
  env,
})

describe('findChrome', () => {
  test('takes the first candidate on PATH', () => {
    expect(findChrome({ ...world({ have: ['chromium'] }) })).toBe('chromium')
  })

  test('takes an absolute candidate that exists', () => {
    const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    expect(findChrome({ ...world({ files: [mac] }) })).toBe(mac)
  })

  test('null when there is none — a fact about the machine, not a failure', () => {
    expect(findChrome({ ...world() })).toBe(null)
  })

  test('$FRONTIER_CHROME wins over anything installed', () => {
    const named = '/opt/chrome-131/chrome'
    expect(findChrome({ ...world({ have: ['google-chrome'], files: [named], env: { FRONTIER_CHROME: named } }) }))
      .toBe(named)
  })

  test('$FRONTIER_CHROME naming nothing is null, NOT a fallback', () => {
    // An installed google-chrome must not answer here, or a person who pinned
    // a version silently gets a different browser.
    expect(findChrome({ ...world({ have: ['google-chrome'], env: { FRONTIER_CHROME: '/gone/chrome' } }) }))
      .toBe(null)
  })

  test('$FRONTIER_CHROME may name something on PATH', () => {
    expect(findChrome({ ...world({ have: ['my-chrome'], env: { FRONTIER_CHROME: 'my-chrome' } }) }))
      .toBe('my-chrome')
  })
})

test('openChrome throws, rather than exiting, when $FRONTIER_CHROME names nothing', async () => {
  const was = process.env.FRONTIER_CHROME
  process.env.FRONTIER_CHROME = '/gone/chrome'
  try {
    await expect(openChrome()).rejects.toThrow(/\$FRONTIER_CHROME names \/gone\/chrome/)
  } finally {
    if (was === undefined) delete process.env.FRONTIER_CHROME
    else process.env.FRONTIER_CHROME = was
  }
})

test('openChrome refuses the flags it owns, before launching anything', async () => {
  await expect(openChrome({ args: ['--remote-debugging-port=9222'] })).rejects.toThrow(/--remote-debugging-port is the driver's own flag/)
  await expect(openChrome({ args: ['--user-data-dir=/tmp/x'] })).rejects.toThrow(/--user-data-dir is the driver's own flag/)
})

// A Chrome that dies at launch (a missing shared library) said why on stderr
// and exited; the wait for a DevTools port ran its full 15s regardless, longer
// than a server's idle timeout, so the caller was gone before the refusal came.
test('openChrome rejects at once, with what Chrome printed, when Chrome exits before announcing a port', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-drive-test-'))
  const fake = join(dir, 'chrome')
  writeFileSync(fake, '#!/bin/sh\necho "error while loading shared libraries: libXfixes.so.3" >&2\nexit 127\n')
  chmodSync(fake, 0o755)
  const was = process.env.FRONTIER_CHROME
  process.env.FRONTIER_CHROME = fake
  const t0 = Date.now()
  try {
    await expect(openChrome({ queue: false })).rejects.toThrow(/exited.*127[\s\S]*libXfixes\.so\.3/)
    expect(Date.now() - t0).toBeLessThan(5000)
  } finally {
    if (was === undefined) delete process.env.FRONTIER_CHROME
    else process.env.FRONTIER_CHROME = was
    rmSync(dir, { recursive: true, force: true })
  }
}, 20000)

// FJS-4303: the handle grew `hoverAt` and drive.d.ts did not, so a typed
// caller was told the method the README names does not exist.
test('drive.d.ts declares every key the openChrome handle returns', () => {
  const src = readFileSync(new URL('../src/drive.js', import.meta.url), 'utf8')
  const dts = readFileSync(new URL('../src/drive.d.ts', import.meta.url), 'utf8')
  const handle = src.match(/return \{ (cmd, send,[^}]*)\}/)[1]
    .split(',').map((k) => k.trim().split(':')[0].trim()).filter(Boolean)
  const iface = dts.match(/export interface Chrome \{([\s\S]*?)\n\}/)[1]
  const declared = new Set([...iface.matchAll(/^ {2}(\w+)\s*[(<?:]/gm)].map((m) => m[1]))
  expect(handle.filter((k) => !declared.has(k))).toEqual([])
})

// The turn is another PROCESS's to hold, so each row starts one.
describe.skipIf(!findChrome({ candidates: ['flock'], env: {} }))('driveTurn', () => {
  const DRIVE = new URL('../src/drive.js', import.meta.url).href
  const hold = (file) => new Promise((resolve) => {
    const env = { ...process.env }
    delete env.FRONTIER_DRIVE_TURN
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      `import { driveTurn } from '${DRIVE}'; await driveTurn({ file: '${file}' }); console.log('held'); setInterval(() => {}, 1000)`],
      { env, stdio: ['ignore', 'pipe', 'inherit'] })
    child.stdout.once('data', () => resolve(child))
  })
  const inDir = async (fn) => {
    const dir = mkdtempSync(join(tmpdir(), 'drive-turn-'))
    vi.stubEnv('FRONTIER_DRIVE_TURN', undefined)
    try { await fn(join(dir, 'drive.lock')) }
    finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) }
  }

  test('waits for the process holding it, and a SIGKILL gives it up', () => inDir(async (file) => {
    writeFileSync(file, '')
    const other = await hold(file)
    let mine = null
    const waiting = driveTurn({ file }).then((give) => { mine = give })
    await new Promise((r) => setTimeout(r, 500))
    expect(mine).toBe(null)
    other.kill('SIGKILL')
    await waiting
    mine()
  }), 15000)

  test('one process takes it twice without waiting on itself, and tells its children', () => inDir(async (file) => {
    writeFileSync(file, '')
    const [a, b] = await Promise.all([driveTurn({ file }), driveTurn({ file })])
    expect(process.env.FRONTIER_DRIVE_TURN).toBe(String(process.pid))
    a(); a()
    expect(process.env.FRONTIER_DRIVE_TURN).toBeDefined()
    b()
    expect(process.env.FRONTIER_DRIVE_TURN).toBeUndefined()
  }), 15000)

  test('goes ahead once maxMs is spent', () => inDir(async (file) => {
    writeFileSync(file, '')
    const other = await hold(file)
    try { (await driveTurn({ file, maxMs: 1000 }))() }
    finally { other.kill('SIGKILL') }
  }), 15000)

  test('with no lock file nothing queues and none is made', () => inDir(async (file) => {
    (await driveTurn({ file }))()
    expect(() => readFileSync(file)).toThrow(/ENOENT/)
  }))
})
