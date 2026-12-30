/*
 * config.js — what this Outpost needs to know, and where it refuses to start.
 *
 * Every value is an environment variable because an Outpost is installed on a
 * machine by something else (ring 1 in `IDEAS/deploy-plane.md`) and has no
 * config file of its own to edit. Five of them have no safe default and the
 * process exits rather than starting half-configured: an Outpost that cannot
 * name its server reports as nobody, one with no hub key would either refuse
 * every command or — far worse — accept every one, and one with no certificate
 * would take commands in the clear.
 */

import { version as PKG_VERSION } from '../package.json' with { type: 'json' }
import { layout } from './layout.js'

/** Ports are derived, not chosen: `packages/cli/core/ports.js`, project id 8,
 *  category `be`. dev 8180, test 7180. */
const DEFAULT_PORT = 8180
/** The origin inline apps answer on — dev 8181, test 7181, same row, service
 *  slot 1. It is a SECOND listener rather than a path on the first because a
 *  pasted page is a stranger's script and a port is an origin: sharing one with
 *  the signed command protocol would put the fleet inside every prototype. */
const DEFAULT_STATIC_PORT = 8181

export function readConfig(source = process.env) {
  // A `KEY=` line in the env file is an unset variable, not an empty path or a
  // port of 0.
  const env = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ''))
  const box = layout(env)
  const missing = []
  const bad = []
  // An interval of NaN or 0 fires every millisecond, and a port of 0 is a
  // random one that Basecamp never learns.
  const number = (name, fallback, min = 1) => {
    if (env[name] === undefined) return fallback
    const value = Number(env[name])
    if (!Number.isFinite(value) || value < min) bad.push(`${name} must be a number, ${min} or more, got '${env[name]}'`)
    return value
  }
  const need = name => {
    const value = env[name]
    if (!value) missing.push(name)
    return value
  }

  const port       = number('OUTPOST_PORT', DEFAULT_PORT)
  const staticPort = number('OUTPOST_STATIC_PORT', DEFAULT_STATIC_PORT, 0)

  const config = {
    /** Which `Server` row this machine IS. Every report names it. */
    serverId:   need('OUTPOST_SERVER_ID'),
    /** THIS machine's Ed25519 private key, base64url PKCS#8, made at
     *  enrollment and never sent. Signs every report (`FJS-D1604`). */
    signingKey: need('OUTPOST_SIGNING_KEY'),
    /** The public half of Basecamp's own pair, answered at enrollment. The
     *  only key a command is verified against, so nothing this machine holds
     *  can sign as Basecamp. */
    hubKey:     need('OUTPOST_HUB_KEY'),
    /** Where Basecamp answers. No default — a wrong guess reports into a void. */
    basecampUrl: need('BASECAMP_URL')?.replace(/\/$/, ''),
    /** The command port's certificate and key — `cert.js`. No default and no
     *  plain-HTTP fallback: that port carries every deploy's decrypted env, and
     *  Basecamp refuses a machine whose URL is not https (`FJS-1603`). */
    tlsCert:    need('OUTPOST_TLS_CERT'),
    tlsKey:     need('OUTPOST_TLS_KEY'),

    port,
    /** How often to check in. Basecamp reads `lastHeartbeatAt` to decide
     *  whether a machine is reachable, so this is also the resolution of that
     *  answer. */
    heartbeatMs: number('OUTPOST_HEARTBEAT_MS', 30_000),
    /** Disk and volumes are asked of Docker, which walks the filesystem — far
     *  more expensive than a heartbeat, and it changes far more slowly. */
    reportMs:    number('OUTPOST_REPORT_MS', 300_000),
    /** The posture reading is some thirty processes and a box's defenses
     *  change by an upgrade or an operator, so Basecamp's *check now* is the
     *  fast path and this is the floor. */
    postureMs:   number('OUTPOST_POSTURE_MS', 21_600_000),
    /** Read from the package that is running rather than from the env: the
     *  install pins the package and sets no variable, so an env value is a
     *  second answer that went stale on every box (`FJS-3442`). */
    version:     PKG_VERSION,
    /** The URL Basecamp should send commands to. Stated rather than derived:
     *  this process cannot see the address the world reaches it at. */
    publicUrl:   env.OUTPOST_PUBLIC_URL ?? `https://localhost:${port}`,
    /** Where a git build is checked out. One directory per app, rebuilt on
     *  every build, so it is not `apps/`, which holds each app's data. */
    workDir:     env.OUTPOST_WORK_DIR ?? box.builds,
    /** Each app's data, `<appsDir>/<app_id>/data`, bind-mounted at its
     *  volumePath (`FJS-D1544`), and `<appsDir>/<app_id>/volumes/<name>` for
     *  each other volume (`FJS-D2529`). Litestream's unit may write here and nowhere
     *  else an app keeps files, so a different directory replicates nothing. */
    appsDir:     (env.OUTPOST_APPS_DIR ?? box.apps).replace(/\/$/, ''),
    /** The one directory `/volume/restore` reads an archive from. Inside the
     *  unit's StateDirectory, so it exists on a box the install built. */
    restoreDir:  (env.OUTPOST_RESTORE_DIR ?? box.restore).replace(/\/$/, ''),
    restoreBeganDir: box.restoreBegan,
    /** Where `/backup` writes an app's archive. Inside the unit's
     *  StateDirectory, so the sandbox lets it and it exists on a box the
     *  install built. */
    backupDir:   (env.OUTPOST_BACKUP_DIR ?? box.backups).replace(/\/$/, ''),
    /** An app's last release records, `<app_id>.json` (`FJS-D2178`). Inside the
     *  unit's StateDirectory, where the sandbox lets it write. */
    releasesDir: (env.OUTPOST_RELEASES_DIR ?? box.releases).replace(/\/$/, ''),
    /** The Litestream unit's config, which `/replicate` rewrites whole. The
     *  install writes it `dbs: []` and the unit reads it at start. */
    litestreamConfig:  env.OUTPOST_LITESTREAM_CONFIG ?? box.litestreamConfig,
    /** Where each database's Litestream position is kept, outside its volume.
     *  The unit's StateDirectory. */
    litestreamMetaDir: (env.OUTPOST_LITESTREAM_META_DIR ?? box.litestreamState).replace(/\/$/, ''),
    /** The unit's control socket, which `/replicate` turns on and the
     *  heartbeat reads. Under its RuntimeDirectory. */
    litestreamSocket:  env.OUTPOST_LITESTREAM_SOCKET ?? '/run/litestream/litestream.sock',
    /** The binary `/replica/restore` runs; the install's `litestreamInstall`
     *  puts the pinned one here. */
    litestreamBin:     env.OUTPOST_LITESTREAM_BIN ?? '/usr/local/bin/litestream',
    /** Where `/replica/restore` writes each database before it moves into a
     *  volume. Inside the unit's StateDirectory, which a snap docker can mount. */
    replicaStageDir:   (env.OUTPOST_REPLICA_STAGE_DIR ?? box.replicaRestore).replace(/\/$/, ''),
    /** Each app's host uid, recorded once and never reused (`FJS-D1484`).
     *  Inside the unit's StateDirectory, where the sandbox lets it write. */
    uidFile:     env.OUTPOST_UID_FILE ?? box.uids,
    /** Each app's deploy key, `<app_id>` and `<app_id>.pub` (`FJS-D1555`).
     *  Inside the unit's StateDirectory, where the sandbox lets it write. A
     *  key lost here is a key re-added at every forge that trusted it. */
    deployKeyDir: (env.OUTPOST_DEPLOY_KEY_DIR ?? box.deployKeys).replace(/\/$/, ''),
    /** Where published static releases live. One directory per app, one
     *  subdirectory per digest, plus the `hosts/` links the server resolves. */
    staticDir:   env.OUTPOST_STATIC_DIR ?? box.static,
    /** 0 turns the static origin off entirely — a machine that runs containers
     *  and nothing else has no reason to hold a public port open. */
    staticPort,
    /** The address the WORLD reaches a published app at. Stated rather than
     *  derived for `publicUrl`'s reason — this process cannot see how it is
     *  reached — and it is what a release step writes into its own output, so
     *  the answer to *where is it* comes off the machine that put it there
     *  rather than being assembled by a console that is guessing. */
    staticUrl:   (env.OUTPOST_STATIC_URL ?? `http://localhost:${staticPort}`)
                   .replace(/\/$/, ''),
    /** Caddy's admin API — `ingress.js`. Loopback-only by Caddy's default, and
     *  nothing else on the machine speaks to it. */
    caddyAdmin:  env.OUTPOST_CADDY_ADMIN ?? 'http://127.0.0.1:2019',
    /** The box a Basecamp runs on only, written by `fli deploy` (`FJS-D1241`):
     *  the database directory, the env file, and the secrets directory's
     *  `ENCRYPTION_KEY`, which `hub.db-mode` and `hub.env-mode` grade. Null on
     *  every other machine. */
    /** `OUTPOST_PATCH=1`, which the fleet install writes into the env file: the
     *  one setting that lets Basecamp upgrade and reboot this machine. */
    patching:    env.OUTPOST_PATCH === '1',
    hostFiles:   env.OUTPOST_HOST_DB_PATH || env.OUTPOST_HOST_ENV_PATH || env.OUTPOST_HOST_KEY_PATH
                   ? { db:  env.OUTPOST_HOST_DB_PATH  || null,
                       env: env.OUTPOST_HOST_ENV_PATH || null,
                       key: env.OUTPOST_HOST_KEY_PATH || null }
                   : null,
  }

  if (missing.length) {
    throw new Error(
      `outpost: ${missing.join(', ')} must be set.\n` +
      `  OUTPOST_SERVER_ID  the id of this machine's Server row in Basecamp\n` +
      `  OUTPOST_SIGNING_KEY  this machine's private key, made when enrolling\n` +
      `  OUTPOST_HUB_KEY    Basecamp's public key, from enrolling\n` +
      `  BASECAMP_URL       where Basecamp answers, e.g. https://basecamp.internal\n` +
      `  OUTPOST_TLS_CERT   the command port's certificate, from enrolling\n` +
      `  OUTPOST_TLS_KEY    its private key`
    )
  }
  if (bad.length) throw new Error(`outpost: ${bad.join('; ')}`)
  // Basecamp would never register it, so every command would be refused with
  // the machine looking healthy.
  if (!/^https:\/\//i.test(config.publicUrl))
    throw new Error(`outpost: OUTPOST_PUBLIC_URL must be https, got '${config.publicUrl}'`)
  return config
}
