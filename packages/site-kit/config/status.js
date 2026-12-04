// config/status.js — the site status page at `/site-status/` (see
// `src/status/`), in `site-kit dev` and a review build only. A plain build has
// no page and no file, so a release never shows a client's build notes.
//
// It is gated on `preview` alone, not on the editor: a client's review link may
// be built without `SITE_EDITOR` and still wants the list.
//
// Written by a Sierra config plugin, whose `closeBundle` Sierra calls after the
// sitemap and `siteSearch()` have read the pages, so neither lists it; the page
// is `noindex` as well, and a review build's `_headers` already says so.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { STATUS_PATH } from '../src/status/keys.js'
import { ASSETS, routeAt, statusHtml, statusPages } from '../src/status/page.js'

const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' }

/**
 * Stops the build when a site route claims the page's address, the way two
 * sources of one root file stop it (`config/dist-root.js`): whichever was
 * written last would replace the other with nothing said.
 * @param {string} root
 */
export function statusClash(root) {
  const file = routeAt(root, STATUS_PATH)
  if (file) throw new Error(`site-kit: ${STATUS_PATH} is the review build's status page, and ${file} resolves there too. Rename the route.`)
}

/**
 * @param {object} opts
 * @param {string} opts.root — the site directory
 * @param {boolean} opts.preview — a review build
 * @param {{ base?: string, siteUrl?: string, name?: string }} opts.page — what the page links to
 */
export function siteStatus({ root, preview, page }) {
  const html = () => statusHtml(statusPages(root), page)
  const base = (page.base ?? '/').replace(/\/?$/, '/')

  /** The Sierra config plugin: writes the page into a review build. */
  const sierra = {
    name: 'site-kit:status',
    async closeBundle({ outDir }) {
      if (!preview) return
      const dir = join(outDir, STATUS_PATH)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'index.html'), html())
      for (const [name, file] of Object.entries(ASSETS)) await writeFile(join(dir, name), await readFile(file))
      console.log(`    ✓ status → ${STATUS_PATH}`)
    },
  }

  /** The Vite plugin: the clash check, and the page served fresh in dev. */
  const vite = {
    name: 'site-kit:status',
    // Ahead of Sierra's dev middleware, which would answer the address with the
    // app shell and a not-found route.
    enforce: 'pre',
    config(_, { command }) {
      if (command === 'build' && preview) statusClash(root)
    },
    configureServer(server) {
      statusClash(root)
      server.middlewares.use((req, res, next) => {
        const [url, query] = (req.url ?? '').split(/\?(.*)/s)
        let path = url
        if (path.startsWith(base)) path = '/' + path.slice(base.length)
        // The page loads `./status.css` and `./status.js`, which resolve beside
        // `/site-status/` but at the site root from `/site-status`: send the
        // bare address to the slashed one, the way a static host does.
        if (path === STATUS_PATH.slice(0, -1)) {
          res.statusCode = 301
          res.setHeader('Location', base + STATUS_PATH.slice(1) + (query ? `?${query}` : ''))
          return res.end()
        }
        if (!path.startsWith(STATUS_PATH)) return next()
        const name = path.slice(STATUS_PATH.length)
        try {
          if (!name || name === 'index.html') {
            // A route added while the server runs is caught here, not at start.
            statusClash(root)
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            return res.end(html())
          }
          if (!ASSETS[name]) return next()
          res.setHeader('Content-Type', TYPES[name.slice(name.lastIndexOf('.'))])
          readFile(ASSETS[name]).then((b) => res.end(b), next)
        } catch (e) {
          res.statusCode = 500
          res.setHeader('Content-Type', 'text/plain; charset=utf-8')
          res.end(e.message)
        }
      })
    },
  }

  return { sierra, vite }
}
