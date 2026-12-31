// server/docker/index.ts — a site's build in throwaway
// containers on a docker daemon the app can reach.
//
// An entry of its own (`@frontierjs/site-kit/server/docker`): an app whose
// builds run somewhere else hands `siteDrafts` a `builder` of its own.

import type { Builder } from '../engine.ts'
import { builder } from './build.ts'
import { boxImage, givenImage } from './image.ts'

export { boxImage }

export interface DockerBoxOptions {
  /**
   * Names everything the box makes or uses on the daemon: the image
   * `<name>-build-box`, the network `<name>-build`, and
   * its volumes and containers. Two apps on one daemon take two names, or a
   * site of each with the same id shares one cache. Default `site`.
   */
  name?: string
  /** An image of the app's own in place of one the box builds. */
  buildImage?: string
  /** The memory limit of one build step, as docker writes it. Default `4g`. */
  memory?: string
}

export interface DockerBox {
  /** `siteDrafts`'s `builder`. */
  builder: Builder
}

const STEP_MS = 15 * 60 * 1000

export function dockerBox({ name = 'site', buildImage, memory = '4g' }: DockerBoxOptions = {}): DockerBox {
  if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(name)) throw new Error(`a docker box is named in lowercase letters, digits and dashes, not ${JSON.stringify(name)}`)
  const network = `${name}-build`
  const image = buildImage ? givenImage(buildImage) : boxImage(name)
  return { builder: builder({ name, network, memory, image, timeoutMs: STEP_MS }) }
}
