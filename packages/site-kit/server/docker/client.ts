// server/docker/client.ts — the docker client as the build box and the Ask box
// use it.
//
// Files are streamed, never shared: a tar into a volume and a tar back out. A
// bind mount fails twice where the daemon is not this machine's own root one. An
// app in a container names a path the daemon does not have, and a rootless
// daemon maps no user for the app's uid, so the app could not delete what a
// build made.

import { spawn, type ChildProcess } from 'node:child_process'

/** Who a container's process is: `node`, in both images. The app's own uid may be one the daemon cannot map. */
export const BOX_USER = '1000:1000'

/** Marks a volume that belongs to one run, with the box's name as its value. */
const RUN_LABEL = 'site-kit.run'
/** How old a run's volume is before it can only be one a stopped app left behind. */
const ABANDONED_MS = 24 * 60 * 60 * 1000

export interface Ran {
  exitCode: number
  stdout: string
  /** Everything it said, both streams as they came. */
  output: string
}

export interface RunLimits {
  /** Values an argv names with `-e NAME`, so none is in a process list. */
  env?: Record<string, string>
  timeoutMs?: number
  /** The container to remove at the timeout: killing the client leaves it running. */
  container?: string
}

const SHORT_MS = 60_000

/** What the docker client needs to find its daemon, and nothing else of this process's environment. */
export function clientEnv(): Record<string, string> {
  const bare: Record<string, string> = {}
  for (const k of ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG', 'DOCKER_CONTEXT', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY']) {
    const v = process.env[k]
    if (v) bare[k] = v
  }
  return bare
}

/** What one process said and how it ended. It never rejects: a program that would not start is a failed run. */
function heard(child: ChildProcess, { keepStdout = true } = {}): Promise<Ran> {
  const said: Buffer[] = []
  const out:  Buffer[] = []
  if (keepStdout) child.stdout?.on('data', (c: Buffer) => { said.push(c); out.push(c) })
  child.stderr?.on('data', (c: Buffer) => said.push(c))
  // The other end of a pipe closing first is that process's failure to report.
  child.stdin?.on('error', () => {})
  return new Promise((done) => {
    child.on('error', (err) => said.push(Buffer.from(`\n[site-kit] ${err.message}\n`)))
    child.on('close', (code) => done({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), output: Buffer.concat(said).toString('utf8') }))
  })
}

/** Stop `child` at the limit, its container first, and say so in what it answered. */
async function limited(child: ChildProcess, ran: Promise<Ran>, { timeoutMs = SHORT_MS, container }: RunLimits): Promise<Ran> {
  let stopped = false
  const timer = setTimeout(async () => {
    stopped = true
    if (container) await removeContainer(container)
    child.kill('SIGKILL')
  }, timeoutMs)
  const end = await ran.finally(() => clearTimeout(timer))
  // Again, now its client is gone: the daemon may still have been making it.
  if (stopped && container) await removeContainer(container)
  return stopped ? { ...end, exitCode: end.exitCode || 1, output: `${end.output}\n[site-kit] stopped after ${timeoutMs / 1000}s\n` } : end
}

/** Run `docker` with `input` on its stdin, or none. */
export function docker(args: string[], { input, ...limits }: RunLimits & { input?: string } = {}): Promise<Ran> {
  const child = spawn('docker', args, { env: { ...clientEnv(), ...limits.env }, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
  const ran = heard(child)
  if (input !== undefined) child.stdin!.end(input)
  return limited(child, ran, limits)
}

/** Send the files under `dir` to a container that reads a tar on its stdin. */
export async function sendFiles(dir: string, args: string[], { exclude = [], ...limits }: RunLimits & { exclude?: string[] } = {}): Promise<Ran> {
  const tar   = spawn('tar', ['-C', dir, '--anchored', ...exclude.map((p) => `--exclude=./${p}`), '-c', '.'], { env: clientEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
  const child = spawn('docker', args, { env: { ...clientEnv(), ...limits.env }, stdio: ['pipe', 'pipe', 'pipe'] })
  const packed = heard(tar, { keepStdout: false })
  const ran    = heard(child)
  tar.stdout.pipe(child.stdin)
  return both(await limited(child, ran, limits), await packed)
}

/** Unpack into `dir` the tar a container writes on its stdout. */
export async function takeFiles(dir: string, args: string[], limits: RunLimits = {}): Promise<Ran> {
  const child = spawn('docker', args, { env: { ...clientEnv(), ...limits.env }, stdio: ['ignore', 'pipe', 'pipe'] })
  const tar   = spawn('tar', ['-C', dir, '--no-same-owner', '--no-same-permissions', '-x'], { env: clientEnv(), stdio: ['pipe', 'ignore', 'pipe'] })
  const ran      = heard(child, { keepStdout: false })
  const unpacked = heard(tar)
  child.stdout.pipe(tar.stdin)
  return both(await limited(child, ran, limits), await unpacked)
}

const both = (box: Ran, tar: Ran): Ran => ({ ...box, exitCode: box.exitCode || tar.exitCode, output: box.output + tar.output })

/** Without `nocopy`, docker gives an empty volume back to root at every mount, undoing `ownPaths`. */
export const volume = (source: string, target: string): string[] => ['--mount', `type=volume,source=${source},target=${target},volume-nocopy`]

/** Make a volume that outlives a run. Making one that exists changes nothing. */
export const makeVolume = (name: string, labels: Record<string, string> = {}): Promise<Ran> =>
  docker(['volume', 'create', ...Object.entries(labels).flatMap(([k, v]) => ['--label', `${k}=${v}`]), name])

/** Make one run's volume, which `removeVolume` ends. */
export const makeRunVolume = (name: string, box: string): Promise<Ran> => makeVolume(name, { [RUN_LABEL]: box })

export const removeVolume    = (name: string): Promise<Ran> => docker(['volume', 'rm', '-f', name])
export const removeContainer = (name: string): Promise<Ran> => docker(['rm', '-f', name])

/** Hand `paths`, which docker made as root, to the box's user. */
export const ownPaths = (image: string, mounts: string[], paths: string[]): Promise<Ran> =>
  docker(['run', '--rm', '--pull', 'never', '--user', '0:0', '--network', 'none', '--cap-drop', 'ALL', '--cap-add', 'CHOWN', ...mounts, image, 'chown', BOX_USER, ...paths])

/** The network a step with internet access joins: a bridge on which containers cannot reach one another. */
export async function ensureNetwork(name: string): Promise<void> {
  if ((await docker(['network', 'inspect', name])).exitCode === 0) return
  await docker(['network', 'create', '--driver', 'bridge', '-o', 'com.docker.network.bridge.enable_icc=false', name])
}

/** Remove the volumes of runs an app was stopped in the middle of. Docker refuses one still in use. */
export async function sweepAbandoned(box: string, now = Date.now()): Promise<void> {
  const names = (await docker(['volume', 'ls', '-q', '--filter', `label=${RUN_LABEL}=${box}`])).stdout.split('\n').filter(Boolean)
  if (!names.length) return
  const listed = await docker(['volume', 'inspect', '-f', '{{.Name}} {{.CreatedAt}}', ...names])
  for (const line of listed.stdout.split('\n').filter(Boolean)) {
    const [name, made] = line.split(' ')
    if (now - Date.parse(made) > ABANDONED_MS) await removeVolume(name)
  }
}
