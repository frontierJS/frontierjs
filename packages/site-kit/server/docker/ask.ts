// server/docker/ask.ts — the box one ask runs in: Claude Code in a throwaway
// container of the Ask box (`ask-box/`).
//
// The container gets a copy of the draft's content, the network the installs
// use, and the one credential the app passed. `runAsk` still owns the argv and
// the stream: it starts `claude`, the wrapper beside this file, which runs the
// real one with that argv in the container.

import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AskBox } from '../engine.ts'
import { BOX_USER, clientEnv, docker, ensureNetwork, makeRunVolume, ownPaths, removeContainer, removeVolume, sendFiles, takeFiles, volume, type Ran } from './client.ts'
import type { BoxImage } from './image.ts'

const WRAPPER = fileURLToPath(new URL('./claude', import.meta.url))

export interface AskSettings {
  name: string
  network: string
  image: BoxImage
  credential: AskBox['credential']
}

export function askBox({ name: box, network, image: { tag: image, ready }, credential }: AskSettings): AskBox {
  // The volume takes the run's own name, and is mounted at the run's own path,
  // which the argv's Edit() rules name.
  const files = (dir: string, name: string, stdin: string[] = []) => [
    'run', '--rm', '--pull', 'never', ...stdin, '--name', `${name}-files`, '--user', BOX_USER, '--network', 'none', '--cap-drop', 'ALL', ...volume(name, dir), '-w', dir, image,
  ]
  /** Make `dir` hold what the run left in its volume. */
  async function collect(dir: string, name: string): Promise<void> {
    // Docker makes a missing volume at the mount, and an empty one reads as every page deleted.
    must(await docker(['volume', 'inspect', name]), 'the run is no longer on the docker daemon')
    const out = `${dir}.out`
    mkdirSync(out)
    try {
      must(await takeFiles(out, [...files(dir, name), 'tar', '-c', '.'], { container: `${name}-files` }), 'the changes did not come back from the ask box')
      // A link would be read through to a file of this machine's.
      const odd = readdirSync(out, { recursive: true, withFileTypes: true }).find((e) => !e.isFile() && !e.isDirectory())
      if (odd) throw new Error(`the run left ${join(odd.parentPath, odd.name).slice(out.length + 1)}, which is not a file`)
      rmSync(dir, { recursive: true })
      renameSync(out, dir)
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  }
  return {
    bin: WRAPPER,
    credential,
    envFor: (dir, name) => ({
      ...clientEnv(),
      ASK_BOX_IMAGE:      image,
      ASK_BOX_NAME:       name,
      ASK_BOX_USER:       BOX_USER,
      ASK_BOX_NETWORK:    network,
      ASK_BOX_DIR:        dir,
      ASK_BOX_CREDENTIAL: credential.name,
    }),
    async prepare(dir, name) {
      const noImage = await ready()
      if (noImage) throw new Error(noImage)
      await ensureNetwork(network)
      must(await makeRunVolume(name, box), 'docker made no volume')
      must(await ownPaths(image, volume(name, dir), [dir]), `the ask box ${image} did not start`)
      must(await sendFiles(dir, [...files(dir, name, ['-i']), 'tar', '-x', '--no-same-owner', '--no-overwrite-dir'], { container: `${name}-files` }), 'the draft did not reach the ask box')
      return () => collect(dir, name)
    },
    async stop(name) {
      await removeContainer(name)
      await removeVolume(name)
    },
  }
}

function must(ran: Ran, what: string): void {
  if (ran.exitCode !== 0) throw new Error(`${what}: ${ran.output.trim() || `exit ${ran.exitCode}`}`)
}
