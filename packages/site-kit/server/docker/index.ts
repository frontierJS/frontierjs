// server/docker/index.ts — a site's build and an ask, each in throwaway
// containers on a docker daemon the app can reach.
//
// An entry of its own (`@frontierjs/site-kit/server/docker`): an app whose
// builds run somewhere else hands `siteDrafts` a `builder` of its own.

import type { AskBox, Builder } from '../engine.ts'
import { askBox } from './ask.ts'
import { builder } from './build.ts'
import { boxImage, givenImage } from './image.ts'

export { boxImage }

export interface DockerBoxOptions {
  /**
   * Names everything the box makes or uses on the daemon: the images
   * `<name>-build-box` and `<name>-ask-box`, the network `<name>-build`, and
   * its volumes and containers. Two apps on one daemon take two names, or a
   * site of each with the same id shares one cache. Default `site`.
   */
  name?: string
  /** An image of the app's own in place of one the box builds. */
  buildImage?: string
  askImage?: string
  /** The memory limit of one build step, as docker writes it. Default `4g`. */
  memory?: string
}

export interface DockerBox {
  /** `siteDrafts`'s `builder`. */
  builder: Builder
  /** What `siteDrafts`'s `ask` answers for a site: the box on this credential, and no other reaches it. */
  askBox(credential: AskBox['credential']): AskBox
}

const STEP_MS = 15 * 60 * 1000

export function dockerBox({ name = 'site', buildImage, askImage, memory = '4g' }: DockerBoxOptions = {}): DockerBox {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error(`a docker box is named in lowercase letters, digits and dashes, not ${JSON.stringify(name)}`)
  const network = `${name}-build`
  const build = buildImage ? givenImage(buildImage) : boxImage(name, 'build-box')
  const ask   = askImage ? givenImage(askImage) : boxImage(name, 'ask-box')
  return {
    builder: builder({ name, network, memory, image: build, timeoutMs: STEP_MS }),
    askBox:  (credential) => askBox({ name, network, image: ask, credential }),
  }
}
