/**
 * build/prune-unreachable.js — publish only what a page can reach.
 *
 * A `target: 'static'` build runs the SPA client build and then prerenders over
 * the top of it, so the client entry, the route table and one chunk per route
 * are produced and then referenced by nothing: `dist/index.html` is overwritten
 * by the prerendered home page, and a prerendered page loads its islands and
 * nothing else. On `example/site` that was 12 files and 205 KB of the 313 KB
 * published — fetchable and cached like everything else, and loadable by no
 * page in the directory (`FJS-904`).
 *
 * A static site has exactly one way to start a fetch: the HTML it emitted. So
 * the emitted pages ARE the specification of what may be published, and this
 * walks them rather than carrying a list of what the SPA build is known to
 * produce — a list would be a second statement of the bundler's chunking, and
 * would go stale the first time a route was added.
 *
 * ── Why removal rather than not building it ───────────────────────────────
 * The stylesheet comes out of that same graph: an app's entry imports
 * `@frontierjs/css` and its routes import their own CSS, and `cssCodeSplit:
 * false` collects all of it into the one file every prerendered page links.
 * Cutting the graph to skip the JS would take the CSS with it. So the build is
 * unchanged and the directory is corrected, which is the same thing
 * `removeOrphanIslandChunks` already does one step above.
 *
 * ── Strict about the walk, permissive about files ─────────────────────────
 * Removing a chunk a page needs is a broken site; leaving one nothing loads is
 * wasted bytes. The two costs are nowhere near each other, so anything named
 * anywhere is kept — the walk follows any assets filename appearing as text in
 * a page or a kept chunk, which is how Vite writes a dynamic import — and the
 * refusal is on the walk itself looking wrong (no page, or no root), never on
 * an individual file.
 */

import { readdir, readFile, rm, stat, writeFile } from 'fs/promises'
import { join, resolve } from 'path'
import { omittedReason } from './prerender.js'
import { prerenders, declaresStatic } from '../scanner/render-mode.js'

/**
 * Whether this build's bundle will be pruned whole — known BEFORE the bundle
 * is rendered, from the route tree alone.
 *
 * The only page that can name a main-bundle chunk is Vite's own index.html,
 * the SPA shell: a prerendered page loads its islands and nothing else, and
 * islands are a second build. So when every route is prerendered and the home
 * route is one the prerender writes, the shell is overwritten and
 * `pruneUnreachable` keeps nothing. Every route rather than the home alone,
 * because a static target with a client-routed route and no shell is a site
 * with a dead URL, and that is not a shape to optimize.
 *
 * A build that knows this skips JavaScript minification and the gzip report
 * (build/index.js), which were a third of a 23-page site's wall time, spent
 * on files the prune deletes a second later. The prune checks the prediction
 * and refuses when it was wrong: an unminified chunk that ships is readable
 * source (`FJS-799`), and would ship quietly.
 */
export function bundleUnreachable(tree) {
  const routes = flattenRoutes(tree)
  if (!routes.length) return false
  if (!routes.every((n) => prerenders(n, 'static'))) return false
  return routes.some((n) => n.path === '/' && omittedReason(n) === null && !mayFallBack(n))
}

/**
 * An undeclared route with a companion can be refused by the safety check and
 * fall back (`FJS-D2195`), and a home page that falls back leaves the SPA shell
 * standing — with every chunk the prediction left unminified reachable from it.
 */
function mayFallBack(node) {
  return !declaresStatic(node) && !!node.companion
}

function flattenRoutes(node) {
  if (!node) return []
  const here = node.file ? [node] : []
  return [...here, ...(node.children ?? []).flatMap(flattenRoutes)]
}

/** Every `.html` under `dir`, at any depth. */
async function htmlFiles(dir) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...await htmlFiles(p))
    else if (e.name.endsWith('.html')) out.push(p)
  }
  return out
}

/**
 * Delete every JS asset no emitted page can reach.
 *
 * @param {object} opts
 * @param {string} opts.outDir — the published directory (holds `assets/`)
 * @returns {Promise<{removed: string[], kept: string[], bytes: number}>}
 */
export async function pruneUnreachable({ outDir }) {
  const assetsDir = resolve(outDir, 'assets')
  let all
  try {
    all = (await readdir(assetsDir)).filter((f) => f.endsWith('.js'))
  } catch {
    return { removed: [], kept: [], bytes: 0 }   // no assets/ — nothing to do
  }
  if (!all.length) return { removed: [], kept: [], bytes: 0 }

  const pages = await htmlFiles(outDir)
  if (!pages.length) {
    // Every caller here has just prerendered. No page means the walk has no
    // roots at all, and an empty root set would read as "nothing is reachable"
    // and delete the entire bundle.
    throw new Error(
      `[Sierra] prune: ${outDir} holds ${all.length} JavaScript asset(s) and no HTML page, ` +
      `so there is nothing to walk reachability FROM. Refusing to publish or prune.`
    )
  }

  const named = new Set(all)
  const roots = new Set()
  for (const page of pages)
    for (const m of (await readFile(page, 'utf8')).matchAll(/[A-Za-z0-9_.-]+\.js/g))
      if (named.has(m[0])) roots.add(m[0])

  const kept  = new Set()
  const queue = [...roots]
  while (queue.length) {
    const f = queue.pop()
    if (kept.has(f)) continue
    kept.add(f)
    const src = await readFile(join(assetsDir, f), 'utf8')
    for (const m of src.matchAll(/[A-Za-z0-9_.-]+\.js/g))
      if (named.has(m[0]) && !kept.has(m[0])) queue.push(m[0])
  }

  const removed = all.filter((f) => !kept.has(f))
  let bytes = 0
  for (const f of removed) {
    const p = join(assetsDir, f)
    bytes += (await stat(p)).size
    await rm(p, { force: true })
    // Its sourcemap, when the app builds them. An orphan `.map` is the same
    // thing this pass is about — a published file nothing can load.
    await rm(`${p}.map`, { force: true }).catch(() => {})
  }
  return { removed, kept: [...kept], bytes }
}

/**
 * Minify chunks in place. For a build that skipped its minifier expecting to
 * publish none and then kept some: an undeclared route's render can throw for
 * a reason the route tree does not show.
 *
 * @param {string} outDir
 * @param {string[]} files — names under `assets/`
 */
export async function minifyKept(outDir, files) {
  if (!files.length) return
  const { minifySync } = await import('vite')
  for (const f of files) {
    const path = join(resolve(outDir, 'assets'), f)
    const { code, errors } = minifySync(f, await readFile(path, 'utf8'), { module: true })
    if (errors?.length) {
      throw new Error(`[Sierra] ${f} could not be minified after the build: ${errors[0].message}`)
    }
    await writeFile(path, code, 'utf8')
  }
}
