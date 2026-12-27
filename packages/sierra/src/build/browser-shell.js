/**
 * build/browser-shell.js — the page a static build publishes for a route it
 * did not prerender.
 *
 * Such a route is drawn by the client bundle, and the only file naming that
 * bundle is Vite's `index.html`, which the prerendered home page overwrites.
 * With no file at the route's own URL the host answers 404, and with no page
 * naming the entry `pruneUnreachable` deletes it (`FJS-5006`). So each one gets
 * an empty page that loads the entry, in the document every other page has.
 *
 *   /portal/          portal/index.html
 *   /portal/:slug/    portal/_slug/index.html, and a 200 rewrite in _redirects
 *   /docs/*           docs/_name/index.html, and a 200 rewrite in _redirects
 *   /*                404.html, which a static host serves for every miss
 *
 * A shell whose file the site already has is refused rather than overwriting it.
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { omittedReason, outputFileFor, pageDocument, wrapDocument } from './prerender.js'
import { declaresBrowser } from '../scanner/render-mode.js'

const LOCAL_MODULE = /<script\b(?=[^>]*\btype="module")(?=[^>]*\bsrc="(?!https?:|\/\/))[^>]*>\s*<\/script>/gi
const PRELOAD      = /<link\b(?=[^>]*\brel="modulepreload")[^>]*>/gi

/**
 * The tags in Vite's `index.html` that start the client bundle, or '' when it
 * names none. Read before the prerender, which overwrites that file.
 */
export async function clientEntryTags(outDir) {
  const html = await readFile(join(outDir, 'index.html'), 'utf8').catch(() => '')
  // The kit's own shell explains itself in a comment, and a tag quoted in one is not a tag.
  const live = html.replace(/<!--[\s\S]*?-->/g, '')
  const scripts = live.match(LOCAL_MODULE) ?? []
  if (!scripts.length) return ''
  return [...(live.match(PRELOAD) ?? []), ...scripts].join('\n')
}

/**
 * The routes a static build leaves to the browser, in the route table's order,
 * which is the order their rewrites have to match in. The home page is not one:
 * Vite's `index.html` stands when nothing prerendered over it.
 *
 * @param {object[]} routeNodes
 * @param {Array<{ route: string, reason: string }>} fallback — what the prerender could not render
 */
export function browserRoutes(routeNodes, fallback = []) {
  const reasons = new Map(fallback.map((f) => [f.route, f.reason]))
  const routes = []
  for (const node of routeNodes) {
    if (omittedReason(node)) continue
    const declared = declaresBrowser(node)
    const reason = declared ? '`render: spa`' : reasons.get(node.path ?? node.id)
    if (reason) routes.push({ node, declared, reason })
  }
  return routes
}

/** Where a route's shell is written, and the patterns that have to reach it. */
export function shellTarget(node) {
  if (node.path === '/*') return { file: '404.html', rewrites: [] }
  if (!/[:*]/.test(node.path)) return { file: outputFileFor(node.path), rewrites: [] }

  const segments = node.path.split('/').filter(Boolean)
  const rest = String(node.params?.at(-1) ?? 'rest')
  const dir = segments.map((s) => {
    if (s === '*') return `_${rest}`
    return s.startsWith(':') ? `_${s.slice(1)}` : s
  }).join('/')
  // A host's placeholder is letters, digits and underscores; the rewrite's
  // target is fixed, so the name only has to be one the host accepts.
  const from = '/' + segments.map((s) => s.startsWith(':') ? `:p_${s.slice(1).replace(/\W/g, '_')}` : s).join('/')
  // `:slug` matches one segment and no slash, so each spelling needs a line.
  const patterns = from.endsWith('*') ? [from] : [from, `${from}/`]
  return { file: `${dir}/index.html`, rewrites: patterns.map((p) => [p, `/${dir}/`]) }
}

/**
 * Write a shell for each route and answer what was written for it.
 *
 * @param {object} opts
 * @param {ReturnType<typeof browserRoutes>} opts.routes
 * @param {string} opts.entry — `clientEntryTags()`
 * @param {string} opts.outDir
 * @param {object} opts.doc — the document options `prerenderRoutes` was given
 * @param {boolean} [opts.appSkipLink] — the app's own layout writes the skip link
 * @returns {Promise<{ served: Array<{ route: string, reason: string, by: string }>, rewrites: Array<[string, string]> }>}
 */
export async function writeBrowserShells({ routes, entry, outDir, doc, appSkipLink = false }) {
  const served = []
  const rewrites = []

  for (const { node, declared, reason } of routes) {
    const route = node.path
    if (route === '/') {
      served.push({ route, reason, by: 'index.html' })
      continue
    }
    if (!entry) {
      throw new Error(
        `[Sierra] ${route} is rendered in the browser (${reason}), and the built index.html names no ` +
        `client script, so nothing would draw it. Load the app's entry from index.html, or let the ` +
        `route prerender.`
      )
    }

    const target = shellTarget(node)
    // move404 turns 404/index.html into 404.html after this, so either is the site's 404.
    const taken = route === '/*' && existsSync(join(outDir, '404/index.html')) ? '404/index.html' : target.file
    if (existsSync(join(outDir, taken))) {
      const why = `${taken} is already a page of this site`
      if (!declared) {
        served.push({ route, reason, by: `nothing: ${why}` })
        continue
      }
      throw new Error(
        `[Sierra] ${node.file ?? route} says \`render: spa\`, and there is nowhere to publish it: ${why}. ` +
        (route === '/*' ? 'A static host answers every unknown URL with one page, so keep one of the two.' : 'Rename one of the two routes.')
      )
    }

    await writeShell({ node, file: target.file, entry, outDir, doc, appSkipLink })
    rewrites.push(...target.rewrites)
    const by = target.rewrites.length ? `${target.file}, reached by ${target.rewrites.map(([from]) => from).join(' and ')} in _redirects` : target.file
    served.push({
      route,
      reason,
      by: !declared && node.companion ? `${by}; its load() does not run in the browser, so \`data\` is null` : by,
    })
  }
  return { served, rewrites }
}

async function writeShell({ node, file, entry, outDir, doc, appSkipLink }) {
  const fixed = !/[:*]/.test(node.path)
  // A pattern has no address of its own, so a canonical built from it names a
  // URL nobody can open.
  const opts = fixed ? doc : { ...doc, siteUrl: undefined }
  const at = { params: {}, data: null, url: node.path }
  // The app's document.page() may read the data this route could not load; the
  // page still needs its frontmatter title and the site's own head.
  const page = await pageDocument(node, at, opts)
    .catch(() => pageDocument(node, at, { ...opts, docPage: undefined }))

  // A site may name <body> itself #app; a second element of that id would sit
  // in the page as an empty box no app is mounted in.
  const mount = doc.bodyAttrs?.id === 'app' ? '' : '<div id="app"></div>\n'
  // The template tells the router the title is this route's own, already built.
  const body = `${mount}<template data-built-title></template>\n${entry}`
  const sheets = new Map()
  const html = wrapDocument(body, {
    ...page, base: doc.base ?? '/', sheets, writesSkip: !appSkipLink,
  })
  for (const [path, text] of [...sheets, [file, html]]) {
    await mkdir(dirname(join(outDir, path)), { recursive: true })
    await writeFile(join(outDir, path), text, 'utf8')
  }
}
