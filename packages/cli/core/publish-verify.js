// publish-verify.js — is a release that shipped being served, asked from outside.
//
// `ws:pub`'s last step and `ws:verify` are the two callers. The release is
// already public when this runs, so the answer has three values: served, not
// served, and COULD NOT ASK. A laptop that lost DNS after the uploads read as
// the package host refusing every asset, which sends someone to publish again.

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { APP_DEV_DEPS, FJS_PACKAGES, FJS_TRANSITIVE } from './app-config.js'
import { packageHostUrl } from './package-host.js'
import { freshAppChecks, installFreshApp, installFreshFli, pinsBehind, REGISTRY_LAG } from './publish-hosts.js'
import { pinsToMove } from './tags-on-npm.js'
import { plural } from './text.js'

const RECEIPT = 'release.json'

// One minute for the whole check, not for each question in it.
export const NETWORK_RETRY_MS = [5_000, 10_000, 15_000, 30_000]

// ─── the receipt ─────────────────────────────────────────────────────────────

/** Leave what the check needs beside the tarballs it compares against. */
export function writeReceipt({ wsRoot, released, uploaded = [], published = [] }) {
  const file = join(dirname(released[0].tarball), RECEIPT)
  const kept = released.map(({ name, newVersion, tarball }) => ({ name, newVersion, tarball }))
  writeFileSync(file, JSON.stringify({ wsRoot, released: kept, uploaded, published }, null, 2) + '\n')
  return file
}

/**
 * The newest release `wsRoot` packed under `publishDir`, whose directories are
 * named by start time, or null. One fli serves every workspace on the machine,
 * so another's release sits in the same directory.
 */
export function lastReceipt(publishDir, wsRoot) {
  if (!existsSync(publishDir)) return null
  return readdirSync(publishDir)
    .sort((a, b) => Number(b) - Number(a))
    .map(run => join(publishDir, run, RECEIPT))
    .filter(file => existsSync(file))
    .map(file => JSON.parse(readFileSync(file, 'utf8')))
    .find(release => release.wsRoot === wsRoot) ?? null
}

// ─── the network, told apart from the host ───────────────────────────────────

export class NetworkDown extends Error {}

// What bun prints when a connection never opened or dropped. `failed to resolve`
// is left out: bun says it of a version that does not exist too.
export const lostConnection = (text) =>
  /DNSResolveFailed|ConnectionRefused|ConnectionClosed|ConnectionReset|ConnectionTimeout|FailedToOpenSocket|NetworkUnreachable|\bE(?:NOTFOUND|AI_AGAIN|CONNREFUSED|CONNRESET|NETUNREACH)\b/.test(text)

// A host the release does not depend on: any answer from it, whatever the
// status, means the package host is the one that is down.
const npmAnswers = () =>
  fetch('https://registry.npmjs.org/', { method: 'HEAD', signal: AbortSignal.timeout(10_000) }).then(() => true, () => false)

/**
 * An asker that repeats an attempt while it reports `lost`, out of one budget
 * shared by every question it is given. Once the budget is spent, a `lost`
 * answer is the host's fault if `online()` and a thrown `NetworkDown` if not.
 */
export function networkAsker({ retryMs = NETWORK_RETRY_MS, sleep = Bun.sleep, online = npmAnswers, onWait = () => {} } = {}) {
  const waits = [...retryMs]
  return async function ask(attempt) {
    for (let n = 0; ; n++) {
      const got = await attempt(n)
      if (got.ok || !got.lost) return got
      const ms = waits.shift()
      if (ms === undefined) {
        if (await online()) return got
        throw new NetworkDown(got.detail)
      }
      onWait(ms)
      await sleep(ms)
    }
  }
}

// ─── the questions ───────────────────────────────────────────────────────────

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/**
 * Does the package host serve the file that was uploaded? `{ ok, lost, detail }`.
 *
 * The URL is a redirect rule nothing in the run wrote (`FJS-D1620`), so this is
 * the only place that notices the rule, the release and the tarball no longer
 * agreeing. Compared against the file step 03 uploaded, never a fresh pack: a
 * tree that moved after the bump packs to different bytes.
 */
export async function checkAsset({ tarball }, url) {
  const want = sha256(readFileSync(tarball))
  let res, got
  try {
    res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
    if (res.ok) got = sha256(new Uint8Array(await res.arrayBuffer()))
  } catch (err) {
    return { ok: false, lost: true, detail: err.message }
  }
  if (!res.ok) return { ok: false, lost: false, detail: `${res.status} from ${res.url}` }
  if (got !== want) return { ok: false, lost: false, detail: `sha256 ${got.slice(0, 12)}… where the upload was ${want.slice(0, 12)}…` }
  return { ok: true, lost: false, detail: url }
}

const withLost = (got) => ({ ...got, lost: !got.ok && lostConnection(got.detail) })

// ─── the check ───────────────────────────────────────────────────────────────

/**
 * Every question a shipped release owes, printed as it is answered. Throws one
 * sentence when the release is not served, or when nothing could be asked.
 *
 * `release` is a receipt. `out` is the command's `{ echo, log, chalk }`.
 */
export async function verifyRelease(release, { echo, log, chalk }, options = {}) {
  const { wsRoot, released, uploaded, published } = release
  const ask = networkAsker({
    onWait: ms => echo(chalk`  {yellow no connection} {dim asking again in ${ms / 1000}s}`),
    ...options,
  })
  const bad    = []
  const failed = []
  let noFli    = null
  let down     = null

  try {
    await askAssets()
    await askFreshApps()
    await askFli()
  } catch (err) {
    if (!(err instanceof NetworkDown)) throw err
    down = err
  }
  remindPinsToMove()

  // A refusal a host did give outranks the questions the lost network left.
  if (bad.length)    throw new Error(`${plural(bad.length, 'asset')} not served as uploaded: ${bad.join(', ')} — the release shipped; the package host does not answer with it`)
  if (failed.length) throw new Error(`a fresh app did not install from ${failed.join(' + ')} — the release shipped; the host does not give an app what it published`)
  if (noFli)         throw new Error(`the cli did not install from its release (${noFli}) — the release shipped; install.sh fails for everyone until the next one`)
  if (down)          throw new Error(`couldn't check the release, the network is down (${down.message.split('\n')[0]}) — the release shipped, so don't publish again; once the network is back, run \`fli ws:verify\``)

  async function askAssets() {
    const shipped = new Set(uploaded)
    for (const asset of released) {
      const { name, newVersion } = asset
      if (!shipped.has(`${name}@${newVersion}`)) continue
      const url = packageHostUrl(name, newVersion)
      const got = await ask(() => checkAsset(asset, url))
      if (got.ok) { echo(chalk`  {green ✓} ${url}`); continue }
      bad.push(name)
      log.error(`  ✗ ${name}@${newVersion}: ${url}: ${got.detail}`)
    }
  }

  // Step 01 raises the scaffold pins to versions no host holds until the run has
  // published them, so the published framework is graded here and not before the
  // tag (`FJS-D1726`): an app installed with nothing of this tree linked in.
  async function askFreshApps() {
    for (const { host, source } of freshApps(release)) {
      const from   = freshAppHost(host)
      const settle = REGISTRY_LAG[source]?.settleMs ?? 0
      echo(chalk`  {dim fresh app from ${from} (--source ${source})${settle ? `, after ${settle / 1000}s for the registry to serve it` : ''}…}`)
      const got = await ask(n => withLost(installFreshApp({ from: source, fli: join(global.fliRoot, 'bin/fli.js'), settled: n > 0 })))
      if (!got.ok) {
        failed.push(from)
        log.error(`  ✗ fresh app from ${from} failed at ${got.step}:\n${got.detail}`)
        continue
      }
      echo(chalk`  {green ✓} fresh app installed from ${from} {dim · ${got.detail}}`)
      const behind = pinsBehind(host === 'npm' ? published : uploaded, got.versions)
      if (behind.length) echo.lines(behind.map(b => chalk`    {yellow pins behind} ${b.name} installed ${b.installed}, this run shipped ${b.shipped} {dim — release @frontierjs/cli with it to move the scaffold}`))
    }
  }

  // `install.sh` hands a newcomer the newest cli release, so a release that
  // cannot install itself closes the front door.
  async function askFli() {
    const cli = shippedCli(release)
    if (!cli) return
    const got = await ask(() => withLost(installFreshFli({ tarball: cli.tarball, version: cli.newVersion })))
    if (got.ok) { echo(chalk`  {green ✓} fli ${cli.newVersion} installs from its release`); return }
    log.error(`  ✗ fli from its release failed at ${got.step}:\n${got.detail}`)
    noFli = got.step
  }

  function remindPinsToMove() {
    for (const line of pinLines(wsRoot, released)) echo(chalk`  {yellow move the pin} ${line}`)
  }
}

/** The same questions named and not asked, for `--dry`. */
export function describeVerify(release) {
  return [
    ...freshApps(release).map(({ host, source }) => `Would scaffold a fresh app with --source ${source} and bun install it from ${freshAppHost(host)}`),
    ...(shippedCli(release) ? ['Would install fli from its release, as install.sh does'] : []),
    ...pinLines(release.wsRoot, release.released).map(line => `A real run leaves a pin to move: ${line}`),
  ]
}

const freshAppHost = (host) => host === 'npm' ? 'npm' : 'packages.frontierjs.com'

const freshApps = ({ uploaded, published }) =>
  freshAppChecks({ uploaded, published, pinned: new Set(Object.keys({ ...FJS_PACKAGES, ...APP_DEV_DEPS, ...FJS_TRANSITIVE })) })

const shippedCli = ({ released, uploaded }) =>
  released.find(r => r.name === '@frontierjs/cli' && uploaded.includes(`${r.name}@${r.newVersion}`))

// The pin is the owner's hand move (`FJS-D1773`), which this line asks for
// (`FJS-D1941`). Either destination leaves it owed (`FJS-D1989`), and so does
// every version released rather than this run's uploads alone: a rerun that
// finishes one failed package gets here with outpost shipped by the run before.
const pinLines = (wsRoot, released) =>
  pinsToMove(wsRoot, released.map(({ name, newVersion }) => `${name}@${newVersion}`))
    .map(p => `${p.file}: ${p.constant} = '${p.version}' → '${p.shipped}', by hand now a host holds it (FJS-D1941)`)
