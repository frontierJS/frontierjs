// server/docker/build.ts — one commit of a site built and uploaded to its own
// Cloudflare account.
//
// **A page is code**, so nothing of the site's runs in the app's process. Each
// step is a container of the build box (`build-box/`) with only what it needs:
//
//   files    the commit's tree, streamed into a volume of its own; no network.
//   install  the tree, the site's cache, the network; no token.
//   build    the tree and the cache; no network, no token. The site's own code
//            runs here, so this is the step with the least.
//   keep     the output saved to the cache, the wrangler config read back.
//   upload   the tree, the network, and the token by env; no cache. It runs the
//            image's pinned wrangler on a config written here from the build's,
//            so no command the repository chose sees the token.
//
// **The warm cache is four volumes a site**: bun's download cache, the two
// `node_modules` (the site's image cache is in there too) and the last output,
// which the next build starts from.

import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { MARKER_FILE } from '../await-address.ts'
import type { Builder, BuildRequest, BuildResult } from '../engine.ts'
import { BOX_USER, docker, ensureNetwork, makeRunVolume, makeVolume, ownPaths, removeVolume, sendFiles, sweepAbandoned, volume, type Ran } from './client.ts'
import type { BoxImage } from './image.ts'
import { filesUploadedOf, previewUrlOf, stripAnsi, uploadErrors } from './wrangler-output.ts'

export interface BuildSettings {
  name: string
  network: string
  image: BoxImage
  memory: string
  timeoutMs: number
}

// Each reaches docker's argv or a path, so each is graded before anything runs.
const SITE_ID   = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const LABEL     = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const ACCOUNT   = /^[0-9a-f]{32}$/
const SITE_PATH = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/
const EDITOR    = /^https?:\/\/[^\s"'<>]+$/
const COMMIT    = /^[0-9a-f]{7,64}$/
const LOG_LIMIT = 200_000

/** The site's folder in its repository, or '' for the root. */
const folderOf = ({ site }: Pick<BuildRequest, 'site'>): string => (site.source.path ?? '').replace(/^\/+|\/+$/g, '')

/** Why a build cannot run, or null. */
export function refuseBuild(request: Omit<BuildRequest, 'exportTree' | 'branch'>): string | null {
  const { site, commit, preview } = request
  const { accountId, workerName, token } = site.cloudflare
  const folder = folderOf(request)
  if (!SITE_ID.test(site.id)) return `the site id ${JSON.stringify(site.id)} cannot name a volume`
  if (!LABEL.test(workerName ?? '')) return `workerName ${JSON.stringify(workerName)} is not a Worker name`
  if (!ACCOUNT.test(accountId ?? '')) return `accountId ${JSON.stringify(accountId)} is not a Cloudflare account id`
  if (!token) return 'an upload needs the Cloudflare token'
  if (folder && !SITE_PATH.test(folder)) return `the site's folder ${JSON.stringify(folder)} is not a path inside its repository`
  if (!COMMIT.test(commit)) return `commit ${JSON.stringify(commit)} is not a commit id`
  if (preview && !LABEL.test(preview.alias)) return `alias ${JSON.stringify(preview.alias)} is not a lowercase label`
  if (preview && !EDITOR.test(preview.editor)) return `editor ${JSON.stringify(preview.editor)} is not an http(s) address`
  return null
}

/** Unpack the tree on stdin, and put the last output where the build writes its next one. `$1` is the site. */
const UNPACK_SH = `tar -x -C /src --no-same-owner --no-overwrite-dir || exit 1
if [ -d /cache/dist/last ]; then rm -rf "$1/dist" && cp -a /cache/dist/last "$1/dist"; fi`

/**
 * Keep the output for the next build (`$1` names this one's copy until it
 * replaces the last), then print the config the build wrote. A link is refused
 * and not read through: the site's code made whatever is here.
 */
const KEEP_SH = `if [ -d dist ] && [ ! -L dist ]; then
  next="/cache/dist/next-$1"
  cp -a dist "$next" && rm -rf /cache/dist/last && mv -T "$next" /cache/dist/last || rm -rf "$next"
fi
if [ -L .sierra ] || [ ! -d .sierra ]; then echo 'the build wrote no .sierra directory' >&2; exit 1; fi
if [ -L .sierra/wrangler.json ] || [ ! -f .sierra/wrangler.json ]; then echo 'the build wrote no .sierra/wrangler.json' >&2; exit 1; fi
head -c 1000000 .sierra/wrangler.json`

/**
 * Write the config on stdin and the build marker, then run wrangler. Both
 * writes are in the container because the output may hold anything, a link
 * among it: `rm -f` takes the link and not its target, and nothing of the app's
 * could be reached through one. With no assets directory it writes no marker,
 * and wrangler says what is wrong.
 */
const UPLOAD_SH = `rm -f .sierra/wrangler.box.json && cat > .sierra/wrangler.box.json || exit 1
dir="$SITE_ASSETS_DIR"
if [ -n "$dir" ] && [ -d "$dir" ]; then rm -f -- "$dir/${MARKER_FILE}" && printf %s "$SITE_BUILD_COMMIT" > "$dir/${MARKER_FILE}" || exit 1; fi
exec "$@" < /dev/null`

/** Builds in containers named by `settings`. A failed build is answered, with what it said. */
export function builder(settings: BuildSettings): Builder {
  let swept: Promise<void> | undefined
  return async (request) => {
    swept ??= sweepAbandoned(settings.name)
    await swept
    return build(settings, request)
  }
}

async function build({ name, network, image: { tag: image, ready }, memory, timeoutMs }: BuildSettings, request: BuildRequest): Promise<BuildResult> {
  const { site, commit, preview } = request
  const { accountId, token } = site.cloudflare
  // `refuseBuild` has refused a null one.
  const workerName = site.cloudflare.workerName!
  const started = performance.now()
  const log: string[] = []
  const done = (outcome: BuildResult['outcome'], extra: Partial<BuildResult> = {}): BuildResult => ({
    outcome, ...extra,
    seconds: round(performance.now() - started),
    log: log.join('\n').split(token || '\0').join('[token]').slice(-LOG_LIMIT),
  })
  const refused = (why: string) => { log.push(`refused: ${why}`); return done('failed') }

  const why = refuseBuild(request)
  if (why) return refused(why)
  const noImage = await ready()
  if (noImage) return refused(noImage)

  const folder  = folderOf(request)
  const inBox   = folder ? `/src/${folder}` : '/src'
  const run     = randomBytes(4).toString('hex')
  const tree    = `${name}-tree-${run}`
  const cache   = (part: string) => `${name}-${site.id}-${part}`
  const modules = ['node_modules', ...(folder ? [`${folder}/node_modules`] : [])]
  const withCache: [volume: string, target: string][] = [
    [cache('bun'), '/cache/bun'],
    [cache('dist'), '/cache/dist'],
    [cache('modules'), '/src/node_modules'],
    ...(folder ? [[cache('site-modules'), `${inBox}/node_modules`] as [string, string]] : []),
  ]
  const src    = volume(tree, '/src')
  const mounts = [...src, ...withCache.flatMap(([v, target]) => volume(v, target))]

  const container = (step: string) => `${name}-build-${run}-${step}`
  // No `--security-opt no-new-privileges`: a snap-installed docker's AppArmor refuses every exec under it.
  // An empty capability set already leaves a setuid binary nothing to gain.
  const box = (step: string, { net = 'none', mount = mounts, env = [], stdin = false }: { net?: string, mount?: string[], env?: string[], stdin?: boolean } = {}) => [
    'run', '--rm', '--pull', 'never', ...(stdin ? ['-i'] : []), '--name', container(step),
    '--user', BOX_USER, '--network', net,
    '--cap-drop', 'ALL', '--pids-limit', '1024', '--memory', memory,
    '--tmpfs', '/tmp:rw,exec,size=1g', '-e', 'HOME=/tmp',
    ...mount, '-w', inBox, ...env.flatMap((e) => ['-e', e]), image,
  ]
  const step = async (title: string, start: (limits: { timeoutMs: number, container: string }) => Promise<Ran>) => {
    const t = performance.now()
    const ran = await start({ timeoutMs, container: container(title) })
    log.push(`── ${title} (exit ${ran.exitCode}, ${round(performance.now() - t)}s)`, stripAnsi(ran.output).trimEnd())
    return ran
  }

  try {
    for (const made of [await makeRunVolume(tree, name), ...await Promise.all(withCache.map(([v]) => makeVolume(v, { 'site-kit.site': site.id })))])
      if (made.exitCode !== 0) return refused(`docker made no volume: ${made.output.trim()}`)
    // A folder between /src and a mount in it is one docker made, as root.
    const between = folder.split('/').filter(Boolean).map((_, i, parts) => `/src/${parts.slice(0, i + 1).join('/')}`)
    const owned = await ownPaths(image, mounts, ['/src', ...between, ...withCache.map(([, target]) => target)])
    if (owned.exitCode !== 0) return refused(`the build box ${image} did not start: ${owned.output.trim()}`)

    const sent = await step('files', (limits) => sendTree(request, [...box('files', { stdin: true }), 'sh', '-c', UNPACK_SH, 'sh', inBox], { ...limits, exclude: modules }))
    if (sent.exitCode !== 0) return done('failed')

    await ensureNetwork(network)
    const installed = await step('install', (limits) => docker([...box('install', { net: network, env: ['BUN_INSTALL_CACHE_DIR=/cache/bun'] }), 'bun', 'install', '--frozen-lockfile'], limits))
    if (installed.exitCode !== 0) return done('failed')

    const editor = preview ? [`SITE_EDITOR=${preview.editor}`] : []
    const built = await step('build', (limits) => docker([...box('build', { env: editor }), '/opt/build-box/build.sh', ...(preview ? ['--preview'] : [])], limits))
    if (built.exitCode !== 0) return done('failed')

    const kept = await docker([...box('keep'), 'sh', '-c', KEEP_SH, 'sh', run], { timeoutMs, container: container('keep') })
    if (kept.exitCode !== 0) return refused(kept.output.trim())
    let upload: UploadConfig
    try {
      upload = uploadConfig(kept.stdout, { folder, workerName, preview: preview !== undefined, isDomainAttached: site.isDomainAttached === true })
    } catch (err) {
      return refused((err as Error).message)
    }

    const verb = preview
      ? ['versions', 'upload', '--preview-alias', preview.alias, '--tag', 'preview', '--message', `preview: ${preview.alias}`]
      : ['deploy']
    const env = { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId, SITE_BUILD_COMMIT: commit, SITE_ASSETS_DIR: upload.assets ?? '' }
    const up = await step('upload', (limits) => docker([
      ...box('upload', { net: network, mount: src, env: Object.keys(env), stdin: true }), 'sh', '-c', UPLOAD_SH, 'sh',
      'wrangler', ...verb, '--name', workerName, '-c', '.sierra/wrangler.box.json',
    ], { ...limits, env, input: upload.config }))
    if (up.exitCode !== 0) {
      log.push(`the upload failed: ${uploadErrors(up.output)}`)
      return done('failed')
    }
    const url = previewUrlOf(up.output)
    const filesUploaded = filesUploadedOf(up.output)
    return done('succeeded', {
      ...(url ? { url } : {}),
      ...(filesUploaded !== null ? { filesUploaded } : {}),
      ...(upload.assets ? { marker: commit } : {}),
    })
  } finally {
    await removeVolume(tree)
  }
}

/** Stream the commit's tree. It is on this disk only until it is sent. */
async function sendTree(request: BuildRequest, args: string[], limits: Parameters<typeof sendFiles>[2]): Promise<Ran> {
  const parent = mkdtempSync(join(tmpdir(), 'site-build-'))
  try {
    await request.exportTree(join(parent, 'tree'))
    return await sendFiles(join(parent, 'tree'), args, limits)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
}

// The keys of Sierra's wrangler config the upload keeps. `build`, `alias`,
// `define` and the rest are dropped: `build.command` would run in the step
// that holds the token.
const WRANGLER_KEYS = ['name', 'compatibility_date', 'compatibility_flags', 'main', 'assets', 'routes', 'preview_urls', 'workers_dev', 'observability', 'no_bundle']
const ASSET_KEYS = ['directory', 'binding', 'html_handling', 'not_found_handling', 'run_worker_first']

export interface UploadConfig {
  config: string
  /** Where the assets are in the box, or null when the config names none. */
  assets: string | null
}

/**
 * The build's `.sierra/wrangler.json` with only the keys an upload needs, under
 * the site's Worker name. The site's code wrote it, so a path in it that leaves
 * the repository is refused.
 *
 * **A deploy does not claim the site's domain unless the app said so.** Sierra
 * writes `routes: [{ pattern: <domain>, custom_domain: true }]`, and deploying
 * that attaches the live domain to this Worker. So `routes` is kept only for a
 * production build of a site whose `isDomainAttached` is true; any other goes
 * live on workers.dev, whatever the site's own config said.
 */
export function uploadConfig(text: string, { folder = '', workerName, preview = false, isDomainAttached = false }:
  { folder?: string, workerName: string, preview?: boolean, isDomainAttached?: boolean }): UploadConfig {
  let raw: Record<string, unknown>
  try {
    raw = JSON.parse(text)
  } catch {
    throw new Error('.sierra/wrangler.json is not JSON')
  }
  const inside = (p: unknown, what: string): string => {
    if (typeof p !== 'string') throw new Error(`.sierra/wrangler.json: ${what} is not a path`)
    const at = posix.resolve('/src', folder, '.sierra', p)
    if (!at.startsWith('/src/')) throw new Error(`.sierra/wrangler.json: ${what} points outside the site's repository`)
    return at
  }
  const out: Record<string, unknown> = {}
  for (const k of WRANGLER_KEYS) if (k in raw) out[k] = raw[k]
  out.name = workerName
  const attached = isDomainAttached === true
  if (!attached) {
    out.workers_dev = true
    out.preview_urls = true
  }
  if (!attached || preview) delete out.routes
  if (out.main != null) inside(out.main, 'main')
  let assets: string | null = null
  if (raw.assets && typeof raw.assets === 'object') {
    const given = raw.assets as Record<string, unknown>
    out.assets = Object.fromEntries(ASSET_KEYS.filter((k) => k in given).map((k) => [k, given[k]]))
    assets = inside(given.directory, 'assets.directory')
  }
  return { config: `${JSON.stringify(out, null, 2)}\n`, assets }
}

const round = (ms: number): number => Math.round(ms / 100) / 10
