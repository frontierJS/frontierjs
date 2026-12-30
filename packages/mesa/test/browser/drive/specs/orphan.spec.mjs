/*
 * orphan — a launcher with two copies of drive.js still dies on a signal, and a
 * SIGKILLed one has its Chrome on a kept profile reaped by the next launch.
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { holderPattern } from '../../../../src/drive.js'

export const name = 'orphan — two copies die on SIGTERM; a kept profile is let go'

const DRIVE = new URL('../../../../src/drive.js', import.meta.url).href

const holders = (profile) => spawnSync('pgrep', ['-f', holderPattern(profile)]).status === 0

function launcher(code) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${code}; setInterval(() => {}, 1000); console.log('READY')`],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  const done = new Promise((r) => child.once('exit', (c, sig) => r(sig ?? c)))
  const ready = new Promise((r) => child.stdout.once('data', r))
  return { child, done, ready }
}

export async function run(t) {
  const two = launcher(`const a = await import('${DRIVE}'); const b = await import('${DRIVE}?2');
    await a.openChrome({ queue: false }); await b.openChrome({ queue: false })`)
  await two.ready
  two.child.kill('SIGTERM')
  const left = await Promise.race([two.done, new Promise((r) => setTimeout(() => r('alive'), 10000))])
  if (left === 'alive') two.child.kill('SIGKILL')
  t.is(left, 143, 'two copies still die on SIGTERM')

  const kept = mkdtempSync(join(tmpdir(), 'mesa-kept-'))
  const orphan = launcher(`const a = await import('${DRIVE}'); await a.openChrome({ queue: false, profile: '${kept}' })`)
  await orphan.ready
  orphan.child.kill('SIGKILL')
  await orphan.done
  t.ok(holders(kept), 'the orphaned browser holds the kept profile')
  const b = await t.openChrome()
  await b.close()
  t.ok(!holders(kept), 'and the next launch kills it')
  rmSync(kept, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}
