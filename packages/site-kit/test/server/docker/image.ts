// test/server/docker/image.ts — the stand-in images these tests run. Each is
// built over the real one, which takes a network the first time. Without a
// docker daemon the files say so and skip, unless FRONTIER_CI_REQUIRE_DOCKER.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boxImage } from '../../../server/docker/image.ts'

export const FIXTURES = join(import.meta.dirname, 'fixtures')

const docker = (...argv: string[]) => spawnSync('docker', argv, { encoding: 'utf8' })

/** Why the tests cannot run on this machine, or null. */
export function unavailable(): string | null {
  if (docker('version').status === 0) return null
  if (process.env.FRONTIER_CI_REQUIRE_DOCKER) throw new Error('FRONTIER_CI_REQUIRE_DOCKER is set and docker is not reachable')
  return 'docker is not reachable'
}

/** Build a stand-in, tagged by its own bytes: another worktree's copy never re-tags the one this run uses. */
export async function standIn(fixture: string, box: 'build-box' | 'ask-box', program: string): Promise<string> {
  const why = await boxImage('site', box).ready()
  if (why) throw new Error(why)
  const hash = createHash('sha1')
  for (const f of ['Dockerfile', program]) hash.update(readFileSync(join(FIXTURES, fixture, f)))
  const image = `site-${box}:${fixture}-${hash.digest('hex').slice(0, 10)}`
  const made = docker('build', '-q', '-t', image, join(FIXTURES, fixture))
  if (made.status !== 0) throw new Error(`${fixture} did not build: ${made.stderr}`)
  return image
}

/** Everything `name`'s box left on the daemon, removed; answers the run volumes that should not have been there. */
export function cleanUp(name: string): string[] {
  const list = (filter: string) => docker('volume', 'ls', '-q', '--filter', filter).stdout.split('\n').filter(Boolean)
  const left = list(`label=site-kit.run=${name}`)
  const all = [...new Set([...left, ...list(`name=^${name}-`)])]
  if (all.length) docker('volume', 'rm', '-f', ...all)
  docker('network', 'rm', `${name}-build`)
  return left
}
