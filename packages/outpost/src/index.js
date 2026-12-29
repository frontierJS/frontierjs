#!/usr/bin/env bun
/*
 * index.js — the Outpost process.
 *
 * Two halves and nothing else: a signed HTTP server basecamp sends commands to,
 * and two timers that tell basecamp what this machine has on it. Both are
 * assembled here so `server.js` and `report.js` stay testable without a port or
 * a network.
 *
 * It refuses to start without a server id, its keys and a control-plane URL —
 * see `config.js` for why each of the three has no safe default. `outpost
 * status` is the other entry: one reading of the box, printed, and no server
 * (`status.js`). `outpost revert` is the third: a revert with Basecamp down,
 * signed with this machine's key and sent to the running one (`revert.js`).
 */

import { readConfig }            from './config.js'
import { createOutpostServer, MAX_BODY_BYTES } from './server.js'
import { createReporter }        from './report.js'
import { createDocker, createInspector } from './docker.js'
import { createStaticServer }         from './serve.js'
import { createReplicator }           from './replicate.js'
import { createIngress }              from './ingress.js'
import { createReleaseCache }         from './release-cache.js'

function serveMachine(config) {
  const docker    = createDocker({ workDir: config.workDir, appsDir: config.appsDir, restoreDir: config.restoreDir, backupDir: config.backupDir, uidFile: config.uidFile, deployKeyDir: config.deployKeyDir })
  const inspector = createInspector({ hostFiles: config.hostFiles, litestreamBin: config.litestreamBin, patching: config.patching, appsDir: config.appsDir, releases: createReleaseCache({ dir: config.releasesDir }), exclusive: docker.exclusive })
  const replicator = createReplicator({ configPath: config.litestreamConfig, appsDir: config.appsDir, metaDir: config.litestreamMetaDir, litestream: config.litestreamBin, stageDir: config.replicaStageDir, socketPath: config.litestreamSocket, hostDb: config.hostFiles?.db ?? null })
  // One ingress for the server and the re-point pass: its queue is what keeps
  // a deploy's route write and a re-point from deciding against the same read.
  const ingress   = createIngress({ admin: config.caddyAdmin })
  const outpost   = createOutpostServer(config, { docker, inspector, replicator, ingress })
  const reporter  = createReporter(config, { inspector, replicator })

  const server = Bun.serve({
    port:  config.port,
    tls:   { cert: Bun.file(config.tlsCert), key: Bun.file(config.tlsKey) },
    // Bun resets a request pending 10s by default, and `/deploy` waits for
    // health up to the release's healthTimeout, `/backup` and a restore up to
    // an hour. Each route bounds its own wait.
    idleTimeout: 0,
    maxRequestBodySize: MAX_BODY_BYTES,
    fetch: req => outpost.handle(req),
  })

  // The public half. Separate listener, separate origin, no signature: it serves
  // files anybody may read, and the pages it serves are written by whoever can
  // edit an app. Same process, because it holds no state beyond the filesystem
  // the command half writes — and a second process would need the same directory
  // and its own supervision to gain nothing. Loopback, because Caddy dials it
  // by host and a raw public port answers plain HTTP around Caddy's TLS (FJS-D1459).
  const statics      = createStaticServer({ staticDir: config.staticDir })
  const staticServer = config.staticPort
    ? Bun.serve({ hostname: '127.0.0.1', port: config.staticPort, fetch: req => statics.handle(req) })
    : null

  let stopping = false
  const stopTimers = reporter.start()

  // The firewall unit reloads its exposed set empty at boot, so every exposed app
  // is dropped until this refills it.
  docker.syncExposed().catch(err => console.error(`outpost: the firewall's exposed set was not refilled — ${err.message}`))
  // A process killed mid-swap leaves an app's last good release stopped as `_replaced`.
  // A container restarted by the daemon, or put back just above, answers on a
  // new host port, so the routes are re-pointed once that has settled and
  // again every heartbeat; a box that starts before Docker has restarted its
  // containers is caught by the next tick (`FJS-D1890`).
  let repointing = false
  const repoint = async () => {
    if (repointing || stopping) return
    repointing = true
    try { await docker.repoint({ ingress }) }
    catch (err) { console.error(`outpost: routes were not re-pointed — ${err.message}`) }
    finally { repointing = false }
  }
  docker.reconcile()
    .catch(err => console.error(`outpost: set-aside containers were not reconciled — ${err.message}`))
    .then(repoint)
  outpost.sweepStudios()
    .catch(err => console.error(`outpost: Studio containers left by the last process were not removed — ${err.message}`))
  const repointTimer = setInterval(repoint, config.heartbeatMs)

  console.log(
    `outpost ${config.version} · server ${config.serverId} · :${server.port} → ${config.basecampUrl}` +
    (staticServer ? ` · static :${staticServer.port}` : ' · static disabled'))

  // A machine reboots and a deploy replaces this process; both send a signal, and
  // a timer left running holds the event loop open past the point where anything
  // is listening. A swap cut off between its rename and its start leaves the app
  // down, so in-flight per-app work gets a bounded wait first (`FJS-3865`).
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (stopping) return
      stopping = true
      stopTimers()
      clearInterval(repointTimer)
      server.stop()
      staticServer?.stop()
      const { drained, pending } = await docker.drain()
      if (!drained) console.error(`outpost: exiting with work unfinished for ${pending.join(', ')}`)
      process.exit(0)
    })
  }
}

if (process.argv[2] === 'status') {
  const { readStatus } = await import('./status.js')
  console.log(JSON.stringify(await readStatus(), null, 2))
} else if (process.argv[2] === 'revert') {
  const { runRevert } = await import('./revert.js')
  process.exit(await runRevert(process.argv.slice(3)))
} else {
  serveMachine(readConfig())
}
