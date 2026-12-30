/*
 * docker.js — the one place this process runs a command on the machine.
 *
 * Every route in `server.js` goes through here, which is what makes the whole
 * of the Outpost testable without a daemon: `createDocker({ run })` takes the
 * runner, and the tests hand it one that records argv and answers canned
 * output. A route that shelled out on its own would be a second answer to
 * *what did we ask this machine to do*, and the only thing that could see it
 * would be a real Docker.
 *
 * Nothing here interpolates caller-supplied text into a shell string. Every
 * command is an argv array handed to the runner, so a container name with a
 * space in it is one argument rather than two — the same rule this repo states
 * about SQL (Invariant 8), for the same reason.
 */

import { stripVTControlCharacters } from 'node:util'
import { basename, dirname, relative, posix } from 'node:path'
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, symlink } from 'node:fs/promises'
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, createWriteStream } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { Readable }                from 'node:stream'
import { pipeline }                from 'node:stream/promises'
import { createGzip }              from 'node:zlib'
import { validRelativePath, validName, LIMITS } from './static.js'
import { ensureDeployKey }         from './deploy-key.js'
import { chooseDockerfile, needsGenerated, exposedPort, linkedDeps, staleTarballs, writeUnlinked, GENERATED_DIR, inCheckout } from './dockerfile.js'
import { createSwap, portOf as portIn, runFlags, checkStopGrace, checkHealthTimeout, healthBudgetS, healthyStatus, livePivot, swapFor, HEALTH_INTERVAL_S, HEALTH_CHECK_TIMEOUT_S } from './swap.js'

export { swapFor }
import { layout }                  from './layout.js'
import { createReleaseCache }      from './release-cache.js'
import { schemaSurfaceHash }       from './release.js'

// Each app's container runs as a host uid of its own (`FJS-D1484`), handed out
// from here up and never reused: a retired app's volume keeps its files, and a
// reused uid would hand them to the next app. Above every login and system user
// and below systemd's container ranges.
const APP_UID_BASE = 400_000

/** A digest is `sha256:` and 64 hex characters. Anything else is not an
 *  identity and Basecamp refuses to record it, so this refuses to report it. */
const DIGEST = /^sha256:[0-9a-f]{64}$/

// A preview's branch and alias reach git and wrangler as arguments, so each is
// graded before either runs: no leading dash, no `..`, nothing a refspec reads.
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/
const ALIAS  = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
// An app site's volume path joins a `docker exec` and `docker cp` argument,
// and its variable names a `-e` flag, where `NAME=x` would set a value in argv.
const VOLUME_PATH = /^\/[A-Za-z0-9._/-]{1,200}$/
const ENV_NAME    = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

/** Wrangler's `[ERROR]` lines, each with the line that says why. */
function uploadErrors(said) {
  const lines = said.split('\n').map(l => l.trim())
  const out = []
  lines.forEach((l, i) => {
    const m = /\[ERROR\]\s*(.*)/.exec(l)
    if (m) out.push([m[1], lines.slice(i + 1).find(Boolean)].filter(Boolean).join(' '))
  })
  return out.join(' · ') || lines.filter(Boolean).slice(-3).join(' ')
}

// What a site preview builds in: the Bun this Outpost runs, and the `node`
// wrangler is run under.
const PREVIEW_IMAGE = `oven/bun:${Bun.version}`
// Where `fli` looks for web/'s config, in its order.
const WEB_CONFIGS = ['config/vite.config.js', 'config/vite.config.ts', 'vite.config.js', 'vite.config.ts', 'vite.config.mjs']
// Inside the checkout, so the build's output goes with it.
const WEB_OUT = '.web-release'
// The app surfaces a static App builds (`FJS-D2032`), and the config
// `sierra widgets` reads when it is named no other.
const SURFACES       = ['web', 'widgets']
const WIDGETS_CONFIG = 'config/sierra.config.js'
// An origin baked into a bundle: the scheme and a hostname, nothing a path or
// a query could smuggle into the page.
const ORIGIN = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/

// The largest file `POST /source/file` answers. A Dockerfile is a few KB; the
// answer is a JSON body Basecamp stores on the App.
const SOURCE_FILE_MAX = 64 * 1024

// The most lines `POST /logs` will read off a container in one answer. A cap
// rather than a default, because the caller is on another machine and the cost
// of an unbounded read is paid here.
const MAX_LOG_LINES = 5000

export function isDigest(value) {
  return typeof value === 'string' && DIGEST.test(value)
}

/** The default runner: Bun's own spawn, argv only, never a shell. */
export async function spawnRun(argv, { timeoutMs = 600_000, cwd, env, stdinFile } = {}) {
  const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe', cwd, ...(stdinFile ? { stdin: Bun.file(stdinFile) } : {}), ...(env ? { env: { ...process.env, ...env } } : {}) })

  // A command with no bound is a queue that stalls forever on one wedged pull
  // — the same failure caravan names for a job with no timeout. So 0, null and
  // NaN are not "no timer": a bound that can be switched off by a number on the
  // wire is not one (`FJS-1857`).
  const bound = timeoutMs > 0 ? timeoutMs : 600_000
  const out = collect(proc.stdout)
  const err = collect(proc.stderr)

  // SIGTERM can be ignored, and a grandchild holds the pipes open after its
  // parent dies, so past the grace the process is killed and the pipes dropped.
  let timedOut = false, hard = null
  const timer = setTimeout(() => {
    timedOut = true
    try { proc.kill() } catch {}
    hard = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch {}
      out.cancel().catch(() => {})
      err.cancel().catch(() => {})
    }, KILL_GRACE_MS)
  }, bound)

  await Promise.all([out.done, err.done])
  const code = await proc.exited
  clearTimeout(timer)
  clearTimeout(hard)

  if (!timedOut) return { exitCode: code, stdout: out.text(), stderr: err.text() }
  // A child that traps SIGTERM and exits 0 would read as success.
  return { exitCode: code || TIMED_OUT, stdout: out.text(), stderr: `${err.text()}\ntimed out after ${bound} ms`.trim() }
}

const KILL_GRACE_MS = 500
const TIMED_OUT     = 124

/** One pipe read to its end, or until `cancel`, keeping what arrived. */
function collect(pipe) {
  const reader = pipe.getReader()
  const chunks = []
  const read = async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      chunks.push(value)
    }
  }
  return { done: read(), cancel: () => reader.cancel(), text: () => Buffer.concat(chunks).toString() }
}

/** The streaming runner: argv only, both pipes handed back unread. */
export function spawnStream(argv) {
  const proc = Bun.spawn(argv, { stdout: 'pipe', stderr: 'pipe' })
  return { stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => { try { proc.kill() } catch {} } }
}

/**
 * A process's two pipes as one sequence of `{ stream, text }` lines, in the
 * order each line ARRIVED. Ends when both pipes close or `signal` aborts, and
 * kills the process either way: an abandoned `docker logs -f` runs until the
 * container stops, which on a healthy app is never.
 */
export async function* followLines(proc, signal) {
  const queue = []
  let wake = null, open = 2
  const push = (item) => { queue.push(item); wake?.(); wake = null }

  const pump = async (pipe, stream) => {
    // A character split across two reads must not become two U+FFFDs.
    const decoder = new TextDecoder()
    let held = ''
    try {
      for await (const bytes of pipe) {
        held += decoder.decode(bytes, { stream: true })
        const lines = held.split('\n')
        held = lines.pop()
        for (const text of lines) push({ stream, text })
      }
      held += decoder.decode()
      if (held) push({ stream, text: held })
    } catch {} finally { open--; push(null) }
  }
  pump(proc.stdout, 'stdout')
  pump(proc.stderr, 'stderr')

  const stop = () => { proc.kill(); push(null) }
  signal?.addEventListener('abort', stop, { once: true })
  try {
    while (!signal?.aborted) {
      while (queue.length) { const item = queue.shift(); if (item) yield item }
      if (open === 0) break
      await new Promise(resolve => { wake = resolve })
    }
  } finally {
    signal?.removeEventListener('abort', stop)
    proc.kill()
  }
}

const VOLUME_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/
const MOUNT_PATH  = /^\/[^:,]*$/

/**
 * The volumes beside `data` (`FJS-D2529`), refused by the rules Basecamp's
 * `volumesProblem` holds them to: this process is reached by whatever can sign
 * a request, and a name that is not one path segment is a bind of some other
 * directory on the box. Two mounts at one path, or one inside another, start a
 * container where the later mount hides the earlier one's files.
 *
 * @param {unknown} volumes `[{ name, path }]`, or absent
 * @param {unknown} volumePath where the `data` volume is mounted
 * @returns {Array<{ name: string, path: string }>}
 */
export function checkVolumes(volumes, volumePath) {
  if (volumes == null) return []
  if (!Array.isArray(volumes)) throw new Error(`volumes must be a list of { name, path } — got '${JSON.stringify(volumes)}'`)
  if (!volumes.length) return []
  if (volumePath == null) throw new Error(`volumes mounts ${volumes.length} volume(s) beside 'data', and there is no volumePath for 'data'`)
  const trim  = (path) => posix.normalize(path).replace(/\/+$/, '') || '/'
  const under = (outer, inner) => inner.startsWith(outer === '/' ? '/' : `${outer}/`)
  const taken = [['data', trim(String(volumePath))]]
  const out   = []
  for (const [i, entry] of volumes.entries()) {
    if (entry == null || typeof entry !== 'object' || typeof entry.name !== 'string' || typeof entry.path !== 'string')
      throw new Error(`volumes.${i} must be { name, path }`)
    const { name, path } = entry
    if (name === 'data') throw new Error(`volumes.${i}: 'data' is the volume at volumePath; name this one something else`)
    if (!VOLUME_NAME.test(name)) throw new Error(`volumes.${i}: '${name}' must be lowercase letters, digits, '-' and '_', starting with a letter or digit`)
    if (taken.some(([other]) => other === name)) throw new Error(`volumes: '${name}' is named twice`)
    if (!MOUNT_PATH.test(path) || path.split('/').includes('..'))
      throw new Error(`volumes '${name}': '${path}' must be an absolute path with no ':', ',' or '..'`)
    const at = trim(path)
    for (const [other, otherAt] of taken) {
      if (at === otherAt) throw new Error(`volumes '${name}' mounts at ${at}, where '${other}' already does`)
      if (under(otherAt, at)) throw new Error(`volumes '${name}' at ${at} is inside '${other}' at ${otherAt}`)
      if (under(at, otherAt)) throw new Error(`volumes '${name}' at ${at} holds '${other}' at ${otherAt}`)
    }
    taken.push([name, at])
    out.push({ name, path: at })
  }
  return out
}

/**
 * The names of the volumes beside `data` a backup or restore carries
 * (`FJS-D2529`), from the deploy's own `volumes` key; a `path` is not read,
 * since neither touches a mount point. Absent is none.
 *
 * @param {unknown} volumes `[{ name }]`, or absent
 * @returns {string[]}
 */
export function volumeNames(volumes) {
  if (volumes == null) return []
  if (!Array.isArray(volumes)) throw new Error(`volumes must be a list of { name } — got '${JSON.stringify(volumes)}'`)
  const names = []
  for (const [i, entry] of volumes.entries()) {
    const name = entry?.name
    if (typeof name !== 'string' || !VOLUME_NAME.test(name) || name === 'data') throw new Error(`volumes.${i} must be { name } naming a volume other than 'data'`)
    if (names.includes(name)) throw new Error(`volumes: '${name}' is named twice`)
    names.push(name)
  }
  return names
}

const GROUP_NETWORK = /^fjs-g-[a-z0-9]{1,32}$/
const NETWORK_ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/

/**
 * The group network an App joins and the name its siblings reach it by
 * (`FJS-D2530`), or null for an App in no group, which stays on the default
 * bridge. A key this Outpost does not know is refused rather than ignored: a
 * sibling Basecamp addresses some other way would start unreachable and
 * nothing would say so.
 *
 * @param {unknown} network `{ name, alias }`, or absent
 * @returns {{ name: string, alias: string } | null}
 */
export function checkNetwork(network) {
  if (network == null) return null
  if (typeof network !== 'object' || Array.isArray(network)) throw new Error(`network must be { name, alias } -- got '${JSON.stringify(network)}'`)
  const extra = Object.keys(network).filter(k => k !== 'name' && k !== 'alias')
  if (extra.length) throw new Error(`network.${extra[0]} is not something this Outpost can do; upgrade it`)
  const { name, alias } = /** @type {Record<string, unknown>} */ (network)
  if (typeof name !== 'string' || !GROUP_NETWORK.test(name)) throw new Error(`network.name '${name}' is not a group network: 'fjs-g-' and up to 32 lowercase letters or digits`)
  if (typeof alias !== 'string' || !NETWORK_ALIAS.test(alias)) throw new Error(`network.alias '${alias}' is not a service name: letters, digits, '.', '-' and '_', starting with a letter or digit`)
  return { name, alias }
}

/**
 * The run config `deploy` would refuse, refused without touching the machine.
 * `/deploy` asks this before it re-points Caddy: a refusal after the route has
 * moved to the new port leaves the old container running behind a route that
 * dials nothing.
 */
export function checkRunConfig(config = {}) {
  if (config.volumePath != null && !/^\/[^:,]*$/.test(String(config.volumePath)))
    throw new Error(`volumePath must be an absolute path with no ':' or ',' — got '${config.volumePath}'`)
  checkVolumes(config.volumes, config.volumePath)
  checkNetwork(config.network)
  if (config.cpuLimit != null && !(Number(config.cpuLimit) > 0))
    throw new Error(`cpuLimit must be a number of CPUs above 0 — got '${config.cpuLimit}'`)
  if (config.memLimitMb != null && !(Number.isInteger(Number(config.memLimitMb)) && Number(config.memLimitMb) >= 6))
    throw new Error(`memLimitMb must be a whole number of MiB, at least 6 — got '${config.memLimitMb}'`)
  if (config.command != null && !(Array.isArray(config.command) && config.command.every(arg => typeof arg === 'string')))
    throw new Error(`command must be a list of arguments, each a string — got '${JSON.stringify(config.command)}'`)
  checkStopGrace(config.stopGrace)
  checkHealthTimeout(config.healthTimeout)
}

/**
 * The swap `deploy` would refuse, refused before the build. Start-first
 * publishes the new container on a port Docker picks (`FJS-D1837`), so only
 * a route can follow it: an app reached by its raw port, or one that declares
 * that port open (`exposes_port`), would lose its address on every release.
 * With no health path the overlap's only check is running for five seconds,
 * and the route would move to a container still migrating or not yet listening.
 */
export function checkSwap({ swap = 'stop-first', loopback = false, exposesPort = false, port = null, path = null } = {}) {
  if (swap !== 'stop-first' && swap !== 'start-first')
    throw new Error(`swap is 'stop-first' or 'start-first' — got '${swap}'`)
  if (swap !== 'start-first') return
  if (exposesPort) throw new Error('a start-first swap moves the port, and this app declares its port open (exposes_port) — it swaps stop-first')
  if (!loopback || !port) throw new Error('a start-first swap moves the port, so it needs a published port and a hostname or path Caddy routes to it')
  if (path == null) throw new Error('a start-first swap moves the route once the new container answers, so it needs a health path (healthCheck) to ask — it swaps stop-first')
}

/** How often `deploy` asks a new container (`swap.js`'s one probe), and for
 *  how long an app with no health path must stay up. How long it keeps asking
 *  is the release's `healthTimeout`, a deadline (`healthBudgetS`); `now` and
 *  `sleep` are the clock a test replaces, and an `attempts` given here stops
 *  the asking sooner, for a test. */
const HEALTH = { intervalMs: HEALTH_INTERVAL_S * 1000, settleMs: 5_000 }

/** How long an app with no health path must stay up, unrestarted, before its
 *  `_replaced` is removed (`FJS-3853`). One `State.Running` read the instant
 *  after `docker run` passes a process that crashes a second later, and
 *  `--restart unless-stopped` then hides the crash loop as "running". */
export const SETTLE_MS = HEALTH.settleMs

/** How long a SIGTERM waits for in-flight per-app work (`FJS-3865`). The unit
 *  sets no TimeoutStopSec, so systemd's default 90s is the hard kill; this
 *  stays well under it. */
export const DRAIN_MS = 60_000
const BEAT_TIMEOUT_MS = 3_000

/** The host port an app declared reachable from outside (`FJS-D930`), on its
 *  container. The install's `inet basecamp` table drops every other one. */
export const EXPOSED_LABEL = 'fjs.exposed-port'
const EXPOSED_SET   = 'inet basecamp exposed'

/** The container's identity. The NAME is for `docker ps` and carries slugs a
 *  person can rename; this label carries the App's id, which cannot change, so
 *  every lookup asks for the label and a rename never orphans a container. */
const APP_LABEL = 'fjs.app'
const GROUP_LABEL = 'fjs.group'
// Which Release a container was started from. A revert with Basecamp down reads
// it to know which cached record is live: the newest record is only the newest
// one written, and a revert writes one too (`FJS-D2231`).
export const RELEASE_LABEL = 'fjs.release'

/** What the daemon says of a container's life, in one format both readers use
 *  (`FJS-3853`): whether the swap settled and whether the heartbeat reports a
 *  crash. No field holds a space, so a line splits on whitespace. */
const STATE_FORMAT = '{{.Name}} {{.State.Running}} {{.State.StartedAt}} {{.RestartCount}} {{.State.OOMKilled}} {{.State.ExitCode}}'

/** `STATE_FORMAT` for every name in ONE `docker inspect`, so N containers cost
 *  one process. Answers a Map of name to state, holding only the names the
 *  daemon answered: a container removed since it was listed is absent, and a
 *  failed inspect is an empty Map -- the caller's `null`, never a zero. */
async function readStates(run, names, opts) {
  const states = new Map()
  if (!names.length) return states
  const r = await run(['docker', 'inspect', '--format', STATE_FORMAT, ...names], opts)
  for (const line of String(r.stdout ?? '').split('\n')) {
    const [name, running, startedAt, restarts, oom, exit] = line.trim().split(/\s+/)
    if (!name || exit === undefined) continue
    states.set(name.replace(/^\//, ''), {
      running: running === 'true', startedAt, restarts: Number(restarts), oomKilled: oom === 'true', exitCode: Number(exit),
    })
  }
  return states
}

/** `fjs--<project>-<env>-<app>-<first 8 of the id>`, the shape `docker ps`
 *  reads at a glance. The double dash is where the user-chosen slugs begin; the
 *  id's head keeps two apps with the same slugs on one box from colliding. */
export function containerName({ appId, project, environment, appSlug }) {
  const part = (text) => String(text).toLowerCase().replace(/[^a-z0-9-]/g, '-')
  return `fjs--${[project, environment, appSlug].map(part).join('-')}-${part(String(appId).slice(0, 8))}`
}

// ─── restore ─────────────────────────────────────────────────────────────────
// The extract runs in a throwaway container holding only the data and the
// archive, read-only, with no network: a tar entry naming `../etc` or an
// absolute path writes into that container's own filesystem, which goes with
// it. busybox's tar detects gzip on its own.
const RESTORE_IMAGE = 'busybox:1.36'
// Exit 3 is the refusal. Overwrite empties the directory first rather than
// extracting over it: a `-wal` left from the old database beside a new one is
// replayed into it on the next open.
//
// An archive of an app with volumes beside `data` (`FJS-D2529`) carries
// each as `volumes/<name>/` and lists them in a `volumes.json` that is the
// archive's FIRST entry; a `volumes/` anywhere else is the app's own data. The
// marker is held to the volumes the caller named before anything is emptied
// (exit 5): a volume the archive lacks would stay as it was beside data from
// another moment, and one the app lacks would be extracted into `data`. The
// volumes move out of `data` by rename, so `$D` and `$V` sit in one mount.
//
// Every byte of the archive is read (exit 6) before anything is emptied. A
// listing is not enough: busybox seeks past the content of a plain tar, so a
// truncated one lists clean.
export const RESTORE_SCRIPT = `set -e
D=\${FRONTIER_DATA:-/data}
V=\${FRONTIER_VOLUME_ROOT:-}
want=\${FRONTIER_VOLUMES:-}
have=
first=$(tar -tf /restore 2>/dev/null | head -n 1)
case "$first" in
  volumes.json|./volumes.json)
    have=$(tar -xOf /restore "$first" | tr -d '[]" \\t\\r\\n' | tr ',' ' ')
    for n in $have; do
      case "$n" in *[!a-z0-9_-]*|[_-]*) echo "the archive's volumes.json names '$n', which is not a volume name -- nothing was restored" >&2; exit 5;; esac
    done ;;
esac
for n in $have; do
  case " $want " in *" $n "*) ;; *) echo "the archive holds volume '$n', which this app does not have -- nothing was restored" >&2; exit 5;; esac
done
for n in $want; do
  case " $have " in *" $n "*) ;; *) echo "the archive holds no volume '$n', so that volume would be left as it is -- nothing was restored" >&2; exit 5;; esac
done
full=
[ -z "$(ls -A "$D")" ] || full=1
for n in $want; do [ -z "$(ls -A "$V/$n" 2>/dev/null)" ] || full=1; done
if [ -n "$full" ]; then
  [ "$FRONTIER_OVERWRITE" = 1 ] || { echo "the directory already holds files" >&2; exit 3; }
fi
tar -xOf /restore >/dev/null || { echo "the archive cannot be read -- nothing was restored" >&2; exit 6; }
if [ -n "$full" ]; then
  find "$D" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  for n in $want; do rm -rf "$V/$n"; done
fi
tar -xf /restore -C "$D"
if [ -n "$have" ]; then
  mkdir -p "$V"
  for n in $have; do
    [ -d "$D/volumes/$n" ] || mkdir -p "$D/volumes/$n"
    rm -rf "$V/$n"
    mv "$D/volumes/$n" "$V/$n"
  done
  rm -f "$D/volumes.json"
  rmdir "$D/volumes" 2>/dev/null || true
fi
find "$D" $(for n in $want; do echo "$V/$n"; done) -type f -exec stat -c %s {} + | awk '{ n++; b += $1 } END { printf "%.0f %.0f\\n", n, b }'`
// A multi-GB archive is minutes of disk, and the runner's default would kill
// it partway with the data half written.
const RESTORE_TIMEOUT_MS = 3_600_000
// Databases restored from a replica, into the data directory beside whatever else it
// holds: a replica carries the `.db` files alone, so emptying it would
// delete uploads nothing can bring back. Each one replaces its own file and
// that file's -wal and -shm, which would otherwise be replayed into it. A name
// that exists is exit 3 unless overwrite. The copy lands as `.partial`, which
// Litestream's `*.db` does not match, and takes the directory's owner, since the
// app may run as its own uid. Every copy is made before any live file is
// touched, so a full disk leaves the databases as they were. The last line is `<files> <bytes>`.
const filesScript = (src) => `set -e
owner=$(stat -c %u:%g /data)
if [ "$FRONTIER_OVERWRITE" != 1 ]; then
  for f in ${src}/*.db; do
    n=$(basename "$f")
    [ ! -e "/data/$n" ] || { echo "/data/$n already exists" >&2; exit 3; }
  done
fi
files=0; bytes=0
trap 'for f in ${src}/*.db; do rm -f "/data/$(basename "$f").partial"; done' EXIT
for f in ${src}/*.db; do
  n=$(basename "$f")
  cp "$f" "/data/$n.partial"
  chown "$owner" "/data/$n.partial"
done
for f in ${src}/*.db; do
  n=$(basename "$f")
  rm -f "/data/$n-wal" "/data/$n-shm"
  mv "/data/$n.partial" "/data/$n"
  files=$((files + 1)); bytes=$((bytes + $(stat -c %s "/data/$n")))
done
echo "$files $bytes"`
const FILES_SCRIPT = filesScript('/restore')
// Exit 3 out of `filesScript`, naming the database it found.
const holdsAlready = (dir, stderr) =>
  new Error(`${dir} already holds ${(stderr ?? '').trim().replace(/^\/data\/| already exists$/g, '')} — send overwrite: true to replace it`)
// A wrapped `.db` (`FJS-D1724`): the archive holds one database and the
// volume holds others, so it unpacks inside the container and replaces only
// the files it names. With no top-level `.db` the copy loop would see its own
// unmatched glob.
const ARCHIVE_FILES_SCRIPT = `set -e
mkdir /unpacked
tar -xf /restore -C /unpacked
ls /unpacked/*.db >/dev/null 2>&1 || { echo "the archive holds no .db at its top level" >&2; exit 1; }
${filesScript('/unpacked')}`

// Where a drill's copy is mounted in the app's image: a path of its own, so
// the image's `db/` and the schema in it stay visible.
const DRILL_MOUNT = '/fjs-drill'
// Every row of every model read through the client; a large app is minutes.
const VERIFY_TIMEOUT_MS = 1_800_000

// ─── Studio over a staged copy ───────────────────────────────────────────────
// The staged directory is mounted here and the socket is made inside it, so the
// one bind both hands Studio the copy and hands Outpost the socket.
export const STUDIO_MOUNT  = '/fjs-studio'
export const STUDIO_SOCKET = 'studio.sock'
// What `litestone studio --help` must name: an image built before them would
// start a Studio Outpost could never reach and fail as a socket wait.
export const STUDIO_FLAGS  = ['--redact', '--socket', '--copy']
// The kernel's sun_path is 108 bytes with its terminator. Bun binds a longer
// path and nothing can connect to it.
const SOCKET_PATH_MAX   = 107
const STUDIO_WAIT_MS    = 60_000
const STUDIO_PROBE_MS   = 120_000

// ─── a read-only copy ────────────────────────────────────────────────────────
// `--internal` drops everything the copy sends past the bridge, so its jobs,
// mail and webhooks reach nothing, while the host still dials its address.
// It does NOT stop the copy reaching the host itself on the bridge's gateway
// address: a host listener on every interface (sshd, this command port,
// Caddy's 80/443 and every app behind it) answers it. The install's firewall
// drops that by the bridge's interface name (`installScript()` in basecamp's
// enrollment.ts), so renaming COPY_BRIDGE reopens it; a box the install did
// not build has no such rule.
const COPY_NETWORK = 'fjs-copy'
const COPY_BRIDGE  = 'fjs-copy0'
// Not `fjs.app`: every lookup by that label (the swap, `/stop`, the exposed
// set, a data-directory removal) would take a copy for the App's release.
const COPY_LABEL     = 'fjs.copy'
const COPY_DIR_LABEL = 'fjs.copy.dir'
// The port its API listens on: nothing else remembers it, and the route needs
// it again each time the container's address changes.
const COPY_PORT_LABEL = 'fjs.copy.port'
// The address the copy was started with, so the next copy can pick one no
// copy holds; a restart gives a container without `--ip` whatever is free.
const COPY_IP_LABEL   = 'fjs.copy.ip'
// The one header a copy-aware junction sets on every answer. An image on an
// older framework ignores the variable and runs writable over the copy.
const READ_ONLY_HEADER = 'x-frontier-read-only'

// ─── backup ──────────────────────────────────────────────────────────────────
// The data is mounted read-only and the container has no network, so the
// capture cannot change the app's data or send it anywhere. The archive is
// written under a `.partial` name and renamed, so a tar that dies partway never
// leaves a file that reads as a finished backup; `umask 077` because the
// archive holds whatever the app keeps, including secrets it stored itself.
// The container runs as root, so the archive is handed to `FRONTIER_OWNER`, the
// Outpost's own uid, or an Outpost that is not root cannot read it to upload.
// The container the app runs in keeps writing, and a write landing while tar
// reads can leave the database from one moment beside a `-wal` from another.
// The file list (name, size, mtime) is taken before and after each tar, and a
// tar that saw anything move is thrown away and taken again; data that
// never holds still for five tries exits 4 rather than archive a split copy.
// A tar that fails is one of those tries, since a file removed mid-read fails it.
// The last line is `<bytes> <files>`.
//
// With `FRONTIER_VOLUMES`, each volume beside `data` is mounted read-only at
// `/volumes/<name>` and rides as `volumes/<name>/` after a `volumes.json`
// listing them (`FJS-D2529`), the marker first so a restore reads it without
// a pass over the whole archive. A `data` already holding either name at its
// top would be read back as a volume, so it is refused (exit 5). With none the
// tar is the one every earlier archive was made by.
export const BACKUP_SCRIPT = `set -e
umask 077
src=/data; more=
if [ -n "\${FRONTIER_VOLUMES:-}" ]; then
  for top in volumes volumes.json; do
    [ ! -e "/data/$top" ] && [ ! -L "/data/$top" ] || { echo "the data volume holds a top-level $top, the name the other volumes ride under in its archive -- move it to back this app up" >&2; exit 5; }
  done
  printf '%s' "$FRONTIER_VOLUMES_JSON" > /volumes.json
  src="/data /volumes"; more="volumes.json volumes"
fi
state() { find $src -type f -exec stat -c '%n %s %y' {} + | sort; }
take() {
  if [ -n "$more" ]; then
    (cd /data && tar -czf "/out/$FRONTIER_NAME.partial" $(for m in $more; do echo "../$m"; done) .)
  else
    tar -czf "/out/$FRONTIER_NAME.partial" -C /data .
  fi
}
trap 'rm -f "/out/$FRONTIER_NAME.partial"' EXIT
tries=0
while :; do
  before=$(state)
  failed=0
  take || failed=$?
  [ "$failed" != 0 ] || [ "$before" != "$(state)" ] || break
  tries=$((tries + 1))
  if [ "$tries" -ge 5 ]; then
    [ "$failed" = 0 ] || exit "$failed"
    echo "the data kept changing under the tar" >&2; exit 4
  fi
done
mv "/out/$FRONTIER_NAME.partial" "/out/$FRONTIER_NAME"
[ -z "\${FRONTIER_OWNER:-}" ] || chown "$FRONTIER_OWNER" "/out/$FRONTIER_NAME"
echo "$(stat -c %s "/out/$FRONTIER_NAME") $(find $src -type f | wc -l) $(sha256sum "/out/$FRONTIER_NAME" | cut -d ' ' -f 1)"`
const BACKUP_TIMEOUT_MS = 3_600_000
// The archive streams off disk; an hour covers a multi-GB one on a slow link,
// and the signed URL Basecamp mints outlives both this and the tar.
const UPLOAD_TIMEOUT_MS = 3_600_000

// The fetch of an archive a restore names by URL: an hour, as the upload's.
const FETCH_TIMEOUT_MS = 3_600_000
const SHA256 = /^[0-9a-f]{64}$/

/** `<app>-<instant>.tar.gz`, the name `backup` gives an archive; `.partial` and
 *  an image export's `image-…` are not archives. */
const ARCHIVE_NAME = /^(.+)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.tar\.gz$/

/**
 * Every archive `backup` left in `dir`, oldest first. `at` is the instant in
 * the name put back into ISO, because a copied archive's mtime is the copy's.
 * An archive whose app no longer exists is listed like any other: Basecamp
 * keeps no row for it, and this listing is the only way it is found.
 */
export async function archivesIn(dir) {
  const names = await readdir(dir).catch(err => { if (err.code === 'ENOENT') return []; throw err })
  const out = []
  for (const name of names.sort()) {
    const m = ARCHIVE_NAME.exec(name)
    if (!m) continue
    const info = await stat(`${dir}/${name}`).catch(() => null)
    if (!info?.isFile()) continue
    const at = m[2].replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z')
    out.push({ app_id: m[1], name, path: `${dir}/${name}`, bytes: info.size, at })
  }
  return out
}

// A copy's machine loads the release image from the bucket and names it by the
// archive's sha256. A release image id differs between a containerd image store
// and the classic one, so the release's own id is never the name here.
const COPY_IMAGE = 'fjs-copy-image'

/** What a bucket said, short enough for a row: its XML `Code` and `Message`
 *  when it answered S3's shape, the first line of the body otherwise. */
function bucketSaid(status, text) {
  const code    = /<Code>([^<]*)<\/Code>/.exec(text)?.[1]
  const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1]
  const said    = code ? `${code}${message ? `: ${message}` : ''}` : text.trim().split('\n')[0].slice(0, 200)
  return `${status}${said ? ` ${said}` : ''}`
}

/** A pre-signed URL a body is PUT to: http(s) and nothing else. */
function checkUploadUrl(uploadUrl) {
  let parsed
  try { parsed = new URL(uploadUrl) } catch { throw new Error('upload_url is not a URL') }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`upload_url is ${parsed.protocol}, not http(s)`)
}

/** `image` without the tag or digest it carries, so another digest can be put
 *  on it. A colon before the last slash is a registry's port. */
const untagged = (image) => image.split('@')[0].replace(/:[^:/]+$/, '')

/** Refuses a clone whose bun.lock names a tarball by bytes it no longer
 *  holds: the cache that outlives the checkout would install the old copy. */
function refuseStaleTarballs(root) {
  const stale = staleTarballs(root)
  if (!stale.length) return
  throw new Error(`${stale.join(', ')} ${stale.length === 1 ? 'is not the tarball' : 'are not the tarballs'} bun.lock recorded. `
    + 'bun install keeps the old integrity for a file repacked under the same name, '
    + 'so a repacked tarball needs a new file name, installed and committed with its bun.lock')
}

/** The one install a checkout gets before it is built, in the app's folder. Bun
 *  widens it to the whole workspace when that folder is a member, whose
 *  lockfile is then at the checkout root. */
async function installStep({ docker, box, dir, path }) {
  const rel   = path != null ? `/${path}` : ''
  const roots = [...new Set([inCheckout(dir, `${dir}${rel}`), dir])]
  for (const root of roots) refuseStaleTarballs(root)
  const locked = roots.some(root => ['bun.lock', 'bun.lockb'].some(l => existsSync(`${root}/${l}`)))
  await docker([...box(['-w', `/src${rel}`]), 'bun', 'install', ...(locked ? ['--frozen-lockfile'] : [])], { timeoutMs: 900_000 })
}

/**
 * An app's variables as `docker run` flags and the client's environment.
 * Values ride in the environment and argv names the key alone, since argv is
 * readable by every user off /proc/*\/cmdline. A name the client reads itself
 * (PATH, HOME, DOCKER_HOST) or this process already holds would redirect the
 * client or be shadowed, so those stay inline.
 */
function splitEnv(env) {
  const args = [], clientEnv = {}
  for (const [key, value] of Object.entries(env ?? {})) {
    if (!ENV_NAME.test(key)) throw new Error(`env: ${JSON.stringify(key)} is not a variable name`)
    if (key in process.env || /^(DOCKER_|BUILDKIT_|COMPOSE_|LD_)/.test(key)) args.push('-e', `${key}=${value}`)
    else { args.push('-e', key); clientEnv[key] = String(value) }
  }
  return { args, clientEnv }
}

export function createDocker({
  run = spawnRun, stream = spawnStream, fetch: fetchFn = globalThis.fetch, workDir = '/var/lib/outpost/builds', health = HEALTH,
  appsDir = layout().apps, namesDir = `${appsDir.replace(/\/+$/, '')}/../names`,
  restoreDir = '/var/lib/outpost/restore', backupDir = '/var/lib/outpost/backups',
  restoreBeganDir = '/var/lib/outpost/restore-began',
  uidFile = '/var/lib/outpost/uids.json', deployKeyDir = '/var/lib/outpost/deploy-keys',
  uid = () => process.getuid?.(), gid = () => process.getgid?.(), studioWaitMs = STUDIO_WAIT_MS,
} = {}) {

  /** The app's host uid, made and recorded on its first ask. Read, chosen and
   *  written with no await between, so two releases at once cannot take one. */
  function appUid(appId) {
    let table = {}
    try { table = JSON.parse(readFileSync(uidFile, 'utf8')) } catch (err) {
      if (err.code !== 'ENOENT') throw new Error(`${uidFile} could not be read, so no uid is handed out: ${err.message}`)
    }
    if (Number.isInteger(table[appId])) return table[appId]
    table[appId] = Math.max(APP_UID_BASE - 1, ...Object.values(table).filter(Number.isInteger)) + 1
    writeFileSync(`${uidFile}.partial`, JSON.stringify(table, null, 2) + '\n', { mode: 0o600 })
    renameSync(`${uidFile}.partial`, uidFile)
    return table[appId]
  }

  /** Who a Studio container runs as (`FJS-D2514`, amended). A fleet Outpost
   *  is root, and its own uid:gid would hand Studio root: there it is the App's
   *  own host uid, which already owns the App's live data, and `owner` is the
   *  uid the staged copy is handed to. Anywhere else, Outpost's own uid:gid. */
  function studioUser(appId) {
    const own = uid(), group = gid()
    if (own == null || group == null) throw new Error('Studio runs as Outpost\'s own user or the App\'s, and this platform reports no uid')
    if (own !== 0) return { user: `${own}:${group}`, owner: null }
    const app = appUid(appId)
    if (!Number.isInteger(app) || app <= 0) throw new Error(`${appId}'s host uid is ${app}, and Studio never runs as root (FJS-D2514)`)
    return { user: `${app}:${app}`, owner: app }
  }

  function checkAppId(appId) {
    if (typeof appId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(appId))
      throw new Error(`app_id '${appId}' is not a plain name`)
  }

  /**
   * The archive a caller's `path` names, which must be one `backup` wrote for
   * this app directly under `backupDir` (`FJS-D943`'s fixed root): a signature
   * proves Basecamp sent the path, not that it is one to read or delete. A
   * symlink is followed to where it lands. A bare file name is taken under
   * `backupDir`: once an upload lands the row holds the object key, and the
   * hub never knew this directory. `file` is null when no such file is there,
   * checked by the name it was asked by; `root` is null with no `backupDir`.
   */
  async function archiveOf(appId, path) {
    checkAppId(appId)
    if (typeof path !== 'string' || !path) throw new Error('path is required')
    const root = await realpath(backupDir).catch(() => null)
    if (!root) return { root: null, file: null }
    const asked = path.includes('/') ? path : `${root}/${path}`
    const file  = await realpath(asked).catch(() => null)
    const named = file ?? `${await realpath(dirname(asked)).catch(() => dirname(asked))}/${basename(asked)}`
    const m = ARCHIVE_NAME.exec(basename(named))
    if (dirname(named) !== root || m?.[1] !== appId)
      throw new Error(`${path} is not a backup of ${appId} on this machine`)
    return { root, file }
  }

  /** The app's data directory, bind-mounted at its volumePath (`FJS-D1544`).
   *  `make` before a mount: docker refuses a bind source that is not there and
   *  creates nothing. */
  async function dataDir(appId, { make = false } = {}) {
    checkAppId(appId)
    const dir = `${appsDir}/${appId}/data`
    if (/[,:]/.test(dir)) throw new Error(`'${dir}' has a ':' or ',' that a mount cannot carry`)
    if (make) await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  /** A volume beside `data`, `apps/<app>/volumes/<name>/` (`FJS-D2529`),
   *  bind-mounted at its own path. The name was held to one segment by
   *  `checkVolumes`; asked again here because a backup or restore reaches this
   *  without a run config. */
  async function volumeDir(appId, name, { make = false } = {}) {
    checkAppId(appId)
    if (typeof name !== 'string' || !VOLUME_NAME.test(name) || name === 'data') throw new Error(`'${name}' is not a volume name`)
    const dir = `${appsDir}/${appId}/volumes/${name}`
    if (/[,:]/.test(dir)) throw new Error(`'${dir}' has a ':' or ',' that a mount cannot carry`)
    if (make) await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  /** On disk because `reconcile` runs after a restart, and a `_replaced` with
   *  nothing live beside it otherwise reads as a swap that did not finish. */
  function stayedDownMark(appId) {
    checkAppId(appId)
    return `${appsDir}/${appId}/stayed-down`
  }

  async function markStayedDown(appId) {
    await mkdir(`${appsDir}/${appId}`, { recursive: true, mode: 0o700 })
    writeFileSync(stayedDownMark(appId), new Date().toISOString(), { mode: 0o600 })
  }

  /** `names/<slug>-<id8> -> ../apps/<app>`, the readable way to an app's data
   *  directory, whose own name is a uuid. Cosmetic: the uuid stays the key, so a
   *  link that cannot be made never fails a release. */
  async function nameLink(appId, appSlug) {
    try {
      const part = String(appSlug).toLowerCase().replace(/[^a-z0-9-]/g, '-')
      const link = `${namesDir}/${part}-${appId.slice(0, 8)}`
      await mkdir(namesDir, { recursive: true })
      await rm(link, { force: true })
      await symlink(`${relative(namesDir, appsDir)}/${appId}`, link)
    } catch { /* the directory is there either way */ }
  }

  /** The base64 MD5 a PUT to a locked bucket must carry, read as a stream. */
  async function md5Of(path) {
    const md5 = createHash('md5')
    for await (const chunk of Bun.file(path).stream()) md5.update(chunk)
    return md5.digest('base64')
  }

  /** PUT one file to a pre-signed URL, streamed. Answered, never thrown: the
   *  file exists whether or not the far side took it. A bucket with Object
   *  Lock refuses a PUT with no Content-MD5 (`FJS-4218`); the URL leaves that
   *  header unsigned, so it is added here. */
  async function putFile(uploadUrl, path) {
    try {
      const md5 = await md5Of(path).catch(() => null)
      const res = await fetchFn(uploadUrl, {
        method: 'PUT', body: Bun.file(path), headers: { 'content-type': 'application/gzip', ...(md5 ? { 'content-md5': md5 } : {}) },
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      })
      if (res.ok) return { uploaded: true }
      return { uploaded: false, upload_error: bucketSaid(res.status, await res.text().catch(() => '')) }
    } catch (err) {
      return { uploaded: false, upload_error: err?.message ?? String(err) }
    }
  }

  // A container holding the directory is a SQLite writer with the file open,
  // and a stopped one starts again onto whatever a restore left. `/stop`
  // removes both the app and its `_replaced`. Filtered by the host source:
  // `volume=/db` matches every app on the box that mounts `/db`.
  async function refuseHeld(appId) {
    const dir     = await dataDir(appId)
    const holders = await run(['docker', 'ps', '-a', '--filter', `volume=${dir}`, '--format', '{{.Names}}'])
    if (holders.exitCode !== 0) throw new Error(`docker ps failed (exit ${holders.exitCode}): ${(holders.stderr ?? '').trim()}`)
    const held = holders.stdout.trim().split('\n').filter(Boolean)
    if (held.length) throw new Error(`${dir} is held by ${held.join(', ')} — stop the app before restoring into it`)
    return dir
  }

  /** Whether the image declares a user other than root. An image that runs as
   *  root is left so: it may need root to bind its port, and a uid would not
   *  confine a root process anyway. */
  async function runsUnprivileged(ref) {
    const user = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .Config.User}}', ref]) || '""')
    return !!user && !/^(root|0)(:|$)/.test(user)
  }

  /** Run a docker command, or throw with what the machine actually said. A
   *  route turns that into an error the caller reads; swallowing it here is
   *  how a deploy reports success having done nothing (`FJS-257`). */
  async function docker(args, opts) {
    const result = await run(['docker', ...args], opts)
    if (result.exitCode !== 0) {
      const said = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ')
      throw new Error(`docker ${args[0]} failed (exit ${result.exitCode}): ${said}`)
    }
    return result.stdout.trim()
  }

  /** Run git, or throw with what it said. A clone that failed and was ignored
   *  built whatever the work directory last held, or nothing, and reported the
   *  release as built. */
  async function git(args, { env } = {}) {
    const result = await run(['git', ...args], { timeoutMs: 600_000, ...(env ? { env } : {}) })
    if (result.exitCode !== 0) {
      const said = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ')
      const verb = args[0] === '-C' ? args[2] : args[0]
      throw new Error(`git ${verb} failed (exit ${result.exitCode}): ${said}`)
    }
    return result.stdout
  }

  /** git's environment for an app's clone. No prompt: a key the forge refuses
   *  would otherwise wait on a terminal this process does not have until the
   *  timeout. A host key is taken on first sight and pinned after. */
  function gitEnv(keyPath) {
    if (keyPath.includes("'")) throw new Error(`deploy key path ${keyPath} contains a quote`)
    return {
      GIT_SSH_COMMAND:     `ssh -i '${keyPath}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`,
      GIT_TERMINAL_PROMPT: '0',
    }
  }

  /** How to name the bytes on the command line.
   *
   *  `name@sha256:…` is a REPO digest — what a registry answered when the image
   *  was pushed or pulled. An image built on this machine has never been
   *  pushed, so `digestOf` reports its Id instead, and `name@<id>` is a
   *  reference no daemon can resolve: docker reads it as a pull, and a release
   *  that had just built successfully failed with *pull access denied for
   *  <name>*. Every V1 build-on-the-machine deploy did this, and nothing ran
   *  the path — basecamp's own drive injects a fake docker (`FJS-919`).
   *
   *  A bare id IS a reference the daemon takes, so the local case addresses the
   *  bytes directly and the registry case keeps `name@digest`. Asked of the
   *  daemon rather than guessed at: both are `sha256:…` and nothing in the
   *  string says which one this is. */
  async function reference(image, digest) {
    if (!isDigest(digest)) return image
    const local = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', digest])
    return local.exitCode === 0 ? digest : `${image}@${digest}`
  }

  /** Whether this daemon holds the image `ref` names. */
  async function holds(ref) {
    return (await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref])).exitCode === 0
  }

  /** A group's network, made on its first sibling's release. Not internal: a
   *  sibling still pulls, mails and calls out. A create that lost a race to a
   *  sibling released at the same moment finds the network the other made. */
  async function groupNetwork(name) {
    if ((await run(['docker', 'network', 'inspect', '--format', '{{.Name}}', name])).exitCode === 0) return
    const made = await run(['docker', 'network', 'create', '--label', `${GROUP_LABEL}=${name}`, name])
    if (made.exitCode === 0) return
    if ((await run(['docker', 'network', 'inspect', '--format', '{{.Name}}', name])).exitCode !== 0)
      throw new Error(`docker network ${name} was not created (exit ${made.exitCode}): ${(made.stderr ?? '').trim()}`)
  }

  /** `items` whose container `docker rm -f` took. A refused batch is retried
   *  one at a time, so a refusal is told apart from the rest; the caller drops
   *  a directory only for what is answered here. */
  async function removedOf(items, nameOf) {
    const rm = names => run(['docker', 'rm', '-f', ...names])
    if (!items.length || (await rm(items.map(nameOf))).exitCode === 0) return items
    const removed = []
    for (const item of items)
      if ((await rm([nameOf(item)])).exitCode === 0) removed.push(item)
    return removed
  }

  /** The group networks `names` are on, read before they are removed. */
  async function groupNetworksOf(names) {
    const seen = await run(['docker', 'inspect', '--format', '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}', ...names])
    return [...new Set(String(seen.stdout ?? '').split(/\s+/).filter(n => GROUP_NETWORK.test(n)))]
  }

  /** The network gone once no container names it, stopped ones included: a
   *  stopped sibling still on it would not start again without it. One left
   *  behind is harmless, the next release finds it, so a failure is not thrown. */
  async function dropIfEmpty(name) {
    const left = await run(['docker', 'ps', '-aq', '--filter', `network=${name}`])
    if (left.exitCode === 0 && !String(left.stdout ?? '').trim()) await run(['docker', 'network', 'rm', name])
  }

  /**
   * The image a read-only copy runs, found in the order that downloads least:
   * the release's digest where this daemon holds it (the App's own machine),
   * the cache tag of an archive already loaded, the archive fetched from its
   * URL, and last the registry reference. A fetched archive is hashed before
   * `docker load` reads it, since a swapped object would otherwise be loaded
   * and run with the copy's data mounted.
   */
  async function copyImage({ image, digest, imageUrl, imageSha256 }) {
    if (imageSha256 !== undefined && (typeof imageSha256 !== 'string' || !SHA256.test(imageSha256)))
      throw new Error('image_sha256 must be the image archive\'s sha256, 64 hex characters')
    if (imageUrl !== undefined) {
      let parsed
      try { parsed = new URL(imageUrl) } catch { throw new Error('image_url is not a URL') }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`image_url is ${parsed.protocol}, not http(s)`)
      if (imageSha256 === undefined) throw new Error('a copy image by url needs the archive\'s sha256, 64 hex characters')
    }
    if (isDigest(digest) && await holds(digest)) return digest
    const tag = imageSha256 === undefined ? null : `${COPY_IMAGE}:${imageSha256}`
    if (tag && await holds(tag)) return tag
    if (imageUrl === undefined) return reference(image, digest)

    await mkdir(restoreDir, { recursive: true, mode: 0o700 })
    const root = await realpath(restoreDir)
    const file = `${root}/image-${imageSha256.slice(0, 12)}-${randomBytes(6).toString('hex')}.tar.gz`
    try {
      const res = await fetchFn(imageUrl, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`the bucket refused the image: ${bucketSaid(res.status, await res.text().catch(() => ''))}`)
      const hash = createHash('sha256')
      await pipeline(
        Readable.fromWeb(res.body),
        async function* (chunks) { for await (const chunk of chunks) { hash.update(chunk); yield chunk } },
        createWriteStream(file, { mode: 0o600 }),
      )
      const got = hash.digest('hex')
      if (got !== imageSha256) throw new Error(`the image fetched is not the one saved (sha256 ${got}, expected ${imageSha256}) — nothing was loaded`)
      // Over stdin: a snap docker client cannot open a file under a dotdir.
      const loaded = await docker(['load'], { timeoutMs: FETCH_TIMEOUT_MS, stdinFile: file })
      const line = loaded.split('\n').map(l => l.trim()).reverse().find(l => /^Loaded image(?: ID)?: \S+/.test(l))
      if (!line) throw new Error(`docker load printed no image: ${loaded.slice(-200)}`)
      await docker(['tag', line.replace(/^Loaded image(?: ID)?: /, ''), tag])
      return tag
    } finally {
      await rm(file, { force: true })
    }
  }

  // Cache tags a serve has found or loaded and not yet run: docker refuses to
  // remove a tag only once a container exists on it.
  const wanted = []
  let dropping = Promise.resolve()

  /** `fn` with `tag` kept from `dropOtherCopyImages`. A removal already under
   *  way is waited out, so `fn` does not find a tag about to go. */
  async function keepingImage(tag, fn) {
    wanted.push(tag)
    try {
      await dropping
      return await fn()
    } finally { wanted.splice(wanted.indexOf(tag), 1) }
  }

  /** Every cache tag but those in use. A tag a running copy holds refuses
   *  removal, which keeps that copy's image. */
  function dropOtherCopyImages(keep) {
    const next = dropping.then(() => dropImages(keep))
    dropping = next.catch(() => {})
    return next
  }

  async function dropImages(keep) {
    const listed = await run(['docker', 'image', 'ls', '--format', '{{.Repository}}:{{.Tag}}', '--filter', `reference=${COPY_IMAGE}`])
    if (listed.exitCode !== 0) return
    for (const tag of String(listed.stdout ?? '').split('\n').map(l => l.trim()).filter(l => l.startsWith(`${COPY_IMAGE}:`) && l !== keep))
      if (!wanted.includes(tag)) await run(['docker', 'image', 'rm', tag])
  }

  /** The bytes of a local image. `Id` rather than `RepoDigests[0]`: an image
   *  built here has never been pushed, so it has no repo digest at all — and
   *  the id IS a sha256 over the config, which is the identity this reports. */
  async function digestOf(image) {
    const id = await docker(['image', 'inspect', '--format', '{{.Id}}', image])
    return isDigest(id) ? id : null
  }

  /**
   * Where the running container answers on this machine: its published port
   * and whether that port is bound to loopback, read off the daemon. `null`
   * when there is no container. A route pushed between releases dials this,
   * because the port the last release published is the one that is live, and
   * the app row's port may have been edited since.
   */
  async function published({ appId }) {
    const { live } = await containersOf(appId)
    return live ? portOf(live) : null
  }

  const portOf = (container) => portIn(run, container)

  /** Running, and — where the app names a path — answering it on the port
   *  this machine published. A process that is up and serving 502s is the
   *  release a running-only check calls healthy. `State.Running` is asked of
   *  the daemon rather than inferred from the fact that `docker run` returned.
   *  `name` asks of one container: a start-first swap's new one runs beside
   *  the live one. */
  async function healthCheck({ appId, name: asked, port, path }) {
    const name = asked ?? (await containersOf(appId).catch(() => ({ live: null }))).live
    if (!name) return { healthy: false, reason: 'not running' }
    const result = await run(['docker', 'inspect', '--format', '{{.State.Running}}', name])
    if (!(result.exitCode === 0 && result.stdout.trim() === 'true')) return { healthy: false, reason: 'not running' }
    if (path == null) return { healthy: true }
    // An integer and nothing else: `80@other` in the URL below is userinfo, and
    // the probe would dial another host.
    const portOk = /^[0-9]{1,5}$/.test(String(port)) && Number(port) >= 1 && Number(port) <= 65535
    if (!portOk || !/^\/[^ ]*$/.test(String(path)))
      return { healthy: false, reason: `a health path needs a published port (1-65535) and a path beginning with '/' — got port ${port}, path '${path}'` }
    const url = `http://127.0.0.1:${Number(port)}${path}`
    try {
      // Followed, a health path that redirects to a login page reads as that page's 200.
      const res = await fetchFn(url, { redirect: 'manual', signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_S * 1000) })
      return healthyStatus(res.status) ? { healthy: true } : { healthy: false, reason: `${url} answered ${res.status}` }
    } catch (err) {
      return { healthy: false, reason: `${url} did not answer: ${err.message}` }
    }
  }

  /** Asks until healthy or until `budgetS` has passed. A check that hangs costs
   *  `HEALTH_CHECK_TIMEOUT_S`, so a count of checks overran the budget by that
   *  much per check (`FJS-4029`); no check starts at or after the deadline, so
   *  the wait ends within the budget plus one check. */
  async function untilHealthy(target, budgetS) {
    const now      = health.now ?? Date.now
    const sleep    = health.sleep ?? Bun.sleep
    const deadline = now() + budgetS * 1000
    let last
    for (let asked = 0; asked < (health.attempts ?? Infinity); asked++) {
      if (asked) {
        await sleep(health.intervalMs)
        if (now() >= deadline) break
      }
      last = await healthCheck(target)
      if (last.healthy) break
    }
    if (last?.healthy && target.path == null) return settled(target)
    return last
  }

  /** With no path to ask, healthy is still running after the settle window
   *  with the same `StartedAt` and `RestartCount` — a crash the restart policy
   *  brought back reads as running on any single look. */
  async function settled({ appId, name }) {
    const settleMs = health.settleMs ?? SETTLE_MS
    const live = name ?? (await containersOf(appId)).live
    const look = async () => {
      if (!live) return null
      return (await readStates(run, [live])).get(live) ?? null
    }
    const before = await look()
    if (settleMs > 0) await Bun.sleep(settleMs)
    const after = await look()
    if (!before?.running || !after?.running) return { healthy: false, reason: `not running ${settleMs / 1000}s after it started` }
    if (before.startedAt !== after.startedAt || before.restarts !== after.restarts)
      return { healthy: false, reason: `restarted within ${settleMs / 1000}s of starting (restart count ${before.restarts} → ${after.restarts})` }
    return { healthy: true }
  }

  // ─── one app at a time (FJS-3849) ────────────────────────────────────────────
  // Two `/deploy`s for one app interleave their renames, and a `/stop` or a
  // restore landing mid-swap acts on a container or directory the other is
  // moving. Every operation that touches an app's containers or data joins
  // that app's chain; apps never wait on each other.
  const chains = new Map()
  let closing = false
  // Set while the machine is being patched or is about to restart.
  let patch = null
  function serially(appId, fn) {
    if (patch) return Promise.reject(Object.assign(new Error(`this machine is ${patch} — app ${appId.split('#')[0]} was not touched; send it again once it is done`), { refusal: true }))
    if (closing) return Promise.reject(new Error(`outpost is shutting down — app ${appId} was not touched; send it again once the machine is back`))
    const next = (chains.get(appId) ?? Promise.resolve()).then(fn)
    const tail = next.catch(() => {})
    chains.set(appId, tail)
    tail.then(() => { if (chains.get(appId) === tail) chains.delete(appId) })
    return next
  }

  /** Take the whole machine for a patch step, or refuse while any chain is
   *  busy: apt restarting the daemon, or a reboot, lands in the middle of that
   *  work. Nothing is queued. Answers the release. No `await` may come between
   *  the check and the mark, or work starts between them. */
  function hold(state) {
    if (patch) throw Object.assign(new Error(`this machine is already ${patch}`), { refusal: true })
    if (chains.size) {
      const running = [...chains.keys()].map(key => key.split('#').filter(Boolean).join(' '))
      throw Object.assign(new Error(`this machine is busy with ${running.join(', ')}, so it was left alone — try again when that work is done`), { refusal: true })
    }
    patch = state
    return () => { patch = null }
  }

  // ─── the swap ────────────────────────────────────────────────────────────────
  // The sequence is `swap.js`'s, shared with `fli deploy` (`FJS-D1866`); this
  // machine hands it the daemon's own answers for which containers an App has
  // and whether one is healthy.

  /** The containers an App has on this machine, found by the `fjs.app` label
   *  and told apart by suffix: `live` is the one served, `replaced` the
   *  set-aside one a swap keeps, `next` a start-first release not yet
   *  routed. `all` is every name, for the
   *  step that removes them. Asked of the daemon rather than derived from the
   *  slugs, which a rename changes between releases. */
  async function containersOf(appId) {
    checkAppId(appId)
    const listed = await run(['docker', 'ps', '-a', '--filter', `label=${APP_LABEL}=${appId}`, '--format', '{{.Names}}'])
    if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
    const all = String(listed.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean)
    return {
      live:     all.find(name => !name.endsWith('_replaced') && !name.endsWith('_next')) ?? null,
      replaced: all.find(name => name.endsWith('_replaced')) ?? null,
      next:     all.find(name => name.endsWith('_next')) ?? null,
      all,
    }
  }

  /** The swap for one App. The put-back container is asked about on the port
   *  it published, which an edited App row may not match. */
  function swapOf(appId, healthTimeout = null) {
    const budgetS = healthBudgetS(healthTimeout)
    return createSwap({
      run,
      find: () => containersOf(appId),
      health: async ({ name, port, path, previous }) => untilHealthy({
        appId, name, path,
        port: previous ? (await published({ appId }).catch(() => null))?.port : port,
      }, budgetS),
    })
  }

  let exposing = Promise.resolve()
  async function fillExposed() {
    const listed = await run(['docker', 'ps', '-a', '--filter', `label=${EXPOSED_LABEL}`, '--format', `{{.Names}} {{.Label "${EXPOSED_LABEL}"}}`])
    if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
    const ports = [...new Set(String(listed.stdout ?? '').split('\n')
      .map(line => line.trim().split(/\s+/))
      .filter(([name]) => name && !name.endsWith('_replaced'))
      .map(([, port]) => Number(port))
      .filter(port => Number.isInteger(port) && port > 0 && port < 65536))].sort((a, b) => a - b)

    const fill   = ports.length ? ` ; add element ${EXPOSED_SET} { ${ports.join(', ')} }` : ''
    const result = await run(['nft', `flush set ${EXPOSED_SET}${fill}`])
      .catch(err => { if (err?.code === 'ENOENT') return null; throw err })
    if (!result || (result.exitCode !== 0 && /No such file or directory/i.test(result.stderr ?? '')))
      return { synced: false, exposed: ports, reason: 'no basecamp firewall on this machine' }
    if (result.exitCode !== 0) throw new Error(`nft failed (exit ${result.exitCode}): ${(result.stderr ?? '').trim()}`)
    return { synced: true, exposed: ports }
  }

  // ─── a read-only copy's container ────────────────────────────────────────────

  /** Made on the first serve. A network of that name that is not internal is
   *  refused rather than used: the copy would reach the internet through it. */
  async function copyNetwork() {
    if (await copyNetworkStands()) return
    const made = await run(['docker', 'network', 'create', '--internal', '-o', `com.docker.network.bridge.name=${COPY_BRIDGE}`, COPY_NETWORK])
    // Another App's first serve may have made it between the two commands.
    if (made.exitCode !== 0 && !await copyNetworkStands())
      throw new Error(`docker network ${COPY_NETWORK} was not created (exit ${made.exitCode}): ${(made.stderr ?? '').trim()}`)
  }

  async function copyNetworkStands() {
    const seen = await run(['docker', 'network', 'inspect', '--format', '{{.Internal}}', COPY_NETWORK])
    if (seen.exitCode !== 0) return false
    if (seen.stdout.trim() !== 'true') throw new Error(`docker network ${COPY_NETWORK} exists and is not --internal, so a copy on it could reach the internet — remove it and serve again`)
    return true
  }

  /** The lowest address on `fjs-copy` no copy holds, running or stopped. A
   *  copy started with it keeps it across a restart, so no copy is handed
   *  another App's address. Two serves picking at once collide in docker,
   *  which refuses the second `--ip`. */
  async function freeCopyIp() {
    const seen = await run(['docker', 'network', 'inspect', '--format', '{{range .IPAM.Config}}{{.Subnet}} {{end}}', COPY_NETWORK])
    const cidr = String(seen.stdout ?? '').split(/\s+/).find(s => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(s))
    if (seen.exitCode !== 0 || !cidr) throw new Error(`docker network ${COPY_NETWORK} has no IPv4 subnet to give a copy an address in: ${(seen.stderr ?? '').trim()}`)
    const [net, bits] = cidr.split('/')
    const octets = net.split('.').map(Number)
    if (octets.some(o => o > 255) || Number(bits) < 8 || Number(bits) > 30) throw new Error(`docker network ${COPY_NETWORK}'s subnet ${cidr} cannot hold copies`)
    const base = octets.reduce((n, o) => n * 256 + o, 0)
    const size = 2 ** (32 - Number(bits))
    const listed = await run(['docker', 'ps', '-a', '--filter', `label=${COPY_LABEL}`, '--format', `{{.Label "${COPY_IP_LABEL}"}}`])
    if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
    const held = new Set(String(listed.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean))
    // .1 is the gateway and the last address is the broadcast.
    for (let n = base + 2; n < base + size - 1; n++) {
      const ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.')
      if (!held.has(ip)) return ip
    }
    throw new Error(`docker network ${COPY_NETWORK} (${cidr}) has no free address for a copy`)
  }

  async function copiesOf(appId) {
    checkAppId(appId)
    const listed = await run(['docker', 'ps', '-a', '--filter', `label=${COPY_LABEL}=${appId}`, '--format', `{{.Names}}\t{{.Label "${COPY_DIR_LABEL}"}}`])
    if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
    return String(listed.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean)
      .map(line => { const [container, dir = ''] = line.split('\t'); return { container, dir } })
  }

  async function copyAddress(name) {
    const read = await run(['docker', 'inspect', '--format', `{{(index .NetworkSettings.Networks "${COPY_NETWORK}").IPAddress}}`, name])
    const ip = read.stdout?.trim() ?? ''
    if (read.exitCode !== 0 || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error(`the copy's container has no address on ${COPY_NETWORK}: ${(read.stderr || ip).trim()}`)
    return ip
  }

  /** The running copy's `<ipv4>:<port>` on `fjs-copy`, read off the container
   *  each time, or null when no copy of the App is running. The caller holds
   *  the copy's chain, so a serve cannot remove the container mid-read. */
  async function copyDial(appId) {
    const running = await run(['docker', 'ps', '--filter', `label=${COPY_LABEL}=${appId}`, '--filter', 'status=running', '--format', `{{.Names}}\t{{.Label "${COPY_PORT_LABEL}"}}`])
    if (running.exitCode !== 0) throw new Error(`docker ps failed (exit ${running.exitCode}): ${(running.stderr ?? '').trim()}`)
    const [name, port] = String(running.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean).sort().at(-1)?.split('\t') ?? []
    return name && port ? `${await copyAddress(name)}:${port}` : null
  }

  /**
   * Each running copy's route onto the address its container holds now. A
   * copy started with a fixed `--ip` keeps it; one started without (an older
   * Outpost's) can get another App's after a restart, so the address is read
   * from the container and never kept from what `serveCopy` answered. Runs in the copy's own chain, so it cannot
   * read an address a serve is about to remove. A copy with no route moves
   * nothing; a failure is logged per App.
   */
  async function repointCopies({ ingress, log }) {
    const listed = await run(['docker', 'ps', '--filter', `label=${COPY_LABEL}`, '--filter', 'status=running', '--format', `{{.Label "${COPY_LABEL}"}}`])
    if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
    const apps = new Set(String(listed.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean))
    const moves = []
    for (const appId of apps) {
      await serially(`${appId}#copy`, async () => {
        const dial = await copyDial(appId)
        if (!dial) return
        const { moved } = await ingress.repointCopy({ appId, dial })
        for (const m of moved) {
          log.warn?.(`outpost: app ${appId}'s copy route ${m.id} dialed ${m.from} and its container is on ${m.to} — re-pointed`)
          moves.push({ appId, copy: true, ...m })
        }
      }).catch(err => log.error?.(`outpost: app ${appId}'s copy route was not re-pointed — ${err.message}`))
    }
    return moves
  }

  /** Any answer carrying the header passes. An answer WITHOUT it is refused
   *  at once: that API is up and writable. A container that exits, or an API
   *  silent past the budget, is refused with the container's last lines. */
  async function untilReadOnly({ name, url }, budgetS) {
    const now      = health.now ?? Date.now
    const sleep    = health.sleep ?? Bun.sleep
    const deadline = now() + budgetS * 1000
    const tail = async () => {
      const logs = await run(['docker', 'logs', '--tail', '5', name])
      return stripVTControlCharacters(`${logs.stdout ?? ''}\n${logs.stderr ?? ''}`).trim().split('\n').filter(Boolean).slice(-5).join(' | ') || 'no log lines'
    }
    for (let asked = 0; asked < (health.attempts ?? Infinity); asked++) {
      if (asked) {
        await sleep(health.intervalMs)
        if (now() >= deadline) break
      }
      const state = await run(['docker', 'inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', name])
      const [running, code] = (state.stdout ?? '').trim().split(' ')
      if (running !== 'true') throw new Error(`the copy's API exited (code ${code ?? '?'}) before it answered: ${await tail()}`)
      let res
      try { res = await fetchFn(url, { redirect: 'manual', signal: AbortSignal.timeout(2_000) }) } catch { continue }
      if (res.headers.get(READ_ONLY_HEADER)) return res.headers.get(READ_ONLY_HEADER)
      throw new Error(`the copy's API answered ${res.status} without ${READ_ONLY_HEADER}, so its image predates read-only copies and would serve writable — release it on a newer framework`)
    }
    throw new Error(`the copy's API did not answer within ${budgetS}s: ${await tail()}`)
  }

  /**
   * A static site's branch built and uploaded to its Worker (`FJS-D1251`,
   * `FJS-D1221`): as a version aliased `alias` and never deployed, or, with
   * no alias, deployed as the live site. The branch may be an owner's draft,
   * so what runs is the repository's code at whatever its head is: the
   * install, the build and the upload each run in a throwaway container,
   * never in this process, and the checkout is removed after.
   *
   * The token reaches only the upload's container, named by `-e` and
   * valued in the docker client's environment, never in argv, which every
   * user on the machine can read off `ps`.
   * The answer names the commit built, because the branch may have moved
   * since the caller looked; a caller that names `commit` is refused when it
   * did, since a release ships the commit it was decided on or nothing.
   *
   * With `app`, the site is an API App's `site/` surface (`IDEAS/site-hosting.md`
   * step 9): built against a `litestone backup` of the serving container's
   * database, with the App's release variables, and published only when its
   * Worker already has a deployment (`FJS-D1688`). A commit with no `site/`,
   * or a Worker never deployed, answers `skipped` and uploads nothing.
   */
  async function siteBuild({ appId, source, branch, commit: expected, alias, editor, token, accountId, app }) {
    const preview = alias != null
    if (source?.kind !== 'git' || !source.repo) throw new Error(`a ${preview ? 'preview' : 'release'} needs a git source with a repo`)
    if (source.path != null) {
      const bad = validRelativePath(source.path)
      if (bad) throw new Error(`source path: ${bad}`)
    }
    if (!BRANCH.test(branch ?? '')) throw new Error(`branch: ${JSON.stringify(branch)} is not a branch name`)
    if (preview && !ALIAS.test(alias)) throw new Error(`alias: ${JSON.stringify(alias)} is not a lowercase label`)
    if (expected != null && !/^[0-9a-f]{40}$/.test(expected)) throw new Error(`commit: ${JSON.stringify(expected)} is not a commit id`)
    if (app) {
      if (preview || expected == null) throw new Error('an app\'s site is published from the commit its release built')
      if (!VOLUME_PATH.test(app.volumePath ?? '') || app.volumePath.split('/').includes('..'))
        throw new Error(`volume_path: ${JSON.stringify(app.volumePath)} is not an absolute path`)
      const bad = Object.keys(app.env ?? {}).find(k => !ENV_NAME.test(k))
      if (bad != null) throw new Error(`env: ${JSON.stringify(bad)} is not a variable name`)
    }
    // An app whose commit has no site/ needs no token, so its check waits for the checkout.
    if (!app && (!token || !accountId)) throw new Error('an upload needs the Cloudflare token and account id')
    // The basecamp page the preview's Edit button returns to (`FJS-D1357`). A
    // release carries no editor, and the URL reaches the build as one variable.
    if (editor != null && (!preview || !/^https?:\/\/[^\s"'<>]+$/.test(editor)))
      throw new Error(preview ? `editor: ${JSON.stringify(editor)} is not an http(s) address` : 'a release carries no editor')

    // A private repository answers only the App's deploy key, as the image's clone did.
    const { keyPath } = await ensureDeployKey(deployKeyDir, appId, { run })
    const dir  = `${workDir}/${appId}.${preview ? 'preview' : 'release'}`
    // One install cache per site, shared by its previews and its releases.
    const cache = `${workDir}/${appId}.preview-cache`
    const root  = source.path != null ? `/src/${source.path}` : '/src'
    const site  = app ? `${root}/site` : root
    const box   = boxFor(dir, cache)

    await scratch(dir, cache)
    try {
      const commit = await checkout({ dir, repo: source.repo, branch, env: gitEnv(keyPath) })
      if (expected != null && commit !== expected)
        throw new Error(`${branch} is at ${commit.slice(0, 7)}, not ${expected.slice(0, 7)} — it moved since the release was decided`)
      // fli's own test for a surface it made (`fli site:build`).
      if (app && !existsSync(`${dir}${site.slice('/src'.length)}/config/vite.config.js`))
        return { commit, url: null, skipped: `${commit.slice(0, 7)} has no site/ surface` }
      if (!token || !accountId) throw new Error('an upload needs the Cloudflare token and account id')

      const cloudflare = { env: { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId },
        flags: ['-e', 'CLOUDFLARE_API_TOKEN', '-e', 'CLOUDFLARE_ACCOUNT_ID'] }
      await installStep({ docker, box, dir, path: source.path })

      if (app) {
        // `sierra site --deployed`: 3 is a Worker with no deployment, whose
        // first deploy claims the domain and is a person's (`FJS-D1688`).
        const asked = await run(['docker', ...box(['-w', site, ...cloudflare.flags]), 'bun', 'x', 'sierra', 'site', '--deployed'],
          { timeoutMs: 120_000, env: cloudflare.env })
        const said = stripVTControlCharacters(`${asked.stdout ?? ''}${asked.stderr ?? ''}`).replace(/\s*✗\s*/g, ' ').trim()
        if (asked.exitCode === 3) return { commit, url: null, skipped: `not published — ${said}; the first deploy claims the domain: fli site:deploy` }
        if (asked.exitCode !== 0) throw new Error(`could not tell whether the site's Worker is deployed: ${said || `exit ${asked.exitCode}`}`)
        await copyDatabase(appId, app.volumePath, `${dir}.db`)
        // DATABASE_URL is the copy's, never the App's.
        const vars = splitEnv(Object.fromEntries(Object.entries(app.env ?? {}).filter(([k]) => k !== 'DATABASE_URL')))
        await docker([...box(['-w', site, '--mount', `type=bind,source=${dir}.db,target=/db`, '-e', 'DATABASE_URL=/db/main.db',
          ...vars.args]), 'bun', '--bun', 'vite', 'build', '-c', 'config/vite.config.js'],
          { timeoutMs: 900_000, env: vars.clientEnv })
      } else {
        await docker([...box(['-w', site, ...(editor ? ['-e', `SITE_EDITOR=${editor}`] : [])]),
          'bun', 'x', 'site-kit', 'build', '.', ...(preview ? ['--preview'] : [])], { timeoutMs: 900_000 })
      }

      // Run directly rather than through `docker()`, whose last three lines
      // of a failed wrangler are its bug-report footer and never the reason.
      const up = await run(['docker', ...box(['-w', site, ...cloudflare.flags]),
        'bun', 'x', ...(app ? ['sierra', 'site', '--deploy'] : ['site-kit', 'deploy', '.', ...(preview ? ['--preview', alias] : [])])],
        { timeoutMs: 600_000, env: cloudflare.env })
      const said = stripVTControlCharacters(`${up.stdout ?? ''}\n${up.stderr ?? ''}`)
      if (up.exitCode !== 0) throw new Error(`the upload failed: ${uploadErrors(said)}`)
      const urls = [...said.matchAll(/https:\/\/[^\s'"]+\.workers\.dev\b/g)].map(m => m[0])
      if (!preview) return { commit, url: urls[0] ?? null }
      const aliased = urls.find(u => u.startsWith(`https://${alias}-`)) ?? null
      if (!aliased) throw new Error(`the upload named no preview URL aliased ${alias}: ${said.trim().split('\n').slice(-3).join(' ')}`)
      return { commit, url: aliased, versionUrl: urls.find(u => u !== aliased) ?? null }
    } finally {
      await run(['rm', '-rf', dir, ...(app ? [`${dir}.db`] : [])])
    }
  }

  /** `docker run` arguments for a throwaway container over the checkout at
   *  `dir`. The container's user is this process's, so the checkout it writes
   *  is one this process can remove, and HOME is somewhere that user can write. */
  function boxFor(dir, cache) {
    const user = `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`
    return (extra) => ['run', '--rm', '--user', user, '-e', 'HOME=/tmp',
      '-e', 'BUN_INSTALL_CACHE_DIR=/cache', '--mount', `type=bind,source=${cache},target=/cache`,
      '--mount', `type=bind,source=${dir},target=/src`, ...extra, PREVIEW_IMAGE]
  }

  /** An empty checkout directory, and the install cache beside it.The cache
   *  outlives the checkout, one per app, so one app's install scripts never
   *  write what another's install reads. */
  async function scratch(dir, cache) {
    await run(['rm', '-rf', dir])
    await mkdir(cache, { recursive: true })
  }

  /** `branch` checked out at `dir` with no hooks, answering its commit. With
   *  `commit`, a branch that has moved on is fetched again by that id: a push
   *  landing during a release must not cost the release its own commit. */
  async function checkout({ dir, repo, branch, commit = null, env }) {
    const opts = env ? { env } : {}
    await git(['init', '--quiet', dir], opts)
    await git(['-C', dir, '-c', 'core.hooksPath=/dev/null', 'fetch', '--quiet', '--depth', '1', '--', repo, `+refs/heads/${branch}:refs/heads/build`], opts)
    await git(['-C', dir, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', 'build'], opts)
    let head = (await git(['-C', dir, 'rev-parse', 'HEAD'], opts)).trim()
    if (commit != null && head !== commit) {
      await git(['-C', dir, '-c', 'core.hooksPath=/dev/null', 'fetch', '--quiet', '--depth', '1', '--', repo, commit], opts)
      await git(['-C', dir, '-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', 'FETCH_HEAD'], opts)
      head = (await git(['-C', dir, 'rev-parse', 'HEAD'], opts)).trim()
    }
    return head
  }

  /**
   * An API App's `surface` — web/ by `vite build`, widgets/ by `sierra
   * widgets` (`FJS-D2032`) — built from `commit`, the one its image was built
   * from (`FJS-D1979`), answered as the files `/static/publish` takes and the
   * surface it built, which a caller checks an older Outpost against. The clone is
   * the repository's code, so the install and the build run in throwaway
   * containers and the checkout is removed after. The install is the clone's
   * own manifest and lockfile; a link: package is held by no clone
   * (`FJS-D942`) and is refused by name rather than failing deep in bun
   * install. A commit with no such surface answers `skipped`.
   */
  async function webBuild({ appId, source, commit, surface = 'web', apiUrl = null, widgetsUrl = null }) {
    const bad = validName(appId, 'app_id')
    if (bad) throw new Error(bad)
    if (!SURFACES.includes(surface)) throw new Error(`surface: ${JSON.stringify(surface)} is not one of ${SURFACES.join(', ')}`)
    for (const [field, url] of [['api_url', apiUrl], ['widgets_url', widgetsUrl]])
      if (url != null && !ORIGIN.test(url)) throw new Error(`${field}: ${JSON.stringify(url)} is not an https origin`)
    if (source?.kind !== 'git' || !source.repo) throw new Error('a web build needs a git source with a repo')
    if (source.path != null) {
      const badPath = validRelativePath(source.path)
      if (badPath) throw new Error(`source path: ${badPath}`)
    }
    const branch = source.branch ?? 'main'
    if (!BRANCH.test(branch)) throw new Error(`branch: ${JSON.stringify(branch)} is not a branch name`)
    if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error(`commit: ${JSON.stringify(commit)} is not a commit id`)

    // The image's clone reached a private repository with the deploy key, so this one does too.
    const { keyPath } = await ensureDeployKey(deployKeyDir, appId, { run })
    const dir   = `${workDir}/${appId}.web`
    const cache = `${workDir}/${appId}.web-cache`
    const rel   = source.path != null ? `/${source.path}` : ''
    const box   = boxFor(dir, cache)

    await scratch(dir, cache)
    try {
      const head = await checkout({ dir, repo: source.repo, branch, commit, env: gitEnv(keyPath) })
      if (head !== commit) throw new Error(`the clone is at ${head.slice(0, 7)}, not ${commit.slice(0, 7)}`)
      const host = inCheckout(dir, `${dir}${rel}`)
      if (!existsSync(`${host}/${surface}`)) return { commit, surface, skipped: `${commit.slice(0, 7)} has no ${surface}/ surface` }
      const config = surface === 'web'
        ? WEB_CONFIGS.find(c => existsSync(`${host}/web/${c}`))
        : existsSync(`${host}/widgets/${WIDGETS_CONFIG}`) && WIDGETS_CONFIG
      if (!config) throw new Error(surface === 'web'
        ? `web/ at ${commit.slice(0, 7)} has no vite config (looked for ${WEB_CONFIGS.join(', ')})`
        : `widgets/ at ${commit.slice(0, 7)} has no ${WIDGETS_CONFIG}`)

      const manifestFile = inCheckout(dir, `${host}/package.json`)
      let manifest = null
      try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) } catch {}
      if (!manifest) throw new Error(`the clone has no package.json${source.path != null ? ` under ${source.path}` : ''} to install web/ from`)
      const linked = linkedDeps(manifest)
      if (linked.length)
        throw new Error(`web/ cannot be built from a clone: ${linked.join(', ')} ${linked.length === 1 ? 'is' : 'are'} linked, `
          + 'and a clone holds no workspace. Release from the workspace with fli deploy')
      await installStep({ docker, box, dir, path: source.path })
      // web/ reaches the API through its own Domain (`FJS-D1969`), so it is
      // told only the widget origin; a widget runs on a stranger's page and is
      // told the API's (`FJS-D2034`). FRONTIER_PUBLIC_BUILD is the stamp the API's
      // FRONTIER_BUILD is compared against (`FJS-D160`).
      const env = ['-e', 'NODE_ENV=production', '-e', `FRONTIER_PUBLIC_BUILD=${commit}`,
        ...(surface === 'web'     && widgetsUrl ? ['-e', `FRONTIER_PUBLIC_WIDGETS_URL=${widgetsUrl}`] : []),
        ...(surface === 'widgets' && apiUrl     ? ['-e', `FRONTIER_PUBLIC_API_URL=${apiUrl}`]         : [])]
      if (surface === 'web') {
        await docker([...box(['-w', `/src${rel}/web`, ...env]),
          'bun', '--bun', 'vite', 'build', '-c', config, '--outDir', `/src${rel}/${WEB_OUT}`, '--emptyOutDir'],
          { timeoutMs: 900_000 })
      } else {
        await docker([...box(['-w', `/src${rel}/widgets`, ...env]),
          'bun', '--bun', 'sierra', 'widgets', '--out-dir', `/src${rel}/${WEB_OUT}`], { timeoutMs: 900_000 })
      }
      return { commit, surface, files: await builtFiles(`${host}/${WEB_OUT}`, { surface, checkout: dir }) }
    } finally {
      await run(['rm', '-rf', dir])
    }
  }

  /** The regular files under `out`, as `/static/publish` takes them, refused
   *  by name over what that route accepts: the whole list travels in one body.
   *  The build is the repository's code, so a link it left is never read and
   *  one naming a folder is never walked. */
  async function builtFiles(out, { surface, checkout }) {
    // A Sierra older than `--out-dir` (`FJS-D2036`) builds into its own outDir.
    if (!existsSync(inCheckout(checkout, out))) throw new Error(surface === 'widgets'
      ? 'the widgets/ build wrote nothing where it was told: a Sierra older than --out-dir builds into its own outDir, so move @frontierjs/sierra to a release with it'
      : `the ${surface}/ build wrote nothing`)
    const found = await regularFiles(out, checkout)
    if (found.length > LIMITS.files) throw new Error(`${surface}/ built ${found.length} files, over the ${LIMITS.files} a static publish accepts`)
    const files = []
    let total = 0
    for (const at of found) {
      const path = relative(out, at)
      const { size } = await stat(at)
      if (size > LIMITS.fileBytes)
        throw new Error(`${surface}/ built ${path} at ${size} bytes, over the ${LIMITS.fileBytes} a static publish accepts for one file`)
      total += size
      if (total > LIMITS.totalBytes) throw new Error(`${surface}/ built over the ${LIMITS.totalBytes} bytes a static publish accepts`)
      files.push({ path, content_base64: (await readFile(at)).toString('base64') })
    }
    return files
  }

  async function regularFiles(at, checkout) {
    const found = []
    for (const e of await readdir(at, { withFileTypes: true })) {
      const path = `${at}/${e.name}`
      if (e.isDirectory()) found.push(...await regularFiles(path, checkout))
      if (e.isFile()) found.push(path)
      if (!e.isSymbolicLink()) continue
      inCheckout(checkout, path)
      if ((await stat(path)).isDirectory())
        throw new Error(`${relative(checkout, path)} is a link to a folder, which a static publish does not follow`)
    }
    return found
  }

  /**
   * The serving container's databases copied to `to`, by `litestone backup`
   * inside it: a file copied from under a live WAL can be torn. `docker cp`
   * writes as this process's user, which the data directory, the App's uid's
   * 0700, would refuse a plain read by. Answers once `main.db` is there — a
   * build pointed at a missing file makes an empty one and prerenders nothing.
   */
  async function copyDatabase(appId, volumePath, to) {
    const { live: name } = await containersOf(appId)
    if (!name) throw new Error(`no container for app ${appId} on this machine to copy the database from`)
    const inner = `${volumePath}/backups/site-build-${randomBytes(6).toString('hex')}`
    await run(['rm', '-rf', to])
    try {
      await docker(['exec', '-w', '/app', name, 'bunx', 'litestone', 'backup', inner, '--schema', 'db/schema.lite'], { timeoutMs: 300_000 })
      await docker(['cp', `${name}:${inner}/.`, to], { timeoutMs: 300_000 })
    } finally {
      await run(['docker', 'exec', name, 'rm', '-rf', inner])
    }
    if (!existsSync(`${to}/main.db`)) throw new Error(`litestone backup in ${name} wrote no main.db`)
  }

  // The archive at `path` under the restore directory, extracted into the
  // app's stopped data directory. Both doors of `restore` end here.
  async function extract({ appId, path, overwrite, perFile, runId, volumes = [] }) {
    const relative = typeof path === 'string' && path.startsWith(`${restoreDir}/`) ? path.slice(restoreDir.length + 1) : path
    const bad = validRelativePath(relative)
    if (bad) throw new Error(`${bad} — name a file under ${restoreDir}`)

    // The prefix check above is over the name a caller wrote; realpath is the
    // file docker would mount, and a symlink inside the root points anywhere.
    const root = await realpath(restoreDir).catch(() => null)
    if (!root) throw new Error(`${restoreDir} does not exist on this machine — copy the archive there first`)
    const archive = await realpath(`${root}/${relative}`).catch(() => null)
    if (!archive) throw new Error(`no file '${relative}' under ${restoreDir}`)
    if (!archive.startsWith(`${root}/`)) throw new Error(`'${relative}' resolves outside ${restoreDir}`)
    if (!(await stat(archive)).isFile()) throw new Error(`'${relative}' is not a file`)
    if (/[,:]/.test(archive)) throw new Error(`'${archive}' has a ':' or ',' that a mount cannot carry`)

    const dir = await refuseHeld(appId)
    await dataDir(appId, { make: true })
    // The volumes leave `data` by rename, so the mount is the app's directory
    // and not one per volume: a rename across two mounts is a copy.
    const mounts = volumes.length
      ? ['--mount', `type=bind,src=${appsDir}/${appId},dst=/app`,
         '-e', 'FRONTIER_DATA=/app/data', '-e', 'FRONTIER_VOLUME_ROOT=/app/volumes', '-e', `FRONTIER_VOLUMES=${volumes.join(' ')}`]
      : ['--mount', `type=bind,src=${dir},dst=/data`]
    for (const name of volumes) await volumeDir(appId, name)

    // Written before the container that empties the directory, and kept after it:
    // a caller whose connection died here cannot be told, and asks by `restoreBegan`.
    if (runId) {
      await mkdir(restoreBeganDir, { recursive: true, mode: 0o700 })
      writeFileSync(`${restoreBeganDir}/${appId}.json`, JSON.stringify({ run_id: runId, at: new Date().toISOString() }), { mode: 0o600 })
    }

    // `--mount`, not `-v`: `-v` given a source the daemon cannot see mounts an
    // empty directory, and the restore extracts nothing and reports success.
    const result = await run([
      'docker', 'run', '--rm', '--network', 'none',
      '-e', `FRONTIER_OVERWRITE=${overwrite === true ? 1 : 0}`,
      ...mounts,
      '--mount', `type=bind,src=${archive},dst=/restore,readonly`,
      RESTORE_IMAGE, 'sh', '-c', perFile === true ? ARCHIVE_FILES_SCRIPT : RESTORE_SCRIPT,
    ], { timeoutMs: RESTORE_TIMEOUT_MS })
    if (result.exitCode === 3 && perFile === true) throw holdsAlready(dir, result.stderr)
    if (result.exitCode === 3) throw new Error(`${volumes.length ? `${dir} or a volume beside it` : dir} already holds files — send overwrite: true to replace them`)
    // Exit 5 is the volumes.json check, refused before the directory was emptied.
    if (result.exitCode === 5) throw new Error((result.stderr || '').trim().split('\n').at(-1))
    // Exit 6 is an archive tar cannot read, refused before the directory was emptied.
    if (result.exitCode === 6) {
      const said = (result.stderr || '').trim().split('\n').slice(-3).join(' ')
      throw new Error(`restore into ${dir} refused: ${said}`)
    }
    if (result.exitCode !== 0) {
      const said = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ')
      // 125 is docker itself refusing to start the container, so the script
      // never ran. Any other exit is the script dying after it emptied the
      // directory or while tar wrote into it, which leaves the volume neither
      // as it was nor as the archive has it.
      throw Object.assign(new Error(`restore into ${dir} failed (exit ${result.exitCode}): ${said}`),
        result.exitCode === 125 ? {} : { volumeTouched: true })
    }
    const [files, bytes] = result.stdout.trim().split('\n').at(-1).split(/\s+/).map(Number)
    return { data_dir: dir, archive, files, bytes, overwrite: overwrite === true, per_file: perFile === true, ...(volumes.length ? { volumes } : {}) }
  }

  const api = {
    digestOf,

    /** Whether the image a digest names is on this daemon, so a rollback is
     *  refused before anything is stopped (`FJS-4128`). A caller with no digest
     *  asks of the tag. */
    held: async ({ image, digest }) => holds(isDigest(digest) ? digest : image),

    /**
     * What the app's live and set-aside containers were started with: the
     * release each carries, its labels, its env as the daemon reports it and
     * where it answers. A revert with Basecamp down copies a secret's value from
     * here and nowhere else (`FJS-D2217`). `null` for a container it lacks.
     */
    async started({ appId }) {
      const { live, replaced } = await containersOf(appId)
      const read = async (name) => {
        if (!name) return null
        const r = await run(['docker', 'inspect', '--format', '{{json .Config.Env}}\n{{json .Config.Labels}}', name])
        if (r.exitCode !== 0) throw new Error(`docker inspect ${name} failed (exit ${r.exitCode}): ${(r.stderr ?? '').trim()}`)
        const [envLine, labelLine] = String(r.stdout ?? '').trim().split('\n')
        let env = [], labels = {}
        try { env = JSON.parse(envLine) ?? [] } catch {}
        try { labels = JSON.parse(labelLine) ?? {} } catch {}
        const at = await portOf(name).catch(() => null)
        return {
          name, release_id: labels[RELEASE_LABEL] ?? null, labels,
          env: Object.fromEntries(env.filter(e => e.includes('=')).map(e => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]).filter(([k]) => k)),
          port: at?.port ?? null, loopback: at?.loopback === true,
        }
      }
      return { live: await read(live), replaced: await read(replaced) }
    },

    /** The app's deploy key, made on the first ask (`FJS-D1555`). */
    deployKey: ({ appId }) => ensureDeployKey(deployKeyDir, appId, { run }),

    /** Pull an image that already exists somewhere else. A release that names
     *  a digest this machine holds has nothing to fetch: an image built or
     *  loaded here has no registry, and pulling its tag fails with *pull access
     *  denied* (`FJS-2645`). A tag names no bytes, so it always pulls. A digest
     *  asked for is the one answered, or the pull is refused. */
    async pull({ image, digest }) {
      if (!image) throw new Error('pull needs an image')
      if (isDigest(digest)) {
        const held = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', digest])
        if (held.exitCode === 0) return { digest }
      }
      if (!isDigest(digest)) {
        await docker(['pull', image], { timeoutMs: 900_000 })
        return { digest: await digestOf(image) }
      }
      // By digest first: a registry still has those bytes after the tag moves.
      const pinned = await run(['docker', 'pull', `${untagged(image)}@${digest}`], { timeoutMs: 900_000 })
      if (pinned.exitCode === 0) return { digest }
      // An image Id is no registry digest, so only the tag can bring its bytes.
      await docker(['pull', image], { timeoutMs: 900_000 })
      if (await holds(digest)) return { digest }
      throw new Error(`asked for ${digest}, and ${image} now names ${await digestOf(image)}, so nothing was pulled that can be released`)
    },

    /**
     * Build from a git source on this machine — V1's answer to *where do the
     * bytes come from*. Build-once-promote-a-digest is the end state and needs
     * a builder and somewhere to put the artefact (`IDEAS/deploy-plane.md`);
     * with the Outpost co-resident with Basecamp there is exactly one machine,
     * so building here is honest rather than a compromise.
     */
    async build({ appId, source, image }) {
      // The path is caller text that joins the build context: the allow-list
      // /static/publish uses, checked before a clone is spent on it.
      if (source.path != null) {
        const bad = validRelativePath(source.path)
        if (bad) throw new Error(`source path: ${bad}`)
      }
      // Before the clone: a private repository answers nothing to a machine
      // whose key the forge was never given (`FJS-D1555`).
      const { keyPath } = await ensureDeployKey(deployKeyDir, appId, { run })
      const env = gitEnv(keyPath)
      const dir = `${workDir}/${appId}`
      await run(['mkdir', '-p', dir])

      // Clone or update. `git -C` rather than a cd, so nothing depends on this
      // process's working directory. The clone follows the App (`FJS-3560`):
      // one whose origin is not `source.repo` is remade, because a fetch from
      // the old remote released the old repository's HEAD and reported green.
      // `clean -fdx` after the reset, or a file the last checkout left behind
      // joins the build context.
      const branch = source.branch ?? 'main'
      if (typeof branch !== 'string' || branch === '' || branch.startsWith('-'))
        throw new Error(`branch: ${JSON.stringify(branch)} is not a branch name`)
      const exists = await run(['test', '-d', `${dir}/.git`])
      const origin = exists.exitCode === 0 ? await run(['git', '-C', dir, 'remote', 'get-url', 'origin']) : null
      if (origin?.exitCode === 0 && origin.stdout.trim() === source.repo) {
        await git(['-C', dir, 'fetch', '--depth', '1', '--', 'origin', branch], { env })
        await git(['-C', dir, 'reset', '--hard', 'FETCH_HEAD'], { env })
        await git(['-C', dir, 'clean', '-fdx'], { env })
      } else {
        if (exists.exitCode === 0) await run(['rm', '-rf', '--', dir])
        // `--` so a repo that begins with a dash is a repository and never an option.
        await git(['clone', '--depth', '1', '--branch', branch, '--', source.repo, dir], { env })
      }

      const sha     = (await git(['-C', dir, 'rev-parse', 'HEAD'], { env })).trim()
      const context = inCheckout(dir, source.path != null ? `${dir}/${source.path}` : dir)
      const dockerfile = chooseDockerfile(context, source.dockerfile, { checkout: dir })
      // An App seeded blank from a repository Basecamp could not read
      // (`FJS-D1570`) arrives here with no file of its own; docker's own words
      // for that name no way out.
      if (!existsSync(`${context}/${dockerfile}`))
        throw new Error(`the clone has no deploy/Dockerfile or Dockerfile${source.path != null ? ` under ${source.path}` : ''}. `
          + 'Commit one to the repository, or store a Dockerfile on the App (the FrontierJS template is for a link: app)')
      const text = readFileSync(inCheckout(dir, `${context}/${dockerfile}`), 'utf8')
      // deploy/generated/ is a laptop's and git ignores it. An app that links
      // nothing gets it written here; a link: package is held by no clone
      // (`FJS-D942`), and the build would otherwise fail deep inside bun install.
      if (needsGenerated(text) && !existsSync(`${context}/${GENERATED_DIR}`)) {
        const file = inCheckout(dir, `${context}/package.json`)
        let manifest = null
        try { manifest = JSON.parse(readFileSync(file, 'utf8')) } catch {}
        const linked = manifest ? linkedDeps(manifest) : []
        if (!manifest || linked.length)
          throw new Error(`${dockerfile} installs from deploy/generated/, which this clone does not hold`
            + (linked.length ? ` and cannot make: ${linked.join(', ')} ${linked.length === 1 ? 'is' : 'are'} linked` : '') + '. '
            + 'Release from the workspace with fli basecamp:deploy --app <slug>, '
            + 'or store a Dockerfile on the App that installs from the repository')
        writeUnlinked(context, manifest, { checkout: dir })
      }
      await docker(['build', '-t', image, ...(dockerfile === 'Dockerfile' ? [] : ['-f', `${context}/${dockerfile}`]), context],
        { timeoutMs: 1_800_000 })
      // The port the file says the image listens on, for an App that stores
      // none: Basecamp cannot read a private repository's file before this clone.
      // The committed release surface of the tree this image was built from.
      // A pulled image has no clone, so its release has no schema term.
      return {
        digest: await digestOf(image), commitSha: sha, dockerfile, exposedPort: exposedPort(text),
        schemaHash: schemaSurfaceHash(inCheckout(dir, `${context}/db`)).hash,
      }
    },

    /**
     * One file off the app's last clone, for Basecamp to seed the App's stored
     * Dockerfile from a private repository (`FJS-D1555`). The checkout is the
     * repository's code, so a symlink in it points anywhere this process can
     * read: the path is allow-listed, then the file the kernel would open is
     * `realpath`'d and held inside the clone, `serve.js`'s two steps.
     */
    async sourceFile({ appId, path }) {
      const badId = validName(appId, 'app_id')
      if (badId) throw new Error(badId)
      const badPath = validRelativePath(path)
      if (badPath) throw new Error(`source path: ${badPath}`)

      const root = await realpath(`${workDir}/${appId}`).catch(() => null)
      if (!root || !existsSync(`${root}/.git`))
        throw new Error(`${appId} has not been built on this machine, so there is no clone to read ${path} from`)

      const real = await realpath(`${root}/${path}`).catch(err => {
        if (err.code === 'ENOENT') return null
        throw err
      })
      if (real === null) return { path, content: null }
      if (!real.startsWith(`${root}/`)) throw new Error(`${path} leads outside the clone`)

      const info = await stat(real)
      if (!info.isFile()) throw new Error(`${path} is not a file`)
      if (info.size > SOURCE_FILE_MAX) throw new Error(`${path} is ${info.size} bytes, over the ${SOURCE_FILE_MAX}-byte limit`)
      return { path, content: await readFile(real, 'utf8') }
    },

    /** A draft's review build, uploaded as an aliased version and never deployed. */
    sitePreview: ({ appId, source, branch, alias, editor, token, accountId }) => serially(`${appId}#preview`, () =>
      siteBuild({ appId, source, branch, alias: alias ?? '', editor, token, accountId })),

    /** The site built and deployed as the live one, from `commit` on `branch`;
     *  with `app`, an API App's `site/` against its own database. */
    sitePublish: ({ appId, source, branch, commit, token, accountId, app }) => serially(`${appId}#release`, () =>
      siteBuild({ appId, source, branch, commit, alias: null, token, accountId, app })),

    /** An API App's web/ from the commit its image was built from (`FJS-D1979`). */
    webBuild: (args) => serially(`${args.appId}#web`, () => webBuild(args)),

    /** Whether the release in `image` can serve beside the live one
     *  (`livePivot`, `FJS-D1838`). Never throws. */
    async pivot({ appId, image, digest }) {
      const { live } = await containersOf(appId)
      return livePivot({ run, live, image: live ? await reference(image, digest) : image, tag: appId })
    },

    /**
     * Start the new container, and answer only once it is healthy. It takes
     * the name the slugs spell, and the `fjs.app` label is what every later
     * step finds it by, so a machine does not accumulate `app-1`, `app-2`; the
     * old one waits as `<its name>_replaced` until then, and comes back under
     * its own name if the new one does not start or does not answer.
     *
     * `swap: 'start-first'` keeps the old one serving instead. Either swap
     * calls `route(port)` when the live container moves, and `routed()` says
     * which container the route dials; see `swap.js`.
     */
    async deploy({ appId, project, environment, appSlug, image, digest, config = {}, port, loopback = false, exposesPort = false, swap = 'stop-first', route = null, routed = null, pivot = null, rollback = false, releaseId = null }) {
      const name = containerName({ appId, project, environment, appSlug })
      if (releaseId != null && (typeof releaseId !== 'string' || !releaseId || releaseId.length > 200 || /[\s=]/.test(releaseId)))
        throw new Error(`release_id ${JSON.stringify(releaseId)} is not a release id`)
      checkRunConfig(config)
      checkSwap({ swap, loopback, exposesPort, port, path: config.healthCheck ?? null })
      const startFirst = swap === 'start-first'
      if (startFirst && (typeof route !== 'function' || typeof routed !== 'function'))
        throw new Error('a start-first swap needs the route it moves once the new container answers, and routed() to say which container the route dials')

      const argv = ['run', '-d', '--name', startFirst ? `${name}_next` : name, '--restart', 'unless-stopped']
      argv.push('--label', `${APP_LABEL}=${appId}`, '--label', `${APP_LABEL}.slug=${appSlug}`,
                '--label', `fjs.project=${project}`, '--label', `fjs.env=${environment}`)
      if (releaseId) argv.push('--label', `${RELEASE_LABEL}=${releaseId}`)
      // A loopback app answers only through Caddy, one hop the app must be told
      // about or every caller shares Caddy's address in its rate limiter
      // (`FJS-D617`, `FJS-1841`). Before the caller's env, so a stated value wins.
      if (loopback) argv.push('-e', 'FRONTIER_TRUST_PROXY=1')
      // The log cap and the stop grace `fli deploy` gives its container too.
      argv.push(...runFlags(config))
      const vars = splitEnv(config.env)
      argv.push(...vars.args)
      // An app Caddy fronts answers only through Caddy (`FJS-D565`): its port
      // on every interface is the same app over plain HTTP, around the
      // certificate. An app with no hostname keeps it, or nothing reaches it.
      // Start-first leaves the host port to Docker (`FJS-D1837`): the old
      // release still holds the App's own.
      if (port) argv.push('-p', startFirst ? `127.0.0.1::${config.containerPort ?? port}`
                                          : `${loopback ? '127.0.0.1:' : ''}${port}:${config.containerPort ?? port}`)
      // The host firewall drops a forwarded connection to any published port
      // not in its exposed set, and `syncExposed` builds that set from this
      // label, so the declaration lives and dies with the container.
      if (port && exposesPort && !loopback) argv.push('--label', `${EXPOSED_LABEL}=${port}`)
      // Addressed by digest where one is known — the tag is a name and two
      // builds share it. This is the half `Deployment.builtImage` records.
      const ref = await reference(image, digest)
      // A rollback's image was built here and has no registry to come back from;
      // Cleanup removes it, and the daemon's own answer names only the string.
      if (rollback && !await holds(ref))
        throw new Error(`${ref} is not on this machine — Cleanup or a prune removed it, and a build made here has no registry to come back from. Release the app again to build it`)
      const uid = await runsUnprivileged(ref) ? appUid(appId) : null
      if (uid != null) argv.push('--user', `${uid}:${uid}`)
      // The data a container keeps, in the app's host directory, which
      // outlives it: every release replaces the container, so a database
      // started without one comes back empty after its next release. A path
      // docker would read as anything but a mount point was refused above,
      // before the old container was touched.
      const data = config.volumePath != null ? await dataDir(appId, { make: true }) : null
      if (data) await nameLink(appId, appSlug)
      // Each volume beside it the same way: an image whose second path has no
      // mount writes into the container's own layer, and the next release
      // starts it empty with nothing failing.
      const mounts = data ? [`type=bind,src=${data},dst=${config.volumePath}`] : []
      const owned  = data ? [config.volumePath] : []
      const beside = []
      for (const v of data ? checkVolumes(config.volumes, config.volumePath) : []) {
        const dir = await volumeDir(appId, v.name, { make: true })
        beside.push(dir)
        mounts.push(`type=bind,src=${dir},dst=${v.path}`)
        owned.push(v.path)
      }
      for (const mount of mounts) argv.push('--mount', mount)
      if (config.cpuLimit   != null) argv.push('--cpus', String(config.cpuLimit))
      if (config.memLimitMb != null) argv.push('--memory', `${config.memLimitMb}m`)
      const group = checkNetwork(config.network)
      if (group) {
        await groupNetwork(group.name)
        argv.push('--network', group.name, '--network-alias', group.alias)
      }
      // The arguments after the image replace its CMD, as compose's `command:`
      // does; ntfy's image does nothing without `serve`.
      argv.push(ref, ...config.command ?? [])

      const chown = uid != null && data
        ? ['run', '--rm', '--user', '0:0', '--entrypoint', 'chown', ...mounts.flatMap(m => ['--mount', m]),
           ref, '-R', `${uid}:${uid}`, ...owned]
        : null
      const opts = Object.keys(vars.clientEnv).length ? { env: vars.clientEnv } : undefined
      const path = config.healthCheck ?? null
      const swapper = swapOf(appId, config.healthTimeout ?? null)
      // The mark goes only once a release serves: cleared for one that is refused
      // or fails, the next start of this process or the next put-back runs the
      // container the mark is about.
      const stayedDown = existsSync(stayedDownMark(appId))
      const clearMark  = () => rmSync(stayedDownMark(appId), { force: true })
      // `serving`: past the swap a throw is not a failed release to undo.
      const ranDigest  = async () => digest ?? await digestOf(image).catch(err => { throw Object.assign(err, { serving: true }) })
      if (startFirst) {
        const started = await swapper.startFirst({ name, argv, opts, before: chown, path, route, routed })
        clearMark()
        return { ...started, digest: await ranDigest(), swap }
      }
      const copies = data ? { volume: data, volumes: beside, image: ref } : null
      try {
        const { containerId } = await swapper.stopFirst({ name, argv, opts, before: chown, port, path, route, routed, pivot, copies, stayedDown })
        clearMark()
        return { containerId, digest: await ranDigest(), swap }
      } catch (err) {
        if (err.stayedDown) await markStayedDown(appId)
        else if (err.restored || err.serving) clearMark()
        throw err
      }
    },

    /**
     * The container's log, back to the operator.
     *
     * The gap this closes is `basecamp/web/src/routes/apps/[id]/index.mesa`,
     * which carries a comment saying its logs tab is absent because *nothing
     * stores or streams a log line* — true of the whole fleet, not of that
     * screen. `fli deploy:logs` answers the same question over ssh for one app
     * an operator is already sitting next to; this answers it for a fleet from
     * a console.
     *
     * **Bounded, and the bound is not advice.** `docker logs` on a container
     * that has been up for a month is however many gigabytes the driver kept,
     * read into this process's memory by the runner before anything can trim
     * it — so `tail` is clamped rather than defaulted, and the clamp is here
     * rather than in the caller, which is on another machine.
     *
     * stdout and stderr come back separately because that is how the container
     * wrote them and joining them here would invent an interleaving that is not
     * the one that happened.
     */
    async logs({ appId, tail = 200, since = null } = {}) {
      const { live: name } = await containersOf(appId)
      // A caller-supplied count reaches an argv array rather than a shell, so
      // this is a resource bound and not an injection guard.
      const lines = Math.min(Math.max(Number.parseInt(tail, 10) || 200, 1), MAX_LOG_LINES)
      const argv  = ['docker', 'logs', '--tail', String(lines)]
      // Docker's own vocabulary — an RFC3339 stamp or a duration like `10m`.
      // Anything else is refused BY DOCKER, whose message is more use than a
      // second grammar maintained here.
      if (since != null && String(since).trim() !== '') argv.push('--since', String(since))
      if (!name) return { running: false, tail: lines, since, stdout: '', stderr: '', error: 'no such container' }
      argv.push(name)

      const result = await run(argv)
      // A container that is not there is a 404-shaped answer rather than a
      // failure: basecamp asks this about an app it believes is deployed, and
      // *no such container* is the useful sentence.
      if (result.exitCode !== 0 && /No such container/i.test(result.stderr ?? ''))
        return { running: false, tail: lines, since, stdout: '', stderr: '', error: 'no such container' }
      if (result.exitCode !== 0)
        throw new Error(result.stderr?.trim() || `docker logs exited ${result.exitCode}`)

      return { running: true, tail: lines, since, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    },

    /**
     * The container's log as it is written — `docker logs --follow`, a line at
     * a time, for as long as the caller holds the stream. `tail` is the same
     * clamp `logs` applies, so the backlog a follow opens with is bounded too.
     * A container that is not there arrives as docker's own stderr line and
     * the end of the stream.
     */
    async *follow({ appId, tail = 200, since = null, signal } = {}) {
      const { live } = await containersOf(appId)
      if (!live) { yield { stream: 'stderr', text: `no such container for app ${appId}` }; return }
      const asked = Number.parseInt(tail, 10)
      const lines = Math.min(Math.max(Number.isNaN(asked) ? 200 : asked, 0), MAX_LOG_LINES)
      const argv  = ['docker', 'logs', '--follow', '--tail', String(lines)]
      if (since != null && String(since).trim() !== '') argv.push('--since', String(since))
      argv.push(live)
      yield* followLines(stream(argv), signal)
    },

    async stop({ appId }) {
      const { live, all } = await containersOf(appId)
      // A `_replaced` left by a swap that never finished goes too: kept, the
      // app's next release would bring it back as the last good container of
      // an app somebody removed, and it holds the data directory in the meantime.
      // A refused `rm -f` is a throw (`FJS-3888`): answered as `stopped: false`
      // the route went on to remove the Caddy route of a container still serving.
      const groups = all.length ? await groupNetworksOf(all) : []
      if (all.length) await docker(['rm', '-f', ...all])
      for (const net of groups) await dropIfEmpty(net)
      // No container is not an error: a first deploy has no previous one, and
      // Basecamp treats this step as non-fatal for that reason.
      return { stopped: !!live }
    },

    /**
     * Refill the firewall's exposed set from the containers that declare a
     * port, whole and in one nft transaction, so a port an app stopped
     * declaring leaves with the next sync. Stopped containers count: after a
     * reboot the firewall unit reloads an empty set before Docker has restarted
     * anything, and an exposed app would stay dropped until its next release.
     * A `_replaced` is never served, so its port does not count.
     *
     * A machine with no basecamp table answers `synced: false` rather than
     * throwing: nothing there drops a forwarded port, and the posture report
     * grades that. A failure fails closed, since a port missing from the set
     * is dropped.
     */
    syncExposed() {
      // One at a time: a listing read before a newer release must not be
      // written after it, which would drop that release's port.
      const next = exposing.then(fillExposed)
      exposing = next.catch(() => {})
      return next
    },

    published,
    healthCheck,

    /**
     * An archive already on this machine, extracted into the app's data
     * directory (`FJS-D943`) — adopting a running app's SQLite files, or a backup run
     * backwards. `path` is under `restoreDir` and nowhere else: a signed caller
     * naming `/etc/shadow` would otherwise read any file on the box into a
     * directory it can then download. The archive is put there by `scp` or
     * `rsync`, and stays, so a failed restore is run again.
     *
     * With `url` instead, a pre-signed GET Basecamp minted for a backup in a
     * bucket (`FJS-D1521`), the archive is fetched into that directory, its
     * sha256 checked against the one `/backup` answered when it was taken, and
     * extracted the same way; the fetched copy is removed after. The check
     * comes before `tar`, since a swapped object would otherwise be written
     * into the app's data before anything could tell.
     *
     * `perFile` restores a wrapped `.db` (`FJS-D1724`): each top-level `.db`
     * in the archive replaces its own file and that file's `-wal`/`-shm`, and
     * the rest of the directory stays.
     *
     * `volumes` names the app's volumes beside `data` (`FJS-D2529`): an
     * archive's `volumes.json` must list exactly those, and each is put back at
     * `apps/<app>/volumes/<name>/`. Absent, the archive must list none.
     */
    async restore({ appId, path, url, sha256, overwrite = false, perFile = false, runId, volumes: wanted }) {
      checkAppId(appId)
      const volumes = volumeNames(wanted)
      if (volumes.length && perFile === true) throw new Error('per_file replaces databases in data alone; send no volumes with it')
      if (runId !== undefined && (typeof runId !== 'string' || !runId || runId.length > 100)) throw new Error('run_id is a string of 1 to 100 characters')
      if (url === undefined) return extract({ appId, path, overwrite, perFile, runId, volumes })
      if (path !== undefined) throw new Error('send path or url, not both')
      let parsed
      try { parsed = new URL(url) } catch { throw new Error('url is not a URL') }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error(`url is ${parsed.protocol}, not http(s)`)
      if (typeof sha256 !== 'string' || !SHA256.test(sha256)) throw new Error('a restore by url needs the archive\'s sha256, 64 hex characters')
      await refuseHeld(appId)

      await mkdir(restoreDir, { recursive: true, mode: 0o700 })
      const root = await realpath(restoreDir)
      const name = `fetched-${appId}-${randomBytes(6).toString('hex')}.tar.gz`
      try {
        const res = await fetchFn(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        if (!res.ok) throw new Error(`the bucket refused the archive: ${bucketSaid(res.status, await res.text().catch(() => ''))}`)
        const hash = createHash('sha256')
        await pipeline(
          Readable.fromWeb(res.body),
          async function* (chunks) { for await (const chunk of chunks) { hash.update(chunk); yield chunk } },
          createWriteStream(`${root}/${name}.partial`, { mode: 0o600 }),
        )
        const got = hash.digest('hex')
        if (got !== sha256) throw new Error(`the archive fetched is not the one taken (sha256 ${got}, expected ${sha256}) — nothing was restored`)
        await rename(`${root}/${name}.partial`, `${root}/${name}`)
        return { ...await extract({ appId, path: name, overwrite, perFile, runId, volumes }), sha256 }
      } finally {
        await rm(`${root}/${name}.partial`, { force: true })
        await rm(`${root}/${name}`, { force: true })
      }
    },

    /** Whether the restore a caller named by `run_id` reached the step that empties
     *  the data directory. Answers for that run only: a marker another run left says
     *  nothing about this one. */
    async restoreBegan({ appId, runId }) {
      checkAppId(appId)
      if (typeof runId !== 'string' || !runId) throw new Error('restore_began needs a run_id')
      const marker = await readFile(`${restoreBeganDir}/${appId}.json`, 'utf8').then(JSON.parse, () => null)
      return { began: marker?.run_id === runId }
    },

    /** Refuses before a replica restore downloads anything; `restoreFiles`
     *  asks again, since the app may have started in between. */
    async refuseHeld({ appId }) {
      checkAppId(appId)
      return { data_dir: await refuseHeld(appId) }
    },

    /**
     * The `.db` files `replicator.stage` restored into `dir`, copied into the
     * app's stopped data directory in a throwaway container with no network.
     * `dir` is the replicator's own staging directory, never a caller's path.
     */
    async restoreFiles({ appId, dir, overwrite = false }) {
      checkAppId(appId)
      const src = await realpath(dir)
      if (/[,:]/.test(src)) throw new Error(`'${src}' has a ':' or ',' that a mount cannot carry`)
      const data = await refuseHeld(appId)
      await dataDir(appId, { make: true })
      const result = await run([
        'docker', 'run', '--rm', '--network', 'none',
        '-e', `FRONTIER_OVERWRITE=${overwrite === true ? 1 : 0}`,
        '--mount', `type=bind,src=${data},dst=/data`,
        '--mount', `type=bind,src=${src},dst=/restore,readonly`,
        RESTORE_IMAGE, 'sh', '-c', FILES_SCRIPT,
      ], { timeoutMs: RESTORE_TIMEOUT_MS })
      if (result.exitCode === 3) throw holdsAlready(data, result.stderr)
      if (result.exitCode !== 0) {
        const said = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ')
        throw new Error(`restore into ${data} failed (exit ${result.exitCode}): ${said}`)
      }
      const [files, bytes] = result.stdout.trim().split('\n').at(-1).split(/\s+/).map(Number)
      return { data_dir: data, files, bytes, overwrite: overwrite === true }
    },

    /**
     * A copy of an app's databases proven by the app's own release image
     * (`FJS-D1524`): `dir`, the replicator's staging directory, mounted at
     * `DRILL_MOUNT` in a throwaway container with no network, running
     * `litestone restore --verify-only`. The schema is the one the image ships
     * and the encryption key is the release's own, passed by NAME with its
     * value in the runner's environment, so no secret is in argv. The image
     * runs as root: the copy is root's, and the container reaches nothing.
     * A report that says the copy is bad is an answer; a verify that never
     * ran is a throw.
     */
    async verifyCopy({ appId, dir, image, digest, env = {} }) {
      checkAppId(appId)
      if (typeof image !== 'string' || !image) throw new Error('a drill needs the image of the release it proves')
      const keys = Object.keys(env ?? {})
      const bad  = keys.find(k => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof env[k] !== 'string')
      if (bad !== undefined) throw new Error(`env '${bad}' is not a plain name with a string value`)
      const src = await realpath(dir)
      if (/[,:]/.test(src)) throw new Error(`'${src}' has a ':' or ',' that a mount cannot carry`)
      const ref  = await reference(image, digest)
      const vars = splitEnv(env)
      const result = await run([
        'docker', 'run', '--rm', '--network', 'none', '--user', '0:0',
        ...vars.args,
        '--mount', `type=bind,src=${src},dst=${DRILL_MOUNT}`,
        '--entrypoint', 'bun', ref,
        'x', 'litestone', 'restore', `--verify-only=${DRILL_MOUNT}`, '--json',
        ...(env.ENCRYPTION_KEY ? [] : ['--without-key']),
      ], { env: vars.clientEnv, timeoutMs: VERIFY_TIMEOUT_MS })
      const json = result.stdout.slice(result.stdout.indexOf('{'))
      let report = null
      try { report = json ? JSON.parse(json) : null } catch {}
      if (!report || typeof report.ok !== 'boolean') {
        const said = stripVTControlCharacters(result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ')
        throw new Error(`the verify did not run in ${ref} (exit ${result.exitCode}): ${said}`)
      }
      return { verified: report.ok, verify: report }
    },

    /**
     * Whether a release image's litestone can serve Studio in Basecamp: asked
     * before anything is staged, so an older image is refused in words rather
     * than as a socket that never appears. Runs as `studioUser(appId)`, no network.
     */
    async studioReady({ appId, image, digest }) {
      checkAppId(appId)
      if (typeof image !== 'string' || !image) throw new Error('Studio needs the image of the release whose schema reads the copy')
      const { user } = studioUser(appId)
      const ref  = await reference(image, digest)
      const said = await run(['docker', 'run', '--rm', '--network', 'none', '--user', user, '-e', 'HOME=/tmp',
        '--entrypoint', 'bun', ref, 'x', 'litestone', 'studio', '--help'], { env: {}, timeoutMs: STUDIO_PROBE_MS })
      const text    = stripVTControlCharacters(`${said.stdout ?? ''}${said.stderr ?? ''}`)
      const missing = STUDIO_FLAGS.filter(f => !text.includes(f))
      if (said.exitCode !== 0 || missing.length)
        throw new Error(`this release's litestone predates Studio in Basecamp — redeploy to open it (${ref} names no ${missing.join(', ') || 'studio --help'})`)
      return { ref }
    },

    /**
     * Litestone Studio over a staged copy (`FJS-D2513`): `dir`, the replicator's
     * staging directory, mounted at `STUDIO_MOUNT` in a container with no
     * network, serving `--redact` on a unix socket inside the mount. No key
     * reaches the container: `--redact` is keyless and the container's
     * environment is the image's plus `HOME`, with `ENCRYPTION_KEY` blanked so
     * an image's own ENV cannot supply one (litestone reads a blank as absent).
     *
     * It runs as `studioUser(appId)`: the copy is a 0700 directory its user
     * owns, and the socket Studio makes is one Outpost reaches without widening
     * its mode — as the same uid, or as root. One per App: an earlier one is
     * removed first; the caller unstages its directory.
     */
    openStudio({ appId, dir, ref, waitMs = studioWaitMs }) {
      // One at a time per App: two opens would each find no container to
      // remove and both start one.
      return serially(`${appId}#studio`, async () => {
        checkAppId(appId)
        const { user, owner } = studioUser(appId)
        const src  = await realpath(dir)
        if (/[,:]/.test(src)) throw new Error(`'${src}' has a ':' or ',' that a mount cannot carry`)
        const socket = `${src}/${STUDIO_SOCKET}`
        if (Buffer.byteLength(socket) > SOCKET_PATH_MAX)
          throw new Error(`${socket} is ${Buffer.byteLength(socket)} bytes, longer than a unix socket path can be (${SOCKET_PATH_MAX})`)
        await this.closeStudio({ appId })
        await chmod(src, 0o700)
        if (owner != null) {
          const handed = await run(['chown', '-R', `${owner}:${owner}`, '--', src])
          if (handed.exitCode !== 0)
            throw new Error(`the staged copy could not be handed to ${appId}'s uid ${owner}: ${(handed.stderr || handed.stdout || '').trim()}`)
        }
        const started = await run(['docker', 'run', '-d', '--network', 'none', '--label', `fjs.studio=${appId}`,
          '--label', `fjs.studio.dir=${src}`,
          '--user', user, '-e', 'HOME=/tmp', '-e', 'ENCRYPTION_KEY=',
          '--mount', `type=bind,src=${src},dst=${STUDIO_MOUNT}`,
          '--entrypoint', 'bun', ref,
          'x', 'litestone', 'studio', `--copy=${STUDIO_MOUNT}`, '--socket', `${STUDIO_MOUNT}/${STUDIO_SOCKET}`, '--redact', '--no-open',
        ], { env: {} })
        if (started.exitCode !== 0) {
          const said = (started.stderr || started.stdout || '').trim().split('\n').slice(-3).join(' ')
          throw new Error(`Studio did not start in ${ref} (exit ${started.exitCode}): ${said}`)
        }
        const container = started.stdout.trim().split('\n').at(-1)
        const deadline  = Date.now() + waitMs
        while (!existsSync(socket) && Date.now() < deadline) await Bun.sleep(100)
        if (!existsSync(socket)) {
          const logs = await run(['docker', 'logs', '--tail', '5', container])
          await run(['docker', 'rm', '-f', container])
          const said = stripVTControlCharacters(`${logs.stdout ?? ''}${logs.stderr ?? ''}`).trim().split('\n').slice(-3).join(' ')
          throw new Error(`Studio in ${ref} made no socket in ${Math.round(waitMs / 1000)} s: ${said}`)
        }
        return { container, socket }
      })
    },

    /** Every Studio container of `appId`, removed; with `container`, only that
     *  one, so a timer ending an old session cannot take the App's newer one. */
    async closeStudio({ appId, container = null }) {
      checkAppId(appId)
      if (container != null) {
        if (typeof container !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) throw new Error(`'${container}' is not a container id`)
        const gone = await run(['docker', 'rm', '-f', container])
        return { removed: gone.exitCode === 0 ? [container] : [] }
      }
      const found = await run(['docker', 'ps', '-aq', '--filter', `label=fjs.studio=${appId}`])
      const ids   = (found.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean)
      return { removed: await removedOf(ids, id => id) }
    },

    /** Every Studio container on the machine, removed, and the staging
     *  directory each was labelled with: a session lives in one process's
     *  memory, so after a restart nothing could relay to or close them. */
    async sweepStudios() {
      const found = await run(['docker', 'ps', '-a', '--filter', 'label=fjs.studio', '--format', '{{.ID}}\t{{.Label "fjs.studio.dir"}}'])
      if (found.exitCode !== 0) throw new Error(`docker ps failed (exit ${found.exitCode}): ${(found.stderr || '').trim()}`)
      const rows = (found.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean).map(l => l.split('\t'))
      const gone = await removedOf(rows, ([id]) => id)
      return { removed: gone.map(([id]) => id), dirs: gone.map(([, dir]) => dir).filter(Boolean) }
    },

    /**
     * The release image's API over a staged copy (`FJS-D1996`), with
     * `FRONTIER_READ_ONLY_COPY=<asOf>` set and nothing outbound. It is
     * answered only once the API says `x-frontier-read-only`; anything else
     * removes the container and throws, and the caller unstages `dir`.
     *
     * Each serve is a new container beside the App's last copy, which is
     * removed only once this one answers: a refresh never leaves a reader
     * with no copy, and a refresh that fails leaves the old one serving.
     * `replaced` names the copies removed, so the caller unstages their dirs.
     *
     * The copy is the Outpost's own 0700 directory, so the container runs as
     * root, as the drill's does: an app uid could neither read the copy nor
     * write the sessions file beside it.
     *
     * The image comes from `copyImage`: held here, else fetched from
     * `imageUrl` (a pre-signed GET of what `exportImage` uploaded) and loaded
     * under a tag named for `imageSha256`, so a machine that never built the
     * release can serve it.
     *
     * A chain of its own, not the App's: a copy touches none of the App's
     * containers or data, and a deploy must not wait behind a copy's boot.
     */
    serveCopy: ({ appId, dir, image, digest, imageUrl, imageSha256, asOf, config = {} }) => serially(`${appId}#copy`, async () => {
      checkAppId(appId)
      if (typeof image !== 'string' || !image) throw new Error('a copy needs the image of the release it serves')
      if (typeof asOf !== 'string' || !Number.isFinite(Date.parse(asOf))) throw new Error(`as_of '${asOf}' is not a time`)
      const volumePath = config.volumePath
      if (!VOLUME_PATH.test(volumePath ?? '') || volumePath.split('/').includes('..'))
        throw new Error(`volume_path: ${JSON.stringify(volumePath)} is not an absolute path — a copy is mounted where the release keeps its data`)
      const port = Number(config.containerPort ?? config.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535)
        throw new Error('a copy needs the port its API listens on — config.containerPort or config.port')
      const vars = splitEnv({ FRONTIER_TRUST_PROXY: '1', ...config.env ?? {}, FRONTIER_READ_ONLY_COPY: asOf })
      const src = await realpath(dir)
      if (/[,:]/.test(src) || /[,:]/.test(dir)) throw new Error(`'${src}' has a ':' or ',' that a mount cannot carry`)
      await copyNetwork()
      const fixedIp = await freeCopyIp()
      const before = await copiesOf(appId)
      const name = `fjs-copy--${appId}-${Date.now().toString(36)}`
      const { ref, started } = await keepingImage(`${COPY_IMAGE}:${imageSha256}`, async () => {
        const ref = await copyImage({ image, digest, imageUrl, imageSha256 })
        const started = await run(['docker', 'run', '-d', '--name', name, '--restart', 'unless-stopped',
          '--network', COPY_NETWORK, '--ip', fixedIp, '--user', '0:0',
          '--label', `${COPY_LABEL}=${appId}`, '--label', `${COPY_DIR_LABEL}=${dir}`, '--label', `${COPY_PORT_LABEL}=${port}`, '--label', `${COPY_IP_LABEL}=${fixedIp}`,
          ...runFlags({}), ...vars.args,
          '--mount', `type=bind,src=${src},dst=${volumePath}`,
          ref, ...config.command ?? []], { env: vars.clientEnv })
        return { ref, started }
      })
      if (started.exitCode !== 0) {
        await run(['docker', 'rm', '-f', name])
        throw new Error(`the copy's container did not start (exit ${started.exitCode}): ${(started.stderr || started.stdout || '').trim().split('\n').slice(-3).join(' ')}`)
      }
      try {
        const ip = await copyAddress(name)
        await untilReadOnly({ name, url: `http://${ip}:${port}/` }, healthBudgetS(config.healthTimeout ?? null))
        const replaced = await removedOf(before, old => old.container)
        await dropOtherCopyImages(ref).catch(() => {})
        return { container: name, upstream: `${ip}:${port}`, asOf, replaced }
      } catch (err) {
        await run(['docker', 'rm', '-f', name])
        throw err
      }
    }),

    /**
     * The release image saved, gzipped and PUT to `uploadUrl`, a pre-signed
     * URL Basecamp minted (`FJS-D1914`): the bytes a copy's machine loads
     * when it never built the release. `digest` is saved where this daemon
     * holds it, else `image`. The sha256 is of the gzip bytes, which is what
     * `copyImage` checks the fetched object against. The file is removed
     * either way, since the image itself stays on this box; a refused upload
     * is ANSWERED, as `/backup`'s is.
     */
    exportImage: ({ appId, image, digest, uploadUrl }) => serially(`${appId}#image`, async () => {
      checkAppId(appId)
      if (typeof uploadUrl !== 'string') throw new Error('upload_url is required')
      checkUploadUrl(uploadUrl)
      if (typeof image !== 'string' || !image || image.startsWith('-')) throw new Error('an image export needs the image of the release')
      const ref = isDigest(digest) && await holds(digest) ? digest : await holds(image) ? image : null
      if (!ref) throw new Error(`this machine holds neither ${isDigest(digest) ? `${digest} nor ` : ''}${image}, so there is no image to export — build or pull the release here first`)

      await mkdir(backupDir, { recursive: true, mode: 0o700 })
      const root = await realpath(backupDir)
      const path = `${root}/image-${appId}-${randomBytes(6).toString('hex')}.tar.gz`
      const proc = stream(['docker', 'save', ref])
      const timer = setTimeout(() => proc.kill(), BACKUP_TIMEOUT_MS)
      const stderr = new Response(proc.stderr).text().catch(() => '')
      const hash = createHash('sha256')
      let bytes = 0
      try {
        await pipeline(
          Readable.fromWeb(proc.stdout), createGzip(),
          async function* (chunks) { for await (const chunk of chunks) { hash.update(chunk); bytes += chunk.length; yield chunk } },
          createWriteStream(`${path}.partial`, { mode: 0o600 }),
        ).catch(err => { proc.kill(); throw err })
        const exitCode = await proc.exited
        if (exitCode !== 0) {
          const said = (await stderr).trim().split('\n').slice(-3).join(' ')
          throw new Error(`docker save ${ref} failed (exit ${exitCode}): ${said}`)
        }
        await rename(`${path}.partial`, path)
        return { bytes, sha256: hash.digest('hex'), ...await putFile(uploadUrl, path) }
      } finally {
        clearTimeout(timer)
        await rm(`${path}.partial`, { force: true })
        await rm(path, { force: true })
      }
    }),

    /** The running copy's `<ipv4>:<port>`, or null when none runs. */
    servingCopy: ({ appId }) => serially(`${appId}#copy`, async () => {
      checkAppId(appId)
      return copyDial(appId)
    }),

    /**
     * The running copy's route written again with `host` and `hosts`
     * (`ingress.routeCopy`), without restaging it: how the App's main
     * hostnames move onto the copy and back (`IDEAS/read-only-copy.md` 3.1).
     * Inside the copy's chain, so the dial is the container a serve left.
     * Neither takes the route out, as a serve without them does.
     */
    rerouteCopy: ({ appId, ingress, host = null, hosts = [] }) => serially(`${appId}#copy`, async () => {
      checkAppId(appId)
      if (!host && !hosts?.length) return ingress.unrouteCopy({ appId })
      const dial = await copyDial(appId)
      if (!dial) throw new Error(`no copy of app ${appId} is running on this machine — refresh it first`)
      return ingress.routeCopy({ appId, host, hosts, dial })
    }),

    /** Every copy of the App removed; the caller unstages the dirs named. */
    unserveCopy: ({ appId }) => serially(`${appId}#copy`, async () => {
      const copies = await copiesOf(appId)
      for (const c of copies) {
        const removed = await run(['docker', 'rm', '-f', c.container])
        if (removed.exitCode !== 0) throw new Error(`${c.container} was not removed (exit ${removed.exitCode}): ${(removed.stderr ?? '').trim()}`)
      }
      return { removed: copies }
    }),

    /**
     * The app's data directory tarred into `backupDir` on this machine
     * (`FJS-D679`, `FJS-1782`). The archive is written here and the answer is
     * its path, so no bytes cross the command port. A running container is a
     * SQLite writer with the file open: its `-wal` is in the archive beside
     * the database and a restore replays it, so the script retakes a tar that
     * saw a file move and refuses data that never holds still (exit 4).
     *
     * With `uploadUrl`, a pre-signed PUT Basecamp minted for one object
     * (`FJS-D1485`), the finished archive is streamed to it from this process:
     * the capture container has no network, and this machine holds no bucket
     * key — the signature in the URL is the whole credential and it expires.
     * The answer then carries `uploaded`, and `upload_error` in the bucket's
     * words when it did not land. The archive stays on disk either way, so a
     * refused upload is a backup that exists and has not left yet.
     *
     * `volumes` names the app's volumes beside `data` (`FJS-D2529`); each rides
     * in the archive as `volumes/<name>/`. Absent, the archive is the data
     * volume alone, as every archive before them.
     */
    async backup({ appId, uploadUrl, volumes: wanted }) {
      const dir = await dataDir(appId)
      const volumes = volumeNames(wanted)
      if (uploadUrl !== undefined) checkUploadUrl(uploadUrl)
      if (!await stat(dir).then(s => s.isDirectory(), () => false))
        throw new Error(`${dir} does not exist on this machine — the app has no data here to back up`)
      const extra = []
      for (const name of volumes) {
        const at = await volumeDir(appId, name)
        // An archive without it would restore as a volume emptied.
        if (!await stat(at).then(s => s.isDirectory(), () => false))
          throw new Error(`${at} does not exist on this machine — release the app with its '${name}' volume before backing it up`)
        extra.push('--mount', `type=bind,src=${at},dst=/volumes/${name},readonly`)
      }

      await mkdir(backupDir, { recursive: true, mode: 0o700 })
      const root = await realpath(backupDir)
      if (/[,:]/.test(root)) throw new Error(`'${root}' has a ':' or ',' that a mount cannot carry`)

      // `:` is legal in a filename and awkward to scp.
      const name = `${appId}-${new Date().toISOString().replace(/[:.]/g, '-')}.tar.gz`
      const result = await run([
        'docker', 'run', '--rm', '--network', 'none',
        '-e', `FRONTIER_NAME=${name}`,
        '-e', `FRONTIER_OWNER=${process.getuid()}:${process.getgid()}`,
        ...(volumes.length ? ['-e', `FRONTIER_VOLUMES=${volumes.join(' ')}`, '-e', `FRONTIER_VOLUMES_JSON=${JSON.stringify(volumes)}`] : []),
        '--mount', `type=bind,src=${dir},dst=/data,readonly`,
        ...extra,
        '--mount', `type=bind,src=${root},dst=/out`,
        RESTORE_IMAGE, 'sh', '-c', BACKUP_SCRIPT,
      ], { timeoutMs: BACKUP_TIMEOUT_MS })
      if (result.exitCode !== 0) {
        const said = (result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ')
        throw new Error(`backup of ${dir} failed (exit ${result.exitCode}): ${said}`)
      }
      // The digest is the capture container's; it is what a restore by URL
      // checks the fetched copy against (`FJS-D1521`).
      const [size, count, digest] = result.stdout.trim().split('\n').at(-1).split(/\s+/)
      const bytes  = Number(size), files = Number(count)
      const sha256 = SHA256.test(digest ?? '') ? digest : null
      const path = `${root}/${name}`
      const carried = volumes.length ? { volumes } : {}
      if (uploadUrl === undefined) return { data_dir: dir, path, bytes, files, sha256, ...carried }

      // Answered, never thrown: the archive exists and the path is the answer.
      // A throw here would read as a backup that failed.
      return { data_dir: dir, path, bytes, files, sha256, ...carried, ...await putFile(uploadUrl, path) }
    },

    /**
     * One archive already on this machine, PUT to a URL Basecamp minted: the
     * pull behind a Download button, for an archive no bucket holds. `path`
     * is held to `archiveOf`. Throws a sentence for a refusal, and for a PUT
     * that did not land, since there is nothing else to answer.
     */
    async sendBackup({ appId, path, uploadUrl }) {
      if (typeof uploadUrl !== 'string') throw new Error('upload_url is required')
      checkUploadUrl(uploadUrl)
      const { root, file } = await archiveOf(appId, path)
      if (!root) throw new Error(`${backupDir} does not exist on this machine — it holds no backups`)
      if (!file) throw new Error(`${path} is no longer on this machine`)
      const info = await stat(file)
      if (!info.isFile()) throw new Error(`${path} is not a file`)

      const hash = createHash('sha256')
      for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
      const sent = await putFile(uploadUrl, file)
      if (!sent.uploaded) throw new Error(`the upload of ${path} failed: ${sent.upload_error}`)
      return { bytes: info.size, sha256: hash.digest('hex') }
    },

    /**
     * One archive deleted, held to `archiveOf`. Answers what it removed: a file
     * already gone is `removed: false`, so Basecamp can still drop a row whose
     * archive went another way. It does not join the app's chain: `backup`
     * writes a new name and renames it in, so no run of it holds this file.
     */
    async removeBackup({ appId, path }) {
      const { file } = await archiveOf(appId, path)
      if (!file) return { path, removed: false, bytes: 0 }
      const info = await stat(file)
      if (!info.isFile()) throw new Error(`${path} is not a file`)
      await rm(file)
      return { path: file, removed: true, bytes: info.size }
    },

    /** Every archive on this machine, whichever app it names. */
    async listBackups() {
      const root = await realpath(backupDir).catch(() => null)
      return { dir: backupDir, archives: root ? await archivesIn(root) : [] }
    },

    /** An operator's script, as root over the box. The unit is sandboxed and the
     *  script is not: it runs in a transient unit the manager starts, so it
     *  never inherits this process's namespace (`FJS-D602`). Basecamp says so
     *  on the screen that submits one. */
    async exec({ command, timeoutSeconds }) {
      if (!command) throw new Error('exec needs a command')
      // `timeout_s` is the caller's number, and `0` or `null` from a Job saved
      // that way must not reach `run` as "never kill" (`FJS-1857`).
      if (!(timeoutSeconds > 0)) timeoutSeconds = 300
      // Killing the systemd-run client leaves its unit running, so the unit
      // carries the bound itself and the client's is the backstop. The system
      // manager refuses a non-root caller (a drive, a CI runner) through
      // polkit, so one starts the unit in its own user manager instead —
      // still a transient unit, run as that user. A unit with no description
      // is described by its command line, which the journal then prints whole,
      // secrets in a Job's command and seedOwner's password included.
      const user   = process.getuid?.() === 0 ? [] : ['--user']
      const result = await run([
        'systemd-run', ...user, '--no-ask-password', '--pipe', '--wait', '--collect', '--quiet',
        '--description=outpost exec',
        `--property=RuntimeMaxSec=${Math.ceil(timeoutSeconds)}`,
        '--', 'sh', '-c', command,
            // A delay past 2^31-1 ms fires at once rather than never.
      ], { timeoutMs: Math.min((timeoutSeconds + 10) * 1_000, 2 ** 31 - 1) })
      return { exit_code: result.exitCode, stdout: result.stdout, stderr: result.stderr }
    },

    /**
     * At start, every app whose only container is a `_replaced` gets it back
     * under its own name and started (`FJS-3865`): a process killed mid-swap
     * leaves the last good release stopped and the app down until its next
     * deploy. Beside a `_next` with nothing live, the route had already moved
     * and the new release is the one to serve, so that is named into place.
     * Answers the names put back; a failure is logged per app.
     */
    async reconcile({ log = console } = {}) {
      const listed = await run(['docker', 'ps', '-a', '--filter', `label=${APP_LABEL}`, '--format', `{{.Names}}\t{{.Label "${APP_LABEL}"}}`])
      if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
      const apps = new Set(String(listed.stdout ?? '').split('\n')
        .map(line => line.trim().split('\t')).filter(([name, app]) => name?.endsWith('_replaced') && app).map(([, app]) => app))
      const restored = []
      for (const appId of apps) {
        await serially(appId, async () => {
          const { live, replaced, next } = await containersOf(appId)
          if (live || !replaced) return
          // Left stopped by a failed release that may have moved the database;
          // starting it here is the put-back that release refused (`FJS-D2044`).
          if (existsSync(stayedDownMark(appId))) return
          if (next) {
            const served = next.slice(0, -'_next'.length)
            await docker(['rename', next, served])
            // A machine restart starts both, and two releases on one database are two writers.
            await docker(['stop', replaced])
            log.warn?.(`outpost: ${next} was left serving by an unfinished swap — named ${served}, and ${replaced} stopped`)
            return
          }
          const name = replaced.slice(0, -'_replaced'.length)
          await docker(['rename', replaced, name])
          await docker(['start', name])
          log.warn?.(`outpost: ${name} was left set aside by an unfinished swap — renamed back and started`)
          restored.push(name)
        }).catch(err => log.error?.(`outpost: app ${appId}'s set-aside container was not put back — ${err.message}`))
      }
      return { restored }
    },

    /**
     * Every App's routes onto the port its container answers on now
     * (`FJS-D1890`): a start-first container's host port is Docker's pick and
     * changes on every restart, so a route left as the last deploy wrote it
     * 502s. An App with an operation running is skipped until the next pass:
     * a swap owns its route until it finishes, and waiting out a build would
     * leave every App after it on a dead port. A failure is logged per App and never stops the others.
     * Answers the moves made.
     */
    async repoint({ ingress, log = console }) {
      const listed = await run(['docker', 'ps', '-a', '--filter', `label=${APP_LABEL}`, '--format', `{{.Label "${APP_LABEL}"}}`])
      if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${(listed.stderr ?? '').trim()}`)
      const apps = new Set(String(listed.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean))
      const moves = []
      for (const appId of apps) {
        if (chains.has(appId)) continue
        await serially(appId, async () => {
          if ((await containersOf(appId)).next) return
          const port = (await published({ appId }))?.port
          if (!port) return
          const { moved } = await ingress.repoint({ appId, port })
          for (const m of moved) {
            log.warn?.(`outpost: app ${appId}'s route ${m.id} dialed :${m.from} and its container is on :${m.to} — re-pointed`)
            moves.push({ appId, ...m })
          }
        }).catch(err => log.error?.(`outpost: app ${appId}'s route was not re-pointed — ${err.message}`))
      }
      moves.push(...await repointCopies({ ingress, log }))
      return { moves }
    },

    /** Run `fn` as one of the app's serialized operations. A caller doing
     *  several steps to one app (`/deploy`: build, route, swap) takes the chain
     *  once and passes `held: true` to the operations inside, which would
     *  otherwise queue behind their own caller and never run. */
    exclusive(appId, fn) { return serially(appId, fn) },

    hold,

    /** Refuse new per-app work and wait for what is running, up to `timeoutMs`.
     *  Answers whether everything finished; a SIGTERM exits either way. */
    async drain(timeoutMs = DRAIN_MS) {
      closing = true
      let timer
      const done = await Promise.race([
        Promise.all([...chains.values()]).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), timeoutMs) }),
      ])
      clearTimeout(timer)
      return { drained: done, pending: [...chains.keys()] }
    },
  }

  // Each of these renames, removes or writes an app's containers, data or
  // clone, so two of them for one app run one after the other (`FJS-3849`).
  // `restoreFiles` asks `refuseHeld` again inside the chain, which is what
  // closes `/replica/restore`'s gap between its check and its copy.
  for (const method of ['build', 'deploy', 'stop', 'restore', 'restoreFiles', 'backup']) {
    const unlocked = api[method]
    api[method] = (args = {}) => args.held === true
      ? unlocked.call(api, args)
      : serially(args.appId, () => unlocked.call(api, args))
  }
  return api
}

/*
 * ─── posture ─────────────────────────────────────────────────────────────────
 *
 * What the machine's defenses look like, as FACTS: Basecamp grades them against
 * what it knows the box should run (`IDEAS/server-posture.md`), so a verdict
 * here would be a second owner of that and a stale one until this is upgraded.
 *
 * A reading whose command fails is `null` — unknown, which is neither absent
 * nor passing. Every key is always present, and one tool missing from the box
 * must cost its own reading and nothing else.
 *
 * The argv here is the table `test/fixtures/posture/capture.mjs` records, and
 * the replay test refuses any argv the capture does not hold, so the two move
 * together.
 */

// apt.systemd.daily touches this only after the install pass's unattended-upgrade
// succeeds. The log is written by the download-only apt-daily pass too, so its
// mtime reads a box that has never upgraded as one that did today.
const UPGRADE_STAMP = '/var/lib/apt/periodic/upgrade-stamp'

const BOX = layout()
// The units `host.unneeded-services` wants off (`FJS-D1825`); Basecamp's
// enrollment.ts holds the commands that turn them off.
const UNNEEDED_UNITS = ['multipathd.service', 'multipathd.socket', 'fwupd.service', 'fwupd-refresh.timer']
// SQLite is linked into Bun, so only that Bun can say which one it holds.
const SQLITE_VERSION = 'import { Database } from "bun:sqlite"; console.log(new Database(":memory:").query("select sqlite_version() v").get().v)'
const POSTURE = {
  os:              ['cat', '/etc/os-release'],
  kernelRunning:   ['uname', '-r'],
  // The status column, because `-W` also lists every kernel removed with its
  // config left behind (`rc`), which outnumber the installed ones by fifty.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query's own format language, not a JavaScript placeholder
  kernelInstalled: ['dpkg-query', '-W', '-f', '${db:Status-Abbrev} ${Package}\n', 'linux-image-[0-9]*'],
  rebootRequired:  ['stat', '-c', '%Y', '/var/run/reboot-required'],
  rebootPkgs:      ['cat', '/var/run/reboot-required.pkgs'],
  aptPending:      ['apt-get', '-s', '-o', 'Debug::NoLocking=1', 'upgrade'],
  aptPeriodic:     ['apt-config', 'dump', 'APT::Periodic'],
  aptTimer:        ['systemctl', 'is-enabled', 'apt-daily-upgrade.timer'],
  aptLastRun:      ['stat', '-c', '%Y', UPGRADE_STAMP],
  dockerVersion:   ['docker', 'version', '--format', 'json'],
  caddyVersion:    ['caddy', 'version'],
  // The Bun running this process: `bun` on the unit's PATH can be a leftover
  // copy, graded for a flaw the running one does not have.
  bunVersion:      [process.execPath, '--version'],
  bunSqlite:       [process.execPath, '-e', SQLITE_VERSION],
  listening:       ['ss', '-tlnpH'],
  containers:      ['docker', 'ps', '--format', 'json'],
  ruleset:         ['nft', '-j', 'list', 'ruleset'],
  sshd:            ['sshd', '-T'],
  rootKeys:        ['ssh-keygen', '-lf', '/root/.ssh/authorized_keys'],
  uid0:            ['awk', '-F:', '$3 == 0 { print $1 }', '/etc/passwd'],
  nopasswd:        ['grep', '-rh', 'NOPASSWD', '/etc/sudoers', '/etc/sudoers.d'],
  dockerGroup:     ['getent', 'group', 'docker'],
  timeSync:        ['timedatectl', 'show'],
  timeTracking:    ['chronyc', '-c', 'tracking'],
  unneeded:        ['systemctl', 'is-active', ...UNNEEDED_UNITS],
  unitJson:        ['systemd-analyze', 'security', 'outpost', '--json=short'],
  containerIds:    ['docker', 'ps', '-q'],
  files:           ['stat', '-c', '%a %U %G %n', BOX.config, BOX.tlsKey, BOX.envFile],
  cert:            ['openssl', 'x509', '-enddate', '-noout', '-in', BOX.tlsCert],
}
const STAT = ['stat', '-c', '%a %U %G %n']
/** The units the install puts on a box, in the order `outpost status` prints
 *  them. `docker.service` is the package's own, named because every app stops
 *  with it. */
const UNITS = ['outpost.service', 'caddy-api.service', 'basecamp-litestream.service', 'basecamp-firewall.service', 'docker.service']
// systemd 249 refuses `--json`, and the text form's last line carries the
// overall score on every version. Asked only when the JSON gave none.
const UNIT_TEXT = ['systemd-analyze', 'security', '--no-pager', 'outpost']
// Privileged and the socket mount and nothing else: `docker inspect` whole
// carries every container's environment, secrets included, into this report.
const INSPECT   = ['docker', 'inspect', '--format', '{{json .Name}} {{json .HostConfig.Privileged}} {{json .Mounts}}']
// The group's member list names only those who hold it as a SECONDARY group; a
// user whose primary gid is docker's is in it too and appears nowhere there.
// `-w /` because a bunfig.toml in the image's own directory can preload the
// app's code into whatever `bun` starts there.
const APP_BUN   = id => ['docker', 'exec', '-w', '/', id, 'bun', '--version']
const APP_IMAGE = id => ['docker', 'inspect', '--format', '{{.Image}}', id]
// A container of its own: a script run by `docker exec` counts against the
// app's memory limit, and the process the kernel kills there is the app.
const APP_SQLITE = image => ['docker', 'run', '--rm', '--pull', 'never', '--network', 'none', '--log-driver', 'none',
  '--memory', '256m', '-w', '/', '--entrypoint', 'bun', image, '-e', SQLITE_VERSION]
const PRIMARY   = gid => ['awk', '-F:', `$4 == ${gid} { print $1 }`, '/etc/passwd']

const ROOT_KEY_LINES = ['grep', '-vE', '^[[:space:]]*(#|$)', '/root/.ssh/authorized_keys']

// The patch run's argv (`IDEAS/server-posture.md` § Patching). Every word is
// this file's: a body that could name a package or a flag would be a shell
// reached from the wire, so the two routes read no body at all.
const APT_LOCK = ['-o', 'DPkg::Lock::Timeout=300']
const PATCH = {
  update:  ['apt-get', ...APT_LOCK, 'update', '-qq'],
  // `--with-new-pkgs`: a new kernel is a new package name, and plain
  // `apt-get upgrade` keeps it back, so the reboot it needs would never come.
  plan:    ['apt-get', '-s', '-o', 'Debug::NoLocking=1', '--with-new-pkgs', 'upgrade'],
  // confold keeps a config file a person changed; a prompt would hang the unit
  // until RuntimeMaxSec killed dpkg halfway.
  upgrade: ['apt-get', ...APT_LOCK, '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', '-y', '-q', '--with-new-pkgs', 'upgrade'],
  // biome-ignore lint/suspicious/noTemplateCurlyInString: dpkg-query's own format language, not a JavaScript placeholder
  versions: ['dpkg-query', '-W', '-f', '${Package}\t${Version}\n'],
}
const PATCH_UPDATE_S  = 600
const PATCH_UPGRADE_S = 1800
// The reboot answers before it happens, or Basecamp reads its own request
// dying with the box as a failed one.
const REBOOT_DELAY_S  = 5

/** `Inst pkg [old] (new origin [arch])`; a package new to the box has no `[old]`. */
function readPlan(r) {
  if (!ok(r)) return null
  return lines(r.stdout).map(l => /^Inst (\S+)(?: \[([^\]]+)\])? \((\S+)/.exec(l)).filter(Boolean)
    .map(([, pkg, from, to]) => ({ package: pkg, from: from ?? null, to }))
}

const tail = text => String(text ?? '').trim().slice(-500)

// A reading is slow-moving and asked every few hours; a wedged `apt-get` must
// not hold the report for the runner's ten-minute default.
const POSTURE_TIMEOUT_MS = 60_000
// Asked once per container, in turn, so its bound is the one that adds up.
const APP_BUN_TIMEOUT_MS = 10_000

const ok      = r => r?.exitCode === 0
const lines   = text => String(text ?? '').split('\n').map(s => s.trim()).filter(Boolean)
const unbrace = ip => ip.replace(/^\[(.*)\]$/, '$1')
const epoch   = text => {
  const n = Number(String(text ?? '').trim())
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null
}
// The file is not there, said by the command that looked — a fact, where a
// refusal is unknown. A spawn that never ran has a null exit and says nothing,
// so ENOENT for the BINARY is never read as the file being absent.
const absent  = r => r?.exitCode != null && r.exitCode !== 0 && /No such file/i.test(r.stderr ?? '')

function readOs(r) {
  if (!ok(r)) return null
  const v = {}
  for (const line of lines(r.stdout)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line)
    if (m) v[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2')
  }
  return { id: v.ID ?? null, version: v.VERSION_ID ?? null, codename: v.VERSION_CODENAME ?? v.UBUNTU_CODENAME ?? null }
}

function readKernel(running, installed) {
  const now = ok(running) ? running.stdout.trim() : ''
  if (!now) return null
  return {
    running:   now,
    installed: ok(installed)
      ? lines(installed.stdout).filter(l => /^ii\s/.test(l)).map(l => l.split(/\s+/).pop().replace(/^linux-image-/, ''))
      : null,
  }
}

function readReboot(stat, pkgs) {
  if (ok(stat))     return { required: true, since: epoch(stat.stdout), pkgs: ok(pkgs) ? lines(pkgs.stdout) : [] }
  if (absent(stat)) return { required: false, since: null, pkgs: [] }
  return null
}

function readUpdates(r) {
  if (!ok(r)) return null
  const inst = lines(r.stdout).filter(l => l.startsWith('Inst '))
  // The origin is the first parenthesis: `Inst pkg [old] (new Ubuntu:24.04/noble-security [amd64])`,
  // comma-joined when a version is in several pockets.
  const security = inst.filter(l => /-security\b/.test(/\(([^)]*)\)/.exec(l)?.[1] ?? ''))
  return { pending: inst.length, security: security.length }
}

function readAutoUpdates(periodic, timer, lastRun) {
  if (!ok(periodic)) return null
  // `is-enabled` exits non-zero for `disabled`, which is still an answer; no
  // output at all is the question going unasked.
  const state = timer?.exitCode == null ? '' : String(timer.stdout ?? '').trim()
  if (!state) return null
  // apt.systemd.daily takes "always" and a count with an s, m, h or d suffix.
  const every = /^APT::Periodic::Unattended-Upgrade\s+"([^"]*)";/m.exec(periodic.stdout)?.[1] ?? '0'
  const count = /^(\d+)[smhd]?$/.exec(every)?.[1]
  if (every !== 'always' && count === undefined) return null
  return {
    enabled:  (every === 'always' || Number(count) > 0) && state === 'enabled',
    last_run: ok(lastRun) ? epoch(lastRun.stdout) : null,
  }
}

/** The first word a command printed, without its `v`. */
const firstWord = r => ok(r) ? (r.stdout.trim().split(/\s+/)[0]?.replace(/^v/, '') || null) : null

function readVersions({ docker, caddy, bun, sqlite, litestream }) {
  let server = null
  // `docker version` exits 1 with the daemon down and still prints the client
  // half, whose version is not the one running containers.
  try { server = JSON.parse(docker?.stdout ?? '')?.Server ?? null } catch {}
  const part = name => server?.Components?.find(c => c?.Name === name)?.Version?.replace(/^v/, '') || null
  return {
    docker: server?.Version ?? null, runc: part('runc'), containerd: part('containerd'),
    caddy: firstWord(caddy), litestream: firstWord(litestream), bun: firstWord(bun), sqlite: firstWord(sqlite),
  }
}

// `docker exec` exits 127 (126 on older runtimes) naming the binary when the
// image has none: a fact about the container, where any other failure is unknown.
const noBinary = r => (r?.exitCode === 126 || r?.exitCode === 127) && /executable file not found|no such file/i.test(`${r.stderr}${r.stdout}`)

/**
 * The Bun inside each running container, from the binary because a tag floats.
 * A container without one is left out; one that could not be asked is `bun: null`.
 * One at a time, so a box of thirty apps is not thirty processes at once.
 */
async function readBunContainers(ps, read, host) {
  if (!ok(ps)) return null
  const sqliteOf = new Map(host.bun && host.sqlite ? [[host.bun, host.sqlite]] : [])
  const out = []
  for (const { ID: id, Names: name } of lines(ps.stdout).map(line => JSON.parse(line))) {
    const r = await read(APP_BUN(id), APP_BUN_TIMEOUT_MS)
    if (noBinary(r)) continue
    const bun = firstWord(r)
    if (bun && !sqliteOf.has(bun)) {
      const image = firstWord(await read(APP_IMAGE(id), APP_BUN_TIMEOUT_MS))
      sqliteOf.set(bun, image ? firstWord(await read(APP_SQLITE(image), APP_BUN_TIMEOUT_MS)) : null)
    }
    out.push({ name, bun, sqlite: sqliteOf.get(bun) ?? null })
  }
  return out
}

function readListening(r) {
  if (!ok(r)) return null
  return lines(r.stdout).map(line => {
    const local = line.split(/\s+/)[3] ?? ''
    const at    = local.lastIndexOf(':')
    let address = unbrace(local.slice(0, at).replace(/%[^\]]*/, ''))
    // `*` is ss for an IPv6 wildcard socket that also takes IPv4 — every
    // interface, both families. A v6-only one prints `[::]`.
    if (address === '*') address = '::'
    return { address, port: Number(local.slice(at + 1)), process: /users:\(\("([^"]+)"/.exec(line)?.[1] ?? null }
  }).filter(s => s.address && Number.isInteger(s.port))
}

/** `docker ps`'s Ports column is a human string —
 *  `0.0.0.0:8090->80/tcp, [::]:8090->80/tcp` — and the IPv6 half is the same
 *  app public a second time. `80/tcp` with no arrow is exposed and published
 *  nowhere. */
function parsePorts(text) {
  const out = []
  for (const part of String(text ?? '').split(',').map(s => s.trim())) {
    const m = /^(.*):(\d+)(?:-(\d+))?->(\d+)(?:-\d+)?\/(\w+)$/.exec(part)
    if (!m) continue
    const [, ip, lo, hi = lo, container, proto] = m
    for (let i = 0; i <= Number(hi) - Number(lo); i++)
      out.push({ host_ip: unbrace(ip), host_port: Number(lo) + i, container_port: Number(container) + i, proto })
  }
  return out
}

function readContainers(r) {
  if (!ok(r)) return null
  return lines(r.stdout).map(line => JSON.parse(line)).map(c => ({ name: c.Names, published: parsePorts(c.Ports) }))
}

function readFirewall(ruleset) {
  if (!ok(ruleset)) return null
  const entries = JSON.parse(ruleset.stdout).nftables ?? []
  const chains  = entries.map(e => e.chain).filter(c =>
    c?.hook === 'input' && (c.type ?? 'filter') === 'filter' && (c.family === 'inet' || c.family === 'ip'))
  // Every base chain on the hook sees the packet, so one dropping by default
  // is the box dropping by default, whatever an `accept` beside it says.
  const input_policy = !chains.length ? null : chains.some(c => c.policy === 'drop') ? 'drop' : 'accept'

  // A published port is forwarded, so the input policy never reaches it. The
  // install's forward chain drops a DNAT'd connection unless its host port is
  // in the exposed set; a box without that rule lets every published port
  // through, whatever the set holds.
  const ours    = e => e?.family === 'inet' && e.table === 'basecamp'
  const forward = entries.map(e => e.chain).find(c => ours(c) && c.hook === 'forward')
  const dnatDrop = expr => expr?.length === 2 && expr[0]?.match?.left?.ct?.key === 'status'
    && expr[0].match.right === 'dnat' && expr[1] && 'drop' in expr[1]
  const forward_drop = Boolean(forward) && entries.some(e => ours(e.rule) && e.rule.chain === forward.name && dnatDrop(e.rule.expr))
  const set     = entries.map(e => e.set).find(s => ours(s) && s.name === 'exposed')
  const exposed = (set?.elem ?? []).filter(Number.isInteger).sort((a, b) => a - b)
  return { input_policy, forward_drop, exposed }
}

function readSsh(r) {
  if (!ok(r)) return null
  const v = {}
  for (const line of lines(r.stdout)) {
    const at = line.indexOf(' ')
    if (at > 0) v[line.slice(0, at).toLowerCase()] ??= line.slice(at + 1).trim()
  }
  return {
    password_authentication: v.passwordauthentication ?? null,
    permit_root_login:       v.permitrootlogin ?? null,
    pubkey_authentication:   v.pubkeyauthentication ?? null,
    max_auth_tries:          v.maxauthtries != null ? Number(v.maxauthtries) : null,
  }
}

function readKeys(r, user) {
  if (absent(r)) return []
  if (!ok(r)) return null
  return lines(r.stdout).map(line => {
    const m = /^(\d+)\s+(\S+)\s+(.*?)\s*\(([^)]+)\)$/.exec(line)
    return m && { user, type: m[4], bits: Number(m[1]), fingerprint: m[2], comment: m[3] }
  }).filter(Boolean)
}

function readNopasswd(r) {
  // grep exits 1 for no match, which is the answer; 2 is a file it could not read.
  if (r?.exitCode === 1) return []
  if (!ok(r)) return null
  return lines(r.stdout).filter(l => !l.startsWith('#'))
}

/** `docker:x:999:alice,bob` → its gid and its listed members. getent exits 2
 *  for a group that does not exist, which is a box nobody can reach dockerd
 *  from without root. */
function readDockerGroup(r) {
  if (r?.exitCode === 2) return { gid: null, members: [] }
  if (!ok(r)) return null
  const [, , gid, list = ''] = r.stdout.trim().split(':')
  return /^\d+$/.test(gid ?? '') ? { gid, members: list.split(',').map(s => s.trim()).filter(Boolean) } : null
}

function readTime(sync, tracking) {
  if (!ok(sync)) return null
  // `chronyc -c tracking`, field 5: the system clock's offset in seconds.
  const offset = ok(tracking) ? Number(tracking.stdout.trim().split(',')[4]) : NaN
  return { synced: /^NTPSynchronized=yes$/m.test(sync.stdout), offset_s: Number.isFinite(offset) ? offset : null }
}

/** `systemctl is-active` prints one state per unit, in the order asked, and
 *  exits non-zero when any is not active, which is the answer and not a failure. */
function readUnneeded(r) {
  const states = lines(r?.stdout)
  if (states.length !== UNNEEDED_UNITS.length) return null
  return { active: UNNEEDED_UNITS.filter((_, i) => /^(active|activating|reloading)$/.test(states[i])) }
}

function unitFromJson(r) {
  if (!ok(r)) return null
  let rows = null
  try { rows = JSON.parse(r.stdout) } catch { return null }
  // Only the overview table names a unit; the per-unit table is its settings.
  const row = Array.isArray(rows) ? rows.find(x => /^outpost(\.service)?$/.test(x?.unit ?? '')) : null
  const exposure = Number(row?.exposure)
  return row && Number.isFinite(exposure) ? { exposure, predicate: row.predicate ?? null } : null
}

function unitFromText(r) {
  if (!ok(r)) return null
  const m = /Overall exposure level for \S+:\s*([\d.]+)\s+([A-Z]+)/.exec(stripVTControlCharacters(r.stdout))
  return m ? { exposure: Number(m[1]), predicate: m[2] } : null
}

function readInspect(r) {
  if (!ok(r)) return null
  return lines(r.stdout).map(line => {
    const m = /^("(?:[^"\\]|\\.)*")\s+(true|false)\s+(.*)$/.exec(line)
    if (!m) return null
    const sock = p => /(^|\/)docker\.sock$/.test(p ?? '')
    // A mounted parent of the socket hands it over as surely as the socket.
    const holdsSock = p => ['/', '/run', '/var/run'].includes(p)
    return {
      name:        JSON.parse(m[1]).replace(/^\//, ''),
      privileged:  m[2] === 'true',
      docker_sock: (JSON.parse(m[3]) ?? []).some(x => sock(x.Source) || sock(x.Destination) || holdsSock(x.Source)),
    }
  }).filter(Boolean)
}

function readFiles(r) {
  if (!ok(r)) return null
  return lines(r.stdout).map(line => {
    const [mode, owner, group, ...path] = line.split(' ')
    return { path: path.join(' '), mode, owner, group }
  })
}

function readCert(r) {
  if (!ok(r)) return null
  const m = /notAfter=(.+)/.exec(r.stdout)
  const at = m ? new Date(m[1].trim()) : null
  return at && !Number.isNaN(at.getTime()) ? { expires_at: at.toISOString() } : null
}

/*
 * ─── What the machine has on it ──────────────────────────────────────────────
 *
 * Two questions basecamp asks and one it is told: the volume list and the disk
 * picture are PUSHED here on a timer (`volumes.report`, `cleanup.report`),
 * because a control plane polling fifty machines is fifty requests a minute for
 * data that changes hourly. `/system/prune` and the volume routes are the pull
 * direction — an operator pressing a button.
 *
 * The shapes are basecamp's, snake_case, and they are the same shapes the
 * services already parse: `volumes.report` reads `name/driver/mountpoint/
 * size_bytes/in_use/containers`, and `cleanup.report` reads three groups of
 * byte counts. They are wire contracts, not model fields.
 */

/** `docker image ls` prints `2026-11-07 22:17:03 -0700 MST`, which `Date.parse`
 *  does not take. An unreadable one sorts newest, so it is kept. */
function imageCreatedMs(text) {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{4})/.exec(text ?? '')
  const ms = m ? Date.parse(`${m[1]}T${m[2]}${m[3]}`) : NaN
  return Number.isNaN(ms) ? Number.MAX_SAFE_INTEGER : ms
}

/** The images an unused-image sweep may remove, by repository: past the newest
 *  `keep` of each, and held by no container. An App's releases share one
 *  repository (`fjs-<app>:<release>`). Two tags on one id are one image: a cached
 *  rebuild tags the same bytes, and counting it twice shortens the rollback window. */
function imagesPastKeep(listing, keep, inUse) {
  const repositories = new Map()
  for (const line of listing.split('\n')) {
    const [repository, tag, id, created] = line.split('\t')
    if (!id || repository === '<none>') continue
    if (!repositories.has(repository)) repositories.set(repository, new Map())
    const images = repositories.get(repository)
    if (!images.has(id)) images.set(id, { id, created: imageCreatedMs(created), names: [] })
    // Pulled by digest alone it has no tag to name it.
    images.get(id).names.push(tag === '<none>' ? id : `${repository}:${tag}`)
  }
  return [...repositories].map(([repository, images]) => [repository, [...images.values()]
    .sort((a, b) => b.created - a.created)
    .slice(keep)
    .filter(image => !inUse.has(image.id))])
    .filter(([, past]) => past.length)
}

/** `hostFiles` is the box a Basecamp runs on only (`config.js` § hostFiles). */
export function createInspector({ run = spawnRun, hostFiles = null, litestreamBin = '/usr/local/bin/litestream', appsDir = layout().apps, releases = createReleaseCache(), exclusive = (_appId, fn) => fn(), hold = () => () => {}, uid = () => process.getuid?.(), patching = false } = {}) {
  // Basecamp's own machine is patched by hand (`FJS-D2094`): rebooting it stops
  // the job that was meant to finish the run. A non-root Outpost is a
  // developer's laptop enrolled for a drive, never a fleet install, and an
  // upgrade there would patch the developer's own machine.
  const refusePatch = () => {
    if (hostFiles) throw Object.assign(new Error('this Outpost runs on Basecamp\'s own machine, which is patched by hand (FJS-D2094)'), { refusal: true })
    if (uid() !== 0) throw Object.assign(new Error('this Outpost does not run as root, so it is not a fleet install and patches nothing'), { refusal: true })
    // An Outpost enrolled before patching existed has no such line in its env
    // file, and its owner never agreed to Basecamp upgrading and rebooting it.
    if (!patching) throw Object.assign(new Error('this Outpost does not allow patching: OUTPOST_PATCH=1 is not set in its environment'), { refusal: true })
  }
  // The unit is ProtectSystem=strict, so apt run in it could write nothing;
  // the manager starts it outside, as `/exec` does (`FJS-D602`).
  const outside = (argv, seconds, env = []) => run([
    'systemd-run', '--no-ask-password', '--pipe', '--wait', '--collect', '--quiet',
    '--description=outpost patch', `--property=RuntimeMaxSec=${seconds}`, ...env.map(e => `--setenv=${e}`),
    '--', ...argv,
  ], { timeoutMs: (seconds + 10) * 1_000 })
  // Bun.spawn throws on a missing binary rather than exiting 127.
  const quiet = async (argv) => {
    try { return await run(argv, { timeoutMs: POSTURE_TIMEOUT_MS }) }
    catch { return { exitCode: null, stdout: '', stderr: '' } }
  }

  // Throws: an empty list here is reported as an empty machine, and Basecamp
  // deletes every volume row a report leaves out.
  const json = async (argv) => {
    const { exitCode, stdout, stderr } = await run(argv)
    if (exitCode !== 0) throw new Error(`${argv.join(' ')} failed (exit ${exitCode}): ${tail(stderr)}`)
    // `--format json` answers one object per LINE, not an array — except
    // `volume inspect`, which answers an array on one line. Flattened, or the
    // caller holds the array and reads `.Mountpoint` off it as undefined.
    return stdout.trim().split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean).flat()
  }

  // The heartbeat waits on these readers, and it is also the machine's
  // registration: a hung daemon reads as unknown instead of holding the beat.
  const beat = { timeoutMs: BEAT_TIMEOUT_MS }

  async function listContainers() {
    const { exitCode, stdout } = await run(['docker', 'ps', '-a', '--filter', `label=${APP_LABEL}`, '--format', 'json'], beat)
    if (exitCode !== 0) return null
    return lines(stdout).map(line => JSON.parse(line)).map(c => ({
      name:   c.Names ?? null,
      app_id: String(c.Labels ?? '').split(',').find(l => l.startsWith(`${APP_LABEL}=`))?.slice(APP_LABEL.length + 1) ?? null,
      image:  c.Image ?? null,
      state:  c.State ?? null,
      status: c.Status ?? null,
    }))
  }

  const bytes = (value) => {
    // Docker's own human sizes — `4.13GB`, `927MB`, `12.3kB`, `0B`. Parsed
    // rather than asked for in bytes because `docker system df` has no byte
    // mode, and they are DECIMAL: a real daemon prints 13,808,647,133 bytes as
    // `13.81GB`, which a 1024 scale reads 7% large.
    const m = /^([\d.]+)\s*([KMGTP]?)B?$/i.exec(String(value ?? '').trim())
    if (!m) return 0
    const scale = { '': 1, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 }
    return Math.round(Number(m[1]) * (scale[m[2].toUpperCase()] ?? 1))
  }

  // Image ids any container holds, a stopped `_replaced` included. `null` when
  // unread: `docker image rm` of one tag among several does not refuse, so an
  // empty set here would strip the live image's name.
  const imagesInUse = async () => {
    const listed = await run(['docker', 'ps', '-aq', '--no-trunc'])
    if (listed.exitCode !== 0) return null
    const ids = listed.stdout.split('\n').map(id => id.trim()).filter(Boolean)
    if (!ids.length) return new Set()
    const inspected = await run(['docker', 'inspect', '--format', '{{.Image}}', ...ids])
    if (inspected.exitCode !== 0) return null
    return new Set(inspected.stdout.split('\n').map(id => id.trim()).filter(Boolean))
  }

  // `null` when unread: a sweep that already removed images still has to answer.
  const imagesBytes = async () => {
    const rows = await json(['docker', 'system', 'df', '--format', 'json']).catch(() => null)
    if (!rows) return null
    return bytes(rows.find(r => (r.Type ?? '').toLowerCase().startsWith('image'))?.Size)
  }

  // `image prune -a` has no per-repository count. `image rm` prints no size, so
  // what it freed is the daemon's before and after.
  const removeImagesPastKeep = async (keep) => {
    const inUse  = await imagesInUse()
    const listed = await run(['docker', 'image', 'ls', '--no-trunc', '--format', '{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.CreatedAt}}'])
    if (!inUse || listed.exitCode !== 0) return { images: 0, freed: 0 }
    const past = imagesPastKeep(listed.stdout, keep, inUse)
    if (!past.length) return { images: 0, freed: 0 }
    const before = await imagesBytes()
    let images = 0
    for (const [repository, candidates] of past) {
      // Inside the app's chain, and asked of the daemon again there: a rollback
      // holding it has checked for an image no container holds yet.
      await exclusive(repository.replace(/^fjs-/, ''), async () => {
        const held = await imagesInUse()
        if (!held) return
        const names = candidates.filter(image => !held.has(image.id)).flatMap(image => image.names)
        if (!names.length) return
        const { stdout } = await run(['docker', 'image', 'rm', ...names])
        images += (String(stdout ?? '').match(/^deleted:/gim) ?? []).length
      })
    }
    const after = await imagesBytes()
    return { images, freed: before === null || after === null ? 0 : Math.max(0, before - after) }
  }

  const dropGoneReleases = async () => {
    let dropped = 0
    for (const appId of releases.apps()) {
      await exclusive(appId, async () => {
        const key  = (r) => `${r.release_id}|${r.digest}|${r.applied_at}`
        const gone = new Set()
        for (const record of releases.read(appId)) {
          const ref = record.digest ?? record.image
          if (!ref) continue
          const { exitCode, stderr } = await run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref])
          // Any other failure is the daemon not answering, not a missing image.
          if (exitCode !== 0 && /No such image/i.test(stderr ?? '')) gone.add(key(record))
        }
        dropped += releases.drop(appId, r => gone.has(key(r))).length
      })
    }
    return dropped
  }

  // A failed `docker ps` throws (`FJS-3844`): read as "no holders" it let
  // `removeData` rm -rf a live app's directory.
  const holdersOf = async (source) => {
    const { exitCode, stdout, stderr } = await run(['docker', 'ps', '-a', '--filter', `volume=${source}`, '--format', '{{.Names}}'])
    if (exitCode !== 0) throw new Error(`docker ps failed (exit ${exitCode}): ${(stderr ?? '').trim()}`)
    return stdout.trim().split('\n').filter(Boolean)
  }
  // For a report: unknown is `in_use: null` and `containers: null`, never free.
  const usageOf = async (source) => {
    const containers = await holdersOf(source).catch(() => null)
    return { in_use: containers ? containers.length > 0 : null, containers }
  }

  // An app's data directory is a Volume row named by its path (`FJS-D1615`),
  // and so is each `volumes/<name>` beside it (`FJS-D2529`).
  // Only `<appsDir>/<app>/data` or one such volume itself: a name that resolves anywhere else is
  // an `rm -rf` of whatever a signed caller wrote.
  const appData = (name) => {
    const rest = typeof name === 'string' && name.startsWith(`${appsDir}/`) ? name.slice(appsDir.length + 1) : null
    return rest !== null && /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/(data|volumes\/[a-z0-9][a-z0-9_-]{0,62})$/.test(rest)
  }
  // Inside the app's chain (`FJS-3849`): a release landing between the holder
  // check and the `rm -rf` would start a container on a directory being
  // deleted. `exclusive` is `createDocker`'s, handed in by the server.
  const removeData = (dir) => exclusive(dir.slice(appsDir.length + 1).split('/')[0], async () => {
    const held = await holdersOf(dir)
    if (held.length) throw new Error(`${dir} is held by ${held.join(', ')}`)
    await rm(dir, { recursive: true, force: true })
  })

  async function patchPackages() {
    const updated = await outside(PATCH.update, PATCH_UPDATE_S)
    if (!ok(updated)) throw new Error(`apt-get update failed (exit ${updated.exitCode}): ${tail(updated.stderr)}`)
    const planned = readPlan(await quiet(PATCH.plan))
    if (!planned) throw new Error('apt-get -s upgrade failed, so nothing was upgraded')

    const result = planned.length
      ? await outside(PATCH.upgrade, PATCH_UPGRADE_S, ['DEBIAN_FRONTEND=noninteractive'])
      : { exitCode: 0, stderr: '' }
    const now = new Map()
    if (planned.length) {
      const read = await quiet([...PATCH.versions, ...planned.map(p => p.package)])
      for (const line of lines(read.stdout)) {
        const [pkg, version] = line.split('\t')
        if (pkg && version) now.set(pkg, version)
      }
    }
    const upgrades = planned
      // dpkg-query answers a foreign libc6:i386 as libc6.
      .map(p => ({ package: p.package, from: p.from, to: now.get(p.package) ?? now.get(p.package.split(':')[0]) ?? null }))
      .filter(u => u.to && u.to !== u.from)
    const reboot = readReboot(await quiet(POSTURE.rebootRequired), await quiet(POSTURE.rebootPkgs))
    return {
      upgrades,
      planned:         planned.length,
      reboot_required: reboot?.required ?? null,
      reboot_since:    reboot?.since ?? null,
      reboot_pkgs:     reboot?.pkgs ?? [],
      ...(ok(result) ? {} : { error: `apt-get upgrade failed (exit ${result.exitCode}): ${tail(result.stderr)}` }),
    }
  }

  return {
    async volumes() {
      const rows = await json(['docker', 'volume', 'ls', '--format', 'json'])
      // `volume ls` answers `Size: "N/A"` — it never computes one, so reading
      // it reported every volume as empty. `system df -v` is the command that
      // walks them, and one call answers every volume.
      const [usage] = await json(['docker', 'system', 'df', '-v', '--format', 'json'])
      const sizeOf  = new Map((usage?.Volumes ?? []).map(v => [v.Name, bytes(v.Size)]))
      const out  = []
      for (const row of rows) {
        const name = row.Name
        if (!name) continue
        const [detail] = await json(['docker', 'volume', 'inspect', name, '--format', 'json']).catch(err => {
          if (/no such volume/i.test(err.message)) return []
          throw err
        })
        // Removed since the ls: reported, it is a row basecamp offers to delete
        // with no mountpoint, for a volume that no longer exists.
        if (!detail) continue
        // Which containers hold it. A volume in use must never be reported as
        // free: basecamp's refusal to delete one NAMES them, and a wrong answer
        // here is how somebody deletes a database.
        const { in_use, containers } = await usageOf(name)
        out.push({
          name,
          kind:        'volume',
          driver:      detail?.Driver ?? row.Driver ?? 'local',
          mountpoint:  detail?.Mountpoint ?? null,
          size_bytes:  sizeOf.get(name) ?? bytes(row.Size),
          in_use,
          containers,
          created_at:  detail?.CreatedAt ?? null,
        })
      }
      // Docker lists no bind mount, and app databases are most of what fills
      // a disk. `du` rather than a walk here: a non-root image's directory is
      // its own uid's, 0700, and a walk would read it as empty.
      // A volume beside `data` fills the same disk, and one left off this list
      // outlives its app with nothing offering to remove it.
      const dirs = []
      for (const app of await readdir(appsDir).catch(() => [])) {
        dirs.push(`${appsDir}/${app}/data`)
        for (const v of await readdir(`${appsDir}/${app}/volumes`).catch(() => []))
          if (/^[a-z0-9][a-z0-9_-]{0,62}$/.test(v)) dirs.push(`${appsDir}/${app}/volumes/${v}`)
      }
      for (const dir of dirs) {
        const info = await stat(dir).catch(() => null)
        if (!info?.isDirectory()) continue
        // du exits 1 on one unreadable entry and still prints the total.
        const total = Number.parseInt((await run(['du', '-sb', dir])).stdout, 10)
        const { in_use, containers } = await usageOf(dir)
        out.push({
          name:        dir,
          kind:        'bind',
          driver:      'local',
          mountpoint:  dir,
          size_bytes:  Number.isNaN(total) ? null : total,
          in_use,
          containers,
          created_at:  info.birthtime?.getTime() ? info.birthtime.toISOString() : null,
        })
      }
      return out
    },

    async disk() {
      const rows = await json(['docker', 'system', 'df', '--format', 'json'])
      const by   = type => rows.find(r => (r.Type ?? '').toLowerCase().startsWith(type)) ?? {}
      const images = by('image'), containers = by('container'), cache = by('build')
      return {
        images: {
          total:             Number(images.TotalCount ?? 0),
          unused:            Number(images.TotalCount ?? 0) - Number(images.Active ?? 0),
          dangling:          0,
          size_bytes:        bytes(images.Size),
          reclaimable_bytes: bytes(String(images.Reclaimable ?? '').split(' ')[0]),
        },
        containers: {
          running:           Number(containers.Active ?? 0),
          stopped:           Number(containers.TotalCount ?? 0) - Number(containers.Active ?? 0),
          reclaimable_bytes: bytes(String(containers.Reclaimable ?? '').split(' ')[0]),
        },
        build_cache: {
          size_bytes:        bytes(cache.Size),
          reclaimable_bytes: bytes(String(cache.Reclaimable ?? '').split(' ')[0]),
        },
      }
    },

    /** Each of `UNITS` as systemd states it. A unit the box lacks reads
     *  `load: 'not-found'`, which is what an install that stopped partway
     *  leaves; a `systemctl` that failed is `null`, unknown. */
    async units() {
      const { exitCode, stdout } = await run(['systemctl', 'show', '--property=Id,LoadState,ActiveState,SubState,ActiveEnterTimestamp', ...UNITS], beat)
      if (exitCode !== 0) return null
      return String(stdout ?? '').trim().split(/\n\s*\n/).map(block => {
        const v = Object.fromEntries(lines(block).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
        return { unit: v.Id ?? null, load: v.LoadState ?? null, active: v.ActiveState ?? null, sub: v.SubState ?? null, since: /^\w{3} \d/.test(v.ActiveEnterTimestamp ?? '') ? v.ActiveEnterTimestamp : null }
      })
    },

    /** Every container an App has here, stopped ones too: a `_replaced` beside
     *  a live one is a swap's set-aside, and one alone is an unfinished swap's
     *  last good release (`FJS-1765`). By the `fjs.app` label, never the name. */
    containers: listContainers,

    /** `containers()` with what each one has been through since it started --
     *  the crash `--restart unless-stopped` hides as `running` (`FJS-3853`).
     *  `null` when `docker ps` failed. When the inspect fails the four fields
     *  are `null` on every row, never zeros: a container that restarted nine
     *  times and one the box could not read must not look alike. `replaced` is
     *  a swap's set-aside, which a stopped state is correct for. */
    async runtime() {
      const listed = await listContainers()
      if (!listed) return null
      const states = await readStates(run, listed.map(c => c.name).filter(Boolean), beat).catch(() => new Map())
      return listed.map(c => {
        const s = states.get(c.name)
        return {
          ...c,
          restart_count: s ? s.restarts : null,
          // Docker writes the zero time for a container that never started.
          started_at:    s && !s.startedAt.startsWith('0001-') ? s.startedAt : null,
          oom_killed:    s ? s.oomKilled : null,
          exit_code:     s ? s.exitCode : null,
          replaced:      String(c.name ?? '').endsWith('_replaced'),
        }
      })
    },

    /** Running containers' full ids, to the App each belongs to — what names a
     *  `docker-<id>.scope` cgroup in the memory breakdown (`FJS-D1824`). The
     *  scope carries the full id and `docker ps` truncates it by default. */
    async appContainers() {
      const { exitCode, stdout } = await run(['docker', 'ps', '--no-trunc', '--filter', `label=${APP_LABEL}`, '--format', `{{.ID}}\t{{.Label "${APP_LABEL}"}}`], beat)
      if (exitCode !== 0) return null
      return new Map(lines(stdout).map(line => line.split('\t')).filter(([id, app]) => id && app))
    },

    /** A reclaim sweep. Answers what it FREED and what it removed, and
     *  basecamp forgets exactly the volumes named here — never the ones it
     *  asked about, because a partial sweep leaves the rest on disk. */
    async prune({ targets = [], keepImages } = {}) {
      // No default: a caller that forgot the count would pick how many rollback
      // images every App loses.
      if (targets.includes('unused_images') && (!Number.isInteger(keepImages) || keepImages < 0))
        throw new Error(`keep_images must be a whole number, 0 or more, not ${JSON.stringify(keepImages)}`)
      const removed = { images: 0, containers: 0, build_cache_bytes: 0, releases: 0 }
      let freed = 0
      const volumes = []

      const sweep = async (argv) => {
        const { exitCode, stdout } = await run(argv)
        if (exitCode !== 0) return ''
        // buildx prints Total: where the classic builder and image prune do not.
        const m = /^Total(?: reclaimed space)?:\s*(.+)$/im.exec(stdout)
        if (m) freed += bytes(m[1])
        return stdout
      }

      // Not `container prune`: it takes a swap's kept-back `_replaced`, the one
      // container a failed release goes back to (`FJS-3854`), and an App
      // stopped by hand, whose container is what a start brings back
      // (`FJS-4112`). Either deploy door labels an App's container, so the label
      // keeps them all and the name check is for a `_replaced` that lost it.
      if (targets.includes('stopped_containers')) {
        const listed = await run(['docker', 'ps', '-a', '--filter', 'status=exited', '--filter', 'status=created', '--filter', 'status=dead', '--format', `{{.ID}}\t{{.Names}}\t{{.Label "${APP_LABEL}"}}`])
        const ids = listed.exitCode !== 0 ? [] : listed.stdout.split('\n').map(line => line.trim().split('\t'))
          .filter(([id, name, app]) => id && name && !app && !name.endsWith('_replaced')).map(([id]) => id)
        if (ids.length) {
          // `docker rm` echoes each id it removed, and one that failed is not among them.
          const { stdout } = await run(['docker', 'rm', ...ids])
          removed.containers = String(stdout ?? '').split('\n').filter(line => ids.includes(line.trim())).length
        }
      }
      if (targets.includes('dangling_images') || targets.includes('unused_images')) {
        const out = await sweep(['docker', 'image', 'prune', '-f'])
        removed.images = (out.match(/^deleted:/gim) ?? []).length
      }
      if (targets.includes('unused_images')) {
        const past = await removeImagesPastKeep(keepImages)
        removed.images += past.images
        freed += past.freed
      }
      // A record lives as long as its image (`FJS-D2178`): one whose bytes this
      // sweep took would offer a revert nothing can start. Asked of the daemon,
      // after the sweep, so a record is dropped only for an image that is gone.
      if (removed.images > 0) removed.releases = await dropGoneReleases()
      if (targets.includes('build_cache')) {
        const before = freed
        await sweep(['docker', 'builder', 'prune', '-f'])
        removed.build_cache_bytes = freed - before
      }
      if (targets.includes('unused_volumes')) {
        // `volume prune` takes no `--format`: asked for one it exits 125 having
        // removed nothing. The names are the block under `Deleted Volumes:`,
        // ended by the blank line before the total.
        const out = await sweep(['docker', 'volume', 'prune', '-f'])
        const block = /(?:^|\n)Deleted Volumes:\n([\s\S]*?)(?:\n\s*\n|$)/.exec(out)
        if (block) volumes.push(...block[1].split('\n').map(s => s.trim()).filter(Boolean))
      }

      return { freed_bytes: freed, removed, volumes }
    },

    async removeVolume(name) {
      if (appData(name)) { await removeData(name); return { removed: [name] } }
      const { exitCode, stderr } = await run(['docker', 'volume', 'rm', name])
      if (exitCode !== 0) throw new Error(stderr.trim() || `could not remove volume '${name}'`)
      return { removed: [name] }
    },

    async pruneVolumes(names = []) {
      const removed = []
      for (const name of names) {
        if (appData(name)) {
          if (await removeData(name).then(() => true, () => false)) removed.push(name)
          continue
        }
        const { exitCode } = await run(['docker', 'volume', 'rm', name])
        // Exactly what was removed. A volume still held by a container fails
        // here and must not appear in the answer, or basecamp forgets a row for
        // a disk that is still full.
        if (exitCode === 0) removed.push(name)
      }
      return { removed }
    },

    /**
     * The patch run's upgrade. Answers what MOVED, read back from dpkg after
     * the upgrade rather than taken from the plan, because a run that failed
     * halfway still changed the packages it got to, and those are what the
     * next incident asks about. A failed upgrade answers `error` beside them
     * instead of throwing them away.
     */
    async upgrade() {
      refusePatch()
      const release = hold('upgrading')
      try { return await patchPackages() }
      finally { release() }
    },

    /** Scheduled, then answered: the manager reboots the box a few seconds
     *  after this reply has left. An accepted reboot never releases the hold. */
    async reboot() {
      refusePatch()
      const release = hold('restarting')
      try {
        const r = await run(['systemd-run', '--no-ask-password', '--quiet', '--collect', `--on-active=${REBOOT_DELAY_S}`,
          '--description=outpost patch reboot', 'systemctl', 'reboot'])
        if (!ok(r)) throw new Error(`the reboot was not scheduled (exit ${r.exitCode}): ${tail(r.stderr)}`)
      } catch (err) {
        release()
        throw err
      }
      return { rebooting: true, in_seconds: REBOOT_DELAY_S }
    },

    /** The box's defenses, read and not graded — see § posture above. */
    async posture() {
      // Bun.spawn THROWS on a missing binary rather than exiting 127, so an
      // uncaught one is a box without caddy failing the whole report.
      const read = async (argv, timeoutMs = POSTURE_TIMEOUT_MS) => {
        try { return await run(argv, { timeoutMs }) }
        catch { return { exitCode: null, stdout: '', stderr: '' } }
      }
      // A parser surprised by what a machine printed is unknown, the same as
      // a command that failed.
      const guard = async (fn) => { try { return (await fn()) ?? null } catch { return null } }

      const commands = { ...POSTURE, litestreamVersion: [litestreamBin, 'version'] }
      const keys = Object.keys(commands)
      const r    = Object.fromEntries(await Promise.all(keys.map(async k => [k, await read(commands[k])])))
      const versions = readVersions({ docker: r.dockerVersion, caddy: r.caddyVersion, bun: r.bunVersion, sqlite: r.bunSqlite, litestream: r.litestreamVersion })

      const readings = {
        os:           await guard(() => readOs(r.os)),
        kernel:       await guard(() => readKernel(r.kernelRunning, r.kernelInstalled)),
        reboot:       await guard(() => readReboot(r.rebootRequired, r.rebootPkgs)),
        updates:      await guard(() => readUpdates(r.aptPending)),
        auto_updates: await guard(() => readAutoUpdates(r.aptPeriodic, r.aptTimer, r.aptLastRun)),
        // Each version is its own unknown, so the group is never null as a whole.
        versions:     { ...versions, bun_containers: await guard(() => readBunContainers(r.containers, read, versions)) },
        listening:    await guard(() => readListening(r.listening)),
        containers:   await guard(() => readContainers(r.containers)),
        firewall:     await guard(() => readFirewall(r.ruleset)),
        ssh:          await guard(() => readSsh(r.sshd)),
        ssh_keys:     await guard(async () => {
          // ssh-keygen says this of a file with no key and of a garbled one
          // alike; grep exits 1 when every line is blank or a comment.
          if (!/is not a public key file/.test(r.rootKeys.stderr ?? '')) return readKeys(r.rootKeys, 'root')
          return (await read(ROOT_KEY_LINES)).exitCode === 1 ? [] : null
        }),
        uid0:         await guard(() => ok(r.uid0) ? lines(r.uid0.stdout) : null),
        nopasswd:     await guard(() => readNopasswd(r.nopasswd)),
        docker_group: await guard(async () => {
          const group = readDockerGroup(r.dockerGroup)
          if (!group?.gid) return group?.members ?? null
          const primary = await read(PRIMARY(group.gid))
          return ok(primary) ? [...new Set([...group.members, ...lines(primary.stdout)])].sort() : null
        }),
        time:         await guard(() => readTime(r.timeSync, r.timeTracking)),
        unneeded:     await guard(() => readUnneeded(r.unneeded)),
        outpost_unit: await guard(async () => unitFromJson(r.unitJson) ?? unitFromText(await read(UNIT_TEXT))),
        privileged:   await guard(async () => {
          if (!ok(r.containerIds)) return null
          const ids = lines(r.containerIds.stdout)
          return ids.length ? readInspect(await read([...INSPECT, ...ids])) : []
        }),
        files:        await guard(() => readFiles(r.files)),
        cert:         await guard(() => readCert(r.cert)),
      }

      // One stat per path, so a missing database volume costs its own reading
      // and not the env file's.
      if (hostFiles) {
        const stat = async (path) => path
          ? guard(async () => readFiles(await read([...STAT, path]))?.[0])
          : null
        readings.host_files = { db: await stat(hostFiles.db), env: await stat(hostFiles.env), key: await stat(hostFiles.key) }
      }

      return { at: new Date().toISOString(), readings }
    },
  }
}
