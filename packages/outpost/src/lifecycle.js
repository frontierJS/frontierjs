// lifecycle.js — the order the process starts and stops in. Apart from
// `index.js`, which starts everything when it is imported.

import { DRAIN_MS } from './docker.js'

/**
 * What a restart owes the box, in order. The exposed-port sync reads container
 * names, so beside `reconcile` it can read an app still set aside as
 * `_replaced` and leave its port out of the firewall's set.
 *
 * @param {{ docker: { reconcile: () => Promise<any>, syncExposed: () => Promise<any> }, repoint: () => Promise<any>, log?: { error: (message: string) => void } }} deps
 */
export async function settleBoot({ docker, repoint, log = console }) {
  await docker.reconcile()
    .catch(err => log.error(`outpost: set-aside containers were not reconciled — ${err.message}`))
  // The firewall unit reloads its exposed set empty at boot, so every exposed
  // app is dropped until this refills it.
  await docker.syncExposed()
    .catch(err => log.error(`outpost: the firewall's exposed set was not refilled — ${err.message}`))
  await repoint()
}

/**
 * Stop listening, then wait for both the requests in flight and the per-app
 * work, each for at most `timeoutMs`. Exiting on the drain alone resets every
 * request that has not been answered yet.
 *
 * @param {{ servers: Array<{ stop: () => Promise<any> | void } | null>, docker: { drain: (timeoutMs: number) => Promise<{ drained: boolean, pending: string[] }> }, timeoutMs?: number }} deps
 */
export async function shutdown({ servers, docker, timeoutMs = DRAIN_MS }) {
  let timer
  const answered = Promise.race([
    Promise.all(servers.map(server => server?.stop())).then(() => true),
    new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }),
  ])
  const [allAnswered, drain] = await Promise.all([answered, docker.drain(timeoutMs)])
  clearTimeout(timer)
  return { answered: allAnswered, ...drain }
}
