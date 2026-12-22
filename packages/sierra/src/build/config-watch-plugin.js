/**
 * build/config-watch-plugin.js — an edit to `sierra.config.js` restarts the dev
 * server when Vite runs under bun.
 *
 * `createSierraViteConfig` copies the config into plugins and `virtual:sierra`
 * once, at start, so only a restart applies an edit. Vite restarts for a file
 * the Vite config imports, but it finds those files with node's module hooks,
 * which bun does not have: under `--configLoader native` its list is empty, and
 * a public route added to `junction.auth` kept redirecting to sign-in with
 * nothing saying why (`FJS-4847`).
 *
 * Restarting is half of it. Bun caches an ES module by path and ignores the
 * `?t=` Vite adds, so a restart alone runs the old config again and logs that it
 * restarted. The modules leave bun's cache first, in `watchChange`, which Vite
 * awaits before it decides to restart.
 */

import { readFileSync, realpathSync } from 'fs'
import { createRequire } from 'module'
import { dirname, extname } from 'path'
import { setTimeout } from 'timers/promises'

// Vite's watcher drops a second change to a file within 50 ms of the first, and
// an editor truncates before it writes: read at once, the empty file is the last
// one anybody hears about.
const SETTLE_MS = 100

/**
 * The Vite config and every app file it imports, by path. A bare specifier is a
 * package, which nobody edits to configure an app.
 *
 * @param {string} configFile
 * @returns {string[]}
 */
function configModules(configFile) {
  const { Bun } = /** @type {any} */ (globalThis)
  const found = new Set([realpathSync(configFile)])
  for (const file of found) {
    let imports = []
    try {
      const loader = /^\.[cm]?ts$/.test(extname(file)) ? 'ts' : 'js'
      imports = new Bun.Transpiler({ loader }).scanImports(readFileSync(file, 'utf8'))
    } catch { /* saved mid-edit: Vite reports the syntax error when it loads the file */ }

    for (const { path } of imports) {
      if (!/^[./#]/.test(path)) continue
      try {
        const target = Bun.resolveSync(path, dirname(file))
        if (/\.[cm]?[jt]s$/.test(target) && !target.includes('/node_modules/')) found.add(target)
      } catch { /* a missing file: the same */ }
    }
  }
  return [...found]
}

/** @returns {import('vite').Plugin | null} */
export function configWatchPlugin() {
  if (!process.versions.bun) return null
  /** @type {import('vite').ResolvedConfig} */
  let config

  return {
    name:  'sierra:config-watch',
    apply: 'serve',

    configResolved(resolved) {
      config = resolved
      if (!config.configFile) return
      // Vite's own list: it watches these files and restarts when one changes.
      const known = config.configFileDependencies
      known.push(...configModules(config.configFile).filter(file => !known.includes(file)))
    },

    async watchChange(id) {
      if (!config.configFile) return
      if (id !== config.configFile && !config.configFileDependencies.includes(id)) return
      await setTimeout(SETTLE_MS)
      const { cache } = createRequire(import.meta.url)
      // The old list as well as the new: an edit that drops an import, or does
      // not parse, hides the files behind it from a fresh walk.
      for (const file of [...config.configFileDependencies, ...configModules(config.configFile)]) delete cache[file]
    },
  }
}
