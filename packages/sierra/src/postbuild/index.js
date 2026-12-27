/**
 * src/postbuild/index.js — Sierra post-build pipeline
 *
 * Runs automatically after `vite build` via the Vite closeBundle hook.
 *
 * Always runs:
 *   1. move404       — 404/index.html → 404.html (Cloudflare/Netlify)
 *   2. writeRobots   — a default robots.txt, unless the public dir gave one
 *   3. redirects     — the route table's rules merged into the app's own _redirects
 *   3c. headers      — _headers from the cache rule
 *   4. sitemap       — generate sitemap.xml from indexed routes
 *
 * Conditional:
 *   3b. functions    — the host-function entry (when config.functions names a directory)
 *   5. llms          — generate llms.txt (when config.llms is true or 'auto')
 *   6. speculation   — hover-prerender Speculation Rules on every page (static)
 *   7. deferJS       — defer script tags in index.html
 *   8. theme         — the pre-paint theme script (if config.theme)
 *   8b. analytics    — the vendor tag on every prerendered page (static, if config.analytics)
 *   9. manifest      — can a browser install this build (if it links a manifest)
 *  10. offlineShell   — sw.js: a precached shell (if config.offline), push (if config.push)
 *  11. plugins       — run user-supplied post-build plugin functions
 */

import { move404, NOT_FOUND_URL } from './move-404.js'
import { writeRobots } from './robots.js'
import { generateRedirects, generateRewrites } from './redirects.js'
import { generateFunctions } from './functions.js'
import { generateHeaders } from './headers.js'
import { generateSitemap } from './sitemap.js'
import { generateLlms } from './llms.js'
import { injectSpeculationRules } from './speculation.js'
import { deferJsLoading } from './defer-js.js'
import { injectThemeScript } from './inject-theme.js'
import { storagePrefix } from '../virtual/virtual-sierra.js'
import { injectAnalyticsTag } from './inject-analytics.js'
import { generateMarkdownPages } from './markdown-pages.js'
import { gradeManifest } from './manifest.js'
import { writeOfflineShell } from './offline-shell.js'

// A config plugin's closeBundle that rewrites pages asks the same walk the
// steps here do, rather than keeping a second idea of what a page is.
export { htmlFiles } from './html-files.js'
// A drive serves with serveSite and has no host to ask what `_headers` sends.
export { headerUnder } from './headers.js'

/**
 * Run the full post-build pipeline.
 *
 * @param {object} config   — sierra.config.js config object
 * @param {object} routeTable — parsed config/routes.js (tree, all, indexed, redirects)
 * @param {string} outDir   — absolute path to Vite's build output directory
 * @param {string} root     — absolute path to project root
 * @param {string[]|null} [prerenderedUrls] — on a static target, the URLs the
 *   prerenderer actually emitted. Null on an SPA.
 */
export async function runPostBuild(config, routeTable, outDir, root, prerenderedUrls = null) {
  const results = []

  // What this site's pages ARE, for the steps that have to enumerate them.
  //
  // `routeTable.indexed` is the right answer for an SPA and the wrong one for a
  // static build: it drops every dynamic route, because an SPA cannot know
  // which URLs `/products/:slug/` stands for. A static build does know — the
  // pages are on disk, `getStaticPaths()` named them — so it hands over what it
  // emitted. Before this, a prerendered storefront's sitemap listed four URLs
  // for a thirteen-product catalog and nothing said so (`FJS-502`).
  //
  // A prerendered page can still opt out: `indexed` has already dropped drafts
  // and `robots: noindex`, so anything the route table excluded is excluded
  // here too.
  //
  // `/404/` comes off both branches. `move404` below relocates that page to
  // `404.html`, so by the time anything reads this list the URL is not a page —
  // a sitemap listing it advertises one that answers 404. Dropped HERE rather
  // than inside `generateSitemap`, because every step downstream reads this one
  // variable and each would otherwise need the same exclusion.
  const indexed = (prerenderedUrls?.length
    ? prerenderedUrls.filter((u) => isIndexable(u, routeTable))
    : (routeTable.indexed ?? [])
  ).filter((u) => u !== NOT_FOUND_URL && u !== NOT_FOUND_URL.replace(/\/$/, ''))

  // 1. 404 page
  const r404 = await move404(outDir)
  if (r404) results.push(r404)

  // 2. robots.txt — `Sitemap:` needs the origin, so this is read here rather
  // than at the sitemap step below, which is the only place it used to be.
  const siteUrl = config.siteUrl ?? ''

  const rRobots = await writeRobots(outDir, siteUrl)
  if (rRobots) results.push(rRobots)

  // 3. _redirects
  const rRedirects = await generateRedirects(routeTable.redirects ?? [], outDir)
  if (rRedirects) results.push(rRedirects)

  // 3b. Host functions
  const rFunctions = await generateFunctions(config, root)
  if (rFunctions) results.push(rFunctions)

  // 3c. _headers. An SPA published as an App's files is served by an Outpost
  // that applies this file and has no other way to know which names are hashed.
  results.push(await generateHeaders(outDir, { preview: config.preview === true }))

  // What each page DECLARED about itself. Built once here and handed to every
  // step that needs it: `generateSitemap` reads `sitemap: { priority,
  // changefreq }` off it, and was called with three arguments, so the
  // documented frontmatter did nothing at all (`FJS-822`).
  const routeMetaMap = {}
  const flattenTree = (node) => {
    if (node.path && node.meta) routeMetaMap[node.path] = node.meta
    for (const child of node.children ?? []) flattenTree(child)
  }
  if (routeTable.tree) flattenTree(routeTable.tree)

  // 4. sitemap.xml
  const rSitemap = await generateSitemap(indexed, outDir, siteUrl, routeMetaMap)
  if (rSitemap) results.push(rSitemap)

  // 5. llms.txt — off unless the app sets `llms` (generateLlms reads it).
  if (config.llms) {
    // `indexed` as the sitemap reads it — what the build emitted, less what
    // the route table excluded — so llms.txt names the same pages, including
    // the ones a dynamic route produced (FJS-1534).
    const rLlms = await generateLlms(config, { ...routeTable, indexed }, outDir, root)
    if (rLlms) results.push(rLlms)
  }

  // 6. Markdown pages (conditional)
  if (config.markdownPages) {
    // `indexed`, not `routeTable` — this step re-derived its own answer to
    // *what are this site's pages* from `routeTable.indexed` and filtered out
    // anything containing `:`, so a storefront emitted `index.md` for its four
    // static pages and for none of its products: the pages the feature exists
    // to expose (`FJS-822`, `FJS-456`'s shape in the step `FJS-502` did not
    // reach). One list, computed once, passed to every step.
    const rMd = await generateMarkdownPages(config, indexed, outDir, routeMetaMap)
    if (rMd) results.push(rMd)
  }

  // 7. Speculation Rules (static only — an SPA's router owns its hover prefetch)
  if (config.speculationRules !== false && prerenderedUrls) {
    const rSpec = await injectSpeculationRules(outDir)
    if (rSpec) results.push(rSpec)
  }

  // 8. Defer JS (conditional)
  if (config.build?.deferJS) {
    const rDefer = await deferJsLoading(outDir)
    if (rDefer) results.push(rDefer)
  }

  // 9. Theme flash prevention script (conditional)
  if (config.theme) {
    const rTheme = await injectThemeScript(config.theme, outDir, storagePrefix(config, root))
    if (rTheme) results.push(rTheme)
  }

  // 9b. Analytics, static only — an SPA's runtime loads its own tag (FJS-2058).
  if (prerenderedUrls && config.analytics) {
    const rAnalytics = await injectAnalyticsTag(config.analytics, outDir)
    if (rAnalytics) results.push(rAnalytics)
  }

  // 10. Installability. A warning and not a failure: the build is a working
  // site either way, and a manifest may be partial on purpose.
  const manifest = gradeManifest(outDir, root)
  if (manifest && !manifest.problems.length) results.push(`${manifest.file} — installable`)
  for (const p of manifest?.problems ?? []) {
    console.warn(`\n  [Sierra] ${manifest.file} will not install: ${p.message} (${p.code})`)
  }

  // 11. The offline shell. AFTER the manifest and after every step that
  // rewrites a page, because the precache list is a digest of what is on disk
  // and a later rewrite would leave the shell holding a page nobody serves.
  const rShell = await writeOfflineShell(config.offline, outDir, root, config.push)
  if (rShell) results.push(rShell)

  // 12. User plugins
  for (const plugin of config.plugins ?? []) {
    if (typeof plugin.closeBundle === 'function') {
      await plugin.closeBundle({ outDir, root, config, routeTable })
    }
  }

  // 13. The rewrites a browser-rendered route is reached by. Last, because each
  // published file a rewrite would cover needs a line of its own, and a plugin
  // above may have written one.
  const rRewrites = await generateRewrites(routeTable.rewrites ?? [], outDir)
  if (rRewrites) results.push(rRewrites)

  return results
}

/**
 * Is this emitted URL one the route table wanted indexed?
 *
 * A static page's URL is concrete (`/products/explorer-tee/`) while the entry
 * it came from is a pattern (`/products/:slug/`), so a set lookup misses every
 * page a dynamic route produced. `indexable` is the draft/noindex decision with
 * the dynamic exclusion left off, which is the list to ask.
 *
 * A URL matching nothing is KEPT: it was prerendered, so it exists, and a
 * pattern this cannot match is a gap in the matcher rather than a page somebody
 * asked to hide.
 */
function isIndexable(url, routeTable) {
  const ok = routeTable.indexable ?? routeTable.indexed ?? []
  if (!ok.length) return true
  if (ok.includes(url)) return true
  // A URL that IS a route answers for itself. `/:pkg/` matches `/secret/` too,
  // and asking the pattern overruled the page's own noindex.
  if ((routeTable.all ?? []).includes(url)) return false

  const known = (routeTable.all ?? []).some((p) => p === url || matchesPattern(url, p))
  if (!known) return true

  return ok.some((p) => p.includes(':') && matchesPattern(url, p))
}

/** `/products/explorer-tee/` against `/products/:slug/`, segment by segment. */
function matchesPattern(url, pattern) {
  const u = url.split('/').filter(Boolean)
  const p = pattern.split('/').filter(Boolean)
  if (u.length !== p.length) return false
  return p.every((seg, i) => seg.startsWith(':') || seg === u[i])
}
