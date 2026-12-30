/*
 * replicate.js — the machine's Litestream config, a projection of Basecamp's
 * list (`IDEAS/backups.md` 2.2, `FJS-D1486`).
 *
 * One `basecamp-litestream.service` per machine replicates every app on it,
 * each with its own key (`FJS-D1505`), so revoking or moving one app leaves the
 * rest. The whole file is rewritten from the list on every call and never
 * patched: an entry Basecamp no longer sends is a key that must stop working
 * here, and a merge would keep it.
 *
 * Basecamp's own box also replicates Basecamp's database, sent as `host`
 * beside the list (2.4, `FJS-D1486`): the same unit and file, pointed at
 * `OUTPOST_HOST_DB_PATH`, which only `fli deploy` writes. Any other machine
 * answers it skipped, so a host entry sent to the wrong row replicates nothing.
 *
 * The YAML is litestone's (`buildYaml`), the one spelling of what Litestream
 * v0.5 reads — a key on the wrong level is dropped in silence (`FJS-1396`).
 */

import { mkdir, mkdtemp, readFile, writeFile, rename, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { buildYaml, yamlDirs, replicaUrl, lastWriteArgs, parseLastWrite, restoreArgs, restoreError } from '@frontierjs/litestone/replicate'
import { spawnRun } from './docker.js'
import { layout } from './layout.js'

const APP_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
// A directory target's `*.db` is flat, so a name is a file in the data's top.
const DB_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.db$/
/** A UTC instant, `Z` only: a zoneless time would be read in the box's own zone. */
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
// A database is minutes of bucket reads at a few GB.
const RESTORE_TIMEOUT_MS = 3_600_000
// A database's path names its app: `apply` points every entry at
// `<appsDir>/<app>/data/`.
const APP_DB = /^([a-zA-Z0-9][a-zA-Z0-9._-]*)\/data\//
const FIELDS = ['bucket', 'path', 'endpoint', 'region', 'access_key_id', 'secret_access_key']

const toReplica = (r) => ({
  bucket: r.bucket, path: r.path, endpoint: r.endpoint, region: r.region,
  accessKeyId: r.access_key_id, secretAccessKey: r.secret_access_key,
})

export function createReplicator({
  run        = spawnRun,
  configPath = layout().litestreamConfig,
  appsDir    = layout().apps,
  // Outside every app's data, so a `/backup` tar does not carry `.<db>-litestream`
  // and a restore does not hand Litestream a stale position. The unit's
  // StateDirectory, so it exists and is writable under its sandbox.
  metaDir    = layout().litestreamState,
  unit       = 'basecamp-litestream.service',
  socketPath = '/run/litestream/litestream.sock',
  // `config.hostFiles.db`: Basecamp's database directory, on its own box only.
  hostDb     = null,
  fetch: doFetch = fetch,
  statusTimeoutMs = 3_000,
  // `litestreamInstall`'s directory.
  litestream = '/usr/local/bin/litestream',
  // Where `stage` restores to before the app's data is touched. Under the
  // Outpost's own StateDirectory, which the sandbox lets it write and a snap
  // docker can mount.
  stageDir   = layout().replicaRestore,
} = {}) {

  function checkFields(r, name) {
    for (const f of FIELDS)
      if (typeof r[f] !== 'string' || !r[f]) throw new Error(`${name}: ${f} is required`)
    let endpoint
    try { endpoint = new URL(r.endpoint) } catch { throw new Error(`${name}: endpoint is not a URL`) }
    if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:')
      throw new Error(`${name}: endpoint is ${endpoint.protocol}, not http(s)`)
  }

  function check(replicas, host) {
    if (!Array.isArray(replicas)) throw new Error('replicas must be a list — an empty one stops every replica here')
    const seen = new Set()
    for (const r of replicas) {
      if (typeof r?.app_id !== 'string' || !APP_ID.test(r.app_id))
        throw new Error(`app_id '${r?.app_id}' is not a plain name`)
      if (seen.has(r.app_id)) throw new Error(`app_id '${r.app_id}' is listed twice`)
      seen.add(r.app_id)
      checkFields(r, r.app_id)
    }
    if (host != null) {
      if (typeof host !== 'object' || Array.isArray(host)) throw new Error('host must be one entry')
      checkFields(host, 'host')
    }
  }

  // Litestream will not watch a directory that is not there, and under the
  // unit's ProtectHome a directory in /home is not there for it either.
  async function hostTarget(host) {
    if (!hostDb) return { reason: 'this machine is not a Basecamp host (no OUTPOST_HOST_DB_PATH)' }
    const dir = await stat(hostDb).then(s => s.isDirectory(), () => false)
    if (!dir) return { reason: `${hostDb} is not a directory this process can see` }
    return { target: { dir: hostDb, pattern: '*.db', metaDir: `${metaDir}/_host`, replica: toReplica(host) } }
  }

  // Litestream reads a key from its environment, and argv is readable off `ps`.
  const keyEnv = (r) => ({ LITESTREAM_ACCESS_KEY_ID: r.access_key_id, LITESTREAM_SECRET_ACCESS_KEY: r.secret_access_key })
  // A directory target replicates each file to `<path>/<file>`, and a restore
  // names it by that URL: `restore -config` finds no database inside a `dir:`.
  const urlOf = (r, name) => {
    const q = new URLSearchParams({ endpoint: r.endpoint, region: r.region, 'force-path-style': 'true' })
    return `${replicaUrl(`s3://${r.bucket}/${r.path.replace(/^\/+/, '')}`, name)}?${q}`
  }
  const instant = ms => ms == null ? null : new Date(ms).toISOString().replace(/\.000Z$/, 'Z')

  // An app by its id, the host's database by its path.
  const heldNames = (yaml) => yamlDirs(yaml ?? '').map(dir => dir.replace(`${appsDir}/`, '').replace(/\/data$/, ''))

  async function lastWrite(r, url) {
    for (const level of ['0', 'all']) {
      const said = await run([litestream, ...lastWriteArgs(url, level)], { env: keyEnv(r), timeoutMs: 60_000 })
      if (said.exitCode !== 0) return null
      const last = parseLastWrite(said.stdout)
      if (last != null) return last
    }
    return null
  }

  async function applyList({ replicas, host = null, clear = false }) {
    check(replicas, host)

    const targets = []
    const skipped = []
    for (const r of replicas) {
      const dir = `${appsDir}/${r.app_id}/data`
      if (!await stat(dir).then(s => s.isDirectory(), () => false)) { skipped.push({ app_id: r.app_id, reason: `${dir} does not exist on this machine` }); continue }
      targets.push({ dir, pattern: '*.db', metaDir: `${metaDir}/${r.app_id}`, replica: toReplica(r) })
    }
    // `_host` cannot be an app's: APP_ID starts alphanumeric.
    let hostSaid
    if (host) {
      const { target, reason } = await hostTarget(host)
      if (target) { targets.push(target); hostSaid = 'replicating' }
      else        { skipped.push({ host: true, reason }); hostSaid = 'skipped' }
    }

    const replicating = replicas.map(r => r.app_id).filter(id => !skipped.some(s => s.app_id === id))
    const said = hostSaid ? { replicating, skipped, host: hostSaid } : { replicating, skipped }
    const yaml = buildYaml(targets, { socket: socketPath })
    const held = await readFile(configPath, 'utf8').catch(() => null)

    if (!targets.length && clear !== true) {
      const holding = heldNames(held)
      if (holding.length)
        throw new Error(`${configPath} still replicates ${holding.join(', ')}, and this list would stop all of it: send clear: true to empty it on purpose`)
    }

    // Every release resends the list. A restart is a gap in every app's
    // replication, so a list already in force is left running; a unit that
    // is not active is restarted anyway, or a restart that failed once
    // would never be retried.
    if (held === yaml && (await run(['systemctl', 'is-active', '--quiet', unit])).exitCode === 0)
      return { ...said, unchanged: true }

    // Every app's key is in this file.
    await mkdir(dirname(configPath), { recursive: true, mode: 0o700 })
    await writeFile(`${configPath}.partial`, yaml, { mode: 0o600 })
    await rename(`${configPath}.partial`, configPath)

    // Litestream 0.5 reads its config at start and at no other time.
    const restarted = await run(['systemctl', 'restart', unit], { timeoutMs: 60_000 })
    if (restarted.exitCode !== 0) {
      const said = (restarted.stderr || restarted.stdout || '').trim().split('\n').slice(-3).join(' ')
      throw new Error(`${configPath} is written but ${unit} did not restart (exit ${restarted.exitCode}): ${said}`)
    }
    return said
  }

  // Two applies at once share one `.partial` file: the second rename finds it
  // gone, and the older list can land last.
  let applying = Promise.resolve()

  return {
    /** Replace this machine's replica list with `replicas` and restart the
     *  unit. An app with no data here yet is answered in `skipped`, not
     *  refused: Litestream will not watch a directory that is not there, and
     *  the other apps' entries are still owed. A list that would leave no
     *  target where the file holds some is refused unless it states
     *  `clear: true`: a hub that lost its rows sends the same `[]` as a person
     *  removing the last replica, and every app here would stop in silence. */
    async apply(request) {
      const next = applying.then(() => applyList(request))
      applying = next.catch(() => {})
      return next
    },

    /** How far each app's bucket is, as Litestream itself reports it:
     *  `last_sync_at` per app, the oldest of its databases, and `host` the
     *  same for Basecamp's own when this box replicates it. Never throws — a
     *  heartbeat carries `error` instead, and Basecamp's reading of every app
     *  here then stops moving, which is the lag growing.
     *
     *  The socket answers nothing at all while any one database's bucket was
     *  unreachable when the unit started, so one app's outage blinds the
     *  machine's reading; it errs toward lag, never toward a clean answer. */
    async status() {
      let body
      try {
        const res = await doFetch('http://litestream/list', { unix: socketPath, signal: AbortSignal.timeout(statusTimeoutMs) })
        if (!res.ok) return { error: `${unit}'s control socket answered ${res.status}` }
        body = await res.json()
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.code === 'ECONNREFUSED' || err?.code === 'FailedToOpenSocket')
          return { error: `${unit} is not running (no control socket at ${socketPath})` }
        if (err?.name === 'TimeoutError') return { error: `${unit}'s control socket did not answer in ${statusTimeoutMs / 1000}s` }
        return { error: `${unit}'s control socket: ${err?.message ?? err}` }
      }

      const apps = new Map()
      const hostDir = hostDb ? `${hostDb.replace(/\/+$/, '')}/` : null
      const appsAt  = `${appsDir.replace(/\/+$/, '')}/`
      for (const d of Array.isArray(body?.databases) ? body.databases : []) {
        const path = String(d?.path ?? '')
        const key  = hostDir && path.startsWith(hostDir) ? ''
                   : path.startsWith(appsAt) ? APP_DB.exec(path.slice(appsAt.length))?.[1] : undefined
        if (key === undefined) continue
        const at   = typeof d.last_sync_at === 'string' && Number.isFinite(Date.parse(d.last_sync_at)) ? d.last_sync_at : null
        const prev = apps.get(key)
        if (!prev) { apps.set(key, { app_id: key, status: d.status ?? null, last_sync_at: at, databases: 1 }); continue }
        prev.databases++
        if (prev.status === 'replicating' && d.status !== 'replicating') prev.status = d.status ?? null
        // An app is as far behind as its furthest database, and one never
        // synced is further than any.
        if (prev.last_sync_at !== null && (at === null || Date.parse(at) < Date.parse(prev.last_sync_at))) prev.last_sync_at = at
      }
      const host = apps.get('')
      apps.delete('')
      if (!host) return { apps: [...apps.values()] }
      const { app_id, ...reading } = host
      return { apps: [...apps.values()], host: reading }
    },

    /** Each named database restored out of `replica` into a directory of its
     *  own under `stageDir`, at `at` or its latest, each passing Litestream's
     *  integrity check. No app's data is touched: `docker.restoreFiles`
     *  moves them in, and `unstage` removes the directory either way. The
     *  names are the caller's, read off the bucket: Litestream cannot list a
     *  replica's databases.
     *
     *  `as_of` is the newest point any database reached, never the clock: a
     *  machine that stopped replicating yesterday stages yesterday's data, and
     *  a copy stamped with the staging time would call it current. A database
     *  with no writes gets no new LTX file, so a quiet one stays at its last
     *  write and the newest across them is the copy's (`FJS-D1999`).
     *
     *  With `since`, the as_of of a copy already serving, a replica no
     *  database of which has moved past it is answered `{ unchanged: true }`
     *  with nothing staged: a restore lists ten levels per database, each a
     *  Class C call B2 caps per account, and a scheduled refresh of a quiet
     *  app would spend them restaging the same bytes (`FJS-4424`). */
    async stage({ appId, replica, databases, at = null, since = null }) {
      if (typeof appId !== 'string' || !APP_ID.test(appId)) throw new Error(`app_id '${appId}' is not a plain name`)
      if (typeof replica !== 'object' || replica === null || Array.isArray(replica)) throw new Error('replica must be one entry')
      checkFields(replica, appId)
      if (!Array.isArray(databases) || !databases.length) throw new Error('databases must name at least one file — the bucket lists them under the replica path')
      for (const name of databases)
        if (typeof name !== 'string' || !DB_NAME.test(name)) throw new Error(`'${name}' is not a database name — a plain file ending .db`)
      if (new Set(databases).size !== databases.length) throw new Error('a database is named twice')
      if (at !== null && !(typeof at === 'string' && ISO_INSTANT.test(at) && Number.isFinite(Date.parse(at))))
        throw new Error(`at '${at}' is not a UTC instant (2026-10-25T18:00:00Z)`)
      if (since !== null && !(typeof since === 'string' && Number.isFinite(Date.parse(since))))
        throw new Error(`since '${since}' is not a time`)

      const lasts = new Map()
      for (const name of databases) lasts.set(name, await lastWrite(replica, urlOf(replica, name)))
      // A database whose newest point cannot be read counts as moved.
      if (since !== null && at === null && [...lasts.values()].every(last => last != null && last <= Date.parse(since)))
        return { unchanged: true, as_of: since }

      await mkdir(stageDir, { recursive: true, mode: 0o700 })
      const dir = await mkdtemp(`${stageDir}/${appId}-`)
      try {
        const restored = []
        for (const name of databases) {
          const url  = urlOf(replica, name)
          const last = lasts.get(name)
          const { args, pinned } = restoreArgs({ url, out: `${dir}/${name}`, at, last })
          const said = await run([litestream, ...args], { env: keyEnv(replica), timeoutMs: RESTORE_TIMEOUT_MS })
          if (said.exitCode !== 0)
            throw new Error(`${name} was not restored from ${replica.bucket}/${replica.path}: ${restoreError(said.exitCode, said.stderr, said.stdout)}`)
          const bytes = await stat(`${dir}/${name}`).then(s => s.size, () => null)
          if (bytes === null) throw new Error(`${name}: litestream answered success and wrote no file`)
          restored.push({ name, at: pinned ? at : 'latest', as_of: pinned ? at : instant(last), bytes })
        }
        // By instant: as strings, `00Z` sorts after `00.500Z`.
        const times = restored.map(d => d.as_of).filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))
        return { dir, databases: restored, as_of: times.at(-1) ?? null }
      } catch (err) {
        await rm(dir, { recursive: true, force: true })
        throw err
      }
    },

    async unstage(dir) {
      if (typeof dir === 'string' && dir.startsWith(`${stageDir}/`)) await rm(dir, { recursive: true, force: true })
    },

    /** After a restore into a replicated app's data. Litestream drops a database
     *  whose file is replaced under it (`ensure wal exists: disk I/O error`)
     *  and never picks up the new one, so the app would read healthy and
     *  replicate nothing; a restart registers it and snapshots it as the next
     *  txid. Answered, never thrown: the data is already restored. */
    async reregister() {
      if ((await run(['systemctl', 'is-active', '--quiet', unit])).exitCode !== 0) return { replication: 'not running' }
      const restarted = await run(['systemctl', 'restart', unit], { timeoutMs: 60_000 })
      if (restarted.exitCode === 0) return { replication: 'restarted' }
      const said = (restarted.stderr || restarted.stdout || '').trim().split('\n').slice(-3).join(' ')
      return { replication: 'restart failed', replication_error: `${unit} did not restart (exit ${restarted.exitCode}): ${said}` }
    },
  }
}
