// install-host.js — installs the fli it was unpacked with, from the release host.
//
// `install.sh` downloads a cli tarball, unpacks it and runs this file, so
// NOTHING here may import a dependency: there is no node_modules yet.
//
// A release ships to the package host and often not to npm (`FJS-D1613`), so
// `bun add -g <cli url>` fails: bun asks npm for the versions the cli pins.
// `overrides` answer that, and they are the scaffold's own pin tables, which
// `ws:pub` raises with every release.
//
// fli gets a directory of its own instead of bun's global one. Overrides there
// would apply to every other global package on the machine.

import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_DEV_DEPS, FJS_PACKAGES, FJS_TRANSITIVE } from './app-config.js'
import { hostedOverrides, packageHostUrl } from './package-host.js'
import { dataDir } from './paths.js'

export const INSTALL_COMMAND = 'curl -fsSL https://frontierjs.com/install.sh | sh'

export const installDir = (opts) => join(dataDir(opts), 'cli')

/** Is this fli the one `install.sh` put here? */
export const isHostInstall = (fliRoot, dir = installDir()) =>
  existsSync(dir) && resolve(fliRoot).startsWith(realpathSync(dir) + '/')

export function installManifest(version) {
  const { '@frontierjs/cli': _self, ...overrides } = hostedOverrides(FJS_PACKAGES, APP_DEV_DEPS, FJS_TRANSITIVE)
  return {
    private: true,
    dependencies: { '@frontierjs/cli': packageHostUrl('@frontierjs/cli', version) },
    overrides,
  }
}

/** Where a `fli` already at this path runs from, or null. A dangling link is null. */
function runsFrom(link) {
  try { return realpathSync(link) } catch { return null }
}

const present = (path) => { try { lstatSync(path); return true } catch { return false } }

/**
 * Install `version` into `dir` and link `fli` into `binDir`. Built beside the
 * live copy and swapped in, so a failed download leaves the old fli working.
 * Throws with a sentence for the person at the terminal.
 */
export function installFli({ version, dir = installDir(), binDir, stdio = 'inherit' }) {
  const link  = join(binDir, 'fli')
  const stage = `${dir}.next`
  const old   = `${dir}.old`

  // A contributor's `bun link`: replacing it would swap the tree they are
  // editing for a release, and nothing would say so.
  const current = runsFrom(link)
  if (current && !current.includes('/node_modules/'))
    throw new Error(`${link} runs a checkout (${dirname(dirname(current))}). Update that with \`fli update\`, or remove the link first.`)

  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  writeFileSync(join(stage, 'package.json'), JSON.stringify(installManifest(version), null, 2) + '\n')

  const r = spawnSync(process.execPath, ['install'], { cwd: stage, stdio })
  if (r.status !== 0) {
    rmSync(stage, { recursive: true, force: true })
    throw new Error(`bun could not install fli ${version}. Anything installed before is untouched.`)
  }

  rmSync(old, { recursive: true, force: true })
  if (existsSync(dir)) renameSync(dir, old)
  renameSync(stage, dir)
  rmSync(old, { recursive: true, force: true })

  mkdirSync(binDir, { recursive: true })
  if (present(link)) rmSync(link)
  symlinkSync(join(dir, 'node_modules', '@frontierjs', 'cli', 'bin', 'fli.js'), link)
  return { link, dir }
}

function bunBinDir() {
  const r = spawnSync(process.execPath, ['pm', 'bin', '-g'], { encoding: 'utf8' })
  return r.stdout?.trim().split('\n').pop() || dirname(process.execPath)
}

if (import.meta.main) {
  const pkg    = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
  const binDir = bunBinDir()
  try {
    const { link } = installFli({ version: pkg.version, binDir })
    console.log(`\n✓ fli ${pkg.version} installed`)
    const found = Bun.which('fli')
    if (!found)
      console.log(`\n  ${binDir} is not on your PATH yet. Add it, or open a new terminal, then:`)
    else if (resolve(found) !== resolve(link))
      console.log(`\n  Another fli comes first on your PATH: ${found}\n  Remove it, or put ${binDir} ahead of it.`)
    console.log('\n  fli new my-app\n')
  } catch (err) {
    console.error(`\n✗ ${err.message}`)
    process.exit(1)
  }
}
