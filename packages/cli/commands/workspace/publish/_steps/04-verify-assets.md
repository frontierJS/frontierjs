---
title: 04-verify-assets
description: Fetch each uploaded release asset through packages.frontierjs.com and compare it to the tarball shipped, then install fli and a fresh app from each host the run shipped to
---

<script>
import { createHash }   from 'crypto'
import { readFileSync } from 'fs'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

// The derived URL is the release path under the package host (`FJS-D1620`):
// a redirect rule nothing in this run wrote, so this is the only place that
// notices the rule, the release and the tarball no longer agreeing. Compared
// against the file step 02 uploaded, never a fresh pack: a tree that moved
// after the bump packs to different bytes (package-host.md 0.1).
async function checkAsset({ name, newVersion, tarball }, url) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) throw new Error(`${res.status} from ${res.url}`)
  const got  = sha256(new Uint8Array(await res.arrayBuffer()))
  const want = sha256(readFileSync(tarball))
  if (got !== want) throw new Error(`sha256 ${got.slice(0, 12)}… where the upload was ${want.slice(0, 12)}…`)
}

// What the run shipped to a host. A dry run ships nothing, so it names what the
// real one would: a package goes where it is missing, else wherever `--to` says.
function shippedTo(host, { released, uploaded = [], published = [], to, missing }, dry) {
  if (!dry) return host === 'npm' ? published : uploaded
  return released
    .filter(({ name }) => (missing?.[name] ?? to).includes(host))
    .map(({ name, newVersion }) => `${name}@${newVersion}`)
}
</script>

```js
const config = $.config
if (!config.released?.length) return

const { freshAppChecks, installFreshApp, installFreshFli, pinsBehind, REGISTRY_LAG } = await import(new URL('file://' + global.fliRoot + '/core/publish-hosts.js'))
const { pinsToMove } = await import(new URL('file://' + global.fliRoot + '/core/tags-on-npm.js'))
const { FJS_PACKAGES, APP_DEV_DEPS, FJS_TRANSITIVE } = await import(new URL('file://' + global.fliRoot + '/core/app-config.js'))

// Step 01 raises the scaffold pins to versions no host holds until this run has
// published them, so the published framework cannot be graded before the tag
// (`FJS-D1726`). It is graded here: an app scaffolded and installed from each
// host the run reached, with nothing of this tree linked in. A scaffold pins a
// fixed set of packages, and a release that touched none of them changes
// nothing a fresh app installs.
const pinned = new Set(Object.keys({ ...FJS_PACKAGES, ...APP_DEV_DEPS, ...FJS_TRANSITIVE }))
const owed   = freshAppChecks({
  uploaded:  shippedTo('tarballs', config, flag.dry),
  published: shippedTo('npm', config, flag.dry),
  pinned,
})

const bad    = flag.dry ? [] : await assetsNotServed()
const failed = installFreshApps()
const noFli  = installFliFromRelease()
remindPinsToMove()

if (bad.length)    throw new Error(`${bad.length} asset(s) not served as uploaded: ${bad.join(', ')} — the release shipped; the package host does not answer with it`)
if (failed.length) throw new Error(`a fresh app did not install from ${failed.join(' + ')} — the release shipped; the host does not give an app what it published`)

if (noFli)         throw new Error(`the cli did not install from its release (${noFli}) — the release shipped; install.sh fails for everyone until the next one`)

async function assetsNotServed() {
  const shipped = new Set(config.uploaded ?? [])
  const bad = []
  for (const asset of config.released) {
    const { name, newVersion } = asset
    if (!shipped.has(`${name}@${newVersion}`)) continue
    const url = config.packageHostUrl(name, newVersion)
    try {
      await checkAsset(asset, url)
      echo(chalk`  {green ✓} ${url}`)
    } catch (err) {
      bad.push(name)
      log.error(`  ✗ ${name}@${newVersion}: ${url}: ${err.message}`)
    }
  }
  return bad
}

// Printed before a failure is thrown: the release holds the version either way, and
// the pin is the owner's hand move (`FJS-D1773`), which this line asks for (`FJS-D1941`).
// A machine installs a pin from npm or else the release host (`FJS-D1989`), so
// either destination leaves the move owed. Every version the release shipped, not
// this run's uploads alone: a rerun that finishes one failed package reaches here
// with outpost shipped by the run before it, and the move is still owed. Step 03
// throws on any failed upload, so a run that gets here has every released version
// on a host.
function remindPinsToMove() {
  const onHost = config.released.map(({ name, newVersion }) => `${name}@${newVersion}`)
  for (const p of pinsToMove(config.wsRoot, onHost)) {
    const line = `${p.file}: ${p.constant} = '${p.version}' → '${p.shipped}', by hand now a host holds it (FJS-D1941)`
    if (flag.dry) log.dry(`  A real run leaves a pin to move: ${line}`)
    else echo(chalk`  {yellow move the pin} ${line}`)
  }
}

// `install.sh` hands a newcomer the newest cli release, so a release that cannot
// install itself closes the front door.
function installFliFromRelease() {
  const cli = config.released.find(r => r.name === '@frontierjs/cli')
  if (!cli || !shippedTo('tarballs', config, flag.dry).includes(`${cli.name}@${cli.newVersion}`)) return null
  if (flag.dry) { log.dry('  Would install fli from its release, as install.sh does'); return null }
  const got = installFreshFli({ tarball: cli.tarball, version: cli.newVersion })
  if (got.ok) { echo(chalk`  {green ✓} fli ${cli.newVersion} installs from its release`); return null }
  log.error(`  ✗ fli from its release failed at ${got.step}:\n${got.detail}`)
  return got.step
}

function installFreshApps() {
  const fli    = global.fliRoot + '/bin/fli.js'
  const failed = []
  for (const { host, source } of owed) {
    const from = host === 'npm' ? 'npm' : 'packages.frontierjs.com'
    if (flag.dry) { log.dry(`  Would scaffold a fresh app with --source ${source} and bun install it from ${from}`); continue }

    const settle = REGISTRY_LAG[source]?.settleMs ?? 0
    echo(chalk`  {dim fresh app from ${from} (--source ${source})${settle ? `, after ${settle / 1000}s for the registry to serve it` : ''}…}`)
    const got = installFreshApp({ from: source, fli })
    if (got.ok) {
      echo(chalk`  {green ✓} fresh app installed from ${from} {dim · ${got.detail}}`)
      const behind = pinsBehind(shippedTo(host, config, false), got.versions)
      echo.lines(behind.map(b => chalk`    {yellow pins behind} ${b.name} installed ${b.installed}, this run shipped ${b.shipped} {dim — release @frontierjs/cli with it to move the scaffold}`))
      continue
    }

    failed.push(from)
    log.error(`  ✗ fresh app from ${from} failed at ${got.step}:\n${got.detail}`)
  }
  return failed
}
```
