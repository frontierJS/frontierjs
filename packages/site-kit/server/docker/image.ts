// server/docker/image.ts — the two images, built on the daemon when it has none
// that matches this version of site-kit.
//
// An image is tagged by the hash of the folder it is built from, so a site-kit
// that changed one asks for a tag the daemon does not have. A step somebody
// runs by hand would be forgotten, and an old box runs without a word.

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { docker, sendFiles } from './client.ts'

const BUILD_MS = 15 * 60 * 1000

export interface BoxImage {
  tag: string
  /** Null once the daemon has the image, or why it does not. A failure is tried again at the next call. */
  ready(): Promise<string | null>
}

/** An image the app names and builds itself. */
export const givenImage = (tag: string): BoxImage => ({ tag, ready: async () => null })

/** `<name>-<box>`, built from the folder beside this file. It is also tagged `latest`, for a person at a shell. */
export function boxImage(name: string, box: 'build-box' | 'ask-box'): BoxImage {
  const folder = join(import.meta.dirname, box)
  const hash = createHash('sha256')
  for (const file of readdirSync(folder).sort()) hash.update(`${file}\0`).update(readFileSync(join(folder, file))).update('\0')
  const repo = `${name}-${box}`
  const tag  = `${repo}:${hash.digest('hex').slice(0, 12)}`

  const make = async () => {
    if ((await docker(['image', 'inspect', tag])).exitCode === 0) return null
    const built = await sendFiles(folder, ['build', '-q', '-t', tag, '-t', `${repo}:latest`, '-'], { timeoutMs: BUILD_MS })
    return built.exitCode === 0 ? null : `the image ${tag} did not build: ${built.output.trim().slice(-2000)}`
  }
  let making: Promise<string | null> | undefined
  return {
    tag,
    async ready() {
      making ??= make()
      const why = await making
      if (why) making = undefined
      return why
    },
  }
}
