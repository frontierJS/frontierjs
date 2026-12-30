/*
 * report.js — the Outpost's outbound half: what this machine tells Basecamp.
 *
 * Four calls, each signed with this machine's own key, over the exact bytes
 * sent, by the same module basecamp verifies with — one definition, two ends.
 * Three of them are the endpoints `FJS-349` found taking no credential at all.
 *
 * PUSH rather than poll, on three clocks: the heartbeat is small and frequent
 * because `lastHeartbeatAt` is how basecamp decides a machine is reachable, and
 * the disk picture is expensive and slow-moving, so asking for it every thirty
 * seconds would spend the machine's IO on an answer nobody reads between
 * deploys. The posture reading is slower still — about thirty processes, over
 * facts an upgrade or an operator changes.
 *
 * The FIRST heartbeat is the one that matters: it carries `outpost_url`, which
 * is what registers this machine as a Conduit target. Until it lands, every
 * command basecamp wants to send has nowhere to go — which is the state
 * `resolveExecutor` refuses a release in.
 */

import { signRequest } from '@frontierjs/toolbelt/signature'
import { createVitals } from './vitals.js'
import { listDeployKeys } from './deploy-key.js'

export function createReporter(config, {
  inspector,
  replicator     = null,
  fetch: doFetch = fetch,
  log            = console,
  vitals         = createVitals({ apps: () => inspector.appContainers() }),
} = {}) {

  /**
   * One signed POST. Every call below goes through it, because the signature is
   * over the BYTES: building the payload twice — once to sign, once to send —
   * is how the two drift by a key order and every request 401s.
   *
   * The method rides in `X-Service-Method`; junction answers 404 for
   * `/servers/:id/heartbeat`, which is a path nobody registered.
   */
  async function post(path, serviceMethod, body) {
    const payload = JSON.stringify(body)
    const res = await doFetch(`${config.basecampUrl}${path}`, {
      method:  'POST',
      headers: {
        'content-type':     'application/json',
        accept:             'application/json',
        'x-service-method': serviceMethod,
        ...(await signRequest({
        // `path` carries its own query when it has one, which `signRequest`
        // splits — one canonical string whether a caller holds them apart or
        // joined (`FJS-678`).
        // `serviceMethod` is signed because the header it names is what
        // junction dispatches on (`FJS-1858`).
        privateKey: config.signingKey, method: 'POST', path, serviceMethod, body: payload,
        timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
      })),
      },
      body: payload,
      // A control plane that accepts the connection and never answers would
      // hold this tick forever, and every later tick queues behind it.
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`${serviceMethod} ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`)
    return res.json().catch(() => null)
  }

  /** What the machine feels like. `vitals` remembers the previous CPU sample —
   *  `/proc/stat` is cumulative, so a percentage is a delta and this reader has
   *  to live as long as the process does. */
  const health = () => vitals.read()

  /** The public halves only, for the App's screen (`FJS-D1555`). An unreadable
   *  directory leaves the key out rather than the heartbeat, which is also the
   *  machine's registration. */
  function deployKeys() {
    try { return { deploy_keys: listDeployKeys(config.deployKeyDir) } } catch (err) {
      log.warn?.(`outpost: deploy keys not reported — ${err.message}`)
      return {}
    }
  }

  /** The bottom two layers of the box: its boot, its containers and its
   *  supervised units. Each is `null` when it could not be read, and none can
   *  stop the heartbeat, which is also the machine's registration. */
  async function runtime() {
    const take = async (what, fn) => {
      try { return (await fn()) ?? null } catch (err) {
        log.warn?.(`outpost: ${what} not reported — ${err.message}`)
        return null
      }
    }
    const [boot_id, containers, units] = await Promise.all([
      take('boot id',    () => vitals.bootId?.()),
      take('containers', () => inspector.runtime()),
      take('units',      () => inspector.units()),
    ])
    return { runtime: { boot_id, containers, units } }
  }

  return {
    async heartbeat() {
      // Side by side: each waits out a hung daemon, and one after the other
      // the beat would pay for both.
      const [felt, layers] = await Promise.all([health(), runtime()])
      return post(`/servers/${config.serverId}`, 'heartbeat', {
        outpost_version: config.version,
        outpost_url:     config.publicUrl,
        health:          felt,
        ...deployKeys(),
        ...layers,
        // Every heartbeat, so a stopped unit or a stalled bucket shows as lag
        // within one interval rather than at the next posture report.
        ...(replicator ? { replication: await replicator.status() } : {}),
      })
    },

    async reportVolumes() {
      return post('/volumes', 'report', { server_id: config.serverId, volumes: await inspector.volumes() })
    },

    async reportDisk() {
      return post('/maintenanceRuns', 'report', { server_id: config.serverId, ...(await inspector.disk()) })
    },

    async reportPosture() {
      return post('/serverPostures', 'report', { server_id: config.serverId, ...(await inspector.posture()) })
    },

    /** Both timers. Every tick is caught and logged rather than thrown: a
     *  control plane that is down for a minute must not take the Outpost with
     *  it — the machine still has containers to run, and the next tick is the
     *  recovery. */
    start() {
      // A report waits out its own last run: a volume walk outlasting the
      // interval started another beside it, and on 106 volumes the walks
      // piled onto the daemon until none finished.
      const running = new Set()
      const tick = (what, fn) => {
        if (running.has(what)) return
        running.add(what)
        fn().catch(err => log.warn?.(`outpost: ${what} — ${err.message}`)).finally(() => running.delete(what))
      }
      const every = (ms, what, fn) => (tick(what, fn), setInterval(() => tick(what, fn), ms))

      // Volumes and disk are separate ticks: the volume report is a docker
      // call per volume, so one behind the other held the disk report for
      // minutes, and a throw in the first dropped the second.
      const beat = every(config.heartbeatMs, 'heartbeat', () => this.heartbeat())
      const vols = every(config.reportMs,    'volumes',   () => this.reportVolumes())
      const disk = every(config.reportMs,    'disk',      () => this.reportDisk())
      const pos  = every(config.postureMs,   'posture',   () => this.reportPosture())

      return () => { clearInterval(beat); clearInterval(vols); clearInterval(disk); clearInterval(pos) }
    },
  }
}
